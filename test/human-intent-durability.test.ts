import {expect, test} from 'bun:test';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import type {PluginHooks} from '../src/hooks-types.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {sessionStatePaths} from '../src/session-paths.ts';

type Hooks = PluginHooks & {runtime: RuntimeState; dispose(): Promise<void>};

for (const inputPath of ['none', 'chat', 'history'] as const) {
  test(`a persisted completion intent ${inputPath === 'none' ? 'survives an uninterrupted restart' : `is invalidated durably by ${inputPath} input`}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'human-intent-durability-'));
    const sessionID = `human-intent-${inputPath}`;
    let messages: unknown[] = [];
    const start = async (): Promise<Hooks> =>
      (await GoalsPlugin(
        {
          directory,
          client: {
            session: {
              messages: async () => messages,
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
    let hooks: Hooks | undefined;
    try {
      hooks = await start();
      await hooks.runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'Complete the parser change'},
        {skipKickoff: true, skipReplayRecord: true},
      );
      const machine = hooks.runtime.sessionGoals.get(sessionID)![0]!;
      const before = machine.snapshot();
      const key = `${sessionID}:${before.goalId}`;
      hooks.runtime.pendingIntents.set(key, {
        goalId: before.goalId,
        runId: before.runId,
        revision: before.revision,
        messageID: 'prior-answer',
        toolCallID: 'prior-completion-call',
        targetStatus: 'complete',
        evidence: 'The previous turn claimed the parser change was complete.',
        createdAt: Date.now(),
      });
      // The real commit callback writes both the goal and pending intent. Keep
      // its revision valid, exactly as a deferred terminal tool request does.
      await machine.mutate(() => {}, {
        source: 'idle-handler',
        detail: 'Persisted the pending terminal request',
        skipRevision: true,
      });
      const paths = sessionStatePaths(
        join(directory, '.opencode', 'goals'),
        sessionID,
      );
      const readIntents = async () =>
        (
          JSON.parse(await readFile(paths.statePath, 'utf8')) as {
            pendingIntents: unknown[];
          }
        ).pendingIntents;
      expect(await readIntents()).toHaveLength(1);
      const human = {
        id: 'new-human-input',
        role: 'user',
        parts: [{type: 'text', text: 'Explain the result before continuing.'}],
      };
      if (inputPath === 'chat') {
        await hooks['chat.message']!(
          {sessionID, messageID: human.id},
          {parts: human.parts},
        );
      } else if (inputPath === 'history') {
        messages = [human];
        await hooks.event!({type: 'session.idle', sessionID, id: 'human-idle'});
      }
      const expectedIntents = inputPath === 'none' ? 1 : 0;
      expect(hooks.runtime.pendingIntents.size).toBe(expectedIntents);
      // Read before disposal: an unrelated shutdown flush must not mask a hook
      // that removed the intent only from memory.
      expect(await readIntents()).toHaveLength(expectedIntents);
      expect(machine.snapshot().status).toBe('active');
      expect(machine.snapshot().revision).toBe(before.revision);
      await hooks.dispose();
      hooks = undefined;
      hooks = await start();
      expect(hooks.runtime.pendingIntents.size).toBe(expectedIntents);
      expect(hooks.runtime.sessionGoals.get(sessionID)).toHaveLength(1);
      if (inputPath === 'none') {
        expect(hooks.runtime.pendingIntents.get(key)?.targetStatus).toBe(
          'complete',
        );
      }
    } finally {
      await hooks?.dispose();
      await rm(directory, {recursive: true, force: true});
    }
  });
}
