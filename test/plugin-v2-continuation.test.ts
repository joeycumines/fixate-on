import {expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import {createV2ClientShim} from '../src/plugin-v2.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import {
  bridgeExperimentalIdle,
  mapV2EventToHandlers,
} from '../src/plugin-v2-event-bridge.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {
  capturePoller,
  createIdleStateFixture,
  idleAssistant,
} from './idle-state-fixture.ts';

const id = 'ses_activity';
const answer = (n: number) => ({
  type: 'assistant',
  id: 'assistant-' + n,
  text: 'Reviewing the measurements ' + n,
  finish: 'stop',
  tokens: {input: 10, output: 120},
});
async function start(maxRecentMessages?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'continuation-'));
  const prompts: unknown[] = [];
  const history = {
    rows: [answer(0)] as unknown[],
    readable: true,
  };
  const client = createV2ClientShim(
    {
      session: {
        async get() {
          return {
            id,
            cost: 0,
            tokens: {
              input: 1,
              output: 1,
              reasoning: 0,
              cache: {read: 0, write: 0},
            },
          };
        },
        async context() {
          if (!history.readable) throw new Error('Context temporarily offline');
          return history.rows;
        },
        async synthetic(input: unknown) {
          prompts.push(input);
          return {};
        },
      },
    } as never,
    {bySession: new Map([[id, [answer(-1)]]])},
  );
  const plugin = await GoalsPlugin(
    {client, directory},
    {
      minDelayMs: 0,
      idlePoller: false,
      kickoffDelayMs: 60000,
      childSessionJudge: false,
      languageTriage: false,
      maxRecentMessages,
    },
  );
  const runtime = (plugin as typeof plugin & {runtime: RuntimeState}).runtime;
  const command = (args: string) =>
    runtime.executeSlashCommand!(
      {sessionID: id, command: 'goal', arguments: args},
      {skipReplayRecord: true, skipKickoff: true},
    );
  await command('Normalize the measurements');
  let seq = 0;
  const bridge = {
    ctx: {},
    hooks: {...plugin, runtime},
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    recentKickoffTexts: createRecentKickoffTextTracker(),
    locationDirectory: undefined,
    isStopped: () => false,
    stopSignal: new Promise<void>(() => {}),
    nextIdleSeq: () => ++seq,
  };
  const event = (
    type: string,
    data: Record<string, unknown>,
    created = Date.now(),
  ) =>
    mapV2EventToHandlers(
      {type, created, data: {sessionID: id, ...data}},
      bridge,
    );
  return {
    prompts,
    history,
    runtime,
    event,
    command,
    goal: () => runtime.sessionGoals.get(id)![0].state,
    idle: () => bridgeExperimentalIdle(id, [], bridge),
    enqueue: (
      inboxID: string,
      delivery = 'steer',
      text = 'Explain the range',
    ) =>
      event('session.inbox.enqueued', {
        inboxID,
        item: {id: inboxID, delivery, type: 'user', payload: {text}},
      }),
    cancel: (inboxID: string) => event('session.inbox.cancelled', {inboxID}),
    change: (inboxID: string, delivery: string) =>
      event('session.inbox.delivery.changed', {inboxID, delivery}),
    async close() {
      await plugin.dispose?.();
      await rm(directory, {recursive: true, force: true});
    },
  };
}

test('unreadable host context cannot authorize continuation from a pre-turn buffer', async () => {
  const f = await start();
  try {
    f.history.readable = false;
    for (let i = 0; i < 3; i++) await f.idle();
    expect(f.prompts).toHaveLength(0);
    expect(f.goal().stopReason).toBe('auto-continue failures');
    f.history.readable = true;
    await f.command('resume');
    await f.idle();
    expect(f.prompts).toHaveLength(1);
  } finally {
    await f.close();
  }
});

for (const limit of [1, 50]) {
  test(
    'a human reply spanning the entire history window resumes work at limit ' +
      limit,
    async () => {
      const f = await start(limit);
      try {
        await f.enqueue('question');
        await f.idle();
        expect(f.prompts).toHaveLength(0);
        f.history.rows.push({
          type: 'user',
          id: 'question',
          text: 'Explain the range',
        });
        for (let n = 1; n <= limit + 1; n++) f.history.rows.push(answer(n));
        await f.idle();
        await f.idle();
        expect(f.prompts).toHaveLength(1);
        expect(f.goal().noProgressTurns).toBe(0);
      } finally {
        await f.close();
      }
    },
  );
}

for (const mode of ['direct', 'promoted', 'demoted']) {
  test(
    'a cancelled ' + mode + ' steer releases just that pending input',
    async () => {
      const f = await start();
      try {
        await f.enqueue('a');
        await f.enqueue('b', mode === 'promoted' ? 'queue' : 'steer');
        if (mode === 'promoted') await f.change('b', 'steer');
        if (mode === 'demoted') {
          await f.change('b', 'queue');
          await f.change('b', 'steer');
        }
        await f.cancel('b');
        await f.cancel('unrelated');
        await f.idle();
        expect(f.prompts).toHaveLength(0);
        expect(f.runtime.userInterventions.get(id)?.messageID).toBe('a');
        await f.cancel('a');
        await f.idle();
        await f.idle();
        expect(f.prompts).toHaveLength(1);
        await f.enqueue('stop', 'steer', 'stop');
        await f.cancel('stop');
        await f.idle();
        expect(f.goal().stopReason).toBe('explicit pause');
        expect(f.prompts).toHaveLength(1);
      } finally {
        await f.close();
      }
    },
  );
}

for (const trailing of ['assistant', 'synthetic']) {
  test(
    'a failed execution before an assistant step retries and brakes with a trailing ' +
      trailing,
    async () => {
      const f = createIdleStateFixture({noProgressTurnsBeforePause: 20});
      const tick = capturePoller({...f.deps, idleGraceMs: 0, idleQuietMs: 0});
      const sessionID = f.session.sessionID;
      const rows: unknown[] = [idleAssistant('last', 'Still measuring', 125)];
      f.setMessages(rows);
      try {
        await tick();
        await tick();
        expect(f.prompts).toHaveLength(1);
        for (let n = 1; n <= 3; n++) {
          if (trailing === 'synthetic')
            rows.push({
              info: {role: 'user', synthetic: true, id: 'admitted-' + n},
            });
          await tick.hooks.event!({
            type: 'session.execution.failed',
            sessionID,
            properties: {error: {message: 'Context preparation failed'}},
          });
          for (let i = 0; i < 4; i++) await tick();
          expect(f.prompts).toHaveLength(Math.min(n + 1, 3));
        }
        expect(f.machine.state.promptFailures).toBe(3);
        expect(f.machine.state.stopReason).toBe('execution failure');
      } finally {
        await tick.hooks.dispose?.();
      }
    },
  );
}
