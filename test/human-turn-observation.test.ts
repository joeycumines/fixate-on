import {expect, test} from 'bun:test';
import {createIdleStateFixture, idleAssistant} from './idle-state-fixture.ts';
import {observeHumanTurn, readHumanMessage} from '../src/human-turn.ts';
import {deferred, waitFor} from './wait-for.ts';
import {captureTimeout} from './controlled-timeout.ts';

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

test('pause on the first stall exempts a short human reply but catches the next stalled continuation', async () => {
  const f = createIdleStateFixture({
    noProgressTurnsBeforePause: 0,
    lastAssistantText: 'No.',
  });
  const question = human('question', 'Did it pass?');
  const answer = idleAssistant('answer', 'No.', 2);
  f.setMessages([question, answer]);
  await f.idle();
  expect(f.machine.state.noProgressTurns).toBe(0);
  expect(f.machine.state.status).toBe('active');
  expect(f.prompts).toHaveLength(1);
  f.setMessages([
    question,
    answer,
    {...human('next', 'Continue working.'), synthetic: true},
    idleAssistant('stalled', 'No.', 2),
  ]);
  await f.idle();
  expect(f.machine.state.noProgressTurns).toBe(1);
  expect(f.machine.state.stopReason).toBe('no progress');
  expect(f.prompts).toHaveLength(1);
});

test('a long cooldown remains interruptible without wrapping to an immediate continuation', async () => {
  const f = createIdleStateFixture({
    minDelayMs: 4_000_000_000,
    lastContinueAt: Date.now(),
  });
  f.setMessages([idleAssistant('ready', 'Running tests', 300)]);
  const timer = captureTimeout(0x7fffffff);
  try {
    const waiting = f.idle();
    await waitFor(() => timer.pendingCount === 1, 'first cooldown interval');
    timer.fire();
    expect(f.prompts).toHaveLength(0);
    await tell(f, 'Please explain the tests.', 'question');
    await waiting;
    expect(f.prompts).toHaveLength(0);
    expect(f.machine.state.status).toBe('active');
    expect(f.runtime.continuationControllers.size).toBe(0);
  } finally {
    f.runtime.continuationControllers.get(f.session.sessionID)?.abort();
    timer.restore();
  }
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

test('a file expansion cannot inject a directive or hide its human message on replay', () => {
  const expanded = {type: 'text', synthetic: true, text: 'stop'};
  const parts = [expanded, {type: 'text', ignored: true, text: 'pause'}];
  const info = {role: 'user', id: 'attached'};
  expect(readHumanMessage({info, parts})).toBeNull();
  expect(
    readHumanMessage({
      info,
      parts: [...parts, {type: 'text', text: 'Inspect the notes'}],
    })?.text,
  ).toBe('Inspect the notes');
  expect(
    readHumanMessage({info, parts: [{type: 'text', text: 'stop'}, expanded]})
      ?.text,
  ).toBe('stop');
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
