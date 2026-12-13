import {describe, expect, test} from 'bun:test';
import {deferred} from './wait-for.ts';
import {mkdir, mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MAX_BACKGROUND_WAIT_MS} from '../src/background-deferral.ts';
import {refreshV2BackgroundDeferral} from '../src/plugin-v2-activity.ts';
import {bridgeExperimentalIdle} from '../src/plugin-v2-event-bridge.ts';
import {deserializeGoal} from '../src/persistence.ts';
import {recoverState, writeStateFile} from '../src/persistence-wal.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {
  DEFAULT_GOAL_OPTIONS,
  SessionStateManager,
} from '../src/session-state-manager.ts';
import {GoalStateMachine, type GoalState} from '../src/state-machine.ts';
import {capturePoller, createIdleStateFixture} from './idle-state-fixture.ts';

describe('background escalation interleavings', () => {
  test('a completed child execution refreshes the clock before expiry is decided', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    const expired = {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    };
    f.runtime.backgroundDeferrals!.set(sid, expired);
    f.runtime.backgroundBlockedUntil.set(sid, old);
    let refreshes = 0;
    f.runtime.refreshBackgroundDeferral = async sessionID => {
      expect(sessionID).toBe(sid);
      refreshes++;
      const now = Date.now();
      f.runtime.backgroundDeferrals!.set(sid, {
        ...expired,
        since: now,
        jobSince: {'subagent:child-1': now},
        subagentIdle: {'subagent:child-1': now},
        nextRecheckAt: now + 30_000,
      });
      f.runtime.backgroundBlockedUntil.set(sid, now + 30_000);
      return f.runtime.backgroundDeferrals!.get(sid);
    };

    await f.runtime.escalateBackgroundDeferral!(sid);

    expect(refreshes).toBe(1);
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.get(sid)).not.toBe(expired);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
  });

  test('a poller extension preserves the last completed child execution', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const now = Date.now();
    const subagentIdle = {'subagent:child-1': now - 60_000};
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: now,
      nextRecheckAt: now - 1,
      extensions: 0,
      jobSince: {'subagent:child-1': now},
      subagentIdle,
    });
    f.runtime.backgroundBlockedUntil.set(sid, now - 1);

    await capturePoller(f.deps)();

    const extended = f.runtime.backgroundDeferrals!.get(sid)!;
    expect(extended.extensions).toBe(1);
    expect(extended.subagentIdle).toEqual(subagentIdle);
    expect(extended.jobSince).toEqual({'subagent:child-1': now});
  });

  test('a deferral recorded while an escalation is awaiting announce survives the cleanup', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    // Block the announcement until we record a newer deferral mid-escalation.
    const entered = deferred<void>();
    const finish = deferred<void>();
    f.deps.announceGoalDecision = async () => {
      // experimental.idle observed a fresh turnover while escalation was
      // awaiting the announcement.
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child-2'],
        since: Date.now(),
        nextRecheckAt: Date.now() + 30_000,
        extensions: 0,
        jobSince: {'subagent:child-2': Date.now()},
      });
      f.runtime.backgroundBlockedUntil.set(sid, Date.now() + 30_000);
      entered.resolve();
      await finish.promise;
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await entered.promise;
    finish.resolve();
    await escalation;
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    // The newer deferral must survive: the trailing cleanup only removes the
    // records the escalation actually observed.
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
    expect(f.runtime.backgroundDeferrals!.get(sid)?.jobKeys).toEqual([
      'subagent:child-2',
    ]);
    expect(f.runtime.backgroundBlockedUntil.has(sid)).toBe(true);
  });

  test('a queued escalation cannot delete a turnover deferral recorded while it waited', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    const entered = deferred<void>();
    const finish = deferred<void>();
    const announce = f.deps.announceGoalDecision!;
    let first = true;
    f.deps.announceGoalDecision = async (sessionID, message) => {
      if (first) {
        first = false;
        // experimental.idle observed a fresh turnover while the first
        // escalation was awaiting the announcement.
        f.runtime.backgroundDeferrals!.set(sid, {
          jobKeys: ['subagent:child-2'],
          since: Date.now(),
          nextRecheckAt: Date.now() + 30_000,
          extensions: 0,
          jobSince: {'subagent:child-2': Date.now()},
        });
        f.runtime.backgroundBlockedUntil.set(sid, Date.now() + 30_000);
        entered.resolve();
        await finish.promise;
      }
      await announce(sessionID, message);
    };
    const one = f.runtime.escalateBackgroundDeferral!(sid);
    await entered.promise;
    // The second caller queues behind the first while it is still awaiting.
    const two = f.runtime.escalateBackgroundDeferral!(sid);
    finish.resolve();
    await Promise.all([one, two]);
    // The queued call must not adopt the fresh deferral as its own and delete it.
    expect(f.runtime.backgroundDeferrals!.get(sid)?.jobKeys).toEqual([
      'subagent:child-2',
    ]);
    expect(f.runtime.backgroundBlockedUntil.has(sid)).toBe(true);
    expect(f.announcements).toHaveLength(1);
  });

  test('a clear during a multi-goal escalation stops the remaining pauses', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const second = new GoalStateMachine(
      {...f.machine.snapshot(), goalId: 'second-goal'},
      {onCommit: async () => {}},
    );
    const all = [f.machine, second];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(sid, all);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    const entered = deferred<void>();
    const finish = deferred<void>();
    const addNotice = f.machine.addNotice.bind(f.machine);
    f.machine.addNotice = async (...args) => {
      // The authoritative background observation clears the deferral mid-loop.
      f.runtime.backgroundDeferrals!.delete(sid);
      f.runtime.backgroundBlockedUntil.delete(sid);
      entered.resolve();
      await finish.promise;
      return addNotice(...args);
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await entered.promise;
    finish.resolve();
    await escalation;
    expect(f.machine.snapshot().status).toBe('paused');
    // The remaining goal must not be paused after the background cleared.
    expect(second.snapshot().status).toBe('active');
  });

  test('a disposed runtime cannot pause or persist from a queued escalation', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    f.runtime.disposed = true;
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
  });

  test('a failing escalation rejects its caller without an unhandled rejection', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    f.session.persist = async () => {
      throw new Error('state disk full');
    };
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      await expect(f.runtime.escalateBackgroundDeferral!(sid)).rejects.toThrow(
        'state disk full',
      );
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(unhandled).toEqual([]);
  });

  test('an announcement failure cannot skip persistence or deferral cleanup', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    let persists = 0;
    const persist = f.session.persist;
    f.session.persist = async () => {
      persists += 1;
      return persist();
    };
    f.deps.announceGoalDecision = async () => {
      throw new Error('announce transport failed');
    };
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(persists).toBe(1);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
    expect(f.runtime.backgroundBlockedUntil.has(sid)).toBe(false);
    expect(f.errors).toHaveLength(1);
  });

  test('concurrent expiries from pollTick and experimental.idle escalate exactly once', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    const seed = () => {
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child-1'],
        since: old,
        nextRecheckAt: old,
        extensions: 0,
        jobSince: {'subagent:child-1': old},
      });
      f.runtime.backgroundBlockedUntil.set(sid, old);
    };
    seed();
    const runTick = capturePoller(f.deps);
    // Fire the poller tick and a direct escalation concurrently.
    const tickPromise = runTick();
    const directPromise = f.runtime.escalateBackgroundDeferral!(sid);
    await Promise.all([tickPromise, directPromise]);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
    expect(f.machine.snapshot().pendingNotices.length).toBe(1);
  });

  test('an authoritative clear dispatching session.idle while the pause transition queues does not strand the goal', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const lockEntered = deferred<void>();
    const releaseLock = deferred<void>();
    const pauseQueued = deferred<void>();
    const clearObserved = deferred<void>();
    const finishClear = deferred<void>();
    const machine = new GoalStateMachine(f.machine.snapshot(), {
      onCommit: async (_snapshot, transition) => {
        if (transition.detail === 'Hold before the background pause') {
          lockEntered.resolve();
          await releaseLock.promise;
        }
      },
    });
    f.session.getMachine = () => machine;
    f.session.listMachines = () => [machine];
    f.runtime.sessionGoals.set(sid, [machine]);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    const transition = machine.transition.bind(machine);
    machine.transition = (...args) => {
      const result = transition(...args);
      if (args[0] === 'paused') pauseQueued.resolve();
      return result;
    };
    f.session.persist = async () => {
      clearObserved.resolve();
      await finishClear.promise;
      return true;
    };
    const holding = machine.mutate(() => {}, {
      source: 'idle-handler',
      detail: 'Hold before the background pause',
    });
    let escalation: Promise<void> | undefined;
    let clear: Promise<void> | undefined;
    try {
      await lockEntered.promise;
      escalation = f.runtime.escalateBackgroundDeferral!(sid);
      await pauseQueued.promise;
      clear = bridgeExperimentalIdle(sid, [], {
        hooks: Object.assign(f.hooks, {runtime: f.runtime}),
        idleStateBySession: new Map(),
        lastObservedTurnBySession: new Map(),
        nextIdleSeq: () => 1,
      });
      await clearObserved.promise;
      expect(machine.snapshot().status).toBe('active');
      releaseLock.resolve();
      await holding;
      await escalation;
      finishClear.resolve();
      await clear;
      expect(machine.snapshot().status).toBe('active');
      expect(machine.snapshot().stopReason).toBe('');
      expect(f.announcements).toHaveLength(0);
      expect(machine.snapshot().pendingNotices).toHaveLength(0);
    } finally {
      releaseLock.resolve();
      finishClear.resolve();
      await Promise.allSettled([holding, escalation, clear]);
    }
  });

  test('a mid-loop transition failure keeps the deferral records so a later expiry can retry', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const second = new GoalStateMachine(
      {...f.machine.snapshot(), goalId: 'second-goal'},
      {onCommit: async () => {}},
    );
    const all = [f.machine, second];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(sid, all);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    const deferral = {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    };
    f.runtime.backgroundDeferrals!.set(sid, deferral);
    f.runtime.backgroundBlockedUntil.set(sid, old);
    const addNotice = f.machine.addNotice.bind(f.machine);
    f.machine.addNotice = async () => {
      throw new Error('notice store failed');
    };
    await expect(f.runtime.escalateBackgroundDeferral!(sid)).rejects.toThrow(
      'notice store failed',
    );
    // The first goal paused, but the throw must not strip the deferral: the
    // remaining goal stays unprotected only until the next expiry retries.
    expect(f.machine.snapshot().status).toBe('paused');
    expect(second.snapshot().status).toBe('active');
    expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
    expect(f.runtime.backgroundBlockedUntil.get(sid)).toBe(old);
    // Restore addNotice and retry: the second goal now pauses and the records
    // clear.
    f.machine.addNotice = addNotice;
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(second.snapshot().status).toBe('paused');
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
    expect(f.runtime.backgroundBlockedUntil.has(sid)).toBe(false);
  });

  test('a lease lost mid-loop stops further pauses, announcement, and record cleanup', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const second = new GoalStateMachine(
      {...f.machine.snapshot(), goalId: 'second-goal'},
      {onCommit: async () => {}},
    );
    const all = [f.machine, second];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(sid, all);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    const deferral = {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    };
    f.runtime.backgroundDeferrals!.set(sid, deferral);
    f.runtime.backgroundBlockedUntil.set(sid, old);
    // Lose the lease only after the first goal has fully paused (transition +
    // notice): the remaining goals, the announcement, and the record cleanup
    // must all be gated on ownership.
    const addNotice = f.machine.addNotice.bind(f.machine);
    f.machine.addNotice = async (...args) => {
      const result = await addNotice(...args);
      f.runtime.canDriveSession = () => false;
      return result;
    };
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('paused');
    // The remaining goal is untouched and nothing is announced or cleaned up
    // on a session this process can no longer drive.
    expect(second.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
    expect(f.runtime.backgroundBlockedUntil.get(sid)).toBe(old);
  });
});

describe('escalation retry after a failed write', () => {
  test('a retry records and announces a pause whose first write failed before clearing the deferral', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const commits: GoalState[] = [];
    let failNext = true;
    const machine = new GoalStateMachine(f.machine.snapshot() as GoalState, {
      onCommit: async snapshot => {
        if (failNext) {
          failNext = false;
          throw new Error('WAL append failed');
        }
        commits.push(snapshot as GoalState);
      },
    });
    f.session.listMachines = () => [machine];
    f.runtime.sessionGoals.set(sid, [machine]);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    const deferral = {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    };
    f.runtime.backgroundDeferrals!.set(sid, deferral);
    f.runtime.backgroundBlockedUntil.set(sid, old);
    await expect(f.runtime.escalateBackgroundDeferral!(sid)).rejects.toThrow(
      'WAL append failed',
    );
    // In memory the goal is paused, but nothing durable was written and the
    // deferral survives for a retry.
    expect(machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    expect(commits).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
    expect(f.announcements).toHaveLength(0);

    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(
      commits.some(
        c =>
          c.status === 'paused' &&
          c.stopReason === 'background completion unreported',
      ),
    ).toBe(true);
    expect(f.announcements).toHaveLength(1);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);

    // A later expiry for the now-recorded pause stays silent.
    f.runtime.backgroundDeferrals!.set(sid, {...deferral});
    const committed = commits.length;
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(commits).toHaveLength(committed);
    expect(f.announcements).toHaveLength(1);
  });
});

async function persistedBackgroundFixture(afterSave?: () => Promise<void>) {
  const directory = await mkdtemp(
    join(tmpdir(), 'fixate-background-receipts-'),
  );
  const f = createIdleStateFixture();
  const sid = f.session.sessionID;
  const paths = sessionStatePaths(directory, sid);
  const manager: SessionStateManager = new SessionStateManager(
    f.runtime,
    async (sessionID): Promise<boolean> => {
      const state = manager.getPersistedState(sessionID);
      const saved = await writeStateFile(
        paths.statePath,
        state.goals.map(deserializeGoal),
        state.results,
        state.sessionOrdered,
        state.invalidatedGoalIds,
        state.pendingIntents,
      );
      if (saved) await afterSave?.();
      return saved;
    },
    directory,
    undefined,
    new Map(),
    async () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    DEFAULT_GOAL_OPTIONS,
    async (...args) => {
      f.errors.push(args);
    },
  );
  f.runtime.sessionGoals.clear();
  f.session.getMachine = () => manager.getMachine(sid);
  f.session.listMachines = () => manager.listMachines(sid);
  f.session.persist = () => manager.persist(sid);
  const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
  const deferral = {
    jobKeys: ['subagent:child-1'],
    since: old,
    nextRecheckAt: old,
    extensions: 0,
    jobSince: {'subagent:child-1': old},
  };
  f.runtime.backgroundDeferrals!.set(sid, deferral);
  f.runtime.backgroundBlockedUntil.set(sid, old);
  return {f, sid, directory, paths, manager, deferral};
}

describe('durability across failed background writes', () => {
  test('the timeout receipt survives an actual snapshot write failure through WAL recovery', async () => {
    const {f, sid, directory, paths, manager} =
      await persistedBackgroundFixture();
    try {
      const machine = manager.createGoal(sid, 'Keep the timeout receipt', {});
      await manager.persist(sid);
      await rename(paths.statePath, `${paths.statePath}.saved`);
      await mkdir(paths.statePath);

      await f.runtime.escalateBackgroundDeferral!(sid);

      expect(machine.snapshot().pendingNotices).toHaveLength(1);
      expect(f.announcements).toHaveLength(1);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
      await rm(paths.statePath, {recursive: true});
      await rename(`${paths.statePath}.saved`, paths.statePath);
      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(recovered.goals).toHaveLength(1);
      expect(recovered.goals[0]!.status).toBe('paused');
      expect(recovered.goals[0]!.pendingNotices).toEqual(
        machine.snapshot().pendingNotices,
      );
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  test('an earlier goal retains its announcement when a later failed pause is explicitly stopped before retry', async () => {
    const {f, sid, directory, paths, manager, deferral} =
      await persistedBackgroundFixture();
    try {
      const first = manager.createGoal(sid, 'First background goal', {});
      const second = manager.createGoal(sid, 'Second background goal', {});
      await manager.persist(sid);
      const transition = second.transition.bind(second);
      second.transition = async (...args) => {
        await rename(paths.ledgerPath, `${paths.ledgerPath}.saved`);
        await mkdir(paths.ledgerPath);
        return transition(...args);
      };

      await expect(
        f.runtime.escalateBackgroundDeferral!(sid),
      ).rejects.toThrow();

      expect(first.snapshot().pendingNotices).toHaveLength(1);
      expect(f.announcements).toHaveLength(0);
      expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
      second.transition = transition;
      await rm(paths.ledgerPath, {recursive: true});
      await rename(`${paths.ledgerPath}.saved`, paths.ledgerPath);
      await second.pause({
        source: 'slash-command',
        stopReason: 'explicit pause',
        detail: 'User paused the second goal.',
        restate: {
          stopReasons: new Set(['background completion unreported']),
        },
      });
      await f.runtime.escalateBackgroundDeferral!(sid);

      expect(first.snapshot().pendingNotices).toHaveLength(1);
      expect(second.snapshot().stopReason).toBe('explicit pause');
      expect(second.snapshot().pendingNotices).toHaveLength(0);
      expect(f.announcements).toHaveLength(1);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(
        recovered.goals.find(g => g.goalId === first.state.goalId)!
          .pendingNotices,
      ).toEqual(first.snapshot().pendingNotices);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  test('a failed notice WAL append retries the same receipt after ordinary human input', async () => {
    const {f, sid, directory, paths, manager, deferral} =
      await persistedBackgroundFixture();
    try {
      const machine = manager.createGoal(sid, 'Retry the timeout receipt', {});
      await manager.persist(sid);
      const addNotice = machine.addNotice.bind(machine);
      machine.addNotice = async (...args) => {
        await rename(paths.ledgerPath, `${paths.ledgerPath}.saved`);
        await mkdir(paths.ledgerPath);
        return addNotice(...args);
      };

      await expect(
        f.runtime.escalateBackgroundDeferral!(sid),
      ).rejects.toThrow();

      const pending = machine.snapshot().pendingNotices;
      expect(pending).toHaveLength(1);
      expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
      expect(f.announcements).toHaveLength(0);
      expect(
        JSON.parse(await readFile(paths.statePath, 'utf8')).goals[0]
          .pendingNotices,
      ).toHaveLength(0);
      await expect(
        f.runtime.escalateBackgroundDeferral!(sid),
      ).rejects.toThrow();
      expect(machine.snapshot().pendingNotices).toEqual(pending);
      await f.hooks['chat.message']!(
        {sessionID: sid, messageID: 'human-after-failed-notice'},
        {
          message: {id: 'human-after-failed-notice'},
          parts: [{type: 'text', text: 'Keep the explanation concise.'}],
        } as never,
      );
      machine.addNotice = addNotice;
      await rm(paths.ledgerPath, {recursive: true});
      await rename(`${paths.ledgerPath}.saved`, paths.ledgerPath);
      await f.runtime.escalateBackgroundDeferral!(sid);

      expect(machine.snapshot().pendingNotices).toEqual(pending);
      expect(f.announcements).toHaveLength(1);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
      await rename(paths.statePath, `${paths.statePath}.saved`);
      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(recovered.goals[0]!.pendingNotices).toEqual(pending);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  test('a real WAL append failure retains the deferral until a durable retry', async () => {
    const {f, sid, directory, paths, manager, deferral} =
      await persistedBackgroundFixture();
    try {
      const machine = manager.createGoal(
        sid,
        'Check background persistence',
        {},
      );
      await manager.persist(sid);
      // A directory at the ledger path makes the actual WAL append fail.
      // The state-machine callback, WAL queue, and snapshot writer are real.
      await rename(paths.ledgerPath, `${paths.ledgerPath}.saved`);
      await mkdir(paths.ledgerPath);
      await expect(
        f.runtime.escalateBackgroundDeferral!(sid),
      ).rejects.toThrow();
      expect(machine.snapshot().stopReason).toBe(
        'background completion unreported',
      );
      expect(f.runtime.backgroundDeferrals!.get(sid)).toBe(deferral);
      expect(f.announcements).toHaveLength(0);
      expect(
        JSON.parse(await readFile(paths.statePath, 'utf8')).goals[0].status,
      ).toBe('active');

      // Ordinary input cancels outstanding work but neither changes the pause
      // nor writes it. The pending WAL retry must survive that control boundary.
      const epoch = machine.currentControlEpoch;
      await f.hooks['chat.message']!(
        {sessionID: sid, messageID: 'human-after-failed-pause'},
        {
          message: {id: 'human-after-failed-pause'},
          parts: [{type: 'text', text: 'Keep the analysis concise.'}],
        } as never,
      );
      expect(machine.currentControlEpoch).toBeGreaterThan(epoch);
      expect(machine.snapshot().status).toBe('paused');

      await rm(paths.ledgerPath, {recursive: true});
      await rename(`${paths.ledgerPath}.saved`, paths.ledgerPath);
      await f.runtime.escalateBackgroundDeferral!(sid);

      const recovered = await recoverState(paths.statePath, paths.ledgerPath);
      expect(recovered.goals).toHaveLength(1);
      expect(recovered.goals[0]!.status).toBe('paused');
      expect(recovered.goals[0]!.stopReason).toBe(
        'background completion unreported',
      );
      expect(machine.snapshot().pendingNotices).toHaveLength(1);
      expect(f.announcements).toHaveLength(1);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);

      // Once durable, repeating the expiry cannot duplicate the receipt.
      f.runtime.backgroundDeferrals!.set(sid, {...deferral});
      const ledger = await readFile(paths.ledgerPath, 'utf8');
      await f.runtime.escalateBackgroundDeferral!(sid);
      expect(await readFile(paths.ledgerPath, 'utf8')).toBe(ledger);
      expect(f.announcements).toHaveLength(1);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
});

for (const retention of [0, 1]) {
  test(`a stale snapshot recovers all receipts with ${retention} retained ledgers`, async () => {
    const {f, sid, directory, paths, manager} =
      await persistedBackgroundFixture();
    try {
      const goals = ['first', 'second'].map(name =>
        manager.createGoal(sid, name, {}),
      );
      await manager.persist(sid);
      manager.ledgerMaxBytes = 1;
      manager.ledgerRetentionFiles = retention;
      await rename(paths.statePath, paths.statePath + '.saved');
      await mkdir(paths.statePath);
      await f.runtime.escalateBackgroundDeferral!(sid);
      expect(f.announcements).toHaveLength(1);
      await rm(paths.statePath, {recursive: true});
      await rename(paths.statePath + '.saved', paths.statePath);
      const recovered = await recoverState(
        paths.statePath,
        paths.ledgerPath,
        retention,
      );
      for (const goal of goals) {
        const saved = recovered.goals.find(g => g.goalId === goal.state.goalId);
        expect(saved?.stopReason).toBe('background completion unreported');
        expect(saved?.pendingNotices).toEqual(goal.snapshot().pendingNotices);
        expect(saved?.pendingNotices).toHaveLength(1);
      }
      expect(await manager.persist(sid)).toBe(true);
      expect(await Bun.file(paths.ledgerPath).exists()).toBe(false);
      if (retention)
        expect(await Bun.file(paths.ledgerPath + '.1').exists()).toBe(true);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('a new WAL append outlives an older checkpoint that completes later', async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const {manager, sid, paths, directory} = await persistedBackgroundFixture(
    async () => {
      entered.resolve();
      await release.promise;
    },
  );
  manager.ledgerMaxBytes = 1;
  manager.ledgerRetentionFiles = 0;
  const first = manager.createGoal(sid, 'Earlier snapshot', {});
  const saving = manager.persist(sid);
  try {
    await entered.promise;
    const second = manager.createGoal(sid, 'Later write', {});
    await manager.drainWalWrites();
    release.resolve();
    expect(await saving).toBe(true);
    const recovered = await recoverState(paths.statePath, paths.ledgerPath, 0);
    expect(recovered.goals.map(goal => goal.goalId)).toEqual([
      first.state.goalId,
      second.state.goalId,
    ]);
  } finally {
    release.resolve();
    await saving;
    await rm(directory, {recursive: true, force: true});
  }
});

test('retry keeps a failed timeout receipt when only a different child advances', async () => {
  const {f, sid, directory, paths, manager, deferral} =
    await persistedBackgroundFixture();
  try {
    const machine = manager.createGoal(sid, 'Check the overdue job', {});
    await manager.persist(sid);
    const old = deferral.since;
    const wait = {
      ...deferral,
      jobKeys: ['subagent:slow', 'subagent:other'],
      jobSince: {'subagent:slow': old, 'subagent:other': old},
      subagentIdle: {'subagent:slow': -1, 'subagent:other': -1},
    };
    f.runtime.backgroundDeferrals!.set(sid, wait);
    let advanced = false;
    f.runtime.refreshBackgroundDeferral = id =>
      refreshV2BackgroundDeferral(id, f.runtime, async ({sessionID}) => ({
        id: sessionID,
        time: {
          created: old,
          ...(advanced && sessionID === 'other' ? {idle: Date.now()} : {}),
        },
      }));
    await rename(paths.ledgerPath, `${paths.ledgerPath}.saved`);
    await mkdir(paths.ledgerPath);
    await expect(f.runtime.escalateBackgroundDeferral!(sid)).rejects.toThrow();
    expect(machine.state.status).toBe('paused');
    await rm(paths.ledgerPath, {recursive: true});
    await rename(`${paths.ledgerPath}.saved`, paths.ledgerPath);
    advanced = true;
    await f.runtime.escalateBackgroundDeferral!(sid);
    const recovered = await recoverState(paths.statePath, paths.ledgerPath);
    expect(recovered.goals[0]!.status).toBe('paused');
    expect(recovered.goals[0]!.pendingNotices).toHaveLength(1);
    expect(f.announcements).toHaveLength(1);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
