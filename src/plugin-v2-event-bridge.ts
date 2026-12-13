/**
 * Bridge 2 for the OpenCode v2 plugin adapter: subscribes to the host's v2
 * event stream and maps events onto the v1 plugin event handlers (input
 * delivery, inbox enqueue/promotion, execution-start bookkeeping, and the
 * trailing-idle suppression gate).
 *
 * Extracted from plugin-v2.ts to keep that module within the ~900-line
 * single-concern budget. Depends only on leaf helper modules, the event-leaf
 * payload helpers, and shared session-runtime recorders — no import back
 * into plugin-v2.ts.
 */

import type {createV2Activity} from './plugin-v2-activity.ts';
import {GOAL_TUI_METADATA_KEY} from './tui-state.ts';
import type {PluginHooks} from './hooks.ts';
import type {RuntimeState} from './session-runtime.ts';
import {retirePendingSteer} from './human-turn.ts';
import {
  consumeInboxPayload,
  recordInboxPayload,
  resolveInputDeliveryFields,
} from './session-runtime.ts';
import {
  blockingBackgroundJobKeys,
  MAX_BACKGROUND_WAIT_MS,
  nextDeferralOnBlockedIdle,
} from './background-deferral.ts';
import {
  extractInboxMessage,
  isSameWorkspaceLocation,
  shouldSuppressTrailingIdle,
  type IdleHandledRecord,
} from './plugin-v2-helpers.ts';
import {
  extractV2InputText,
  getV2EventSessionID,
  recordV2InputDelivery,
  synthesizeChatMessageFromAdmitted,
  synthesizeChatMessageFromText,
} from './plugin-v2-event-leaf.ts';
import type {RecentKickoffTextTracker} from './plugin-v2-command.ts';

/** Minimal shape of a v2 host event consumed by the bridge. */
export interface V2EventLike {
  created?: number;
  id?: string;
  type: string;
  location?: {directory?: string; workspaceID?: string} | null;
  data?: Record<string, unknown>;
}

export interface V2EventBridgeDeps {
  ctx: {
    event?: {subscribe?: () => AsyncIterable<V2EventLike>};
  };
  hooks: PluginHooks & {runtime?: RuntimeState};
  activity?: ReturnType<typeof createV2Activity>;
  /** Per-session idle turn state shared with the experimental.idle hook. */
  idleStateBySession: Map<string, IdleHandledRecord>;
  /** Last observed turn signature per session (trailing-idle dedup). */
  lastObservedTurnBySession: Map<string, string>;
  recentKickoffTexts: RecentKickoffTextTracker;
  locationDirectory: string | undefined;
  /** Called with the live iterator so dispose can call .return(). */
  setEventIterator?: (it: AsyncIterator<V2EventLike> | undefined) => void;
  isStopped: () => boolean;
  stopSignal: Promise<void>;
  /** Opt-in FIXATE_ON_EVENT_LOG diagnostics path. */
  eventLogPath?: string;
}

/**
 * Maps one v2 event onto the v1 handlers. Returns 'suppressed' when the
 * event was deliberately consumed (foreign location / trailing idle),
 * otherwise 'handled'.
 */
export async function mapV2EventToHandlers(
  ev: V2EventLike,
  deps: V2EventBridgeDeps,
): Promise<'handled' | 'suppressed'> {
  const {hooks} = deps;
  if (!ev || typeof ev.type !== 'string') return 'suppressed';
  if (!isSameWorkspaceLocation(ev.location, deps.locationDirectory))
    return 'suppressed';
  // Bus events and native command invocations use the server clock. Only
  // events have a durable sequence, so it cannot order them against a command.
  const created =
    typeof ev.created === 'number' &&
    Number.isSafeInteger(ev.created) &&
    ev.created > 0
      ? ev.created
      : undefined;
  const chat: PluginHooks['chat.message'] =
    created !== undefined && hooks['chat.message']
      ? (input, output) =>
          hooks['chat.message']!({...input, eventCreatedAt: created}, output)
      : hooks['chat.message'];
  const data = ev.data ?? {};
  const sessionID = getV2EventSessionID(data) ?? '';
  // Session state is session-scoped: a process that cannot drive this session
  // (foreign lease, read ceiling) must not allocate its per-session delivery
  // or inbox-payload entries. The v1 event hook applies the same fence below,
  // but this bridge records before forwarding, so it needs its own guard.
  const canDriveSession =
    !sessionID ||
    !hooks.runtime?.canDriveSession ||
    hooks.runtime.canDriveSession(sessionID) !== false;
  if (sessionID && canDriveSession) {
    // An undo also ends the idle that a delayed continuation relies on.
    if (
      ev.type === 'session.execution.started' ||
      ev.type === 'session.revert.staged'
    )
      deps.activity?.executionStarted(sessionID);
    if (ev.type === 'session.deleted') deps.activity?.clear(sessionID);
  }
  if (deps.eventLogPath) {
    try {
      const {appendFileSync} = await import('node:fs');
      const msgID = (data?.info as {id?: unknown} | undefined)?.id ?? '';
      appendFileSync(
        deps.eventLogPath,
        `${Date.now()} ${ev.type} ${sessionID} ${String(msgID)}\n`,
      );
    } catch {
      /* diagnostics must never break the loop */
    }
  }

  // v2 hosts do not trigger the v1 `chat.message` hook. Synthesize the hook
  // call from `session.input.admitted` so user steering commands (e.g.
  // pause/stop) are respected. Queued input (delivery "queue") is NOT
  // synthesized: it waits for the turn boundary by definition and is
  // surfaced as a notice by the idle path.
  if (ev.type === 'session.input.admitted' && sessionID && canDriveSession) {
    const {delivery, id: inputID} = resolveInputDeliveryFields(
      data,
      ev.type,
      sessionID,
    );
    recordV2InputDelivery(hooks.runtime, data, ev.type, sessionID);
    if (delivery === 'queue') {
      // Retain the payload so a later queue→steer promotion (which carries no
      // text) can synthesize the original instruction, as with the 2.2.5 inbox
      // path below.
      const payload = extractV2InputText(data);
      if (payload.text)
        recordInboxPayload(hooks.runtime, sessionID, inputID, {
          text: payload.text,
          synthetic:
            payload.synthetic ||
            deps.recentKickoffTexts.matches(sessionID, payload.text),
        });
    } else {
      try {
        await synthesizeChatMessageFromAdmitted(
          chat,
          data,
          deps.recentKickoffTexts,
        );
      } catch {
        /* steering failures must not break the event loop */
      }
    }
  }

  // Newer hosts emit mode-implied variants instead of `input.delivery`. Route a
  // steered input straight to the steering hook; retain a queued payload and
  // consume it when it is later promoted to steered.
  if (
    (ev.type === 'session.input.steered' ||
      ev.type === 'session.input.queued') &&
    sessionID &&
    canDriveSession
  ) {
    const {id: inputID} = resolveInputDeliveryFields(data, ev.type, sessionID);
    recordV2InputDelivery(hooks.runtime, data, ev.type, sessionID);
    const payload = extractV2InputText(data);
    if (ev.type === 'session.input.queued') {
      if (payload.text)
        recordInboxPayload(hooks.runtime, sessionID, inputID, {
          text: payload.text,
          synthetic:
            payload.synthetic ||
            deps.recentKickoffTexts.matches(sessionID, payload.text),
        });
    } else {
      const retained = consumeInboxPayload(hooks.runtime, sessionID, inputID);
      const message =
        retained ??
        (payload.text
          ? {
              text: payload.text,
              synthetic:
                payload.synthetic ||
                deps.recentKickoffTexts.matches(sessionID, payload.text),
            }
          : undefined);
      if (
        message &&
        !message.synthetic &&
        !deps.recentKickoffTexts.matches(sessionID, message.text)
      ) {
        try {
          await synthesizeChatMessageFromText(chat, sessionID, message.text, {
            inputID,
            delivery: 'steer',
          });
        } catch {
          /* steering failures must not break the event loop */
        }
      }
    }
  }
  // Execution/step start is NOT an authoritative background observation:
  // control-only work (e.g. manual compaction) does not invoke
  // experimental.idle, so clearing the deferral here would let the
  // execution.succeeded fallback drive over still-running background
  // jobs. Only a native idle with an empty background clears it, or the
  // bounded escalation in the poller.
  if (
    (ev.type === 'session.step.started' ||
      ev.type === 'session.execution.started') &&
    sessionID
  ) {
    deps.idleStateBySession.delete(sessionID);
  }
  // A native idle can already have driven the next turn. Suppress duplicate
  // work below, but still acknowledge the completed execution.
  if (
    ev.type === 'session.execution.succeeded' &&
    sessionID &&
    canDriveSession
  ) {
    const runtime = hooks.runtime;
    for (const machine of runtime?.sessionGoals.get(sessionID) ?? []) {
      if (!machine.state.executionFailures) continue;
      const epoch = machine.currentControlEpoch;
      await machine
        .mutate(
          goal => {
            goal.promptFailures = Math.max(
              0,
              goal.promptFailures - (goal.executionFailures ?? 0),
            );
            delete goal.executionFailures;
          },
          {
            source: 'idle-handler',
            detail: 'Host execution succeeded',
            skipRevision: true,
            guard: goal =>
              !!goal.executionFailures &&
              (goal.status === 'active' || goal.finalizing) &&
              machine.currentControlEpoch === epoch &&
              machine.acceptsHostInput(created) &&
              !runtime?.disposed &&
              runtime?.canDriveSession?.(sessionID) !== false &&
              runtime?.sessionGoals.get(sessionID)?.includes(machine) === true,
          },
        )
        .catch(() => {
          // A failed ledger append leaves the in-memory reset unrecorded.
          // Keep processing the other goals and the idle for this execution.
        });
    }
  }
  if (
    ev.type === 'session.execution.succeeded' &&
    sessionID &&
    shouldSuppressTrailingIdle(
      deps.idleStateBySession,
      sessionID,
      deps.lastObservedTurnBySession.get(sessionID) ?? '',
      Date.now(),
      id =>
        (hooks.runtime?.backgroundDeferrals?.has(id) ?? false) ||
        (hooks.runtime?.backgroundBlockedUntil.get(id) ?? 0) > Date.now(),
    )
  ) {
    return 'suppressed';
  }

  // Early v2 releases need execution success as their only event fallback.
  // Do not hold the event stream while a successor or a control is running.
  if (
    ev.type === 'session.execution.succeeded' &&
    sessionID &&
    canDriveSession &&
    deps.activity
  ) {
    void deps.activity
      .prepareSessionIdle(sessionID, 'after-execution')
      .then(current => {
        if (
          !current?.() ||
          deps.isStopped() ||
          hooks.runtime?.backgroundDeferrals?.has(sessionID)
        )
          return;
        return hooks.event?.(
          {type: ev.type, sessionID, id: ev.id, properties: data},
          current,
        );
      })
      .catch(() => {});
    return 'handled';
  }

  if (ev.type === 'session.inbox.cancelled' && sessionID && canDriveSession) {
    const {id} = resolveInputDeliveryFields(data, ev.type, sessionID);
    const {runtime} = hooks;
    if (runtime && id) {
      retirePendingSteer(runtime, sessionID, id);
      consumeInboxPayload(runtime, sessionID, id);
      runtime.steeredInputMessageIDs.get(sessionID)?.delete(id);
      runtime.queuedInputMessageIDs.get(sessionID)?.delete(id);
      runtime.surfacedQueuedMessageIDs.get(sessionID)?.delete(id);
    }
  }

  // Both 2.x inbox implementations can promote, demote and cancel pending inputs.
  if (
    (ev.type === 'session.inbox.enqueued' ||
      ev.type === 'session.inbox.delivery.changed') &&
    sessionID &&
    canDriveSession
  ) {
    recordV2InputDelivery(hooks.runtime, data, ev.type, sessionID);
    const {id: inboxID, delivery} = resolveInputDeliveryFields(
      data,
      ev.type,
      sessionID,
    );
    if (ev.type === 'session.inbox.enqueued') {
      const message = extractInboxMessage(data.item, GOAL_TUI_METADATA_KEY);
      const routable =
        message &&
        !message.synthetic &&
        !deps.recentKickoffTexts.matches(sessionID, message.text);
      if (delivery === 'queue') {
        // Retain the text: delivery.changed carries only an id, so a
        // later queue→steer promotion needs the original payload. Items
        // matching a recently dispatched kickoff are retained as
        // synthetic so a promotion after the text-match TTL expires
        // cannot be misread as human steering.
        if (message)
          recordInboxPayload(hooks.runtime, sessionID, inboxID, {
            text: message.text,
            synthetic:
              message.synthetic ||
              deps.recentKickoffTexts.matches(sessionID, message.text),
          });
      } else if (routable && message) {
        // Initially-steered items synthesize immediately as before.
        try {
          await synthesizeChatMessageFromText(chat, sessionID, message.text, {
            inputID: inboxID,
            ...((data.item as {delivery?: unknown})?.delivery
              ? {delivery: (data.item as {delivery: unknown}).delivery}
              : {}),
          });
        } catch {
          /* steering failures must not break the event loop */
        }
      }
    } else if (delivery === 'queue') {
      const turn = retirePendingSteer(hooks.runtime, sessionID, inboxID);
      if (turn?.text)
        recordInboxPayload(hooks.runtime, sessionID, inboxID, {
          text: turn.text,
          synthetic: false,
        });
    } else if (delivery === 'steer') {
      // Genuine queue→steer promotion: the host sends no text, so use
      // the payload retained at enqueue time. Synthesize at most once.
      const retained = consumeInboxPayload(hooks.runtime, sessionID, inboxID);
      if (
        retained &&
        !retained.synthetic &&
        !deps.recentKickoffTexts.matches(sessionID, retained.text)
      ) {
        try {
          await synthesizeChatMessageFromText(chat, sessionID, retained.text, {
            inputID: inboxID,
            delivery: 'steer',
          });
        } catch {
          /* steering failures must not break the event loop */
        }
      }
    }
  }

  // Forward the event to the v1 event hook (idle, usage, delivery, ...).
  try {
    await hooks.event?.(
      {
        type: ev.type,
        sessionID,
        id: ev.id,
        properties: data,
      },
      undefined,
      created !== undefined
        ? machine =>
            machine.acceptsHostInput(created) &&
            (ev.type !== 'session.execution.failed' ||
              !machine.state.continuationClaim ||
              machine.state.lastContinueAt <= created)
        : undefined,
    );
  } catch {
    /* best-effort event dispatch */
  }
  return 'handled';
}

export interface ExperimentalIdleBridgeDeps {
  hooks: PluginHooks & {runtime?: RuntimeState};
  activity?: ReturnType<typeof createV2Activity>;
  /** Per-session idle turn state shared with the event stream bridge. */
  idleStateBySession: Map<string, IdleHandledRecord>;
  /** Last observed turn signature per session (trailing-idle dedup). */
  lastObservedTurnBySession: Map<string, string>;
  /** Monotonic source for synthesized idle event IDs. */
  nextIdleSeq: () => number;
}

/**
 * Bridge 1c: handle one host `experimental.idle` observation. A non-empty
 * blocking background records or extends a deferral (escalating at the bound);
 * an empty background is the authoritative clear that releases the deferral
 * and synthesizes the bare `session.idle` the re-arm gate consumes.
 */
export async function bridgeExperimentalIdle(
  sessionID: string,
  background: unknown,
  deps: ExperimentalIdleBridgeDeps,
): Promise<void> {
  const runtime = deps.hooks.runtime;
  if (runtime?.disposed || runtime?.canDriveSession?.(sessionID) === false)
    return;
  const nativeIdle = deps.activity?.idle(sessionID);
  if (nativeIdle?.() === false) return;
  const jobKeys = blockingBackgroundJobKeys(background, sessionID);
  if (jobKeys.length > 0) {
    deps.idleStateBySession.set(sessionID, {
      turnSignature: deps.lastObservedTurnBySession.get(sessionID) ?? '',
      ts: Date.now(),
      backgroundBlocked: true,
    });
    const now = Date.now();
    const existing = runtime?.backgroundDeferrals?.get(sessionID);
    const deferral = nextDeferralOnBlockedIdle({
      jobKeys,
      existing,
      now,
    });
    // Preserve record identity on a repeat report for the same job set: only
    // a genuine turnover (or a first observation) allocates a new record, so a
    // queued escalation's reference-identity check is not defeated by an
    // identical repeat report arriving mid-escalation. Mutate in place instead
    // of spreading so the map keeps the exact observed reference.
    // Compare as sets in both directions: several jobs may share one key
    // (e.g. image jobs writing the same path), so `[A, A]` then `[A, B]` is a
    // new job B, not a repeat.
    const sameSet =
      existing !== undefined &&
      jobKeys.every(key => existing.jobKeys.includes(key)) &&
      existing.jobKeys.every(key => jobKeys.includes(key));
    runtime?.backgroundBlockedUntil.set(sessionID, deferral.nextRecheckAt);
    // Only an authoritative empty-background idle clears a deferral. The
    // escalation clock survives while any observed job survives; full turnover
    // (every key replaced) starts a fresh episode.
    if (sameSet && existing !== undefined) {
      existing.nextRecheckAt = deferral.nextRecheckAt;
    } else {
      runtime?.backgroundDeferrals?.set(sessionID, deferral);
    }
    const refreshed = runtime?.refreshBackgroundDeferral
      ? await runtime.refreshBackgroundDeferral(sessionID)
      : runtime?.backgroundDeferrals?.get(sessionID);
    if (
      refreshed &&
      runtime?.backgroundDeferrals?.get(sessionID) === refreshed &&
      Date.now() - refreshed.since >= MAX_BACKGROUND_WAIT_MS &&
      nativeIdle?.() !== false
    ) {
      await runtime.escalateBackgroundDeferral?.(
        sessionID,
        nativeIdle ?? (() => true),
      );
    }
    return;
  }
  // An idle with no blocking jobs is the authoritative clear: the previously
  // reported jobs have finished. Release the deferral before driving the goal
  // so the fallback poller cannot keep deferring.
  runtime?.backgroundDeferrals?.delete(sessionID);
  runtime?.backgroundBlockedUntil.delete(sessionID);
  const preSignature = deps.lastObservedTurnBySession.get(sessionID) ?? '';
  deps.idleStateBySession.set(sessionID, {
    turnSignature: preSignature,
    ts: Date.now(),
    backgroundBlocked: false,
  });
  try {
    await deps.hooks.event?.(
      {
        type: 'session.idle',
        sessionID,
        id: `v2-exp-idle:${sessionID}:${deps.nextIdleSeq()}`,
        properties: {},
      },
      nativeIdle,
    );
  } finally {
    if (nativeIdle?.() !== false) {
      const postSignature =
        deps.lastObservedTurnBySession.get(sessionID) ?? preSignature;
      deps.idleStateBySession.set(sessionID, {
        turnSignature: postSignature,
        ts: Date.now(),
        backgroundBlocked: false,
      });
    }
  }
}

export async function runV2EventLoop(deps: V2EventBridgeDeps): Promise<void> {
  if (typeof deps.ctx.event?.subscribe !== 'function') return;
  try {
    const stream = deps.ctx.event.subscribe();
    const iterator = stream[Symbol.asyncIterator]();
    deps.setEventIterator?.(iterator);
    // Racing every read against the same pending promise retains each race
    // until shutdown. Only the current read needs to be interruptible.
    let cancelRead: (() => void) | undefined;
    let stopped = false;
    void deps.stopSignal.then(() => {
      stopped = true;
      cancelRead?.();
    });
    while (!stopped && !deps.isStopped()) {
      const result = await new Promise<IteratorResult<V2EventLike>>(
        (resolve, reject) => {
          cancelRead = () => resolve({done: true, value: undefined});
          iterator.next().then(resolve, reject);
        },
      );
      cancelRead = undefined;
      if (result.done) break;
      const ev = result.value;
      if (deps.isStopped()) break;
      try {
        await mapV2EventToHandlers(ev, deps);
      } catch {
        // Only the iterator ending can close the shared subscription. An
        // individual handler failure must not silence other sessions.
      }
    }
  } catch {
    /* stream closed or errored */
  }
}
