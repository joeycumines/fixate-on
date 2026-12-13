import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GoalsPlugin} from '../src/plugin-runtime.ts';
import {createV2ClientShim} from '../src/plugin-v2.ts';
import {SessionStateManager} from '../src/session-state-manager.ts';
import {registerV2GoalCommandBridge} from '../src/plugin-v2-command-bridge.ts';
import {mapV2EventToHandlers} from '../src/plugin-v2-event-bridge.ts';
import {
  createRecentKickoffTextTracker,
  dispatchV2Kickoff,
} from '../src/plugin-v2-command.ts';
import type {PluginHooks} from '../src/hooks.ts';
import type {RuntimeState} from '../src/session-runtime.ts';
import type {V2CommandDraft, V2Context} from '../src/plugin-v2-helpers.ts';
import {humanTurnPending} from '../src/human-turn.ts';

type Hooks = PluginHooks & {runtime: RuntimeState; dispose(): Promise<void>};
type NativeCommand = NonNullable<
  Parameters<NonNullable<V2CommandDraft['add']>>[0]['execute']
>;
type HostEvent = 'session.inbox.enqueued' | 'session.input.admitted';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return {promise, resolve};
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline)
      throw new Error('Expected kickoff did not settle.');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

const attachments = {
  files: [{uri: 'data:text/plain;base64,aW5wdXQ=', name: 'required.txt'}],
  agents: [{name: 'researcher'}],
  skills: [{name: 'review-checklist'}],
};

async function fixture(persistState = false) {
  const directory = mkdtempSync(join(tmpdir(), 'fixate-human-kickoff-'));
  const sessionID = 'human-kickoff';
  const payloads: Record<string, unknown>[] = [];
  const firstPayload = deferred();
  let genericPrompts = 0;
  let aborts = 0;
  let messages: unknown[] = [
    {id: 'earlier-assistant', role: 'assistant', finish: 'stop', parts: []},
  ];
  let selectAgent = async () => {};
  const hooks = (await GoalsPlugin(
    {
      directory,
      client: {
        session: {
          messages: async () => messages,
          promptAsync: async () => {
            genericPrompts++;
            return {};
          },
          abort: async () => {
            aborts++;
            return {};
          },
        },
      },
    },
    {
      persistState,
      idlePoller: false,
      childSessionJudge: false,
      registerAgents: false,
      minDelayMs: 0,
      maxDurationMs: 0,
      noToolCallTurnsBeforePause: 0,
      kickoffDelayMs: 1,
      goalMessenger: async () => {},
    },
  )) as Hooks;
  const runtime = hooks.runtime;
  runtime.threadToolsRegistered = true;
  const session = {
    prompt: async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      firstPayload.resolve();
      return {};
    },
    synthetic: async (payload: Record<string, unknown>) => {
      payloads.push(payload);
      firstPayload.resolve();
      return {};
    },
  };
  const tracker = createRecentKickoffTextTracker();
  runtime.retryPendingKickoffDispatch = (sid, dispatch, assertActive) =>
    dispatchV2Kickoff({
      session,
      sessionID: sid,
      dispatch: dispatch as Parameters<typeof dispatchV2Kickoff>[0]['dispatch'],
      selectAgent: () => selectAgent(),
      assertActive,
    });
  let execute!: NativeCommand;
  await registerV2GoalCommandBridge({
    ctx: {
      session,
      command: {
        transform: async (edit: (draft: V2CommandDraft) => void) => {
          edit({add: entry => (execute = entry.execute!)});
          return {dispose() {}};
        },
      },
    } as unknown as V2Context,
    hooks,
    pluginOptions: {},
    recentKickoffTexts: tracker,
    disposers: [],
    publishOutput: async () => {},
    selectAgent: () => selectAgent(),
  });
  await runtime.executeSlashCommand!(
    {sessionID, command: 'goal', arguments: 'original objective'},
    {skipKickoff: true},
  );
  await hooks['chat.params']!({sessionID, agent: 'goal'});
  const bridge = {
    ctx: {},
    hooks,
    idleStateBySession: new Map(),
    lastObservedTurnBySession: new Map(),
    recentKickoffTexts: tracker,
    locationDirectory: undefined,
    isStopped: () => false,
    stopSignal: new Promise<void>(() => {}),
  };
  return {
    hooks,
    runtime,
    sessionID,
    payloads,
    firstPayload: firstPayload.promise,
    get genericPrompts() {
      return genericPrompts;
    },
    get aborts() {
      return aborts;
    },
    get machine() {
      return runtime.sessionGoals.get(sessionID)![0];
    },
    get pending() {
      return runtime.pendingKickoffDispatch?.get(sessionID)?.values().next()
        .value;
    },
    setSelectAgent(fn: () => Promise<void>) {
      selectAgent = fn;
    },
    execute(text: string, inputs: Record<string, unknown> = attachments) {
      return Promise.resolve(
        execute({
          sessionID,
          prompt: {text, ...inputs},
          delivery: 'queue',
        }),
      );
    },
    async human(
      event: HostEvent,
      text = 'also include the documentation',
      created?: number,
    ) {
      messages = [
        ...messages,
        {
          id: 'human-input',
          role: 'user',
          time: {created: created ?? Date.now()},
          parts: [{type: 'text', text}],
        },
      ];
      await mapV2EventToHandlers(
        {
          type: event,
          created,
          data:
            event === 'session.inbox.enqueued'
              ? {
                  sessionID,
                  inboxID: 'human-input',
                  item: {type: 'user', payload: {text}, delivery: 'steer'},
                }
              : {
                  sessionID,
                  inputID: 'human-input',
                  input: {type: 'user', data: {text}, delivery: 'steer'},
                },
        },
        bridge,
      );
    },
    async answer() {
      messages = [
        ...messages,
        {
          id: 'human-answer',
          parentID: 'human-input',
          role: 'assistant',
          time: {created: Date.now()},
          finish: 'stop',
          tokens: {output: 200},
          parts: [{type: 'text', text: 'I will include the documentation.'}],
        },
      ];
      await hooks.event!({
        type: 'session.idle',
        sessionID,
        id: 'answered-idle',
      });
    },
    async dispose() {
      await hooks.dispose();
      rmSync(directory, {recursive: true, force: true});
    },
  };
}

// Deferred real persistence/agent operations establish the race; the tests do
// not fabricate goal status or the handoff marker. These are plugin integration
// tests with host adapters, not live model-provider runs.
for (const hostEvent of [
  'session.inbox.enqueued',
  'session.input.admitted',
] as const) {
  for (const boundary of [
    'command-save',
    'marker-save',
    'agent-selection',
  ] as const) {
    test(`${hostEvent}: ordinary steering at ${boundary} retains inputs until the reply`, async () => {
      const f = await fixture();
      const entered = deferred();
      const release = deferred();
      const originalPersist = SessionStateManager.prototype.persist;
      const originalPrepare = f.runtime.prepareKickoffAdmission!;
      let operation: Promise<unknown> | undefined;
      try {
        if (boundary === 'command-save') {
          let held = false;
          SessionStateManager.prototype.persist = async function (
            sid,
            options,
          ) {
            if (
              sid === f.sessionID &&
              !held &&
              this.getMachine(sid)?.state.condition === 'original objective'
            ) {
              held = true;
              entered.resolve();
              await release.promise;
            }
            return originalPersist.call(this, sid, options);
          };
        } else {
          await f.runtime.executeSlashCommand!(
            {sessionID: f.sessionID, command: 'goal', arguments: 'pause'},
            {skipKickoff: true},
          );
          if (boundary === 'marker-save') {
            f.runtime.prepareKickoffAdmission = async (...args) => {
              await originalPrepare(...args);
              entered.resolve();
              await release.promise;
            };
          } else {
            f.setSelectAgent(async () => {
              entered.resolve();
              await release.promise;
            });
          }
        }
        let error: unknown;
        operation = f
          .execute(
            boundary === 'command-save' ? 'replacement objective' : 'resume',
          )
          .catch(cause => {
            error = cause;
          });
        await entered.promise;
        await f.human(hostEvent);
        release.resolve();
        await operation;
        expect(error).toBeUndefined();
        expect(f.machine.snapshot().status).toBe('active');
        expect(f.machine.snapshot().stopReason).toBe('');
        expect(f.payloads).toHaveLength(0);
        expect(f.genericPrompts).toBe(0);
        expect(f.aborts).toBe(0);
        expect(f.pending).toBeDefined();
        expect(f.pending!.attempts).toBe(0);
        expect(f.pending!.inFlight).toBe(false);
        expect(
          (f.pending!.dispatch as {payload: unknown}).payload,
        ).toMatchObject({
          ...attachments,
          delivery: 'queue',
        });
        // Timer invocations during the unanswered turn must neither admit the
        // payload nor consume failure/busy retry budget.
        for (let i = 0; i < 4; i++) {
          const goal = f.machine.snapshot();
          f.runtime.scheduleKickoff!(f.sessionID, goal.goalId, goal.runId);
          await until(
            () => !f.runtime.hasKickoffTimer!(f.sessionID, goal.goalId),
          );
        }
        expect(f.payloads).toHaveLength(0);
        expect(f.pending!.attempts).toBe(0);
        expect(f.pending!.exhausted).not.toBe(true);
        await f.answer();
        await until(() => f.payloads.length === 1 && !f.pending);
        expect(f.machine.snapshot().status).toBe('active');
        expect(f.machine.snapshot().kickoffAdmissionPending).toBe(false);
        expect(f.payloads[0]).toMatchObject({
          ...attachments,
          delivery: 'queue',
        });
      } finally {
        SessionStateManager.prototype.persist = originalPersist;
        f.runtime.prepareKickoffAdmission = originalPrepare;
        release.resolve();
        await operation?.catch(() => {});
        await f.dispose();
      }
    });
  }
}

test('ordinary steering during a retained retry does not spend its failure budget', async () => {
  const f = await fixture();
  const entered = deferred();
  const release = deferred();
  try {
    await f.runtime.executeSlashCommand!(
      {sessionID: f.sessionID, command: 'goal', arguments: 'pause'},
      {skipKickoff: true},
    );
    let selections = 0;
    f.setSelectAgent(async () => {
      if (++selections === 1) throw new Error('temporary selection failure');
      if (selections === 2) {
        entered.resolve();
        await release.promise;
      }
    });
    await expect(f.execute('resume')).rejects.toThrow(
      'temporary selection failure',
    );
    await entered.promise;
    await f.human('session.inbox.enqueued');
    release.resolve();
    await until(() => f.pending?.inFlight === false);
    expect(f.pending!.attempts).toBe(0);
    expect(f.payloads).toHaveLength(0);
    expect(f.aborts).toBe(0);
    await f.answer();
    await until(() => f.payloads.length === 1 && !f.pending);
    expect(selections).toBe(3);
    expect(f.payloads[0]).toMatchObject({...attachments, delivery: 'queue'});
  } finally {
    release.resolve();
    await f.dispose();
  }
});

test('status preserves a pending turn; explicit resume can restart an active held goal', async () => {
  const f = await fixture();
  try {
    await f.human('session.inbox.enqueued');
    expect(humanTurnPending(f.runtime, f.sessionID)).toBe(true);
    await f.execute('status', {});
    expect(humanTurnPending(f.runtime, f.sessionID)).toBe(true);
    expect(f.payloads).toHaveLength(0);
    await f.execute('resume', {});
    expect(humanTurnPending(f.runtime, f.sessionID)).toBe(false);
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.payloads).toHaveLength(1);
    expect(f.payloads[0].text).toContain('original objective');
  } finally {
    await f.dispose();
  }
});

for (const boundary of [
  'command-save',
  'marker-save',
  'agent-selection',
] as const) {
  test(`explicit stop at ${boundary} parks the goal and retains its inputs for resume`, async () => {
    const f = await fixture();
    const entered = deferred();
    const release = deferred();
    const originalPersist = SessionStateManager.prototype.persist;
    const originalPrepare = f.runtime.prepareKickoffAdmission!;
    let operation: Promise<unknown> | undefined;
    try {
      if (boundary === 'command-save') {
        let held = false;
        SessionStateManager.prototype.persist = async function (sid, options) {
          if (
            sid === f.sessionID &&
            !held &&
            this.getMachine(sid)?.state.condition === 'original objective'
          ) {
            held = true;
            entered.resolve();
            await release.promise;
          }
          return originalPersist.call(this, sid, options);
        };
      } else {
        await f.runtime.executeSlashCommand!(
          {sessionID: f.sessionID, command: 'goal', arguments: 'pause'},
          {skipKickoff: true},
        );
      }
      if (boundary === 'marker-save') {
        f.runtime.prepareKickoffAdmission = async (...args) => {
          await originalPrepare(...args);
          entered.resolve();
          await release.promise;
        };
      } else if (boundary === 'agent-selection') {
        f.setSelectAgent(async () => {
          entered.resolve();
          await release.promise;
        });
      }
      operation = f
        .execute(
          boundary === 'command-save' ? 'replacement objective' : 'resume',
        )
        .catch(() => {});
      await entered.promise;
      await f.human('session.inbox.enqueued', 'stop');
      release.resolve();
      await operation;
      expect(f.machine.snapshot().status).toBe('paused');
      expect(f.machine.snapshot().stopReason).toBe('explicit pause');
      expect(f.payloads).toHaveLength(0);
      expect(f.pending).toBeDefined();
      expect(f.pending!.attempts).toBe(0);
      await f.answer();
      expect(f.machine.snapshot().status).toBe('paused');
      expect(f.payloads).toHaveLength(0);
      await f.execute('resume', {});
      expect(f.machine.snapshot().status).toBe('active');
      expect(f.payloads).toHaveLength(1);
      expect(f.payloads[0]).toMatchObject({...attachments, delivery: 'queue'});
      expect(f.pending).toBeUndefined();
    } finally {
      SessionStateManager.prototype.persist = originalPersist;
      f.runtime.prepareKickoffAdmission = originalPrepare;
      release.resolve();
      await operation?.catch(() => {});
      await f.dispose();
    }
  });
}

for (const attached of [true, false]) {
  test(`a newer resume survives a stop during ${attached ? 'attached' : 'plain'} kickoff preparation`, async () => {
    const f = await fixture();
    const entered = deferred();
    const release = deferred();
    const prepare = f.runtime.prepareKickoffAdmission!;
    let operation: Promise<unknown> | undefined;
    try {
      f.runtime.prepareKickoffAdmission = async (...args) => {
        await prepare(...args);
        entered.resolve();
        await release.promise;
      };
      operation = f.execute(
        'inspect the amended brief',
        attached ? attachments : {},
      );
      await entered.promise;
      await f.human('session.inbox.enqueued', 'stop');
      expect(f.machine.snapshot().stopReason).toBe('explicit pause');
      await f.execute('resume', {});
      const resumed = f.machine.snapshot();
      expect(resumed.status).toBe('active');
      expect(f.payloads).toHaveLength(0);
      release.resolve();
      await operation;
      expect(f.machine.snapshot().status).toBe('active');
      expect(f.machine.snapshot().revision).toBe(resumed.revision);
      await until(() => f.pending === undefined);
      expect(f.payloads).toHaveLength(1);
      expect(f.payloads[0].text).toContain('inspect the amended brief');
      if (attached)
        expect(f.payloads[0]).toMatchObject({
          ...attachments,
          delivery: 'queue',
        });
      else expect(f.payloads[0].files).toBeUndefined();
      expect(f.genericPrompts).toBe(0);
    } finally {
      release.resolve();
      await operation?.catch(() => {});
      await f.dispose();
    }
  });
}

test('a stopped command receipt cannot attach its inputs to a competing replacement', async () => {
  const f = await fixture();
  const saveEntered = deferred();
  const releaseSave = deferred();
  const receiptEntered = deferred();
  const releaseReceipt = deferred();
  const originalPersist = SessionStateManager.prototype.persist;
  const originalRunner = f.runtime.executeSlashCommand!;
  let operation: Promise<unknown> | undefined;
  try {
    let held = false;
    SessionStateManager.prototype.persist = async function (sid, options) {
      if (
        sid === f.sessionID &&
        !held &&
        this.getMachine(sid)?.state.condition === 'original objective'
      ) {
        held = true;
        saveEntered.resolve();
        await releaseSave.promise;
      }
      return originalPersist.call(this, sid, options);
    };
    f.runtime.executeSlashCommand = async (...args) => {
      const result = await originalRunner(...args);
      if (args[0].arguments === 'first objective') {
        expect(result.targetRunId).toBe(f.machine.snapshot().runId);
        expect(result.stoppedRevision).toBe(f.machine.snapshot().revision);
        receiptEntered.resolve();
        await releaseReceipt.promise;
      }
      return result;
    };
    operation = f.execute('first objective');
    await saveEntered.promise;
    await f.human('session.inbox.enqueued', 'stop');
    releaseSave.resolve();
    await receiptEntered.promise;
    const stoppedGoalId = f.machine.snapshot().goalId;
    await originalRunner(
      {sessionID: f.sessionID, command: 'goal', arguments: 'newer objective'},
      {skipKickoff: true},
    );
    releaseReceipt.resolve();
    await operation;
    expect(f.machine.snapshot().goalId).not.toBe(stoppedGoalId);
    expect(f.machine.snapshot().condition).toBe('newer objective');
    expect(f.machine.snapshot().status).toBe('active');
    expect(f.payloads).toHaveLength(0);
    expect(f.pending).toBeUndefined();
  } finally {
    SessionStateManager.prototype.persist = originalPersist;
    f.runtime.executeSlashCommand = originalRunner;
    releaseSave.resolve();
    releaseReceipt.resolve();
    await operation?.catch(() => {});
    await f.dispose();
  }
});

for (const humanIntervenes of [false, true]) {
  test(`generic kickoff ${humanIntervenes ? 'yields to ordinary input' : 'is admitted'} after awaited v2 agent selection`, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'fixate-generic-kickoff-'));
    const sessionID = 'generic-kickoff';
    const selecting = deferred();
    const releaseSelection = deferred();
    const admissions: unknown[] = [];
    const shim = createV2ClientShim(
      {
        session: {
          context: async () => [],
          switchAgent: async () => {
            selecting.resolve();
            await releaseSelection.promise;
          },
          synthetic: async (request: unknown) => {
            admissions.push(request);
            return {id: 'generic-kickoff-input'};
          },
        },
      } as never,
      {bySession: new Map()},
    );
    const hooks = (await GoalsPlugin(
      {directory, client: shim},
      {
        persistState: false,
        idlePoller: false,
        childSessionJudge: false,
        registerAgents: false,
        kickoffDelayMs: 1,
        goalMessenger: async () => {},
      },
    )) as Hooks;
    try {
      await hooks.runtime.executeSlashCommand!(
        {sessionID, command: 'goal', arguments: 'Complete the parser change'},
        {skipKickoff: true},
      );
      await hooks['chat.params']!({sessionID, agent: 'goal'});
      const machine = hooks.runtime.sessionGoals.get(sessionID)![0]!;
      const before = machine.snapshot();
      hooks.runtime.scheduleKickoff!(sessionID, before.goalId, before.runId);
      await selecting.promise;
      if (humanIntervenes) {
        await hooks['chat.message']!(
          {sessionID, messageID: 'new-human-input'},
          {parts: [{type: 'text', text: 'also include the documentation'}]},
        );
      }
      releaseSelection.resolve();
      await until(() => !hooks.runtime.promptInFlightSessions.has(sessionID));
      expect(admissions).toHaveLength(humanIntervenes ? 0 : 1);
      expect(machine.snapshot().status).toBe('active');
      expect(machine.snapshot().turnCount).toBe(before.turnCount);
      expect(machine.snapshot().promptFailures).toBe(before.promptFailures);
      expect(hooks.runtime.deferCounts.size).toBe(0);
      expect(hooks.runtime.hasKickoffTimer!(sessionID, before.goalId)).toBe(
        false,
      );
    } finally {
      releaseSelection.resolve();
      await hooks.dispose();
      rmSync(directory, {recursive: true, force: true});
    }
  });
}

for (const request of [
  'resume',
  'edit revised',
  'revised',
  'add revised',
  'sequence revised; next',
]) {
  for (const checkpoint of ['activation', 'notice']) {
    for (const source of ['steer', 'pause']) {
      test(`attached ${request}: ${source} during ${checkpoint} keeps inputs for the accepted goal`, async () => {
        const f = await fixture(true);
        const entered = deferred(),
          queued = deferred(),
          release = deferred();
        const original = SessionStateManager.prototype.writeWalEntry;
        let operation: Promise<unknown> | undefined,
          stop: Promise<unknown> | undefined;
        try {
          await f.execute('pause', {});
          const originalRunner = f.runtime.executeSlashCommand!;
          let held = false;
          let stagedId: string | undefined;
          let activatingId: string | undefined;
          // A resume or edit owns an existing machine, but only the pending
          // write carries the input marker until activation commits.
          f.runtime.executeSlashCommand = (...args) => {
            const dispatched = originalRunner(...args);
            if (stagedId && args[0].arguments === 'pause') queued.resolve();
            return dispatched;
          };
          SessionStateManager.prototype.writeWalEntry = async function (
            snapshot,
            phase,
            transition,
            removed,
          ) {
            if (
              !held &&
              snapshot.sessionID === f.sessionID &&
              snapshot.kickoffAdmissionPending &&
              snapshot.status === 'active' &&
              (checkpoint === 'activation' ||
                transition.detail === 'Added notice')
            ) {
              held = true;
              const target = this.listMachines(f.sessionID).find(
                m => m.state.goalId === snapshot.goalId,
              );
              if (target) {
                if (
                  checkpoint === 'activation' &&
                  transition.source === 'slash-command'
                ) {
                  expect(target.state.status).toBe('paused');
                  expect(target.state.kickoffAdmissionPending).not.toBe(true);
                  activatingId = snapshot.goalId;
                }
                const pause = target.pause.bind(target);
                target.pause = opts => {
                  const result = pause(opts);
                  queued.resolve();
                  return result;
                };
              } else {
                expect(transition.source).toBe('create_goal');
                expect(f.machine.state.condition).toBe('original objective');
                expect(f.machine.state.status).toBe('paused');
                stagedId = snapshot.goalId;
              }
              entered.resolve();
              await release.promise;
            }
            return original.call(this, snapshot, phase, transition, removed);
          };
          operation = f.execute(request);
          await Promise.race([
            entered.promise,
            operation.then(() => {
              throw new Error('Missed the write');
            }),
          ]);
          const goalId =
            stagedId ??
            activatingId ??
            f.runtime.sessionGoals
              .get(f.sessionID)!
              .find(m => m.state.kickoffAdmissionPending)!.state.goalId;
          stop =
            source === 'steer'
              ? f.human('session.inbox.enqueued', 'stop')
              : f.execute('pause', {});
          if (stagedId && source === 'steer') {
            await stop;
            expect(
              f.runtime.userInterventions.get(f.sessionID)?.stopReason,
            ).toBe('explicit pause');
          } else
            await Promise.race([
              queued.promise,
              stop.then(() => {
                throw new Error('Stop missed the activation');
              }),
            ]);
          release.resolve();
          await Promise.all([operation, stop]);
          const machine = f.runtime.sessionGoals
            .get(f.sessionID)!
            .find(m => m.state.goalId === goalId)!;
          expect(machine.state.status).toBe('paused');
          expect(machine.state.condition).toBe(
            request === 'resume' ? 'original objective' : 'revised',
          );
          expect(machine.state.kickoffAdmissionPending).toBe(true);
          expect(f.pending?.goalId).toBe(machine.state.goalId);
          expect(f.payloads).toHaveLength(0);
          if (source === 'steer') await f.answer();
          await f.execute('resume ' + machine.state.goalId, {});
          expect(f.payloads).toHaveLength(1);
          expect(f.payloads[0]).toMatchObject({
            ...attachments,
            delivery: 'queue',
          });
          expect(machine.state.status).toBe('active');
          expect(machine.state.kickoffAdmissionPending).toBe(false);
          expect(f.pending).toBeUndefined();
        } finally {
          SessionStateManager.prototype.writeWalEntry = original;
          release.resolve();
          await Promise.allSettled([operation, stop]);
          await f.dispose();
        }
      });
    }
  }
}

test('a new chat pause after a native pause and resume stops the goal', async () => {
  const f = await fixture();
  try {
    await f.execute('pause', {});
    await f.execute('resume', {});
    expect(f.machine.state.status).toBe('active');
    await f.human('session.inbox.enqueued', 'pause');
    expect(f.machine.state.stopReason).toBe('explicit pause');
    expect(f.machine.state.status).toBe('paused');
  } finally {
    await f.dispose();
  }
});

test('a checkpoint during attached creation preserves the file and records the note', async () => {
  const f = await fixture(true);
  const entered = deferred(),
    queued = deferred(),
    release = deferred();
  const original = SessionStateManager.prototype.writeWalEntry;
  let operation: Promise<unknown> | undefined,
    checkpoint: Promise<unknown> | undefined;
  try {
    SessionStateManager.prototype.writeWalEntry = async function (
      snapshot,
      phase,
      transition,
      removed,
    ) {
      if (
        transition.source === 'create_goal' &&
        snapshot.sessionID === f.sessionID &&
        snapshot.kickoffAdmissionPending
      ) {
        const target = this.listMachines(f.sessionID).find(
          m => m.state.goalId === snapshot.goalId,
        )!;
        const mutate = target.mutate.bind(target);
        target.mutate = (fn, opts) => {
          const result = mutate(fn, opts);
          queued.resolve();
          return result;
        };
        entered.resolve();
        await release.promise;
      }
      return original.call(this, snapshot, phase, transition, removed);
    };
    operation = f.execute('add Reconcile the stops');
    await Promise.race([
      entered.promise,
      operation.then(() => {
        throw new Error('Missed creation');
      }),
    ]);
    checkpoint = f.execute(
      'checkpoint The latest timetable is the reference',
      {},
    );
    await Promise.race([
      queued.promise,
      checkpoint.then(() => {
        throw new Error('Missed checkpoint');
      }),
    ]);
    release.resolve();
    await Promise.all([operation, checkpoint]);
    const goal = f.runtime.sessionGoals
      .get(f.sessionID)!
      .find(m => m.state.condition === 'Reconcile the stops')!.state;
    expect(goal.lastCheckpoint?.summary).toBe(
      'The latest timetable is the reference',
    );
    expect(goal.status).toBe('active');
    expect(goal.kickoffAdmissionPending).toBe(false);
    expect(f.payloads).toHaveLength(1);
    expect(f.payloads[0]).toMatchObject({...attachments, delivery: 'queue'});
    expect(f.pending).toBeUndefined();
  } finally {
    SessionStateManager.prototype.writeWalEntry = original;
    release.resolve();
    await Promise.allSettled([operation, checkpoint]);
    await f.dispose();
  }
});

for (const rollback of [false, true]) {
  test(`an attached resume awaiting agent selection yields to a replacement that ${rollback ? 'rolls back' : 'commits'}`, async () => {
    const f = await fixture(true);
    const selected = deferred(),
      releaseAgent = deferred(),
      writing = deferred(),
      releaseWrite = deferred();
    const write = SessionStateManager.prototype.writeWalEntry;
    let resume: Promise<unknown> | undefined,
      replacement: Promise<unknown> | undefined;
    try {
      const command = (args: string) =>
        f.runtime.executeSlashCommand!(
          {sessionID: f.sessionID, command: 'goal', arguments: args},
          {skipKickoff: true, skipReplayRecord: true},
        );
      await command('pause');
      f.setSelectAgent(async () => {
        selected.resolve();
        await releaseAgent.promise;
      });
      const pending = f.execute('resume');
      resume = pending;
      await Promise.race([
        selected.promise,
        pending.then(() => {
          throw Error('missed agent selection');
        }),
      ]);
      SessionStateManager.prototype.writeWalEntry = async function (
        snapshot,
        phase,
        transition,
        removed,
      ) {
        if (
          snapshot.sessionID === f.sessionID &&
          snapshot.condition === 'replacement' &&
          transition.source === 'create_goal'
        ) {
          writing.resolve();
          await releaseWrite.promise;
          if (rollback) throw Error('Controlled failure');
        }
        return write.call(this, snapshot, phase, transition, removed);
      };
      const choice = command('replacement');
      replacement = choice;
      await Promise.race([
        writing.promise,
        choice.then(() => {
          throw Error('missed replacement');
        }),
      ]);
      releaseAgent.resolve();
      await Promise.race([pending, f.firstPayload]);
      expect(f.payloads).toHaveLength(0);
      expect(f.pending?.attempts).toBe(0);
      releaseWrite.resolve();
      expect((await choice).ok).toBe(!rollback);
      await until(() => f.pending === undefined);
      expect(f.machine.state.condition).toBe(
        rollback ? 'original objective' : 'replacement',
      );
      expect(f.payloads).toHaveLength(rollback ? 1 : 0);
      if (rollback)
        expect(f.payloads[0]).toMatchObject({
          ...attachments,
          delivery: 'queue',
        });
    } finally {
      releaseAgent.resolve();
      releaseWrite.resolve();
      SessionStateManager.prototype.writeWalEntry = write;
      await Promise.allSettled([resume, replacement]);
      await f.dispose();
    }
  });
}

for (const hostEvent of [
  'session.inbox.enqueued',
  'session.input.admitted',
] as const) {
  test(`${hostEvent}: an earlier unanswered turn delivered during resume cannot block it`, async () => {
    const f = await fixture(true);
    try {
      const created = Date.now();
      await until(() => Date.now() > created);
      const resume = f.execute('resume', {});
      // The command has started, but its mutation is queued on the goal lock.
      const steer = f.human(hostEvent, 'What is next?', created);
      expect(humanTurnPending(f.runtime, f.sessionID)).toBe(true);
      await Promise.all([resume, steer]);
      expect(f.machine.snapshot().status).toBe('active');
      expect(humanTurnPending(f.runtime, f.sessionID)).toBe(false);
      expect(f.payloads).toHaveLength(1);
      expect(f.payloads[0].text).toContain('original objective');
    } finally {
      await f.dispose();
    }
  });
}
