import {expect, test} from 'bun:test';
import {mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRecentKickoffTextTracker} from '../src/plugin-v2-command.ts';
import {runV2EventLoop} from '../src/plugin-v2-event-bridge.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {open, sid} from './fixtures/sequence-session.ts';

test("a ledger failure during execution recovery cannot silence the next session's stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'execution-recovery-'));
  const {ledgerPath} = sessionStatePaths(directory, sid);
  const f = await open(directory);
  const other = 'other';
  try {
    await f.command('Perform first task');
    await f.command('add Check supporting data');
    await f.runtime.executeSlashCommand!(
      {sessionID: other, command: 'goal', arguments: 'Work independently'},
      {skipKickoff: true, skipReplayRecord: true},
    );
    const peer = f.runtime.sessionGoals.get(other)![0];
    await f.hooks.event!({
      type: 'session.execution.failed',
      sessionID: sid,
      properties: {error: {message: 'Lost stream'}},
    });
    expect(f.machines().map(m => m.state.promptFailures)).toEqual([1, 1]);
    await rename(ledgerPath, ledgerPath + '.original');
    await mkdir(ledgerPath);
    await runV2EventLoop({
      ctx: {
        event: {
          async *subscribe() {
            yield {type: 'session.execution.succeeded', data: {sessionID: sid}};
            yield {
              type: 'session.inbox.enqueued',
              data: {
                sessionID: other,
                inboxID: 'halt',
                item: {
                  id: 'halt',
                  type: 'user',
                  delivery: 'steer',
                  payload: {text: 'stop'},
                },
              },
            };
          },
        },
      },
      hooks: {...f.hooks, runtime: f.runtime},
      idleStateBySession: new Map([
        [sid, {turnSignature: '', ts: Date.now(), backgroundBlocked: false}],
      ]),
      lastObservedTurnBySession: new Map(),
      recentKickoffTexts: createRecentKickoffTextTracker(),
      locationDirectory: undefined,
      isStopped: () => false,
      stopSignal: new Promise<void>(() => {}),
    });
    expect(peer.state.stopReason).toBe('explicit pause');
    expect(f.machines().map(m => m.state.promptFailures)).toEqual([0, 0]);
    await rm(ledgerPath, {recursive: true});
    await rename(ledgerPath + '.original', ledgerPath);
    expect((await f.command('pause')).ok).toBe(true);
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});
