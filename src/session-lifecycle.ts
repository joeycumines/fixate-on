import {awaitsPromotion} from './goal-types.ts';
import {USAGE_TOKEN_FIELDS} from './accounting.ts';
import {ATTACHMENT_ACTIVATION_ERROR} from './commands-args.ts';
import type {FocusResult, TransitionSource} from './state-machine.ts';
import {
  createGoalState,
  GoalStateMachine,
  resumeClockInPlace,
  TERMINAL_STATUSES,
} from './state-machine.ts';
import {serializeGoal} from './persistence.ts';
import {archiveRemoval, GoalReplacement} from './goal-replacement.ts';
import {GoalCreation} from './goal-creation.ts';
import {clearSessionDeliveryState} from './session-runtime.ts';
import type {CreateGoalOptions} from './tools.ts';
import type {SessionLifecycleHost} from './session-lifecycle-types.ts';

/**
 * A bare objective replaces only the focused unfinished goal. A sequence
 * replaces the whole live set. Keep the same lifecycle lock through the
 * change so settlement binds its successor to the committed sequence.
 */
export async function replaceGoalsOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
  objective: string,
  options: CreateGoalOptions,
): Promise<GoalStateMachine> {
  const pending = mgr.runtime.pendingReplacements;
  while (pending.has(sessionID)) await pending.get(sessionID)!.ready;
  const replacement = new GoalReplacement(mgr, sessionID);
  let committed: GoalStateMachine;
  try {
    committed = await mgr.withSessionLifecycle(sessionID, async () => {
      const {orderedSuccessors: successors} = options;
      // Never displace a pending creation which might still roll back.
      await mgr.drainWalWrites();
      if (mgr.runtime.prepareGoalUsage)
        await mgr.runtime.prepareGoalUsage(sessionID, !!options.tokenBudget);
      const prior = mgr.runtime.sessionGoals.get(sessionID) ?? [];
      const target = mgr.getMachine(sessionID);
      const targets = successors
        ? prior
        : target && !TERMINAL_STATUSES.has(target.state.status)
          ? [target]
          : [];
      const orderedSlot =
        !successors &&
        targets.length > 0 &&
        mgr.runtime.sessionOrdered.has(sessionID);
      const position = orderedSlot ? prior.indexOf(targets[0]) : undefined;
      const queued =
        orderedSlot &&
        target?.state.status === 'paused' &&
        target.state.stopReason === 'queued';
      if (queued && options.kickoffAdmissionPending)
        throw new Error(ATTACHMENT_ACTIVATION_ERROR);
      // The sole remaining queued step still owns its slot after a clear.
      replacement.stage(prior, targets, successors !== undefined || queued);
      if (targets.length) {
        // Checkpoint the recoverable prior set before admitting its successor.
        await mgr.persist(sessionID);
      }
      const creation = new GoalCreation(
        successors ? 1 + successors.length : undefined,
        replacement,
      );
      const machine = createGoalOwned(
        mgr,
        sessionID,
        objective,
        queued
          ? {
              ...options,
              creation,
              mode: options.mode ?? 'ordered',
              queued,
              kickoffPreparation: undefined,
            }
          : {...options, creation},
        position,
        queued
          ? (target?.state.sequenceStepId ?? target?.state.goalId)
          : undefined,
      );
      const incoming = [machine];
      if (successors) {
        for (const step of successors)
          incoming.push(
            createGoalOwned(mgr, sessionID, step, {
              creation,
              mode: 'ordered',
              queued: true,
              userCommandStartedAt: options.userCommandStartedAt,
            }),
          );
      }
      await creation.committed();
      if (options.activationStops?.received)
        await options.activationStops.apply(incoming, 0);
      return machine;
    });
  } finally {
    // An awaiting add creates synchronously and needs the lifecycle lock free.
    replacement.finish();
  }
  // The WAL already owns the group. Controls must see its input requirements
  // even while the optional snapshot checkpoint is still pending.
  if (await mgr.persist(sessionID)) {
    for (const old of replacement.targets)
      mgr.pendingInvalidationCheckpoints.delete(old.state.goalId);
  }
  return committed;
}

export function createGoalOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
  objective: string,
  options: CreateGoalOptions,
  position?: number,
  sequenceStepId?: string,
): GoalStateMachine {
  const goal = createGoalState(sessionID, objective, {
    maxTokens: options.maxTokens ?? mgr.defaultOpts.maxTokens,
    maxTurns: options.maxTurns ?? mgr.defaultOpts.maxTurns,
    maxDurationMs: options.maxDurationMs ?? mgr.defaultOpts.maxDurationMs,
    minDelayMs: options.minDelayMs ?? mgr.defaultOpts.minDelayMs,
    noProgressTokenThreshold:
      options.noProgressTokenThreshold ??
      mgr.defaultOpts.noProgressTokenThreshold,
    noProgressTurnsBeforePause:
      options.noProgressTurnsBeforePause ??
      mgr.defaultOpts.noProgressTurnsBeforePause,
    noToolCallTurnsBeforePause:
      options.noToolCallTurnsBeforePause ??
      mgr.defaultOpts.noToolCallTurnsBeforePause,
    tokenBudget: options.tokenBudget ?? null,
    successCriteria: options.successCriteria,
    constraints: options.constraints,
    artifactPointers: options.artifactPointers,
    mode: options.mode,
    queued: options.queued,
    maxRecoveryTurns:
      options.maxRecoveryTurns ?? mgr.defaultOpts.maxRecoveryTurns,
    maxUnchangedResults:
      options.maxUnchangedResults ?? mgr.defaultOpts.maxUnchangedResults,
    maxBlockedTurns: options.maxBlockedTurns ?? mgr.defaultOpts.maxBlockedTurns,
    languageTriage: options.languageTriage ?? mgr.defaultOpts.languageTriage,
    kickoffAdmissionPending: options.kickoffAdmissionPending,
    userCommandStartedAt: options.userCommandStartedAt,
  });
  // The context brake sees all session tokens. The budget starts here,
  // even if the process restarts before the next usage event.
  const baseline = mgr.runtime.seenSessionUsage.get(sessionID);
  if (baseline) {
    goal.lastSessionUsage = {...baseline};
    goal.totalTokens = USAGE_TOKEN_FIELDS.reduce(
      (n, field) => n + baseline[field],
      0,
    );
  }
  if (sequenceStepId) goal.sequenceStepId = sequenceStepId;
  const machine = new GoalStateMachine(goal, {
    onCommit: mgr.createOnCommit(),
    onUsageUpdate: mgr.createOnUsageUpdate(),
  });

  if (
    options.kickoffPreparation &&
    !options.kickoffPreparation.claim(machine)
  ) {
    throw new Error('This kickoff already belongs to another goal.');
  }

  const creation = options.creation ?? new GoalCreation();
  const {replacement} = creation;
  const goals =
    replacement?.next ?? mgr.runtime.sessionGoals.get(sessionID) ?? [];
  const index =
    position !== undefined && position >= 0 ? position : goals.length;
  // Keep an ordered replacement ahead of its successors, even if recovery
  // has to replay the create against a snapshot taken before the replacement.
  const beforeGoalId = goals[index]?.state.goalId;
  goals.splice(index, 0, machine);
  const priorFocus = mgr.runtime.focusedGoalId.get(sessionID);
  if (replacement) {
    if (!options.queued || sequenceStepId) replacement.focus = goal.goalId;
  } else {
    mgr.runtime.sessionGoals.set(sessionID, goals);
    if (!options.queued) mgr.runtime.focusedGoalId.set(sessionID, goal.goalId);
    mgr.persistedState.goals.push(serializeGoal(goal));
  }
  creation.stage(mgr, machine, beforeGoalId, priorFocus);
  return machine;
}

export async function removeGoalOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
  goalId: string,
  caller: TransitionSource,
): Promise<void> {
  const goals = mgr.runtime.sessionGoals.get(sessionID);
  if (!goals) return;
  const idx = goals.findIndex(m => m.state.goalId === goalId);
  if (idx < 0) return;
  const machine = goals[idx];
  const goal = machine.snapshot();

  mgr.runtime.pendingIntents.delete(`${sessionID}:${goalId}`);
  // Fence mutable goals before a queued transition can reach the ledger.
  // An approved terminal result must remain recoverable until its removal
  // commits, even when its successor has already started.
  if (goal.status !== 'complete') {
    mgr.addInvalidation(sessionID, goalId);
    mgr.pendingInvalidationCheckpoints.add(goalId);
  }
  mgr.runtime.deferCounts.delete(`${sessionID}:${goalId}`);

  try {
    await mgr.enqueueWalWrite(() =>
      mgr.writeWalEntry(
        goal,
        'committed',
        {
          source: caller,
          from: goal.status,
          to: goal.status,
          detail: 'Goal removed',
        },
        true,
      ),
    );
  } catch (error) {
    if (goal.status === 'complete') throw error;
    // The invalidation fence remains authoritative even when the tombstone append
    // fails. Remove the goal locally as well to prevent blocked phantom goals from
    // being serialized by a later persist or displayed to the user.
    const currentGoals = mgr.runtime.sessionGoals.get(sessionID);
    const currentIdx =
      currentGoals?.findIndex(m => m.state.goalId === goalId) ?? -1;
    if (currentGoals && currentIdx >= 0) {
      currentGoals.splice(currentIdx, 1);
      if (currentGoals.length === 0) {
        mgr.runtime.sessionGoals.delete(sessionID);
        mgr.runtime.focusedGoalId.delete(sessionID);
        mgr.runtime.sessionOrdered.delete(sessionID);
        mgr.persistedState.sessionOrdered =
          mgr.persistedState.sessionOrdered.filter(s => s !== sessionID);
      } else if (mgr.runtime.focusedGoalId.get(sessionID) === goalId) {
        mgr.runtime.focusedGoalId.set(
          sessionID,
          currentGoals[currentGoals.length - 1].state.goalId,
        );
      }
    }
    mgr.persistedState.goals = mgr.persistedState.goals.filter(
      g => g.goalId !== goalId,
    );
    for (const messageID of goal.messageIDs) {
      mgr.runtime.seenTokens.delete(messageID);
      mgr.runtime.seenUsage.delete(messageID);
      mgr.runtime.seenOutputTokens.delete(messageID);
    }
    if (mgr.broadcaster) {
      void mgr.broadcaster.emitRemove(sessionID, goalId);
    }
    throw error;
  }

  // Ensure invalidation checkpoint marker is held until snapshot persistence succeeds;
  // with ledger retention set to 0, this prevents unlinking tombstones before the snapshot is durable.
  mgr.addInvalidation(sessionID, goalId);
  mgr.pendingInvalidationCheckpoints.add(goalId);

  // Re-check index after await since concurrent operations may have shifted array elements.
  const currentIdx = goals.findIndex(m => m.state.goalId === goalId);
  if (currentIdx < 0) return;
  goals.splice(currentIdx, 1);
  if (goals.length === 0) {
    mgr.runtime.sessionGoals.delete(sessionID);
    mgr.runtime.focusedGoalId.delete(sessionID);
    mgr.runtime.sessionOrdered.delete(sessionID);
    mgr.persistedState.sessionOrdered =
      mgr.persistedState.sessionOrdered.filter(s => s !== sessionID);
  } else if (mgr.runtime.focusedGoalId.get(sessionID) === goalId) {
    mgr.runtime.focusedGoalId.set(
      sessionID,
      goals[goals.length - 1].state.goalId,
    );
  }
  archiveRemoval(mgr, goal);

  // Persist the removal and invalidation fence to durable storage.
  // The checkpoint marker is only cleared after a successful snapshot write;
  // if persistence fails, the fence remains active to prevent resurrecting the goal from stale snapshots.
  const persisted = await mgr.persist(sessionID);
  if (persisted) {
    mgr.pendingInvalidationCheckpoints.delete(goalId);
  } else {
    await mgr.logError(
      'Removal invalidation snapshot was not persisted; the fence remains required for recovery',
    );
  }
}

export async function focusGoalOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
  goalId: string,
): Promise<FocusResult> {
  if (mgr.pendingCreateIds.has(goalId)) await mgr.drainWalWrites();
  const goals = mgr.runtime.sessionGoals.get(sessionID);
  if (!goals) return {ok: false, reason: 'no-session'};
  const machine = goals.find(m => m.state.goalId === goalId);
  if (!machine) return {ok: false, reason: 'not-found'};
  if (machine.isTerminal()) return {ok: false, reason: 'terminal'};
  const selected = await machine.mutate(
    g => {
      // Only update lastStatus to record the focus event for user visibility and auditing,
      // without modifying execution status, counters, or timers.
      g.lastStatus = 'Focused.';
    },
    {
      source: 'focus_goal',
      publishAfterAppend: () =>
        mgr.runtime.focusedGoalId.set(sessionID, goalId),
      detail: 'Focused (no lifecycle change)',
      skipRevision: true,
    },
  );
  return selected.ok ? {ok: true, machine} : {ok: false, reason: 'terminal'};
}

export async function clearSessionOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
): Promise<void> {
  const goals = mgr.runtime.sessionGoals.get(sessionID) ?? [];
  const sessionFenceIds = new Set<string>();
  const writes: Promise<void>[] = [];
  for (const machine of goals) {
    const goal = machine.snapshot();
    mgr.addInvalidation(sessionID, goal.goalId);
    mgr.pendingInvalidationCheckpoints.add(goal.goalId);
    sessionFenceIds.add(goal.goalId);
    const tombstone = mgr.enqueueWalWrite(() =>
      mgr.writeWalEntry(
        goal,
        'committed',
        {
          source: 'session-clear',
          from: goal.status,
          to: goal.status,
          detail: 'Goal removed by session clear',
        },
        true,
      ),
    );
    writes.push(tombstone);
    for (const messageID of machine.state.messageIDs) {
      mgr.runtime.seenTokens.delete(messageID);
      mgr.runtime.seenUsage.delete(messageID);
      mgr.runtime.seenOutputTokens.delete(messageID);
    }
  }
  mgr.runtime.sessionGoals.delete(sessionID);
  mgr.runtime.focusedGoalId.delete(sessionID);
  mgr.runtime.sessionOrdered.delete(sessionID);
  mgr.runtime.compactionTimestamps.delete(sessionID);
  mgr.runtime.continuationControllers.get(sessionID)?.abort();
  mgr.runtime.continuationControllers.delete(sessionID);
  mgr.runtime.activeContinues.delete(sessionID);
  mgr.runtime.recoveryPendingSessions.delete(sessionID);
  for (const key of mgr.runtime.pendingIntents.keys()) {
    if (key.startsWith(`${sessionID}:`)) mgr.runtime.pendingIntents.delete(key);
  }
  // Delivery-tracking keys are per-session too: prune them so a reused session
  // id cannot classify messages with another session's recorded deliveries.
  clearSessionDeliveryState(mgr.runtime, sessionID);
  for (const key of [...mgr.runtime.deferCounts.keys()]) {
    if (key.startsWith(`${sessionID}:`)) mgr.runtime.deferCounts.delete(key);
  }
  mgr.persistedState.goals = mgr.persistedState.goals.filter(
    g => g.sessionID !== sessionID,
  );
  mgr.persistedState.sessionOrdered = mgr.persistedState.sessionOrdered.filter(
    s => s !== sessionID,
  );
  const writeResults = await Promise.allSettled(writes);
  let firstWriteError: unknown;
  for (const result of writeResults) {
    if (result.status === 'rejected') {
      firstWriteError ??= result.reason;
    }
  }
  // Persist the invalidation fence even when a tombstone append fails. The
  // runtime removal is otherwise able to resurrect on the next restart from
  // an older snapshot or retained create WAL entry.
  const persisted = await mgr.persistFn(sessionID);
  if (persisted) {
    for (const goalId of sessionFenceIds) {
      mgr.pendingInvalidationCheckpoints.delete(goalId);
    }
  }
  if (!persisted) {
    await mgr.logError('Session clear invalidation snapshot was not persisted');
    firstWriteError ??= new Error(
      'session clear invalidation snapshot was not persisted',
    );
  }
  if (firstWriteError !== undefined) throw firstWriteError;
}

export async function autoPromoteOwned(
  mgr: SessionLifecycleHost,
  sessionID: string,
  predecessor: GoalStateMachine,
): Promise<GoalStateMachine | null> {
  const goals = mgr.runtime.sessionGoals.get(sessionID);
  if (!goals || !mgr.runtime.sessionOrdered.has(sessionID)) return null;
  // Only the step that just settled can hand off. Older spent budgets can
  // remain visible after a successor was promoted and later cleared.
  const index = goals.indexOf(predecessor);
  if (index < 0 || goals.slice(0, index).some(machine => !machine.isTerminal()))
    return null;
  const machine = goals[index + 1];
  if (!machine || !awaitsPromotion(predecessor.state, machine.state))
    return null;
  const promoted = await machine.mutate(
    g => {
      g.status = 'active';
      g.stopReason = '';
      g.blockedReason = '';
      g.finalizing = false;
      g.continuationClaim = null;
      g.noProgressTurns = 0;
      g.noToolCallTurns = 0;
      g.lastCountedProgressMessageID = '';
      g.stalledTurnCounted = false;
      g.lastNoToolCallMessageID = '';
      g.promptFailures = 0;
      delete g.executionFailures;
      g.recoveryTurns = 0;
      g.unchangedResults = 0;
      g.attestationFaults = 0;
      g.attestationRetryAt = 0;
      g.lastTriagedAssistantMessageID =
        predecessor.state.lastAssistantMessageID ||
        g.lastAssistantMessageID ||
        '';
      g.lastCandidate = null;
      g.lastFingerprint = null;
      g.blockedTurns = 0;
      g.blockedAssertedThisTurn = false;
      g.budgetWrapupSent = false;
      g.lastStatus = 'Auto-promoted from sequence.';
      // Auto-promotion starts execution for a queued goal, granting a fresh execution window.
      resumeClockInPlace(g);
    },
    {
      source: 'sequence-promote',
      historyType: 'active',
      publishAfterAppend: () =>
        mgr.runtime.focusedGoalId.set(sessionID, machine.state.goalId),
      detail: 'Auto-promoted next goal in sequence',
      guard: goal =>
        mgr.runtime.sessionGoals.get(sessionID) === goals &&
        goals[index] === predecessor &&
        goals[index + 1] === machine &&
        awaitsPromotion(predecessor.state, goal) &&
        goals.slice(0, index).every(previous => previous.isTerminal()),
    },
  );
  return promoted.ok ? machine : null;
}
