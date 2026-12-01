import {expect, test} from 'bun:test';
import {createIdleStateFixture, idleAssistant} from './idle-state-fixture.ts';
import {observeHumanTurn, readHumanMessage} from '../src/human-turn.ts';
import {deferred} from './wait-for.ts';

const human = (id: string, text: string, createdAt?: number) => ({
  id,
  role: 'user',
  ...(createdAt ? {time: {created: createdAt}} : {}),
  parts: [{type: 'text', text}],
});

async function tell(
  f: ReturnType<typeof createIdleStateFixture>,
  text: string,
  messageID?: string,
) {
  await f.hooks['chat.message']!(
    {sessionID: f.session.sessionID, messageID},
    {parts: [{type: 'text', text}]},
  );
}

test('an old transcript cannot acknowledge a new identical question with an unknown preceding assistant', async () => {
  const f = createIdleStateFixture();
  await tell(f, 'Explain the result.', 'new-question');
  f.setMessages([
    human('old-question', 'Explain the result.'),
    idleAssistant('old-unobserved-answer', 'This is the earlier result.', 200),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(0);
  expect(f.machine.state.turnCount).toBe(1);
  f.setMessages([
    human('new-question', 'Explain the result.'),
    idleAssistant('new-answer', 'This is the new result.', 200),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(1);
});

test('a settled answer with the exact parent ID resolves a bounded history window without its user input', async () => {
  const f = createIdleStateFixture();
  await tell(f, 'Explain the result.', 'new-question');
  f.setMessages([
    idleAssistant('answer', 'This is the result.', 200, {
      parentID: 'new-question',
    }),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(1);
  expect(f.machine.state.noToolCallTurns).toBe(0);
});

test('a later-created answer to an older input cannot release a known pre-persistence human boundary', async () => {
  const f = createIdleStateFixture();
  await tell(f, 'Explain the result.', 'new-question');
  const afterInput = Date.now() + 10;
  f.setMessages([
    human('old-question', 'Explain the result.', afterInput - 100),
    idleAssistant('late-old-answer', 'This is the previous result.', 200, {
      parentID: 'old-question',
      time: {created: afterInput + 1},
    }),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(0);
  expect(f.runtime.userInterventions.get(f.session.sessionID)?.pending).toBe(
    true,
  );
  // A bounded window containing only that old turn cannot release it either.
  f.setMessages([
    idleAssistant('late-old-answer', 'This is the previous result.', 200, {
      parentID: 'old-question',
      time: {created: afterInput + 1},
    }),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(0);
});

test('a human reply found only in history does not spend continuation stall counts', async () => {
  const f = createIdleStateFixture({
    noToolCallTurnsBeforePause: 3,
    noToolCallTurns: 2,
    noProgressTurns: 2,
  });
  const question = human('history-question', 'Explain the result.');
  const answer = idleAssistant('history-answer', 'This is the result.', 200);
  f.setMessages([question, answer]);
  await f.idle();
  expect(f.machine.state.status).toBe('active');
  expect(f.machine.state.noToolCallTurns).toBe(0);
  expect(f.machine.state.noProgressTurns).toBe(0);
  expect(f.prompts).toHaveLength(1);
  f.setMessages([
    question,
    answer,
    {...human('continuation', 'Continue working.'), synthetic: true},
    idleAssistant('continued-answer', 'Still considering the change.', 200),
  ]);
  await f.idle();
  expect(f.machine.state.noToolCallTurns).toBe(1);
  expect(f.prompts).toHaveLength(2);
});

test('a newer unanswered input found in history supersedes an answered marker and invalidates old work', async () => {
  const f = createIdleStateFixture();
  const cleared: Array<string | undefined> = [];
  f.session.setPendingIntent = (goalID, intent) => {
    if (intent === null) cleared.push(goalID);
  };
  await tell(f, 'Explain the result.', 'first-question');
  cleared.length = 0;
  const epoch = f.machine.currentControlEpoch;
  const first = human('first-question', 'Explain the result.');
  const answer = idleAssistant('first-answer', 'This is the result.', 200);
  const newer = human('newer-question', 'Also explain the next step.');
  f.setMessages([first, answer, newer]);
  await f.idle();
  expect(f.prompts).toHaveLength(0);
  expect(f.machine.currentControlEpoch).toBeGreaterThan(epoch);
  expect(cleared).toEqual([f.machine.state.goalId]);
  expect(f.runtime.userInterventions.get(f.session.sessionID)).toMatchObject({
    messageID: 'newer-question',
    pending: true,
  });
  f.setMessages([
    first,
    answer,
    newer,
    idleAssistant('newer-answer', 'The next step updates the parser.', 200),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(1);
  expect(f.runtime.userInterventions.get(f.session.sessionID)?.pending).toBe(
    false,
  );
});

test('an ID-less timestamped host can complete the human handoff', async () => {
  const f = createIdleStateFixture();
  await tell(f, 'Explain the result.');
  const afterInput = Date.now() + 10;
  f.setMessages([
    human('', 'Explain the result.', afterInput),
    idleAssistant(undefined, 'This is the result.', 200, {
      time: {created: afterInput + 1},
    }),
  ]);
  await f.idle();
  expect(f.prompts).toHaveLength(1);
  await f.idle();
  expect(f.prompts).toHaveLength(1);
});

test('the shared human reader excludes synthetic messages and non-user metadata', () => {
  expect(
    readHumanMessage({role: 'assistant', parts: [{type: 'text', text: 'a'}]}),
  ).toBeNull();
  expect(
    readHumanMessage({...human('synthetic', 'a'), synthetic: true}),
  ).toBeNull();
  expect(
    readHumanMessage({
      info: {role: 'user', id: 'real'},
      parts: [{type: 'text', text: 'a'}],
    })?.id,
  ).toBe('real');
});

test('read failures while the human response is pending do not pause or spend the prompt failure bound', async () => {
  const f = createIdleStateFixture({promptFailures: 2});
  await tell(f, 'Explain the result.', 'new-question');
  f.deps.sessionApi.messages = async () => {
    throw new Error('temporary unavailable');
  };
  for (let attempt = 0; attempt < 3; attempt++) await f.idle();
  expect(f.machine.state.status).toBe('active');
  expect(f.machine.state.promptFailures).toBe(2);
  expect(f.announcements).toHaveLength(0);
});

test('a failed read from before a human boundary remains stale after another observer sees the reply', async () => {
  const f = createIdleStateFixture({promptFailures: 2});
  const entered = deferred<void>();
  const release = deferred<void>();
  f.deps.sessionApi.messages = async () => {
    entered.resolve();
    await release.promise;
    throw new Error('old read failed');
  };
  const pending = f.idle();
  await entered.promise;
  await tell(f, 'Explain the result.', 'new-question');
  // Another goal in the same session can observe the reply and release the
  // shared marker while this goal's older read remains outstanding.
  observeHumanTurn(f.runtime, f.session.sessionID, [
    human('new-question', 'Explain the result.'),
    idleAssistant('new-answer', 'This is the result.', 200),
  ]);
  release.resolve();
  await pending;
  expect(f.machine.state.status).toBe('active');
  expect(f.machine.state.promptFailures).toBe(2);
  expect(f.announcements).toHaveLength(0);
});
