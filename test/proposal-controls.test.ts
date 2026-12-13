import {expect, test} from 'bun:test';
import {handleCommandOutcome, formatStatus} from '../src/commands.ts';
import {formatStatusHeadline} from '../src/commands-format.ts';
import {handleProposeGoalChange, handleUpdateGoal} from '../src/tools.ts';
import {serializeGoalForTui} from '../src/tui-state.ts';
import {formatGoalStatusDashboard} from '../src/tui-views.ts';
import {createIdleStateFixture} from './idle-state-fixture.ts';

const changes = {
  objective: 'New objective',
  reason: 'Include failures in the final report',
};
const propose = async (
  f: ReturnType<typeof createIdleStateFixture>,
  terms = changes,
) => JSON.parse(await handleProposeGoalChange(f.session, terms));

test('crossing the charged budget withdraws the outstanding offer on every surface', async () => {
  const f = createIdleStateFixture({tokenBudget: 1});
  const {pendingProposal} = await propose(f);
  expect(pendingProposal.reason).toBe(changes.reason);
  await f.hooks.event!({
    type: 'message.updated',
    sessionID: f.session.sessionID,
    properties: {
      info: {id: 'cost', role: 'assistant', tokens: {input: 40, output: 5}},
    },
  });
  await f.idle();
  const state = f.machine.snapshot();
  expect(state.status).toBe('budgetLimited');
  for (const cmd of ['accept', 'reject']) {
    const result = await handleCommandOutcome(cmd, f.session);
    expect(result.ok).toBe(false);
    expect(result.text).toContain('/goal clear ' + state.goalId);
  }
  expect(state.pendingProposal).toBeNull();
  // Older persisted snapshots can still carry a pending proposal.
  const old = {...state, pendingProposal};
  const dashboard = formatGoalStatusDashboard(
    [serializeGoalForTui(old)],
    state.sessionID,
  );
  for (const text of [
    formatStatusHeadline(old),
    formatStatus(old),
    dashboard.map(s => s.text).join('\n'),
  ]) {
    expect(text).not.toContain('/goal accept');
    expect(text).not.toContain('/goal reject');
    expect(text).not.toContain('Pending proposal');
  }
});

for (const action of ['accept', 'reject', 'propose']) {
  test(`an earlier completion wins against a queued ${action} before archival`, async () => {
    const f = createIdleStateFixture();
    const {pendingProposal} = await propose(f);
    const goal = f.machine.snapshot();
    const complete = f.machine.transition('complete', {
      source: 'idle-handler',
      detail: 'Settled',
    });
    const decision =
      action === 'propose'
        ? propose(f)
        : handleCommandOutcome(
            action + ' ' + pendingProposal.proposalId,
            f.session,
          );
    const [settled, outcome] = await Promise.all([complete, decision]);
    expect(settled.ok).toBe(true);
    if (action === 'propose') expect(outcome.error).toBeTruthy();
    else expect(outcome.ok).toBe(false);
    expect(f.machine.state.condition).toBe(goal.condition);
    expect(settled.revision).toBe(f.machine.state.revision);
    expect(f.machine.state.pendingProposal).toBeNull();
  });
}

for (const action of ['accept', 'reject']) {
  test(`a later ${action} cannot overwrite a proposal already replaced under lock`, async () => {
    const f = createIdleStateFixture();
    const {pendingProposal} = await propose(f);
    const next = propose(f, {
      objective: 'Updated report',
      reason: 'New requirements',
    });
    const old = handleCommandOutcome(
      action + ' ' + pendingProposal.proposalId,
      f.session,
    );
    const [replacement, outcome] = await Promise.all([next, old]);
    expect(replacement.pendingProposal.objective).toBe('Updated report');
    expect(outcome.ok).toBe(false);
    expect(f.machine.state.pendingProposal?.proposalId).toBe(
      replacement.pendingProposal.proposalId,
    );
    expect(f.machine.state.condition).not.toBe('New objective');
  });
}
test('proposals obey the same objective bound as direct edits', async () => {
  const f = createIdleStateFixture();
  const long = {...changes, objective: 'x'.repeat(4001)};
  expect(
    (await handleCommandOutcome('edit ' + long.objective, f.session)).ok,
  ).toBe(false);
  expect((await propose(f, long)).error).toContain('4000');
  expect(f.machine.state.pendingProposal).toBeNull();
  expect(
    (await propose(f, {...long, objective: long.objective.slice(1)})).error,
  ).toBeUndefined();
  expect((await handleCommandOutcome('accept', f.session)).ok).toBe(true);
  expect(f.machine.state.condition).toHaveLength(4000);
});

for (const action of [
  'checkpoint',
  'request block',
  'report another blocker',
]) {
  test(`${action} cannot move a completed goal past the revision being archived`, async () => {
    const f = createIdleStateFixture({
      maxBlockedTurns: action === 'request block' ? 1 : 3,
    });
    const intents: unknown[] = [];
    f.session.setPendingIntent = (_id, intent) => {
      intents.push(intent);
    };
    const complete = f.machine.transition('complete', {
      source: 'completion-gate',
      detail: 'Completed',
    });
    const pending =
      action === 'checkpoint'
        ? handleCommandOutcome('checkpoint Late progress', f.session)
        : handleUpdateGoal(f.session, {status: 'blocked'}).then(text => ({
            ok: !JSON.parse(text).error,
          }));
    const [result, response] = await Promise.all([complete, pending]);
    expect(result.ok).toBe(true);
    expect(response.ok).toBe(false);
    expect(intents).toHaveLength(0);
    expect(result.revision).toBe(f.machine.state.revision);
    expect(f.machine.state.lastCheckpoint).toBeFalsy();
  });
}
