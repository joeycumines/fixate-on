import type {GoalState, GoalStateMachine} from './state-machine.ts';
import type {SessionLifecycleHost} from './session-lifecycle-types.ts';
import {removedGoalResult} from './persistence.ts';

/**
 * Build the replacement off the live list. Reports, attachment receipts and
 * recovery still refer to the committed cards until the last WAL append.
 * Concurrent commands wait for the decision before picking a mutation target.
 */
export class GoalReplacement {
  private release!: () => void;
  readonly ready = new Promise<void>(resolve => {
    this.release = resolve;
  });
  targets: GoalStateMachine[] = [];
  next: GoalStateMachine[] = [];
  ordered = false;
  focus?: string;

  constructor(
    private readonly mgr: SessionLifecycleHost,
    private readonly sessionID: string,
  ) {
    mgr.runtime.pendingReplacements.set(sessionID, this);
  }

  stage(
    prior: GoalStateMachine[],
    targets: GoalStateMachine[],
    ordered: boolean,
  ): void {
    this.targets = targets;
    this.next = prior.filter(m => !targets.includes(m));
    this.ordered =
      ordered ||
      (this.next.length > 0 &&
        this.mgr.runtime.sessionOrdered.has(this.sessionID));
  }

  commit(): void {
    const {mgr, sessionID} = this;
    const {runtime} = mgr;
    runtime.sessionGoals.set(sessionID, this.next);
    if (this.focus) runtime.focusedGoalId.set(sessionID, this.focus);
    if (this.ordered) runtime.sessionOrdered.add(sessionID);
    else runtime.sessionOrdered.delete(sessionID);
    for (const machine of this.targets) {
      const goal = machine.snapshot();
      mgr.addInvalidation(sessionID, goal.goalId);
      mgr.pendingInvalidationCheckpoints.add(goal.goalId);
      runtime.pendingIntents.delete(`${sessionID}:${goal.goalId}`);
      archiveRemoval(mgr, goal);
    }
  }

  finish(): void {
    const pending = this.mgr.runtime.pendingReplacements;
    // Waiters must always wake: a replacement that a newer one superseded
    // still owns every promise awaiting this.ready.
    if (pending.get(this.sessionID) === this) pending.delete(this.sessionID);
    this.release();
  }
}

/** Apply a committed removal after detaching its machine. */
export function archiveRemoval(
  mgr: SessionLifecycleHost,
  goal: GoalState,
): void {
  const {sessionID, goalId} = goal;
  const {runtime} = mgr;
  let archive = runtime.sessionArchive.get(sessionID);
  if (!archive) {
    archive = [];
    runtime.sessionArchive.set(sessionID, archive);
  }
  archive.push(removedGoalResult(goal));
  while (archive.length > mgr.maxArchived) archive.shift();
  runtime.deferCounts.delete(`${sessionID}:${goalId}`);
  mgr.persistedState.goals = mgr.persistedState.goals.filter(
    g => g.goalId !== goalId,
  );
  for (const messageID of goal.messageIDs) {
    runtime.seenTokens.delete(messageID);
    runtime.seenUsage.delete(messageID);
    runtime.seenOutputTokens.delete(messageID);
  }
  void mgr.broadcaster?.emitRemove(sessionID, goalId);
}
