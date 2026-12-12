/**
 * Per-hook handler factories of the hooks layer.
 *
 * Each factory accepts the shared HookHandlerContext built once per createHooks
 * call and returns the hook function for one event name.
 */

import {pauseSession} from './activation-stops.ts';
import type {GoalStateMachine, TransitionSource} from './state-machine.ts';
import {TERMINAL_STATUSES} from './state-machine.ts';
import {contextTokens} from './accounting.ts';
import type {HookDeps, PluginHooks, SessionContext} from './hooks-types.ts';
import {POLL_EVENT_PREFIX} from './hooks-types.ts';
import {
  detectTerminalEvent,
  messageInfoFromEvent,
  rememberSessionUsage,
  trackTokenUsage,
} from './hooks-usage.ts';
import {
  orderRunnableGoals,
  processIdleEvent,
  scheduleSessionIdle,
  settlementPending,
} from './hooks-idle.ts';
import {buildSystemBlock, goalPromptTag} from './steering.ts';
import {
  isCommandTemplateEcho,
  isExplicitStopMessage,
  recordSlashEchoMessage,
} from './command-dispatch.ts';
import {
  SELF_RESOLVING_STOP_REASONS,
  USER_INTERVENTION_STOP_REASON,
} from './status-label.ts';
import {escapeGoalText} from './escape.ts';
import {isCommandReceipt} from './commands-format.ts';
import {BACKGROUND_PAUSE_STOP_REASON} from './background-deferral.ts';
import {captureRunBaseline} from './handback.ts';
import {messageCreatedAt} from './message-helpers.ts';
import {humanText} from './human-turn.ts';
import {interruptForInput} from './hooks-human-input.ts';
import {isInternalAgent} from './agent-resolve.ts';
import {brakeCeiling, brakeCeilingFormatted} from './brake-format.ts';
import {copyGoalsToForkedSession, extractForkParentID} from './fork-bind.ts';
import {
  addToCappedIDSet,
  canInterruptPrompt,
  recordEventInputDelivery,
  resolveInputDeliveryFields,
} from './session-runtime.ts';
import {
  COMPACTION_LOOP_STOP_REASON,
  COMPACTION_LOOP_THRESHOLD,
  COMPACTION_LOOP_WINDOW_MS,
  inCompactionLoop,
  recordCompactionTimestamp,
} from './hooks-compaction.ts';

/**
 * Everything a per-hook factory needs that must exist exactly once per
 * createHooks call. Built in hooks.ts and threaded through, so handler state
 * (idle deduplication, fork bindings, and the poller's authentic-idle view)
 * is not duplicated per handler.
 */
export interface HookHandlerContext {
  deps: HookDeps;
  getSessionContext: (sessionID: string) => SessionContext | undefined;
  getLoopPolicy: () => import('./continuation-loop.ts').LoopPolicy;
  commandName: string;
  logError: (message: string, error?: unknown) => Promise<void>;
  sessionMachines: (session: SessionContext | undefined) => GoalStateMachine[];
  seenIdleEventIDs: Map<string, Set<string>>;
  forkedSessions: Set<string>;
  lastAuthenticIdleAt: Map<string, number>;
}

export function createChatParamsHook(
  ctx: HookHandlerContext,
): NonNullable<PluginHooks['chat.params']> {
  const {deps, getSessionContext} = ctx;
  return async input => {
    if (!input?.sessionID) return;
    if (deps.runtime?.disposed) return;

    // Liveness: a dispatched turn is host evidence the session is live.
    // chat.params fires per real turn; no synthetic path delivers it,
    // so no synthetic guard is needed here.
    if (typeof input.sessionID === 'string' && input.sessionID.trim()) {
      deps.runtime?.liveSessions.add(input.sessionID);
    }
    const session = getSessionContext(input.sessionID);
    if (!session) return;
    const machine = session.getMachine();
    if (machine) {
      // Capture the run-scoped baseline as soon as the working directory is known,
      // ensuring the handback diff reports only what this goal modified and
      // excludes preexisting in-flight modifications (HANDBACK-SCOPE-1).
      const current = machine.snapshot();
      const captureCwd =
        current.executionContext?.cwd ??
        deps.workspaceDirectory ??
        process.cwd();
      const needsBaseline = current.baseline == null;
      const baseline = needsBaseline
        ? await captureRunBaseline(captureCwd)
        : null;
      if (current.executionContext?.cwd && !baseline) return;
      try {
        await machine.mutate(
          goal => {
            if (!goal.executionContext?.cwd) {
              // Exclude internal host agents: recording an internal name would resurface
              // via executionContext fallbacks on subsequent dispatches.
              const agent = isInternalAgent(input.agent)
                ? goal.executionContext?.agent
                : input.agent;
              goal.executionContext = {
                ...goal.executionContext,
                agent,
                model: input.model,
                cwd: captureCwd,
              };
            }
            if (goal.baseline == null && baseline) goal.baseline = baseline;
          },
          {
            source: 'chat-message',
            detail: 'Captured execution context',
            skipRevision: true,
            guard: goal => goal.runId === current.runId,
          },
        );
      } catch (error) {
        // This hook runs inside v1 model preparation. A storage error must
        // not reject the user's turn, including a command reporting it.
        await deps.logError('Could not save the goal execution context', error);
      }
    }
  };
}

// A host abort affects the current turn. A human stop applies to the queue too.
const TERMINAL_PAUSE_REASONS = new Set([
  BACKGROUND_PAUSE_STOP_REASON,
  'recovery',
]);
const EXPLICIT_STOP_REASONS = new Set([
  USER_INTERVENTION_STOP_REASON,
  ...SELF_RESOLVING_STOP_REASONS,
]);

export function createChatMessageHook(
  ctx: HookHandlerContext,
): NonNullable<PluginHooks['chat.message']> {
  const {deps, getSessionContext, commandName, sessionMachines} = ctx;
  return async (input, output) => {
    if (!input?.sessionID) return;
    if (deps.runtime?.disposed) return;

    const parts = Array.isArray(output?.parts) ? output.parts : [];
    const text = humanText(parts);
    if (!text) return;

    // v1 sends the rendered command parts through chat.message. The host
    // may have minted the message ID after receiving the slash command.
    if (
      text === `/${commandName}` ||
      text.startsWith(`/${commandName} `) ||
      isCommandReceipt(text) ||
      isCommandTemplateEcho(text)
    ) {
      recordSlashEchoMessage(
        input.sessionID,
        output?.message?.id ?? input.messageID,
      );
      return;
    }

    // Latest user instruction takes precedence session-wide: only an explicit stop
    // directive pauses a goal. Ordinary steering text is NOT a pause — the idle path
    // holds the next continuation for the unanswered human turn (see
    // decideContinuation's `wait`), and the goal stays active so its objective keeps
    // its place in the system prompt. Recording the intervention below still fences
    // kickoff admission and command dispatch against this turn.
    const explicitStop = isExplicitStopMessage(text);
    if (deps.runtime?.canDriveSession?.(input.sessionID) === false) return;
    const session = getSessionContext(input.sessionID);
    const all = sessionMachines(session);
    // 1.x supplies the creation time on the message. 2.x supplies it on the event.
    const eventCreatedAt =
      input.eventCreatedAt ?? messageCreatedAt(output?.message) ?? undefined;
    const messageID =
      input.messageID ??
      output.message?.id ??
      parts
        .map(p => (p as {metadata?: {inputID?: string}})?.metadata?.inputID)
        .find(id => typeof id === 'string');
    const {machines, sessionWide, accepts, clearRetries} = interruptForInput(
      deps.runtime,
      session,
      input.sessionID,
      all,
      {text, messageID, explicitStop, eventCreatedAt},
    );
    if (
      sessionWide &&
      explicitStop &&
      deps.runtime &&
      canInterruptPrompt(deps.runtime, input.sessionID, eventCreatedAt)
    ) {
      // The host already steers ordinary input into its running turn. Interrupt
      // only an explicit stop: interrupting ordinary input can discard the
      // host's pending turn and produces a terminal execution event.
      void Promise.resolve()
        .then(() => deps.sessionApi.abort?.(input.sessionID))
        .catch(() => {});
    }

    if (!explicitStop) {
      if (await clearRetries()) await session?.persist();
      return;
    }

    if (!session) return;
    await pauseSession(deps.runtime, session, machines, {
      stopReason: 'explicit pause',
      detail:
        'Paused by an explicit stop directive. Run /goal resume to continue.',
      stopReasons: EXPLICIT_STOP_REASONS,
      applies: accepts,
    });
  };
}

export function createSystemTransformHook(
  ctx: HookHandlerContext,
): NonNullable<PluginHooks['experimental.chat.system.transform']> {
  const {deps, getSessionContext, commandName, sessionMachines} = ctx;
  return async (input, output) => {
    if (!input?.sessionID || !output) return;
    if (deps.runtime?.disposed) return;
    const session = getSessionContext(input.sessionID);
    if (!session) return;
    const machines = sessionMachines(session);

    // Describe all non-terminal goals, prioritizing the focused goal to prevent
    // tools like `update_goal` from settling the wrong goal when multiple are active.
    const focusedId =
      deps.runtime?.focusedGoalId.get(input.sessionID) ??
      session.getMachine()?.state.goalId;
    const described = machines
      .filter(m => !m.isTerminal())
      .slice()
      .sort((a, b) =>
        a.state.goalId === focusedId
          ? -1
          : b.state.goalId === focusedId
            ? 1
            : 0,
      );
    if (described.length === 0) return;

    // 1.x reads its original array after the hook returns.
    const systemBlocks = Array.isArray(output.system)
      ? output.system
      : (output.system = []);

    // Preserve prompt prefix cache across turns by avoiding turn-volatile fields.
    const availability = deps.verifierAvailability ?? 'unavailable';

    // Deduplicate by goal ID rather than exact string equality in case the host
    // modifies injected prompt blocks.
    const fresh = described.filter(m => {
      const tag = goalPromptTag(m.state.goalId);
      return !systemBlocks.some(
        existing => typeof existing === 'string' && existing.includes(tag),
      );
    });
    if (fresh.length === 0) return;

    systemBlocks.unshift(
      ...fresh.map(m =>
        buildSystemBlock(m.snapshot(), commandName, availability),
      ),
    );
  };
}

export function createCompactingHook(
  ctx: HookHandlerContext,
): NonNullable<PluginHooks['experimental.session.compacting']> {
  const {deps, getSessionContext} = ctx;
  return async (input, output) => {
    if (!input?.sessionID || !output) return;
    if (deps.runtime?.disposed) return;
    const session = getSessionContext(input.sessionID);
    if (!session) return;
    const machine = session.getMachine();
    if (!machine) return;
    const goal = machine.snapshot();

    const recentHistory = goal.history
      .slice(-5)
      .map(h => `  ${h.type}: ${escapeGoalText(h.detail)}`);
    const summary = [
      `<goal_context id="${goal.goalId}">`,
      `Objective: ${escapeGoalText(goal.condition)}`,
      goal.successCriteria
        ? `Success criteria: ${escapeGoalText(goal.successCriteria)}`
        : '',
      goal.constraints
        ? `Constraints: ${escapeGoalText(goal.constraints)}`
        : '',
      `Status: ${goal.status}`,
      `Turns: ${goal.turnCount}/${brakeCeiling(goal.maxTurns)}`,
      `Tokens: ${contextTokens(goal).toLocaleString()}/${brakeCeilingFormatted(goal.maxTokens, n => n.toLocaleString())}`,
      goal.lastCheckpoint
        ? `Last checkpoint: ${escapeGoalText(goal.lastCheckpoint.summary)}`
        : '',
      recentHistory.length > 0
        ? `Recent events:\n${recentHistory.join('\n')}`
        : '',
      '</goal_context>',
    ]
      .filter(Boolean)
      .join('\n');

    if ('context' in output && Array.isArray(output.context)) {
      output.context.push(summary);
    } else if ('parts' in output && Array.isArray(output.parts)) {
      output.parts.push({type: 'text', text: summary});
    }
  };
}

export function createEventHook(
  ctx: HookHandlerContext,
): NonNullable<PluginHooks['event']> {
  const {
    deps,
    getSessionContext,
    getLoopPolicy,
    logError,
    sessionMachines,
    seenIdleEventIDs,
    forkedSessions,
    lastAuthenticIdleAt,
  } = ctx;
  return async (event, idleGuard, terminalTarget) => {
    const eventType = event?.type;
    if (!eventType) return;
    if (deps.runtime?.disposed) return;

    const sessionID = (event?.sessionID ?? event?.properties?.sessionID) as
      string | undefined;
    const runtime = deps.runtime;

    // Guard against modifying sessions not owned by this process host instance.
    // Unchecked state mutations would otherwise overwrite valid session token metrics.
    // Delivery recording also stays below this guard: unowned sessions must not
    // allocate entries in the runtime's per-session delivery sets.
    if (
      sessionID &&
      runtime?.canDriveSession &&
      !runtime.canDriveSession(sessionID)
    )
      return;

    // Record inbox delivery mode so the idle path can tell interrupting ("steer")
    // input from queued ("queue") input. OpenCode 2.x emits session.inbox.enqueued
    // (item.delivery) and session.inbox.delivery.changed (delivery); newer hosts
    // emit session.input.admitted (input.delivery) / session.input.queued /
    // session.input.steered (mode implied by the event type). One shared helper
    // resolves the fields; the id field is inboxID on the inbox events and
    // inputID on the input events.
    if (
      sessionID &&
      (eventType === 'session.inbox.enqueued' ||
        eventType === 'session.inbox.delivery.changed' ||
        eventType === 'session.input.admitted' ||
        eventType === 'session.input.queued' ||
        eventType === 'session.input.steered')
    ) {
      recordEventInputDelivery(
        runtime,
        (event?.properties ?? event ?? {}) as Record<string, unknown>,
        eventType,
        sessionID,
      );
      const {id: inputID, delivery} = resolveInputDeliveryFields(
        (event?.properties ?? event ?? {}) as Record<string, unknown>,
        eventType,
        sessionID,
      );
      const hasLiveGoal = (runtime?.sessionGoals.get(sessionID) ?? []).some(
        m => !m.isTerminal(),
      );
      if (inputID && delivery === 'queue' && !hasLiveGoal && runtime) {
        addToCappedIDSet(runtime.surfacedQueuedMessageIDs, sessionID, inputID);
      }
    }

    // Track liveness for sessions delivered directly by the host in this process.
    // Exclude synthetic poller IDs so stale sessions are not inadvertently marked live.
    const pollerSyntheticID =
      typeof event?.id === 'string' && event.id.startsWith(POLL_EVENT_PREFIX);
    if (
      !pollerSyntheticID &&
      sessionID &&
      typeof sessionID === 'string' &&
      sessionID.trim()
    ) {
      runtime?.liveSessions.add(sessionID);
    }

    // Host v2 emits ephemeral `session.usage.updated` containing session-cumulative
    // values rather than per-step deltas. TrackTokenUsage translates running totals
    // into deltas to prevent quadratic budget inflation.
    if (eventType === 'session.usage.updated' && sessionID) {
      // Flag that the host publishes usage events directly so the idle loop
      // does not double-count by reading tokens from message histories.
      runtime?.usageEventsObserved.add(sessionID);
      try {
        const props = (event?.properties ?? {}) as Record<string, unknown>;
        const tokens = (props.tokens ?? {}) as Record<string, unknown>;
        // Use a static key `${sessionID}#usage` to track cumulative deltas against prior totals.
        const message = {
          id: `${sessionID}#usage`,
          role: 'assistant',
          info: {tokens, cost: props.cost},
        };
        const session = getSessionContext(sessionID);
        const machines = sessionMachines(session);
        const targets = machines.filter(m => !m.isTerminal());
        if (targets.length === 0 && runtime) {
          rememberSessionUsage(runtime, sessionID, message);
        } else if (targets.length > 0) {
          await trackTokenUsage(
            sessionID,
            message as Record<string, unknown>,
            targets,
            runtime,
            session,
            true,
            message =>
              deps.announceGoalDecision?.(sessionID, message) ??
              Promise.resolve(),
          );
        }
      } catch (error) {
        await logError('session.usage.updated handler error', error);
      }
    }

    if (eventType === 'message.updated' && sessionID) {
      runtime?.usageEventsObserved.add(sessionID);
      try {
        const message = messageInfoFromEvent(event);
        if (message) {
          const session = getSessionContext(sessionID);
          // Conversation context is shared across the session, so all non-terminal goals accrue usage.
          const machines = sessionMachines(session);
          const targets = machines.filter(m => !m.isTerminal());
          if (targets.length > 0) {
            await trackTokenUsage(
              sessionID,
              message,
              targets,
              runtime,
              session,
            );
          }
        }
      } catch (error) {
        await logError('message.updated handler error', error);
      }
    }

    const terminal = detectTerminalEvent(event);
    if (terminal?.sessionID) {
      try {
        const session = getSessionContext(terminal.sessionID);
        if (session) {
          await pauseSession(runtime, session, sessionMachines(session), {
            stopReason: terminal.stopReason,
            detail: terminal.detail,
            interrupted: terminal.interrupted,
            stopReasons: TERMINAL_PAUSE_REASONS,
            applies: terminalTarget,
          });
        }
      } catch (error) {
        await logError('Terminal event handler error', error);
      }
      return;
    }

    if (eventType === 'session.compacted' && sessionID) {
      try {
        if (runtime)
          recordCompactionTimestamp(
            runtime.compactionTimestamps,
            sessionID,
            Date.now(),
          );
        const session = getSessionContext(sessionID);
        // Reset tracking state across all goals in the session to clear stale baselines.
        const machines = sessionMachines(session);
        for (const machine of machines) {
          await machine.mutate(
            g => {
              // Retain total token spend in compactionBaselineTokens so context budget
              // boundaries and wrapup notices persist across compactions.
              g.compactionBaselineTokens += g.totalTokens;
              g.messageIDs = new Set();
              g.totalTokens = 0;
              g.budgetWrapupSent = false;
              g.continuationClaim = null;
              g.lastAssistantMessageID = '';
              g.lastAssistantText = '';
              g.noProgressTurns = 0;
              g.noToolCallTurns = 0;
              g.lastCountedProgressMessageID = '';
              g.stalledTurnCounted = false;
              g.lastNoToolCallMessageID = '';
              g.lastTriagedAssistantMessageID = '';
            },
            {
              source: 'system-transform',
              detail: 'Reset token tracking after compaction',
              skipRevision: true,
            },
          );
        }
        if (machines.length > 0) {
          await session!.persist();
        }
      } catch (error) {
        await logError('Compaction handler error', error);
      }
      return;
    }

    // In v2, compaction settlements occur via `session.compaction.ended`/`failed`
    // without emitting `session.compacted`. Total tokens in v2 is a monotonic maximum
    // of cumulative usage, so avoid resetting tokens to prevent double-counting.
    if (
      (eventType === 'session.compaction.ended' ||
        eventType === 'session.compaction.failed') &&
      sessionID
    ) {
      if (runtime)
        recordCompactionTimestamp(
          runtime.compactionTimestamps,
          sessionID,
          Date.now(),
        );
      return;
    }

    if (eventType === 'session.execution.failed') {
      if (sessionID && typeof sessionID === 'string') {
        // A model hook can reject a late cancelled kickoff after a replacement
        // goal has become active. Its owned receipt is not a provider failure
        // of that newer goal and must not change its admission revision.
        if (
          runtime?.isKickoffCancellationError?.(
            sessionID,
            event?.properties?.error,
          )
        )
          return;
        const session = getSessionContext(sessionID);
        const machines = sessionMachines(session);
        let changed = false;
        for (const machine of machines) {
          // The failure belongs to the activation that was running when
          // the host settled. Either lock can yield to a newer user control.
          const epoch = machine.currentControlEpoch;
          const attempt = machine.state.lastContinueAt;
          const ownsFailure = () =>
            !runtime?.disposed &&
            machine.currentControlEpoch === epoch &&
            machine.state.lastContinueAt === attempt &&
            runtime?.canDriveSession?.(sessionID) !== false &&
            (machine.state.status === 'active' || machine.state.finalizing) &&
            sessionMachines(session).includes(machine) &&
            (!terminalTarget || terminalTarget(machine));
          if (!ownsFailure()) continue;
          const charged = await machine.mutate(
            g => {
              g.promptFailures += 1;
              g.executionFailures = (g.executionFailures ?? 0) + 1;
              // Preparation and auto-compaction can fail before a new
              // assistant exists. The same turn must be retryable on idle.
              if (g.continuationClaim?.runId === g.runId) {
                g.continuationClaim = null;
                g.finalizing = false;
              }
              const errDetail =
                (event?.properties?.error as {message?: string})?.message ||
                'Stream execution failed';
              g.lastStatus = `Provider error: ${errDetail}`;
            },
            {
              source: 'idle-handler',
              detail: 'Provider stream failed',
              guard: ownsFailure,
            },
          );
          if (!charged.ok) continue;
          const snap = machine.snapshot();
          const maxFailures = deps.defaultOpts?.maxPromptFailures ?? 3;
          if (snap.promptFailures >= maxFailures) {
            await machine.transition('paused', {
              source: 'idle-handler',
              expectedRevision: charged.revision,
              guard: () =>
                machine.currentControlEpoch === charged.controlEpoch &&
                ownsFailure(),
              stopReason: 'execution failure',
              detail: `Paused after ${snap.promptFailures} consecutive provider stream failures.`,
            });
          }
          changed = true;
        }
        if (changed) await session!.persist();
      }
      return;
    }

    const isIdleEvent =
      eventType === 'session.idle' ||
      eventType === 'session.execution.succeeded' ||
      (eventType === 'session.status' &&
        (event?.properties?.status as {type?: string})?.type === 'idle');

    if (
      isIdleEvent &&
      sessionID &&
      runtime?.canDriveSession &&
      !runtime.canDriveSession(sessionID)
    ) {
      return;
    }

    // In v2 session forks, duplicate active goals into the fork while keeping parent goals intact.
    // Bound once per session fork ID to ensure idempotent copying.
    if (eventType === 'session.forked' && sessionID) {
      if (forkedSessions.has(sessionID)) return;
      forkedSessions.add(sessionID);

      const parentSessionID = extractForkParentID(event?.properties);
      if (parentSessionID) {
        if (
          runtime?.canDriveSession &&
          !runtime.canDriveSession(parentSessionID)
        )
          return;
        const parent = getSessionContext(parentSessionID);
        const fork = getSessionContext(sessionID);
        if (parent && fork) {
          const existingForkGoals = sessionMachines(fork);
          if (existingForkGoals.length > 0) return;
          const sourceGoals = (parent.listMachines?.() ?? [])
            .map(m => m.state)
            .filter(g => !TERMINAL_STATUSES.has(g.status));
          if (sourceGoals.length > 0) {
            try {
              const acquiring = runtime?.prepareMutation?.(sessionID);
              if (acquiring && (await acquiring)) return;
              if (sessionMachines(fork).length) return;
              await copyGoalsToForkedSession({
                sourceGoals,
                target: fork,
                parentSessionID,
                createdAt: Date.now(),
                focusedGoalId: parent.getMachine()?.state.goalId,
              });
              await fork.persist();
            } catch (error) {
              await logError('Failed to copy goals into forked session', error);
            }
          }
        }
      }
      return;
    }

    if (!isIdleEvent || idleGuard?.() === false) return;
    if (!sessionID || typeof sessionID !== 'string') return;

    const eventID = event?.id;
    if (eventID) {
      const sessionEventIDs =
        seenIdleEventIDs.get(sessionID) ?? new Set<string>();
      if (sessionEventIDs.has(eventID)) return;
      sessionEventIDs.add(eventID);
      seenIdleEventIDs.set(sessionID, sessionEventIDs);
      if (sessionEventIDs.size > 256) {
        sessionEventIDs.delete(sessionEventIDs.values().next().value!);
      }

      // Maintain a global upper bound on tracked event IDs across all sessions.
      let totalEventIDs = 0;
      for (const ids of seenIdleEventIDs.values()) totalEventIDs += ids.size;
      while (totalEventIDs > 256) {
        const oldestSessionID = seenIdleEventIDs.keys().next().value;
        if (oldestSessionID === undefined) break;
        const oldestIDs = seenIdleEventIDs.get(oldestSessionID);
        const oldestID = oldestIDs?.values().next().value;
        if (oldestIDs && oldestID !== undefined) {
          oldestIDs.delete(oldestID);
          totalEventIDs--;
          if (oldestIDs.size === 0) seenIdleEventIDs.delete(oldestSessionID);
        } else {
          seenIdleEventIDs.delete(oldestSessionID);
        }
      }
    }

    const session = getSessionContext(sessionID);
    if (!session) return;

    // Authentic host idles reset the poller's grace window. Synthetic poll events
    // do not update this timestamp because liveness is managed directly in the poller sweep.
    const isSyntheticPollEvent =
      typeof eventID === 'string' && eventID.startsWith(POLL_EVENT_PREFIX);
    if (!isSyntheticPollEvent) {
      lastAuthenticIdleAt.set(sessionID, Date.now());
    }

    await scheduleSessionIdle(runtime, sessionID, idleGuard, () =>
      driveGoals(
        session,
        sessionID,
        eventType,
        isSyntheticPollEvent,
        idleGuard,
      ),
    );
  };

  async function driveGoals(
    session: SessionContext,
    sessionID: string,
    eventType: string,
    isSyntheticPollEvent: boolean,
    idleGuard?: () => boolean,
  ) {
    const {runtime} = deps;
    // Drive all non-terminal goals upon idle; focus state is for presentation rather than execution gating.
    // Keep a retiring card available for reports and control through
    // commit, without running its work or spending its recovery registration.
    const retiring = (m: GoalStateMachine) =>
      runtime?.pendingReplacements?.get(sessionID)?.targets.includes(m);
    const machines = sessionMachines(session).filter(m => !retiring(m));
    if (machines.length === 0) return;

    // Recovered active goals are paused during hydration to clear transient claims.
    // Only re-arm recovery-paused goals on the initial idle; user-paused or brake-paused goals remain paused.
    const sessionLive = deps.runtime?.liveSessions.has(sessionID) ?? false;
    if (!sessionLive && !runtime?.pendingReplacements?.has(sessionID)) {
      deps.runtime?.recoveryPendingSessions.delete(sessionID);
    }
    const recoveryPending =
      deps.runtime?.recoveryPendingSessions.has(sessionID) ?? false;
    const rearmSource: TransitionSource = isSyntheticPollEvent
      ? 'poll-idle'
      : 'idle-handler';
    const rearmOrigin = isSyntheticPollEvent
      ? 'the host reported no idle, so the poller inferred one from a quiet turn'
      : 'the host reported the turn idle';

    const ownsIdle = (machine: GoalStateMachine) =>
      !retiring(machine) &&
      idleGuard?.() !== false &&
      !runtime?.disposed &&
      runtime?.canDriveSession?.(sessionID) !== false &&
      sessionMachines(session).includes(machine);
    if (recoveryPending) {
      for (const machine of machines) {
        const g = machine.snapshot();
        if (
          g.status === 'paused' &&
          g.stopReason === 'recovery' &&
          !machine.isTerminal()
        ) {
          await machine.transition('active', {
            source: rearmSource,
            stopReason: '',
            detail: `Resumed automatically when the restored session became idle (${rearmOrigin}).`,
            keepRecoveryBudget: true,
            guard: goal =>
              ownsIdle(machine) &&
              runtime?.recoveryPendingSessions.has(sessionID) === true &&
              goal.status === 'paused' &&
              goal.stopReason === 'recovery',
          });
        }
      }
      if (idleGuard?.() === false) return;
      if (
        !sessionMachines(session).some(m => m.state.stopReason === 'recovery')
      )
        deps.runtime?.recoveryPendingSessions.delete(sessionID);
      await session.persist();
    }

    // A goal paused only because background work outlived the wait bound
    // re-arms on the next authentic `session.idle`: on v2 hosts that event is
    // the empty-background clear from `experimental.idle`, proving the jobs
    // finished. `session.execution.succeeded`/`session.status` idles carry no
    // background observation (control-only executions succeed while jobs still
    // run), and poller-synthesized idles prove nothing either — neither
    // re-arms. User pauses keep their stop reason and stay put.
    if (!isSyntheticPollEvent && eventType === 'session.idle') {
      let rearmedAny = false;
      for (const machine of machines) {
        const g = machine.snapshot();
        if (
          g.status === 'paused' &&
          g.stopReason === BACKGROUND_PAUSE_STOP_REASON &&
          !machine.isTerminal() &&
          !(deps.runtime?.backgroundDeferrals?.has(sessionID) ?? false) &&
          (deps.runtime?.backgroundBlockedUntil.get(sessionID) ?? 0) <=
            Date.now()
        ) {
          const rearmed = await machine.transition('active', {
            source: rearmSource,
            stopReason: '',
            detail:
              'Resumed automatically when the host reported the turn idle with no blocking background work.',
            // Only a user resume grants a fresh recovery budget.
            keepRecoveryBudget: true,
            // Re-check under the machine lock: an explicit stop or a new
            // deferral may have landed after the snapshot above.
            guard: g =>
              ownsIdle(machine) &&
              g.status === 'paused' &&
              g.stopReason === BACKGROUND_PAUSE_STOP_REASON &&
              !(deps.runtime?.backgroundDeferrals?.has(sessionID) ?? false) &&
              (deps.runtime?.backgroundBlockedUntil.get(sessionID) ?? 0) <=
                Date.now(),
          });
          if (rearmed.ok) rearmedAny = true;
        }
      }
      if (rearmedAny) await session.persist();
    }

    // Retry the checkpoint before looking for runnable goals. Promotion
    // checks the exact queued slot under lock. Never replay a wrap-up prompt.
    if (
      !runtime?.pendingReplacements?.has(sessionID) &&
      settlementPending(machines, session)
    ) {
      try {
        await session.recoverSettlements?.();
      } catch (error) {
        await logError('Failed to finish checkpointing a settled goal', error);
      }
    }

    // Only goals that are already runnable are driven on idle. A `paused` goal —
    // including a legacy `user intervention` pause from before the pause removal —
    // requires an explicit `/goal resume`; ordinary human messages no longer
    // create one, so nothing here has to re-arm it.
    const runnable = orderRunnableGoals(machines, session, deps);
    if (runnable.length === 0 || idleGuard?.() === false) return;
    await session.persist();
    if (idleGuard?.() === false) return;

    // Compaction-loop brake: pause execution if the session has undergone repeated
    // compaction cycles within the configured time window to prevent token exhaustion loops.
    if (
      runtime &&
      inCompactionLoop(runtime.compactionTimestamps, sessionID, Date.now())
    ) {
      const minutes = Math.round(COMPACTION_LOOP_WINDOW_MS / 60_000);
      let pausedAny = false;
      for (const machine of machines) {
        const snap = machine.snapshot();
        if (snap.status !== 'active' && !snap.finalizing) continue;
        const paused = await machine.transition('paused', {
          source: 'idle-handler',
          guard: g =>
            ownsIdle(machine) && (g.status === 'active' || g.finalizing),
          stopReason: COMPACTION_LOOP_STOP_REASON,
          detail:
            `Paused after ${COMPACTION_LOOP_THRESHOLD} compactions in ${minutes} minutes — ` +
            'the session appears stuck in a compaction loop. Interrupt the session, then run /goal resume.',
        });
        if (!paused.ok) continue;
        await machine.addNotice(
          'compaction-loop',
          'Auto-continue paused: the session is compacting repeatedly without settling.',
        );
        pausedAny = true;
      }
      if (pausedAny) {
        runtime.compactionTimestamps.delete(sessionID);
        if (deps.announceGoalDecision) {
          await deps.announceGoalDecision(
            sessionID,
            `Goal auto-continue paused: ${COMPACTION_LOOP_THRESHOLD} compactions in ${minutes} minutes (compaction loop).`,
          );
        }
        await session.persist();
      }
      return;
    }

    const controls = new Map(
      machines.map(machine => [machine, machine.currentControlEpoch]),
    );
    const policy = getLoopPolicy();
    for (const machine of runnable) {
      const snap = machine.snapshot();
      if (snap.status !== 'active' && !snap.finalizing) continue;
      try {
        if (!ownsIdle(machine)) continue;
        await processIdleEvent(sessionID, session, machine, policy, {
          ...deps,
          idleGuard,
        });
        // Completion consumes no host turn. Use this idle for the exact
        // promoted step, unless a newer command or host turn took over.
        // Budget exhaustion sends a wrap-up and must await its own idle.
        const {status, successorStepId} = machine.state;
        if (
          status !== 'complete' ||
          !successorStepId ||
          sessionMachines(session).includes(machine)
        )
          continue;
        // Replacing a queued step during verification keeps its slot but
        // changes the machine. A new machine starts at epoch zero, so a
        // later user control still invalidates this idle.
        const next = sessionMachines(session).find(
          m => (m.state.sequenceStepId ?? m.state.goalId) === successorStepId,
        );
        if (
          next &&
          !runnable.includes(next) &&
          next.state.status === 'active' &&
          next.currentControlEpoch === (controls.get(next) ?? 0)
        )
          runnable.push(next);
      } catch (error) {
        await logError(`Continuation loop error (${snap.goalId})`, error);
      }
    }
  }
}
