import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {sessionStatePaths} from '../src/session-paths.ts';
import {recoverState} from '../src/persistence-wal.ts';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import type {PluginHooks} from '../src/hooks-types.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {MAX_BACKGROUND_WAIT_MS} from '../src/background-deferral.ts';
import {
  createGoalState,
  GoalStateMachine,
  type GoalStatus,
  type StateMachineCallbacks,
  type CommitTransition,
} from '../src/state-machine.ts';
import {registerV2GoalCommandBridge} from '../src/plugin-v2-command-bridge.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import type {V2Context} from '../src/plugin-v2-helpers.ts';
import {handleCommand} from '../src/commands.ts';
import {
  capturePoller,
  createIdleStateFixture,
  idleAssistant,
} from './idle-state-fixture.ts';

import {deferred, waitFor} from './wait-for.ts';
import {
  runV2EventLoop,
  mapV2EventToHandlers,
} from '../src/plugin-v2-event-bridge.ts';

type Hooks = PluginHooks & {runtime: RuntimeState; dispose(): Promise<void>};
test('an atomic pause commits the lifecycle change and stops its clock', async () => {
  const goal = createGoalState('atomic-pause', 'Complete the objective', {});
  goal.finalizing = true;
  goal.continuationClaim = {
    runId: goal.runId,
    sourceAssistantMessageID: 'old-turn',
  };
  const committed: CommitTransition[] = [];
  const machine = new GoalStateMachine(goal, {
    onCommit: async (_snapshot, transition) => {
      committed.push(transition);
    },
  });
  const result = await machine.pause({
    source: 'slash-command',
    stopReason: 'paused',
    detail: 'User paused the goal.',
  });
  expect(result.changed).toBe(true);
  expect(result.snapshot.status).toBe('paused');
  expect(result.snapshot.stopReason).toBe('paused');
  expect(result.snapshot.pausedAt).toBeGreaterThan(0);
  expect(result.snapshot.stoppedAt).toBeGreaterThan(0);
  expect(result.snapshot.finalizing).toBe(false);
  expect(result.snapshot.continuationClaim).toBeNull();
  expect(machine.currentRevision).toBe(1);
  expect(machine.currentControlEpoch).toBe(1);
  expect(committed).toEqual([
    {
      source: 'slash-command',
      from: 'active',
      to: 'paused',
      detail: 'User paused the goal.',
    },
  ]);
});

test('an atomic restatement commits ownership of a background pause without restarting its clock', async () => {
  const goal = createGoalState('atomic-restate', 'Complete the objective', {});
  goal.status = 'paused';
  goal.stopReason = 'background completion unreported';
  goal.pausedAt = Date.now() - 60_000;
  const pausedAt = goal.pausedAt;
  let commits = 0;
  const machine = new GoalStateMachine(goal, {
    onCommit: async () => {
      commits++;
    },
  });
  const result = await machine.pause({
    source: 'slash-command',
    stopReason: 'paused',
    detail: 'User paused the goal.',
    restate: {
      stopReasons: new Set(['background completion unreported']),
      stopReason: 'explicit pause',
    },
  });
  expect(result.changed).toBe(true);
  expect(result.snapshot.status).toBe('paused');
  expect(result.snapshot.stopReason).toBe('explicit pause');
  expect(result.snapshot.pausedAt).toBe(pausedAt);
  expect(commits).toBe(1);
});

test('a finalizing status can be paused even after the transient flag is cleared', async () => {
  const goal = createGoalState(
    'atomic-finalizing',
    'Complete the objective',
    {},
  );
  goal.status = 'finalizing';
  goal.finalizing = false;
  const machine = new GoalStateMachine(goal);
  const result = await machine.pause({
    source: 'chat-message',
    stopReason: 'execution interrupted',
    detail: 'Host interrupted the turn.',
  });
  expect(result.changed).toBe(true);
  expect(result.snapshot.status).toBe('paused');
  expect(result.snapshot.stopReason).toBe('execution interrupted');
});

for (const status of [
  'paused',
  'blocked',
  'complete',
  'budgetLimited',
] as GoalStatus[]) {
  test(`an atomic pause leaves an unrelated ${status} state unchanged`, async () => {
    const goal = createGoalState(
      'atomic-unchanged',
      'Complete the objective',
      {},
    );
    goal.status = status;
    goal.stopReason = 'existing reason';
    let commits = 0;
    const machine = new GoalStateMachine(goal, {
      onCommit: async () => {
        commits++;
      },
    });
    const before = machine.snapshot();
    const result = await machine.pause({
      source: 'chat-message',
      stopReason: 'explicit pause',
      detail: 'User stopped the goal.',
      restate: {stopReasons: new Set(['background completion unreported'])},
    });
    expect(result.changed).toBe(false);
    expect(result.snapshot).toEqual(before);
    expect(commits).toBe(0);
  });
}

for (const stopPath of [
  'slash',
  'chat',
  'delayed steer',
  'delayed steer with file',
] as const)
  for (const automaticPause of stopPath.startsWith('delayed')
    ? [false]
    : [false, true])
    test(`a newer native resume wins over an older ${stopPath} pause ${automaticPause ? 'queued behind escalation' : 'while still active'}`, async () => {
      const slash = stopPath !== 'chat';
      const delayed = stopPath.startsWith('delayed');
      const attached = stopPath.endsWith('with file');
      let interrupts = 0;
      const file = {path: 'resume.md', mime: 'text/markdown'};
      const directory = await mkdtemp(join(tmpdir(), 'fixate-pause-resume-'));
      let hooks: Hooks | undefined;
      try {
        hooks = (await GoalsPlugin(
          {
            directory,
            client: {
              session: {
                messages: async () => [],
                abort: async () => {
                  interrupts++;
                },
                promptAsync: async () => ({}),
              },
            },
          },
          {
            idlePoller: false,
            childSessionJudge: false,
            registerAgents: false,
            minDelayMs: 0,
            goalMessenger: async () => {},
          },
        )) as Hooks;
        const sid = 'pause-resume-race';
        let command: (
          arguments_: string,
        ) => Promise<{ok: boolean; text: string}> = async (
          arguments_: string,
        ) =>
          hooks!.runtime.executeSlashCommand!(
            {sessionID: sid, command: 'goal', arguments: arguments_},
            {skipKickoff: true, skipReplayRecord: true},
          );
        await command('Complete the pending work');
        const outputs: string[] = [];
        const dispatches: unknown[] = [];
        let nativeExecute!: (input: {
          sessionID: string;
          prompt: {text: string; files?: unknown[]};
        }) => Promise<void>;
        await registerV2GoalCommandBridge({
          ctx: {
            session: {
              prompt: async (input: unknown) => {
                dispatches.push(input);
                return {};
              },
              synthetic: async (input: unknown) => {
                dispatches.push(input);
                return {};
              },
            },
            command: {
              transform: async (
                register: (draft: {
                  add: (entry: {execute: typeof nativeExecute}) => void;
                }) => void,
              ) => {
                register({
                  add: entry => {
                    nativeExecute = entry.execute;
                  },
                });
                return {dispose: async () => {}};
              },
            },
          } as unknown as V2Context,
          hooks,
          pluginOptions: {},
          recentKickoffTexts: createRecentKickoffTextTracker(),
          disposers: [],
          publishOutput: async (_sid, text) => {
            outputs.push(text);
          },
        });
        command = async (arguments_: string) => {
          try {
            await nativeExecute({
              sessionID: sid,
              prompt: {
                text: arguments_,
                ...(attached && arguments_ === 'resume' ? {files: [file]} : {}),
              },
            });
            return {
              ok: true,
              text:
                outputs.find(text =>
                  text.includes(
                    arguments_ === 'resume' ? 'Goal resumed:' : 'Goal paused:',
                  ),
                ) ?? 'no receipt',
            };
          } catch (error) {
            return {ok: false, text: String(error)};
          }
        };
        const machine = hooks.runtime.sessionGoals.get(sid)![0]!;
        const lockEntered = deferred<void>();
        const releaseLock = deferred<void>();
        const pauseEntered = deferred<void>();
        const releasePause = deferred<void>();
        const pauseQueued = deferred<void>();
        const resumeQueued = deferred<void>();
        const escalationQueued = deferred<void>();
        const callbacks = (
          machine as unknown as {callbacks: StateMachineCallbacks}
        ).callbacks;
        const commit = callbacks.onCommit!;
        callbacks.onCommit = async (snapshot, transition, publish) => {
          if (transition.detail === 'Hold an unrelated in-flight commit') {
            lockEntered.resolve();
            await releaseLock.promise;
          }
          if (
            transition.source === 'idle-handler' &&
            transition.from === 'active' &&
            transition.to === 'paused'
          ) {
            pauseEntered.resolve();
            await releasePause.promise;
          }
          return commit(snapshot, transition, publish);
        };
        const transition = machine.transition.bind(machine);
        machine.transition = (...args) => {
          const pending = transition(...args);
          if (args[0] === 'paused' && args[1].source === 'idle-handler')
            escalationQueued.resolve();
          return pending;
        };
        const pause = machine.pause.bind(machine);
        machine.pause = (...args) => {
          const pending = pause(...args);
          pauseQueued.resolve();
          return pending;
        };
        const resume = machine.resume.bind(machine);
        machine.resume = (...args) => {
          const pending = resume(...args);
          resumeQueued.resolve();
          return pending;
        };
        const holding = machine.mutate(() => {}, {
          source: 'idle-handler',
          detail: 'Hold an unrelated in-flight commit',
        });
        await lockEntered.promise;
        let escalation = Promise.resolve();
        if (automaticPause) {
          const old = Date.now() - MAX_BACKGROUND_WAIT_MS - 1;
          hooks.runtime.backgroundDeferrals!.set(sid, {
            jobKeys: ['subagent:child'],
            since: old,
            nextRecheckAt: old,
            extensions: 0,
            jobSince: {'subagent:child': old},
          });
          hooks.runtime.backgroundBlockedUntil.set(sid, old);
          escalation = hooks.runtime.escalateBackgroundDeferral!(sid);
          await escalationQueued.promise;
        }
        const olderPause = slash
          ? command('pause')
          : hooks['chat.message']!(
              {sessionID: sid, messageID: 'older-stop-message'},
              {parts: [{type: 'text', text: 'stop'}]},
            ).then(() => ({ok: true, text: 'chat stop finished'}));
        await pauseQueued.promise;
        if (automaticPause) {
          releaseLock.resolve();
          // Chat invalidates work immediately, so a queued timeout can lose
          // its epoch before it reaches the lock.
          if (stopPath === 'slash') await pauseEntered.promise;
        }
        const created = Date.now();
        if (delayed)
          await waitFor(
            () => Date.now() > created,
            'host stop predates resume',
          );
        const newerResume = command('resume');
        await resumeQueued.promise;
        let delivery;
        if (delayed) {
          const queued = deferred<void>();
          const previous = machine.pause.bind(machine);
          machine.pause = opts => {
            const pending = previous(opts);
            queued.resolve();
            return pending;
          };
          delivery = mapV2EventToHandlers(
            {
              type: 'session.inbox.enqueued',
              created,
              data: {
                sessionID: sid,
                inboxID: 'early-stop',
                item: {
                  type: 'user',
                  id: 'early-stop',
                  delivery: 'steer',
                  payload: {text: 'stop'},
                },
              },
            },
            {
              ctx: {},
              hooks,
              idleStateBySession: new Map(),
              lastObservedTurnBySession: new Map(),
              recentKickoffTexts: createRecentKickoffTextTracker(),
              locationDirectory: undefined,
              isStopped: () => false,
              stopSignal: new Promise<void>(() => {}),
            },
          );
          await queued.promise;
        }
        releaseLock.resolve();
        releasePause.resolve();
        const [, , paused, resumed] = await Promise.all([
          holding,
          escalation,
          olderPause,
          newerResume,
          delivery,
        ]);
        expect(paused.ok).toBe(true);
        expect(resumed.ok).toBe(true);
        if (stopPath === 'slash') {
          expect(paused.text).toContain('Goal paused:');
          expect(paused.text).not.toContain('status=active');
        }
        expect(machine.snapshot().status).toBe('active');
        expect(machine.snapshot().stopReason).toBe('');
        expect(interrupts).toBe(0);
        expect(dispatches).toHaveLength(1);
        if (attached) expect(dispatches[0]).toMatchObject({files: [file]});
      } finally {
        await hooks?.dispose();
        await rm(directory, {recursive: true, force: true});
      }
    });

for (const stopPath of ['chat', 'terminal'] as const) {
  test(`a ${stopPath} stop queues every goal before a later named resume`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixate-session-pause-'));
    const pauseEntered = deferred<void>();
    const releasePause = deferred<void>();
    let stopping: Promise<void> | undefined;
    let hooks: Hooks | undefined;
    try {
      hooks = (await GoalsPlugin(
        {
          directory,
          client: {
            session: {
              messages: async () => [],
              promptAsync: async () => ({}),
            },
          },
        },
        {
          idlePoller: false,
          childSessionJudge: false,
          registerAgents: false,
          minDelayMs: 0,
          goalMessenger: async () => {},
        },
      )) as Hooks;
      const sessionID = 'session-pause-race';
      const command = (args: string) =>
        hooks!.runtime.executeSlashCommand!(
          {sessionID, command: 'goal', arguments: args},
          {skipKickoff: true, skipReplayRecord: true},
        );
      await command('add first objective');
      await command('add second objective');
      const [first, second] = hooks.runtime.sessionGoals.get(sessionID)!;
      await command('focus 1');
      expect(hooks.runtime.focusedGoalId.get(sessionID)).toBe(
        first.state.goalId,
      );
      const callbacks = (first as unknown as {callbacks: StateMachineCallbacks})
        .callbacks;
      const commit = callbacks.onCommit!;
      callbacks.onCommit = async (snapshot, transition, publish) => {
        if (transition.from === 'active' && transition.to === 'paused') {
          pauseEntered.resolve();
          await releasePause.promise;
        }
        return commit(snapshot, transition, publish);
      };
      stopping =
        stopPath === 'chat'
          ? hooks['chat.message']!(
              {sessionID, messageID: 'older-session-stop'},
              {parts: [{type: 'text', text: 'stop'}]},
            )
          : hooks.event!({
              type: 'session.execution.interrupted',
              sessionID,
              id: 'older-terminal-stop',
            });
      await pauseEntered.promise;
      const resumed = await command(`resume ${second.snapshot().goalId}`);
      releasePause.resolve();
      await stopping;
      expect(resumed.ok).toBe(true);
      expect(resumed.enteredActive).toBe(true);
      expect(first.snapshot().status).toBe('paused');
      expect(second.snapshot().status).toBe('active');
      expect(second.snapshot().stopReason).toBe('');
      expect(resumed.receipt).toContain(`goal=${second.state.goalId}`);
      const receipts = (m: GoalStateMachine) =>
        m.snapshot().pendingNotices.map(n => n.message);
      expect(receipts(second)).toContain(resumed.receipt);
      expect(receipts(first)).not.toContain(resumed.receipt);
    } finally {
      releasePause.resolve();
      await stopping;
      await hooks?.dispose();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const stopPath of ['slash', 'chat'] as const) {
  test(`an explicit ${stopPath} stop takes ownership of a queued goal`, async () => {
    const f = createIdleStateFixture({status: 'paused', stopReason: 'queued'});
    if (stopPath === 'slash') {
      expect(await handleCommand('pause', f.session, 'goal')).toContain(
        'Goal paused:',
      );
    } else {
      await f.hooks['chat.message']!(
        {sessionID: f.session.sessionID, messageID: 'stop-queued'},
        {parts: [{type: 'text', text: 'stop'}]},
      );
    }
    expect(f.machine.state.status).toBe('paused');
    expect(f.machine.state.stopReason).toBe('explicit pause');
  });
}

test('a recovery re-arm queued after an explicit stop cannot erase the stop', async () => {
  const f = createIdleStateFixture({status: 'paused', stopReason: 'recovery'});
  f.runtime.recoveryPendingSessions.add(f.session.sessionID);
  const entered = deferred<void>();
  const release = deferred<void>();
  const rearmQueued = deferred<void>();
  const callbacks = (f.machine as unknown as {callbacks: StateMachineCallbacks})
    .callbacks;
  callbacks.onCommit = async (_snapshot, transition) => {
    if (transition.detail === 'Hold the recovered state') {
      entered.resolve();
      await release.promise;
    }
  };
  const transition = f.machine.transition.bind(f.machine);
  f.machine.transition = (...args) => {
    const result = transition(...args);
    if (args[0] === 'active') rearmQueued.resolve();
    return result;
  };
  const holding = f.machine.mutate(() => {}, {
    source: 'chat-message',
    detail: 'Hold the recovered state',
  });
  await entered.promise;
  const stopped = f.machine.pause({
    source: 'slash-command',
    stopReason: 'explicit pause',
    detail: 'User stopped the recovered goal',
    restate: {stopReasons: new Set(['recovery'])},
  });
  const idle = f.hooks.event!({
    type: 'session.idle',
    sessionID: f.session.sessionID,
    id: 'recovery-after-stop',
  });
  try {
    await rearmQueued.promise;
  } finally {
    release.resolve();
  }
  await Promise.all([holding, stopped, idle]);
  expect(f.machine.state.status).toBe('paused');
  expect(f.machine.state.stopReason).toBe('explicit pause');
  expect(f.prompts).toHaveLength(0);
});

test('a host interruption preserves a queued successor for a later sequence resume', async () => {
  const f = createIdleStateFixture({status: 'paused', stopReason: 'queued'});
  await f.hooks.event!({
    type: 'session.execution.interrupted',
    sessionID: f.session.sessionID,
    id: 'terminal-before-queued-start',
  });
  expect(f.machine.state.status).toBe('paused');
  expect(f.machine.state.stopReason).toBe('queued');
});

test('pausing an unfocused goal returns and saves exactly its own receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fixate-named-pause-'));
  const sessionID = 'named-pause';
  const hooks = (await GoalsPlugin({directory}, {idlePoller: false})) as Hooks;
  try {
    const command = (args: string) =>
      hooks.runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true},
      );
    await command('add collect data');
    await command('add render the chart');
    await command('focus 2');
    const [target, focused] = hooks.runtime.sessionGoals.get(sessionID)!;
    const previous = focused.snapshot();
    const id = target.state.goalId;
    const paused = await command(`pause ${id}`);
    expect(paused.ok).toBe(true);
    expect(paused.enteredActive).toBe(false);
    expect(paused.receipt).toContain(`goal=${id}`);
    expect(paused.receipt).toContain('status=paused');
    expect(paused.before?.goalId).toBe(id);
    expect(paused.before?.status).toBe('active');
    expect(paused.after?.goalId).toBe(id);
    expect(paused.after?.status).toBe('paused');
    const repeated = await command('pause 1');
    expect(repeated.receipt).toBe('');
    expect(repeated.after?.goalId).toBe(id);
    expect(repeated.targetRevision).toBe(paused.targetRevision);
    expect(repeated.targetRunId).toBe(target.state.runId);
    expect(focused.snapshot()).toEqual(previous);
    expect(hooks.runtime.focusedGoalId.get(sessionID)).toBe(previous.goalId);
    const paths = sessionStatePaths(
      join(directory, '.opencode', 'goals'),
      sessionID,
    );
    const saved = await recoverState(paths.statePath, paths.ledgerPath);
    const notices = saved.goals.find(g => g.goalId === id)!.pendingNotices;
    expect(notices.filter(n => n.message === paused.receipt)).toHaveLength(1);
    const note = await command(`checkpoint ${id} records ready`);
    expect(note.after?.goalId).toBe(id);
    expect(note.receipt).toContain(`goal=${id}`);
    expect(target.state.lastCheckpoint?.summary).toBe('records ready');
    expect(focused.snapshot()).toEqual(previous);
    const cleared = await command(`clear ${id}`);
    expect(cleared.before?.goalId).toBe(id);
    expect(cleared.after).toBeNull();
    expect(cleared.receipt).toBe('');
    expect(focused.snapshot()).toEqual(previous);
  } finally {
    await hooks.dispose();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const control of [
  'resume',
  'edit Revised objective',
  'Replace the objective',
]) {
  for (const delivery of ['interruption', 'steer', 'failure']) {
    test(`a delayed 2.x ${delivery} targets only goals predating ${control}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'delayed-interrupt-'));
      const hooks = (await GoalsPlugin(
        {
          directory,
          client: {
            session: {messages: async () => [], promptAsync: async () => ({})},
          },
        },
        {
          idlePoller: false,
          childSessionJudge: false,
          registerAgents: false,
          maxPromptFailures: 1,
        },
      )) as Hooks;
      const sessionID = 'resuming';
      const command = (args: string, id = sessionID) =>
        hooks.runtime.executeSlashCommand!(
          {sessionID: id, command: 'goal', arguments: args},
          {skipKickoff: true, skipReplayRecord: true},
        );
      const waiting = deferred<void>();
      const release = deferred<void>();
      try {
        await command('An unrelated job', 'other');
        await command('Parallel objective');
        await command('add The original objective');
        await command('pause');
        const [parallel, original] = hooks.runtime.sessionGoals.get(sessionID)!;
        expect(original.state.status).toBe('paused');
        const blocker = hooks.runtime.sessionGoals.get('other')![0];
        const pause = blocker.pause.bind(blocker);
        blocker.pause = async opts => {
          waiting.resolve();
          await release.promise;
          return pause(opts);
        };
        const stop = (id: string, seq: number) => ({
          id: 'event-' + seq,
          created: Date.now(),
          durable: {aggregateID: id, seq, version: 1},
          type: 'session.execution.interrupted',
          data: {sessionID: id, reason: 'user'},
        });
        const delayed =
          delivery === 'interruption'
            ? stop(sessionID, 2)
            : delivery === 'failure'
              ? {
                  ...stop(sessionID, 2),
                  type: 'session.execution.failed',
                  data: {sessionID, error: {message: 'Provider interrupted'}},
                }
              : {
                  ...stop(sessionID, 2),
                  type: 'session.input.steered',
                  data: {
                    sessionID,
                    inputID: 'request-stop',
                    input: {type: 'user', data: {text: 'stop'}},
                  },
                };
        const stream = [stop('other', 1), delayed];
        const deps = {
          ctx: {
            event: {
              subscribe: async function* () {
                yield* stream;
              },
            },
          },
          hooks,
          idleStateBySession: new Map(),
          lastObservedTurnBySession: new Map(),
          recentKickoffTexts: createRecentKickoffTextTracker(),
          locationDirectory: undefined,
          isStopped: () => false,
          stopSignal: new Promise<void>(() => {}),
        };
        const draining = runV2EventLoop(deps);
        await waiting.promise;
        await waitFor(
          () => Date.now() > delayed.created,
          'distinct host command time',
        );
        const outcome = await command(control);
        expect(outcome.ok).toBe(true);
        release.resolve();
        await draining;
        expect(parallel.state.status).toBe('paused');
        const active = hooks.runtime.sessionGoals
          .get(sessionID)!
          .find(m => m !== parallel)!;
        expect(active.state.promptFailures).toBe(0);
        expect(active.state.status).toBe('active');
        const {statePath, ledgerPath} = sessionStatePaths(
          join(directory, '.opencode', 'goals'),
          sessionID,
        );
        const restored = (await recoverState(statePath, ledgerPath)).goals;
        expect(
          restored.find(goal => goal.goalId === active.state.goalId)?.status,
        ).toBe('active');
        if (delivery === 'failure') {
          expect(parallel.state.promptFailures).toBe(1);
          await mapV2EventToHandlers(
            {...delayed, ...{created: Date.now(), id: 'event-3'}},
            deps,
          );
          expect(active.state.promptFailures).toBe(1);
          expect(active.state.stopReason).toBe('execution failure');
          return;
        }
        await mapV2EventToHandlers(stop(sessionID, 3), deps);
        expect(active.state.stopReason).toBe('execution interrupted');
      } finally {
        release.resolve();
        await hooks.dispose();
        await rm(directory, {recursive: true, force: true});
      }
    });
  }
}

test('admission does not forgive failed executions and suppressed success breaks the streak', async () => {
  const f = createIdleStateFixture({noProgressTurnsBeforePause: 20});
  const tick = capturePoller({...f.deps, idleGraceMs: 0, idleQuietMs: 0});
  const sessionID = f.session.sessionID;
  const bridge = {
    ctx: {},
    hooks: {...tick.hooks, runtime: f.runtime},
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    recentKickoffTexts: createRecentKickoffTextTracker(),
    locationDirectory: undefined,
    isStopped: () => false,
    stopSignal: new Promise<void>(() => {}),
  };
  const fail = async (n: number) => {
    const error = {message: 'Lost connection'};
    f.setMessages([
      idleAssistant('partial-' + n, 'Working on part ' + n, 100, {error}),
    ]);
    await mapV2EventToHandlers(
      {
        type: 'session.execution.failed',
        created: Date.now(),
        data: {sessionID, error},
      },
      bridge,
    );
    await tick();
    await tick();
  };
  try {
    await fail(1);
    await fail(2);
    expect(f.prompts).toHaveLength(2);
    expect(f.machine.state.promptFailures).toBe(2);
    bridge.idleStateBySession.set(sessionID, {
      turnSignature: 'done',
      ts: Date.now(),
    });
    expect(
      await mapV2EventToHandlers(
        {
          type: 'session.execution.succeeded',
          created: Date.now(),
          data: {sessionID},
        },
        bridge,
      ),
    ).toBe('suppressed');
    expect(f.machine.state.promptFailures).toBe(0);
    await fail(3);
    await fail(4);
    await fail(5);
    expect(f.prompts).toHaveLength(4);
    expect(f.machine.state.status).toBe('paused');
    expect(f.machine.state.stopReason).toBe('execution failure');
    expect(f.machine.state.promptFailures).toBe(3);
    expect(f.errors).toHaveLength(0);
  } finally {
    await tick.hooks.dispose?.();
  }
});

for (const phase of ['charge', 'pause']) {
  test(`execution failure cannot ${phase} a newer edit while persistence is pending`, async () => {
    const f = createIdleStateFixture({promptFailures: 2});
    const entered = deferred<void>(),
      release = deferred<void>();
    const callbacks = (
      f.machine as unknown as {callbacks: StateMachineCallbacks}
    ).callbacks;
    callbacks.onCommit = async () => {
      entered.resolve();
      await release.promise;
    };
    const created = Date.now();
    const fail = () =>
      mapV2EventToHandlers(
        {
          type: 'session.execution.failed',
          created,
          data: {
            sessionID: f.session.sessionID,
            error: {message: 'Lost connection'},
          },
        },
        {
          ctx: {},
          hooks: {...f.hooks, runtime: f.runtime},
          idleStateBySession: new Map(),
          lastObservedTurnBySession: new Map(),
          recentKickoffTexts: createRecentKickoffTextTracker(),
          locationDirectory: undefined,
          isStopped: () => false,
          stopSignal: new Promise<void>(() => {}),
        },
      );
    const pending =
      phase === 'charge'
        ? f.machine.mutate(() => {}, {
            source: 'idle-handler',
            detail: 'Pending bookkeeping',
            skipRevision: true,
          })
        : fail();
    await entered.promise;
    await waitFor(() => Date.now() > created, 'distinct edit time');
    const editing = handleCommand('edit New objective', f.session, 'goal');
    const delayed = phase === 'charge' ? fail() : undefined;
    release.resolve();
    const [, receipt] = await Promise.all([pending, editing, delayed]);
    expect(receipt).toContain('objective updated');
    expect(f.machine.state.condition).toBe('New objective');
    expect(f.machine.state.status).toBe('active');
    expect(f.machine.state.promptFailures).toBe(phase === 'charge' ? 2 : 3);
  });
}
