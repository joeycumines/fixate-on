// Regression: two concurrent `add` commands must each dispatch their own
// goalID, not both attach the first newly-active goal.
import {expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createKickoffWiring} from '../src/plugin-kickoff.ts';
import {
  createRuntimeState,
  DEFAULT_GOAL_OPTIONS,
  SessionStateManager,
} from '../src/session-state-manager.ts';

import {waitFor} from './wait-for.ts';

function makeOptions() {
  return {
    maxTokens: DEFAULT_GOAL_OPTIONS.maxTokens,
    maxTurns: DEFAULT_GOAL_OPTIONS.maxTurns,
    maxDurationMs: DEFAULT_GOAL_OPTIONS.maxDurationMs,
    noProgressTokenThreshold: DEFAULT_GOAL_OPTIONS.noProgressTokenThreshold,
    noProgressTurnsBeforePause: DEFAULT_GOAL_OPTIONS.noProgressTurnsBeforePause,
    noToolCallTurnsBeforePause: DEFAULT_GOAL_OPTIONS.noToolCallTurnsBeforePause,
    budgetWrapupRatio: DEFAULT_GOAL_OPTIONS.budgetWrapupRatio,
    minDelayMs: DEFAULT_GOAL_OPTIONS.minDelayMs,
    maxPromptFailures: DEFAULT_GOAL_OPTIONS.maxPromptFailures,
    maxRecentMessages: DEFAULT_GOAL_OPTIONS.maxRecentMessages,
    maxRecoveryTurns: DEFAULT_GOAL_OPTIONS.maxRecoveryTurns,
    maxUnchangedResults: DEFAULT_GOAL_OPTIONS.maxUnchangedResults,
    maxBlockedTurns: DEFAULT_GOAL_OPTIONS.maxBlockedTurns,
    languageTriage: DEFAULT_GOAL_OPTIONS.languageTriage,
  };
}

test('concurrent add commands each dispatch their own goalID', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fixate-concurrent-add-'));
  const runtime = createRuntimeState();
  runtime.canDriveSession = () => true;
  const manager = new SessionStateManager(
    runtime,
    async () => true,
    root,
    {version: 1, goals: [], results: [], sessionOrdered: []},
    new Map<string, readonly string[]>(),
    async () => true,
    1024,
    3,
    10,
    86_400_000,
    makeOptions(),
    async () => {},
  );
  const sessionID = 's-concurrent';
  runtime.sessionGoals.set(sessionID, []);
  runtime.focusedGoalId.set(sessionID, '');

  const prompts: Array<{
    goalId: string;
    text: string;
  }> = [];
  const sessionApi = {
    messages: async () => [],
    promptAsync: async (_sid: string, input: Record<string, unknown>) => {
      const part = (input.parts as Array<Record<string, unknown>>)[0];
      prompts.push({
        goalId: String(
          (part?.metadata as Record<string, unknown> | undefined)?.goalId ??
            part?.text ??
            '',
        ),
        text: String(part?.text ?? ''),
      });
      return {};
    },
  } as never;

  const wiring = createKickoffWiring({
    runtime,
    stateManager: manager,
    sessionApi,
    getSessionContext: () =>
      ({
        getMachine: () => manager.getMachine(sessionID),
        listMachines: () => manager.listMachines(sessionID),
        getMachineById: (id: string) =>
          manager
            .listMachines(sessionID)
            .find(m => m.snapshot().goalId === id) ?? null,
        replaceGoals: async () => manager.getMachine(sessionID),
        setPendingIntent: () => {},
        getPendingIntent: () => null,
        listArchivedResults: () => [],
        listActiveGoals: () =>
          manager.listMachines(sessionID).map(m => m.snapshot()),
        sessionID,
        createGoal: (objective: string, options?: Record<string, unknown>) =>
          manager.createGoal(sessionID, objective, options ?? {}),
        removeGoal: async () => {},
        clearSession: () => {},
        focusGoal: async () => ({
          ok: true as const,
          machine: manager.getMachine(sessionID),
        }),
        addOrderedSession: () => {},
        isOrdered: () => false,
        getAllPendingIntents: () => [],
        persist: async () => true,
        isOwnedElsewhere: () => false,
      }) as never,
    transitionReceipt: async () => ({receipt: '', changed: true}),
    commandName: 'goal',
    registerCommand: true,
    kickoffDelayMs: 0,
  });

  try {
    const [resA, resB] = await Promise.all([
      wiring.executeSlashCommand(
        {sessionID, command: 'goal', arguments: 'add first objective'},
        {skipKickoff: false},
      ),
      wiring.executeSlashCommand(
        {sessionID, command: 'goal', arguments: 'add second objective'},
        {skipKickoff: false},
      ),
    ]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    expect(resA.enteredActive).toBe(true);
    expect(resB.enteredActive).toBe(true);
    const goalA = resA.after?.goalId;
    const goalB = resB.after?.goalId;
    expect(goalA).toBeTruthy();
    expect(goalB).toBeTruthy();
    expect(goalA).not.toBe(goalB);
    expect(resA.after?.condition).toBe('first objective');
    expect(resB.after?.condition).toBe('second objective');

    await waitFor(
      () => prompts.length >= 2,
      'both independent kickoff timers to dispatch',
    );
    // Each concurrent add dispatches its own retained kickoff. A prompt must
    // target each command's own objective — neither may be lost or overwritten
    // by the other's dispatch, and no prompt may target an unrelated goal.
    expect(prompts).toHaveLength(2);
    expect(
      prompts.filter(p => p.text.includes('first objective')),
    ).toHaveLength(1);
    expect(
      prompts.filter(p => p.text.includes('second objective')),
    ).toHaveLength(1);
    const texts = prompts.map(p => p.text).join('\n');
    expect(texts).toContain('first objective');
    expect(texts).toContain('second objective');
  } finally {
    for (const t of wiring.kickoffTimers.values()) clearTimeout(t);
    rmSync(root, {recursive: true, force: true});
  }
});
