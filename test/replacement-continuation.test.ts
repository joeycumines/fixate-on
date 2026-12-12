import {expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {GoalsPlugin} from '../src/plugin.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import type {ToolDefinition} from '../src/tools.ts';
import {open, sid} from './fixtures/sequence-session.ts';
import {deferred} from './wait-for.ts';

for (const pause of [false, true]) {
  test(`completion drives the revised queued step on the same idle unless paused (pause: ${pause})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'revise-during-verdict-'));
    const held = deferred<void>();
    const release = deferred<void>();
    const f = await open(directory, undefined, undefined, async () => {
      held.resolve();
      await release.promise;
      return {approved: true, reason: 'Measurements match.'};
    });
    let working: Promise<void> | undefined;
    try {
      await f.command('sequence Measure; Compare to reference; Deliver');
      const tool = f.hooks.tool!.update_goal as ToolDefinition;
      await tool.execute({status: 'complete'}, {sessionID: sid});
      working = f.idle();
      await Promise.race([
        held.promise,
        working.then(() => {
          throw Error('Missed verification');
        }),
      ]);
      expect((await f.command('focus 2')).ok).toBe(true);
      expect((await f.command('Compare to both references')).ok).toBe(true);
      const [, replacement, last] = f.machines();
      expect(replacement.state.stopReason).toBe('queued');
      if (pause) await f.command('pause ' + replacement.state.goalId);
      release.resolve();
      await working;
      expect(f.machines()).toEqual([replacement, last]);
      expect(last.state.stopReason).toBe('queued');
      expect(replacement.state.status).toBe(pause ? 'paused' : 'active');
      expect(f.requests).toHaveLength(pause ? 0 : 1);
      if (!pause)
        expect(JSON.stringify(f.requests[0])).toContain(
          'Compare to both references',
        );
    } finally {
      release.resolve();
      await working;
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

function obstructReplacement() {
  const write = SessionStateManager.prototype.writeWalEntry;
  const held = deferred<void>(),
    release = deferred<void>();
  SessionStateManager.prototype.writeWalEntry = async function (
    snapshot,
    phase,
    transition,
    removed,
  ) {
    if (
      snapshot.sessionID === sid &&
      transition.source === 'create_goal' &&
      snapshot.condition === 'Revise'
    ) {
      held.resolve();
      await release.promise;
      throw new Error('Rejected replacement');
    }
    return write.call(this, snapshot, phase, transition, removed);
  };
  return {
    held: held.promise,
    release: () => {
      SessionStateManager.prototype.writeWalEntry = write;
      release.resolve();
    },
  };
}

for (const boundary of ['selection', 'accepted', 'error'] as const) {
  test(`continuation accounting survives a failed replacement during ${boundary}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'continue-during-rollback-'));
    const held = deferred<void>(),
      release = deferred<void>(),
      bookkeeping = deferred<void>();
    let armed = false,
      submissions = 0;
    const hooks = await GoalsPlugin(
      {
        directory: dir,
        client: {
          session: {
            status: async () => ({data: {}}),
            messages: async () => ({data: []}),
            get: async () => {
              if (armed && boundary === 'selection') {
                held.resolve();
                await release.promise;
              }
              return {
                data: {
                  id: sid,
                  model: {providerID: 'provider', modelID: 'model'},
                },
              };
            },
            promptAsync: async () => {
              submissions++;
              if (armed && boundary !== 'selection') {
                held.resolve();
                await release.promise;
                if (boundary === 'error') throw Error('failed prompt');
              }
              return {};
            },
          },
        },
      },
      {
        sdkShape: 'flat',
        stateRoot: dir,
        idlePoller: false,
        childSessionJudge: false,
        minDelayMs: 0,
        kickoffDelayMs: 60000,
      },
    );
    const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
    const command = (text: string) =>
      runtime.executeSlashCommand!(
        {sessionID: sid, command: 'goal', arguments: text},
        {skipKickoff: true, skipReplayRecord: true},
      );
    const idle = () =>
      hooks.event({
        event: {type: 'session.idle', properties: {sessionID: sid}},
      });
    let operation: Promise<unknown> | undefined,
      change: Promise<unknown> | undefined;
    const write = obstructReplacement();
    try {
      await command('Gather');
      const machine = runtime.sessionGoals.get(sid)![0];
      expect(machine.state.pendingNotices.length).toBeGreaterThan(0);
      armed = true;
      const working = idle();
      operation = working;
      await Promise.race([
        held.promise,
        working.then(() => {
          throw Error('missed host barrier');
        }),
      ]);
      const mutate = machine.mutate.bind(machine);
      machine.mutate = (fn, opts) => {
        const pending = mutate(fn, opts);
        bookkeeping.resolve();
        return pending;
      };
      const replacement = command('Revise');
      change = replacement;
      await Promise.race([
        write.held,
        replacement.then(() => {
          throw Error('missed replacement');
        }),
      ]);
      release.resolve();
      await Promise.race([working, bookkeeping.promise]);
      write.release();
      expect((await replacement).ok).toBe(false);
      await working;
      armed = false;
      expect(runtime.sessionGoals.get(sid)).toEqual([machine]);
      expect(machine.state.status).toBe('active');
      expect(submissions).toBe(boundary === 'selection' ? 0 : 1);
      expect(machine.state.turnCount).toBe(submissions);
      expect(machine.state.promptFailures).toBe(boundary === 'error' ? 1 : 0);
      if (boundary !== 'accepted') {
        expect(machine.state.continuationClaim).toBeNull();
        expect(machine.state.pendingNotices.length).toBeGreaterThan(0);
        await idle();
      }
      expect(submissions).toBe(boundary === 'error' ? 2 : 1);
      expect(machine.state.pendingNotices).toHaveLength(0);
      expect(machine.state.promptFailures).toBe(0);
    } finally {
      release.resolve();
      write.release();
      await Promise.allSettled([operation, change]);
      await hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

test('a terminal wrap-up still promotes its successor if a staged sequence fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'promote-on-rollback-'));
  const held = deferred<void>(),
    release = deferred<void>(),
    promoting = deferred<void>();
  const f = await open(dir, async () => {
    held.resolve();
    await release.promise;
  });
  const write = obstructReplacement();
  const promote = SessionStateManager.prototype.autoPromote;
  let operation: Promise<unknown> | undefined,
    change: Promise<unknown> | undefined;
  try {
    await f.command('sequence Gather; Review; Send');
    await f.command('Gather revised --token-budget 1');
    const [head, second, third] = f.machines();
    await f.hooks.event!({
      type: 'message.updated',
      sessionID: sid,
      properties: {
        info: {id: 'cost', role: 'assistant', tokens: {input: 40, output: 5}},
      },
    });
    const working = f.idle();
    operation = working;
    await Promise.race([
      held.promise,
      working.then(() => {
        throw Error('missed wrap-up');
      }),
    ]);
    expect(head.state.status).toBe('budgetLimited');
    const replacement = f.command('sequence Revise; Send again');
    change = replacement;
    await Promise.race([
      write.held,
      replacement.then(() => {
        throw Error('missed replacement');
      }),
    ]);
    SessionStateManager.prototype.autoPromote = function (...args) {
      const pending = promote.call(this, ...args);
      promoting.resolve();
      return pending;
    };
    release.resolve();
    await Promise.race([working, promoting.promise]);
    write.release();
    expect((await replacement).ok).toBe(false);
    await working;
    expect(f.machines()).toEqual([head, second, third]);
    expect(second.state.status).toBe('active');
    expect(third.state.stopReason).toBe('queued');
    expect(f.runtime.focusedGoalId.get(sid)).toBe(second.state.goalId);
  } finally {
    release.resolve();
    write.release();
    SessionStateManager.prototype.autoPromote = promote;
    await Promise.allSettled([operation, change]);
    await f.hooks.dispose?.();
    await rm(dir, {recursive: true, force: true});
  }
});
