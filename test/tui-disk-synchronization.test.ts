import {afterEach, describe, expect, spyOn, test} from 'bun:test';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as disk from '../src/tui-disk-state.ts';
import type {DiskGoalRead} from '../src/tui-disk-state.ts';
import {createDiskRefreshLoop} from '../src/tui-companion-refresh.ts';
import {createGoalState} from '../src/state-machine.ts';
import {
  createTuiStateStore,
  serializeGoalForTui,
  type GoalTuiEvent,
  type GoalTuiSnapshot,
} from '../src/tui-state.ts';
import {deferred} from './wait-for.ts';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function snapshot(condition: string, sessionID = 'ses_sync'): GoalTuiSnapshot {
  return serializeGoalForTui(createGoalState(sessionID, condition));
}

function readable(
  snapshots: GoalTuiSnapshot[],
  sessions = snapshots.map(s => s.sessionID),
): DiskGoalRead {
  const readableSessions = new Set(sessions);
  return {
    snapshots,
    filesRead: readableSessions.size,
    stateDirMissing: false,
    readableSessions,
  };
}

function fixture() {
  const source = spyOn(disk, 'readDiskGoalSnapshots');
  cleanup.push(() => source.mockRestore());
  const store = createTuiStateStore();
  const events: GoalTuiEvent[] = [];
  const loop = createDiskRefreshLoop({
    directory: join(tmpdir(), 'fixate-controlled-disk-read'),
    stateRoot: 'state',
    store,
    onEvent: event => events.push(event),
  });
  cleanup.push(() => loop.stop());
  return {source, store, events, loop};
}

describe('disk synchronization', () => {
  test('the first read hydrates silently and owns only goals observed on disk', async () => {
    const {source, store, events, loop} = fixture();
    const persisted = snapshot('persisted');
    const live = snapshot('live-only');
    store.applyEvent({
      kind: 'create',
      sessionID: live.sessionID,
      timestamp: 1,
      snapshot: live,
    });
    source.mockResolvedValue(readable([persisted]));

    await loop.tick();

    expect(store.getAllSnapshots().map(s => s.condition)).toEqual([
      'live-only',
      'persisted',
    ]);
    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([persisted.goalId]);
    expect(events).toEqual([]);
  });

  test('concurrent refreshes share a read and a later disk-only clear stays cleared', async () => {
    const {source, store, loop} = fixture();
    const persisted = snapshot('persisted');
    const read = deferred<DiskGoalRead>();
    source.mockReturnValueOnce(read.promise);
    const first = loop.tick();
    let joinedFinished = false;
    const joined = loop.tick().then(() => {
      joinedFinished = true;
    });
    await Promise.resolve();
    expect(source).toHaveBeenCalledTimes(1);
    expect(joinedFinished).toBe(false);

    read.resolve(readable([persisted]));
    await Promise.all([first, joined]);
    expect(store.getSnapshots(persisted.sessionID)).toHaveLength(1);

    source.mockResolvedValue(readable([], [persisted.sessionID]));
    await loop.tick();
    expect(store.getAllSnapshots()).toEqual([]);
    await loop.tick();
    expect(store.getAllSnapshots()).toEqual([]);
    expect(loop.getSnapshots()).toEqual([]);
  });

  test('a goal removed while the first read is pending is never reintroduced', async () => {
    const {source, store, events, loop} = fixture();
    const persisted = snapshot('cleared during hydration');
    const read = deferred<DiskGoalRead>();
    source.mockReturnValueOnce(read.promise);
    const hydration = loop.tick();

    store.applyEvent({
      kind: 'remove',
      sessionID: persisted.sessionID,
      goalId: persisted.goalId,
      timestamp: 2,
    });
    read.resolve(readable([persisted]));
    await hydration;
    expect(store.getAllSnapshots()).toEqual([]);
    expect(loop.getSnapshots()).toEqual([]);
    expect(events).toEqual([]);

    source.mockResolvedValue(readable([], [persisted.sessionID]));
    await loop.tick();
    expect(store.getAllSnapshots()).toEqual([]);
    expect(loop.getSnapshots()).toEqual([]);
    expect(events).toEqual([]);
  });

  test('a live update racing a stale disk clear retains baseline ownership without emitting a spurious create', async () => {
    const {source, store, events, loop} = fixture();
    const persisted = snapshot('working');
    source.mockResolvedValueOnce(readable([persisted]));
    await loop.tick();
    expect(events).toEqual([]);

    const read = deferred<DiskGoalRead>();
    source.mockReturnValueOnce(read.promise);
    const racingTick = loop.tick();

    const updated = {...persisted, totalTokens: 99, turnCount: 2};
    store.applyEvent({
      kind: 'usage',
      sessionID: updated.sessionID,
      timestamp: 2,
      snapshot: updated,
    });
    // Disk read returns a stale empty view while the live update arrived.
    read.resolve(readable([], [persisted.sessionID]));
    await racingTick;

    expect(
      store.getSnapshot(updated.sessionID, updated.goalId)?.totalTokens,
    ).toBe(99);
    expect(loop.getSnapshots().map(s => s.totalTokens)).toEqual([99]);
    expect(events).toEqual([]);

    // Next tick sees disk caught up to the live snapshot: no spurious create/transition.
    source.mockResolvedValue(readable([updated]));
    await loop.tick();
    expect(events).toEqual([]);
    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([persisted.goalId]);
  });

  test('a pending read cannot rewind a newer live usage update at the same revision', async () => {
    const {source, store, loop} = fixture();
    const persisted = snapshot('working');
    const updated = {...persisted, totalTokens: 42, turnCount: 1};
    const read = deferred<DiskGoalRead>();
    source.mockReturnValueOnce(read.promise);
    const hydration = loop.tick();

    store.applyEvent({
      kind: 'usage',
      sessionID: updated.sessionID,
      timestamp: 2,
      snapshot: updated,
    });
    read.resolve(readable([persisted]));
    await hydration;

    expect(store.getSnapshot(updated.sessionID, updated.goalId)).toMatchObject({
      revision: persisted.revision,
      totalTokens: 42,
      turnCount: 1,
    });
    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([persisted.goalId]);
    source.mockResolvedValue(readable([updated]));
    await loop.tick();
    expect(
      store.getSnapshot(updated.sessionID, updated.goalId)?.totalTokens,
    ).toBe(42);
  });

  test('disk ownership survives a live snapshot replacing its origin marker', async () => {
    const {source, store, loop} = fixture();
    const persisted = snapshot('persisted');
    const live = snapshot('live-only');
    source.mockResolvedValue(readable([persisted]));
    await loop.tick();

    for (const state of [persisted, live]) {
      store.applyEvent({
        kind: 'usage',
        sessionID: state.sessionID,
        timestamp: 2,
        snapshot: state,
      });
    }
    expect(
      store.getSnapshot(persisted.sessionID, persisted.goalId)?.origin,
    ).toBe(undefined);
    await loop.tick();

    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([persisted.goalId]);
    expect(store.getSnapshot(live.sessionID, live.goalId)).toEqual(live);
  });

  test('an unreadable session retains its goals and ownership until a readable clear', async () => {
    const {source, store, events, loop} = fixture();
    const unreadable = snapshot('temporarily unreadable', 'ses_unreadable');
    const other = snapshot('other session', 'ses_other');
    source.mockResolvedValue(readable([unreadable, other]));
    await loop.tick();

    source.mockResolvedValue(readable([other]));
    await loop.tick();
    expect(
      store.getSnapshot(unreadable.sessionID, unreadable.goalId),
    ).toBeDefined();
    expect(
      loop
        .getSnapshots()
        .map(s => s.goalId)
        .sort(),
    ).toEqual([unreadable.goalId, other.goalId].sort());
    expect(events).toEqual([]);

    source.mockResolvedValue(
      readable([other], [other.sessionID, unreadable.sessionID]),
    );
    await loop.tick();
    expect(
      store.getSnapshot(unreadable.sessionID, unreadable.goalId),
    ).toBeUndefined();
    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([other.goalId]);
  });

  test('stopping a pending refresh preserves the accepted baseline and applies nothing late', async () => {
    const {source, store, events, loop} = fixture();
    let listeners = 0;
    const subscribe = store.subscribe;
    const subscription = spyOn(store, 'subscribe').mockImplementation(
      listener => {
        const unsubscribe = subscribe(listener);
        let active = true;
        listeners++;
        return () => {
          if (active) {
            active = false;
            listeners--;
          }
          unsubscribe();
        };
      },
    );
    cleanup.push(() => subscription.mockRestore());
    const persisted = snapshot('accepted baseline');
    source.mockResolvedValueOnce(readable([persisted]));
    await loop.tick();
    expect(listeners).toBe(0);
    const read = deferred<DiskGoalRead>();
    source.mockReturnValueOnce(read.promise);
    const pending = loop.tick();
    expect(listeners).toBe(1);

    loop.stop();
    expect(listeners).toBe(0);
    read.resolve(readable([], [persisted.sessionID]));
    await pending;

    expect(listeners).toBe(0);
    expect(
      store.getSnapshot(persisted.sessionID, persisted.goalId),
    ).toBeDefined();
    expect(loop.getSnapshots().map(s => s.goalId)).toEqual([persisted.goalId]);
    expect(events).toEqual([]);
  });

  test('archived achieved goal emits complete transition toast instead of Goal cleared and genuine clear keeps condition', async () => {
    const {mkdtempSync, rmSync} = await import('node:fs');
    const {writeStateFile} = await import('../src/persistence-wal.ts');
    const {formatCuratedToast} = await import('../src/tui-toast-policy.ts');

    const dir = mkdtempSync(join(tmpdir(), 'fixate-disk-archive-'));
    try {
      const sid = 'ses_archive_toast';
      const statePath = join(
        dir,
        '.opencode',
        'goals',
        'sessions',
        sid,
        'state.json',
      );
      const gDone = createGoalState(sid, 'Fix the task ledger bugs', {
        goalId: 'g-done',
      });
      const gClear = createGoalState(sid, 'Temporary scratch goal', {
        goalId: 'g-clear',
      });
      await writeStateFile(
        statePath,
        [gDone, gClear],
        [],
        [],
        [],
        [],
        [],
        [{sessionID: sid, goalId: gDone.goalId}],
      );

      const store = createTuiStateStore();
      const events: GoalTuiEvent[] = [];
      const loop = createDiskRefreshLoop({
        directory: dir,
        store,
        onEvent: ev => events.push(ev),
      });
      cleanup.push(() => loop.stop());

      // Baseline tick hydrates silently AND focuses g-done (not g-clear!).
      await loop.tick();
      expect(events).toEqual([]);
      expect(store.getFocused(sid)?.goalId).toBe(gDone.goalId);

      // Server settles g-done (archives to results as achieved, removes from goals[])
      // and clears g-clear (archives as cleared, removes from goals[]).
      await writeStateFile(
        statePath,
        [],
        [
          {
            goalId: gDone.goalId,
            sessionID: sid,
            condition: gDone.condition,
            state: 'achieved',
            reason: 'attested complete',
            evidence: '5/5 tests pass',
            blockedReason: '',
            turnCount: 1,
            totalTokens: 500,
            tokenBudget: null,
            createdAt: gDone.createdAt,
            usage: gDone.usage,
            startedAt: gDone.createdAt,
            finishedAt: Date.now(),
            lastStatus: 'Complete',
            lastCheckpoint: null,
            checkpoints: [],
            history: [],
            lastClaim: {
              claimId: 'c1',
              timestamp: Date.now(),
              actor: 'agent',
              claimedStatus: 'complete',
              claimText: 'done',
              check: {
                path: 'judge',
                verdict: 'COMPLETE',
                evidence: ['tests pass'],
                timestamp: Date.now(),
              },
              outcome: {
                status: 'verified-complete',
                detail: 'verified',
                timestamp: Date.now(),
              },
            },
          },
          {
            goalId: gClear.goalId,
            sessionID: sid,
            condition: gClear.condition,
            state: 'cleared',
            reason: 'cleared by user',
            evidence: '',
            blockedReason: '',
            turnCount: 0,
            totalTokens: 0,
            tokenBudget: null,
            createdAt: gClear.createdAt,
            usage: gClear.usage,
            startedAt: gClear.createdAt,
            finishedAt: Date.now(),
            lastStatus: 'Cleared',
            lastCheckpoint: null,
            checkpoints: [],
            history: [],
          },
        ],
        [],
        [],
        [],
        [],
        [],
      );

      await loop.tick();
      expect(store.getSnapshots(sid)).toEqual([]);

      const doneEv = events.find(
        e => (e.goalId ?? e.snapshot?.goalId) === gDone.goalId,
      );
      expect(doneEv?.kind).toBe('transition');
      expect(doneEv?.snapshot?.status).toBe('complete');
      const doneToast = formatCuratedToast(doneEv!);
      expect(doneToast.variant).toBe('success');
      expect(doneToast.message).toContain(
        'Goal complete: Fix the task ledger bugs',
      );

      const clearEv = events.find(
        e => (e.goalId ?? e.snapshot?.goalId) === gClear.goalId,
      );
      expect(clearEv?.kind).toBe('remove');
      const clearToast = formatCuratedToast(clearEv!);
      expect(clearToast.message).toBe('Goal cleared: Temporary scratch goal');
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});

test('settlement between disk reads removes a live card without dropping its neighbor', async () => {
  const {source, store, loop, events} = fixture();
  const a = snapshot('settles quickly'),
    b = snapshot('live only');
  source.mockResolvedValue(readable([], [a.sessionID]));
  await loop.tick();
  for (const goal of [a, b])
    store.applyEvent({
      kind: 'create',
      snapshot: goal,
      sessionID: goal.sessionID,
      timestamp: Date.now(),
    });
  source.mockResolvedValue({
    ...readable([], [a.sessionID]),
    archivedResults: new Map([
      [
        a.sessionID + '\0' + a.goalId,
        {
          sessionID: a.sessionID,
          goalId: a.goalId,
          condition: a.condition,
          state: 'achieved',
          reason: 'accepted',
          blockedReason: '',
          lastClaim: null,
        },
      ],
    ]),
  });
  await loop.tick();
  await loop.tick();
  expect(store.getAllSnapshots()).toEqual([b]);
  expect(events.map(e => [e.snapshot?.goalId, e.snapshot?.status])).toEqual([
    [a.goalId, 'complete'],
  ]);
});
