import type {ToolDefinition} from '../src/tools.ts';
import {expect, test} from 'bun:test';
import {copyFile, mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readWalEntries, recoverState} from '../src/persistence-wal.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {open, sid} from './fixtures/sequence-session.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {deferred} from './wait-for.ts';

test('a spent budget remains visible and clearable across restart without becoming runnable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spent-budget-'));
  let f = await open(directory);
  try {
    await f.command('Measure samples --token-budget 1');
    const [head] = f.machines();
    await f.hooks.event!({
      type: 'message.updated',
      sessionID: sid,
      properties: {
        info: {id: 'cost', role: 'assistant', tokens: {input: 40, output: 5}},
      },
    });
    await f.idle();
    expect(head.state.status).toBe('budgetLimited');
    const ref = head.state.goalId.slice(0, 8);
    await f.hooks.dispose?.();
    f = await open(directory);
    await f.idle();
    expect((await f.command('list all')).text).toContain(ref);
    expect((await f.command('resume ' + ref)).ok).toBe(false);
    expect(f.requests).toHaveLength(0);
    expect((await f.command('add Compare samples')).ok).toBe(true);
    expect((await f.command('clear ' + ref)).ok).toBe(true);
    await f.hooks.dispose?.();
    f = await open(directory);
    expect(f.machines().map(m => m.state.condition)).toEqual([
      'Compare samples',
    ]);
    expect((await f.command('list all')).text).toContain('Measure samples');
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const recover of ['live', 'restart']) {
  test(`a failed removal after promotion keeps the approved result for ${recover} recovery`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'approved-removal-'));
    const {statePath, ledgerPath} = sessionStatePaths(directory, sid);
    let checks = 0;
    const approve = async () => {
      checks++;
      return {approved: true, reason: 'The measurement is recorded.'};
    };
    let f = await open(directory, undefined, undefined, approve);
    const append = SessionStateManager.prototype.writeWalEntry;
    let failed = false;
    try {
      await f.command('sequence Measure the sample; Compare to reference');
      const [head, next] = f.machines();
      const tool = f.hooks.tool!.update_goal as ToolDefinition;
      await tool.execute({status: 'complete'}, {sessionID: sid});
      SessionStateManager.prototype.writeWalEntry = async function (...args) {
        if (args[0].goalId !== head.state.goalId || !args[3] || failed)
          return append.apply(this, args);
        await rename(ledgerPath, ledgerPath + '.old');
        await mkdir(ledgerPath);
        try {
          await append.apply(this, args);
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          await rm(ledgerPath, {recursive: true});
          await rename(ledgerPath + '.old', ledgerPath);
        }
      };
      await f.idle();
      SessionStateManager.prototype.writeWalEntry = append;
      expect(failed).toBe(true);
      expect(next.state.status).toBe('active');
      if (recover === 'restart') {
        expect((await f.command('checkpoint Reference ready')).ok).toBe(true);
        await f.hooks.dispose?.();
        f = await open(directory, undefined, undefined, approve);
      }
      await f.idle();
      await f.idle();
      expect(f.machines().map(m => m.state.goalId)).toEqual([
        next.state.goalId,
      ]);
      expect(checks).toBe(1);
      await f.hooks.dispose?.();
      const saved = await recoverState(statePath, ledgerPath);
      expect(saved.results.map(r => [r.goalId, r.state])).toEqual([
        [head.state.goalId, 'achieved'],
      ]);
      expect(saved.settlementReceipts).toHaveLength(1);
      expect(saved.settlementReceipts[0].completedAt).toBeGreaterThan(0);
      expect(saved.goals.map(g => g.goalId)).toEqual([next.state.goalId]);
    } finally {
      SessionStateManager.prototype.writeWalEntry = append;
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const control of ['slash', 'chat']) {
  test(`${control} stop retries an unrecorded pause before reporting success`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'retry-pause-'));
    let f = await open(directory);
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    const stop = async () => {
      if (control === 'slash') return (await f.command('pause')).ok;
      return f.hooks['chat.message']!(
        {sessionID: sid},
        {parts: [{type: 'text', text: 'stop'}]},
      ).then(
        () => true,
        () => false,
      );
    };
    try {
      await f.command('Reconcile inventory');
      await rename(ledgerPath, ledgerPath + '.prior');
      await mkdir(ledgerPath);
      expect(await stop()).toBe(false);
      const first = f.machines()[0].snapshot();
      expect(first.status).toBe('paused');
      expect(await stop()).toBe(false);
      await rm(ledgerPath, {recursive: true});
      await rename(ledgerPath + '.prior', ledgerPath);
      // Only the ledger is writable on the retry.
      await rename(statePath, statePath + '.prior');
      await mkdir(statePath);
      expect(await stop()).toBe(true);
      expect(await stop()).toBe(true);
      expect(f.machines()[0].snapshot()).toEqual(first);
      expect(
        (await readWalEntries(ledgerPath)).filter(
          e => e.transition.toStatus === 'paused',
        ),
      ).toHaveLength(1);
      await rm(statePath, {recursive: true});
      await rename(statePath + '.prior', statePath);
      const recovered = await recoverState(statePath, ledgerPath);
      expect(recovered.goals[0].status).toBe('paused');
      expect(recovered.goals[0].stopReason).toBe(first.stopReason);
      await f.hooks.dispose?.();
      f = await open(directory);
      await f.idle();
      expect(f.requests).toHaveLength(0);
      expect(f.machines()[0].state.stopReason).toBe(first.stopReason);
      expect((await f.command('resume')).enteredActive).toBe(true);
      await f.idle();
      expect(f.requests).toHaveLength(1);
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const action of ['resume', 'edit Revised objective']) {
  test(`a failed ${action} cannot start idle work on a paused goal`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'retry-activation-'));
    const f = await open(directory);
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    try {
      await f.command('Original');
      await f.command('pause');
      const prior = f.machines()[0].snapshot();
      await rename(ledgerPath, ledgerPath + '.prior');
      await mkdir(ledgerPath);
      expect((await f.command(action)).ok).toBe(false);
      await rm(ledgerPath, {recursive: true});
      await rename(ledgerPath + '.prior', ledgerPath);
      await f.idle();
      expect(f.requests).toHaveLength(0);
      expect(f.machines()[0].snapshot()).toEqual(prior);
      expect((await recoverState(statePath, ledgerPath)).goals[0].status).toBe(
        'paused',
      );
      expect((await f.command(action)).enteredActive).toBe(true);
      await f.idle();
      expect(f.requests).toHaveLength(1);
      expect(f.machines()[0].state.condition).toBe(
        action === 'resume' ? 'Original' : 'Revised objective',
      );
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const appended of [true, false]) {
  test(`resume publishes only a committed activation on write error (appended: ${appended})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'held-activation-'));
    const f = await open(directory);
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    let operation: Promise<unknown> | undefined;
    try {
      await f.command('Original');
      await f.command('pause');
      const [machine] = f.machines();
      const before = machine.snapshot();
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.goalId === before.goalId &&
          transition.to === 'active' &&
          transition.source === 'slash-command'
        ) {
          held.resolve();
          await release.promise;
          if (appended)
            await write.call(this, snapshot, phase, transition, removed);
          throw Error('Activation write failed');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const resume = f.command('resume');
      operation = resume;
      await Promise.race([
        held.promise,
        resume.then(() => {
          throw Error('Missed activation');
        }),
      ]);
      expect(machine.snapshot()).toEqual(before);
      expect((await f.command('status')).after?.status).toBe('paused');
      release.resolve();
      const result = await resume;
      expect(result.ok).toBe(appended);
      expect(result.enteredActive).toBe(appended);
      const {goals} = await recoverState(statePath, ledgerPath);
      expect(goals[0].status).toBe(appended ? 'active' : 'paused');
      expect(machine.state.status).toBe(goals[0].status);
      await f.idle();
      expect(f.requests).toHaveLength(appended ? 1 : 0);
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await operation?.catch(() => {});
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const rejectNewer of [false, true]) {
  test(`only a committed subsequent edit supersedes a pending activation (write fails: ${rejectNewer})`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pending-edit-'));
    const f = await open(directory);
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    const commands: Promise<unknown>[] = [];
    try {
      await f.command('Original');
      await f.command('pause');
      const [machine] = f.machines();
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.goalId === machine.state.goalId &&
          transition.source === 'slash-command'
        ) {
          if (snapshot.condition === 'First') {
            held.resolve();
            await release.promise;
          }
          if (snapshot.condition === 'Second' && rejectNewer)
            throw Error('Second write failed');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const first = f.command('edit First');
      commands.push(first);
      await Promise.race([
        held.promise,
        first.then(() => {
          throw Error('Missed first edit');
        }),
      ]);
      const next = f.command('edit Second');
      commands.push(next);
      release.resolve();
      const results = await Promise.all([first, next]);
      expect(results.map(r => r.ok)).toEqual([rejectNewer, !rejectNewer]);
      const winner = rejectNewer ? 'First' : 'Second';
      expect(machine.state.condition).toBe(winner);
      expect(
        (await recoverState(statePath, ledgerPath)).goals[0].condition,
      ).toBe(winner);
      await f.idle();
      expect(f.requests).toHaveLength(1);
      expect(JSON.stringify(f.requests[0])).toContain(winner);
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await Promise.allSettled(commands);
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('a failed focus cannot redirect replacement to another live goal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'failed-focus-'));
  const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
  const f = await open(directory);
  try {
    await f.command('Alpha');
    await f.command('add Beta');
    const [a, b] = f.machines();
    expect((await f.command('status')).after?.goalId).toBe(b.state.goalId);
    await rename(ledgerPath, ledgerPath + '.prior');
    await mkdir(ledgerPath);
    expect((await f.command('focus 1')).ok).toBe(false);
    await rm(ledgerPath, {recursive: true});
    await rename(ledgerPath + '.prior', ledgerPath);
    expect((await f.command('status')).after?.goalId).toBe(b.state.goalId);
    expect((await f.command('New beta')).ok).toBe(true);
    const saved = await recoverState(statePath, ledgerPath);
    expect(saved.goals.map(g => g.condition)).toEqual(['Alpha', 'New beta']);
    expect((await f.command('focus 1')).ok).toBe(true);
    expect(
      (await recoverState(statePath, ledgerPath)).focusedGoalIds,
    ).toContainEqual({sessionID: sid, goalId: a.state.goalId});
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const action of [
  'accept',
  'reject',
  'propose',
  'checkpoint Measured',
  'edit Revised',
]) {
  test(`${action} cannot invalidate an admitted continuation or apply work after a failed write`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'refused-decision-'));
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    const f = await open(directory);
    try {
      await f.command('Original');
      const proposal = f.hooks.tool!.propose_goal_change as ToolDefinition;
      const propose = () =>
        proposal.execute(
          {objective: 'Revised', reason: 'Include returns'},
          {sessionID: sid},
        );
      const decision = action === 'accept' || action === 'reject';
      if (decision) await propose();
      const [m] = f.machines();
      await f.idle();
      await f.idle();
      expect(f.requests).toHaveLength(1);
      const before = m.snapshot();
      expect(Boolean(before.pendingProposal)).toBe(decision);
      await rename(ledgerPath, ledgerPath + '.prior');
      await mkdir(ledgerPath);
      if (action === 'propose') await expect(propose()).rejects.toThrow();
      else expect((await f.command(action)).ok).toBe(false);
      await rm(ledgerPath, {recursive: true});
      await rename(ledgerPath + '.prior', ledgerPath);
      expect(m.snapshot()).toEqual(before);
      await f.idle();
      expect(f.requests).toHaveLength(1);
      expect(m.state.turnCount).toBe(before.turnCount);
      const saved = (await recoverState(statePath, ledgerPath)).goals[0];
      expect(saved.condition).toBe('Original');
      expect(saved.pendingProposal?.proposalId).toBe(
        before.pendingProposal?.proposalId,
      );
      expect(saved.checkpoints).toEqual([]);
      if (action === 'propose') await propose();
      else expect((await f.command(action)).ok).toBe(true);
      const applied = (await recoverState(statePath, ledgerPath)).goals[0];
      expect(applied.condition).toBe(
        action === 'accept' || action.startsWith('edit')
          ? 'Revised'
          : 'Original',
      );
      expect(Boolean(applied.pendingProposal)).toBe(action === 'propose');
      expect(applied.checkpoints.map(c => c.summary)).toEqual(
        action.startsWith('checkpoint') ? ['Measured'] : [],
      );
      if (!action.startsWith('edit'))
        expect(applied.userCommandStartedAt).toBe(before.userCommandStartedAt);
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const status of ['blocked', 'complete'] as const) {
  for (const replay of [false, true]) {
    test(`an edit cannot inherit a ${status} request from before recovery (ledger replay: ${replay})`, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'recovery-edit-'));
      const {statePath, ledgerPath} = sessionStatePaths(directory, sid);
      let f = await open(directory);
      try {
        await f.command('Original --max-blocked-turns 1');
        const tool = f.hooks.tool!.update_goal as ToolDefinition;
        await tool.execute({status}, {sessionID: sid});
        await f.hooks.dispose?.();
        f = await open(directory);
        const prior = await recoverState(statePath, ledgerPath);
        expect(prior.goals[0].stopReason).toBe('recovery');
        expect(prior.pendingIntents[0].targetStatus).toBe(status);
        if (replay) await copyFile(statePath, statePath + '.prior');
        expect((await f.command('edit New target')).ok).toBe(true);
        if (replay) {
          await f.hooks.dispose?.();
          await copyFile(statePath + '.prior', statePath);
          f = await open(directory);
        }
        await f.idle();
        expect(f.machines()[0].state.condition).toBe('New target');
        expect(f.machines()[0].state.status).toBe('active');
        expect(f.requests).toHaveLength(1);
        expect(JSON.stringify(f.requests)).toContain('New target');
        expect(f.machines()[0].state.claims).toHaveLength(0);
        expect(
          (await recoverState(statePath, ledgerPath)).pendingIntents,
        ).toHaveLength(0);
      } finally {
        await f.hooks.dispose?.();
        await rm(directory, {recursive: true, force: true});
      }
    });
  }
}

test('an accepted checkpoint survives replay and archival with its full text', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'checkpoint-text-'));
  const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
  let f = await open(directory);
  const marker = 'Measurements complete';
  const summary = 'record '.repeat(1000) + marker;
  try {
    await f.command('Record the drift');
    expect((await f.command('checkpoint ' + summary)).ok).toBe(true);
    expect((await f.command('history')).text).toContain(marker);
    const saved = (await recoverState(statePath, ledgerPath)).goals[0];
    expect(saved.lastCheckpoint?.summary.endsWith(marker)).toBe(true);
    expect(saved.lastCheckpoint?.summary).toBe(summary);
    expect(saved.checkpoints.at(-1) ?? null).toEqual(saved.lastCheckpoint);
    await f.hooks.dispose?.();
    f = await open(directory);
    expect((await f.command('history')).text).toContain(summary);
    expect((await f.command('status --verbose')).text).toContain(summary);
    expect((await f.command('clear')).ok).toBe(true);
    await f.hooks.dispose?.();
    f = await open(directory);
    expect((await f.command('history')).text).toContain(summary);
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const interrupted of ['pause', 'rearm', 'edit']) {
  test(`recovery keeps the original block through an interrupted ${interrupted}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'claim-retry-'));
    const {ledgerPath, statePath} = sessionStatePaths(directory, sid);
    let f = await open(directory);
    try {
      await f.command('Original --max-blocked-turns 1');
      const tool = f.hooks.tool!.update_goal as ToolDefinition;
      await tool.execute({status: 'blocked'}, {sessionID: sid});
      await f.hooks.dispose?.();
      if (interrupted === 'pause')
        await copyFile(statePath, statePath + '.prior');
      f = await open(directory);
      if (interrupted === 'edit') {
        await rename(ledgerPath, ledgerPath + '.prior');
        await mkdir(ledgerPath);
        expect((await f.command('edit New target')).ok).toBe(false);
        await rm(ledgerPath, {recursive: true});
        await rename(ledgerPath + '.prior', ledgerPath);
      } else {
        if (interrupted === 'rearm') {
          await copyFile(statePath, statePath + '.prior');
          const [m] = f.machines();
          await m.transition('active', {
            source: 'idle-handler',
            keepRecoveryBudget: true,
            detail: 'Restored idle',
          });
        }
        await f.hooks.dispose?.();
        await copyFile(statePath + '.prior', statePath);
        f = await open(directory);
      }
      await f.idle();
      expect(f.requests).toHaveLength(0);
      expect(f.machines()[0].state.condition).toBe('Original');
      expect(f.machines()[0].state.status).toBe('blocked');
      expect(
        (await recoverState(statePath, ledgerPath)).pendingIntents,
      ).toHaveLength(0);
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}
