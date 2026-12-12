import {join} from 'node:path';
import {GoalsPlugin} from '../../src/plugin.ts';
import {waitFor} from '../wait-for.ts';

const [directory, sessionID, rotation] = process.argv.slice(2);
const hooks = await GoalsPlugin(
  {directory},
  {
    idlePoller: false,
    kickoffDelayMs: 60000,
    ...(rotation === 'discard'
      ? {ledgerMaxBytes: 1, ledgerRetentionFiles: 0}
      : {}),
  },
);
async function add(name: string) {
  const output = {parts: [] as {text: string}[]};
  await hooks['command.execute.before']!(
    {command: 'goal', arguments: 'add ' + name, sessionID},
    output,
  );
  if (!output.parts[0]?.text.includes('Added and focused'))
    throw new Error(JSON.stringify(output.parts));
}
try {
  await add('First report');
  await Bun.write(join(directory, 'ready'), 'ready');
  await waitFor(
    () => Bun.file(join(directory, 'proceed')).exists(),
    'second process hydration',
    15000,
  );
  await add('Second report');
} finally {
  await hooks.dispose?.();
}
