import {describe, expect, test} from 'bun:test';
import {bridgeExperimentalIdle} from '../src/plugin-v2-event-bridge.ts';
import {
  createV2Activity,
  refreshV2BackgroundDeferral,
} from '../src/plugin-v2-activity.ts';
import {
  MAX_BACKGROUND_WAIT_MS,
  nextDeferralOnBlockedIdle,
} from '../src/background-deferral.ts';
import type {V2SessionOp} from '../src/plugin-v2-helpers.ts';
import {capturePoller, createIdleStateFixture} from './idle-state-fixture.ts';
import {deferred} from './wait-for.ts';

describe('background escalation requires a current parent wait', () => {
  test('a busy parent cannot authorize a timeout, while native idle remains authoritative', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    let reads = 0;
    let time = {busy: 200, idle: 100};
    const activity = createV2Activity(f.runtime, async () => {
      reads += 1;
      return {id: sid, time};
    });
    expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
    const native = activity.idle(sid);
    expect(native?.()).toBe(true);
    expect(reads).toBe(1);
    await activity.primary(sid);
    expect(native?.()).toBe(false);
    expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
    time = {busy: 200, idle: 300};
    const settled = await activity.prepareSessionIdle(sid);
    expect(settled?.()).toBe(true);
    activity.idle(sid);
    expect(settled?.()).toBe(false);
  });

  test('a parent read cannot authorize a pause after primary work overtakes it', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    let release!: (value: unknown) => void;
    const activity = createV2Activity(
      f.runtime,
      () =>
        new Promise(resolve => {
          release = resolve;
        }),
    );
    const pending = activity.prepareSessionIdle(sid);
    await activity.primary(sid);
    release({id: sid, time: {busy: 100, idle: 200}});
    expect(await pending).toBeUndefined();
  });

  test('failed and malformed parent reads never authorize a pause', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    let response: unknown;
    const activity = createV2Activity(f.runtime, async () => {
      if (response instanceof Error) throw response;
      return response;
    });
    for (response of [
      new Error('parent lookup failed'),
      {data: {id: sid, time: {idle: 1}}, error: {message: 'Unavailable'}},
      undefined,
      {id: 'another-parent', time: {busy: 1, idle: 2}},
      {id: sid},
      {id: sid, time: {}},
      {id: sid, time: {busy: 10}},
      {id: sid, time: {busy: '10', idle: 20}},
      {id: sid, time: {busy: 10, idle: NaN}},
      {id: sid, time: {busy: 10, idle: Infinity}},
      {id: sid, time: {busy: -1, idle: 20}},
    ]) {
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
    }
    response = {data: {id: sid, time: {busy: 10, idle: 20}}};
    const guard = await activity.prepareSessionIdle(sid);
    expect(guard?.()).toBe(true);
    f.runtime.disposed = true;
    expect(guard?.()).toBe(false);
    expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
  });

  test('a later idle invalidates a pending primary re-arm', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    let current: (() => boolean) | undefined;
    f.runtime.resumeBackgroundPause = async (_sid, guard) => {
      current = guard;
    };
    const activity = createV2Activity(f.runtime, undefined);
    await activity.primary(sid);
    expect(current?.()).toBe(true);
    const guard = activity.idle(sid);
    expect(current?.()).toBe(false);
    f.runtime.canDriveSession = () => false;
    expect(guard?.()).toBe(false);
    expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
  });

  test('native wait completion belongs only to its primary observation', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const waits: Array<{
      completion: ReturnType<typeof deferred<void>>;
      signal: AbortSignal;
    }> = [];
    const activity = createV2Activity(
      f.runtime,
      async () => ({id: sid, time: {busy: 200, idle: 200}}),
      (_input, options) => {
        const completion = deferred<void>();
        waits.push({completion, signal: options!.signal!});
        return completion.promise;
      },
    );
    try {
      await activity.primary(sid);
      expect(waits).toHaveLength(0);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      activity.executionStarted(sid);
      expect(waits).toHaveLength(1);
      await activity.primary(sid);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      expect(waits).toHaveLength(2);
      expect(waits[0].signal.aborted).toBe(true);
      waits[0].completion.resolve();
      await waits[0].completion.promise;
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      waits[1].completion.resolve();
      await waits[1].completion.promise;
      const settled = await activity.prepareSessionIdle(sid);
      expect(settled?.()).toBe(true);

      activity.executionStarted(sid);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      expect(waits).toHaveLength(3);
      expect(settled?.()).toBe(false);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      const native = activity.idle(sid);
      expect(waits[2].signal.aborted).toBe(true);
      expect(native?.()).toBe(true);
      waits[2].completion.resolve();
      await waits[2].completion.promise;
      expect(native?.()).toBe(true);
    } finally {
      activity.dispose();
      for (const wait of waits) wait.completion.resolve();
    }
  });

  test('failed native waits retry conservatively and clear/dispose cancel pending waits', async () => {
    const f = createIdleStateFixture();
    const sid = f.session.sessionID;
    const waits: Array<{
      completion: ReturnType<typeof deferred<void>>;
      request: Promise<void>;
      signal: AbortSignal;
    }> = [];
    const activity = createV2Activity(
      f.runtime,
      async () => ({id: sid, time: {busy: 100, idle: 200}}),
      (_input, options) => {
        const completion = deferred<void>();
        const request =
          waits.length === 0
            ? completion.promise.then(() => {
                throw new Error('Native wait unavailable');
              })
            : completion.promise;
        waits.push({completion, request, signal: options!.signal!});
        return request;
      },
    );
    try {
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      waits[0].completion.resolve();
      await waits[0].request.catch(() => {});
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      expect(waits).toHaveLength(2);
      waits[1].completion.resolve();
      await waits[1].completion.promise;
      expect((await activity.prepareSessionIdle(sid))?.()).toBe(true);
      const native = activity.idle(sid);
      expect(native?.()).toBe(true);

      await activity.primary(sid);
      expect(native?.()).toBe(false);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      activity.clear(sid);
      expect(waits[2].signal.aborted).toBe(true);
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      expect(waits).toHaveLength(4);
      waits[2].completion.resolve();
      await waits[2].completion.promise;
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      activity.dispose();
      expect(waits[3].signal.aborted).toBe(true);
      waits[3].completion.resolve();
      await waits[3].completion.promise;
      expect(await activity.prepareSessionIdle(sid)).toBeUndefined();
      await activity.primary(sid);
      expect(waits).toHaveLength(4);
    } finally {
      activity.dispose();
      for (const wait of waits) wait.completion.resolve();
    }
  });
});

async function withClock(run: (clock: {now: number}) => Promise<void>) {
  const clock = {now: 1_000_000};
  const original = Date.now;
  Date.now = () => clock.now;
  try {
    await run(clock);
  } finally {
    Date.now = original;
  }
}

function generationFixture(getSession: V2SessionOp | undefined) {
  const f = createIdleStateFixture();
  const sid = f.session.sessionID;
  let seq = 0;
  const deps = {
    hooks: Object.assign(f.hooks, {runtime: f.runtime}),
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    nextIdleSeq: () => ++seq,
  };
  const refresh = () => refreshV2BackgroundDeferral(sid, f.runtime, getSession);
  f.runtime.refreshBackgroundDeferral = refresh;
  return {
    ...f,
    sid,
    refresh,
    current: () => f.runtime.backgroundDeferrals!.get(sid)!,
    report: (...children: string[]) =>
      bridgeExperimentalIdle(
        sid,
        children.map(childSessionID => ({
          kind: 'subagent',
          sessionID: sid,
          childSessionID,
        })),
        deps,
      ),
  };
}

describe('background waits follow completed subagent executions', () => {
  test('a reused child gets a fresh bound without an intervening empty idle', () =>
    withClock(async clock => {
      let idle = clock.now - 1;
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle},
      }));
      await f.report('child');
      const first = f.current();
      clock.now += 14 * 60_000;
      idle = clock.now - 1;
      await f.report('child');
      const second = f.current();
      expect(second).not.toBe(first);
      expect(second.jobKeys).toEqual(first.jobKeys);
      expect(second.since).toBe(clock.now);
      expect(second.subagentIdle).toEqual({'subagent:child': idle});

      clock.now += 60_000;
      await f.report('child');
      expect(f.current()).toBe(second);
      expect(f.machine.state.status).toBe('active');
      expect(f.announcements).toHaveLength(0);

      clock.now = second.since + MAX_BACKGROUND_WAIT_MS;
      await f.report('child');
      expect(f.machine.state.status).toBe('paused');
      expect(f.machine.state.stopReason).toBe(
        'background completion unreported',
      );
      expect(f.announcements).toHaveLength(1);
    }));

  test('a first successful read after an earlier failure recognizes a completion during the wait', () =>
    withClock(async clock => {
      let idle: number | undefined = undefined;
      const f = generationFixture(async ({sessionID}) => {
        if (idle === undefined) throw new Error('child lookup unavailable');
        return {data: {id: sessionID, time: {idle}}};
      });
      await f.report('child');
      const original = f.current();
      expect(original.subagentIdle).toBeUndefined();
      clock.now += 14 * 60_000;
      idle = clock.now - 1;
      await f.report('child');
      expect(f.current()).not.toBe(original);
      expect(f.current().since).toBe(clock.now);
      clock.now += 60_000;
      await f.runtime.escalateBackgroundDeferral!(f.sid);
      expect(f.machine.state.status).toBe('active');
      expect(f.current().since).toBe(original.since + 14 * 60_000);
    }));

  test('a first completed execution advances a previously absent idle watermark', () =>
    withClock(async clock => {
      let idle: number | undefined = undefined;
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle},
      }));
      await f.report('child');
      expect(f.current().subagentIdle).toEqual({'subagent:child': -1});
      clock.now += 60_000;
      idle = clock.now - 1;
      await f.report('child');
      expect(f.current().since).toBe(clock.now);
    }));

  test('a first successful read of an older completion only establishes a baseline', () =>
    withClock(async clock => {
      const start = clock.now;
      let available = false;
      const f = generationFixture(async ({sessionID}) => {
        if (!available) throw new Error('child lookup unavailable');
        return {id: sessionID, time: {idle: start - 1}};
      });
      await f.report('child');
      const observed = f.current();
      clock.now += 14 * 60_000;
      available = true;
      await f.report('child');
      expect(f.current()).toBe(observed);
      expect(f.current().since).toBe(start);
      clock.now = start + MAX_BACKGROUND_WAIT_MS;
      await f.report('child');
      expect(f.machine.state.status).toBe('paused');
    }));

  test('the poller refreshes child completion before escalating an expired old clock', () =>
    withClock(async clock => {
      let idle = clock.now - 1;
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle},
      }));
      const poll = capturePoller(f.deps);
      await f.report('child');
      clock.now += MAX_BACKGROUND_WAIT_MS;
      idle = clock.now - 1;
      await poll();
      expect(f.machine.state.status).toBe('active');
      expect(f.current().since).toBe(clock.now);
      expect(f.announcements).toHaveLength(0);
      clock.now += MAX_BACKGROUND_WAIT_MS;
      await poll();
      expect(f.machine.state.status).toBe('paused');
    }));

  test('a completed sibling cannot renew a stuck child clock', () =>
    withClock(async clock => {
      const old = clock.now - 1;
      let finished = old;
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle: sessionID === 'finished' ? finished : old},
      }));
      await f.report('stuck', 'finished');
      const start = clock.now;
      clock.now += 14 * 60_000;
      finished = clock.now - 1;
      await f.report('stuck', 'finished');
      expect(f.current().jobSince).toEqual({
        'subagent:stuck': start,
        'subagent:finished': clock.now,
      });
      expect(f.current().since).toBe(start);
      clock.now = start + MAX_BACKGROUND_WAIT_MS;
      await f.report('stuck', 'finished');
      expect(f.machine.state.status).toBe('paused');
    }));

  test('busy changes and unchanged or backward idle stamps cannot renew a stuck child', () =>
    withClock(async clock => {
      const start = clock.now;
      let idle = start - 1;
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle, busy: clock.now},
      }));
      await f.report('child');
      const observed = f.current();
      clock.now += 7 * 60_000;
      await f.report('child');
      expect(f.current()).toBe(observed);
      idle -= 1;
      clock.now += 7 * 60_000;
      await f.report('child');
      expect(f.current().subagentIdle).toEqual({'subagent:child': start - 1});
      expect(f.current().since).toBe(start);
      clock.now = start + MAX_BACKGROUND_WAIT_MS;
      await f.report('child');
      expect(f.machine.state.status).toBe('paused');
    }));

  test('unavailable reads preserve the deadline and do not prevent escalation', () =>
    withClock(async clock => {
      const f = generationFixture(undefined);
      await f.report('child');
      clock.now += MAX_BACKGROUND_WAIT_MS;
      await f.report('child');
      expect(f.machine.state.status).toBe('paused');
    }));

  test('failed and malformed reads preserve a successful watermark and deadline', () =>
    withClock(async clock => {
      const start = clock.now;
      let response: unknown = {id: 'child', time: {idle: start - 1}};
      const f = generationFixture(async () => {
        if (response instanceof Error) throw response;
        return response;
      });
      await f.report('child');
      const observed = f.current();
      for (response of [
        new Error('read failed'),
        {
          data: {id: 'child', time: {idle: start + 1}},
          error: new Error('failed'),
        },
        undefined,
        {id: 'different-child', time: {idle: start + 60_000}},
        {id: 'child', time: {idle: 'later'}},
        {id: 'child', time: {idle: NaN}},
        {id: 'child', time: {idle: Infinity}},
        {id: 'child', time: {idle: -2}},
        {id: 'child', time: {}},
      ]) {
        clock.now += 60_000;
        await f.report('child');
        expect(f.current()).toBe(observed);
        expect(f.current().subagentIdle).toEqual({'subagent:child': start - 1});
        expect(f.current().since).toBe(start);
      }
      clock.now = start + MAX_BACKGROUND_WAIT_MS;
      await f.report('child');
      expect(f.machine.state.status).toBe('paused');
    }));

  test('a child that leaves the observed set loses its watermark', () =>
    withClock(async clock => {
      const f = generationFixture(async ({sessionID}) => ({
        id: sessionID,
        time: {idle: clock.now - 1},
      }));
      await f.report('left', 'survives');
      const next = nextDeferralOnBlockedIdle({
        jobKeys: ['subagent:survives'],
        existing: f.current(),
        now: clock.now + 60_000,
      });
      expect(next.subagentIdle).toEqual({'subagent:survives': clock.now - 1});
    }));
});

describe('child progress reads respect newer deferral observations', () => {
  test('an escalation cannot adopt an unrefreshed replacement after its child read becomes stale', () =>
    withClock(async clock => {
      let read: V2SessionOp = async ({sessionID}) => ({
        id: sessionID,
        time: {idle: clock.now - 1},
      });
      const f = generationFixture(input => read(input));
      await f.report('child');
      clock.now += MAX_BACKGROUND_WAIT_MS;
      let entered!: () => void;
      const reading = new Promise<void>(resolve => {
        entered = resolve;
      });
      let release!: (result: unknown) => void;
      read = () =>
        new Promise(resolve => {
          release = resolve;
          entered();
        });
      const escalation = f.runtime.escalateBackgroundDeferral!(f.sid);
      await reading;
      const replacement = nextDeferralOnBlockedIdle({
        jobKeys: ['subagent:child', 'image:/new.png'],
        existing: f.current(),
        now: clock.now,
      });
      f.runtime.backgroundDeferrals!.set(f.sid, replacement);
      f.runtime.backgroundBlockedUntil.set(f.sid, replacement.nextRecheckAt);
      release({id: 'child', time: {idle: clock.now - 1}});
      await escalation;
      expect(f.current()).toBe(replacement);
      expect(f.machine.state.status).toBe('active');
      expect(f.announcements).toHaveLength(0);
    }));

  test('an authoritative clear while a child read awaits cannot restore the deferral', () =>
    withClock(async clock => {
      let read: V2SessionOp = async ({sessionID}) => ({
        id: sessionID,
        time: {idle: clock.now - 1},
      });
      const f = generationFixture(input => read(input));
      await f.report('child');
      let release!: (result: unknown) => void;
      read = () =>
        new Promise(resolve => {
          release = resolve;
        });
      const pending = f.refresh();
      await f.report();
      clock.now += 60_000;
      release({id: 'child', time: {idle: clock.now - 1}});
      expect(await pending).toBeUndefined();
      expect(f.runtime.backgroundDeferrals!.has(f.sid)).toBe(false);
      expect(f.runtime.backgroundBlockedUntil.has(f.sid)).toBe(false);
    }));

  test('a later completed execution wins over an older child read', () =>
    withClock(async clock => {
      let read: V2SessionOp = async ({sessionID}) => ({
        id: sessionID,
        time: {idle: clock.now - 1},
      });
      const f = generationFixture(input => read(input));
      await f.report('child');
      let release!: (result: unknown) => void;
      read = () =>
        new Promise(resolve => {
          release = resolve;
        });
      const earlier = f.refresh();
      clock.now += 60_000;
      const oldIdle = clock.now - 1;
      clock.now += 60_000;
      read = async ({sessionID}) => ({
        id: sessionID,
        time: {idle: clock.now - 1},
      });
      const later = await f.refresh();
      release({id: 'child', time: {idle: oldIdle}});
      expect(await earlier).toBeUndefined();
      expect(f.current()).toBe(later!);
      expect(f.current().since).toBe(clock.now);
      expect(f.current().subagentIdle).toEqual({
        'subagent:child': clock.now - 1,
      });
    }));

  for (const fence of ['disposed', 'lease']) {
    test(`a runtime ${fence} fence during a child read prevents a clock update`, () =>
      withClock(async clock => {
        let read: V2SessionOp = async ({sessionID}) => ({
          id: sessionID,
          time: {idle: clock.now - 1},
        });
        const f = generationFixture(input => read(input));
        await f.report('child');
        const observed = f.current();
        let release!: (result: unknown) => void;
        read = () =>
          new Promise(resolve => {
            release = resolve;
          });
        const pending = f.refresh();
        clock.now += 60_000;
        if (fence === 'disposed') f.runtime.disposed = true;
        else f.runtime.canDriveSession = () => false;
        release({id: 'child', time: {idle: clock.now - 1}});
        expect(await pending).toBeUndefined();
        expect(f.current()).toBe(observed);
        expect(f.current().since).toBe(1_000_000);
      }));
  }
});
