/**
 * plugin-runtime.ts — the fixate-on composition root (host-agnostic runtime).
 *
 * Provides the factory and shared machinery: multi-goal session state manager,
 * AsyncLocalStorage isolation, persistence wiring, session API adapter,
 * and config/dispose hooks. Builds a `PluginHooks` object from host-supplied
 * options.
 *
 * Key invariants:
 * - Focus selects a command target. All active goals can continue. Ordered
 *   successors wait for their predecessors to settle.
 * - Persistence is fail-closed for terminal states.
 * - The disposed flag prevents hook execution after cleanup.
 */

import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {lstatSync} from 'node:fs';
import type {GoalState, PendingIntent} from './state-machine.ts';
import {GoalStateMachine} from './state-machine.ts';
import {deserializeGoal} from './persistence.ts';
import {savedIntentRevision} from './goal-types.ts';
import {
  cumulativeSessionUsageMessage,
  rememberSessionUsage,
} from './hooks-usage.ts';
import {
  createHooks,
  type PluginHooks,
  type SessionApi,
  type SessionContext,
} from './hooks.ts';
import type {CompletionGateDeps} from './completion-gate-run.ts';
import {consumeCommandDispatch} from './command-dispatch.ts';
import {type CreateGoalOptions, createGoalToolDefinitions} from './tools.ts';
import {loadLoopPolicy, type LoopPolicyOptions} from './continuation-loop.ts';
import {
  applyNativeGoalConfig,
  type NativeGoalConfigOptions,
  type OpenCodeConfig,
} from './native-agent-config.ts';
import {
  createOpenCodeSessionApi,
  type OpenCodeSessionApi,
} from './session-api.ts';
import {
  assertContainedInStateRoot,
  DEFAULT_STATE_ROOT,
  sessionStatePaths,
} from './session-paths.ts';
import {
  createChildSessionJudge,
  createChildSessionVerifier,
  defaultGoalMessenger,
  type Judge,
} from './child-session-verifier.ts';
import {createGoalBroadcaster} from './tui-state.ts';
import {resolveVerifier} from './completion-gate.ts';
import {
  createRuntimeState,
  DEFAULT_GOAL_OPTIONS,
  type DefaultGoalOptions,
  runtimeStorage,
  SessionStateManager,
} from './session-state-manager.ts';
import type {PluginOptions} from './plugin-options.ts';
import {createPersistenceWiring} from './plugin-persistence.ts';
import {createKickoffWiring} from './plugin-kickoff.ts';

export type {DefaultGoalOptions} from './session-state-manager.ts';
export {DEFAULT_GOAL_OPTIONS} from './session-state-manager.ts';

// Re-exported so callers of plugin-runtime can resolve plugin options from one module.
export type {PluginOptions} from './plugin-options.ts';
export {mergeRecovered} from './plugin-options.ts';

export async function GoalsPlugin(
  context: {client?: unknown; directory?: string} = {},
  pluginOptions: PluginOptions = {},
): Promise<PluginHooks & {tool?: Record<string, unknown>}> {
  const runtime = createRuntimeState();

  return runtimeStorage.run(runtime, async () => {
    const commandName =
      (pluginOptions.commandName ?? 'goal').trim().replace(/^\/+/, '').trim() ||
      'goal';
    const registerTools = pluginOptions.registerTools !== false;
    const registerCommand = pluginOptions.registerCommand !== false;
    const registerAgents = pluginOptions.registerAgents !== false;

    const defaultOpts: Required<DefaultGoalOptions> = {
      ...DEFAULT_GOAL_OPTIONS,
      ...pluginOptions.defaultGoalOptions,
      ...(pluginOptions.minDelayMs !== undefined
        ? {minDelayMs: pluginOptions.minDelayMs}
        : {}),
      ...(pluginOptions.maxPromptFailures !== undefined
        ? {maxPromptFailures: pluginOptions.maxPromptFailures}
        : {}),
      ...(pluginOptions.noToolCallTurnsBeforePause !== undefined
        ? {noToolCallTurnsBeforePause: pluginOptions.noToolCallTurnsBeforePause}
        : {}),
      ...(pluginOptions.maxRecentMessages !== undefined
        ? {maxRecentMessages: pluginOptions.maxRecentMessages}
        : {}),
      ...(pluginOptions.maxTokens !== undefined
        ? {maxTokens: pluginOptions.maxTokens}
        : {}),
      ...(pluginOptions.maxTurns !== undefined
        ? {maxTurns: pluginOptions.maxTurns}
        : {}),
      ...(pluginOptions.maxDurationMs !== undefined
        ? {maxDurationMs: pluginOptions.maxDurationMs}
        : {}),
      ...(pluginOptions.noProgressTokenThreshold !== undefined
        ? {noProgressTokenThreshold: pluginOptions.noProgressTokenThreshold}
        : {}),
      ...(pluginOptions.noProgressTurnsBeforePause !== undefined
        ? {noProgressTurnsBeforePause: pluginOptions.noProgressTurnsBeforePause}
        : {}),
      ...(pluginOptions.budgetWrapupRatio !== undefined
        ? {budgetWrapupRatio: pluginOptions.budgetWrapupRatio}
        : {}),
      // Completion-gate recovery overrides from opencode.json must be explicitly passed
      // to avoid falling back to DEFAULT_GOAL_OPTIONS defaults.
      ...(pluginOptions.maxRecoveryTurns !== undefined
        ? {maxRecoveryTurns: pluginOptions.maxRecoveryTurns}
        : {}),
      ...(pluginOptions.maxUnchangedResults !== undefined
        ? {maxUnchangedResults: pluginOptions.maxUnchangedResults}
        : {}),
      ...(pluginOptions.maxBlockedTurns !== undefined
        ? {maxBlockedTurns: pluginOptions.maxBlockedTurns}
        : {}),
      ...(pluginOptions.languageTriage !== undefined
        ? {languageTriage: pluginOptions.languageTriage}
        : {}),
    };

    const persistState = pluginOptions.persistState ?? true;
    const workspaceDirectory = context.directory?.trim() || process.cwd();
    const resolveWorkspacePath = (path: string): string => {
      // Allow explicit absolute overrides, but prevent relative paths from escaping the workspace.
      if (isAbsolute(path)) return path;
      const workspace = resolve(workspaceDirectory);
      const resolved = resolve(workspace, path);
      const rel = relative(workspace, resolved);
      if (rel.startsWith('..')) {
        throw new Error(
          `state/ledger path escapes the workspace and is refused: ${path}`,
        );
      }
      // Reject symlinked directory segments between workspace root and resolved path.
      // writeStateFile creates directories via node:fs which follows symlinks; without
      // this check, a symlink could redirect persisted state to an arbitrary location.
      //
      // This walk guards segments strictly ABOVE the state root; `assertContainedInStateRoot`
      // validates the root segment and everything below it during per-session writes.
      let dir = dirname(resolved);
      while (dir.length > workspace.length) {
        try {
          const info = lstatSync(dir);
          if (info.isSymbolicLink()) {
            throw new Error(
              `refusing goal persistence through symlinked directory: ${dir}`,
            );
          }
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.startsWith('refusing goal persistence')
          )
            throw error;
          // Non-existent intermediate directories are permissible (created later).
        }
        dir = dirname(dir);
      }
      return resolved;
    };
    const explicitStateRoot =
      pluginOptions.stateRoot ?? process.env.FIXATE_ON_STATE_ROOT;
    const stateRoot = resolveWorkspacePath(
      explicitStateRoot ?? DEFAULT_STATE_ROOT,
    );
    runtime.stateRoot = stateRoot;
    /**
     * Validates that all derived paths for a session (directory, state snapshot,
     * and WAL ledger) stay contained within the state root.
     */
    const pathsForSession = (
      sessionID: string,
    ): {sessionDir: string; statePath: string; ledgerPath: string} => {
      const paths = sessionStatePaths(stateRoot, sessionID);
      assertContainedInStateRoot(stateRoot, paths.sessionDir);
      assertContainedInStateRoot(stateRoot, paths.statePath);
      assertContainedInStateRoot(stateRoot, paths.ledgerPath);
      return paths;
    };

    const logError = async (message: string, error?: unknown) => {
      try {
        const client = context.client as
          {app?: {log?: (input: unknown) => Promise<unknown>}} | undefined;
        const entry = {
          service: 'fixate-on',
          level: 'error',
          message: `${message}: ${error instanceof Error ? error.message : String(error)}`,
        };
        // The 1.x server supplies the legacy SDK. Its /log endpoint takes
        // the service, level and message in the request body.
        await client?.app?.log?.(
          pluginOptions.sdkShape === 'flat' ? entry : {body: entry},
        );
      } catch {
        // Logging is best-effort.
      }
    };

    // Initialize persistence wiring before SessionStateManager; stateManager is passed
    // as a lazy reference to resolve circular initialization dependencies.
    const stateManagerRef: {current?: SessionStateManager} = {};
    const persistence = await createPersistenceWiring({
      runtime,
      persistState,
      stateRoot,
      pathsForSession,
      getStateManager: () => {
        const sm = stateManagerRef.current;
        if (!sm)
          throw new Error(
            'persistFn invoked before SessionStateManager was constructed',
          );
        return sm;
      },
      pluginOptions,
      logError,
    });
    const {
      prepareSession,
      persistFn,
      unreadableSessions,
      refusedSessions,
      heldLeases,
      sessionOwnership,
      initialState,
      initialStateError,
      invalidatedBySession,
    } = persistence;
    if (initialStateError) {
      await logError(
        'failed to recover persisted goal state; starting with empty state',
        initialStateError,
      );
    }

    // Sessions with unreadable state are permanently latched as undrivable.
    // Lease refusals are dynamic and clear once the lock is released.
    runtime.canDriveSession = (sessionID: string): boolean =>
      !refusedSessions.has(sessionID) && !unreadableSessions.has(sessionID);

    const stateManager = new SessionStateManager(
      // An empty root disables state and WAL ledger persistence.
      runtime,
      persistFn,
      persistState ? stateRoot : '',
      initialState,
      invalidatedBySession,
      // prepareSession seeds the sequence counter and acquires the lock prior to writes.
      prepareSession,
      pluginOptions.ledgerMaxBytes,
      pluginOptions.ledgerRetentionFiles,
      pluginOptions.maxStoredResults,
      pluginOptions.resultRetentionMs,
      defaultOpts,
      logError,
    );
    stateManagerRef.current = stateManager;

    // Transport contract: only `pluginOptions.tuiTransport` (metadata channel) is used
    // for server-to-companion updates. The v1 `client.tui.publish` renders on-screen toasts,
    // so it is kept silent to prevent flooding users with state JSON blobs.
    {
      if (pluginOptions.tuiTransport) {
        stateManager.setBroadcaster(
          createGoalBroadcaster({publish: pluginOptions.tuiTransport}),
        );
        runtime.hasTuiCompanion = true;
      } else {
        const tuiClient = context.client as
          | {
              tui?: {publish?: (input: unknown) => Promise<unknown>};
            }
          | undefined;
        if (tuiClient?.tui?.publish) {
          runtime.hasTuiCompanion = true;
        }
      }
    }

    if (initialState) {
      // Seed ordered flags prior to recovery pause mutations; otherwise, intermediate
      // writes would project an empty sequence set and lose ordering state.
      stateManager.setOrdered(initialState.sessionOrdered);

      // Pass 1: instantiate all state machines first so that any subsequent persistence
      // calls have visibility into the complete session graph.
      for (const serialized of initialState.goals) {
        const goal = deserializeGoal(serialized);
        const machine = new GoalStateMachine(goal, {
          onCommit: stateManager.createOnCommit(),
          onUsageUpdate: stateManager.createOnUsageUpdate(),
        });
        let goals = runtime.sessionGoals.get(goal.sessionID);
        if (!goals) {
          goals = [];
          runtime.sessionGoals.set(goal.sessionID, goals);
        }
        goals.push(machine);
      }
      if (initialState.results) {
        const now = Date.now();
        const retentionMs = pluginOptions.resultRetentionMs ?? 604800000;
        for (const result of initialState.results) {
          if (now - result.finishedAt < retentionMs) {
            let archive = runtime.sessionArchive.get(result.sessionID);
            if (!archive) {
              archive = [];
              runtime.sessionArchive.set(result.sessionID, archive);
            }
            archive.push(result);
          }
        }
      }
      // Recovery already paired each claim with its checkpoint and replayed
      // committed revisions. Hydrate before any per-session recovery writes.
      for (const {sessionID, ...intent} of initialState.pendingIntents ?? []) {
        const goal = runtime.sessionGoals
          .get(sessionID)
          ?.find(m => m.state.goalId === intent.goalId)?.state;
        if (
          goal &&
          goal.stopReason !== 'queued' &&
          goal.runId === intent.runId &&
          savedIntentRevision(goal) === intent.revision
        )
          runtime.pendingIntents.set(`${sessionID}:${goal.goalId}`, {
            ...intent,
            revision: goal.revision,
          });
      }
      const sessions = new Set(runtime.sessionGoals.keys());
      for (const receipt of stateManager.getUnconvergedSettlements())
        sessions.add(receipt.sessionID);
      for (const sessionID of sessions) {
        try {
          await stateManager.recoverSession(sessionID);
        } catch (error) {
          // An interrupted recovery may have written only some transitions.
          // Reload it from disk after repair before authorizing more work.
          unreadableSessions.add(sessionID);
          runtime.recoveryPendingSessions.delete(sessionID);
          console.error(
            `[fixate-on] Cannot recover goals in session ${sessionID}. Repair its saved state and reload the plugin. ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    // Session API adapter setup (defensive stub for headless/test environments).
    let sessionApi: OpenCodeSessionApi;
    const clientWithSession = context.client as {session?: unknown} | undefined;
    if (
      clientWithSession?.session &&
      typeof clientWithSession.session === 'object'
    ) {
      sessionApi = createOpenCodeSessionApi(context.client, {
        preferredShape: pluginOptions.sdkShape === 'flat' ? 'flat' : 'legacy',
        requireFreshMessages: true,
      });
    } else {
      sessionApi = {
        messages: async () => [],
        promptAsync: async () => ({}),
        createSession: async () => ({}),
        createChild: async () => ({}),
        prompt: async () => ({}),
        update: async () => ({}),
        get: async () => ({}),
        delete: async () => ({}),
        abort: async () => ({}),
      };
    }

    const readUsage = sessionApi.usage;
    if (readUsage) {
      runtime.prepareGoalUsage = async (sessionID, budgeted) => {
        try {
          const reading = cumulativeSessionUsageMessage(
            sessionID,
            await readUsage(sessionID),
          );
          rememberSessionUsage(runtime, sessionID, reading);
        } catch {
          if (budgeted)
            throw new Error(
              'Could not read session usage to start the token budget. Retry when the session is available.',
            );
        }
        if (runtime.disposed || runtime.canDriveSession?.(sessionID) === false)
          throw new Error('NOT SAVED — this session is no longer available.');
      };
    }

    const loopPolicyOptions: LoopPolicyOptions = {
      noProgressTokenThreshold: defaultOpts.noProgressTokenThreshold,
      noProgressTurnsBeforePause: defaultOpts.noProgressTurnsBeforePause,
      noToolCallTurnsBeforePause: defaultOpts.noToolCallTurnsBeforePause,
      budgetWrapupRatio: defaultOpts.budgetWrapupRatio,
    };
    const loopPolicy = await loadLoopPolicy(
      pluginOptions.loopPolicyPath ?? null,
      loopPolicyOptions,
    );

    // Completion claims require verifier attestation. A judge model is enabled by default
    // unless explicitly disabled with `childSessionJudge: false`.
    const judgeEnabled = pluginOptions.childSessionJudge !== false;
    let verifierRegistrationReady = !judgeEnabled || registerAgents;
    const builtInJudge = judgeEnabled
      ? createChildSessionJudge(context.client, {
          ...(pluginOptions.judgeOptions ?? {}),
          agent: pluginOptions.verifierAgentName ?? 'goal-verify',
        })
      : null;
    const completionJudge: Judge | null =
      typeof pluginOptions.judge === 'function'
        ? pluginOptions.judge
        : builtInJudge
          ? ctx =>
              verifierRegistrationReady
                ? builtInJudge(ctx)
                : Promise.resolve({
                    approved: false,
                    reason:
                      'owned verifier agent registration was not confirmed',
                  })
          : null;

    const childSessionVerifier = judgeEnabled
      ? createChildSessionVerifier(context.client, {
          agent: pluginOptions.verifierAgentName ?? 'goal-verify',
          ...(pluginOptions.judgeOptions ?? {}),
        })
      : null;
    const configuredVerifier =
      typeof pluginOptions.judge === 'function'
        ? async (
            ctx: Parameters<NonNullable<typeof childSessionVerifier>>[0],
          ) => {
            const result = await pluginOptions.judge!({
              goal: ctx.goal,
              sessionID: ctx.goal.sessionID,
              latestText: ctx.latestText,
            });
            return {
              schema_version: 1 as const,
              task_id: ctx.taskId,
              state: result.approved
                ? ('COMPLETE' as const)
                : ('WORKING' as const),
              candidate: ctx.candidateIdentity.candidate,
              fingerprint: ctx.candidateIdentity.fingerprint,
              outstanding: result.approved
                ? []
                : [
                    result.reason ||
                      'the configured verifier rejected completion',
                  ],
              evidence: [
                result.approved
                  ? 'the configured verifier approved completion'
                  : result.reason ||
                    'the configured verifier rejected completion',
              ],
            };
          }
        : childSessionVerifier;

    // Fallback contract bounds for CompletionGateDeps; individual goals maintain authoritative bounds.
    const recoveryConfig = {
      maxRecoveryTurns: defaultOpts.maxRecoveryTurns,
      maxUnchangedResults: defaultOpts.maxUnchangedResults,
    };

    // All execution verification is agent-driven via the judge; no shell or process commands are run.
    const runVerifier: CompletionGateDeps['runVerifier'] = async ctx => {
      const resolution = await resolveVerifier({
        cwd: ctx.cwd,
        judge: configuredVerifier,
      });

      if (resolution.kind === 'judge') {
        try {
          const verdict = await resolution.judge({
            cwd: ctx.cwd,
            taskId: ctx.goal.goalId,
            candidateIdentity: ctx.candidateIdentity,
            goal: ctx.goal,
            latestText: ctx.latestText,
            sessionEvidence: ctx.sessionEvidence,
          });
          return {verdict, checkPath: 'judge'};
        } catch (err) {
          return {
            failure: {
              kind: 'judge-error',
              error: err instanceof Error ? err.message : String(err),
            },
            checkPath: 'judge',
          };
        }
      }

      return {failure: {kind: 'unavailable'}, checkPath: 'none'};
    };

    const completionGate: CompletionGateDeps = {runVerifier, recoveryConfig};

    const goalMessagesEnabled = pluginOptions.goalMessages !== false;
    const goalMessenger = pluginOptions.goalMessenger
      ? pluginOptions.goalMessenger
      : (sessionID: string, text: string) =>
          defaultGoalMessenger(context.client, sessionID, text);
    const announceGoalDecision = async (
      sessionID: string,
      text: string,
    ): Promise<void> => {
      if (!goalMessagesEnabled) return;
      try {
        await goalMessenger(sessionID, text);
      } catch {
        // Notification delivery is best-effort.
      }
    };

    const getSessionContext = (
      sessionID: string,
    ): SessionContext | undefined => {
      if (!sessionID || typeof sessionID !== 'string' || !sessionID.trim())
        return undefined;
      // Enforce strict session isolation: contexts are immutable bounds to their specific sessionID.
      const ownedSessionID = sessionID.trim();
      return {
        sessionID: ownedSessionID,
        workspaceDirectory,
        getMachine: () => stateManager.getMachine(ownedSessionID),
        hasRetainedKickoff: goalId =>
          runtime.pendingKickoffDispatch?.get(ownedSessionID)?.has(goalId) ??
          false,
        kickoffAdmissionInFlight: goalId =>
          runtime.pendingKickoffDispatch?.get(ownedSessionID)?.get(goalId)
            ?.inFlight ?? false,
        listMachines: () => stateManager.listMachines(ownedSessionID),
        listActiveGoals: () => stateManager.listActiveGoals(ownedSessionID),
        listArchivedResults: () =>
          stateManager.listArchivedResults(ownedSessionID),
        prepareGoalUsage: runtime.prepareGoalUsage?.bind(
          undefined,
          ownedSessionID,
        ),
        createGoal: (objective: string, options: CreateGoalOptions) => {
          return stateManager.createGoal(ownedSessionID, objective, {
            ...options,
            maxTokens: options.maxTokens ?? defaultOpts.maxTokens,
            maxTurns: options.maxTurns ?? defaultOpts.maxTurns,
            maxDurationMs: options.maxDurationMs ?? defaultOpts.maxDurationMs,
          });
        },
        replaceGoals: (objective: string, options: CreateGoalOptions) => {
          return stateManager.replaceGoals(ownedSessionID, objective, {
            ...options,
            maxTokens: options.maxTokens ?? defaultOpts.maxTokens,
            maxTurns: options.maxTurns ?? defaultOpts.maxTurns,
            maxDurationMs: options.maxDurationMs ?? defaultOpts.maxDurationMs,
          });
        },
        removeGoal: (
          goalId: string,
          caller?: import('./state-machine.ts').TransitionSource,
        ) => {
          return stateManager.removeGoal(ownedSessionID, goalId, caller);
        },
        clearSession: () => stateManager.clearEmptySession(ownedSessionID),
        getMachineById: (goalId: string) =>
          stateManager
            .listMachines(ownedSessionID)
            .find(m => m.state.goalId === goalId) ?? null,
        focusGoal: (goalId: string) =>
          stateManager.focusGoal(ownedSessionID, goalId),
        addOrderedSession: () => stateManager.addOrderedSession(ownedSessionID),
        isOrdered: () => stateManager.isOrdered(ownedSessionID),
        withLifecycle: operation =>
          stateManager.withSessionLifecycle(ownedSessionID, operation),
        autoPromote: async predecessor => {
          await stateManager.autoPromote(ownedSessionID, predecessor);
        },
        beginSettlement: receipt => stateManager.beginSettlement(receipt),
        recoverSettlements: () =>
          stateManager.recoverSettlements(ownedSessionID),
        completeSettlement: goalId => stateManager.completeSettlement(goalId),
        setPendingIntent: (goalId: string, intent: PendingIntent | null) => {
          const key = `${ownedSessionID}:${goalId}`;
          if (intent) {
            runtime.pendingIntents.set(key, intent);
          } else {
            runtime.pendingIntents.delete(key);
          }
        },
        getPendingIntent: (goalId: string) =>
          runtime.pendingIntents.get(`${ownedSessionID}:${goalId}`) ?? null,
        getAllPendingIntents: () =>
          [...runtime.pendingIntents.entries()]
            .filter(([key]) => key.startsWith(`${ownedSessionID}:`))
            .map(([, intent]) => intent),
        persist: async () => stateManager.persist(ownedSessionID),
        isOwnedElsewhere: () => refusedSessions.has(ownedSessionID),
      };
    };

    const transitionReceipt = async (
      sessionID: string,
      before: GoalState | null,
      after: GoalState | null,
      source: 'user-command' | 'goal-command',
      checkpointSaved: boolean,
    ): Promise<{receipt: string; changed: boolean}> => {
      const changed =
        before === null
          ? after !== null
          : after === null ||
            before.goalId !== after.goalId ||
            before.runId !== after.runId ||
            before.revision !== after.revision ||
            before.status !== after.status ||
            before.condition !== after.condition ||
            checkpointSaved;
      if (!changed || !after) return {receipt: '', changed};
      const receipt = [
        `[Goal transition receipt] source=${source}`,
        `session=${sessionID}`,
        `goal=${after.goalId}`,
        `run=${after.runId}`,
        `revision=${after.revision}`,
        ...(checkpointSaved ? [`checkpoint=${after.trackingRevision}`] : []),
        `status=${after.status}`,
        `objective=${after.condition}`,
        'Authoritative state already changed. Do not call a lifecycle tool to repeat this transition; continue from this state or use a goal tool only for a deliberate, constrained action.',
      ].join(' ');
      // A named command can affect a background goal while focus stays put.
      const machine = stateManager
        .listMachines(sessionID)
        .find(m => m.state.goalId === after.goalId);
      if (machine) {
        try {
          await machine.addNotice('user-intervention', receipt, {
            skipPersist: false,
            guard: goal =>
              goal.runId === after.runId && goal.revision === after.revision,
          });
        } catch (error) {
          // A receipt write cannot undo a command that already committed.
          await logError('Could not record the command receipt', error);
          await stateManager.persist(sessionID);
        }
      }
      return {receipt, changed};
    };

    const kickoff = createKickoffWiring({
      runtime,
      stateManager,
      sessionApi: sessionApi as unknown as OpenCodeSessionApi,
      getSessionContext,
      transitionReceipt,
      commandName,
      registerCommand,
      kickoffDelayMs: pluginOptions.kickoffDelayMs,
    });
    const {kickoffTimers} = kickoff;
    runtime.clearKickoffTimer = kickoff.clearKickoffTimer;
    runtime.scheduleKickoff = kickoff.scheduleKickoff;
    runtime.getGoalStatus = (sessionID, goalId) => {
      const context = getSessionContext(sessionID);
      const machine = goalId
        ? (context?.getMachineById?.(goalId) ?? null)
        : (context?.getMachine() ?? null);
      return machine?.snapshot().status;
    };
    if (registerCommand) {
      runtime.executeSlashCommand = kickoff.executeSlashCommand;
    }

    const hooks = createHooks({
      getSessionContext,
      getLoopPolicy: () => loopPolicy,
      commandName,
      sessionApi: sessionApi as unknown as SessionApi,
      logError,
      runtime,
      defaultOpts,
      announceGoalDecision,
      completionJudge,
      completionGate,
      verifierAvailability:
        Boolean(pluginOptions.judge) || Boolean(judgeEnabled && registerAgents)
          ? 'configured'
          : 'unavailable',
      workspaceDirectory,
      idlePoller: pluginOptions.idlePoller,
      idlePollerIntervalMs: pluginOptions.idlePollerIntervalMs,
      idleQuietMs: pluginOptions.idleQuietMs,
      idleGraceMs: pluginOptions.idleGraceMs,
      warnTurnsRemaining: pluginOptions.warnTurnsRemaining,
      warnDurationMsRemaining: pluginOptions.warnDurationMsRemaining,
      warnTokensRemaining: pluginOptions.warnTokensRemaining,
    });

    hooks['command.execute.before'] = kickoff.commandExecuteBefore;

    hooks.config = async (config: unknown) => {
      const configOptions: NativeGoalConfigOptions = {
        registerAgents,
        registerCommand,
        goalAgentName: pluginOptions.goalAgentName ?? 'goal',
        verifierAgentName: pluginOptions.verifierAgentName ?? 'goal-verify',
        requireVerifierOwnership: judgeEnabled,
        // When judge is enabled, verifier agent must be verified read-only even
        // if registerAgents is false, preventing inadvertent write permissions.
        verifierAgentAddressed: judgeEnabled,
        commandName,
      };
      applyNativeGoalConfig(config as OpenCodeConfig, configOptions);
      if (judgeEnabled && registerAgents) verifierRegistrationReady = true;
    };

    hooks['experimental.compaction.autocontinue'] = async (
      input: {sessionID?: string},
      output: {
        enabled?: boolean;
      },
    ) => {
      if (!input?.sessionID || !output) return;
      if (runtime.disposed) return;
      const machine = stateManager.getMachine(input.sessionID);
      if (!machine) return;
      const goal = machine.snapshot();
      if (goal.status === 'active' || goal.finalizing) {
        output.enabled = false;
      }
    };

    if (!registerCommand) {
      delete hooks['command.execute.before'];
    }

    if (registerTools) {
      const toolDefs = await createGoalToolDefinitions(
        getSessionContext,
        runtime.prepareMutation,
      );
      if (toolDefs) {
        hooks.tool = toolDefs as Record<string, unknown>;

        // Subcommand dispatch tunnel for OpenCode v2 compatibility. In v2, the
        // `command.execute.before` hook was dropped, so routing commands via a tool
        // provides deterministic control for both the agent and the TUI companion.
        let z: typeof import('zod') | null = null;
        try {
          z = await import('zod');
        } catch {
          /* Zod unavailable — proceed with permissive schema */
        }
        (hooks.tool as Record<string, unknown>)['goal-command'] = {
          description:
            'Execute a goal workflow subcommand: `status`, `list`, `history`, `clear`, `pause`, ' +
            '`resume`, `edit <objective>`, `checkpoint <summary>`, `focus <goal_id>`, `add <objective>`, ' +
            'or `sequence <objective-a; objective-b>`. Prefer the dedicated goal tools (create_goal, ' +
            'update_goal, focus_goal, list_goals, get_goal) when the operation has one; use this tool ' +
            'for the lifecycle operations that do not (pause/resume/clear/edit/checkpoint/sequence).',
          args: z
            ? {
                subcommand: z
                  .string()
                  .describe(
                    'The goal subcommand line, e.g. `add fix the tests`.',
                  ),
              }
            : {},
          execute: async (
            args: Record<string, unknown>,
            ctx: {sessionID: string},
          ) => {
            const sessionID = ctx?.sessionID ?? '';
            if (!sessionID)
              return 'Goal command requires an active session (no sessionID in the tool context).';
            if (typeof sessionID === 'string' && sessionID.trim()) {
              runtime.liveSessions.add(sessionID);
            }
            const session = getSessionContext(sessionID);
            if (!session) return 'No active goal session.';
            const sub =
              typeof args?.subcommand === 'string'
                ? args.subcommand.trim()
                : '';
            // Deduplicate executions when hosts invoke both the command hook and the tool.
            const duplicate = consumeCommandDispatch(sessionID, sub);
            if (duplicate) {
              return duplicate.receipt
                ? `${duplicate.result}\n\n${duplicate.receipt}`
                : duplicate.result;
            }
            const result = await kickoff.executeSlashCommand(
              {sessionID, command: commandName, arguments: sub},
              {skipReplayRecord: true, source: 'goal-command'},
            );
            return result.receipt
              ? `${result.text}\n\n${result.receipt}`
              : result.text;
          },
        };
        runtime.threadToolsRegistered = true;
      }
    }

    (hooks as PluginHooks & {dispose?: () => Promise<void>}).dispose =
      async () => {
        if (runtime.disposed) return;
        runtime.disposed = true;
        runtime.executeSlashCommand = undefined;
        runtime.clearKickoffTimer = undefined;
        runtime.scheduleKickoff = undefined;
        runtime.pendingKickoffDispatch?.clear();
        runtime.announceKickoffFailure = undefined;
        runtime.prepareKickoffAdmission = undefined;
        runtime.completeKickoffAdmission = undefined;
        runtime.recoveryPendingSessions.clear();
        runtime.queuedInputMessageIDs.clear();
        runtime.steeredInputMessageIDs.clear();
        runtime.surfacedQueuedMessageIDs.clear();
        runtime.backgroundBlockedUntil.clear();
        runtime.userInterventions.clear();
        runtime.backgroundDeferrals?.clear();
        runtime.inboxPayloadsByID?.clear();
        for (const controller of runtime.continuationControllers.values())
          controller.abort();
        for (const timer of kickoffTimers.values()) clearTimeout(timer);
        kickoffTimers.clear();
        try {
          await stateManager.drainWalWrites();
        } catch {
          // Best-effort flush
        }
        try {
          await runtime.drainPersistence?.();
        } catch {
          // Best-effort flush
        }
        await Promise.allSettled(sessionOwnership.values());
        // Release session file locks to permit reacquisition upon reload.
        for (const lease of heldLeases.values()) {
          try {
            await lease.release();
          } catch {
            // Best-effort release
          }
        }
        heldLeases.clear();
        sessionOwnership.clear();
      };

    // The runtime is exposed on the returned hooks object so host adapters
    // (e.g. plugin-v2.ts) can record host-side delivery evidence into it.
    (hooks as PluginHooks & {runtime?: typeof runtime}).runtime = runtime;

    return hooks;
  });
}
