import type {GoalReplacement} from './goal-replacement.ts';
import type {GoalState, GoalStateMachine} from './state-machine.ts';
import type {SessionLifecycleHost} from './session-lifecycle-types.ts';

type Entry = {
  machine: GoalStateMachine;
  created: GoalState;
  beforeGoalId?: string;
};

/**
 * A command creates its machines synchronously. Queue all its initial records
 * in one turn of the ledger queue, ahead of any later edits or removals.
 * A successful checkpoint of the survivors is not a creation receipt.
 */
export class GoalCreation {
  private entries: Entry[] = [];
  private write?: Promise<void>;
  private priorFocus?: string;

  constructor(
    private readonly sequenceSize?: number,
    readonly replacement?: GoalReplacement,
  ) {}

  stage(
    mgr: SessionLifecycleHost,
    machine: GoalStateMachine,
    beforeGoalId: string | undefined,
    priorFocus: string | undefined,
  ): void {
    const created = machine.snapshot();
    this.entries.push({machine, created, beforeGoalId});
    mgr.pendingCreateIds.add(created.goalId);
    if (this.write) return;
    this.priorFocus = priorFocus;
    this.write = mgr.enqueueWalWrite(async () => {
      try {
        await this.commit(mgr);
      } catch (error) {
        await this.rollback(mgr);
        await mgr.logError('Goal creation failed and was rolled back', error);
        throw new Error(
          error instanceof Error && error.message
            ? `Goal creation failed. ${error.message}`
            : 'Goal creation failed. Check the session storage before retrying.',
          {cause: error},
        );
      }
    });
  }

  async committed(): Promise<void> {
    await this.write;
  }

  private async commit(mgr: SessionLifecycleHost): Promise<void> {
    const first = this.entries[0].created;
    if (this.entries.length !== (this.sequenceSize ?? 1))
      throw new Error('Incomplete ordered goal creation');
    const targets = this.replacement?.targets ?? [];
    const creation =
      this.sequenceSize || targets.length
        ? {
            head: first.goalId,
            size: this.entries.length + targets.length,
            ordered:
              this.replacement?.ordered ??
              mgr.runtime.sessionOrdered.has(first.sessionID),
          }
        : undefined;
    for (const machine of targets) {
      const old = machine.snapshot();
      await mgr.writeWalEntry(
        old,
        'committed',
        {
          source: this.sequenceSize ? 'sequence-replace' : 'slash-command',
          from: old.status,
          to: old.status,
          detail: 'Goal replaced',
          creation,
        },
        true,
      );
    }
    for (const {created, beforeGoalId} of this.entries) {
      await mgr.writeWalEntry(created, 'committed', {
        source: 'create_goal',
        from: created.status,
        to: created.status,
        detail: 'Goal created',
        beforeGoalId,
        creation,
      });
    }
    this.replacement?.commit();
    // Keep the whole sequence out of concurrent snapshots until every write
    // has returned. Recovery uses the same all-members rule for ledger replay.
    for (const {created} of this.entries) {
      mgr.pendingCreateIds.delete(created.goalId);
      void mgr.broadcaster?.emitCreate(created);
    }
  }

  private async rollback(mgr: SessionLifecycleHost): Promise<void> {
    const {sessionID} = this.entries[0].created;
    const ids = new Set(this.entries.map(entry => entry.created.goalId));
    const live = mgr.runtime.sessionGoals.get(sessionID) ?? [];
    for (const {machine, created} of this.entries) {
      const id = created.goalId;
      mgr.pendingCreateIds.delete(id);
      const index = live.indexOf(machine);
      if (index >= 0) live.splice(index, 1);
      mgr.runtime.pendingIntents.delete(`${sessionID}:${id}`);
      mgr.addInvalidation(sessionID, id);
      mgr.pendingInvalidationCheckpoints.add(id);
    }
    if (ids.has(mgr.runtime.focusedGoalId.get(sessionID) ?? '')) {
      const prior =
        live.find(m => m.state.goalId === this.priorFocus) ?? live.at(-1);
      if (prior) mgr.runtime.focusedGoalId.set(sessionID, prior.state.goalId);
      else mgr.runtime.focusedGoalId.delete(sessionID);
    }
    mgr.persistedState.goals = mgr.persistedState.goals.filter(
      item => !ids.has(item.goalId),
    );

    // An append can fail after reaching disk. Fence every member before
    // attempting tombstones, including when the snapshot also cannot be saved.
    if (mgr.persistEnabled) {
      for (const {created} of this.entries) {
        try {
          await mgr.writeWalEntry(
            created,
            'committed',
            {
              source: 'create_goal-rollback',
              from: created.status,
              to: created.status,
              detail: 'Goal creation rolled back after WAL failure',
            },
            true,
          );
        } catch (error) {
          await mgr.logError(
            'Failed to append goal creation rollback tombstone',
            error,
          );
        }
      }
    }
    try {
      if (await mgr.persistFn(sessionID)) {
        for (const id of ids) mgr.pendingInvalidationCheckpoints.delete(id);
      } else {
        await mgr.logError('Goal creation rollback snapshot was not persisted');
      }
    } catch (error) {
      await mgr.logError('Goal creation rollback snapshot failed', error);
    }
  }
}
