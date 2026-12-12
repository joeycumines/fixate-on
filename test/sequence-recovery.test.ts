import {expect, test} from 'bun:test';
import {copyFile, mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {sid, open} from './fixtures/sequence-session.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {
  appendWalEntry,
  createCommittedEntry,
  recoverState,
  writeStateFile,
} from '../src/persistence-wal.ts';
import {createGoalState} from '../src/state-machine.ts';
import {deferred} from './wait-for.ts';

for (const action of ['advance', 'pause', 'clear']) {
  test(`a live sequence retries a spent budget after snapshot repair and honors ${action}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sequence-repair-'));
    const {statePath, ledgerPath} = sessionStatePaths(directory, sid);
    const f = await open(directory);
    try {
      await f.command('sequence Gather; Review; Send');
      await f.command('Gather revised --token-budget 1');
      const [head, next, tail] = f.machines();
      await f.hooks.event!({
        type: 'message.updated',
        sessionID: sid,
        properties: {
          info: {id: 'cost', role: 'assistant', tokens: {input: 40, output: 5}},
        },
      });
      await rename(statePath, statePath + '.prior');
      await mkdir(statePath);
      await f.idle();
      await f.idle();
      expect(head.state.status).toBe('budgetLimited');
      expect(next.state.stopReason).toBe('queued');
      expect(f.requests).toHaveLength(0);
      await rm(statePath, {recursive: true});
      await rename(statePath + '.prior', statePath);
      if (action !== 'advance')
        await f.command(action + ' ' + next.state.goalId);
      await f.idle();
      expect(tail.state.stopReason).toBe('queued');
      expect(f.requests).toHaveLength(action === 'advance' ? 1 : 0);
      const saved = await recoverState(statePath, ledgerPath);
      const second = saved.goals.find(g => g.goalId === next.state.goalId);
      if (action === 'advance') {
        expect(second?.status).toBe('active');
        expect(JSON.stringify(f.requests[0])).toContain('Review');
        expect(saved.focusedGoalIds).toContainEqual({
          sessionID: sid,
          goalId: next.state.goalId,
        });
      } else if (action === 'pause')
        expect(second?.stopReason).toBe('explicit pause');
      else expect(second).toBeUndefined();
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const action of [
  'promote',
  'pause',
  'replace',
  'clear queued',
  'clear promoted',
]) {
  const stop = action === 'pause';
  test(`recovery during budget wrap-up: ${action}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pipeline-crash-'));
    const backup = join(directory, 'copy');
    const pending = deferred<void>(),
      release = deferred<void>();
    const original = await open(directory, async () => {
      pending.resolve();
      await release.promise;
    });
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    let settling: Promise<void> | undefined;
    try {
      await original.command('sequence Gather; Review; Send');
      await original.command('Gather revised --token-budget 1');
      const [head, queued, third] = original.machines();
      await original.command('focus 3');
      await original.hooks.event!({
        type: 'message.updated',
        sessionID: sid,
        properties: {
          info: {id: 'cost', role: 'assistant', tokens: {input: 40, output: 5}},
        },
      });
      settling = original.idle();
      await Promise.race([
        pending.promise,
        settling.then(() => {
          throw new Error('Expected a budget wrap-up');
        }),
      ]);
      expect(head.state.status).toBe('budgetLimited');
      expect(queued.state.stopReason).toBe('queued');
      if (action === 'replace') {
        await original.command('focus 2');
        await original.command('Revised check');
      }
      const second = original.machines()[1];
      if (action === 'replace')
        expect(second.state.condition).toBe('Revised check');
      if (action === 'clear promoted') {
        release.resolve();
        await settling;
        expect(second.state.status).toBe('active');
        await original.command('clear ' + second.state.goalId);
      }
      if (action === 'clear queued')
        await original.command('clear ' + second.state.goalId);
      if (stop) await original.command('pause 2');
      const paths = sessionStatePaths(directory, sid),
        saved = sessionStatePaths(backup, sid);
      await mkdir(saved.sessionDir, {recursive: true});
      await copyFile(paths.statePath, saved.statePath);
      await copyFile(paths.ledgerPath, saved.ledgerPath);
      release.resolve();
      await settling;
      if (action === 'clear queued')
        expect(third.state.stopReason).toBe('queued');
      else expect(second.state.status).toBe(stop ? 'paused' : 'active');
      restored = await open(backup);
      expect(restored.requests).toHaveLength(0);
      await restored.idle();
      const recover = await recoverState(saved.statePath, saved.ledgerPath);
      if (action === 'clear promoted' || action === 'clear queued') {
        expect(recover.goals.map(g => [g.goalId, g.stopReason])).toEqual([
          [third.state.goalId, 'queued'],
        ]);
        expect(restored.requests).toHaveLength(0);
        return;
      }
      const next = recover.goals.find(g => g.goalId === second.state.goalId)!;
      expect(next.status).toBe(stop ? 'paused' : 'active');
      expect(next.stopReason).toBe(stop ? 'explicit pause' : '');
      expect(
        recover.goals.find(g => g.goalId === third.state.goalId)?.stopReason,
      ).toBe('queued');
      expect(restored.requests).toHaveLength(stop ? 0 : 1);
      if (!stop)
        expect(recover.focusedGoalIds).toContainEqual({
          sessionID: sid,
          goalId: second.state.goalId,
        });
    } finally {
      release.resolve();
      await settling;
      await original.hooks.dispose?.();
      await restored?.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const removed of [false, true])
  test(`a durably complete head propagates its turn boundary and archives once after restart (removed: ${removed})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sequence-complete-'));
    let f: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const head = createGoalState(sid, 'First', {mode: 'ordered'});
      head.status = 'complete';
      head.finishedAt = Date.now();
      head.lastAssistantMessageID = 'head-answer';
      const next = createGoalState(sid, 'Second', {
        mode: 'ordered',
        queued: true,
      });
      const tail = createGoalState(sid, 'Third', {
        mode: 'ordered',
        queued: true,
      });
      const paths = sessionStatePaths(dir, sid);
      await writeStateFile(
        paths.statePath,
        [head, next, tail],
        [],
        [sid],
        [],
        [],
        [
          {
            sessionID: sid,
            goalId: head.goalId,
            startedAt: Date.now(),
            kind: 'settle-complete',
            revision: head.revision,
            targetStatus: 'complete',
          },
        ],
      );
      if (removed) {
        next.status = 'active';
        next.stopReason = '';
        next.lastTriagedAssistantMessageID = 'head-answer';
        next.revision++;
        await appendWalEntry(
          paths.ledgerPath,
          createCommittedEntry(
            next,
            {
              goalId: next.goalId,
              blockedReason: '',
              stopReason: '',
              fromStatus: 'paused',
              toStatus: 'active',
              source: 'idle-handler',
              detail: 'promoted',
            },
            paths.ledgerPath,
          ),
        );
        await appendWalEntry(
          paths.ledgerPath,
          createCommittedEntry(
            head,
            {
              goalId: head.goalId,
              blockedReason: '',
              stopReason: '',
              fromStatus: 'complete',
              toStatus: 'complete',
              source: 'idle-handler',
              detail: 'removed',
            },
            paths.ledgerPath,
            true,
          ),
        );
      }
      for (let iteration = 0; iteration < 2; iteration++) {
        f = await open(dir);
        const state = await recoverState(paths.statePath, paths.ledgerPath);
        expect(state.goals.map(g => g.stopReason)).toEqual([
          'recovery',
          'queued',
        ]);
        expect(state.goals[0].lastTriagedAssistantMessageID).toBe(
          'head-answer',
        );
        expect(
          state.results.filter(
            r => r.goalId === head.goalId && r.state === 'achieved',
          ),
        ).toHaveLength(1);
        expect(state.settlementReceipts[0].completedAt).toBeGreaterThan(0);
        expect(f.requests).toHaveLength(0);
        await f.hooks.dispose?.();
        f = undefined;
      }
    } finally {
      await f?.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });

test('settling a parallel goal cannot reuse the terminal predecessor of a cleared step', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pipeline-unrelated-'));
  const f = await open(directory);
  try {
    const charge = async (id: string) => {
      await f.hooks.event!({
        type: 'message.updated',
        sessionID: sid,
        properties: {
          info: {id, role: 'assistant', tokens: {input: 40, output: 5}},
        },
      });
      await f.idle();
    };
    await f.command('sequence Gather; Review; Send');
    await f.command('Gather revised --token-budget 1');
    const [head, review, send] = f.machines();
    await charge('first');
    expect(head.state.status).toBe('budgetLimited');
    expect(review.state.status).toBe('active');
    await f.command('clear ' + review.state.goalId);
    await f.command('add Extra --token-budget 1');
    const extra = f.machines().at(-1)!;
    expect(extra.state.condition).toBe('Extra');
    expect(send.state.stopReason).toBe('queued');
    await charge('extra');
    expect(extra.state.status).toBe('budgetLimited');
    expect(send.state.stopReason).toBe('queued');
    expect(send.state.status).toBe('paused');
    expect(f.runtime.focusedGoalId.get(sid)).toBe(extra.state.goalId);
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const source of ['focus checkpoint', 'lagging snapshot'] as const) {
  test(`sequence restored from its first ${source} still replaces and advances the head`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sequence-creation-'));
    const backup = join(directory, 'copy');
    const paths = sessionStatePaths(directory, sid),
      saved = sessionStatePaths(backup, sid);
    const original = await open(directory);
    const persist = SessionStateManager.prototype.persist;
    let captured = false;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await mkdir(saved.sessionDir, {recursive: true});
      if (source === 'lagging snapshot')
        await writeStateFile(saved.statePath, [], [], [], [], []);
      SessionStateManager.prototype.persist = async function (
        sessionID,
        ...args
      ) {
        const result = await persist.call(this, sessionID, ...args);
        if (
          !captured &&
          sessionID === sid &&
          this.listMachines(sessionID).length
        ) {
          captured = true;
          if (source === 'focus checkpoint')
            await copyFile(paths.statePath, saved.statePath);
          await copyFile(paths.ledgerPath, saved.ledgerPath);
        }
        return result;
      };
      await original.command('sequence Gather; Review; Send');
      SessionStateManager.prototype.persist = persist;
      expect(captured).toBe(true);
      if (source === 'focus checkpoint') {
        const snapshot = await Bun.file(saved.statePath).json();
        expect(snapshot.sessionOrdered).toContain(sid);
      }
      restored = await open(backup);
      expect(restored.runtime.sessionOrdered.has(sid)).toBe(true);
      expect(restored.runtime.focusedGoalId.get(sid)).toBe(
        original.machines()[0].state.goalId,
      );
      await restored.command('First revision --token-budget 1');
      const [head, second, third] = restored.machines();
      expect([
        head.state.condition,
        second.state.condition,
        third.state.condition,
      ]).toEqual(['First revision', 'Review', 'Send']);
      await restored.hooks.event!({
        type: 'message.updated',
        sessionID: sid,
        properties: {
          info: {
            id: 'charge',
            role: 'assistant',
            tokens: {input: 40, output: 5},
          },
        },
      });
      await restored.idle();
      expect(head.state.status).toBe('budgetLimited');
      expect(second.state.status).toBe('active');
      expect(third.state.stopReason).toBe('queued');
    } finally {
      SessionStateManager.prototype.persist = persist;
      await restored?.hooks.dispose?.();
      await original.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

test('a failed add reports the creation failure and leaves the previous goal focused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'add-rollback-'));
  const f = await open(dir);
  const {ledgerPath} = sessionStatePaths(dir, sid);
  try {
    await f.command('Prior');
    const [prior] = f.machines();
    await rename(ledgerPath, ledgerPath + '.prior');
    await mkdir(ledgerPath);
    const outcome = await f.command('add Unavailable');
    expect(outcome.ok).toBe(false);
    expect(outcome.rendered).not.toContain('Added and focused');
    expect(outcome.enteredActive).toBe(false);
    expect(f.machines()).toEqual([prior]);
    expect(f.runtime.focusedGoalId.get(sid)).toBe(prior.state.goalId);
    await rm(ledgerPath, {recursive: true});
    await rename(ledgerPath + '.prior', ledgerPath);
    expect((await f.command('add Available')).ok).toBe(true);
    expect(f.machines().map(m => m.state.condition)).toEqual([
      'Prior',
      'Available',
    ]);
  } finally {
    await f.hooks.dispose?.();
    await rm(dir, {recursive: true, force: true});
  }
});

for (const failed of ['Gather', 'Review', 'Send']) {
  test(`a sequence cannot start or be recovered from a prefix after failing to create ${failed}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sequence-failure-'));
    const backup = join(dir, 'copy');
    const paths = sessionStatePaths(dir, sid),
      copy = sessionStatePaths(backup, sid);
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    let restored: Awaited<ReturnType<typeof open>> | undefined,
      interrupted = false;
    try {
      await mkdir(copy.sessionDir, {recursive: true});
      await writeStateFile(copy.statePath, [], [], []);
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          !interrupted &&
          transition.source === 'create_goal' &&
          snapshot.condition === failed &&
          snapshot.sessionID === sid
        ) {
          interrupted = true;
          if (failed !== 'Gather')
            await copyFile(paths.ledgerPath, copy.ledgerPath);
          throw new Error('Creation interrupted');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const result = await f.command('sequence Gather; Review; Send');
      SessionStateManager.prototype.writeWalEntry = write;
      expect(interrupted).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.enteredActive).toBe(false);
      expect(f.machines()).toHaveLength(0);
      expect(f.runtime.sessionOrdered.has(sid)).toBe(false);
      await f.idle();
      expect(f.requests).toHaveLength(0);
      expect(
        (await recoverState(paths.statePath, paths.ledgerPath)).goals,
      ).toHaveLength(0);
      restored = await open(backup);
      await restored.idle();
      expect(restored.machines()).toHaveLength(0);
      expect(restored.requests).toHaveLength(0);
      expect((await f.command('sequence Gather; Review; Send')).ok).toBe(true);
      expect(f.machines().map(m => m.state.condition)).toEqual([
        'Gather',
        'Review',
        'Send',
      ]);
    } finally {
      SessionStateManager.prototype.writeWalEntry = write;
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

test('settlement during a queued replacement promotes the replacement before the next step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sequence-interval-'));
  const f = await open(dir);
  const removed = deferred<void>(),
    settlement = deferred<void>(),
    release = deferred<void>();
  const persist = SessionStateManager.prototype.persist;
  const withLifecycle = SessionStateManager.prototype.withSessionLifecycle;
  let replace: Promise<unknown> | undefined, idle: Promise<unknown> | undefined;
  try {
    await f.command('sequence Gather; Review; Send');
    await f.command('Gather revised --token-budget 1');
    await f.command('focus 2');
    const [head, prior, last] = f.machines();
    let gap = false;
    SessionStateManager.prototype.persist = async function (id, ...rest) {
      const saved = await persist.call(this, id, ...rest);
      if (!gap && id === sid) {
        expect(this.listMachines(id)).toEqual([head, prior, last]);
        gap = true;
        removed.resolve();
        await release.promise;
      }
      return saved;
    };
    SessionStateManager.prototype.withSessionLifecycle = function (id, fn) {
      if (gap && id === sid) settlement.resolve();
      return withLifecycle.call(this, id, fn) as ReturnType<typeof fn>;
    };
    replace = f.command('Revise documents');
    await Promise.race([
      removed.promise,
      replace.then(() => {
        throw new Error('Missed replacement interval');
      }),
    ]);
    await f.hooks.event!({
      type: 'message.updated',
      sessionID: sid,
      properties: {
        info: {id: 'charge', role: 'assistant', tokens: {input: 40, output: 5}},
      },
    });
    idle = f.idle();
    await Promise.race([
      settlement.promise,
      idle.then(() => {
        throw new Error('Missed ordered settlement');
      }),
    ]);
    release.resolve();
    await Promise.all([replace, idle]);
    expect(head.state.status).toBe('budgetLimited');
    expect(f.machines()[1].state.condition).toBe('Revise documents');
    expect(f.machines()[1].state.status).toBe('active');
    expect(last.state.stopReason).toBe('queued');
  } finally {
    release.resolve();
    SessionStateManager.prototype.persist = persist;
    SessionStateManager.prototype.withSessionLifecycle = withLifecycle;
    await Promise.allSettled([replace, idle]);
    await f.hooks.dispose?.();
    await rm(dir, {recursive: true, force: true});
  }
});

for (const later of ['none', 'ledger', 'snapshot']) {
  test(`replay restores replacement focus and respects later choices from ${later}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replace-focus-'));
    const backup = join(dir, 'copy');
    const paths = sessionStatePaths(dir, sid),
      saved = sessionStatePaths(backup, sid);
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await f.command('sequence Gather; Review; Send');
      await mkdir(saved.sessionDir, {recursive: true});
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        await write.call(this, snapshot, phase, transition, removed);
        if (
          snapshot.sessionID === sid &&
          transition.source === 'create_goal' &&
          snapshot.condition === 'Gather revised'
        ) {
          await copyFile(paths.statePath, saved.statePath);
          await copyFile(paths.ledgerPath, saved.ledgerPath);
        }
      };
      await f.command('Gather revised');
      SessionStateManager.prototype.writeWalEntry = write;
      if (later !== 'none') {
        await f.command('focus 2');
        await copyFile(paths.ledgerPath, saved.ledgerPath);
        if (later === 'snapshot')
          await copyFile(paths.statePath, saved.statePath);
      }
      const expected = f.machines()[later === 'none' ? 0 : 1].state.goalId;
      expect(f.runtime.focusedGoalId.get(sid)).toBe(expected);
      restored = await open(backup);
      expect(restored.machines().map(m => m.state.condition)).toEqual([
        'Gather revised',
        'Review',
        'Send',
      ]);
      expect(restored.runtime.focusedGoalId.get(sid)).toBe(expected);
      await restored.command('pause');
      expect(
        restored.machines()[later === 'none' ? 0 : 1].state.stopReason,
      ).toBe('explicit pause');
      expect(restored.machines()[2].state.stopReason).toBe('queued');
      if (later === 'none') {
        await restored.idle();
        expect(restored.requests).toHaveLength(0);
      }
    } finally {
      SessionStateManager.prototype.writeWalEntry = write;
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const later of ['none', 'ledger', 'snapshot']) {
  test(`promotion restores the right pause target after a crash with later focus in ${later}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'promotion-focus-'));
    const backup = join(dir, 'copy');
    const paths = sessionStatePaths(dir, sid),
      saved = sessionStatePaths(backup, sid);
    const f = await open(dir);
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    const write = SessionStateManager.prototype.writeWalEntry;
    try {
      await mkdir(saved.sessionDir, {recursive: true});
      await f.command('sequence Gather; Review; Send');
      await f.command('Updated --token-budget 1');
      await f.command('focus 3');
      const [, review, send] = f.machines();
      await f.hooks.event!({
        type: 'message.updated',
        sessionID: sid,
        properties: {
          info: {
            id: 'charge',
            role: 'assistant',
            tokens: {input: 40, output: 5},
          },
        },
      });
      let copied = false;
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        await write.call(this, snapshot, phase, transition, removed);
        if (
          !copied &&
          snapshot.goalId === review.state.goalId &&
          snapshot.status === 'active' &&
          phase === 'committed'
        ) {
          await copyFile(paths.statePath, saved.statePath);
          await copyFile(paths.ledgerPath, saved.ledgerPath);
          copied = true;
        }
      };
      await f.idle();
      SessionStateManager.prototype.writeWalEntry = write;
      expect(copied).toBe(true);
      expect(f.runtime.focusedGoalId.get(sid)).toBe(review.state.goalId);
      if (later !== 'none') {
        await f.command('focus ' + send.state.goalId);
        await copyFile(paths.ledgerPath, saved.ledgerPath);
        if (later === 'snapshot')
          await copyFile(paths.statePath, saved.statePath);
      }
      const expected = later === 'none' ? review : send;
      expect(f.runtime.focusedGoalId.get(sid)).toBe(expected.state.goalId);
      restored = await open(backup);
      expect(restored.runtime.focusedGoalId.get(sid)).toBe(
        expected.state.goalId,
      );
      await restored.command('pause');
      const selected = restored
        .machines()
        .find(m => m.state.goalId === expected.state.goalId)!;
      expect(selected.state.stopReason).toBe('explicit pause');
      await restored.idle();
      expect(restored.requests).toHaveLength(later === 'none' ? 0 : 1);
    } finally {
      SessionStateManager.prototype.writeWalEntry = write;
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const action of ['bare', 'queued', 'sequence', 'post-write'] as const) {
  test(`failed ${action} replacement retains prior work across interrupted and normal restart`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replacement-rollback-'));
    const backup = join(dir, 'copy');
    const paths = sessionStatePaths(dir, sid),
      saved = sessionStatePaths(backup, sid);
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await f.command('sequence Gather; Review; Send');
      await f.command('checkpoint Original receipts matched');
      if (action !== 'bare') await f.command('focus 2');
      const selection = f.runtime.focusedGoalId.get(sid);
      const prior = [...f.machines()];
      const expected = prior.map(m => m.state.goalId);
      const full = action === 'sequence' || action === 'post-write';
      let failed = false;
      await mkdir(saved.sessionDir, {recursive: true});
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          !failed &&
          snapshot.sessionID === sid &&
          transition.source === 'create_goal' &&
          snapshot.condition === 'Revise'
        ) {
          failed = true;
          await copyFile(paths.statePath, saved.statePath);
          await copyFile(paths.ledgerPath, saved.ledgerPath);
          if (action === 'post-write')
            await write.call(this, snapshot, phase, transition, removed);
          throw new Error('Unable to append replacement');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const result = await f.command(
        full ? 'sequence Start over; Revise' : 'Revise',
      );
      SessionStateManager.prototype.writeWalEntry = write;
      expect(failed).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.enteredActive).toBe(false);
      expect(f.machines()).toEqual(prior);
      expect(f.runtime.focusedGoalId.get(sid)).toBe(selection);
      expect(f.runtime.sessionArchive.get(sid) ?? []).toHaveLength(0);
      await f.hooks.dispose?.();
      for (const root of [backup, dir]) {
        restored = await open(root);
        const recovered = restored.machines().map(m => m.state);
        expect(recovered.map(g => g.goalId)).toEqual(expected);
        expect(recovered[0].lastCheckpoint?.summary).toBe(
          'Original receipts matched',
        );
        expect(recovered.slice(1).map(g => g.stopReason)).toEqual([
          'queued',
          'queued',
        ]);
        expect(restored.runtime.focusedGoalId.get(sid)).toBe(selection);
        expect(restored.runtime.sessionOrdered.has(sid)).toBe(true);
        expect(restored.runtime.sessionArchive.get(sid) ?? []).toHaveLength(0);
        await restored.hooks.dispose?.();
        restored = undefined;
      }
    } finally {
      SessionStateManager.prototype.writeWalEntry = write;
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const failed of [true, false]) {
  test(`a stop during replacement also covers the ${failed ? 'restored' : 'new'} goal`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replacement-stop-'));
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    let replacing: Promise<unknown> | undefined,
      stopping: Promise<unknown> | undefined;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await f.command('Gather');
      const original = f.machines()[0];
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.sessionID === sid &&
          snapshot.condition === 'Revise' &&
          transition.source === 'create_goal'
        ) {
          held.resolve();
          await release.promise;
          if (failed) throw new Error('Write interrupted');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const result = f.command('Revise');
      replacing = result;
      await Promise.race([
        held.promise,
        result.then(() => {
          throw new Error('Missed creation barrier');
        }),
      ]);
      stopping = f.hooks['chat.message']!(
        {sessionID: sid},
        {parts: [{type: 'text', text: 'stop'}]},
      );
      release.resolve();
      await Promise.all([result, stopping]);
      SessionStateManager.prototype.writeWalEntry = write;
      // The later stop supersedes a successful creation before dispatch.
      expect((await result).enteredActive).toBe(false);
      expect((await result).text).toContain(
        failed ? 'Goal creation failed' : 'older kickoff was cancelled',
      );
      const [live] = f.machines();
      expect(live === original).toBe(failed);
      expect(live.state.stopReason).toBe('explicit pause');
      await f.idle();
      expect(f.requests).toHaveLength(0);
      await f.hooks.dispose?.();
      restored = await open(dir);
      await restored.idle();
      expect(restored.machines()[0].state.stopReason).toBe('explicit pause');
      expect(restored.requests).toHaveLength(0);
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await Promise.allSettled([replacing, stopping]);
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const path of ['active', 'promotion', 'archive']) {
  test(
    'restart isolates a failed ' +
      path +
      ' from healthy sessions and retries after repair',
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'isolated-restart-'));
      const paths = sessionStatePaths(directory, 'broken'),
        healthy = sessionStatePaths(directory, sid);
      const head = createGoalState('broken', 'Phase one'),
        queued = createGoalState('broken', 'Phase two');
      const other = createGoalState(sid, 'Healthy');
      if (path !== 'active') {
        head.status = 'complete';
        head.successorStepId = queued.goalId;
        queued.status = 'paused';
        queued.stopReason = 'queued';
      }
      let f: Awaited<ReturnType<typeof open>> | undefined;
      try {
        await mkdir(paths.sessionDir, {recursive: true});
        await mkdir(healthy.sessionDir, {recursive: true});
        expect(await writeStateFile(healthy.statePath, [other], [], [])).toBe(
          true,
        );
        expect(
          await writeStateFile(
            paths.statePath,
            path === 'promotion' ? [head, queued] : [head],
            [],
            path === 'promotion' ? ['broken'] : [],
          ),
        ).toBe(true);
        await mkdir(paths.ledgerPath);
        f = await open(directory);
        expect(f.runtime.canDriveSession!('broken')).toBe(false);
        expect(f.runtime.canDriveSession!(sid)).toBe(true);
        await f.hooks.event!({type: 'session.idle', sessionID: 'broken'});
        expect(f.requests).toHaveLength(0);
        await f.idle();
        expect(f.requests).toHaveLength(1);
        expect(JSON.stringify(f.requests[0])).toContain('Healthy');
        await f.hooks.dispose?.();
        await rm(paths.ledgerPath, {recursive: true});
        f = await open(directory);
        expect(f.runtime.canDriveSession!('broken')).toBe(true);
        await f.hooks.event!({type: 'session.idle', sessionID: 'broken'});
        expect(f.requests).toHaveLength(path === 'archive' ? 0 : 1);
        if (path !== 'archive')
          expect(JSON.stringify(f.requests[0])).toContain(
            path === 'promotion' ? 'Phase two' : 'Phase one',
          );
        const saved = await recoverState(paths.statePath, paths.ledgerPath);
        expect(saved.results.map(r => r.goalId)).toEqual(
          path === 'active' ? [] : [head.goalId],
        );
      } finally {
        await f?.hooks.dispose?.();
        await rm(directory, {recursive: true, force: true});
      }
    },
  );
}
