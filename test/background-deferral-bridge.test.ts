import {describe, expect, test} from 'bun:test';
import {deferred} from './wait-for.ts';
import {
  bridgeExperimentalIdle,
  mapV2EventToHandlers,
} from '../src/plugin-v2-event-bridge.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import {MAX_BACKGROUND_WAIT_MS} from '../src/background-deferral.ts';
import {GoalStateMachine} from '../src/state-machine.ts';
import {createIdleStateFixture, idleAssistant} from './idle-state-fixture.ts';

function experimentalIdleDeps(f: ReturnType<typeof createIdleStateFixture>) {
  let seq = 0;
  return {
    hooks: Object.assign(f.hooks, {runtime: f.runtime}),
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    nextIdleSeq: () => ++seq,
  };
}
function bridgeDeps(f: ReturnType<typeof createIdleStateFixture>) {
  return {
    ctx: {},
    hooks: Object.assign(f.hooks, {runtime: f.runtime}),
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    recentKickoffTexts: createRecentKickoffTextTracker(),
    locationDirectory: undefined,
    isStopped: () => false,
    stopSignal: new Promise<void>(() => {}),
  };
}

describe('v2 experimental.idle bridge lifecycle', () => {
  test('blocked background defers, overlap keeps the clock, turnover resets it, expiry escalates, clear re-arms', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const sid = f.session.sessionID;
      f.setMessages([
        idleAssistant('a1', 'Waiting for the running child.', 100),
      ]);
      const deps = experimentalIdleDeps(f);
      const background = (child: string) => [
        {kind: 'subagent', sessionID: sid, childSessionID: child},
      ];

      // A blocked idle records a deferral and never synthesizes session.idle.
      await bridgeExperimentalIdle(sid, background('child-1'), deps);
      expect(f.runtime.backgroundDeferrals!.get(sid)!.since).toBe(now);
      expect(f.prompts).toHaveLength(0);

      // An overlapping report keeps the surviving job's clock.
      now += 60_000;
      await bridgeExperimentalIdle(sid, background('child-1'), deps);
      expect(f.runtime.backgroundDeferrals!.get(sid)!.since).toBe(1_000_000);

      // Full turnover replaces every observed job: a fresh episode.
      await bridgeExperimentalIdle(sid, background('child-2'), deps);
      expect(f.runtime.backgroundDeferrals!.get(sid)!.since).toBe(now);

      // Crossing the bound pauses with a receipt and clears the records.
      now += MAX_BACKGROUND_WAIT_MS + 1;
      await bridgeExperimentalIdle(sid, background('child-2'), deps);
      expect(f.machine.snapshot().status).toBe('paused');
      expect(f.machine.snapshot().stopReason).toBe(
        'background completion unreported',
      );

      // An empty-background idle is the authoritative clear: it re-arms the
      // background-paused goal through the synthesized session.idle.
      await bridgeExperimentalIdle(sid, [], deps);
      expect(f.machine.snapshot().status).toBe('active');
      expect(f.machine.snapshot().stopReason).toBe('');
      expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
    } finally {
      Date.now = originalNow;
    }
  });

  test('a v2 bus session.status idle event does not re-arm a background-paused goal', async () => {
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
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('paused');
    await mapV2EventToHandlers(
      {
        type: 'session.status',
        id: 'v2-status-1',
        data: {sessionID: sid, status: {type: 'idle'}},
      },
      bridgeDeps(f),
    );
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
  });

  test('a v2 bus session.execution.succeeded does not re-arm a background-paused goal', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    f.setMessages([idleAssistant('a1', 'done', 100)]);
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    await f.runtime.escalateBackgroundDeferral!(sid);
    expect(f.machine.snapshot().status).toBe('paused');
    // With no deferral records left, execution.succeeded is no longer
    // suppressed, but it still must not re-arm the paused goal.
    const result = await mapV2EventToHandlers(
      {
        type: 'session.execution.succeeded',
        id: 'v2-exec-1',
        data: {sessionID: sid},
      },
      bridgeDeps(f),
    );
    expect(result).toBe('handled');
    expect(f.machine.snapshot().status).toBe('paused');
    expect(f.machine.snapshot().stopReason).toBe(
      'background completion unreported',
    );
    expect(f.prompts).toHaveLength(0);
  });

  test('a repeat report for the same expired job set during a multi-goal escalation preserves record identity and announces once', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const second = new GoalStateMachine(
      {...f.machine.snapshot(), goalId: 'second-goal'},
      {onCommit: async () => {}},
    );
    const all = [f.machine, second];
    f.session.listMachines = () => all;
    f.runtime.sessionGoals.set(sid, all);
    f.setMessages([idleAssistant('a1', 'Waiting for the running child.', 100)]);
    const deps = experimentalIdleDeps(f);
    const background = (child: string) => [
      {kind: 'subagent', sessionID: sid, childSessionID: child},
    ];
    const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
    await bridgeExperimentalIdle(sid, background('child-1'), deps);
    f.runtime.backgroundDeferrals!.set(sid, {
      jobKeys: ['subagent:child-1'],
      since: old,
      nextRecheckAt: old,
      extensions: 0,
      jobSince: {'subagent:child-1': old},
    });
    f.runtime.backgroundBlockedUntil.set(sid, old);
    const observed = f.runtime.backgroundDeferrals!.get(sid);
    // Gate the first goal's notice so the repeat report lands mid-escalation.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const entered = deferred<void>();
    const addNotice = f.machine.addNotice.bind(f.machine);
    f.machine.addNotice = async (...args) => {
      entered.resolve();
      await gate;
      return addNotice(...args);
    };
    const escalation = f.runtime.escalateBackgroundDeferral!(sid);
    await entered.promise;
    // An identical repeat report arrives while the escalation is mid-loop.
    const repeat = bridgeExperimentalIdle(sid, background('child-1'), deps);
    // The record keeps its identity so the escalation's reference check still
    // matches, and the repeat does not queue a second escalation.
    const repeated = f.runtime.backgroundDeferrals!.get(sid);
    expect(repeated).toBe(observed);
    expect(repeated!.since).toBe(observed!.since);
    expect(repeated!.jobSince).toEqual(observed!.jobSince);
    release();
    await escalation;
    await repeat;
    expect(f.machine.snapshot().status).toBe('paused');
    expect(second.snapshot().status).toBe('paused');
    expect(f.announcements).toHaveLength(1);
    expect(f.runtime.backgroundDeferrals!.has(sid)).toBe(false);
    expect(f.runtime.backgroundBlockedUntil.has(sid)).toBe(false);
  });

  test('a new job sharing a key with a duplicated report keeps its own first-seen time', async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const f = createIdleStateFixture();
      const sid = f.session.sessionID;
      f.setMessages([idleAssistant('a1', 'Waiting for the image jobs.', 100)]);
      const deps = experimentalIdleDeps(f);
      const image = (id: string) => ({
        kind: 'image',
        sessionID: sid,
        path: `/out/${id}.png`,
      });
      // Two image jobs writing the same path report one key twice.
      await bridgeExperimentalIdle(sid, [image('a'), image('a')], deps);
      now += 6 * 60_000;
      const bSeen = now;
      await bridgeExperimentalIdle(sid, [image('a'), image('b')], deps);
      expect(
        f.runtime.backgroundDeferrals!.get(sid)!.jobSince['image:/out/b.png'],
      ).toBe(bSeen);
      // A finishes; B has been running since bSeen and keeps that clock.
      now += 3 * 60_000;
      await bridgeExperimentalIdle(sid, [image('b')], deps);
      expect(f.runtime.backgroundDeferrals!.get(sid)!.since).toBe(bSeen);
      // B reaches the bound measured from its own first sighting.
      now = bSeen + MAX_BACKGROUND_WAIT_MS;
      await bridgeExperimentalIdle(sid, [image('b')], deps);
      expect(f.machine.snapshot().status).toBe('paused');
      expect(f.machine.snapshot().stopReason).toBe(
        'background completion unreported',
      );
    } finally {
      Date.now = originalNow;
    }
  });
});

test('host shutdown keeps work recoverable while a user interruption parks it', async () => {
  const f = createIdleStateFixture();
  const deps = bridgeDeps(f);
  const interrupt = (reason: string) =>
    mapV2EventToHandlers(
      {
        type: 'session.execution.interrupted',
        data: {sessionID: f.session.sessionID, reason},
      },
      deps,
    );
  await interrupt('shutdown');
  expect(f.machine.state.status).toBe('active');
  await interrupt('user');
  expect(f.machine.state.status).toBe('paused');
  expect(f.machine.state.stopReason).toBe('execution interrupted');
});
