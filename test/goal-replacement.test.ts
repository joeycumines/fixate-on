import {expect, test} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {sid, open} from './fixtures/sequence-session.ts';
import {deferred} from './wait-for.ts';

for (const command of ['clear', 'checkpoint Partial totals', 'pause']) {
  test(`a concurrent ${command} cannot act on a temporarily exposed sibling`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replacement-sibling-'));
    const f = await open(dir);
    const save = SessionStateManager.prototype.persist;
    const held = deferred<void>(),
      release = deferred<void>();
    let changing: Promise<unknown> | undefined,
      control: Promise<unknown> | undefined;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await f.command('Gather');
      await f.command('add Review');
      const [first, previous] = f.machines();
      let once = true;
      SessionStateManager.prototype.persist = async function (id, ...args) {
        if (id === sid && once) {
          once = false;
          held.resolve();
          await release.promise;
        }
        return save.call(this, id, ...args);
      };
      changing = f.command('Revise');
      await Promise.race([
        held.promise,
        changing.then(() => {
          throw new Error('Missed checkpoint');
        }),
      ]);
      const choice = f.command(command);
      control = choice;
      release.resolve();
      await Promise.all([changing, control]);
      SessionStateManager.prototype.persist = save;
      expect((await choice).ok).toBe(command !== 'clear');
      expect(f.machines().map(m => m.state.condition)).toEqual([
        'Gather',
        'Revise',
      ]);
      expect(f.machines()[0]).toBe(first);
      expect(first.state.status).toBe('active');
      expect(first.state.lastCheckpoint).toBeNull();
      expect(f.machines()).not.toContain(previous);
      const revised = f.machines()[1].state;
      expect(revised.status).toBe(command === 'pause' ? 'paused' : 'active');
      if (command.startsWith('checkpoint'))
        expect(revised.lastCheckpoint?.summary).toBe('Partial totals');
      await f.hooks.dispose?.();
      restored = await open(dir);
      expect(restored.machines().map(m => m.state.goalId)).toEqual([
        first.state.goalId,
        revised.goalId,
      ]);
      expect(restored.runtime.focusedGoalId.get(sid)).toBe(revised.goalId);
    } finally {
      release.resolve();
      SessionStateManager.prototype.persist = save;
      await Promise.allSettled([changing, control]);
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const verb of ['edit', 'checkpoint']) {
  test(`a named ${verb} missing its text never uses the ID as another goal's operand`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'named-dialog-'));
    const f = await open(dir);
    try {
      await f.command('Gather');
      await f.command('add Review');
      await f.command('pause');
      const [a, b] = f.machines();
      for (const id of [a.state.goalId, crypto.randomUUID()]) {
        const request = await f.command(`${verb} ${id}    `);
        expect(request.ok).toBe(false);
        expect(request.enteredActive).toBe(false);
      }
      expect(a.state.condition).toBe('Gather');
      expect(b.state.condition).toBe('Review');
      expect(b.state.status).toBe('paused');
      expect(b.state.lastCheckpoint).toBeNull();
      expect(a.state.lastCheckpoint).toBeNull();
    } finally {
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

test('an idle cannot consume recovery during a failed replacement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'replacement-recovery-'));
  const first = await open(dir);
  await first.command('Gather');
  await first.hooks.dispose?.();
  const f = await open(dir);
  const write = SessionStateManager.prototype.writeWalEntry;
  const held = deferred<void>(),
    release = deferred<void>();
  let changing: Promise<unknown> | undefined;
  try {
    expect(f.machines()[0].state.stopReason).toBe('recovery');
    expect(f.runtime.recoveryPendingSessions.has(sid)).toBe(true);
    SessionStateManager.prototype.writeWalEntry = async function (
      snapshot,
      phase,
      transition,
      removed,
    ) {
      if (
        snapshot.sessionID === sid &&
        transition.source === 'create_goal' &&
        snapshot.condition === 'Revise'
      ) {
        held.resolve();
        await release.promise;
        throw new Error('Controlled failure');
      }
      return write.call(this, snapshot, phase, transition, removed);
    };
    const change = f.command('Revise');
    changing = change;
    await Promise.race([
      held.promise,
      change.then(() => {
        throw new Error('Missed replacement');
      }),
    ]);
    await f.idle();
    release.resolve();
    expect((await change).ok).toBe(false);
    expect(f.requests).toHaveLength(0);
    await f.idle();
    expect(f.machines()[0].state.condition).toBe('Gather');
    expect(f.machines()[0].state.status).toBe('active');
    expect(f.requests).toHaveLength(1);
  } finally {
    release.resolve();
    SessionStateManager.prototype.writeWalEntry = write;
    await changing;
    await f.hooks.dispose?.();
    await rm(dir, {recursive: true, force: true});
  }
});

test('bare clear does not wipe new work that arrived while removing its target', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'clear-next-'));
  const f = await open(dir);
  const remove = SessionStateManager.prototype.removeGoal;
  const held = deferred<void>(),
    release = deferred<void>();
  let clearing: Promise<unknown> | undefined;
  try {
    await f.command('Gather');
    SessionStateManager.prototype.removeGoal = async function (id, ...args) {
      await remove.call(this, id, ...args);
      if (id === sid) {
        held.resolve();
        await release.promise;
      }
    };
    const clear = f.command('clear');
    clearing = clear;
    await Promise.race([
      held.promise,
      clear.then(() => {
        throw new Error('Missed clear');
      }),
    ]);
    const next = await f.command('Record totals');
    expect(next.ok).toBe(true);
    release.resolve();
    expect((await clear).ok).toBe(true);
    expect(f.machines().map(m => m.state.condition)).toEqual(['Record totals']);
    expect(f.runtime.focusedGoalId.get(sid)).toBe(next.targetGoalId);
    expect(f.machines()[0].state.status).toBe('active');
  } finally {
    release.resolve();
    SessionStateManager.prototype.removeGoal = remove;
    await clearing;
    await f.hooks.dispose?.();
    await rm(dir, {recursive: true, force: true});
  }
});

for (const mode of [
  'queued',
  'sequence',
  'note',
  'waiting',
  'host',
  'stale',
  'chat-after-host',
] as const) {
  test(`stops during replacement cover the correct work: ${mode}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replacement-stop-'));
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    let change: Promise<unknown> | undefined,
      next: Promise<unknown> | undefined;
    try {
      const queued = mode === 'queued';
      await f.command(queued ? 'sequence A; B; C' : 'A');
      if (queued) await f.command('focus 2');
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.sessionID === sid &&
          snapshot.condition === 'Change' &&
          transition.source === 'create_goal'
        ) {
          held.resolve();
          await release.promise;
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const sequence = ['sequence', 'host', 'chat-after-host'].includes(mode);
      const current = f.command(sequence ? 'sequence Change; D; E' : 'Change');
      change = current;
      await Promise.race([
        held.promise,
        current.then(() => {
          throw Error('missed replacement');
        }),
      ]);
      if (mode === 'waiting') next = f.command('sequence Later; Last');
      const chat = (text: string) =>
        f.hooks['chat.message']!(
          {
            sessionID: sid,
            messageID: text,
            eventCreatedAt: mode === 'stale' ? 1 : Date.now(),
          },
          {parts: [{type: 'text', text}]},
        );
      if (mode === 'host' || mode === 'chat-after-host') {
        const at = Date.now();
        const interrupt = (created: number) =>
          f.hooks.event!(
            {
              type: 'session.execution.interrupted',
              sessionID: sid,
              properties: {reason: 'user'},
            },
            undefined,
            m => m.acceptsHostInput(created),
          );
        const stop = interrupt(at);
        const human = mode === 'chat-after-host' ? chat('stop') : undefined;
        const delayed = interrupt(1);
        release.resolve();
        await Promise.all([stop, delayed, human]);
      } else {
        const stop = chat('stop');
        const ordinary =
          mode === 'note' || mode === 'waiting'
            ? chat('What is the plan?')
            : undefined;
        release.resolve();
        await Promise.all([stop, ordinary]);
      }
      const result = await current;
      await next;
      const goals = f.machines().map(m => m.snapshot());
      expect(result.ok).toBe(true);
      expect(goals.map(g => g.condition)).toEqual(
        mode === 'waiting'
          ? ['Later', 'Last']
          : queued
            ? ['A', 'Change', 'C']
            : sequence
              ? ['Change', 'D', 'E']
              : ['Change'],
      );
      const expected =
        mode === 'stale'
          ? ['']
          : mode === 'host'
            ? ['execution interrupted', 'queued', 'queued']
            : goals.map(() => 'explicit pause');
      expect(goals.map(g => g.stopReason)).toEqual(expected);
      expect(goals.map(g => g.status)).toEqual(
        goals.map(() => (mode === 'stale' ? 'active' : 'paused')),
      );
      if (mode !== 'stale') expect(result.enteredActive).toBe(false);
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await Promise.allSettled([change, next]);
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const restart of [false, true]) {
  test(`clearing the predecessor explains how to start a surviving queued step${restart ? ' after restart' : ''}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'queued-without-head-'));
    let f = await open(dir);
    try {
      await f.command('sequence Gather; Review');
      const [head, second] = f.machines();
      await f.command('focus 2');
      const start = () => 'resume ' + f.machines()[0].state.goalId;
      expect((await f.command('status')).text).not.toContain('/goal resume');
      const cleared = await f.command('clear ' + head.state.goalId);
      expect(cleared.text).toContain('/goal resume ' + second.state.goalId);
      if (restart) {
        await f.hooks.dispose?.();
        f = await open(dir);
      }
      await f.idle();
      expect(f.requests).toHaveLength(0);
      for (const report of ['status', 'status --full', 'list']) {
        const text = (await f.command(report)).text;
        expect(text).toContain('/goal ' + start());
        expect(text).not.toContain('starts automatically');
      }
      const replaced = await f.command('Inspect updated documents');
      expect(replaced.ok).toBe(true);
      expect(replaced.enteredActive).toBe(false);
      expect(replaced.text).toContain('/goal ' + start());
      expect((await f.command('list')).text).toContain('/goal ' + start());
      const another = await f.command('Compare totals');
      expect(another.enteredActive).toBe(false);
      expect(another.text).toContain('/goal ' + start());
      expect(f.machines()[0].state.goalId).not.toBe(second.state.goalId);
      expect(f.requests).toHaveLength(0);
      const started = await f.command(start());
      expect(started.enteredActive).toBe(true);
      expect(f.machines()[0].state.status).toBe('active');
    } finally {
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const invalid of ['"    "', "add '   '", 'sequence `   `; ""']) {
  test(`a blank ${invalid} leaves live goals and focus intact`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'quoted-goal-'));
    const f = await open(directory);
    try {
      await f.command('Gather');
      await f.command('add Review');
      const expected = f.machines().map(machine => machine.snapshot());
      expect(expected).toHaveLength(2);
      expect((await f.command(invalid)).ok).toBe(false);
      expect(f.machines().map(machine => machine.snapshot())).toEqual(expected);
      expect(f.runtime.focusedGoalId.get(sid)).toBe(expected[1].goalId);
    } finally {
      await f.hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}

for (const setup of ['empty', 'existing', 'rejected'] as const) {
  test(`a concurrent add waits for replacement to settle (${setup})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'add-after-replacement-'));
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    let restored: Awaited<ReturnType<typeof open>> | undefined;
    try {
      if (setup !== 'empty') await f.command('First');
      if (setup === 'rejected')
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
          )
            throw Error('Failed on purpose');
          return write.call(this, snapshot, phase, transition, removed);
        };
      const [changed, added] = await Promise.all([
        f.command('Revise'),
        f.command('add Extra'),
      ]);
      SessionStateManager.prototype.writeWalEntry = write;
      expect(changed.ok).toBe(setup !== 'rejected');
      expect(added.ok).toBe(true);
      const current = f.machines();
      expect(current.map(m => m.state.condition)).toEqual([
        setup === 'rejected' ? 'First' : 'Revise',
        'Extra',
      ]);
      expect(added.targetGoalId).toBe(current[1].state.goalId);
      expect(f.runtime.focusedGoalId.get(sid)).toBe(added.targetGoalId);
      await f.hooks.dispose?.();
      restored = await open(dir);
      expect(restored.machines().map(m => m.state.goalId)).toEqual(
        current.map(m => m.state.goalId),
      );
      expect(restored.runtime.focusedGoalId.get(sid)).toBe(added.targetGoalId);
    } finally {
      SessionStateManager.prototype.writeWalEntry = write;
      await restored?.hooks.dispose?.();
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

for (const finalStop of [false, true]) {
  test(`overlapping resumes honor the latest untimed input during replacement (last stop ${finalStop})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'replacement-resumes-'));
    const f = await open(dir);
    const write = SessionStateManager.prototype.writeWalEntry;
    const held = deferred<void>(),
      release = deferred<void>();
    const pending: Promise<unknown>[] = [];
    try {
      await f.command('Start');
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.sessionID === sid &&
          snapshot.condition === 'Change' &&
          transition.source === 'create_goal'
        ) {
          held.resolve();
          await release.promise;
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const created = Date.now();
      const command = (args: string) =>
        f.runtime.executeSlashCommand!(
          {sessionID: sid, command: 'goal', arguments: args},
          {
            skipKickoff: true,
            skipReplayRecord: true,
            userCommandStartedAt: created,
          },
        );
      const stop = (messageID: string) =>
        f.hooks['chat.message']!(
          {sessionID: sid, messageID},
          {parts: [{type: 'text', text: 'stop'}]},
        );
      pending.push(command('Change'));
      await held.promise;
      pending.push(command('resume'), stop('old'));
      const latest = command('resume');
      pending.push(latest);
      if (finalStop) pending.push(stop('new'));
      release.resolve();
      await Promise.all(pending);
      expect((await latest).ok).toBe(true);
      const goal = f.machines()[0].state;
      expect(goal.condition).toBe('Change');
      expect(goal.status).toBe(finalStop ? 'paused' : 'active');
      expect(goal.stopReason).toBe(finalStop ? 'explicit pause' : '');
      if (!finalStop) {
        await stop('fresh');
        expect(f.machines()[0].state.stopReason).toBe('explicit pause');
      }
    } finally {
      release.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await Promise.allSettled(pending);
      await f.hooks.dispose?.();
      await rm(dir, {recursive: true, force: true});
    }
  });
}

test('a superseded replacement still releases every waiter of its ready promise', async () => {
  const {GoalReplacement} = await import('../src/goal-replacement.ts');
  const {createRuntimeState} = await import('../src/session-runtime.ts');
  const runtime = createRuntimeState();
  const mgr = {
    runtime,
    maxArchived: 10,
    persistedState: {goals: []},
  } as unknown as import('../src/session-lifecycle-types.ts').SessionLifecycleHost;
  const first = new GoalReplacement(mgr, 'ses_superseded');
  const second = new GoalReplacement(mgr, 'ses_superseded');
  expect(runtime.pendingReplacements.get('ses_superseded')).toBe(second);
  let released = false;
  void first.ready.then(() => {
    released = true;
  });
  first.finish();
  await first.ready;
  expect(released).toBe(true);
  // The newer replacement keeps ownership until it finishes.
  expect(runtime.pendingReplacements.get('ses_superseded')).toBe(second);
  second.finish();
  expect(runtime.pendingReplacements.has('ses_superseded')).toBe(false);
});
