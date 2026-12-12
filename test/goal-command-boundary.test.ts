import {mkdir, mkdtemp, rename, rm} from 'node:fs/promises';
import {open, sid} from './fixtures/sequence-session.ts';
import {sessionStatePaths} from '../src/session-paths.ts';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import {expect, test} from 'bun:test';
import {handleCommandOutcome} from '../src/commands.ts';
import {createLoopPolicy} from '../src/continuation-loop.ts';
import {createHooks} from '../src/hooks.ts';
import {processIdleEvent} from '../src/hooks-idle.ts';
import type {HookDeps, SessionContext} from '../src/hooks-types.ts';
import {deserializeGoal, serializeGoal} from '../src/persistence.ts';
import {createKickoffWiring} from '../src/plugin-kickoff.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {
  createRuntimeState,
  DEFAULT_GOAL_OPTIONS,
} from '../src/session-runtime.ts';
import {handleCreateGoal} from '../src/tools.ts';
import {deferred} from './wait-for.ts';

test('quoted shell options survive set and add without changing limits or confusing replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'quoted-flags-'));
  const f = await open(directory);
  try {
    const first = await f.command(
      '"Document --max-turns 5 without setting it" --success "run tool --arg=value"',
    );
    expect(first.ok).toBe(true);
    expect(f.machines()[0].state).toMatchObject({
      condition: 'Document --max-turns 5 without setting it',
      maxTurns: 0,
      successCriteria: 'run tool --arg=value',
    });
    const next = await f.command(
      "add Don't overlook `run --arg=x` --constraints='keep --ptr=y' --max-turns=6",
    );
    expect(next.ok).toBe(true);
    expect(f.machines()[1].state).toMatchObject({
      condition: "Don't overlook `run --arg=x`",
      constraints: 'keep --ptr=y',
      maxTurns: 6,
    });
    const before = f.machines().map(m => m.state.goalId);
    for (const bad of [
      'Fix docs --max_turns 7',
      'Fix docs --cooldown-ms2=1',
      'Fix docs --success --max_turns=12',
      '"Incomplete quote --max-turns 1',
      'Revise --success "Done", --max-turns 2 --constraints "no change"',
      'add Revise --success="Done"tail --bogus --pointer "report.md"',
      'sequence Report; "resample; compare',
      "sequence 'Inspect; check",
      'sequence First; Second `unfinished',
    ]) {
      expect((await f.command(bad)).ok).toBe(false);
      expect(f.machines().map(m => m.state.goalId)).toEqual(before);
    }
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

test('escaped delimiters preserve a shell expression and the following sequence step', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'escaped-goal-'));
  const f = await open(directory);
  try {
    const result = await f.command(
      'sequence "write \\"echo a;b\\""; check output',
    );
    expect(result.ok).toBe(true);
    expect(f.machines().map(m => m.state.condition)).toEqual([
      'write "echo a;b"',
      'check output',
    ]);
    const revised = await f.command(
      'Revise --success "run \\"echo a;b\\"" --max-turns 2 --constraints "no change"',
    );
    expect(revised.ok).toBe(true);
    expect(f.machines()[0].state).toMatchObject({
      successCriteria: 'run "echo a;b"',
      maxTurns: 2,
      constraints: 'no change',
    });
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

test('a failed checkpoint warns that replacement and add can still return after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'receipt-replay-'));
  const {statePath} = sessionStatePaths(directory, sid);
  let f = await open(directory);
  try {
    await f.command('Old');
    await rename(statePath, statePath + '.prior');
    await mkdir(statePath);
    const receipts = [await f.command('Revised'), await f.command('add New')];
    await f.hooks.dispose?.();
    await rm(statePath, {recursive: true});
    await rename(statePath + '.prior', statePath);
    f = await open(directory);
    expect(f.machines().map(m => m.state.condition)).toEqual([
      'Revised',
      'New',
    ]);
    await f.idle();
    expect(f.requests).toHaveLength(2);
    for (const receipt of receipts) {
      expect(receipt.text).toContain('NOT SAVED');
      expect(receipt.text).toMatch(/ledger.*restart/i);
      expect(receipt.text).not.toMatch(/only in this process|gone on restart/);
    }
  } finally {
    await f.hooks.dispose?.();
    await rm(directory, {recursive: true, force: true});
  }
});

for (const stopDuringReplacement of [true, false]) {
  test(
    stopDuringReplacement
      ? 'a human stop in the real replacement persistence gap stops the new goal'
      : 'a historical stop before the new command does not stop its replacement',
    async () => {
      const realNow = Date.now;
      let now = 1000;
      Date.now = () => now;
      const runtime = createRuntimeState();
      runtime.threadToolsRegistered = true;
      runtime.canDriveSession = () => true;
      runtime.usageEventsObserved.add('s-replace');
      const gapEntered = deferred<void>();
      const releaseGap = deferred<void>();
      let holdCheckpoint = false;
      let prompts = 0;
      const manager = new SessionStateManager(
        runtime,
        async () => {
          if (holdCheckpoint) {
            holdCheckpoint = false;
            gapEntered.resolve();
            await releaseGap.promise;
          }
          return true;
        },
        '',
        undefined,
        new Map(),
        async () => true,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          ...DEFAULT_GOAL_OPTIONS,
          minDelayMs: 0,
          maxDurationMs: 0,
          noToolCallTurnsBeforePause: 0,
        },
        async () => {},
      );
      const session: SessionContext = {
        sessionID: 's-replace',
        getMachine: () => manager.getMachine('s-replace'),
        listMachines: () => manager.listMachines('s-replace'),
        listActiveGoals: () => manager.listActiveGoals('s-replace'),
        listArchivedResults: () => manager.listArchivedResults('s-replace'),
        createGoal: (text, opts) => manager.createGoal('s-replace', text, opts),
        replaceGoals: (text, opts) =>
          manager.replaceGoals('s-replace', text, opts),
        removeGoal: id => manager.removeGoal('s-replace', id),
        clearSession: () => manager.clearSession('s-replace'),
        focusGoal: id => manager.focusGoal('s-replace', id),
        addOrderedSession: () => manager.addOrderedSession('s-replace'),
        isOrdered: () => manager.isOrdered('s-replace'),
        getPendingIntent: () => null,
        getAllPendingIntents: () => [],
        setPendingIntent: () => {},
        persist: () => manager.persist('s-replace'),
      };
      const messages: unknown[] = [
        {
          id: 'a1',
          role: 'assistant',
          time: {created: 900},
          tokens: {output: 200},
          parts: [{type: 'text', text: 'Earlier response.'}],
        },
      ];
      const deps: HookDeps = {
        runtime,
        getSessionContext: () => session,
        getLoopPolicy: () => createLoopPolicy(),
        commandName: 'goal',
        idlePoller: false,
        completionGate: null,
        sessionApi: {
          messages: async () => messages,
          promptAsync: async () => {
            prompts++;
            return {};
          },
        },
        logError: async () => {},
        announceGoalDecision: async () => {},
      };
      const hooks = createHooks(deps);
      const stop = async () => {
        messages.push({
          id: `stop-${now}`,
          role: 'user',
          delivery: 'steer',
          time: {created: now},
          parts: [{type: 'text', text: 'stop'}],
        });
        await hooks['chat.message']!(
          {sessionID: 's-replace'},
          {
            parts: [{type: 'text', text: 'stop'}],
          },
        );
      };
      try {
        const prior = manager.createGoal(
          's-replace',
          'The previous objective',
          {},
        );
        await manager.drainWalWrites();
        if (!stopDuringReplacement) {
          now = 1500;
          await stop();
          expect(manager.getMachine('s-replace')!.snapshot().status).toBe(
            'paused',
          );
        }
        now = 2000;
        holdCheckpoint = true;
        const replacing = handleCommandOutcome(
          'Work on the new objective',
          session,
          'goal',
        );
        await gapEntered.promise;
        // Exposing an empty goal set here lets other controls resolve the
        // wrong target. The new goal is still unallocated during this save.
        expect(manager.getMachine('s-replace')).toBe(prior);
        expect(manager.listMachines('s-replace')).toEqual([prior]);
        if (stopDuringReplacement) {
          now = 2100;
          await stop();
        }
        now = 2200;
        releaseGap.resolve();
        expect((await replacing).ok).toBe(true);
        const replacement = manager.getMachine('s-replace')!;
        expect(replacement.snapshot().createdAt).toBe(2200);
        expect(replacement.snapshot().userCommandStartedAt).toBe(2000);
        const saved = JSON.parse(
          JSON.stringify(serializeGoal(replacement.snapshot())),
        );
        expect(deserializeGoal(saved).userCommandStartedAt).toBe(2000);
        await processIdleEvent(
          's-replace',
          session,
          replacement,
          createLoopPolicy(),
          deps,
        );
        expect(replacement.snapshot().status).toBe(
          stopDuringReplacement ? 'paused' : 'active',
        );
        expect(replacement.snapshot().stopReason).toBe(
          stopDuringReplacement ? 'explicit pause' : '',
        );
        expect(prompts).toBe(stopDuringReplacement ? 0 : 1);
      } finally {
        releaseGap.resolve();
        await manager.drainWalWrites();
        runtime.disposed = true;
        Date.now = realNow;
      }
    },
  );
}

// A stop during the prior checkpoint must order against command admission
// even though the sequence head has not been allocated yet.
for (const command of [
  'sequence first replacement; second replacement',
  'sequence new first objective; new second objective',
]) {
  test(`a human stop in a sequence replacement gap pauses the first goal: ${command}`, async () => {
    const realNow = Date.now;
    let now = 1000;
    Date.now = () => now;
    const runtime = createRuntimeState();
    runtime.threadToolsRegistered = true;
    runtime.canDriveSession = () => true;
    runtime.usageEventsObserved.add('s-sequence');
    const gapEntered = deferred<void>();
    const releaseGap = deferred<void>();
    let holdCheckpoint = false;
    let prompts = 0;
    const manager = new SessionStateManager(
      runtime,
      async () => {
        if (holdCheckpoint) {
          holdCheckpoint = false;
          gapEntered.resolve();
          await releaseGap.promise;
        }
        return true;
      },
      '',
      undefined,
      new Map(),
      async () => true,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        ...DEFAULT_GOAL_OPTIONS,
        minDelayMs: 0,
        maxDurationMs: 0,
        noToolCallTurnsBeforePause: 0,
      },
      async () => {},
    );
    const session: SessionContext = {
      sessionID: 's-sequence',
      getMachine: () => manager.getMachine('s-sequence'),
      listMachines: () => manager.listMachines('s-sequence'),
      listActiveGoals: () => manager.listActiveGoals('s-sequence'),
      listArchivedResults: () => manager.listArchivedResults('s-sequence'),
      createGoal: (text, opts) => manager.createGoal('s-sequence', text, opts),
      replaceGoals: (text, opts) =>
        manager.replaceGoals('s-sequence', text, opts),
      removeGoal: id => manager.removeGoal('s-sequence', id),
      clearSession: () => manager.clearSession('s-sequence'),
      focusGoal: id => manager.focusGoal('s-sequence', id),
      addOrderedSession: () => manager.addOrderedSession('s-sequence'),
      isOrdered: () => manager.isOrdered('s-sequence'),
      getPendingIntent: () => null,
      getAllPendingIntents: () => [],
      setPendingIntent: () => {},
      persist: () => manager.persist('s-sequence'),
    };
    const messages: unknown[] = [
      {
        id: 'a1',
        role: 'assistant',
        time: {created: 900},
        tokens: {output: 200},
        parts: [{type: 'text', text: 'Earlier response.'}],
      },
    ];
    const deps: HookDeps = {
      runtime,
      getSessionContext: () => session,
      getLoopPolicy: () => createLoopPolicy(),
      commandName: 'goal',
      idlePoller: false,
      completionGate: null,
      sessionApi: {
        messages: async () => messages,
        promptAsync: async () => {
          prompts++;
          return {};
        },
      },
      logError: async () => {},
      announceGoalDecision: async () => {},
    };
    const hooks = createHooks(deps);
    try {
      const prior = manager.createGoal(
        's-sequence',
        'The previous objective',
        {},
      );
      await manager.drainWalWrites();
      now = 2000;
      holdCheckpoint = true;
      const replacing = handleCommandOutcome(command, session, 'goal');
      await gapEntered.promise;
      expect(manager.getMachine('s-sequence')).toBe(prior);
      expect(manager.listMachines('s-sequence')).toEqual([prior]);
      now = 2100;
      messages.push({
        id: 'stop-2100',
        role: 'user',
        delivery: 'steer',
        time: {created: now},
        parts: [{type: 'text', text: 'stop'}],
      });
      await hooks['chat.message']!(
        {sessionID: 's-sequence'},
        {parts: [{type: 'text', text: 'stop'}]},
      );
      now = 2200;
      releaseGap.resolve();
      expect((await replacing).ok).toBe(true);
      const first = manager
        .listMachines('s-sequence')
        .find(m => m.snapshot().mode === 'ordered')!;
      expect(first.snapshot().createdAt).toBe(2200);
      expect(first.snapshot().userCommandStartedAt).toBe(2000);
      await processIdleEvent(
        's-sequence',
        session,
        first,
        createLoopPolicy(),
        deps,
      );
      expect(first.snapshot().status).toBe('paused');
      expect(first.snapshot().stopReason).toBe('explicit pause');
      expect(prompts).toBe(0);
    } finally {
      releaseGap.resolve();
      await manager.drainWalWrites();
      runtime.disposed = true;
      Date.now = realNow;
    }
  });
}

test('executeSlashCommand forwards explicit userCommandStartedAt to handleCommandOutcome', async () => {
  const runtime = createRuntimeState();
  const manager = new SessionStateManager(
    runtime,
    async () => true,
    '',
    undefined,
    new Map(),
    async () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    DEFAULT_GOAL_OPTIONS,
    async () => {},
  );
  const session: SessionContext = {
    sessionID: 's-ts',
    getMachine: () => manager.getMachine('s-ts'),
    listMachines: () => manager.listMachines('s-ts'),
    listActiveGoals: () => manager.listActiveGoals('s-ts'),
    listArchivedResults: () => manager.listArchivedResults('s-ts'),
    createGoal: (text, opts) => manager.createGoal('s-ts', text, opts),
    replaceGoals: (text, opts) => manager.replaceGoals('s-ts', text, opts),
    removeGoal: id => manager.removeGoal('s-ts', id),
    clearSession: () => manager.clearSession('s-ts'),
    focusGoal: id => manager.focusGoal('s-ts', id),
    addOrderedSession: () => manager.addOrderedSession('s-ts'),
    isOrdered: () => manager.isOrdered('s-ts'),
    getPendingIntent: () => null,
    getAllPendingIntents: () => [],
    setPendingIntent: () => {},
    persist: () => manager.persist('s-ts'),
  };
  const wiring = createKickoffWiring({
    runtime,
    stateManager: manager,
    sessionApi: {
      messages: async () => [],
      promptAsync: async () => ({}),
      createSession: async () => ({}),
      createChild: async () => ({}),
      prompt: async () => ({}),
      update: async () => ({}),
      get: async () => ({}),
      delete: async () => ({}),
      abort: async () => ({}),
    },
    getSessionContext: () => session,
    transitionReceipt: async () => ({receipt: '', changed: false}),
    commandName: 'goal',
    registerCommand: false,
  });
  const res = await wiring.executeSlashCommand(
    {sessionID: 's-ts', command: 'goal', arguments: 'Ship cleanly'},
    {skipKickoff: true, userCommandStartedAt: 12345} as never,
  );
  expect(res.ok).toBe(true);
  expect(manager.getMachine('s-ts')?.snapshot().userCommandStartedAt).toBe(
    12345,
  );
});

test('handleCreateGoal ignores internal admission fields supplied by untrusted tool args', async () => {
  const runtime = createRuntimeState();
  const manager = new SessionStateManager(
    runtime,
    async () => true,
    '',
    undefined,
    new Map(),
    async () => true,
    undefined,
    undefined,
    undefined,
    undefined,
    DEFAULT_GOAL_OPTIONS,
    async () => {},
  );
  const session: SessionContext = {
    sessionID: 's-tool',
    getMachine: () => manager.getMachine('s-tool'),
    listMachines: () => manager.listMachines('s-tool'),
    listActiveGoals: () => manager.listActiveGoals('s-tool'),
    listArchivedResults: () => manager.listArchivedResults('s-tool'),
    createGoal: (text, opts) => manager.createGoal('s-tool', text, opts),
    replaceGoals: (text, opts) => manager.replaceGoals('s-tool', text, opts),
    removeGoal: id => manager.removeGoal('s-tool', id),
    clearSession: () => manager.clearSession('s-tool'),
    focusGoal: id => manager.focusGoal('s-tool', id),
    addOrderedSession: () => manager.addOrderedSession('s-tool'),
    isOrdered: () => manager.isOrdered('s-tool'),
    getPendingIntent: () => null,
    getAllPendingIntents: () => [],
    setPendingIntent: () => {},
    persist: () => manager.persist('s-tool'),
  };
  await handleCreateGoal(session, {
    objective: 'Build safely',
    kickoffAdmissionPending: true,
    userCommandStartedAt: 9e15,
  } as never);
  const snap = manager.getMachine('s-tool')!.snapshot();
  expect(snap.kickoffAdmissionPending).toBe(false);
  expect(snap.userCommandStartedAt).toBeUndefined();
});

for (const [flag, key] of [
  ['--constraints', 'constraints'],
  ['--success', 'successCriteria'],
  ['--pointer', 'artifactPointers'],
] as const) {
  test(`${flag} cannot drop an accepted instruction across a restart`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'goal-term-'));
    const sessionID = 'terms';
    const open = async () =>
      GoalsPlugin(
        {directory},
        {
          stateRoot: directory,
          idlePoller: false,
          childSessionJudge: false,
          kickoffDelayMs: 60000,
        },
      );
    let hooks = await open();
    const runtime = () =>
      (hooks as typeof hooks & {runtime: RuntimeState}).runtime;
    const run = (args: string) =>
      runtime().executeSlashCommand!(
        {sessionID, command: 'goal', arguments: args},
        {skipReplayRecord: true, skipKickoff: true},
      );
    const suffix = '-no-publish';
    const term = 'x'.repeat(4000 - suffix.length) + suffix;
    const value = (v: string) =>
      key === 'artifactPointers' ? 'first,' + v : v;
    try {
      expect((await run('Pack ' + flag + ' "' + value(term) + '"')).ok).toBe(
        true,
      );
      const initial = runtime().sessionGoals.get(sessionID)![0].state.goalId;
      for (const prefix of ['', 'add ']) {
        const response = await run(
          prefix + 'Upload ' + flag + ' "' + value('x' + term) + '"',
        );
        expect(response.ok).toBe(false);
        expect(response.text).toContain('4000');
      }
      await hooks.dispose?.();
      hooks = await open();
      const goals = runtime().sessionGoals.get(sessionID)!;
      expect(goals).toHaveLength(1);
      expect(goals[0].state.goalId).toBe(initial);
      expect(goals[0].state.condition).toBe('Pack');
      expect(goals[0].state[key]).toEqual(
        key === 'artifactPointers' ? ['first', term] : term,
      );
    } finally {
      await hooks.dispose?.();
      await rm(directory, {recursive: true, force: true});
    }
  });
}
