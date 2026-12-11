/**
 * Plugin framework hook registration (createHooks).
 *
 * Invariants:
 * - system.transform avoids volatile per-turn fields (token/turn counts) to
 *   preserve prefix caching across steady-state continuations; it updates only
 *   on status transitions and objective edits.
 * - chat.message pauses the active goal on an explicit stop directive ("latest wins");
 *   ordinary human messages no longer pause a goal.
 * - session.idle drives the continuation loop.
 */

import type {GoalStateMachine} from './state-machine.ts';
import {createIdlePoller, evaluateQuietWindow} from './idle-poll.ts';
import {
  findNewestMessage,
  getMessageID,
  hostReportsCompletion,
  messageIsSettled,
} from './message-helpers.ts';
import {outputTokensForMessage} from './accounting.ts';
import {
  BACKGROUND_PAUSE_STOP_REASON,
  MAX_BACKGROUND_WAIT_MS,
} from './plugin-v2-helpers.ts';
import {recordIdleReadFailure} from './hooks-idle.ts';
import type {HookDeps, PluginHooks, SessionContext} from './hooks-types.ts';
import {POLL_EVENT_PREFIX} from './hooks-types.ts';
import {
  createChatMessageHook,
  createChatParamsHook,
  createCompactingHook,
  createEventHook,
  createSystemTransformHook,
  type HookHandlerContext,
} from './hooks-handlers.ts';

// Re-exported from hooks-compaction.ts to avoid circular dependencies.
export {
  COMPACTION_LOOP_THRESHOLD,
  COMPACTION_LOOP_WINDOW_MS,
  COMPACTION_LOOP_STOP_REASON,
  recordCompactionTimestamp,
  inCompactionLoop,
} from './hooks-compaction.ts';

// Re-exported from command-dispatch.ts for callers relying on hooks.ts entrypoint.
export {
  markSlashDispatch,
  markCommandDispatch,
  consumeCommandDispatch,
  matchSlashEcho,
  isCommandTemplateEcho,
  isExplicitStopMessage,
} from './command-dispatch.ts';

export type {
  RuntimeState,
  DefaultGoalOptions,
} from './session-state-manager.ts';

export type {
  SessionApi,
  HookDeps,
  JudgeRef,
  SessionContext,
  PluginHooks,
  TerminalEventInfo,
} from './hooks-types.ts';
export {POLL_EVENT_PREFIX} from './hooks-types.ts';
export {isDeferError, isSessionGoneError} from './hooks-errors.ts';
export {
  detectTerminalEvent,
  messageInfoFromEvent,
  messageRole,
  trackTokenUsage,
} from './hooks-usage.ts';
export {executeDecision, sendRecoveryPrompt} from './hooks-decision.ts';
export {processIdleEvent, sleep} from './hooks-idle.ts';
export {
  createChatParamsHook,
  createChatMessageHook,
  createSystemTransformHook,
  createCompactingHook,
  createEventHook,
} from './hooks-handlers.ts';

export function createHooks(deps: HookDeps): PluginHooks {
  const {getSessionContext, getLoopPolicy, commandName, logError} = deps;

  const sessionMachines = (
    session: SessionContext | undefined,
  ): GoalStateMachine[] => {
    if (!session) return [];
    const all = session.listMachines?.();
    if (all) return all;
    const one = session.getMachine();
    return one ? [one] : [];
  };

  // Host event identifiers are often unique only within a session. Scope
  // deduplication by session ID so identical IDs across conversations do not
  // suppress legitimate idle events.
  const seenIdleEventIDs = new Map<string, Set<string>>();

  // Deduplicate forked sessions by session ID. The idle path dedupes by event ID,
  // but session.forked runs before that check and may lack an event ID on some hosts.
  // Keying by session ID prevents duplicate goal hydration if session.forked is redelivered.
  const forkedSessions = new Set<string>();

  // Poller view of authentic idle timestamps, recorded by the event hook.
  const lastAuthenticIdleAt = new Map<string, number>();

  const ctx: HookHandlerContext = {
    deps,
    getSessionContext,
    getLoopPolicy,
    commandName,
    logError,
    sessionMachines,
    seenIdleEventIDs,
    forkedSessions,
    lastAuthenticIdleAt,
  };

  const hooksObject: PluginHooks = {
    'chat.params': createChatParamsHook(ctx),
    'chat.message': createChatMessageHook(ctx),
    'experimental.chat.system.transform': createSystemTransformHook(ctx),
    'experimental.session.compacting': createCompactingHook(ctx),
    event: createEventHook(ctx),
  };

  // Hosts that do not deliver events to the plugin event hook stall goals at turn 0.
  // The poller synthesizes session.idle events when the host is quiet and no
  // authentic idle event has arrived within IDLE_GRACE_MS.
  const IDLE_GRACE_MS = deps.idleGraceMs ?? 30_000;
  const QUIET_MS = deps.idleQuietMs ?? 10_000;
  let pollSeq = 0;
  const quietSince = new Map<string, {key: string; since: number}>();
  if (deps.runtime) {
    const previous = deps.runtime.clearSessionIdleTracking;
    deps.runtime.clearSessionIdleTracking = (sessionID: string) => {
      previous?.(sessionID);
      quietSince.delete(sessionID);
      lastAuthenticIdleAt.delete(sessionID);
      seenIdleEventIDs.delete(sessionID);
    };
  }

  const escalationInFlight = new Map<string, Promise<void>>();
  // Goals whose background pause exists in memory but whose escalation threw
  // before it was durably recorded and announced: a retry must finish the job
  // instead of mistaking the in-memory pause for a persisted one.
  const unrecordedBackgroundPauses = new WeakSet<GoalStateMachine>();

  const escalateBackgroundDeferral = async (
    sessionID: string,
  ): Promise<void> => {
    if (
      deps.runtime?.canDriveSession &&
      !deps.runtime.canDriveSession(sessionID)
    )
      return;
    // Bounded escalation: pause with an explicit receipt rather than
    // continue past an unattested completion or loop indefinitely.
    // Only active/finalizing goals can transition to paused per
    // TRANSITION_TABLE; already-paused/blocked goals keep their state
    // and stop reason. The notice/announcement is emitted only when a goal
    // actually transitioned, so repeat expiries (and sessions whose goals are
    // all paused or blocked for other reasons) stay silent.
    // Escalations for one session are serialized: a second caller waits for
    // the in-flight one instead of racing its transitions and record cleanup.
    const runtime = deps.runtime;
    if (runtime) {
      const previous = escalationInFlight.get(sessionID) ?? Promise.resolve();
      const run = previous
        .catch(() => {})
        .then(() => escalateBackgroundDeferralLocked(sessionID));
      // The queued chain must never reject: the map keeps this promise alive,
      // so an unhandled rejection would be process-fatal even when the caller
      // awaits `run` and handles its rejection.
      const settled = run
        .finally(() => {
          if (escalationInFlight.get(sessionID) === settled) {
            escalationInFlight.delete(sessionID);
          }
        })
        .catch(() => {});
      escalationInFlight.set(sessionID, settled);
      await run;
      return;
    }
    await escalateBackgroundDeferralLocked(sessionID);
  };

  const escalateBackgroundDeferralLocked = async (
    sessionID: string,
  ): Promise<void> => {
    const runtime = deps.runtime;
    if (runtime?.disposed) return;
    if (runtime?.canDriveSession && !runtime.canDriveSession(sessionID)) return;
    const observedDeferral = runtime?.backgroundDeferrals?.get(sessionID);
    // A queued escalation may run after an authoritative clear, a turnover,
    // or a resume. Only an expired deferral that is still current authorizes
    // pausing goals.
    if (
      !observedDeferral ||
      Date.now() - observedDeferral.since < MAX_BACKGROUND_WAIT_MS
    )
      return;
    const session = getSessionContext(sessionID);
    const allMachines = sessionMachines(session);
    let escalatedAny = false;
    let completed = false;
    try {
      for (const target of allMachines) {
        if (runtime?.disposed) break;
        // The deferral this escalation acts on must still be current: a clear
        // or turnover while we awaited makes the remaining transitions stale.
        if (runtime?.backgroundDeferrals?.get(sessionID) !== observedDeferral)
          break;
        // Re-check lease ownership across every await: a session this process
        // can no longer drive must not be paused, persisted, or announced.
        if (runtime?.canDriveSession && !runtime.canDriveSession(sessionID))
          break;
        if (target.isTerminal()) continue;
        const snap = target.snapshot();
        // A goal already paused for this reason was announced when it first
        // escalated; repeating the notice/announcement on every later expiry
        // only spams the conversation while the jobs finish.
        if (
          snap.status === 'paused' &&
          snap.stopReason === BACKGROUND_PAUSE_STOP_REASON
        ) {
          if (!unrecordedBackgroundPauses.has(target)) continue;
          const res = await target.mutate(() => {}, {
            source: 'idle-handler',
            detail:
              'Recorded the background-wait pause after an earlier write failed.',
            skipRevision: true,
            guard: g =>
              g.status === 'paused' &&
              g.stopReason === BACKGROUND_PAUSE_STOP_REASON &&
              runtime?.backgroundDeferrals?.get(sessionID) === observedDeferral,
          });
          if (!res.ok) continue;
          await target.addNotice(
            'background-completion-unreported',
            'Background job completion was not reported; goal paused. Resume once the job has finished.',
          );
          unrecordedBackgroundPauses.delete(target);
          escalatedAny = true;
          continue;
        }
        if (
          snap.status === 'active' ||
          snap.status === 'finalizing' ||
          snap.finalizing
        ) {
          try {
            const res = await target.transition('paused', {
              source: 'idle-handler',
              stopReason: BACKGROUND_PAUSE_STOP_REASON,
              detail:
                'A background subagent/image job did not report completion within the wait bound; resume after it finishes.',
              // Re-check under the machine lock: an authoritative clear that
              // dispatched session.idle while this transition queued consumes the
              // sole clear, and pausing here would strand the goal with no
              // further clear coming.
              guard: () =>
                runtime?.backgroundDeferrals?.get(sessionID) ===
                observedDeferral,
            });
            // Only an actual transition earns the notice and announcement; a
            // goal that changed underneath (e.g. user-paused mid-escalation)
            // stays silent and keeps its own stop reason.
            if (!res.ok) continue;
            await target.addNotice(
              'background-completion-unreported',
              'Background job completion was not reported; goal paused. Resume once the job has finished.',
            );
          } catch (error) {
            // The transition commits in memory before its write; a failed write
            // or notice leaves a pause the retry must record and announce.
            const after = target.snapshot();
            if (
              after.status === 'paused' &&
              after.stopReason === BACKGROUND_PAUSE_STOP_REASON
            )
              unrecordedBackgroundPauses.add(target);
            throw error;
          }
          unrecordedBackgroundPauses.delete(target);
          escalatedAny = true;
        }
      }
      if (escalatedAny && session) await session.persist();
      // Re-check lease ownership after the loop's awaits: a session this
      // process lost must not be announced or have its deferral records
      // cleared here.
      const lostLease =
        runtime?.canDriveSession && !runtime.canDriveSession(sessionID);
      if (lostLease) {
        escalatedAny = false;
        completed = false;
      }
      if (escalatedAny && deps.announceGoalDecision) {
        try {
          await deps.announceGoalDecision(
            sessionID,
            'A background subagent/image job did not report completion within the wait bound; goal(s) paused. Resume once the job has finished.',
          );
        } catch (error) {
          // The pause and its notices are already authoritative; a failed
          // announcement must not skip persistence or deferral cleanup.
          await logError('Failed to announce background-wait pause', error);
        }
      }
      if (!lostLease) completed = true;
    } finally {
      // Clear the deferral records only when the escalation completed and they
      // are still the exact ones it observed: a newer turnover or clear
      // recorded while this escalation was awaiting must survive, and a
      // mid-loop throw must leave the records so a later expiry can retry
      // instead of leaving active goals unprotected.
      if (
        completed &&
        observedDeferral !== undefined &&
        runtime?.backgroundDeferrals?.get(sessionID) === observedDeferral
      ) {
        runtime.backgroundDeferrals!.delete(sessionID);
        runtime.backgroundBlockedUntil.delete(sessionID);
      }
    }
  };
  if (deps.runtime) {
    deps.runtime.escalateBackgroundDeferral = escalateBackgroundDeferral;
  }

  const pollTick = async (): Promise<void> => {
    if (deps.runtime?.disposed) {
      poller.stop();
      return;
    }
    for (const sessionID of [...(deps.runtime?.sessionGoals.keys() ?? [])]) {
      try {
        if (!sessionID) continue;
        // Liveness check: synthesize idles only for sessions seen active during
        // this process lifetime, preventing resumption of un-opened persisted sessions.
        if (!deps.runtime?.liveSessions.has(sessionID)) continue;
        if (deps.runtime?.promptInFlightSessions.has(sessionID)) continue;
        if (deps.runtime?.activeContinues.has(sessionID)) continue;
        if (
          deps.runtime?.canDriveSession &&
          !deps.runtime.canDriveSession(sessionID)
        )
          continue;
        // A host-reported background job defers idles. The wall-clock deadline
        // is NOT a completion signal — only a later native idle with an empty
        // background authoritatively clears it. On expiry we keep deferring and
        // extend with backoff, until a bounded cap pauses with an explicit
        // receipt instead of driving over live work or stalling forever.
        const deferral = deps.runtime?.backgroundDeferrals?.get(sessionID);
        const backgroundDeadline =
          deps.runtime?.backgroundBlockedUntil.get(sessionID);
        if (deferral || backgroundDeadline !== undefined) {
          const now = Date.now();
          const deadline = backgroundDeadline ?? deferral!.nextRecheckAt;
          if (
            deps.runtime?.canDriveSession &&
            !deps.runtime.canDriveSession(sessionID)
          )
            continue;
          const since = deferral?.since ?? now;
          if (now - since >= MAX_BACKGROUND_WAIT_MS) {
            await escalateBackgroundDeferral(sessionID);
            continue;
          }
          // A rolling recheck deadline cannot postpone the absolute wait bound.
          if (deadline > now) continue;
          // Still within the bound: extend the deferral with bounded backoff.
          // The host's next experimental.idle with empty background clears it.
          const extensions = (deferral?.extensions ?? 0) + 1;
          const nextRecheckAt = now + Math.min(60_000, 5_000 * extensions);
          deps.runtime?.backgroundDeferrals?.set(sessionID, {
            jobKeys: deferral?.jobKeys ?? [],
            since,
            nextRecheckAt,
            extensions,
            // Extending a recheck must never re-date the surviving jobs: that
            // would restart the absolute wait bound on every extension.
            jobSince: deferral?.jobSince ?? {},
          });
          deps.runtime?.backgroundBlockedUntil.set(sessionID, nextRecheckAt);
          continue;
        }
        const session = getSessionContext(sessionID);
        if (!session) continue;
        const machines = sessionMachines(session);
        const now = Date.now();
        const retryTimes = machines
          .map(m => m.snapshot())
          .filter(
            g =>
              (g.status === 'active' || g.finalizing) &&
              typeof g.attestationRetryAt === 'number' &&
              g.attestationRetryAt > 0,
          )
          .map(g => g.attestationRetryAt!);
        const retryDue = retryTimes.some(t => t <= now);
        // Honor active attestation backoff instead of retrying early.
        if (retryTimes.length > 0 && !retryDue) continue;
        const lastReal = lastAuthenticIdleAt.get(sessionID);
        if (
          !retryDue &&
          lastReal !== undefined &&
          now - lastReal < IDLE_GRACE_MS
        )
          continue;
        const recoveryPendingHere =
          deps.runtime?.recoveryPendingSessions.has(sessionID) ?? false;
        const runnable = machines.some(m => {
          const g = m.snapshot();
          if (g.status === 'active' || g.finalizing) return true;
          // Allow recovery-pending sessions to synthesize a single idle so the
          // recovery path can execute on hosts without native idle events. A
          // `user intervention` pause is NOT re-driven here: ordinary human
          // messages no longer create one, and a legacy one requires /goal resume.
          return (
            recoveryPendingHere &&
            g.status === 'paused' &&
            g.stopReason === 'recovery' &&
            !m.isTerminal()
          );
        });
        if (!runnable) continue;

        // Quiet-window gate: prompt only after the newest assistant turn has remained
        // unchanged for QUIET_MS to avoid interrupting in-flight turns.
        const observedGoals = machines.map(machine => ({
          machine,
          goal: machine.snapshot(),
          controlEpoch: machine.currentControlEpoch,
        }));
        let messages: unknown[];
        try {
          messages = await deps.sessionApi.messages(sessionID, {limit: 5});
        } catch (error) {
          // No quiet-window observation was obtained. A failing host read must
          // not synthesize idle, but it also must not leave an active goal
          // silently stranded on hosts without a native idle event channel.
          quietSince.delete(sessionID);
          await logError(
            'Failed to read session state during idle polling',
            error,
          );
          for (const {machine, goal, controlEpoch} of observedGoals) {
            await recordIdleReadFailure(
              sessionID,
              session,
              machine,
              deps,
              {...goal, controlEpoch},
              error,
            );
          }
          continue;
        }
        if (!Array.isArray(messages) || messages.length === 0) continue;

        // Host versions return session.messages() in differing orders (v2 is desc,
        // older v1 is asc), and v2 appends non-conversational lifecycle rows
        // (such as `{role: "idle"}`) after the assistant turn. Filter to
        // conversational turns before selecting the newest message so a trailing
        // `idle` row never hides the settled assistant reply (while a trailing
        // `user` message still holds polling until the assistant answers).
        const conversational = messages.filter(m => {
          const r =
            (m as {info?: {role?: string}; role?: string} | null)?.info?.role ??
            (m as {role?: string} | null)?.role;
          return r === 'user' || r === 'assistant' || r === 'agent';
        });
        const newest = findNewestMessage(conversational) as {
          info?: {role?: string};
          role?: string;
        } | null;
        if (!newest) continue;
        const role = newest.info?.role ?? newest.role;
        if (role !== 'assistant' && role !== 'agent') continue;

        // Settled-turn gate: ensure the newest turn has completed before synthesizing
        // idle, provided the host supports completion metadata.
        if (hostReportsCompletion(conversational) && !messageIsSettled(newest))
          continue;
        const messageID = getMessageID(newest);
        if (!messageID) continue;
        if (!retryDue) {
          const key = `${messageID}:${outputTokensForMessage(newest) ?? 0}`;
          const prev = quietSince.get(sessionID);
          const verdict = evaluateQuietWindow(prev, Date.now(), key, QUIET_MS);
          quietSince.set(sessionID, verdict.next);
          if (!verdict.fire) continue;
        }

        deps.runtime?.liveSessions.add(sessionID);
        await hooksObject.event!({
          type: 'session.idle',
          sessionID,
          id: `${POLL_EVENT_PREFIX}${pollSeq++}`,
        });
      } catch {
        // Isolate failures to individual sessions to keep the sweep running.
      }
    }
  };

  const poller = createIdlePoller(deps.idlePollerIntervalMs ?? 5_000, pollTick);
  if (deps.idlePoller !== false) poller.start();

  return hooksObject;
}
