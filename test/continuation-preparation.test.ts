import {expect, test} from 'bun:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeContinuation} from '../src/hooks-continuation.ts';
import {handleCommand} from '../src/commands.ts';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import type {PluginHooks} from '../src/hooks-types.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import type {GoalState} from '../src/state-machine.ts';
import {recoverState} from '../src/persistence-wal.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';
import {deferred} from './wait-for.ts';

import {createV2Activity} from '../src/plugin-v2-activity.ts';
import {createV2ClientShim} from '../src/plugin-v2.ts';
import {createOpenCodeSessionApi} from '../src/session-api.ts';

type Fixture = ReturnType<typeof createIdleStateFixture>;
type Kind = 'ordinary' | 'wrapup' | 'budget-limit';
const run = (f: Fixture, kind: Kind = 'ordinary') =>
  executeContinuation(
    {
      type: 'continue',
      budgetWrapup: kind === 'wrapup',
      budgetLimit: kind === 'budget-limit',
    },
    f.session.sessionID,
    f.session,
    f.machine,
    f.deps,
    {},
  );

const human = (f: Fixture) =>
  f.hooks['chat.message']!(
    {sessionID: f.session.sessionID},
    {parts: [{type: 'text', text: 'also check the missing acceptance case'}]},
  );

function fixture() {
  return createIdleStateFixture({
    turnCount: 3,
    lastContinueAt: 42,
    blockedTurns: 2,
    blockedAssertedThisTurn: false,
    objectiveUpdatedPending: true,
    pendingNotices: [
      {
        kind: 'completion-gate',
        message: 'Original pending notice',
        timestamp: 1,
      },
    ],
  });
}

for (const [kind, phase] of [
  ['ordinary', 'Set continuation claim'],
  ['ordinary', 'Incremented turn count'],
  ['ordinary', 'adapter'],
  ['wrapup', 'Incremented turn count'],
  ['wrapup', 'Set finalizing state'],
  ['wrapup', 'adapter'],
  ['budget-limit', 'Set finalizing state'],
  ['budget-limit', 'adapter'],
] as const) {
  test(`${kind} cancellation during ${phase} releases only its unsubmitted preparation`, async () => {
    const f = fixture();
    const before = f.machine.snapshot();
    const entered = deferred<void>();
    const release = deferred<void>();
    const mutate = f.machine.mutate.bind(f.machine);
    if (phase === 'adapter') {
      f.deps.sessionApi.promptAsync = async (_sid, input, options) => {
        options?.assertActive?.();
        entered.resolve();
        await release.promise;
        // This is the same pre-host-call boundary used after v2 agent selection.
        options?.assertActive?.();
        f.prompts.push(input);
        return {};
      };
    } else {
      f.machine.mutate = async (fn, options) => {
        const result = await mutate(fn, options);
        if (options.detail === phase) {
          entered.resolve();
          await release.promise;
        }
        return result;
      };
    }
    const operation = run(f, kind);
    try {
      await entered.promise;
      await f.machine.addNotice('blocked', 'Later pending notice');
      await f.machine.mutate(
        g => {
          g.lastStatus = 'New agent bookkeeping';
          g.blockedTurns = 4;
          g.blockedAssertedThisTurn = true;
        },
        {source: 'update_goal', detail: 'Newer agent bookkeeping'},
      );
      await human(f);
    } finally {
      release.resolve();
    }
    await operation;
    const after = f.machine.snapshot();
    expect(f.prompts).toHaveLength(0);
    expect(after.status).toBe('active');
    expect(after.turnCount).toBe(before.turnCount);
    expect(after.lastContinueAt).toBe(before.lastContinueAt);
    expect(after.finalizing).toBe(false);
    expect(after.budgetWrapupSent).toBe(before.budgetWrapupSent);
    expect(after.budgetLimitReported).toBe(before.budgetLimitReported);
    expect(after.stopReason).toBe(before.stopReason);
    expect(after.objectiveUpdatedPending).toBe(true);
    expect(after.pendingNotices.map(notice => notice.message)).toEqual([
      'Original pending notice',
      'Later pending notice',
    ]);
    expect(after.lastStatus).toBe('New agent bookkeeping');
    expect(after.blockedTurns).toBe(4);
    expect(after.blockedAssertedThisTurn).toBe(true);
    expect(after.continuationClaim).toBeNull();
    expect(after.maxTurns).toBe(before.maxTurns);
    expect(after.maxTokens).toBe(before.maxTokens);
    expect(after.tokenBudget).toBe(before.tokenBudget);
    expect(after.promptFailures).toBe(before.promptFailures);
    expect(f.runtime.promptInFlightSessions.size).toBe(0);
  });
}

test('a human turn after host submission does not refund that continuation', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  f.deps.sessionApi.promptAsync = async (_sid, input) => {
    f.prompts.push(input);
    entered.resolve();
    await release.promise;
    return {};
  };
  const before = f.machine.snapshot();
  const operation = run(f, 'wrapup');
  await entered.promise;
  await human(f);
  release.resolve();
  await operation;
  expect(f.prompts).toHaveLength(1);
  expect(f.machine.state.turnCount).toBe(before.turnCount + 1);
  expect(f.machine.state.budgetWrapupSent).toBe(true);
  expect(f.machine.state.finalizing).toBe(false);
});

for (const steered of [true, false]) {
  test(`v2 agent selection rejects ${steered ? 'after steering' : 'during an owned attempt'}`, async () => {
    const f = createIdleStateFixture({maxTurns: 4, turnCount: 3});
    const shim = createV2ClientShim(
      {
        session: {
          switchAgent: async () => {
            if (steered) await human(f);
            throw new Error('Agent unavailable');
          },
          synthetic: async (input: unknown) => {
            f.prompts.push(input);
          },
        },
      } as never,
      {bySession: new Map()},
    );
    f.deps.sessionApi = createOpenCodeSessionApi(
      shim,
    ) as typeof f.deps.sessionApi;
    const attempt = () =>
      executeContinuation(
        {type: 'continue', budgetWrapup: false, budgetLimit: false},
        f.session.sessionID,
        f.session,
        f.machine,
        f.deps,
        {inheritedAgent: 'build'},
      );
    await attempt();
    expect(f.prompts).toHaveLength(0);
    expect(f.machine.state.turnCount).toBe(steered ? 3 : 4);
    expect(f.machine.state.promptFailures).toBe(steered ? 0 : 1);
    expect(f.machine.state.continuationClaim).toBeNull();
    if (steered) {
      await run(f);
      expect(f.prompts).toHaveLength(1);
      expect(f.machine.state.turnCount).toBe(4);
    } else expect(f.machine.state.lastStatus).toContain('Agent unavailable');
  });
}

for (const selection of [
  'selected',
  'interrupted',
  'failed after interruption',
] as const) {
  test(`v1 continuation with session model ${selection}`, async () => {
    const f = fixture();
    const before = f.machine.snapshot();
    const id = f.session.sessionID;
    const reads: unknown[] = [];
    f.deps.sessionApi = createOpenCodeSessionApi(
      {
        session: {
          status: async () => ({data: {}}),
          get: async (request: unknown) => {
            reads.push(request);
            if (selection !== 'selected') await human(f);
            if (selection === 'failed after interruption')
              throw new Error('Session unavailable');
            return {
              data: {
                id,
                model: {id: 'runner', providerID: 'local', variant: 'none'},
              },
            };
          },
          promptAsync: async (request: {body: Record<string, unknown>}) => {
            f.prompts.push(request.body);
            return {};
          },
        },
      },
      {preferredShape: 'legacy'},
    ) as typeof f.deps.sessionApi;
    await run(f);
    expect(reads).toEqual([{path: {id}}]);
    if (selection === 'selected') {
      expect(f.prompts).toHaveLength(1);
      expect(f.prompts[0]).toMatchObject({
        model: {modelID: 'runner', providerID: 'local'},
        variant: 'none',
      });
      expect(f.machine.state.turnCount).toBe(before.turnCount + 1);
    } else {
      expect(f.prompts).toHaveLength(0);
      expect(f.machine.state.turnCount).toBe(before.turnCount);
      expect(f.machine.state.promptFailures).toBe(before.promptFailures);
      expect(f.machine.state.continuationClaim).toBeNull();
      expect(f.machine.state.pendingNotices).toContainEqual(
        before.pendingNotices[0],
      );
    }
  });
}

for (const outcome of ['accepted', 'human', 'failed', 'deferred'] as const) {
  test(`${outcome} continuation settles correctly when the host starts work before returning admission`, async () => {
    const f = fixture();
    const sid = f.session.sessionID;
    await f.machine.mutate(g => (g.promptFailures = 2), {
      source: 'idle-handler',
      detail: 'Earlier prompt attempts failed',
    });
    const activity = createV2Activity(f.runtime, async () => ({
      id: sid,
      time: {busy: 100, idle: 200},
    }));
    f.deps.idleGuard = await activity.prepareSessionIdle(sid);
    expect(f.deps.idleGuard?.()).toBe(true);
    const accepted = deferred<void>();
    const release = deferred<void>();
    const prompts: unknown[] = [];
    const shim = createV2ClientShim(
      {
        session: {
          synthetic: async (input: unknown) => {
            prompts.push(input);
            await activity.primary(sid);
            accepted.resolve();
            await release.promise;
            if (outcome === 'failed')
              return {
                error: {name: 'TransportError', message: 'Request failed'},
              };
            if (outcome === 'deferred')
              return {
                error: {name: 'SessionBusyError', message: 'Session busy'},
              };
            return {id: 'accepted-continuation'};
          },
        },
      } as never,
      {bySession: new Map()},
    );
    f.deps.sessionApi = createOpenCodeSessionApi(
      shim,
    ) as typeof f.deps.sessionApi;
    const operation = run(f);
    let controlled: GoalState;
    try {
      await accepted.promise;
      expect(f.deps.idleGuard?.()).toBe(false);
      await f.machine.addNotice('blocked', 'Later pending notice');
      if (outcome === 'human') await human(f);
      controlled = f.machine.snapshot();
    } finally {
      release.resolve();
    }
    await operation;
    expect(prompts).toHaveLength(1);
    const after = f.machine.snapshot();
    expect(after.status).toBe('active');
    expect(after.turnCount).toBe(controlled.turnCount);
    if (outcome === 'accepted') {
      expect(after.promptFailures).toBe(0);
      expect(after.pendingNotices.map(notice => notice.message)).toEqual([
        'Later pending notice',
      ]);
      expect(after.objectiveUpdatedPending).toBe(false);
    } else {
      expect(after.promptFailures).toBe(controlled.promptFailures);
      expect(after.pendingNotices).toEqual(controlled.pendingNotices);
      expect(after.objectiveUpdatedPending).toBe(true);
    }
  });
}

test('an accepted prompt consumes only delivered notices and preserves a newer objective update', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  f.deps.sessionApi.promptAsync = async (_sid, input) => {
    f.prompts.push(input);
    entered.resolve();
    await release.promise;
    return {};
  };
  const operation = run(f);
  await entered.promise;
  await f.machine.addNotice('blocked', 'Later pending notice');
  await f.machine.mutate(
    g => {
      g.objectiveUpdatedPending = true;
    },
    {
      source: 'update_goal',
      detail: 'New semantic update while host admits input',
    },
  );
  release.resolve();
  await operation;
  expect(f.machine.state.pendingNotices.map(notice => notice.message)).toEqual([
    'Later pending notice',
  ]);
  expect(f.machine.state.objectiveUpdatedPending).toBe(true);
});

async function persistentHooks(
  directory: string,
  promptAsync: (...args: unknown[]) => Promise<unknown>,
) {
  return (await GoalsPlugin(
    {
      directory,
      client: {
        session: {
          messages: async () => [
            {
              id: 'assistant-work',
              role: 'assistant',
              finish: 'stop',
              parts: [{type: 'text', text: 'Continuing implementation.'}],
            },
          ],
          promptAsync,
        },
      },
    },
    {
      idlePoller: false,
      childSessionJudge: false,
      registerAgents: false,
      minDelayMs: 0,
      maxDurationMs: 0,
      noToolCallTurnsBeforePause: 0,
      goalMessenger: async () => {},
    },
  )) as PluginHooks & {runtime: RuntimeState; dispose(): Promise<void>};
}

for (const outcome of ['accepted', 'busy', 'failure'] as const) {
  test(`${outcome} continuation settlement survives replay with or without its snapshot`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'continuation-replay-'));
    const sessionID = 'continuation-replay';
    const prompts: unknown[] = [];
    const hooks = await persistentHooks(directory, async (...args) => {
      prompts.push(args);
      if (outcome === 'busy')
        return {error: {name: 'SessionBusyError', message: 'Session busy'}};
      if (outcome === 'failure') throw new Error('Transport failure');
      return {};
    });
    try {
      await hooks.runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'Complete the parser change'},
        {skipKickoff: true, skipReplayRecord: true},
      );
      hooks.runtime.threadToolsRegistered = true;
      const machine = hooks.runtime.sessionGoals.get(sessionID)![0]!;
      const notice = {
        kind: 'background-completion-unreported' as const,
        message: 'The background task resumed',
        timestamp: 1,
      };
      await machine.mutate(
        g => {
          g.turnCount = 3;
          g.maxTurns = 0;
          g.promptFailures = 1;
          g.objectiveUpdatedPending = true;
          g.pendingNotices = [notice];
        },
        {
          source: 'idle-handler',
          detail: 'Earlier attempt did not reach the host',
        },
      );
      await hooks.event!({
        type: 'session.idle',
        sessionID,
        id: 'settle-continuation',
      });
      expect(prompts).toHaveLength(1);
      expect(JSON.stringify(prompts)).toContain(notice.message);
      const paths = sessionStatePaths(
        join(directory, '.opencode', 'goals'),
        sessionID,
      );
      const check = (goal: GoalState) => {
        expect(goal.status).toBe('active');
        expect(goal.turnCount).toBe(outcome === 'busy' ? 3 : 4);
        expect(goal.promptFailures).toBe(
          outcome === 'failure' ? 2 : outcome === 'busy' ? 1 : 0,
        );
        expect(goal.pendingNotices).toEqual(
          outcome === 'accepted' ? [] : [notice],
        );
        expect(goal.objectiveUpdatedPending).toBe(outcome !== 'accepted');
        if (outcome !== 'accepted') expect(goal.continuationClaim).toBeNull();
      };
      check(machine.snapshot());
      check((await recoverState(paths.statePath, paths.ledgerPath)).goals[0]);
      check(
        (await recoverState(join(directory, 'missing.json'), paths.ledgerPath))
          .goals[0],
      );
    } finally {
      await hooks.dispose();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('unsubmitted cleanup cannot overwrite a newer explicit resume window', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  const mutate = f.machine.mutate.bind(f.machine);
  f.machine.mutate = async (fn, options) => {
    const result = await mutate(fn, options);
    if (options.detail === 'Set finalizing state') {
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const operation = run(f, 'wrapup');
  await entered.promise;
  await handleCommand('pause', f.session);
  await handleCommand('resume', f.session);
  const resumed = f.machine.snapshot();
  release.resolve();
  await operation;
  expect(f.prompts).toHaveLength(0);
  expect(f.machine.snapshot()).toEqual(resumed);
});

test('unsubmitted cleanup cannot clear another continuation owner', async () => {
  const f = fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  const newerEntered = deferred<void>();
  const newerRelease = deferred<void>();
  const mutate = f.machine.mutate.bind(f.machine);
  let held = false;
  f.machine.mutate = async (fn, options) => {
    const result = await mutate(fn, options);
    if (!held && options.detail === 'Set finalizing state') {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  const older = run(f, 'wrapup');
  await entered.promise;
  await human(f);
  f.deps.sessionApi.promptAsync = async (_sid, input) => {
    f.prompts.push(input);
    newerEntered.resolve();
    await newerRelease.promise;
    return {};
  };
  const newer = run(f, 'wrapup');
  await newerEntered.promise;
  const current = f.machine.snapshot();
  release.resolve();
  await older;
  expect(f.machine.snapshot()).toEqual(current);
  expect(f.prompts).toHaveLength(1);
  newerRelease.resolve();
  await newer;
  expect(f.machine.state.finalizing).toBe(false);
});

test('unsubmitted cleanup saves the current snapshot before idle returns', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'continuation-cleanup-'));
  const sessionID = 'continuation-cleanup';
  const entered = deferred<void>();
  const release = deferred<void>();
  let prompts = 0;
  const hooks = await persistentHooks(directory, async () => {
    prompts++;
    return {};
  });
  let operation: Promise<unknown> | undefined;
  try {
    await hooks.runtime.executeSlashCommand!(
      {sessionID, command: 'goal', arguments: 'Complete the parser change'},
      {skipKickoff: true, skipReplayRecord: true},
    );
    hooks.runtime.threadToolsRegistered = true;
    const machine = hooks.runtime.sessionGoals.get(sessionID)![0]!;
    await machine.mutate(
      g => {
        g.turnCount = 3;
        g.lastContinueAt = 42;
        g.maxTurns = 0;
        g.maxTokens = 100;
        g.totalTokens = 85;
        g.objectiveUpdatedPending = true;
        g.pendingNotices = [
          {
            kind: 'completion-gate',
            message: 'Original pending notice',
            timestamp: 1,
          },
        ];
      },
      {source: 'idle-handler', detail: 'Approached the context wrap-up limit'},
    );
    const before = machine.snapshot();
    const mutate = machine.mutate.bind(machine);
    machine.mutate = async (fn, options) => {
      const result = await mutate(fn, options);
      if (options.detail === 'Set finalizing state') {
        entered.resolve();
        await release.promise;
      }
      return result;
    };
    const paths = sessionStatePaths(
      join(directory, '.opencode', 'goals'),
      sessionID,
    );
    const saved = async () =>
      (
        JSON.parse(await readFile(paths.statePath, 'utf8')) as {
          goals: GoalState[];
        }
      ).goals[0]!;
    operation = hooks.event!({
      type: 'session.idle',
      sessionID,
      id: 'prepare-wrapup',
    });
    await entered.promise;
    // The real commit callback saved the preparation. Cleanup must replace that
    // snapshot before returning; a later shutdown flush cannot supply the fix.
    expect((await saved()).finalizing).toBe(true);
    await hooks['chat.message']!(
      {sessionID, messageID: 'new-human-input'},
      {parts: [{type: 'text', text: 'also check the missing acceptance case'}]},
    );
    release.resolve();
    await operation;
    const after = await saved();
    expect(prompts).toBe(0);
    expect(after.status).toBe('active');
    expect(after.turnCount).toBe(before.turnCount);
    expect(after.lastContinueAt).toBe(before.lastContinueAt);
    expect(after.finalizing).toBe(false);
    expect(after.budgetWrapupSent).toBe(false);
    expect(after.continuationClaim).toBeNull();
    expect(after.pendingNotices).toEqual(before.pendingNotices);
    expect(after.objectiveUpdatedPending).toBe(true);
  } finally {
    release.resolve();
    await operation?.catch(() => {});
    await hooks.dispose();
    await rm(directory, {recursive: true, force: true});
  }
});
