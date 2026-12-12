import {describe, expect, test} from 'bun:test';
import {mapV2EventToHandlers} from '../src/plugin-v2-event-bridge.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import {
  MAX_BACKGROUND_WAIT_MS,
  nextDeferralOnBlockedIdle,
} from '../src/background-deferral.ts';
import {shouldSuppressTrailingIdle} from '../src/plugin-v2-helpers.ts';
import {GoalStateMachine, type GoalState} from '../src/state-machine.ts';
import {
  capturePoller,
  createIdleStateFixture,
  idleAssistant,
} from './idle-state-fixture.ts';

describe('background deferrals survive control-only execution', () => {
  for (const start of ['session.execution.started', 'session.step.started']) {
    test(`${start} cannot let execution.succeeded bypass an outstanding deferral`, async () => {
      const f = createIdleStateFixture();
      const sid = f.session.sessionID;
      f.setMessages([
        idleAssistant('a1', 'Waiting for the running child.', 100),
      ]);
      const now = Date.now();
      const idleStateBySession = new Map([
        [sid, {turnSignature: 'id:a1', ts: now, backgroundBlocked: true}],
      ]);
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child-1'],
        since: now,
        nextRecheckAt: now + 30_000,
        extensions: 0,
        jobSince: {'subagent:child-1': now},
      });
      f.runtime.backgroundBlockedUntil.set(sid, now + 30_000);
      const deps = {
        ctx: {},
        hooks: Object.assign(f.hooks, {runtime: f.runtime}),
        idleStateBySession,
        lastObservedTurnBySession: new Map([[sid, 'id:a1']]),
        recentKickoffTexts: createRecentKickoffTextTracker(),
        locationDirectory: undefined,
        isStopped: () => false,
        stopSignal: new Promise<void>(() => {}),
      };
      await mapV2EventToHandlers({type: start, data: {sessionID: sid}}, deps);
      expect(idleStateBySession.has(sid)).toBe(false);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
      expect(
        await mapV2EventToHandlers(
          {
            type: 'session.execution.succeeded',
            id: 'blocked',
            data: {sessionID: sid},
          },
          deps,
        ),
      ).toBe('suppressed');
      expect(f.prompts).toHaveLength(0);
      // An authoritative empty-background idle clears these two runtime records.
      f.runtime.backgroundDeferrals!.delete(sid);
      f.runtime.backgroundBlockedUntil.delete(sid);
      expect(
        await mapV2EventToHandlers(
          {
            type: 'session.execution.succeeded',
            id: 'cleared',
            data: {sessionID: sid},
          },
          deps,
        ),
      ).toBe('handled');
      expect(f.prompts).toHaveLength(1);
      expect(f.errors).toEqual([]);
    });
  }

  test('deferral checks are session-scoped even when no idle record exists', () => {
    const records = new Map();
    const deferred = (sid: string) => sid === 'blocked';
    expect(
      shouldSuppressTrailingIdle(records, 'blocked', '', 0, deferred),
    ).toBe(true);
    expect(
      shouldSuppressTrailingIdle(records, 'unblocked', '', 0, deferred),
    ).toBe(false);
    expect(shouldSuppressTrailingIdle(records, 'blocked', '', 0)).toBe(false);
  });
});

describe('background escalation bounds one unchanged job set', () => {
  test('overlapping reports preserve the clock and cannot extend its final recheck', () => {
    const since = 1_000_000;
    const original = nextDeferralOnBlockedIdle({
      jobKeys: ['child:1'],
      existing: undefined,
      now: since,
    });
    const nearBound = nextDeferralOnBlockedIdle({
      jobKeys: ['child:1', 'child:2'],
      existing: {...original, extensions: 4},
      now: since + MAX_BACKGROUND_WAIT_MS - 10_000,
    });
    expect(nearBound.since).toBe(since);
    expect(nearBound.extensions).toBe(4);
    expect(nearBound.nextRecheckAt).toBe(since + MAX_BACKGROUND_WAIT_MS);
    // The whole observed set being replaced ends that episode: the new job
    // starts a fresh bound rather than inheriting the old set's age.
    const newJobs = nextDeferralOnBlockedIdle({
      jobKeys: ['child:3'],
      existing: nearBound,
      now: nearBound.nextRecheckAt,
    });
    expect(newJobs.since).toBe(nearBound.nextRecheckAt);
    expect(newJobs.extensions).toBe(0);
    expect(newJobs.nextRecheckAt).toBe(nearBound.nextRecheckAt + 30_000);
  });

  test('continuous turnover never pauses: each completion restarts the bound', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const runTick = capturePoller(f.deps);
      const sid = f.session.sessionID;
      const start = now;
      for (let n = 0; n <= 96; n++) {
        now = start + n * 10_000;
        const deferral = nextDeferralOnBlockedIdle({
          jobKeys: [`subagent:child-${n}`],
          existing: f.runtime.backgroundDeferrals!.get(sid),
          now,
        });
        f.runtime.backgroundDeferrals!.set(sid, deferral);
        f.runtime.backgroundBlockedUntil.set(sid, deferral.nextRecheckAt);
        await runTick();
        if (f.machine.snapshot().status === 'paused') break;
      }
      // Every report replaced the previous job (turnover): no single set
      // persisted for the bound, so the goal is never paused.
      expect(f.machine.snapshot().status).toBe('active');
      expect(f.announcements).toHaveLength(0);
      expect(f.prompts).toHaveLength(0);
    } finally {
      Date.now = originalNow;
    }
  });

  test('same child reported every ten seconds still pauses at fifteen minutes', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const runTick = capturePoller(f.deps);
      const sid = f.session.sessionID;
      const start = now;
      for (let n = 0; n <= 96; n++) {
        now = start + n * 10_000;
        const deferral = nextDeferralOnBlockedIdle({
          jobKeys: ['subagent:child-1'],
          existing: f.runtime.backgroundDeferrals!.get(sid),
          now,
        });
        f.runtime.backgroundDeferrals!.set(sid, deferral);
        f.runtime.backgroundBlockedUntil.set(sid, deferral.nextRecheckAt);
        await runTick();
        if (f.machine.snapshot().status === 'paused') break;
      }
      expect(now - start).toBe(MAX_BACKGROUND_WAIT_MS);
      expect(f.machine.snapshot().status).toBe('paused');
      expect(f.machine.snapshot().stopReason).toBe(
        'background completion unreported',
      );
      expect(f.announcements).toHaveLength(1);
      expect(f.prompts).toHaveLength(0);
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
      await runTick();
      expect(f.announcements).toHaveLength(1);
    } finally {
      Date.now = originalNow;
    }
  });

  test('a poller extension between blocked idles cannot re-date the surviving job', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const runTick = capturePoller(f.deps);
      const sid = f.session.sessionID;
      const start = now;
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child-1'],
        since: start,
        nextRecheckAt: start,
        extensions: 0,
        jobSince: {'subagent:child-1': start},
      });
      f.runtime.backgroundBlockedUntil.set(sid, start);
      // Blocked idles arrive every 60s while the 5s poller extends the recheck
      // deadline in between. An extension that drops jobSince re-dates the job
      // on the next report and restarts the bound.
      for (let t = 5_000; t <= 120_000; t += 5_000) {
        now = start + t;
        await runTick();
        if (t % 60_000 === 0) {
          const deferral = nextDeferralOnBlockedIdle({
            jobKeys: ['subagent:child-1'],
            existing: f.runtime.backgroundDeferrals!.get(sid),
            now,
          });
          f.runtime.backgroundDeferrals!.set(sid, deferral);
          f.runtime.backgroundBlockedUntil.set(sid, deferral.nextRecheckAt);
        }
      }
      expect(f.runtime.backgroundDeferrals!.get(sid)!.since).toBe(start);
      expect(f.machine.snapshot().status).toBe('active');
    } finally {
      Date.now = originalNow;
    }
  });

  test('an extension between blocked idles preserves jobSince for every surviving job in a multi-job set', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const runTick = capturePoller(f.deps);
      const sid = f.session.sessionID;
      const start = now;
      const child1Start = start;
      const child2Start = start + 60_000;
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child-1'],
        since: child1Start,
        nextRecheckAt: child1Start,
        extensions: 0,
        jobSince: {'subagent:child-1': child1Start},
      });
      f.runtime.backgroundBlockedUntil.set(sid, child1Start);
      // A second job spawns into the overlapping set and starts its own clock.
      now = child2Start;
      const joined = nextDeferralOnBlockedIdle({
        jobKeys: ['subagent:child-1', 'subagent:child-2'],
        existing: f.runtime.backgroundDeferrals!.get(sid),
        now,
      });
      f.runtime.backgroundDeferrals!.set(sid, joined);
      f.runtime.backgroundBlockedUntil.set(sid, joined.nextRecheckAt);
      expect(f.runtime.backgroundDeferrals!.get(sid)!.jobSince).toEqual({
        'subagent:child-1': child1Start,
        'subagent:child-2': child2Start,
      });
      // Blocked idles arrive every 60s while the 5s poller extends the recheck
      // deadline in between. An extension that drops jobSince re-dates both
      // surviving jobs on the next report and restarts the 15-minute bound.
      for (let t = child2Start + 5_000; t <= start + 120_000; t += 5_000) {
        now = t;
        await runTick();
        if ((t - child2Start) % 60_000 === 0) {
          const deferral = nextDeferralOnBlockedIdle({
            jobKeys: ['subagent:child-1', 'subagent:child-2'],
            existing: f.runtime.backgroundDeferrals!.get(sid),
            now,
          });
          f.runtime.backgroundDeferrals!.set(sid, deferral);
          f.runtime.backgroundBlockedUntil.set(sid, deferral.nextRecheckAt);
        }
      }
      const deferral = f.runtime.backgroundDeferrals!.get(sid)!;
      expect(deferral.since).toBe(child1Start);
      expect(deferral.jobSince).toEqual({
        'subagent:child-1': child1Start,
        'subagent:child-2': child2Start,
      });
      expect(f.machine.snapshot().status).toBe('active');
    } finally {
      Date.now = originalNow;
    }
  });

  test('a future recheck cannot hide expiry; fenced sessions remain untouched', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const now = Date.now();
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: now - MAX_BACKGROUND_WAIT_MS - 1,
      nextRecheckAt: now + 60_000,
      extensions: 1,
      jobSince: {'subagent:child-1': now - MAX_BACKGROUND_WAIT_MS - 1},
    });
    f.runtime.backgroundBlockedUntil.set(sid, now + 60_000);
    const runTick = capturePoller(f.deps);
    f.runtime.canDriveSession = () => false;
    await runTick();
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
    f.runtime.canDriveSession = () => true;
    await runTick();
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
  });

  test('expiry pauses active and finalizing goals without changing existing pauses or blocks', async () => {
    const f = createIdleStateFixture();
    const finalizing = new GoalStateMachine({
      ...f.machine.snapshot(),
      goalId: 'finalizing',
      status: 'finalizing',
      finalizing: false,
    });
    const paused = new GoalStateMachine({
      ...f.machine.snapshot(),
      goalId: 'paused',
      status: 'paused',
      stopReason: 'explicit pause',
    });
    const blocked = new GoalStateMachine({
      ...f.machine.snapshot(),
      goalId: 'blocked',
      status: 'blocked',
      blockedReason: 'Awaiting input',
    });
    const all = [f.machine, finalizing, paused, blocked];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(f.session.sessionID, all);
    const now = Date.now();
    f.runtime.backgroundDeferrals!.set(f.session.sessionID, {
      jobKeys: ['subagent:child-1'],
      since: now - MAX_BACKGROUND_WAIT_MS - 1,
      nextRecheckAt: now - 1,
      extensions: 1,
      jobSince: {'subagent:child-1': now - MAX_BACKGROUND_WAIT_MS - 1},
    });
    await capturePoller(f.deps)();
    expect(f.machine.snapshot().status).toBe('paused');
    expect(finalizing.snapshot().status).toBe('paused');
    expect(paused.snapshot().stopReason).toBe('explicit pause');
    expect(blocked.snapshot().status).toBe('blocked');
    expect(blocked.snapshot().blockedReason).toBe('Awaiting input');
    expect(f.announcements).toHaveLength(1);
    expect(f.errors).toEqual([]);
  });
});

describe('background-pause re-arm and repeat-escalation dedup', () => {
  async function escalateOnce(f: ReturnType<typeof createIdleStateFixture>) {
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
    await capturePoller(f.deps)();
  }

  test('a second expiry while already background-paused does not re-notice or re-announce', async () => {
    const f = createIdleStateFixture();
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    expect(f.announcements).toHaveLength(1);
    const noticesAfterFirst = f.machine.snapshot().pendingNotices.length;
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
    expect(f.machine.snapshot().pendingNotices.length).toBe(noticesAfterFirst);
  });

  test('an authentic idle re-arms a background-paused goal', async () => {
    const f = createIdleStateFixture();
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'authentic-clear-1',
    } as never);
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.machine.snapshot().stopReason).toBe('');
  });

  test('a poller-synthesized idle does not re-arm a background-paused goal', async () => {
    const f = createIdleStateFixture();
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'v1-poll-999',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
  });

  test('an authentic idle leaves a user-paused goal paused', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'explicit pause',
    });
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'authentic-clear-user',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
  });

  test('an explicit stop converts a background pause into an inert explicit pause', async () => {
    const f = createIdleStateFixture();
    await escalateOnce(f);
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    await f.hooks['chat.message']!(
      {sessionID: f.session.sessionID, messageID: 'u-stop-1'},
      {
        parts: [{type: 'text', text: 'stop'}],
        message: {id: 'u-stop-1'},
      } as never,
    );
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
    // The next authentic idle must NOT self-resume the goal anymore.
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'authentic-clear-after-stop',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
  });

  test('a host terminal event converts a background pause into an inert pause', async () => {
    const f = createIdleStateFixture();
    await escalateOnce(f);
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    await f.hooks.event!({
      type: 'session.execution.interrupted',
      sessionID: f.session.sessionID,
      id: 'terminal-1',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('execution interrupted');
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'authentic-clear-after-terminal',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('execution interrupted');
  });

  test('a terminal event racing an escalation still parks with the terminal reason', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    // Queue the escalation's pause first: the terminal handler snapshots
    // before that transition acquires the machine lock.
    const escalationPause = f.machine.transition('paused', {
      source: 'idle-handler',
      stopReason: 'background completion unreported',
      detail: 'escalation won the lock first',
    });
    const terminal = f.hooks.event!({
      type: 'session.execution.interrupted',
      sessionID: sid,
      id: 'terminal-race-1',
    } as never);
    await Promise.all([escalationPause, terminal]);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('execution interrupted');
  });

  test('an idle re-arm racing an explicit stop cannot leave the goal active with a stop reason', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
    });
    const sid = f.session.sessionID;
    // Queue the idle re-arm first: the stop handler snapshots the pause
    // before the re-arm transition acquires the machine lock.
    const rearm = f.machine.transition('active', {
      source: 'idle-handler',
      stopReason: '',
      detail: 're-arm won the lock first',
    });
    const stop = f.hooks['chat.message']!(
      {sessionID: sid, messageID: 'u-race-1'},
      {
        parts: [{type: 'text', text: 'stop'}],
        message: {id: 'u-race-1'},
      } as never,
    );
    await Promise.all([rearm, stop]);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
  });

  test('an explicit pause racing an idle re-arm keeps the goal paused', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
    });
    const sid = f.session.sessionID;
    // Queue the explicit-pause mutation first: the idle handler snapshots the
    // background pause before that mutation acquires the machine lock.
    const park = f.machine.mutate(
      goal => {
        goal.stopReason = 'explicit pause';
      },
      {source: 'slash-command', detail: 'user paused from the card'},
    );
    const idle = f.hooks.event!({
      type: 'session.idle',
      sessionID: sid,
      id: 'authentic-race-1',
    } as never);
    await Promise.all([park, idle]);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
  });

  test('repeat expiry with a user-paused sibling does not re-notice or re-announce', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const pausedSibling = new GoalStateMachine({
      ...f.machine.snapshot(),
      goalId: 'sibling',
      status: 'paused',
      stopReason: 'explicit pause',
    });
    const all = [f.machine, pausedSibling];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(sid, all);
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
    const noticesAfterFirst = f.machine.snapshot().pendingNotices.length;
    const siblingNoticesAfterFirst =
      pausedSibling.snapshot().pendingNotices.length;
    await escalateOnce(f);
    // The already-background-paused goal and the user-paused sibling both stay
    // silent on the repeat expiry.
    expect(f.announcements).toHaveLength(1);
    expect(f.machine.snapshot().pendingNotices.length).toBe(noticesAfterFirst);
    expect(pausedSibling.snapshot().pendingNotices.length).toBe(
      siblingNoticesAfterFirst,
    );
    expect(pausedSibling.snapshot().stopReason).toBe('explicit pause');
  });

  test('expiry with only user-paused goals emits no notice, announcement, or persist churn', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'explicit pause',
    });
    let persists = 0;
    const originalPersist = f.session.persist;
    f.session.persist = async () => {
      persists += 1;
      return originalPersist();
    };
    await escalateOnce(f);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
    expect(f.announcements).toHaveLength(0);
    expect(f.machine.snapshot().pendingNotices.length).toBe(0);
    expect(persists).toBe(0);
  });
});

describe('background re-arm requires an authoritative idle', () => {
  test('session.execution.succeeded does not re-arm a background-paused goal', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const old = Date.now() - 16 * 60_000;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    // Escalate via the runtime hook createHooks registered for the fixture,
    // which pauses the goal and deletes the deferral records like production.
    expect(f.runtime.escalateBackgroundDeferral).toBeDefined();
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('paused');
    await f.hooks.event!({
      type: 'session.execution.succeeded',
      sessionID: sid,
      id: 'exec-succeeded-1',
    } as never);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    expect(f.prompts).toHaveLength(0);
  });
});

describe('background-pause durability and recovery budget', () => {
  function recordCommits(f: ReturnType<typeof createIdleStateFixture>) {
    const commits: GoalState[] = [];
    const machine = new GoalStateMachine(f.machine.snapshot() as GoalState, {
      onCommit: async snapshot => {
        commits.push(snapshot as GoalState);
      },
    });
    f.session.listMachines = () => [machine];
    f.session.getMachine = () => machine;
    f.runtime.sessionGoals.set(f.session.sessionID, [machine]);
    return {machine, commits};
  }

  test('a host interruption of a background pause commits the new stop reason', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
    });
    const {machine, commits} = recordCommits(f);
    await f.hooks.event!({
      type: 'session.execution.interrupted',
      sessionID: f.session.sessionID,
      id: 'terminal-durable-1',
    } as never);
    expect(machine.snapshot().stopReason).toBe('execution interrupted');
    // The conversion must reach the write-ahead commit, not only the
    // best-effort snapshot, or a restart restores the re-armable reason.
    expect(commits.map(c => c.stopReason)).toContain('execution interrupted');
  });

  test('the restart re-arm keeps the spent recovery budget', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'recovery',
      recoveryTurns: 12,
      maxRecoveryTurns: 12,
      unchangedResults: 2,
      lastCandidate: 'candidate-1',
      lastFingerprint: 'fingerprint-1',
    });
    f.runtime.recoveryPendingSessions.add(f.session.sessionID);
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'restored-idle-budget',
    } as never);
    const g = f.machine.snapshot();
    expect(g.status).toBe('active');
    expect(g.recoveryTurns).toBe(12);
    expect(g.unchangedResults).toBe(2);
    expect(g.lastCandidate).toBe('candidate-1');
    expect(g.lastFingerprint).toBe('fingerprint-1');
  });

  test('an automatic background re-arm keeps the spent recovery budget', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
      recoveryTurns: 12,
      maxRecoveryTurns: 12,
      unchangedResults: 2,
      lastCandidate: 'candidate-1',
      lastFingerprint: 'fingerprint-1',
    });
    await f.hooks.event!({
      type: 'session.idle',
      sessionID: f.session.sessionID,
      id: 'authentic-clear-budget',
    } as never);
    const g = f.machine.snapshot();
    expect(g.status).toBe('active');
    expect(g.recoveryTurns).toBe(12);
    expect(g.unchangedResults).toBe(2);
    expect(g.lastCandidate).toBe('candidate-1');
    expect(g.lastFingerprint).toBe('fingerprint-1');
  });
});

describe('background wait follows the host work boundary', () => {
  function expired(f: ReturnType<typeof createIdleStateFixture>) {
    const sid = f.session.sessionID;
    const since = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:held-child'],
      jobSince: {'subagent:held-child': since},
      since,
      nextRecheckAt: since,
      extensions: 0,
    });
    f.runtime.backgroundBlockedUntil.set(sid, since);
    return sid;
  }

  test('an executing parent cannot be paused from an expired observation', async () => {
    const f = createIdleStateFixture();
    const sid = expired(f);
    f.runtime.prepareSessionIdle = async () => undefined;
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(true);
    expect(f.announcements).toEqual([]);
  });

  test('primary work invalidates a pause waiting for the machine lock', async () => {
    const f = createIdleStateFixture();
    const sid = expired(f);
    let waiting = true;
    let invalidate!: () => void;
    const prepared = new Promise<void>(resolve => {
      invalidate = resolve;
    });
    f.runtime.prepareSessionIdle = async () => {
      invalidate();
      return () => waiting;
    };
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const machine = new GoalStateMachine(f.machine.snapshot(), {
      onCommit: async () => {
        await gate;
      },
    });
    f.session.getMachine = () => machine;
    f.session.listMachines = () => [machine];
    f.runtime.sessionGoals.set(sid, [machine]);
    const before = machine.mutate(() => {}, {
      source: 'chat-message',
      detail: 'Earlier state update',
    });
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await prepared;
    waiting = false;
    release();
    await Promise.all([before, escalation]);
    expect(machine.snapshot().status).toBe('active');
    expect(machine.snapshot().pendingNotices).toEqual([]);
    expect(f.announcements).toEqual([]);
  });

  test('primary work re-arms only a background wait, preserving its budget without a prompt', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
      recoveryTurns: 12,
      unchangedResults: 2,
      lastCandidate: 'candidate',
      lastFingerprint: 'fingerprint',
    });
    expect(f.runtime.resumeBackgroundPause).toBeDefined();
    await f.runtime.resumeBackgroundPause!(f.session.sessionID, () => true);
    const goal = f.machine.snapshot();
    expect(goal.status).toBe('active');
    expect(goal.stopReason).toBe('');
    expect(goal.recoveryTurns).toBe(12);
    expect(goal.unchangedResults).toBe(2);
    expect(goal.lastCandidate).toBe('candidate');
    expect(goal.lastFingerprint).toBe('fingerprint');
    expect(f.prompts).toEqual([]);
  });

  test('a newer explicit stop defeats queued primary-work rearm', async () => {
    const f = createIdleStateFixture({
      status: 'paused',
      stopReason: 'background completion unreported',
    });
    const stop = f.machine.pause({
      source: 'slash-command',
      stopReason: 'explicit pause',
      detail: 'User requested a stop',
      restate: {stopReasons: new Set(['background completion unreported'])},
    });
    expect(f.runtime.resumeBackgroundPause).toBeDefined();
    const rearm = f.runtime.resumeBackgroundPause!(
      f.session.sessionID,
      () => true,
    );
    await Promise.all([stop, rearm]);
    expect(f.machine.snapshot().stopReason).toBe('explicit pause');
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.prompts).toEqual([]);
  });

  test('native idle can expire a wait before the coordinator settles', async () => {
    const f = createIdleStateFixture();
    const sid = expired(f);
    f.runtime.prepareSessionIdle = async () => undefined;
    await f.runtime.escalateBackgroundDeferral!(sid, () => true);
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
  });
});
