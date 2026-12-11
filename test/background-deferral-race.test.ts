import {describe, expect, test} from 'bun:test';
import {MAX_BACKGROUND_WAIT_MS} from '../src/plugin-v2-helpers.ts';
import {GoalStateMachine, type GoalState} from '../src/state-machine.ts';
import {capturePoller, createIdleStateFixture} from './idle-state-fixture.ts';

describe('review-05 F4: escalation TOCTOU', () => {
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
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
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
      await gate;
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    // Let the escalation reach the announcement await.
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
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
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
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
        await gate;
      }
      await announce(sessionID, message);
    };
    const one = f.runtime.escalateBackgroundDeferral!(sid);
    await new Promise<void>(resolve => setImmediate(resolve));
    // The second caller queues behind the first while it is still awaiting.
    const two = f.runtime.escalateBackgroundDeferral!(sid);
    release();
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
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const addNotice = f.machine.addNotice.bind(f.machine);
    f.machine.addNotice = async (...args) => {
      // An authoritative empty-background idle clears the deferral and
      // re-arms the already-paused goal while escalation is mid-loop.
      f.runtime.backgroundDeferrals!.delete(sid);
      f.runtime.backgroundBlockedUntil.delete(sid);
      await gate;
      return addNotice(...args);
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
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
    // While the escalation's transition waits on the machine lock, an
    // empty-background idle clears the deferral and dispatches session.idle;
    // the event hook re-arms nothing (goal still active) and consumes the
    // sole clear. The queued transition must refuse to pause.
    const transition = f.machine.transition.bind(f.machine);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    f.machine.transition = async (...args) => {
      const result = transition(...args);
      // Clear the deferral and run the event hook before the queued
      // transition acquires the lock.
      f.runtime.backgroundDeferrals!.delete(sid);
      f.runtime.backgroundBlockedUntil.delete(sid);
      await gate;
      return result;
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await escalation;
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.machine.snapshot().stopReason).toBe('');
    expect(f.announcements).toHaveLength(0);
    expect(f.machine.snapshot().pendingNotices.length).toBe(0);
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
