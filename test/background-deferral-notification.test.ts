import {mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sessionStatePaths} from '../src/session-paths.ts';
import {recoverState} from '../src/persistence-wal.ts';
import {open, sid} from './fixtures/sequence-session.ts';
import {describe, expect, test} from 'bun:test';
import {deferred} from './wait-for.ts';
import {bridgeExperimentalIdle} from '../src/plugin-v2-event-bridge.ts';
import {
  BACKGROUND_PAUSE_STOP_REASON,
  MAX_BACKGROUND_WAIT_MS,
} from '../src/background-deferral.ts';
import {GoalStateMachine} from '../src/state-machine.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';

function expireBackground(f: ReturnType<typeof createIdleStateFixture>) {
  const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
  const deferral = {
    jobKeys: ['subagent:child-1'],
    since: old,
    nextRecheckAt: old,
    extensions: 0,
    jobSince: {'subagent:child-1': old},
  };
  f.runtime.backgroundDeferrals!.set(f.session.sessionID, deferral);
  f.runtime.backgroundBlockedUntil.set(f.session.sessionID, old);
  return deferral;
}

function backgroundClear(f: ReturnType<typeof createIdleStateFixture>) {
  let seq = 0;
  const deps = {
    hooks: Object.assign(f.hooks, {runtime: f.runtime}),
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    nextIdleSeq: () => ++seq,
  };
  return () => bridgeExperimentalIdle(f.session.sessionID, [], deps);
}

describe('background pause receipts follow the pause that created them', () => {
  test('a clear during the pause commit re-arms without a stale notice or announcement', async () => {
    const f = createIdleStateFixture();
    const pauseEntered = deferred<void>();
    const releasePause = deferred<void>();
    const machine = new GoalStateMachine(f.machine.snapshot(), {
      onCommit: async (_snapshot, transition) => {
        if (transition.to === 'paused' && transition.from === 'active') {
          pauseEntered.resolve();
          await releasePause.promise;
        }
      },
    });
    f.session.listMachines = () => [machine];
    f.session.getMachine = () => machine;
    f.runtime.sessionGoals.set(f.session.sessionID, [machine]);
    expireBackground(f);

    const escalation = f.runtime.escalateBackgroundDeferral!(
      f.session.sessionID,
    );
    await pauseEntered.promise;
    const clear = backgroundClear(f)();
    expect(f.runtime.backgroundDeferrals!.has(f.session.sessionID)).toBe(false);
    releasePause.resolve();
    await Promise.all([escalation, clear]);

    expect(machine.snapshot().status).toBe('active');
    expect(machine.snapshot().stopReason).toBe('');
    expect(f.announcements).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
    expect(JSON.stringify(f.prompts)).not.toContain(
      'automatic continuation was paused',
    );
    expect(machine.snapshot().pendingNotices).toHaveLength(0);
  });

  test('a receipt admitted before a clear stays historical in the resumed continuation', async () => {
    const f = createIdleStateFixture();
    const persistEntered = deferred<void>();
    const releasePersist = deferred<void>();
    const persist = f.session.persist;
    let first = true;
    f.session.persist = async () => {
      if (first) {
        first = false;
        persistEntered.resolve();
        await releasePersist.promise;
      }
      return persist();
    };
    expireBackground(f);
    const escalation = f.runtime.escalateBackgroundDeferral!(
      f.session.sessionID,
    );
    await persistEntered.promise;
    const pending = f.machine.snapshot().pendingNotices;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.message).toContain('was paused');

    await backgroundClear(f)();
    releasePersist.resolve();
    await escalation;

    expect(f.machine.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.prompts).toHaveLength(1);
    const prompt = JSON.stringify(f.prompts[0]);
    expect(prompt).toContain(pending[0]!.message);
    expect(prompt).not.toContain('goal paused. Resume');
    expect(prompt).not.toContain('Resume once the job has finished');
  });

  test('a later user resume suppresses an announcement waiting for persistence', async () => {
    const f = createIdleStateFixture();
    const persistEntered = deferred<void>();
    const releasePersist = deferred<void>();
    const persist = f.session.persist;
    f.session.persist = async () => {
      persistEntered.resolve();
      await releasePersist.promise;
      return persist();
    };
    expireBackground(f);
    const escalation = f.runtime.escalateBackgroundDeferral!(
      f.session.sessionID,
    );
    await persistEntered.promise;
    await f.machine.transition('active', {
      source: 'slash-command',
      detail: 'User resumed the goal.',
    });
    releasePersist.resolve();
    await escalation;

    expect(f.machine.snapshot().status).toBe('active');
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.has(f.session.sessionID)).toBe(false);
  });

  test('a receipt delayed inside the messenger remains accurate after resumption', async () => {
    const f = createIdleStateFixture();
    const announceEntered = deferred<void>();
    const releaseAnnouncement = deferred<void>();
    const deliveredStatuses: string[] = [];
    f.deps.announceGoalDecision = async (_sid, text) => {
      announceEntered.resolve();
      await releaseAnnouncement.promise;
      deliveredStatuses.push(f.machine.snapshot().status);
      f.announcements.push(text);
    };
    expireBackground(f);
    const escalation = f.runtime.escalateBackgroundDeferral!(
      f.session.sessionID,
    );
    await announceEntered.promise;
    await backgroundClear(f)();
    releaseAnnouncement.resolve();
    await escalation;

    expect(deliveredStatuses).toEqual(['active']);
    expect(f.announcements).toHaveLength(1);
    expect(f.announcements[0]).toContain('was paused');
    expect(f.announcements[0]).not.toContain('Resume once');
    expect(f.machine.snapshot().status).toBe('active');
  });

  test('a rejected checkpoint retains the recorded receipt for retry without duplication', async () => {
    const f = createIdleStateFixture();
    const persist = f.session.persist;
    let calls = 0;
    f.session.persist = async () => {
      if (++calls === 1) throw new Error('checkpoint rejected');
      return persist();
    };
    const deferral = expireBackground(f);

    await expect(
      f.runtime.escalateBackgroundDeferral!(f.session.sessionID),
    ).rejects.toThrow('checkpoint rejected');

    const pending = f.machine.snapshot().pendingNotices;
    expect(pending).toHaveLength(1);
    expect(f.announcements).toHaveLength(0);
    expect(f.runtime.backgroundDeferrals!.get(f.session.sessionID)).toBe(
      deferral,
    );
    await f.runtime.escalateBackgroundDeferral!(f.session.sessionID);

    expect(calls).toBe(2);
    expect(f.machine.snapshot().pendingNotices).toEqual(pending);
    expect(f.announcements).toHaveLength(1);
    expect(f.runtime.backgroundDeferrals!.has(f.session.sessionID)).toBe(false);
  });

  for (const retry of [false, true]) {
    for (const action of ['stop', 'complete'] as const) {
      test(`${action} queued during a ${retry ? 'retry' : 'pause'} commit suppresses the obsolete receipt`, async () => {
        const f = createIdleStateFixture();
        const commitEntered = deferred<void>();
        const releaseCommit = deferred<void>();
        let first = true;
        const machine = new GoalStateMachine(f.machine.snapshot(), {
          onCommit: async (_snapshot, transition) => {
            if (transition.to !== 'paused') return;
            if (retry && first) {
              first = false;
              throw new Error('pause commit failed');
            }
            commitEntered.resolve();
            await releaseCommit.promise;
          },
        });
        f.session.listMachines = () => [machine];
        f.session.getMachine = () => machine;
        f.runtime.sessionGoals.set(f.session.sessionID, [machine]);
        expireBackground(f);
        if (retry) {
          await expect(
            f.runtime.escalateBackgroundDeferral!(f.session.sessionID),
          ).rejects.toThrow('pause commit failed');
        }
        const escalation = f.runtime.escalateBackgroundDeferral!(
          f.session.sessionID,
        );
        await commitEntered.promise;
        const changed =
          action === 'stop'
            ? machine.pause({
                source: 'slash-command',
                stopReason: 'explicit pause',
                detail: 'User stopped the goal.',
                restate: {stopReasons: new Set([BACKGROUND_PAUSE_STOP_REASON])},
              })
            : machine.transition('complete', {
                source: 'idle-handler',
                detail: 'Goal completed before its timeout receipt.',
              });
        releaseCommit.resolve();
        await Promise.all([escalation, changed]);

        expect(machine.snapshot().status).toBe(
          action === 'stop' ? 'paused' : 'complete',
        );
        if (action === 'stop')
          expect(machine.snapshot().stopReason).toBe('explicit pause');
        expect(machine.snapshot().pendingNotices).toHaveLength(0);
        expect(f.announcements).toHaveLength(0);
      });
    }
  }

  for (const when of ['queued', 'committing']) {
    test(`an ordinary question while the timeout is ${when} keeps the job clock or its receipt`, async () => {
      const f = createIdleStateFixture();
      const id = f.session.sessionID;
      const held = deferred<void>();
      const release = deferred<void>();
      const queued = deferred<void>();
      const machine = new GoalStateMachine(f.machine.snapshot(), {
        onCommit: async () => {
          held.resolve();
          await release.promise;
        },
      });
      f.session.listMachines = () => [machine];
      f.session.getMachine = () => machine;
      f.runtime.sessionGoals.set(id, [machine]);
      const wait = expireBackground(f);
      const prior =
        when === 'queued'
          ? machine.mutate(() => {}, {
              source: 'slash-command',
              detail: 'Saving progress',
              skipRevision: true,
            })
          : undefined;
      if (prior) await held.promise;
      const expiry = f.runtime.escalateBackgroundDeferral!(id, () => {
        // The guard runs when expiry queues and again on admission.
        queued.resolve();
        return true;
      });
      await (prior ? queued : held).promise;
      await f.hooks['chat.message']!(
        {sessionID: id, messageID: 'ask'},
        {parts: [{type: 'text', text: 'What is the current status?'}]},
      );
      release.resolve();
      await Promise.all([prior, expiry]);
      if (prior) {
        expect(machine.state.status).toBe('active');
        expect(f.announcements).toEqual([]);
        expect(f.runtime.backgroundDeferrals!.get(id)).toBe(wait);
        await f.runtime.escalateBackgroundDeferral!(id);
      }
      expect(machine.state.stopReason).toBe(BACKGROUND_PAUSE_STOP_REASON);
      const notices = machine.state.pendingNotices.filter(
        n => n.kind === 'background-completion-unreported',
      );
      expect(notices).toHaveLength(1);
      expect(f.announcements).toEqual([notices[0].message]);
      expect(f.runtime.backgroundDeferrals!.has(id)).toBe(false);
    });
  }

  test('a completed background pause still records and announces once', async () => {
    const f = createIdleStateFixture();
    expireBackground(f);
    await f.runtime.escalateBackgroundDeferral!(f.session.sessionID);

    const goal = f.machine.snapshot();
    expect(goal.status).toBe('paused');
    expect(goal.stopReason).toBe(BACKGROUND_PAUSE_STOP_REASON);
    expect(goal.pendingNotices).toHaveLength(1);
    expect(goal.pendingNotices[0]!.message).toContain('was paused');
    expect(f.announcements).toEqual([goal.pendingNotices[0]!.message]);
    expect(f.runtime.backgroundDeferrals!.has(f.session.sessionID)).toBe(false);

    expireBackground(f);
    await f.runtime.escalateBackgroundDeferral!(f.session.sessionID);
    expect(f.machine.snapshot().pendingNotices).toHaveLength(1);
    expect(f.announcements).toHaveLength(1);
  });
});

for (const intervene of [false, true]) {
  test(`restart after a failed timeout notice preserves the surviving pause (user stop: ${intervene})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'restart-notice-'));
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    let f = await open(directory);
    try {
      await f.command('Measure active timers');
      const [machine] = f.machines();
      const insert = machine.addNotice.bind(machine);
      machine.addNotice = async (...args) => {
        await rename(ledgerPath, ledgerPath + '.prior');
        await mkdir(ledgerPath);
        return insert(...args);
      };
      const since = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
      f.runtime.backgroundDeferrals!.set(sid, {
        jobKeys: ['subagent:child'],
        jobSince: {'subagent:child': since},
        since,
        nextRecheckAt: since,
        extensions: 0,
      });
      await expect(
        f.runtime.escalateBackgroundDeferral!(sid),
      ).rejects.toThrow();
      await f.hooks.dispose?.();
      await rm(ledgerPath, {recursive: true});
      await rename(ledgerPath + '.prior', ledgerPath);
      const saved = async () =>
        (await recoverState(statePath, ledgerPath)).goals[0];
      const paused = await saved();
      expect(paused.stopReason).toBe(BACKGROUND_PAUSE_STOP_REASON);
      const notices = (g: typeof paused) =>
        g.pendingNotices.filter(
          n => n.kind === 'background-completion-unreported',
        );
      expect(notices(paused)).toHaveLength(0);
      f = await open(directory);
      const recovered = await saved();
      expect(recovered.revision).toBe(paused.revision);
      expect(notices(recovered)).toHaveLength(1);
      if (intervene) expect((await f.command('pause')).ok).toBe(true);
      await f.hooks.dispose?.();
      f = await open(directory);
      expect(notices(await saved())).toEqual(notices(recovered));
      await f.idle();
      if (intervene) {
        expect(f.requests).toHaveLength(0);
        expect((await saved()).stopReason).toBe('explicit pause');
      } else {
        expect(f.requests).toHaveLength(1);
        expect(JSON.stringify(f.requests[0])).toContain(
          notices(recovered)[0].message,
        );
        expect(notices(await saved())).toHaveLength(0);
      }
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}
