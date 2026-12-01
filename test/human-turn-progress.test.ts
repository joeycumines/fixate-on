import {expect, test} from 'bun:test';
import {createIdleStateFixture, idleAssistant} from './idle-state-fixture.ts';
import type {GoalState} from '../src/state-machine.ts';

type Fixture = ReturnType<typeof createIdleStateFixture>;

function human(id: string, text: string) {
  return {id, role: 'user', parts: [{type: 'text', text}]};
}

function continuation(id: string) {
  return {
    id,
    role: 'user',
    synthetic: true,
    parts: [{type: 'text', text: 'Continue working', synthetic: true}],
  };
}

async function tell(fixture: Fixture, message: ReturnType<typeof human>) {
  await fixture.hooks['chat.message']!(
    {sessionID: fixture.session.sessionID, messageID: message.id},
    {parts: message.parts},
  );
}

async function idle(fixture: Fixture, id: string) {
  await fixture.hooks.event!({
    type: 'session.idle',
    sessionID: fixture.session.sessionID,
    id,
  });
}

function fixture(seed: Partial<GoalState> = {}) {
  const result = createIdleStateFixture({
    noToolCallTurnsBeforePause: 3,
    ...seed,
  });
  // These tests isolate turn classification. Usage has already been accounted
  // for through the host's events, so history reads must not charge it again.
  result.runtime.usageEventsObserved.add(result.session.sessionID);
  return result;
}

test('a direct answer clears consecutive stall streaks without resetting run budgets', async () => {
  const f = fixture({
    turnCount: 2,
    noToolCallTurns: 2,
    noProgressTurns: 2,
    lastNoToolCallMessageID: 'prior-answer',
    lastAssistantMessageID: 'prior-answer',
    totalTokens: 12400,
    compactionBaselineTokens: 700,
    usage: {
      input: 4000,
      output: 1000,
      reasoning: 100,
      cacheRead: 2000,
      cacheWrite: 300,
      cost: 0.05,
      costKnown: true,
    },
  });
  const before = f.machine.snapshot();
  const question = human('human-question', 'What does that error mean?');
  await tell(f, question);
  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().turnCount).toBe(before.turnCount);
  const output = {system: [] as string[]};
  await f.hooks['experimental.chat.system.transform']!(
    {sessionID: f.session.sessionID},
    output,
  );
  expect(output.system.join('\n')).toContain(before.condition);
  f.setMessages([
    idleAssistant('prior-answer', 'Described the previous approach.', 200),
    question,
    idleAssistant(
      'human-answer',
      'The server rejected the configuration.',
      200,
    ),
  ]);

  await idle(f, 'answered-human');

  const after = f.machine.snapshot();
  expect(after.status).toBe('active');
  expect(after.stopReason).toBe('');
  expect(after.noToolCallTurns).toBe(0);
  expect(after.noProgressTurns).toBe(0);
  expect(f.prompts).toHaveLength(1);
  expect(after.turnCount).toBe(before.turnCount + 1);
  expect(after.totalTokens).toBe(before.totalTokens);
  expect(after.compactionBaselineTokens).toBe(before.compactionBaselineTokens);
  expect(after.usage).toEqual(before.usage);
});

test('unanswered human input holds the goal without charging the preceding assistant again', async () => {
  const f = fixture({
    turnCount: 2,
    noToolCallTurns: 2,
    noProgressTurns: 2,
    lastAssistantText: 'Still investigating.',
    lastAssistantMessageID: 'preceding-answer',
  });
  const question = human('unanswered-human', 'Explain the remaining issue.');
  await tell(f, question);
  const before = f.machine.snapshot();
  f.setMessages([
    idleAssistant('preceding-answer', 'Still investigating.', 5),
    question,
  ]);

  await idle(f, 'unanswered-first-idle');
  await idle(f, 'unanswered-duplicate-idle');

  const after = f.machine.snapshot();
  expect(after.status).toBe('active');
  expect(f.prompts).toHaveLength(0);
  expect(after.turnCount).toBe(before.turnCount);
  expect(after.noToolCallTurns).toBe(before.noToolCallTurns);
  expect(after.noProgressTurns).toBe(before.noProgressTurns);
});

test('the latest of several human messages must be answered before continuation', async () => {
  const f = fixture({turnCount: 2, noToolCallTurns: 2});
  const first = human('human-first', 'Explain the error.');
  const firstAnswer = idleAssistant(
    'answer-first',
    'The configuration was rejected.',
    200,
  );
  await tell(f, first);
  const second = human('human-second', 'Also explain the next step.');
  await tell(f, second);
  f.setMessages([first, firstAnswer, second]);
  await idle(f, 'second-still-unanswered');
  expect(f.prompts).toHaveLength(0);
  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().turnCount).toBe(2);

  const third = human('human-third', 'Include the documentation in that step.');
  await tell(f, third);
  f.setMessages([first, firstAnswer, second, third]);
  await idle(f, 'third-still-unanswered');
  expect(f.prompts).toHaveLength(0);
  expect(f.machine.snapshot().turnCount).toBe(2);

  f.setMessages([
    first,
    firstAnswer,
    second,
    third,
    idleAssistant(
      'answer-latest',
      'I will fix the configuration and document the change.',
      200,
    ),
  ]);
  await idle(f, 'latest-human-answered');
  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().noToolCallTurns).toBe(0);
  expect(f.machine.snapshot().turnCount).toBe(3);
  expect(f.prompts).toHaveLength(1);
});

test('duplicate idle keeps the human answer exempt and counts the next continuation once', async () => {
  const f = fixture({turnCount: 2, noToolCallTurns: 2});
  const question = human('human-question', 'Explain the current approach.');
  const answer = idleAssistant(
    'human-answer',
    'The current approach updates the parser.',
    200,
  );
  await tell(f, question);
  f.setMessages([question, answer]);
  await idle(f, 'human-answer-first-idle');
  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().noToolCallTurns).toBe(0);
  expect(f.prompts).toHaveLength(1);
  const afterAnswer = f.machine.snapshot();
  const next = continuation('plugin-continuation');
  f.setMessages([question, answer, next]);

  await idle(f, 'human-answer-duplicate-idle');
  expect(f.machine.snapshot().noToolCallTurns).toBe(0);
  expect(f.machine.snapshot().turnCount).toBe(afterAnswer.turnCount);
  expect(f.prompts).toHaveLength(1);

  const continued = idleAssistant(
    'continuation-answer',
    'I am considering the parser implementation.',
    200,
  );
  f.setMessages([question, answer, next, continued]);
  await idle(f, 'continuation-answer-first-idle');
  expect(f.machine.snapshot().noToolCallTurns).toBe(1);
  expect(f.machine.snapshot().turnCount).toBe(afterAnswer.turnCount + 1);
  expect(f.prompts).toHaveLength(2);
  await idle(f, 'continuation-answer-duplicate-idle');
  expect(f.machine.snapshot().noToolCallTurns).toBe(1);
  expect(f.prompts).toHaveLength(2);
});

test('three actual tool-free continuation replies still trigger the configured brake', async () => {
  const f = fixture();
  const messages: unknown[] = [];
  for (let turn = 1; turn <= 3; turn++) {
    messages.push(
      continuation(`plugin-input-${turn}`),
      idleAssistant(
        `plugin-answer-${turn}`,
        `Considering implementation step ${turn}.`,
        200,
      ),
    );
    f.setMessages([...messages]);
    await idle(f, `plugin-idle-${turn}`);
    expect(f.machine.snapshot().noToolCallTurns).toBe(turn);
    if (turn < 3) expect(f.machine.snapshot().status).toBe('active');
  }
  expect(f.machine.snapshot().status).toBe('paused');
  expect(f.machine.snapshot().stopReason).toBe('no tool calls');
  expect(f.prompts).toHaveLength(2);
});

for (const [seed, reason] of [
  [{turnCount: 3, maxTurns: 3}, 'max turns reached'],
  [
    {totalTokens: 1200, compactionBaselineTokens: 300, maxTokens: 1500},
    'max context tokens reached',
  ],
] as Array<[Partial<GoalState>, string]>) {
  test(`human steering cannot reset the ${reason} brake`, async () => {
    const f = fixture(seed);
    const before = f.machine.snapshot();
    const question = human('human-at-limit', 'What did the last step do?');
    await tell(f, question);
    f.setMessages([question]);
    await idle(f, 'limit-with-unanswered-human');
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.prompts).toHaveLength(0);
    f.setMessages([
      question,
      idleAssistant(
        'answer-at-limit',
        'The last step inspected the parser.',
        200,
      ),
    ]);
    await idle(f, 'limit-after-human-answer');
    const after = f.machine.snapshot();
    expect(after.status).toBe('paused');
    expect(after.stopReason).toBe(reason);
    expect(after.turnCount).toBe(before.turnCount);
    expect(after.totalTokens).toBe(before.totalTokens);
    expect(after.compactionBaselineTokens).toBe(
      before.compactionBaselineTokens,
    );
    // The existing final receipt is allowed; it must not admit another work turn.
    expect(f.prompts).toHaveLength(1);
    expect(JSON.stringify(f.prompts[0])).toContain(reason);
    expect(JSON.stringify(f.prompts[0])).toContain(
      'Do not start new substantive work.',
    );
  });
}

test('the host-assigned output message ID fences an input not yet visible in history', async () => {
  const f = fixture({
    turnCount: 2,
    lastAssistantMessageID: 'old-answer',
    lastNoToolCallMessageID: 'old-answer',
  });
  const oldQuestion = human('old-question', 'Explain the current approach.');
  const oldAnswer = idleAssistant(
    'old-answer',
    'The previous approach used a parser.',
    200,
  );
  const newQuestion = human('new-question', 'Explain the current approach.');
  // OpenCode 1.18.19 can mint the ID inside createUserMessage: the hook's
  // input.messageID is absent, while output.message.id contains that ID.
  await f.hooks['chat.message']!(
    {sessionID: f.session.sessionID},
    {message: {id: newQuestion.id, role: 'user'}, parts: newQuestion.parts},
  );
  f.setMessages([oldQuestion, oldAnswer]);

  await idle(f, 'new-input-not-yet-visible');

  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().turnCount).toBe(2);
  expect(f.prompts).toHaveLength(0);
  f.setMessages([
    oldQuestion,
    oldAnswer,
    newQuestion,
    idleAssistant(
      'new-answer',
      'The revised approach validates the parser configuration.',
      200,
    ),
  ]);
  await idle(f, 'new-input-now-answered');
  expect(f.machine.snapshot().status).toBe('active');
  expect(f.machine.snapshot().noToolCallTurns).toBe(0);
  expect(f.prompts).toHaveLength(1);
});
