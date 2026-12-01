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
import {sessionStatePaths} from '../src/session-paths.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';
import {deferred} from './wait-for.ts';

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
  const hooks = (await GoalsPlugin(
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
          promptAsync: async () => {
            prompts++;
            return {};
          },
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
