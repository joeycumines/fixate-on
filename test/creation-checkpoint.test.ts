import {expect, test} from 'bun:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  createRuntimeState,
  DEFAULT_GOAL_OPTIONS,
  SessionStateManager,
} from '../src/session-state-manager.ts';
import {deserializeGoal, type PersistedState} from '../src/persistence.ts';
import {writeStateFile} from '../src/persistence-wal.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {deferred} from './wait-for.ts';

for (const creationFails of [false, true]) {
  test(`checkpoint waits for creation ${creationFails ? 'rollback' : 'commit'} before projecting live goals`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'creation-checkpoint-'));
    const sessionID = 'creation-checkpoint';
    const runtime = createRuntimeState();
    const projections: string[][] = [];
    const self: {manager?: SessionStateManager} = {};
    const manager = new SessionStateManager(
      runtime,
      async sid => {
        const state = self.manager!.getPersistedState(sid);
        projections.push(state.goals.map(goal => goal.goalId));
        return writeStateFile(
          sessionStatePaths(root, sid).statePath,
          state.goals.map(deserializeGoal),
          state.results,
          state.sessionOrdered,
          state.invalidatedGoalIds,
          state.pendingIntents,
          state.settlementReceipts,
          state.focusedGoalIds,
        );
      },
      root,
      undefined,
      new Map(),
      async () => true,
      undefined,
      undefined,
      undefined,
      undefined,
      DEFAULT_GOAL_OPTIONS,
      async () => {},
    );
    self.manager = manager;
    const entered = deferred<void>();
    const release = deferred<void>();
    let checkpoint: Promise<boolean> | undefined;
    try {
      const prior = manager.createGoal(sessionID, 'prior objective', {});
      await manager.drainWalWrites();
      const priorGoal = prior.snapshot();
      runtime.pendingIntents.set(`${sessionID}:${priorGoal.goalId}`, {
        goalId: priorGoal.goalId,
        runId: priorGoal.runId,
        revision: priorGoal.revision,
        targetStatus: 'complete',
        createdAt: Date.now(),
        evidence: 'Prior completion claim',
        messageID: 'prior-answer',
        toolCallID: 'prior-call',
      });
      await manager.persist(sessionID);
      projections.length = 0;
      const writeWal = manager.writeWalEntry.bind(manager);
      manager.writeWalEntry = async (...args) => {
        entered.resolve();
        await release.promise;
        if (creationFails) throw new Error('Injected creation commit failure');
        return writeWal(...args);
      };
      const added = manager.createGoal(sessionID, 'new objective', {});
      checkpoint = manager.persist(sessionID);
      await entered.promise;
      // The callback is the checkpoint boundary. Its invocation is observable
      // synchronously; no quiet-window polling or disk-speed assumption is used.
      const projectedBeforeCommit = projections.length;
      release.resolve();
      expect(await checkpoint).toBe(true);
      expect(projectedBeforeCommit).toBe(0);
      const saved = JSON.parse(
        await readFile(sessionStatePaths(root, sessionID).statePath, 'utf8'),
      ) as PersistedState;
      expect(saved.goals.map(goal => goal.goalId)).toEqual(
        creationFails
          ? [priorGoal.goalId]
          : [priorGoal.goalId, added.state.goalId],
      );
      expect(saved.pendingIntents?.map(intent => intent.goalId)).toEqual([
        priorGoal.goalId,
      ]);
      if (creationFails)
        expect(saved.invalidatedGoalIds).toContain(added.state.goalId);
    } finally {
      release.resolve();
      await checkpoint?.catch(() => {});
      await manager.drainWalWrites();
      await rm(root, {recursive: true, force: true});
    }
  });
}
