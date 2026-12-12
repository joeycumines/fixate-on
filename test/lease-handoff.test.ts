import {expect, test} from 'bun:test';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp, rm} from 'node:fs/promises';
import {GoalsPlugin} from '../src/plugin.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {recoverState} from '../src/persistence-wal.ts';
import {waitFor} from './wait-for.ts';

for (const rotation of ['retained', 'discard']) {
  test(
    'a foreign owner changes the session before handing over a ' +
      rotation +
      ' ledger',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'goal-handoff-'));
      const sessionID = 'ses_handoff';
      const owner = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, 'workers', 'lease-owner.ts'),
          directory,
          sessionID,
          rotation,
        ],
        {stdout: 'ignore', stderr: 'pipe'},
      );
      const stderr = new Response(owner.stderr).text();
      const signal = () => Bun.write(join(directory, 'proceed'), 'proceed');
      let hooks: Awaited<ReturnType<typeof GoalsPlugin>> | undefined;
      try {
        await waitFor(
          () => Bun.file(join(directory, 'ready')).exists(),
          'foreign session owner',
          10000,
        );
        hooks = await GoalsPlugin(
          {directory},
          {
            idlePoller: false,
            kickoffDelayMs: 60000,
            ...(rotation === 'discard'
              ? {ledgerMaxBytes: 1, ledgerRetentionFiles: 0}
              : {}),
          },
        );
        const runtime = (hooks as typeof hooks & {runtime: RuntimeState})
          .runtime;
        const command = (args: string, id = sessionID) =>
          runtime.executeSlashCommand!(
            {sessionID: id, command: 'goal', arguments: args},
            {skipKickoff: true, skipReplayRecord: true},
          );
        expect(runtime.canDriveSession!(sessionID)).toBe(false);
        const original = runtime.sessionGoals.get(sessionID)![0].snapshot();
        expect(original.condition).toBe('First report');
        if (rotation === 'retained') {
          for (const action of [
            'resume',
            'pause',
            'edit Rewritten',
            'checkpoint Unrecorded',
            'add New',
            'sequence A; B',
            'clear ' + original.goalId,
            'clear',
          ]) {
            const outcome = await command(action);
            expect(outcome.ok, action).toBe(false);
            expect(outcome.rendered).toContain('NOT SAVED');
            expect(runtime.sessionGoals.get(sessionID)![0].snapshot()).toEqual(
              original,
            );
          }
          for (const [name, input] of Object.entries({
            create_goal: {objective: 'Overwrite'},
            update_goal: {status: 'complete'},
            propose_goal_change: {reason: 'policy', objective: 'Proposed'},
            focus_goal: {goal_id: original.goalId},
          })) {
            const tool = hooks.tool![name] as {
              execute: (
                input: unknown,
                ctx: {sessionID: string},
              ) => Promise<string>;
            };
            const reply = JSON.parse(await tool.execute(input, {sessionID}));
            expect(reply.error, name).toContain('NOT SAVED');
            expect(runtime.sessionGoals.get(sessionID)![0].snapshot()).toEqual(
              original,
            );
          }
        }
        await signal();
        expect(await owner.exited, await stderr).toBe(0);
        const {statePath, ledgerPath} = sessionStatePaths(
          join(directory, '.opencode', 'goals'),
          sessionID,
        );
        const state = async () =>
          JSON.parse(await Bun.file(statePath).text()).goals.map(
            (g: {condition: string}) => g.condition,
          );
        expect(await state()).toEqual(['First report', 'Second report']);
        const outcome = await command('add Third report');
        expect(await state()).toEqual(['First report', 'Second report']);
        expect(outcome.ok).toBe(false);
        expect(outcome.rendered).toMatch(/NOT SAVED.*reload/i);
        expect((await command('clear')).ok).toBe(false);
        expect((await command('Separate session', 'ses_peer')).ok).toBe(true);
        await hooks.dispose?.();
        hooks = await GoalsPlugin(
          {directory},
          {idlePoller: false, kickoffDelayMs: 60000},
        );
        const output = {parts: [] as {text: string}[]};
        await hooks['command.execute.before']!(
          {command: 'goal', sessionID, arguments: 'add Third report'},
          output,
        );
        expect(output.parts[0].text).toContain('Added and focused');
        const saved = await recoverState(statePath, ledgerPath);
        expect(saved.goals.map(g => g.condition)).toEqual([
          'First report',
          'Second report',
          'Third report',
        ]);
      } finally {
        await hooks?.dispose?.();
        await signal();
        await owner.exited;
        await rm(directory, {recursive: true, force: true});
      }
    },
    30000,
  );
}
