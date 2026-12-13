/**
 * Session idle event handler (`processIdleEvent`) and its sleep helper.
 * Coordinates continuation decisions, progress tracking, and human intervention detection.
 */

import type {GoalState, GoalStateMachine} from './state-machine.ts';
import {awaitsPromotion} from './goal-types.ts';
import type {IdleContext, LoopPolicy} from './continuation-loop.ts';
import {isLowProgressTurn} from './continuation-loop.ts';
import type {HookDeps, SessionContext} from './hooks-types.ts';
import {cumulativeSessionUsageMessage, trackTokenUsage} from './hooks-usage.ts';
import {isSessionGoneError} from './hooks-errors.ts';
import {executeDecision} from './hooks-decision.ts';
import {
  assistantTurnKey,
  chronologicalMessages,
  detectRepetitiveDegeneration,
  findLatestAssistantMessage,
  getMessageDelivery,
  getMessageID,
  getTextFromParts,
  getThinkingTokens,
  messageHasToolCall,
  sliceCurrentCycleMessages,
  windowHasToolCallNewerThan,
} from './message-helpers.ts';
import {
  normalizeInheritedAgentForPrompt,
  pickInheritableAgent,
  stripAgentListSortPrefix,
} from './agent-resolve.ts';
import {
  isCommandTemplateEcho,
  isExplicitStopMessage,
  isSlashEchoMessage,
} from './command-dispatch.ts';
import {outputTokensForMessage} from './accounting.ts';
import {summarizeText} from './child-session-verifier.ts';
import {
  type HumanMessage,
  humanTurnPending,
  observeHumanTurn,
  readHumanMessage,
} from './human-turn.ts';
import {interruptForInput} from './hooks-human-input.ts';
import {isCommandReceipt} from './commands-format.ts';

export function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    // Bun schedules an overflowing timeout after 1 ms. Keep long cooldowns
    // cancellable and within the signed 32-bit delay on every arm.
    const arm = () => {
      const interval = Math.min(ms, 0x7fffffff);
      ms -= interval;
      return setTimeout(wake, interval);
    };
    const wake = () => {
      if (ms > 0) {
        timer = arm();
        return;
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    };
    let timer = arm();
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

/** A terminal step awaiting a checkpoint still owns work, even with an
 * otherwise paused queue. Match the same predecessor as startup recovery. */
export function settlementPending(
  machines: GoalStateMachine[],
  session: SessionContext,
): boolean {
  if (!session.recoverSettlements) return false;
  if (machines.some(m => m.state.status === 'complete')) return true;
  const first = machines.findIndex(m => !m.isTerminal());
  return (
    first > 0 &&
    session.isOrdered() &&
    awaitsPromotion(machines[first - 1].state, machines[first].state)
  );
}

/** Keep one driver per session. An idle from a later execution can arrive
 * before a stale read, verification or cooldown releases the driver. Retain
 * only the newest valid observation, without blocking the host callback. */
export async function scheduleSessionIdle(
  runtime: HookDeps['runtime'],
  sessionID: string,
  current: HookDeps['idleGuard'],
  drive: () => Promise<void>,
): Promise<void> {
  if (!runtime) return drive();
  if (runtime.disposed || current?.() === false) return;
  const active = runtime.activeContinues.get(sessionID);
  if (active) {
    if (active.current?.() === false && current) {
      active.next = () =>
        scheduleSessionIdle(runtime, sessionID, current, drive);
      runtime.continuationControllers.get(sessionID)?.abort();
    }
    return;
  }
  const owner: {current?: () => boolean; next?: () => Promise<void>} = {
    current,
  };
  runtime.activeContinues.set(sessionID, owner);
  try {
    await drive();
  } finally {
    if (runtime.activeContinues.get(sessionID) === owner) {
      runtime.activeContinues.delete(sessionID);
      await owner.next?.();
    }
  }
}

function cooldownRemaining(
  goal: Readonly<GoalState>,
  deps: HookDeps,
  now: number,
) {
  if (!goal.lastContinueAt) return 0;
  const elapsed = Math.max(0, now - goal.lastContinueAt);
  const delay = goal.minDelayMs ?? deps.defaultOpts?.minDelayMs ?? 1500;
  return Math.max(0, delay - elapsed);
}

/** Some hosts become busy as soon as they accept one prompt. Apply pending
 * claims first, then give the longest waiting ready goal the first chance. */
export function orderRunnableGoals(
  machines: GoalStateMachine[],
  session: SessionContext,
  deps: HookDeps,
) {
  const now = Date.now();
  return machines
    .filter(m => m.state.status === 'active' || m.state.finalizing)
    .map(machine => ({
      machine,
      pending: Number(!!session.getPendingIntent(machine.state.goalId)),
      delay: cooldownRemaining(machine.state, deps, now),
      last: machine.state.lastContinueAt,
    }))
    .sort(
      (a, b) => b.pending - a.pending || a.delay - b.delay || a.last - b.last,
    )
    .map(entry => entry.machine);
}

function ownsIdleMachine(
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  deps: HookDeps,
): boolean {
  return (
    deps.idleGuard?.() !== false &&
    !deps.runtime?.disposed &&
    !deps.runtime?.pendingReplacements
      ?.get(sessionID)
      ?.targets.includes(machine) &&
    deps.runtime?.canDriveSession?.(sessionID) !== false &&
    (session.listMachines
      ? session.listMachines().includes(machine)
      : session.getMachine() === machine)
  );
}

export async function recordIdleReadFailure(
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  deps: HookDeps,
  observed: {runId: string; revision: number; controlEpoch?: number},
  error: unknown,
): Promise<void> {
  const isOwnedTarget = () =>
    ownsIdleMachine(sessionID, session, machine, deps);
  const controlEpoch = observed.controlEpoch ?? machine.currentControlEpoch;
  const matchesObservation = (goal: Readonly<GoalState>) =>
    isOwnedTarget() &&
    machine.currentControlEpoch === controlEpoch &&
    !humanTurnPending(deps.runtime, sessionID) &&
    goal.runId === observed.runId &&
    goal.revision === observed.revision &&
    (goal.status === 'active' || goal.finalizing);
  if (!matchesObservation(machine.snapshot())) return;
  const sessionGone = isSessionGoneError(error);
  const maxFailures = deps.defaultOpts?.maxPromptFailures ?? 3;
  let failures = 0;
  const mutation = await machine.mutate(
    goal => {
      failures = ++goal.promptFailures;
      goal.lastStatus = sessionGone
        ? "Cannot continue: the goal's session no longer exists."
        : 'Cannot continue until the host session state can be read.';
    },
    {
      source: 'idle-handler',
      detail: 'Session state read failed before continuation',
      // Read availability is bookkeeping, not a change to the completion claim.
      // Reject stale observations before mutate touches history or timestamps.
      guard: matchesObservation,
      skipRevision: true,
      skipPersist: true,
    },
  );
  if (!mutation.ok) return;
  let receipt: string | undefined;
  let pauseRevision: number | undefined;
  let pauseEpoch: number | undefined;
  const stillPaused = (goal: Readonly<GoalState>) =>
    isOwnedTarget() &&
    machine.currentControlEpoch === pauseEpoch &&
    !humanTurnPending(deps.runtime, sessionID) &&
    goal.runId === observed.runId &&
    goal.revision === pauseRevision &&
    goal.status === 'paused';
  if (failures >= maxFailures) {
    const message = sessionGone
      ? `The goal's owning session no longer exists; paused after ${failures} failed session reads.`
      : `The host session state could not be read; paused after ${failures} consecutive failures. Run /${deps.commandName} resume when the host is available.`;
    const paused = await machine.transition('paused', {
      source: 'idle-handler',
      expectedRevision: mutation.revision,
      guard: matchesObservation,
      stopReason: sessionGone ? 'session not found' : 'auto-continue failures',
      detail: message,
    });
    if (paused.ok) {
      pauseRevision = paused.revision;
      pauseEpoch = paused.controlEpoch;
      await machine.addNotice('prompt-failure', message, {guard: stillPaused});
      receipt = message;
    }
  }
  if (!isOwnedTarget()) return;
  await session.persist();
  if (receipt && stillPaused(machine.snapshot()))
    await deps.announceGoalDecision?.(sessionID, receipt);
}

export async function processIdleEvent(
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  policy: LoopPolicy,
  deps: HookDeps,
): Promise<void> {
  const goal = machine.snapshot();
  let controlEpoch = machine.currentControlEpoch;
  let latestHumanIntervention: HumanMessage | null = null;
  if (goal.status !== 'active' && !goal.finalizing) return;
  if (deps.idleGuard?.() === false) return;
  const matchesObservation = (current: Readonly<GoalState>) =>
    ownsIdleMachine(sessionID, session, machine, deps) &&
    machine.currentControlEpoch === controlEpoch &&
    machine.acceptsHostInput(latestHumanIntervention?.createdAt) &&
    current.runId === goal.runId &&
    current.revision === goal.revision &&
    (current.status === 'active' || current.finalizing);

  const runtime = deps.runtime;
  const retainedKickoff = () => {
    const pending = runtime?.pendingKickoffDispatch
      ?.get(sessionID)
      ?.get(goal.goalId);
    return pending?.runId === goal.runId ? pending : undefined;
  };
  const waitingForKickoff = (): boolean =>
    Boolean(retainedKickoff()) ||
    machine.snapshot().kickoffAdmissionPending === true;
  if (runtime && !runtime.threadToolsRegistered && !machine.isTerminal()) {
    await machine.transition('paused', {
      source: 'idle-handler',
      stopReason: 'tool surface unavailable',
      detail:
        'Goal tool surface unavailable; the goal cannot be completed or blocked via tools.',
    });
    await machine.addNotice(
      'tool-surface-unavailable',
      'Goal tools (update_goal) are not registered. Paused to avoid an indefinite loop.',
    );
    if (deps.announceGoalDecision) {
      await deps.announceGoalDecision(
        sessionID,
        `Goal tool surface unavailable. The goal "${Array.from(goal.condition).slice(0, 100).join('')}" is paused.`,
      );
    }
    await session.persist();
    return;
  }

  let messages: unknown[];
  let transcript: unknown[];
  try {
    if (deps.sessionApi.usage) {
      // On v2, durable totals are projected before experimental.idle, while
      // the usage event may still be queued behind another session's work.
      // Refresh every idle path before deciding whether a brake permits work.
      const reading = await deps.sessionApi.usage(sessionID);
      if (!ownsIdleMachine(sessionID, session, machine, deps)) return;
      const usage = cumulativeSessionUsageMessage(sessionID, reading);
      runtime?.usageEventsObserved.add(sessionID);
      const targets = (session.listMachines?.() ?? [machine]).filter(
        m => !m.isTerminal(),
      );
      await trackTokenUsage(
        sessionID,
        usage,
        targets,
        runtime,
        session,
        true,
        message =>
          deps.announceGoalDecision?.(sessionID, message) ?? Promise.resolve(),
      );
    }
    // A single human reply may span more steps than the decision window.
    // Resolve the exact input from the available context, but keep accounting,
    // triage and the verifier scoped to the configured window.
    const limit = deps.defaultOpts?.maxRecentMessages ?? 50;
    const hostMessages = await deps.sessionApi.messages(
      sessionID,
      humanTurnPending(runtime, sessionID) ? {} : {limit},
    );
    transcript = chronologicalMessages(
      Array.isArray(hostMessages) ? hostMessages : [],
    );
    messages = limit > 0 ? transcript.slice(-limit) : transcript;
  } catch (error) {
    await deps.logError('Failed to read session state for continuation', error);
    await recordIdleReadFailure(
      sessionID,
      session,
      machine,
      deps,
      {...goal, controlEpoch},
      error,
    );
    return;
  }
  if (!ownsIdleMachine(sessionID, session, machine, deps)) return;

  // Backfill from the session only until the first usage event arrives.
  // Both host generations can deliver live events during this read.
  if (
    runtime &&
    !runtime.usageEventsObserved.has(sessionID) &&
    messages.length > 0
  ) {
    const targets = (session.listMachines?.() ?? [machine]).filter(
      m => !m.isTerminal(),
    );
    for (const message of messages) {
      if (runtime.usageEventsObserved.has(sessionID)) break;
      if (!message || typeof message !== 'object') continue;
      try {
        await trackTokenUsage(
          sessionID,
          message as Record<string, unknown>,
          targets,
          runtime,
          session,
          false,
          undefined,
          () => !runtime.usageEventsObserved.has(sessionID),
        );
      } catch {
        // Usage attribution failures must never block continuation.
      }
    }
  }

  // Usage remains attributable to the goal even if the user paused during the
  // read. Progress and continuation decisions belong to the observed revision.
  if (!matchesObservation(machine.snapshot())) return;
  const latestAssistant = findLatestAssistantMessage(messages);
  const latestText = getTextFromParts(
    (latestAssistant as {parts?: unknown[]})?.parts,
  );
  const latestOutputTokens = latestAssistant
    ? outputTokensForMessage(latestAssistant)
    : null;
  const latestHasThinkingTokens = getThinkingTokens(latestAssistant) > 0;
  const previousAssistantText = goal.lastAssistantText;
  const assistantChanged =
    summarizeText(latestText, 200) !==
    summarizeText(previousAssistantText, 200);
  const latestAssistantID = getMessageID(latestAssistant);
  const assistantRepeated = Boolean(
    latestAssistantID && latestAssistantID === goal.lastAssistantMessageID,
  );

  // Evaluate whether the agent executed any tools during THIS cycle only.
  // Restricting the scan to messages after the prior turn / prompt boundary
  // ensures a historical tool call cannot suppress `noToolCallTurns` forever.
  const turnKey = assistantTurnKey(latestAssistant);
  const currentDeliverySets = () => ({
    queued: deps.runtime?.queuedInputMessageIDs?.get(sessionID),
    steered: deps.runtime?.steeredInputMessageIDs?.get(sessionID),
    surfaced: deps.runtime?.surfacedQueuedMessageIDs?.get(sessionID),
  });
  const isQueuedMessage = (message: unknown, id: string): boolean => {
    const {queued, steered} = currentDeliverySets();
    if (id !== '' && steered?.has(id) === true) return false;
    if (id !== '' && queued?.has(id) === true) return true;
    return getMessageDelivery(message) === 'queue';
  };
  // Observe the human boundary before accounting for assistant progress. The
  // hook can arrive before its user message is saved, so transcript scanning
  // alone cannot authorize a continuation during that interval.
  const queuedNotices: string[] = [];
  const queuedIDs: string[] = [];
  const seenNoticeIDs = new Set<string>();
  // An already-active resume can advance the input boundary during the read
  // without changing the run or revision. Check it again under the pause lock.
  let pastNewestAssistant = false;
  let foundReplyInput = false;
  let replyToTranscriptHuman = false;
  let clearedPendingIntent = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const envelope = message as {role?: string; info?: {role?: string}} | null;
    const role = envelope?.info?.role ?? envelope?.role;
    if (role === 'assistant' || role === 'agent') {
      pastNewestAssistant = true;
      continue;
    }
    // Synthetic continuation inputs are boundaries too: an older real human
    // message must never exempt the reply to a newer plugin continuation.
    const isReplyInput =
      role === 'user' && pastNewestAssistant && !foundReplyInput;
    if (isReplyInput) foundReplyInput = true;
    const human = readHumanMessage(message);
    if (
      !human ||
      isCommandReceipt(human.text) ||
      isCommandTemplateEcho(human.text) ||
      isSlashEchoMessage(sessionID, human.id) ||
      !machine.acceptsHostInput(human.createdAt)
    )
      continue;
    if (isReplyInput) replyToTranscriptHuman = true;
    if (isQueuedMessage(message, human.id)) {
      const noticeID =
        human.id ||
        `queued-text:${human.text.length}:${human.text.slice(0, 200)}`;
      if (
        currentDeliverySets().surfaced?.has(noticeID) ||
        seenNoticeIDs.has(noticeID)
      )
        continue;
      seenNoticeIDs.add(noticeID);
      queuedNotices.push(human.text);
      queuedIDs.push(noticeID);
    } else if (!pastNewestAssistant && latestHumanIntervention === null) {
      latestHumanIntervention = human;
      // History remains the fallback when a host omits the chat hook. Do not
      // replace a newer pre-persistence marker with an older transcript input.
      const recorded = runtime?.userInterventions.get(sessionID);
      const recordedIndex = recorded?.messageID
        ? messages.findIndex(
            entry => readHumanMessage(entry)?.id === recorded.messageID,
          )
        : -1;
      const newerThanRecorded = recordedIndex >= 0 && index > recordedIndex;
      if (
        (!recorded?.pending || newerThanRecorded) &&
        recorded?.messageID !== human.id &&
        !isExplicitStopMessage(human.text)
      ) {
        const boundary = interruptForInput(
          runtime,
          session,
          sessionID,
          session.listMachines?.() ?? [machine],
          {
            text: human.text,
            messageID: human.id,
            explicitStop: false,
            eventCreatedAt: human.createdAt ?? undefined,
          },
        );
        // Only adopt our own synchronous interruption. A later control
        // during retry cleanup still invalidates this idle observation.
        controlEpoch = machine.currentControlEpoch;
        if (await boundary.clearRetries()) clearedPendingIntent = true;
      }
    }
  }
  if (clearedPendingIntent) {
    await session.persist();
    if (!matchesObservation(machine.snapshot())) return;
  }
  const humanTurn = observeHumanTurn(runtime, sessionID, transcript);
  const humanReply = humanTurn.reply || replyToTranscriptHuman;
  const waitingForHuman = humanTurn.pending || latestHumanIntervention !== null;
  const cycleMessages = sliceCurrentCycleMessages(messages, {
    lastNoToolCallMessageID: goal.lastNoToolCallMessageID,
    lastAssistantMessageID: goal.lastAssistantMessageID,
    assistantRepeated,
    focusTurnKey: turnKey,
    isQueuedMessage,
  });
  const windowHasToolCall = windowHasToolCallNewerThan(
    cycleMessages,
    goal.lastNoToolCallMessageID ?? '',
  );
  const latestHasToolCall =
    messageHasToolCall(latestAssistant) || windowHasToolCall;

  // Turn identity scopes both the progress decision and its count. A host may
  // supply a creation timestamp instead of an ID; without either, a repeated
  // observation cannot establish a distinct turn and must not advance a brake.
  const sameProgressTurn =
    Boolean(turnKey) && turnKey === goal.lastCountedProgressMessageID;
  const alreadyCountedNoToolCall =
    !turnKey || turnKey === goal.lastNoToolCallMessageID;
  const turnPinnedProductive =
    sameProgressTurn && goal.stalledTurnCounted === false;
  const turnStallCounted = sameProgressTurn && goal.stalledTurnCounted === true;
  // Detect new turns using the pre-update snapshot before `lastAssistantMessageID` is overwritten.
  const isNewAssistantTurn =
    Boolean(latestAssistantID) &&
    latestAssistantID !== goal.lastAssistantMessageID;
  const repetitionInfo = detectRepetitiveDegeneration(latestText);
  const hasRepetition = repetitionInfo.isRepetitive;

  if (!waitingForKickoff() && !waitingForHuman) {
    const tracking = await machine.mutate(
      g => {
        g.lastAssistantText = latestText;
        g.lastAssistantMessageID = latestAssistantID;

        // Record progress on a new turn rather than token growth so long-running
        // tool calls do not register as stalls, while hung turns still trip the brake.
        if (isNewAssistantTurn) {
          g.lastProgressAt = Date.now();
        }
        if (humanReply) {
          // Answering the human is not a plugin continuation. Restart only the
          // consecutive stall streaks; lifetime turns, tokens and cost remain.
          g.noToolCallTurns = 0;
          g.noProgressTurns = 0;
          g.lastNoToolCallMessageID = turnKey;
          g.lastCountedProgressMessageID = turnKey;
          g.stalledTurnCounted = false;
          return;
        }
        if (latestHasToolCall) {
          g.noToolCallTurns = 0;
          // Keep the evaluated assistant identity as the dedupe key even on a
          // productive cycle. A duplicate idle before the next assistant reply
          // must not reclassify this same turn as tool-free.
          g.lastNoToolCallMessageID = turnKey;
        } else if (g.turnCount > 0 && !alreadyCountedNoToolCall) {
          g.noToolCallTurns += 1;
          g.lastNoToolCallMessageID = turnKey;
        }
        const noProgressThreshold =
          g.noProgressTokenThreshold ??
          deps.defaultOpts?.noProgressTokenThreshold ??
          50;

        // Repetition and the ordinary stall predicate share the same eligibility
        // check. Neither may count a keyless turn or recount a decided turn.
        const isLowProgress =
          hasRepetition ||
          isLowProgressTurn(
            {
              goal: g,
              pendingIntent: null,
              latestOutputTokens,
              latestHasToolCall,
              latestHasThinkingTokens,
              assistantChanged,
              assistantRepeated: Boolean(assistantRepeated),
              userInterventionDetected: false,
              activationBoundary: false,
            },
            noProgressThreshold,
          );
        const confirmedProductive =
          latestHasToolCall ||
          latestHasThinkingTokens ||
          (latestOutputTokens !== null &&
            latestOutputTokens >= noProgressThreshold);
        if (isLowProgress) {
          if (turnKey && !turnPinnedProductive && !turnStallCounted) {
            g.noProgressTurns += 1;
            g.lastCountedProgressMessageID = turnKey;
            g.stalledTurnCounted = true;
          }
        } else if (!turnStallCounted || confirmedProductive) {
          g.noProgressTurns = 0;
          g.lastCountedProgressMessageID = turnKey;
          // A first, short prose observation remains tentative: observing it
          // unchanged may count one stall. Tools, thinking, or substantial output
          // confirm progress immediately, even if a later slice omits that work.
          // Preserve a counted stall only while its own turn remains unchanged.
          g.stalledTurnCounted =
            confirmedProductive || sameProgressTurn ? false : undefined;
        }
      },
      {
        source: 'idle-handler',
        detail: 'Updated tracking fields',
        guard: matchesObservation,
        skipRevision: true,
      },
    );
    if (!tracking.ok) return;
  }

  if (
    !waitingForKickoff() &&
    !waitingForHuman &&
    goal.lastContinueAt &&
    runtime
  ) {
    const delay = cooldownRemaining(goal, deps, Date.now());
    if (delay > 0) {
      const controller = new AbortController();
      runtime.continuationControllers.set(sessionID, controller);
      const delayOk = await sleep(delay, controller.signal);
      if (runtime.continuationControllers.get(sessionID) === controller)
        runtime.continuationControllers.delete(sessionID);
      if (!delayOk) return;
    }
  }

  const postDelayGoal = machine.snapshot();
  if (!matchesObservation(postDelayGoal)) return;

  if (queuedNotices.length > 0) {
    // Collect every unsurfaced queued message in chronological order (the scan
    // walked newest-first, so reverse) and surface them as one notice.
    const ordered = queuedNotices.slice().reverse();
    const orderedIDs = queuedIDs.slice().reverse();
    const slice = (s: string) => Array.from(s).slice(0, 200).join('');
    const noticeText = `Queued message(s) received while the goal was running (they did not interrupt the turn): ${ordered
      .map(slice)
      .join(' | ')}`;
    for (const m of session.listMachines?.() ?? [machine]) {
      if (m.isTerminal()) continue;
      await m.addNotice('user-intervention', noticeText);
    }
    // Record in the lifecycle trail (type 'notice', not 'tracking', so the
    // signal-filtered history view keeps it) — the ledger then carries why the
    // goal was not driven despite a user-role message being present. Guarded by
    // isTerminal because mutate throws on terminal machines.
    if (!machine.isTerminal()) {
      await machine.mutate(() => {}, {
        source: 'idle-handler',
        detail: noticeText,
        historyType: 'notice',
        skipRevision: true,
      });
    }
    // Mark surfaced only after the notice/history landed, so a failure retries
    // on the next idle instead of silently dropping the message.
    if (deps.runtime) {
      let set = deps.runtime.surfacedQueuedMessageIDs.get(sessionID);
      if (!set) {
        set = new Set<string>();
        deps.runtime.surfacedQueuedMessageIDs.set(sessionID, set);
      }
      for (const id of orderedIDs) {
        if (id === '') continue;
        set.add(id);
        if (set.size > 256) set.delete(set.values().next().value!);
      }
    }
    await session.persist();
  }
  if (!matchesObservation(machine.snapshot())) return;
  if (latestHumanIntervention !== null) {
    if (isExplicitStopMessage(latestHumanIntervention.text)) {
      await machine.transition('paused', {
        source: 'chat-message',
        guard: matchesObservation,
        stopReason: 'explicit pause',
        detail:
          'Paused by an explicit stop directive; run /goal resume to continue.',
      });
      await session.persist();
      return;
    }
  }

  // The host has not admitted this goal's original inputs yet. An ordinary
  // continuation would omit its retained attachments or settle it using an
  // unrelated turn. Human intervention still reaches the pause policy below;
  // the admission retry owns starting work, independently for each goal.
  if (waitingForKickoff() && !waitingForHuman) {
    const retained = retainedKickoff();
    if (retained) {
      if (
        !retained.inFlight &&
        !retained.exhausted &&
        runtime?.canDriveSession?.(sessionID) !== false &&
        !runtime?.hasKickoffTimer?.(sessionID, goal.goalId)
      ) {
        runtime?.scheduleKickoff?.(sessionID, goal.goalId, goal.runId);
      }
      return;
    }
    if (!runtime?.promptInFlightSessions.has(sessionID)) {
      const message =
        'The original kickoff inputs are no longer available after recovery. ' +
        `Resubmit \`/${deps.commandName} resume ${goal.goalId}\` with the original attachments, ` +
        'or explicitly edit the objective to start a new kickoff.';
      const paused = await machine.transition('paused', {
        source: 'idle-handler',
        guard: matchesObservation,
        stopReason: 'kickoff admission failed',
        detail: message,
      });
      if (paused.ok) {
        await machine.addNotice('prompt-failure', message);
        await session.persist();
        await deps.announceGoalDecision?.(sessionID, message);
      }
    }
    return;
  }

  const idleCtx: IdleContext = {
    goal: machine.snapshot(),
    pendingIntent: session.getPendingIntent(machine.snapshot().goalId),
    latestOutputTokens,
    latestHasToolCall,
    latestHasThinkingTokens,
    assistantChanged,
    assistantRepeated: Boolean(assistantRepeated),
    userInterventionDetected: waitingForHuman,
    activationBoundary: humanReply,
  };

  // Resolve agent inheritance from the latest message for continuation dispatch.
  // Normalization ensures registered display names (e.g., "implementer") are passed
  // rather than lowercase keys. Internal agents (compaction/title/summary) are skipped
  // to avoid routing into toolless text-only agents.
  let inheritedAgent: string | undefined;
  try {
    inheritedAgent = pickInheritableAgent(messages);
  } catch {
    // Best effort agent inheritance.
  }
  const resolvedAgent = normalizeInheritedAgentForPrompt(
    inheritedAgent ?? goal.executionContext?.agent,
  );
  const cleanAgent = resolvedAgent
    ? stripAgentListSortPrefix(resolvedAgent)
    : undefined;

  const decision = policy.decideContinuation(idleCtx);
  if (
    decision.type !== 'apply-pending-intent' &&
    session.getPendingIntent(machine.snapshot().goalId)
  ) {
    session.setPendingIntent(machine.snapshot().goalId, null);
  }
  // The queued-notice announcement is only truthful when this idle actually
  // commits to an ordinary continuation. apply-pending-intent can settle the
  // goal as blocked/complete, so it uses the neutral branch below.
  if (
    queuedNotices.length > 0 &&
    deps.announceGoalDecision &&
    decision.type === 'continue'
  ) {
    const slice = (s: string) => Array.from(s).slice(0, 200).join('');
    await deps.announceGoalDecision(
      sessionID,
      `A message was queued for this session without interrupting the running turn; the goal keeps running. Queued text: ${queuedNotices
        .slice()
        .reverse()
        .map(slice)
        .join(' | ')}`,
    );
  } else if (queuedNotices.length > 0 && deps.announceGoalDecision) {
    const slice = (s: string) => Array.from(s).slice(0, 200).join('');
    await deps.announceGoalDecision(
      sessionID,
      `A message was queued for this session without interrupting the running turn, but a newer interrupting message (or a brake) takes precedence. Queued text: ${queuedNotices
        .slice()
        .reverse()
        .map(slice)
        .join(' | ')}`,
    );
  }
  if (!matchesObservation(machine.snapshot())) return;
  await executeDecision(decision, sessionID, session, machine, deps, {
    repetitionWarning:
      !humanReply &&
      (hasRepetition || (goal.turnCount > 0 && !latestHasToolCall)),
    inheritedAgent: cleanAgent,
    recentMessages: messages,
  });
}
