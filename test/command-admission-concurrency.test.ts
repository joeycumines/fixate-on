import {mapV2EventToHandlers} from '../src/plugin-v2-event-bridge.ts';
import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import type {StateMachineCallbacks} from '../src/state-machine.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {registerV2GoalCommandBridge} from '../src/plugin-v2-command-bridge.ts';
import {waitFor} from './wait-for.ts';
import {
  createRecentKickoffTextTracker,
  dispatchV2Kickoff,
} from '../src/plugin-v2-command.ts';
import type {PluginHooks} from '../src/hooks.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import type {V2CommandDraft, V2Context} from '../src/plugin-v2-helpers.ts';

type Hooks = PluginHooks & {runtime: RuntimeState; dispose(): Promise<void>};
type NativeCommand = NonNullable<
  Parameters<NonNullable<V2CommandDraft['add']>>[0]['execute']
>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return {promise, resolve};
}

async function nativeCommand(
  hooks: Hooks,
  admit: (input: unknown) => Promise<unknown>,
): Promise<NativeCommand> {
  let execute!: NativeCommand;
  await registerV2GoalCommandBridge({
    ctx: {
      session: {prompt: admit, synthetic: admit},
      command: {
        transform: async (edit: (draft: V2CommandDraft) => void) => {
          edit({
            add: entry => {
              execute = entry.execute!;
            },
          });
          return {dispose() {}};
        },
      },
    } as unknown as V2Context,
    hooks,
    pluginOptions: {},
    recentKickoffTexts: createRecentKickoffTextTracker(),
    disposers: [],
    publishOutput: async () => {},
  });
  return execute;
}

for (const contender of [
  ...[
    'inspect requirements',
    'add inspect requirements',
    'sequence inspect requirements; report findings',
    'edit inspect requirements',
  ].map(first => ({
    name: 'a later plain edit',
    first,
    command: 'edit revised requirements',
    late: true,
    attachments: false,
  })),
  {
    name: 'a concurrent attached resume',
    command: 'resume',
    late: false,
    attachments: true,
  },
  {
    name: 'a later attached resume',
    command: 'resume',
    late: true,
    attachments: true,
  },
  {
    name: 'a later attached edit',
    command: 'edit revised requirements',
    late: true,
    attachments: true,
  },
  {
    name: 'a later edit without attachments',
    command: 'edit revised requirements',
    late: true,
    attachments: false,
  },
  {
    name: 'a later goal-command tool edit',
    command: 'edit revised requirements',
    late: true,
    attachments: false,
    tool: true,
  },
]) {
  const first = 'first' in contender ? contender.first : 'resume';
  test(`${contender.name} cannot adopt inputs while "${first}" prepares its kickoff`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fixate-concurrent-resume-'));
    const sessionID = 'concurrent-resume';
    const persistEntered = deferred();
    const finishPersist = deferred();
    const finishAdmission = deferred();
    let genericPrompts = 0;
    const attachments: unknown[] = [];
    const admitted = deferred();
    const hooks = (await GoalsPlugin(
      {
        directory,
        client: {
          session: {
            messages: async () => [],
            promptAsync: async () => {
              genericPrompts++;
              return {};
            },
          },
        },
      },
      {
        stateRoot: join(directory, 'state'),
        persistState: true,
        idlePoller: false,
        childSessionJudge: false,
        registerAgents: false,
        minDelayMs: 0,
        kickoffDelayMs: 500000,
      },
    )) as Hooks;
    const runtime = hooks.runtime;
    const execute = await nativeCommand(hooks, async input => {
      attachments.push((input as {files: unknown[]}).files);
      admitted.resolve();
      await finishAdmission.promise;
      return {};
    });
    const originalPersist = SessionStateManager.prototype.persist;
    const commands: Promise<unknown>[] = [];
    const focused = () =>
      runtime.sessionGoals
        .get(sessionID)!
        .find(m => m.state.goalId === runtime.focusedGoalId.get(sessionID))!
        .snapshot();
    try {
      await runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'inspect requirements'},
        {skipKickoff: true},
      );
      await runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'pause'},
        {skipKickoff: true},
      );
      let hold = true;
      SessionStateManager.prototype.persist = async function (
        id,
        confirmation,
      ) {
        if (
          id === sessionID &&
          hold &&
          runtime.sessionGoals
            .get(id)
            ?.some(m => m.state.kickoffAdmissionPending)
        ) {
          hold = false;
          persistEntered.resolve();
          await finishPersist.promise;
        }
        return originalPersist.call(this, id, confirmation);
      };
      const run = (text: string, name: string, attachments: boolean) =>
        Promise.resolve(
          execute({
            sessionID,
            prompt: {
              text,
              ...(attachments ? {files: [{path: `${name}.txt`}]} : {}),
            },
            delivery: 'steer',
          }),
        ).then(
          () => ({ok: true, error: ''}),
          error => ({ok: false, error: String(error)}),
        );
      commands.push(run(first, 'first', true));
      if (contender.late) await persistEntered.promise;
      const second =
        'tool' in contender
          ? (
              hooks.tool!['goal-command'] as {
                execute: (
                  input: {subcommand: string},
                  context: {sessionID: string},
                ) => Promise<string>;
              }
            )
              .execute({subcommand: contender.command}, {sessionID})
              .then(text => ({
                ok: text.startsWith('Goal objective updated:'),
                error: text,
              }))
          : run(contender.command, 'second', contender.attachments);
      commands.push(second);
      await persistEntered.promise;
      const rejected = await Promise.race([
        second,
        admitted.promise.then(() => {
          throw new Error(
            'Contending command sent the wrong inputs before persistence finished',
          );
        }),
      ]);
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toContain(
        'previous kickoff admission is still in flight',
      );
      expect(focused().kickoffAdmissionPending).toBe(true);
      expect(runtime.promptInFlightSessions.has(sessionID)).toBe(true);
      await hooks.event!({
        type: 'session.idle',
        sessionID,
        id: 'while-resume-persisting',
      });
      expect(genericPrompts).toBe(0);
      expect(attachments).toHaveLength(0);
      const pendingGoal = focused();
      expect(pendingGoal.status).toBe('active');
      expect(pendingGoal.condition).toBe('inspect requirements');
      finishPersist.resolve();
      finishAdmission.resolve();
      const settled = await Promise.all(commands);
      expect(settled).toEqual([{ok: true, error: ''}, rejected]);
      expect(attachments).toEqual([[{path: 'first.txt'}]]);
      expect(focused().kickoffAdmissionPending).toBe(false);
    } finally {
      SessionStateManager.prototype.persist = originalPersist;
      finishPersist.resolve();
      finishAdmission.resolve();
      await Promise.all(commands);
      await hooks.dispose();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

for (const native of [false, true]) {
  test(`${native ? 'native' : 'legacy'} kickoff honors a stop during the prior goal checkpoint`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fixate-stop-replacement-'));
    const sessionID = `replacement-stop-${native}`;
    const checkpointReached = deferred();
    const releaseCheckpoint = deferred();
    const releaseInterrupt = deferred();
    let prompts = 0;
    const hooks = (await GoalsPlugin(
      {
        directory,
        client: {
          session: {
            messages: async () => [],
            promptAsync: async () => {
              prompts++;
              return {};
            },
            // A slow host interrupt must not delay recording or applying the stop.
            abort: async () => releaseInterrupt.promise,
          },
        },
      },
      {
        persistState: false,
        idlePoller: false,
        childSessionJudge: false,
        minDelayMs: 0,
        kickoffDelayMs: 500000,
        goalMessenger: async () => {},
      },
    )) as Hooks;
    const runtime = hooks.runtime;
    const execute = native
      ? await nativeCommand(hooks, async () => {
          prompts++;
          return {};
        })
      : null;
    const originalPersist = SessionStateManager.prototype.persist;
    let command: Promise<unknown> | undefined;
    try {
      await runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'original objective'},
        {skipKickoff: true},
      );
      const prior = runtime.sessionGoals.get(sessionID)![0];
      let held = false;
      SessionStateManager.prototype.persist = async function (id: string) {
        if (id === sessionID && !held) {
          held = true;
          checkpointReached.resolve();
          await releaseCheckpoint.promise;
        }
        return originalPersist.call(this, id);
      };
      command = execute
        ? Promise.resolve(
            execute({
              sessionID,
              prompt: {
                text: 'replacement objective',
                files: [{path: 'required.txt'}],
              },
            }),
          )
        : hooks['command.execute.before']!(
            {sessionID, command: 'goal', arguments: 'replacement objective'},
            {parts: []},
          );
      await checkpointReached.promise;
      expect(runtime.sessionGoals.get(sessionID)).toEqual([prior]);
      expect(prior.state.condition).toBe('original objective');
      await hooks['chat.message']!(
        {sessionID},
        {parts: [{type: 'text', text: 'stop'}]},
      );
      releaseCheckpoint.resolve();
      await command;
      const goal = runtime.sessionGoals.get(sessionID)![0].snapshot();
      expect(goal.condition).toBe('replacement objective');
      expect(goal.status).toBe('paused');
      expect(goal.stopReason).toBe('explicit pause');
      expect(runtime.hasKickoffTimer?.(sessionID, goal.goalId)).toBe(false);
      await hooks.event!({
        type: 'session.idle',
        sessionID,
        id: 'after-replacement-stop',
      });
      expect(prompts).toBe(0);
      expect(runtime.sessionGoals.get(sessionID)![0].snapshot().status).toBe(
        'paused',
      );
    } finally {
      SessionStateManager.prototype.persist = originalPersist;
      releaseCheckpoint.resolve();
      releaseInterrupt.resolve();
      await command;
      await hooks.dispose();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

test('an edit queued behind an attached orphan resume must not waive its preparing inputs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-orphan-review-'));
  const sessionID = 'orphan-preparation';
  const hooks = (await GoalsPlugin(
    {
      directory,
      client: {
        session: {messages: async () => [], promptAsync: async () => ({})},
      },
    },
    {
      stateRoot: join(directory, 'state'),
      persistState: true,
      idlePoller: false,
      childSessionJudge: false,
      registerAgents: false,
      minDelayMs: 0,
      kickoffDelayMs: 500000,
    },
  )) as Hooks;
  const runtime = hooks.runtime;
  let attachmentPrompts = 0;
  const execute = await nativeCommand(hooks, async () => {
    attachmentPrompts++;
    return {};
  });
  const holdEntered = deferred();
  const holdRelease = deferred();
  const resumeQueued = deferred();
  const editQueued = deferred();
  let holding: Promise<unknown> | undefined;
  let resume: Promise<unknown> | undefined;
  let edit: Promise<string> | undefined;
  try {
    await runtime.executeSlashCommand!(
      {sessionID, command: 'goal', arguments: 'original objective'},
      {skipKickoff: true, hasAttachments: true},
    );
    const machine = runtime.sessionGoals.get(sessionID)![0];
    expect(machine.state.status).toBe('active');
    expect(machine.state.kickoffAdmissionPending).toBe(true);
    expect(runtime.pendingKickoffDispatch?.get(sessionID)?.size ?? 0).toBe(0);
    const callbacks = (machine as unknown as {callbacks: StateMachineCallbacks})
      .callbacks;
    const commit = callbacks.onCommit!;
    callbacks.onCommit = async (...args) => {
      if (args[1].detail === 'Hold the machine for queued commands') {
        holdEntered.resolve();
        await holdRelease.promise;
      }
      return commit(...args);
    };
    holding = machine.mutate(() => {}, {
      source: 'idle-handler',
      detail: 'Hold the machine for queued commands',
    });
    await holdEntered.promise;
    const actualResume = machine.resume.bind(machine);
    machine.resume = (...args) => {
      const result = actualResume(...args);
      resumeQueued.resolve();
      return result;
    };
    const actualMutate = machine.mutate.bind(machine);
    machine.mutate = (...args) => {
      const result = actualMutate(...args);
      if (args[1].detail === 'User edited the goal objective')
        editQueued.resolve();
      return result;
    };
    resume = Promise.resolve(
      execute({
        sessionID,
        prompt: {text: 'resume', files: [{path: 'needed.txt'}]},
        delivery: 'steer',
      }),
    ).then(
      () => ({ok: true}),
      error => ({ok: false, error: String(error)}),
    );
    await resumeQueued.promise;
    edit = (
      hooks.tool!['goal-command'] as {
        execute: (
          input: {subcommand: string},
          context: {sessionID: string},
        ) => Promise<string>;
      }
    ).execute({subcommand: 'edit replacement objective'}, {sessionID});
    await editQueued.promise;
    holdRelease.resolve();
    const [resumed, edited] = await Promise.all([resume, edit]);
    expect(resumed).toEqual({ok: true});
    expect(edited).toContain(
      'Failed to edit goal: goal changed before the mutation',
    );
    expect(machine.state.condition).toBe('original objective');
    expect(attachmentPrompts).toBe(1);
    expect(machine.snapshot().status).toBe('active');
    expect(machine.snapshot().kickoffAdmissionPending).toBe(false);
  } finally {
    holdRelease.resolve();
    await Promise.allSettled([holding, resume, edit]);
    await hooks.dispose();
    rmSync(directory, {recursive: true, force: true});
  }
});

for (const phase of ['checkpoint', 'append', 'report', 'timer'] as const) {
  for (const fail of phase === 'report' || phase === 'timer'
    ? [true]
    : [true, false]) {
    test(`replace under ${phase} with ${fail ? 'rollback' : 'success'} retains inputs for the surviving run`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'replace-attachment-'));
      const sessionID = 'replace-attach';
      const hooks = (await GoalsPlugin(
        {
          directory,
          client: {
            session: {messages: async () => [], promptAsync: async () => ({})},
          },
        },
        {
          stateRoot: join(directory, 'state'),
          idlePoller: false,
          childSessionJudge: false,
          kickoffDelayMs: phase === 'timer' ? 0 : 500000,
          minDelayMs: 0,
          registerAgents: false,
        },
      )) as Hooks;
      const runtime = hooks.runtime;
      const admitted: unknown[] = [];
      // Control the initial wakeup only. The runtime owns any later busy deferral.
      const schedule = runtime.scheduleKickoff! as (
        s: string,
        g: string,
        r: string,
        delay: number,
      ) => void;
      if (phase === 'timer')
        runtime.scheduleKickoff = (s, g, r) => schedule(s, g, r, 500000);
      let refuse = true;
      const admit = async (input: unknown) => {
        if (refuse) {
          refuse = false;
          throw new Error('Original submission rejected');
        }
        admitted.push((input as {files: unknown[]}).files);
        return {};
      };
      const execute = await nativeCommand(hooks, admit);
      runtime.retryPendingKickoffDispatch = (
        sid,
        dispatch,
        assertActive,
        assertIdle,
      ) =>
        dispatchV2Kickoff({
          session: {prompt: admit, synthetic: admit},
          sessionID: sid,
          dispatch: dispatch as Parameters<
            typeof dispatchV2Kickoff
          >[0]['dispatch'],
          assertActive: () => {
            assertActive();
            assertIdle();
          },
        });
      const command = (text: string, path?: string) =>
        Promise.resolve(
          execute({
            sessionID,
            prompt: {text, ...(path ? {files: [{path}]} : {})},
            delivery: 'steer',
          }),
        );
      const held = deferred(),
        release = deferred();
      const persist = SessionStateManager.prototype.persist;
      const write = SessionStateManager.prototype.writeWalEntry;
      let change: Promise<unknown> | undefined,
        interrupt: Promise<unknown> | undefined;
      try {
        await expect(command('Gather', 'prior.txt')).rejects.toThrow(
          'Original submission rejected',
        );
        const old = runtime.sessionGoals.get(sessionID)![0];
        expect(old.state.kickoffAdmissionPending).toBe(true);
        let observed = false;
        SessionStateManager.prototype.persist = async function (id, ...args) {
          if (!observed && phase === 'checkpoint' && id === sessionID) {
            observed = true;
            held.resolve();
            await release.promise;
          }
          return persist.call(this, id, ...args);
        };
        SessionStateManager.prototype.writeWalEntry = async function (
          state,
          kind,
          transition,
          removed,
        ) {
          if (
            state.sessionID === sessionID &&
            state.condition === 'Revise' &&
            transition.source === 'create_goal'
          ) {
            if (phase !== 'checkpoint') {
              held.resolve();
              await release.promise;
            }
            if (fail) throw new Error('Controlled failure');
          }
          return write.call(this, state, kind, transition, removed);
        };
        const request = command('Revise', 'new.txt').then(
          () => '',
          e => String(e),
        );
        change = request;
        await Promise.race([
          held.promise,
          request.then(e => {
            throw new Error('Did not reach barrier ' + e);
          }),
        ]);
        if (phase === 'report') await command('status');
        else if (phase === 'timer') {
          // Fire the real retained callback inside the blocked append.
          schedule(sessionID, old.state.goalId, old.state.runId, 0);
          // Queue behind the zero-delay timer, without guessing how long the retry takes.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
        } else {
          interrupt = mapV2EventToHandlers(
            {
              type: 'session.execution.interrupted',
              created: Date.now(),
              data: {sessionID, reason: 'user'},
            },
            {
              ctx: {},
              hooks,
              idleStateBySession: new Map(),
              lastObservedTurnBySession: new Map(),
              recentKickoffTexts: createRecentKickoffTextTracker(),
              locationDirectory: undefined,
              isStopped: () => false,
              stopSignal: new Promise(() => {}),
            },
          );
        }
        expect(admitted).toHaveLength(0);
        release.resolve();
        await Promise.all([request, interrupt]);
        SessionStateManager.prototype.persist = persist;
        SessionStateManager.prototype.writeWalEntry = write;
        const [live] = runtime.sessionGoals.get(sessionID)!;
        expect(live === old).toBe(fail);
        if (fail) expect(await request).toContain('Controlled failure');
        else expect(await request).toBe('');
        if (phase !== 'report' && phase !== 'timer') {
          expect(live.state.status).toBe('paused');
          expect(live.state.stopReason).toBe('execution interrupted');
          expect(admitted).toHaveLength(0);
        }
        if (phase === 'timer') {
          await waitFor(
            () => admitted.length === 1 && !live.state.kickoffAdmissionPending,
            'automatic admission of original attachment after rollback',
          );
        } else await command('resume');
        expect(admitted).toEqual([[{path: fail ? 'prior.txt' : 'new.txt'}]]);
        expect(live.state.kickoffAdmissionPending).toBe(false);
      } finally {
        release.resolve();
        SessionStateManager.prototype.persist = persist;
        SessionStateManager.prototype.writeWalEntry = write;
        await Promise.allSettled([change, interrupt]);
        await hooks.dispose();
        rmSync(directory, {recursive: true, force: true});
      }
    });
  }
}
