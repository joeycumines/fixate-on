import {afterEach, beforeEach, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readCompletedHumanReply} from '../hack/e2e-harness/read-v1-human-reply.ts';

const SESSION = 'ses_human';
const HUMAN = 'hello [unique-human-message]';
let directory: string;
let path: string;
let db: Database;
let partID = 0;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'v1-human-reply-'));
  path = join(directory, 'opencode.db');
  db = new Database(path);
  // The columns consumed from v1.19.6 core/session/sql.ts. Host-generated
  // timestamps and foreign-key metadata are not involved in correlation.
  db.exec(`
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT);
  `);
  partID = 0;
});

afterEach(() => {
  db.close();
  rmSync(directory, {recursive: true, force: true});
});

function message(
  id: string,
  data: Record<string, unknown>,
  session = SESSION,
): void {
  db.query('INSERT INTO message VALUES (?, ?, ?)').run(
    id,
    session,
    JSON.stringify(data),
  );
}

function part(
  messageID: string,
  data: Record<string, unknown>,
  session = SESSION,
): void {
  db.query('INSERT INTO part VALUES (?, ?, ?, ?)').run(
    `part_${partID++}`,
    messageID,
    session,
    JSON.stringify(data),
  );
}

function human(id = 'human', text = HUMAN, session = SESSION): void {
  message(id, {role: 'user', time: {created: 1}}, session);
  part(id, {type: 'text', text}, session);
}

function answer(
  overrides: Record<string, unknown> = {},
  session = SESSION,
): void {
  message(
    'answer',
    {
      role: 'assistant',
      parentID: 'human',
      time: {created: 2, completed: 3},
      finish: 'stop',
      ...overrides,
    },
    session,
  );
  part('answer', {type: 'text', text: 'Hello.'}, session);
}

const read = () => readCompletedHumanReply(db, SESSION, HUMAN);

test('an unpersisted message and a pending answer cannot pass', () => {
  expect(read()).toBeNull();
  human();
  expect(read()).toBeNull();
  // finish can arrive before the processor persists time.completed.
  answer({time: {created: 2}});
  expect(read()).toBeNull();
});

test('a completed matching answer passes', () => {
  human();
  answer();
  expect(read()).toEqual({
    userMessageID: 'human',
    assistantMessageID: 'answer',
  });
});

test('a completed response to another message in the same session cannot pass', () => {
  human();
  human('other', 'another human message');
  answer({parentID: 'other'});
  expect(read()).toBeNull();
});

test('a completed response in another session cannot pass', () => {
  human('human', HUMAN, 'ses_other');
  answer({}, 'ses_other');
  expect(read()).toBeNull();
});

test('a synthetic message is not the submitted human message', () => {
  message('human', {role: 'user', time: {created: 1}});
  part('human', {type: 'text', text: HUMAN, synthetic: true});
  answer();
  expect(read()).toBeNull();
});

test.each([undefined, '', 'tool-calls', 'unknown', 'error', 'content-filter'])(
  'a completed assistant step with finish=%s is not a completed answer',
  finish => {
    human();
    answer({finish});
    expect(read()).toBeNull();
  },
);

test('a provider stop containing a host tool call is still an intermediate step', () => {
  human();
  answer();
  part('answer', {type: 'tool', state: {status: 'completed'}});
  expect(read()).toBeNull();
});

test('provider-executed tools do not prevent a completed textual answer', () => {
  human();
  answer();
  part('answer', {type: 'tool', metadata: {providerExecuted: true}});
  expect(read()).not.toBeNull();
});

test.each([
  {error: {name: 'MessageAbortedError', data: {message: 'Aborted'}}},
  {summary: true},
])('an aborted answer or compaction summary cannot pass', overrides => {
  human();
  answer(overrides);
  expect(read()).toBeNull();
});

test('a completed message without visible answer text cannot pass', () => {
  human();
  answer();
  db.query('DELETE FROM part WHERE message_id = ?').run('answer');
  expect(read()).toBeNull();
});

test('the CLI distinguishes pending, completed, and unreadable evidence', async () => {
  const helper = join(
    import.meta.dir,
    '..',
    'hack',
    'e2e-harness',
    'read-v1-human-reply.ts',
  );
  const run = async (file = path) => {
    const child = Bun.spawn([process.execPath, helper, file, SESSION, HUMAN], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return {code, stdout, stderr};
  };
  human();
  expect(await run()).toEqual({code: 1, stdout: '', stderr: ''});
  answer();
  const completed = await run();
  expect(completed.code).toBe(0);
  expect(JSON.parse(completed.stdout)).toEqual(read());
  const unreadable = await run(join(directory, 'missing.db'));
  expect(unreadable.code).toBe(2);
  expect(unreadable.stderr).not.toBe('');
});

test('the CLI waits past a transient SQLite writer lock instead of failing immediately', async () => {
  const helper = join(
    import.meta.dir,
    '..',
    'hack',
    'e2e-harness',
    'read-v1-human-reply.ts',
  );
  human();
  answer();
  const writer = new Database(path);
  try {
    writer.exec('BEGIN EXCLUSIVE');
    const child = Bun.spawn([process.execPath, helper, path, SESSION, HUMAN], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const releaseTimer = setTimeout(() => {
      try {
        writer.exec('COMMIT');
      } catch {
        // Already closed or rolled back.
      }
    }, 150);
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    clearTimeout(releaseTimer);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual(read());
  } finally {
    try {
      writer.exec('ROLLBACK');
    } catch {
      // Already committed.
    }
    writer.close();
  }
});
