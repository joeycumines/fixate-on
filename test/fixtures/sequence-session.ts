import {GoalsPlugin} from '../../src/plugin-runtime.ts';
import type {RuntimeState} from '../../src/session-runtime.ts';
import type {Judge} from '../../src/child-session-verifier.ts';

export const sid = 'sequence';
export async function open(
  directory: string,
  submit: () => Promise<void> = async () => {},
  readCumulativeUsage?: (sessionID: string) => Promise<unknown>,
  judge?: Judge,
) {
  const requests: unknown[] = [];
  const hooks = await GoalsPlugin(
    {
      directory,
      client: {
        sessionCapabilities: {readCumulativeUsage},
        session: {
          messages: async () => [],
          promptAsync: async (args: unknown) => {
            requests.push(args);
            await submit();
            return {};
          },
        },
      },
    },
    {
      stateRoot: directory,
      idlePoller: false,
      childSessionJudge: false,
      judge,
      kickoffDelayMs: 60000,
      languageTriage: false,
      minDelayMs: 0,
    },
  );
  const runtime = (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
  const command = (args: string) =>
    runtime.executeSlashCommand!(
      {sessionID: sid, command: 'goal', arguments: args},
      {skipReplayRecord: true, skipKickoff: true},
    );
  const machines = () => runtime.sessionGoals.get(sid) ?? [];
  const idle = () => hooks.event!({type: 'session.idle', sessionID: sid});
  return {hooks, runtime, requests, command, machines, idle};
}
