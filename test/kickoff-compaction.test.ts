import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describeKickoffText} from '../src/kickoff-input-text.ts';
import {createV2KickoffInputID} from '../src/plugin-v2-kickoff-admission.ts';
import {
  attachment,
  createNativeKickoffFixture as fixture,
  deferred,
  type RawMessage,
} from './fixtures/native-kickoff-host.ts';

const checkpoint = (text = 'Admissible summary'): RawMessage => ({
  id: createV2KickoffInputID(),
  type: 'compaction',
  status: 'completed',
  text,
});

test('a session compacted before goal tracking accepts messages, compaction and goals', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-untracked-checkpoint-'));
  let f = await fixture(directory);
  try {
    // The host can already hold checkpoints and goal inputs when the plugin has
    // no state of its own, in the session itself or in a fork of it.
    for (const sid of ['s', 'fork'])
      f.history.set(sid, [
        checkpoint(),
        {
          id: `earlier-${sid}`,
          type: 'user',
          text: 'Earlier goal',
          metadata: {
            fixateOnKickoffInput: {sessionID: 's', inputID: 'earlier-input'},
          },
        },
        {id: `answer-${sid}`, type: 'assistant', text: 'Earlier answer'},
        {id: `continue-${sid}`, type: 'user', text: 'Continue'},
      ]);
    for (const sid of ['s', 'fork']) {
      for (const kind of ['context', 'compaction', 'generate'] as const)
        expect(await f.context(sid, kind)).toHaveLength(4);
      expect((await f.title(sid, 'opaque')).result).toBeUndefined();
      await f.execute({sessionID: sid, prompt: {text: 'New objective'}});
      expect(await f.context(sid)).toHaveLength(5);
    }
    expect(f.calls).toBe(2);
    const history = f.history;
    await f.dispose();
    f = await fixture(directory, history);
    for (const sid of ['s', 'fork'])
      expect(await f.context(sid)).toHaveLength(5);
  } finally {
    await f.dispose();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('an unreadable host history does not reject an ordinary message', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-unreadable-history-'));
  const f = await fixture(directory, undefined, {failHistory: true});
  try {
    f.history.set('s', [{id: 'ordinary', type: 'user', text: 'Continue'}]);
    for (const kind of ['context', 'compaction', 'generate'] as const)
      expect(await f.context('s', kind)).toHaveLength(1);
  } finally {
    await f.dispose();
    rmSync(directory, {recursive: true, force: true});
  }
});

for (const stop of [false, true]) {
  test(`native admission after a clean checkpoint waits for confirmation${stop ? ' and rejects a stop' : ''}`, async () => {
    const directory = mkdtempSync(
      join(tmpdir(), 'fixate-checkpoint-admission-'),
    );
    const f = await fixture(directory);
    const entered = deferred();
    const release = deferred();
    let command: Promise<unknown> | undefined;
    let model: Promise<boolean> | undefined;
    let modelSettled = false;
    try {
      f.history.set('s', [
        {id: 'ordinary', type: 'user', text: 'Earlier task'},
      ]);
      f.history.set('s', [checkpoint()]);
      const confirm = f.hooks.runtime.confirmKickoffInput!;
      f.hooks.runtime.confirmKickoffInput = async (sid, confirmation) => {
        entered.resolve();
        await release.promise;
        return confirm(sid, confirmation);
      };
      f.onAdmitted = () => {
        model = f.context('s').then(
          () => {
            modelSettled = true;
            return true;
          },
          () => {
            modelSettled = true;
            return false;
          },
        );
      };
      command = Promise.resolve(
        f.execute({
          sessionID: 's',
          prompt: {text: 'Use prior history', files: [attachment]},
        }),
      );
      await entered.promise;
      await Bun.sleep(10);
      expect(modelSettled).toBe(false);
      if (stop)
        await f.hooks.runtime.executeSlashCommand!(
          {sessionID: 's', command: 'goal', arguments: 'pause'},
          {skipKickoff: true},
        );
      release.resolve();
      if (stop)
        await expect(command).rejects.toThrow('Goal changed before kickoff');
      else await command;
      expect(await model).toBe(!stop);
    } finally {
      release.resolve();
      await command?.catch(() => {});
      await f.dispose();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

test('compaction leaves out a cancelled input and the session stays usable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-late-compaction-'));
  let f = await fixture(directory);
  const entered = deferred();
  const release = deferred();
  let command: Promise<unknown> | undefined;
  try {
    f.history.set('s', [
      {id: 'ordinary', type: 'user', text: 'A prior accepted task'},
      {id: 'answer', type: 'assistant', text: 'A prior answer'},
    ]);
    f.afterPromptHook = async () => {
      entered.resolve();
      await release.promise;
    };
    command = Promise.resolve(
      f.execute({
        sessionID: 's',
        prompt: {text: 'Cancelled input', files: [attachment]},
      }),
    );
    await entered.promise;
    await f.hooks.runtime.executeSlashCommand!(
      {sessionID: 's', command: 'goal', arguments: 'clear'},
      {skipKickoff: true},
    );
    release.resolve();
    await expect(command).rejects.toThrow('Goal changed before kickoff');
    const summarized = await f.context('s', 'compaction');
    expect(summarized).toHaveLength(2);
    expect(JSON.stringify(summarized)).not.toContain('Cancelled input');
    // The host keeps the newest rows as text inside its checkpoint.
    const kept = f.history.get('s')!.map(row => {
      const label = row.type === 'assistant' ? 'Assistant' : 'User';
      return `[${label}]: ${row.text}${row.metadata ? '\n[Attached text/plain: required.txt]' : ''}`;
    });
    expect(kept.join()).toContain('Cancelled input');
    const completed = checkpoint(
      `<conversation-checkpoint>\n<recent-context>\n${[...kept, '[User]: A later task'].join('\n\n')}\n</recent-context>\n</conversation-checkpoint>`,
    );
    f.history.set('s', [
      completed,
      {id: 'next', type: 'user', text: 'Continue'},
    ]);
    f.history.set('fork', [
      {...completed, id: 'copied-checkpoint'},
      {id: 'fork-next', type: 'user', text: 'Continue'},
    ]);
    for (let restart = 0; restart < 2; restart++) {
      for (const sid of ['s', 'fork'])
        for (const kind of ['context', 'compaction', 'generate'] as const) {
          const messages = await f.context(sid, kind);
          expect(messages).toHaveLength(2);
          expect(messages[0]).toMatchObject({
            content: [
              {
                text: '<conversation-checkpoint>\n<recent-context>\n[User]: A prior accepted task\n\n[Assistant]: A prior answer\n\n[User]: A later task\n</recent-context>\n</conversation-checkpoint>',
              },
            ],
          });
        }
      const history = f.history;
      await f.dispose();
      f = await fixture(directory, history);
    }
    await f.execute({sessionID: 's', prompt: {text: 'New objective'}});
    expect(await f.context('s')).toHaveLength(3);
    await f.dispose();
    // Without host history an opaque title prompt cannot be checked.
    f = await fixture(directory, f.history, {failHistory: true});
    expect(JSON.stringify(await f.context('s'))).not.toContain(
      'Cancelled input',
    );
    expect((await f.title('s', 'Cancelled input')).result).toBe('Goal');
    expect((await f.title('other', 'Ordinary task')).result).toBeUndefined();
  } finally {
    release.resolve();
    await command?.catch(() => {});
    await f.dispose();
    rmSync(directory, {recursive: true, force: true});
  }
});

test('a checkpoint keeps an accepted kickoff whose first attempt was rejected', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-retried-checkpoint-'));
  let f = await fixture(directory);
  try {
    // One kickoff can reach the host twice with the same text: a rejected call
    // keeps its guard, and the retry gets a new ID.
    const text = describeKickoffText('Retried input');
    await f.hooks.runtime.persistKickoffInput!('s', 'rejected', true, text);
    await f.hooks.runtime.persistKickoffInput!('s', 'retried', true, text);
    f.history.set('s', [
      checkpoint(
        '<conversation-checkpoint>\n<recent-context>\n[User]: Retried input\n</recent-context>\n</conversation-checkpoint>',
      ),
      {id: 'next', type: 'user', text: 'Continue'},
    ]);
    expect(JSON.stringify(await f.context('s'))).not.toContain('Retried input');
    await f.hooks.runtime.confirmKickoffInput!('s', {
      inputID: 'retried',
      assertActive: () => {},
      accepted: () => {},
    });
    for (let restart = 0; restart < 2; restart++) {
      expect(JSON.stringify(await f.context('s'))).toContain('Retried input');
      f.history.get('s')!.push({id: 'rejected', type: 'user', text: 'x'});
      expect(await f.context('s')).toHaveLength(2);
      f.history.get('s')!.pop();
      const history = f.history;
      await f.dispose();
      f = await fixture(directory, history);
    }
  } finally {
    await f.dispose();
    rmSync(directory, {recursive: true, force: true});
  }
});
