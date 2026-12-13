import {expect, test} from 'bun:test';
import {mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import entry, {GoalsPlugin} from '../src/plugin.ts';
import {createGoalState} from '../src/state-machine.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {ensureSessionDir, sessionStatePaths} from '../src/session-paths.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {
  readWalEntries,
  recoverState,
  writeStateFile,
} from '../src/persistence-wal.ts';
import {captureTimeout} from './controlled-timeout.ts';
import {deferred} from './wait-for.ts';

test('native v1 activity invalidates idle permission and failed status reads never grant it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fixate-v1-status-'));
  let readStatus: () => Promise<unknown> = async () => ({data: {}});
  const hooks = await GoalsPlugin(
    {directory, client: {session: {status: () => readStatus()}}},
    {persistState: false, idlePoller: false, childSessionJudge: false},
  );
  const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
  try {
    const sid = 'session-status';
    const initial = await runtime.prepareSessionIdle!(sid);
    expect(initial?.()).toBe(true);
    await hooks.event({
      event: {
        type: 'session.status',
        properties: {sessionID: sid, status: {type: 'busy'}},
      },
    });
    expect(initial?.()).toBe(false);
    expect(await runtime.prepareSessionIdle!(sid)).toBeUndefined();
    await hooks.event({
      type: 'session.status',
      properties: {sessionID: sid, status: {type: 'idle'}},
    });
    const idle = await runtime.prepareSessionIdle!(sid);
    expect(idle?.()).toBe(true);
    await hooks['chat.params']!({sessionID: sid});
    expect(idle?.()).toBe(false);

    await hooks.event(null as never);
    await hooks.event({event: null} as never);
    await hooks['chat.params']!(undefined as never);

    for (const response of [
      {data: {}, error: {message: 'Conflicting response'}},
      {data: {unrelated: null}},
      {data: {[sid]: {type: 'busy'}}},
      {data: {[sid]: {type: 'retry'}}},
      {data: undefined, error: {message: 'Read failed'}},
      {data: null},
      {data: []},
      {data: new Map()},
      {data: new Date()},
      null,
    ]) {
      readStatus = async () => response;
      expect(await runtime.prepareSessionIdle!(sid)).toBeUndefined();
    }
    readStatus = async () => {
      throw new Error('Status unavailable');
    };
    expect(await runtime.prepareSessionIdle!(sid)).toBeUndefined();

    const reading = deferred<void>();
    const response = deferred<unknown>();
    readStatus = () => {
      reading.resolve();
      return response.promise;
    };
    const pending = runtime.prepareSessionIdle!(sid);
    await reading.promise;
    await hooks['chat.params']!({sessionID: sid});
    response.resolve({data: {}});
    expect(await pending).toBeUndefined();
  } finally {
    await hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const {name, factory, wrapped, idleType} of [
  {
    name: 'default server with native event envelopes',
    factory: entry.server,
    wrapped: true,
    idleType: 'session.status',
  },
  {
    name: 'named factory with native event envelopes',
    factory: GoalsPlugin,
    wrapped: true,
    idleType: 'session.idle',
  },
  {
    name: 'named factory with normalized embedded events',
    factory: GoalsPlugin,
    wrapped: false,
    idleType: 'session.idle',
  },
]) {
  test(`${name} restores on idle and parks on a host error`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixate-v1-events-'));
    const stateRoot = join(directory, 'state');
    const sessionID = `v1-event-${wrapped ? 'wrapped' : 'flat'}-${idleType.replace('.', '-')}`;
    let hooks: Awaited<ReturnType<typeof factory>> | undefined;
    try {
      const goal = createGoalState(sessionID, 'Continue the restored work', {
        maxTurns: 0,
        maxTokens: 0,
        maxDurationMs: 0,
        minDelayMs: 0,
      });
      goal.recoveryTurns = 7;
      goal.unchangedResults = 2;
      goal.lastCandidate = 'earlier candidate';
      goal.lastFingerprint = 'earlier fingerprint';
      await ensureSessionDir(stateRoot, sessionID);
      const paths = sessionStatePaths(stateRoot, sessionID);
      await writeStateFile(paths.statePath, [goal], [], []);
      hooks = await factory(
        {
          directory,
          client: {
            session: {
              messages: async () => ({data: []}),
              promptAsync: async () => ({}),
            },
          },
        },
        {
          stateRoot,
          idlePoller: false,
          registerAgents: false,
          childSessionJudge: false,
          goalMessenger: async () => {},
        },
      );
      const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
      const machine = runtime.sessionGoals.get(sessionID)![0];
      expect(machine.state.status).toBe('paused');
      expect(machine.state.stopReason).toBe('recovery');
      // Reading status establishes that the restored session is in live use.
      await hooks['command.execute.before']!(
        {command: 'goal', sessionID, arguments: 'status'},
        {parts: []},
      );
      const idle = {
        id: 'host-idle-before-error',
        type: idleType,
        properties: {
          sessionID,
          ...(idleType === 'session.status' ? {status: {type: 'idle'}} : {}),
        },
      };
      await hooks.event!(wrapped ? {event: idle} : idle);
      expect(machine.state.status).toBe('active');
      expect(machine.state.stopReason).toBe('');
      expect(machine.state.recoveryTurns).toBe(7);
      expect(machine.state.unchangedResults).toBe(2);
      expect(machine.state.lastCandidate).toBe('earlier candidate');
      expect(machine.state.lastFingerprint).toBe('earlier fingerprint');
      const terminal = {
        id: 'host-error',
        type: 'session.error',
        properties: {
          sessionID,
          error: {name: 'MessageAbortedError', data: {message: 'Aborted'}},
        },
      };
      await hooks.event!(wrapped ? {event: terminal} : terminal);
      expect(machine.state.status).toBe('paused');
      expect(machine.state.stopReason).toBe('session error');
      const afterError = {...idle, id: 'host-idle-after-error'};
      await hooks.event!(wrapped ? {event: afterError} : afterError);
      expect(machine.state.status).toBe('paused');
      expect(machine.state.stopReason).toBe('session error');
      const ledger = await readWalEntries(paths.ledgerPath);
      expect(
        ledger.some(
          item =>
            item.transition.fromStatus === 'paused' &&
            item.transition.toStatus === 'active' &&
            item.transition.source === 'idle-handler',
        ),
      ).toBe(true);
      expect(
        ledger.some(
          item =>
            item.transition.toStatus === 'paused' &&
            item.transition.stopReason === 'session error',
        ),
      ).toBe(true);
    } finally {
      await hooks?.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('the kickoff timer respects v1 activity even before an assistant has visible output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fixate-v1-busy-kickoff-'));
  const sent: string[] = [];
  const witness = deferred<void>();
  let reads = 0;
  const hooks = await entry.server(
    {
      directory,
      client: {
        session: {
          status: async () => ({
            data: {busy: {type: 'busy'}, retry: {type: 'retry'}},
          }),
          messages: async ({sessionID}: {sessionID: string}) => {
            if (sessionID === 'starts-during-read' && ++reads === 2)
              await hooks.event({
                event: {
                  type: 'session.status',
                  properties: {sessionID, status: {type: 'busy'}},
                },
              });
            return {data: []};
          },
          promptAsync: async ({sessionID}: {sessionID: string}) => {
            sent.push(sessionID);
            if (sessionID === 'quiet') witness.resolve();
            return {};
          },
        },
      },
    },
    {
      sdkShape: 'flat',
      persistState: false,
      idlePoller: false,
      childSessionJudge: false,
      kickoffDelayMs: 1,
    },
  );
  try {
    for (const sessionID of ['busy', 'retry', 'starts-during-read', 'quiet']) {
      await hooks['command.execute.before']!(
        {sessionID, command: 'goal', arguments: 'Check the partial transcript'},
        {parts: []},
      );
    }
    await witness.promise;
    expect(reads).toBe(2);
    expect(sent).toEqual(['quiet']);
  } finally {
    await hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

async function nativeSession(persistState = false, messages: unknown[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'fixate-v1-turn-'));
  const stateRoot = join(directory, 'state');
  const sessionID = 'v1-turn';
  const sent: unknown[] = [];
  const hooks = await entry.server(
    {
      directory,
      client: {
        session: {
          status: async () => ({data: {}}),
          messages: async () => ({data: messages}),
          promptAsync: async (input: unknown) => {
            sent.push(input);
            return {};
          },
        },
      },
    },
    {
      persistState,
      stateRoot,
      idlePoller: false,
      childSessionJudge: false,
      kickoffDelayMs: 60000,
    },
  );
  const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
  const command = async (args: string, parts: unknown[] = []) =>
    hooks['command.execute.before']!(
      {command: 'goal', sessionID, arguments: args},
      {parts},
    );
  const emit = (type: string, fields: Record<string, unknown> = {}) =>
    hooks.event({event: {type, properties: {sessionID, ...fields}}});
  const cleanup = async () => {
    await hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  };
  return {hooks, sessionID, command, emit, sent, runtime, cleanup, stateRoot};
}

for (const [command, objectives] of [
  ['add Check the invoice', ['Check the invoice']],
  ['sequence Inspect changes; Test totals', ['Inspect changes', 'Test totals']],
] as const) {
  test(`a Home composer with a cold catalog submits ${command} exactly once`, async () => {
    const {hooks, sessionID, runtime, cleanup} = await nativeSession();
    const message = {id: 'msg_first', sessionID, role: 'user'};
    const context = {
      type: 'text',
      synthetic: true,
      text: '/goal add From editor',
    };
    const part = {
      type: 'text',
      id: 'prt_first',
      messageID: message.id,
      sessionID,
      text: '/goal ' + command,
    };
    const deliver = (parts: unknown[]) =>
      hooks['chat.message']!({sessionID}, {message, parts});
    try {
      await deliver([context]);
      await deliver([{...part, ignored: true}]);
      const other = sessionID + '-other';
      await hooks['chat.message']!(
        {sessionID: other},
        {
          message: {...message, sessionID: other},
          parts: [{...part, sessionID: other, text: '/other ' + command}],
        },
      );
      expect(runtime.userInterventions.get(other)?.text).toBe(
        '/other ' + command,
      );
      expect(runtime.sessionGoals.has(other)).toBe(false);
      expect(runtime.sessionGoals.get(sessionID)).toBeUndefined();
      const parts = [context, part];
      await deliver(parts);
      expect(parts[0].text).toBe('/goal add From editor');
      expect(parts[1]).toMatchObject({
        id: 'prt_first',
        sessionID,
        messageID: message.id,
      });
      expect(part.text.split('\n')[0]).toEndWith(
        '/goal ' + command.split(' ')[0],
      );
      expect(runtime.userInterventions.has(sessionID)).toBe(false);
      await deliver(parts);
      await deliver([{...part, text: '/goal sequence Wrong; Target'}]);
      expect(
        runtime.sessionGoals.get(sessionID)?.map(m => m.state.condition),
      ).toEqual([...objectives]);
    } finally {
      await cleanup();
    }
  });
}

test('the native host sees the receipt and goal through its retained arrays, including compaction', async () => {
  const {hooks, sessionID, command, cleanup} = await nativeSession();
  try {
    const attachment = {
      type: 'file',
      url: 'file:///project/notes.txt',
      mime: 'text/plain',
    };
    const parts: unknown[] = [
      {type: 'text', text: 'Command template'},
      attachment,
    ];
    await command('Reconcile the timetable', parts);
    expect(parts).toHaveLength(2);
    expect((parts[0] as {text: string}).text.split('\n')[0]).toEndWith(
      ' /goal',
    );
    expect((parts[0] as {text: string}).text).toContain(
      'New active goal: Reconcile the timetable',
    );
    expect(parts[1]).toEqual(attachment);
    const system = ['Host instructions'];
    for (let i = 0; i < 2; i++)
      await hooks['experimental.chat.system.transform']!({sessionID}, {system});
    expect(system).toHaveLength(2);
    expect(system.join('\n')).toContain('Reconcile the timetable');
    expect(system).toContain('Host instructions');
    const context = ['Previous memory'];
    await hooks['experimental.session.compacting']!({sessionID}, {context});
    expect(context).toHaveLength(2);
    expect(context[0]).toBe('Previous memory');
    expect(context[1]).toContain('Reconcile the timetable');
    await command('status', parts);
    expect((parts[0] as {text: string}).text.split('\n')[0]).toEndWith(
      ' /goal status',
    );
  } finally {
    await cleanup();
  }
});

for (const result of [
  'compacted',
  'terminal',
  'replaced',
  'unrelated error',
] as const) {
  test(`1.x context overflow followed by ${result}`, async () => {
    const {hooks, sessionID, command, emit, runtime, sent, cleanup} =
      await nativeSession();
    try {
      await command('Finish the pending stage');
      const original = runtime.sessionGoals.get(sessionID)![0];
      await emit('session.status', {status: {type: 'busy'}});
      await emit('session.error', {
        error: {name: 'ContextOverflowError', data: {message: 'Too long'}},
      });
      if (result === 'compacted') {
        await emit('session.compacted');
        await hooks['chat.params']!({sessionID, agent: 'build'});
        expect(original.state.status).toBe('active');
        expect(
          original.state.history.some(e => e.detail.includes('session error')),
        ).toBe(false);
      } else {
        if (result === 'replaced') await command('A different stage');
        if (result === 'unrelated error')
          await emit('session.error', {error: {name: 'APIError'}});
        await emit('session.status', {status: {type: 'idle'}});
        await emit('session.idle');
        if (result === 'replaced') {
          const replacement = runtime.sessionGoals.get(sessionID)![0];
          expect(replacement).not.toBe(original);
          expect(replacement.state.status).toBe('active');
        } else {
          expect(original.state.stopReason).toBe('session error');
          expect(original.state.status).toBe('paused');
          expect(sent).toHaveLength(0);
        }
      }
    } finally {
      await cleanup();
    }
  });
}

for (const instruction of ['stop', 'also check the timetable']) {
  test(`native attachment diagnostics retain only human steering: ${instruction}`, async () => {
    const {hooks, sessionID, command, emit, runtime, cleanup} =
      await nativeSession();
    try {
      await command('Finish the pending stage');
      await emit('session.error', {
        error: {name: 'UnknownError', data: {message: 'Missing file'}},
      });
      await hooks['chat.message']!(
        {sessionID, messageID: 'input'},
        {
          parts: [
            {type: 'text', text: instruction},
            {
              type: 'text',
              synthetic: true,
              text: 'Read tool failed to read notes with the following error: Missing file',
            },
            {type: 'text', synthetic: true, text: 'stop'},
          ],
        },
      );
      expect(runtime.userInterventions.get(sessionID)?.text).toBe(instruction);
      const goal = runtime.sessionGoals.get(sessionID)![0];
      expect(goal.state.status).toBe(
        instruction === 'stop' ? 'paused' : 'active',
      );
      expect(goal.state.stopReason).toBe(
        instruction === 'stop' ? 'explicit pause' : '',
      );
      await emit('session.idle');
      expect(goal.state.stopReason).toBe(
        instruction === 'stop' ? 'explicit pause' : '',
      );
    } finally {
      await cleanup();
    }
  });
}

test('a fresh v1 chat pause following native pause and resume stops the goal', async () => {
  const {hooks, sessionID, command, runtime, cleanup} = await nativeSession();
  try {
    for (const text of ['Finish the pending stage', 'pause', 'resume']) {
      const parts: unknown[] = [{type: 'text', text}];
      await command(text, parts);
      await hooks['chat.message']!(
        {sessionID},
        {message: {id: 'cmd-' + text}, parts},
      );
      expect(runtime.userInterventions.has(sessionID)).toBe(false);
    }
    const machine = runtime.sessionGoals.get(sessionID)![0];
    expect(machine.state.status).toBe('active');
    await hooks['chat.message']!(
      {sessionID},
      {message: {id: 'manual-stop'}, parts: [{type: 'text', text: 'pause'}]},
    );
    expect(machine.state.stopReason).toBe('explicit pause');
    expect(machine.state.status).toBe('paused');
  } finally {
    await cleanup();
  }
});

test('a failed v1 creation still delivers its command error through the host turn', async () => {
  const {hooks, sessionID, runtime, command, cleanup, stateRoot} =
    await nativeSession(true);
  try {
    await command('Prior work');
    await command('pause');
    const {ledgerPath} = sessionStatePaths(stateRoot, sessionID);
    await rename(ledgerPath, ledgerPath + '.prior');
    await mkdir(ledgerPath);
    const parts: {type: string; text: string}[] = [
      {type: 'text', text: 'command template'},
    ];
    await command('add New work', parts);
    expect(parts[0].text).toContain('creation failed');
    await hooks['chat.message']!(
      {sessionID},
      {message: {id: 'failed-add'}, parts},
    );
    await hooks['chat.params']!({sessionID, agent: 'build'});
    expect(runtime.userInterventions.has(sessionID)).toBe(false);
    const machines = runtime.sessionGoals.get(sessionID)!;
    expect(machines).toHaveLength(1);
    expect(machines[0].state.status).toBe('paused');
    expect(machines[0].state.condition).toBe('Prior work');
  } finally {
    await cleanup();
  }
});

for (const activation of [
  'resume',
  'edit Revised plan',
  'resume while active',
]) {
  test(`the v1 transcript cannot restore an older intervention after ${activation}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixate-reactivation-'));
    const sessionID = 'transcript';
    const sent: unknown[] = [];
    const messages: unknown[] = [];
    const start = () =>
      GoalsPlugin(
        {
          directory,
          client: {
            session: {
              status: async () => ({data: {}}),
              messages: async () => ({data: messages}),
              promptAsync: async (input: unknown) => {
                sent.push(input);
                return {};
              },
            },
          },
        },
        {
          sdkShape: 'flat',
          stateRoot: directory,
          idlePoller: false,
          childSessionJudge: false,
          languageTriage: false,
          kickoffDelayMs: 60000,
          minDelayMs: 0,
        },
      );
    let hooks = await start();
    const runtime = () =>
      (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
    const command = (args: string, userCommandStartedAt: number) =>
      runtime().executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true, userCommandStartedAt},
      );
    const machine = () => runtime().sessionGoals.get(sessionID)![0];
    const idle = () =>
      hooks.event({event: {type: 'session.idle', properties: {sessionID}}});
    const created = Date.now() - 10;
    const stop = {
      info: {id: 'operator', sessionID, role: 'user', time: {created}},
      parts: [{type: 'text', text: 'stop'}],
    };
    try {
      expect((await command('First goal', created - 1)).ok).toBe(true);
      messages.push(stop);
      if (activation !== 'resume while active') {
        await hooks['chat.message']!({sessionID, messageID: stop.info.id}, {
          message: stop.info,
          parts: stop.parts,
        } as never);
        expect(machine().state.status).toBe('paused');
      }
      expect(
        (
          await command(
            activation === 'resume while active' ? 'resume' : activation,
            created + 1,
          )
        ).ok,
      ).toBe(true);
      if (activation === 'resume while active') {
        // Reload before any idle accounting can checkpoint the new boundary.
        await hooks.dispose?.();
        hooks = await start();
      }
      expect(machine().acceptsHostInput(created)).toBe(false);
      await idle();
      expect(machine().state.status).toBe('active');
      expect(sent).toHaveLength(1);
      await hooks.dispose?.();
      hooks = await start();
      expect(machine().acceptsHostInput(created)).toBe(false);
      await idle();
      expect(machine().state.status).toBe('active');
      messages.push({
        ...stop,
        info: {...stop.info, id: 'new-stop', time: {created: created + 2}},
      });
      await idle();
      expect(machine().state.stopReason).toBe('explicit pause');
    } finally {
      await hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const text of ['stop', 'What are the remaining stages?']) {
  test(`an older v1 input read across an active resume cannot interrupt it: ${text}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'fixate-in-flight-'));
    const sessionID = 'transcript';
    const sent: unknown[] = [];
    const held = deferred<void>(),
      release = deferred<void>();
    const created = Date.now() - 10;
    const message = {
      info: {id: 'older', sessionID, role: 'user', time: {created}},
      parts: [{type: 'text', text}],
    };
    let reading = false;
    const hooks = await GoalsPlugin(
      {
        directory,
        client: {
          session: {
            status: async () => ({data: {}}),
            messages: async () => {
              if (!reading) return {data: []};
              held.resolve();
              await release.promise;
              return {data: [message]};
            },
            promptAsync: async (input: unknown) => {
              sent.push(input);
              return {};
            },
          },
        },
      },
      {
        sdkShape: 'flat',
        stateRoot: directory,
        idlePoller: false,
        childSessionJudge: false,
        languageTriage: false,
        kickoffDelayMs: 60000,
        minDelayMs: 0,
      },
    );
    const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
    const command = (args: string, userCommandStartedAt: number) =>
      runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true, userCommandStartedAt},
      );
    try {
      expect((await command('First goal', created - 1)).ok).toBe(true);
      reading = true;
      const idle = hooks.event({
        event: {type: 'session.idle', properties: {sessionID}},
      });
      await held.promise;
      expect((await command('resume', created + 1)).ok).toBe(true);
      release.resolve();
      await idle;
      const machine = runtime.sessionGoals.get(sessionID)![0];
      expect(machine.state.status).toBe('active');
      expect(runtime.userInterventions.get(sessionID)?.pending).not.toBe(true);
      expect(sent).toHaveLength(1);
      if (text === 'stop') {
        await hooks['chat.message']!({sessionID, messageID: message.info.id}, {
          message: message.info,
          parts: message.parts,
        } as never);
        expect(machine.state.status).toBe('active');
      }
    } finally {
      release.resolve();
      await hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const name of ['MessageAbortedError', 'APIError']) {
  test(`1.x ${name} during replacement targets the right execution`, async () => {
    const {runtime, sessionID, emit, sent, stateRoot, cleanup} =
      await nativeSession(true);
    const command = (args: string) =>
      runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true},
      );
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    let replacement: Promise<unknown> | undefined;
    try {
      await command('Original');
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.sessionID === sessionID &&
          snapshot.condition === 'Revise' &&
          transition.source === 'create_goal'
        ) {
          held.resolve();
          await release.promise;
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const ordered = command('sequence Revise; Test');
      replacement = ordered;
      await Promise.race([
        held.promise,
        ordered.then(() => {
          throw Error('Missed sequence write');
        }),
      ]);
      const error = emit('session.error', {
        error: {name, data: {message: 'Aborted'}},
      });
      release.resolve();
      const [result] = await Promise.all([ordered, error]);
      const aborted = name === 'MessageAbortedError';
      expect(result.ok).toBe(true);
      expect(result.enteredActive).toBe(!aborted);
      await emit('session.idle');
      const {statePath, ledgerPath} = sessionStatePaths(stateRoot, sessionID);
      const {goals} = await recoverState(statePath, ledgerPath);
      expect(
        goals.map(g => [g.condition, g.status, g.stopReason, g.turnCount]),
      ).toEqual([
        [
          'Revise',
          aborted ? 'paused' : 'active',
          aborted ? 'execution interrupted' : '',
          aborted ? 0 : 1,
        ],
        ['Test', 'paused', 'queued', 0],
      ]);
      expect(sent).toHaveLength(aborted ? 0 : 1);
      if (aborted) {
        expect((await command('resume')).enteredActive).toBe(true);
        await emit('session.idle');
        expect(sent).toHaveLength(1);
      }
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await replacement?.catch(() => {});
      await cleanup();
    }
  });
}

for (const older of [true, false]) {
  test(`1.x ordinary input delivered during resume (created earlier: ${older})`, async () => {
    const {runtime, hooks, sessionID, emit, sent, cleanup} =
      await nativeSession(true);
    const created = Date.now();
    const command = (args: string, userCommandStartedAt: number) =>
      runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true, userCommandStartedAt},
      );
    try {
      await command('Original', created - 1);
      const resume = command('resume', older ? created + 1 : created);
      const input = hooks['chat.message']!({sessionID, messageID: 'question'}, {
        message: {id: 'question', role: 'user', sessionID, time: {created}},
        parts: [{type: 'text', text: 'What remains?'}],
      } as never);
      expect(runtime.userInterventions.get(sessionID)?.pending).toBe(true);
      const [result] = await Promise.all([resume, input]);
      expect(result.ok).toBe(true);
      await emit('session.idle');
      expect(runtime.sessionGoals.get(sessionID)![0].state.status).toBe(
        'active',
      );
      expect(runtime.userInterventions.get(sessionID)?.pending).toBe(!older);
      expect(sent).toHaveLength(older ? 1 : 0);
    } finally {
      await cleanup();
    }
  });
}

for (const delayedHook of [true, false]) {
  test(`an older sibling's unanswered turn stays local on idle (late chat hook: ${delayedHook})`, async () => {
    const messages: unknown[] = [];
    const {hooks, runtime, sessionID, emit, sent, cleanup} =
      await nativeSession(true, messages);
    const command = (args: string, userCommandStartedAt: number) =>
      runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipKickoff: true, skipReplayRecord: true, userCommandStartedAt},
      );
    const created = Date.now() - 20;
    const input = {
      info: {role: 'user', sessionID, id: 'question', time: {created}},
      parts: [{type: 'text', text: 'What remains?'}],
    };
    try {
      await command('Western schedule', created - 2);
      await command('add Eastern calculation', created - 1);
      expect((await command('resume', created + 1)).ok).toBe(true);
      messages.push(input);
      if (delayedHook)
        await hooks['chat.message']!({sessionID, messageID: input.info.id}, {
          message: input.info,
          parts: input.parts,
        } as never);
      await emit('session.idle');
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0])).toContain('Eastern calculation');
      const [west, east] = runtime.sessionGoals.get(sessionID)!;
      expect([west.state.turnCount, east.state.turnCount]).toEqual([0, 1]);
      expect(runtime.userInterventions.get(sessionID)?.pending).not.toBe(true);
      // Transcript fallback for a subsequent human turn must now hold both.
      messages.push({
        ...input,
        info: {...input.info, id: 'next', time: {created: created + 2}},
      });
      await emit('session.idle');
      expect(sent).toHaveLength(1);
      expect(runtime.userInterventions.get(sessionID)).toMatchObject({
        pending: true,
        messageID: 'next',
        eventCreatedAt: created + 2,
      });
    } finally {
      await cleanup();
    }
  });
}

test('1.x first response ending before the kickoff deadline leaves its limit decision to idle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'first-turn-idle-'));
  const timeout = captureTimeout(4529);
  const release = deferred<void>(),
    reading = deferred<void>(),
    witness = deferred<void>();
  const sent: {sessionID: string; parts: {text: string}[]}[] = [];
  const sessionID = 'first-turn';
  const answer = {
    info: {
      sessionID,
      id: 'first-answer',
      role: 'assistant',
      finish: 'stop',
      tokens: {input: 300, output: 60},
      time: {created: Date.now(), completed: Date.now()},
    },
    parts: [{type: 'text', text: 'Inventory in progress.'}],
  };
  const hooks = await entry.server(
    {
      directory,
      client: {
        session: {
          status: async () => ({data: {}}),
          messages: async (input: {sessionID: string; limit: number}) => {
            if (input.sessionID !== sessionID) return {data: []};
            if (input.limit !== 5) {
              reading.resolve();
              await release.promise;
            }
            // The asynchronous baseline already includes the first answer.
            return {data: [answer]};
          },
          promptAsync: async (input: (typeof sent)[number]) => {
            sent.push(input);
            if (input.sessionID === 'silent') witness.resolve();
            return {};
          },
        },
      },
    },
    {
      sdkShape: 'flat',
      persistState: false,
      idlePoller: false,
      childSessionJudge: false,
      languageTriage: false,
      minDelayMs: 0,
      kickoffDelayMs: 4529,
    },
  );
  const command = (s: string) =>
    hooks['command.execute.before']!(
      {
        sessionID: s,
        command: 'goal',
        arguments: 'Draft the inventory --max-tokens 120',
      },
      {parts: []},
    );
  const status = (type: string) =>
    hooks.event({
      event: {type: 'session.status', properties: {sessionID, status: {type}}},
    });
  let idle: Promise<void> | undefined;
  try {
    await command(sessionID);
    await status('busy');
    await hooks.event({
      event: {
        type: 'message.updated',
        properties: {sessionID, info: answer.info},
      },
    });
    idle = status('idle');
    await reading.promise;
    timeout.fire();
    await command('silent');
    timeout.fire();
    await witness.promise;
    expect(sent.map(x => x.sessionID)).toEqual(['silent']);
    release.resolve();
    await idle;
    expect(sent.map(x => x.sessionID)).toEqual(['silent', sessionID]);
    expect(sent[1].parts[0].text).toContain('max context tokens reached');
  } finally {
    release.resolve();
    timeout.restore();
    await idle;
    await hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

test('a staged undo holds automatic work on 1.x until the user restores or replaces it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fixate-v1-undo-'));
  const sid = 'session-undo';
  let info: () => Promise<unknown> = async () => ({data: {id: sid}});
  const hooks = await GoalsPlugin(
    {
      directory,
      client: {
        session: {status: async () => ({data: {}}), get: () => info()},
      },
    },
    {persistState: false, idlePoller: false, childSessionJudge: false},
  );
  const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
  const updated = (revert?: {messageID: string}) =>
    hooks.event({
      event: {
        type: 'session.updated',
        properties: {sessionID: sid, info: {id: sid, revert}},
      },
    });
  try {
    const waiting = await runtime.prepareSessionIdle!(sid);
    await updated();
    expect(waiting?.()).toBe(true);

    const revert = {messageID: 'msg_undone'};
    info = async () => ({data: {id: sid, revert}});
    await updated(revert);
    expect(waiting?.()).toBe(false);
    expect(await runtime.prepareSessionIdle!(sid)).toBeUndefined();

    info = async () => {
      throw new Error('Session unavailable');
    };
    expect(await runtime.prepareSessionIdle!(sid)).toBeUndefined();

    info = async () => ({data: {id: sid}});
    await updated();
    expect((await runtime.prepareSessionIdle!(sid))?.()).toBe(true);
  } finally {
    await hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});
