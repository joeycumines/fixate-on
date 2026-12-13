import {afterEach, beforeEach, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mapV2EventToHandlers} from '../src/plugin-v2-event-bridge.ts';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import {createNativeKickoffFixture} from './fixtures/native-kickoff-host.ts';

let directory: string;
let f: Awaited<ReturnType<typeof createNativeKickoffFixture>>;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'fixate-staged-undo-'));
  f = await createNativeKickoffFixture(directory);
});

afterEach(async () => {
  await f.dispose();
  rmSync(directory, {recursive: true, force: true});
});

const goal = (text: string) => f.execute({sessionID: 's', prompt: {text}});
const status = () =>
  f.hooks.runtime.sessionGoals.get('s')?.[0]?.snapshot().status;
const undoLastMessage = () => {
  f.history
    .get('s')!
    .push({id: 'msg_undone', type: 'user', text: 'Undone request'});
  f.stageUndo('s', 'msg_undone');
};

test('resuming a paused goal starts a turn after an undo', async () => {
  await goal('inspect requirements');
  await goal('pause');
  undoLastMessage();
  await goal('resume');

  expect(status()).toBe('active');
  expect(f.turns.map(turn => turn.type)).toEqual(['synthetic', 'user']);
  expect(f.history.get('s')!.map(row => row.id)).not.toContain('msg_undone');
  // The model hook admits the confirmed kickoff.
  expect(await f.context('s')).toHaveLength(2);
});

test('resuming a running goal starts a turn only when an undo holds it', async () => {
  await goal('inspect requirements');
  await goal('resume');
  expect(f.turns).toHaveLength(1);

  undoLastMessage();
  await goal('resume');
  expect(f.turns.map(turn => turn.type)).toEqual(['synthetic', 'user']);

  await goal('resume');
  expect(f.turns).toHaveLength(2);
});

test('a new goal starts a turn after an undo', async () => {
  f.history.set('s', []);
  undoLastMessage();
  await goal('inspect requirements');
  expect(f.turns.map(turn => turn.type)).toEqual(['user']);
});

test('a command that starts no work keeps the undo', async () => {
  await goal('inspect requirements');
  undoLastMessage();
  await goal('status');
  await goal('pause');
  expect(f.turns).toHaveLength(1);
  expect(f.history.get('s')!.map(row => row.id)).toContain('msg_undone');
});

test('an unreadable session fails the kickoff instead of reporting a start', async () => {
  f.failGet = true;
  await expect(goal('inspect requirements')).rejects.toThrow(
    'session unavailable',
  );
  expect(f.calls).toBe(0);
});

test('an undo ends the idle a delayed continuation relies on', async () => {
  const restarted: string[] = [];
  const deps = {
    hooks: f.hooks,
    activity: {
      executionStarted: (sessionID: string) => restarted.push(sessionID),
    },
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    recentKickoffTexts: createRecentKickoffTextTracker(),
    locationDirectory: undefined,
    isStopped: () => false,
    stopSignal: new Promise<void>(() => {}),
  } as unknown as Parameters<typeof mapV2EventToHandlers>[1];
  await mapV2EventToHandlers(
    {type: 'session.revert.staged', data: {sessionID: 's'}},
    deps,
  );
  expect(restarted).toEqual(['s']);
});
