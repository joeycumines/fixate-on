import {buildContinueMessage} from './steering.ts';
import type {ContinuationDecision} from './continuation-loop.ts';
import type {HookDeps, SessionContext} from './hooks-types.ts';
import type {
  GoalState,
  GoalStateMachine,
  MutationOptions,
} from './state-machine.ts';
import {createGoalWorkScope} from './goal-work-scope.ts';
import {isDeferError, isSessionGoneError} from './hooks-errors.ts';
import {acquirePromptInFlight} from './session-runtime.ts';
import {GOAL_TUI_METADATA_KEY} from './tui-state.ts';

// Snapshot spread preserves this private token across mutation rollback;
// JSON persistence omits it. A restarted process cannot own an old prompt.
const PROMPT_OWNER = Symbol('continuation prompt owner');
const PROMPT_EPOCH = Symbol('continuation control epoch');
const deferralEpochs = new WeakMap<GoalStateMachine, number>();

/** Prepare and account for one continuation without crossing a newer command. */
export async function executeContinuation(
  decision: Extract<ContinuationDecision, {type: 'continue'}>,
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  deps: HookDeps,
  opts: {
    repetitionWarning?: boolean;
    inheritedAgent?: string;
    triageNextStep?: string;
  },
): Promise<void> {
  const goal = machine.snapshot();
  if (goal.status !== 'active' && !goal.finalizing) return;
  const scope = createGoalWorkScope(sessionID, session, machine, deps);
  const controlEpoch = machine.currentControlEpoch;
  const runtime = deps.runtime;
  const sourceAssistantMessageID =
    goal.lastAssistantMessageID || '<no-assistant>';
  if (
    runtime &&
    goal.continuationClaim?.runId === goal.runId &&
    goal.continuationClaim.sourceAssistantMessageID ===
      sourceAssistantMessageID &&
    ((goal.continuationClaim as {[PROMPT_EPOCH]?: number})[PROMPT_EPOCH] ??
      0) === controlEpoch
  )
    return;

  // The private token owns this attempt's preparation and finalizing flag. A
  // transition clears the claim; another continuation gets a distinct token.
  // Agent bookkeeping may copy the claim without transferring its ownership.
  const owner = Symbol();
  const claim = {
    runId: goal.runId,
    sourceAssistantMessageID,
    [PROMPT_OWNER]: owner,
    [PROMPT_EPOCH]: controlEpoch,
  };
  const ownsPreparation = (current: Readonly<GoalState> = machine.snapshot()) =>
    scope.ownsMachine() &&
    current.runId === goal.runId &&
    current.status === goal.status &&
    (current.continuationClaim as typeof claim | null)?.[PROMPT_OWNER] ===
      owner;
  const ownsAttempt = (current: Readonly<GoalState> = machine.snapshot()) =>
    ownsPreparation(current) && machine.currentControlEpoch === controlEpoch;
  const ownsResponse = (current?: Readonly<GoalState>) =>
    ownsAttempt(current) && deps.idleGuard?.() !== false;
  const canSubmit = (current?: Readonly<GoalState>) =>
    !scope.retiring() && ownsResponse(current);

  // One preparation transaction is released if no host call was made. Restore
  // only values still owned by this preparation, preserving later bookkeeping
  // (including agent progress) and every configured brake.
  const restorePreparation: Array<(current: GoalState) => void> = [];
  const preparedField = <K extends keyof GoalState>(
    current: GoalState,
    key: K,
    value: GoalState[K],
  ) => {
    const before = current[key];
    current[key] = value;
    restorePreparation.push(g => {
      if (g[key] === value) g[key] = before;
    });
  };

  // Agent bookkeeping may settle while persistence is awaited. It neither
  // transfers this attempt's owner nor changes the user's control boundary.
  // A revision-only recheck here could strand an undispatched claim forever.
  const prepare = async (
    fn: (goal: GoalState) => void,
    options: MutationOptions,
  ): Promise<boolean> => {
    const result = await machine.mutate(fn, {
      ...options,
      guard: current =>
        canSubmit(current) && (options.guard?.(current) ?? true),
    });
    return result.ok && canSubmit();
  };

  let response: {error?: {name?: string; message?: string}} = {};
  let promptDeferred = false;
  let promptInvoked = false;
  let cancelledBeforeSubmission = false;
  let deliveredGoal: GoalState | undefined;
  let releasePrompt = () => {};
  try {
    const installed = await machine.mutate(
      g => {
        g.continuationClaim = claim;
      },
      {
        source: 'idle-handler',
        detail: 'Set continuation claim',
        skipPersist: true,
        guard: scope.current,
      },
    );
    if (!installed.ok || !canSubmit()) return;
    if (
      !(await prepare(
        g => {
          preparedField(g, 'turnCount', g.turnCount + 1);
          preparedField(g, 'lastContinueAt', Date.now());
          preparedField(g, 'attestationRetryAt', 0);
          if (!g.blockedAssertedThisTurn) preparedField(g, 'blockedTurns', 0);
          preparedField(g, 'blockedAssertedThisTurn', false);
          if (!decision.budgetWrapup && !decision.budgetLimit)
            preparedField(
              g,
              'lastStatus',
              `Continuing after assistant turn ${g.turnCount}.`,
            );
        },
        {source: 'idle-handler', detail: 'Incremented turn count'},
      ))
    )
      return;

    if (decision.budgetLimit || decision.budgetWrapup) {
      if (
        !(await prepare(
          g => {
            preparedField(g, 'finalizing', true);
            if (decision.budgetLimit) {
              preparedField(g, 'budgetLimitReported', true);
              preparedField(g, 'stopReason', 'budget exhausted');
            } else {
              preparedField(g, 'budgetWrapupSent', true);
              preparedField(g, 'stopReason', 'budget wrap-up requested');
            }
          },
          {source: 'idle-handler', detail: 'Set finalizing state'},
        ))
      )
        return;
    }

    // Notices stay pending until the host accepts this prompt. Clearing them
    // before an awaited preparation loses them when the human takes the turn.
    deliveredGoal = machine.snapshot();
    const message = buildContinueMessage(deliveredGoal, {
      budgetLimit: decision.budgetLimit,
      budgetWrapup: decision.budgetWrapup,
      repetitionWarning: opts.repetitionWarning,
      triageNextStep: opts.triageNextStep,
      warnTurnsRemaining: deps.warnTurnsRemaining,
      warnDurationMsRemaining: deps.warnDurationMsRemaining,
      warnTokensRemaining: deps.warnTokensRemaining,
    });
    releasePrompt = acquirePromptInFlight(runtime, sessionID);
    const promptInput: {parts: unknown[]} & Record<string, unknown> = {
      parts: [
        {
          type: 'text',
          text: message,
          metadata: {[GOAL_TUI_METADATA_KEY]: {kind: 'continuation'}},
          synthetic: true,
        },
      ],
    };
    if (opts.inheritedAgent) promptInput.agent = opts.inheritedAgent;
    try {
      promptInvoked = true;
      response =
        (await deps.sessionApi.promptAsync(sessionID, promptInput, {
          assertActive: () => {
            if (!canSubmit()) {
              // Both adapters run this guard before their host call, never
              // after it. A guard refusal establishes that nothing was sent;
              // other transport failures do not establish that fact.
              cancelledBeforeSubmission = true;
              throw new DOMException(
                'Continuation was superseded',
                'AbortError',
              );
            }
          },
        })) ?? {};
      promptDeferred = isDeferError(response.error);
    } catch (error) {
      const detail = {
        name: error instanceof Error ? error.name : 'unknown',
        message: error instanceof Error ? error.message : String(error),
      };
      promptDeferred = isDeferError(detail);
      response = {error: detail};
    }
  } finally {
    releasePrompt();
    if (!promptInvoked || cancelledBeforeSubmission) {
      await machine.mutate(
        g => {
          for (const restore of restorePreparation.reverse()) restore(g);
          g.continuationClaim = null;
        },
        {
          source: 'idle-handler',
          detail: 'Released unsubmitted continuation preparation',
          guard: ownsPreparation,
          skipRevision: true,
        },
      );
    } else if (machine.state.finalizing) {
      await machine.mutate(
        g => {
          g.finalizing = false;
          // Failed envelopes and busy deferrals did not admit the advisory
          // wrap-up either. Leave it eligible for the next bounded attempt.
          if (response.error && decision.budgetWrapup) {
            g.budgetWrapupSent = false;
            if (g.stopReason === 'budget wrap-up requested') g.stopReason = '';
          }
        },
        {
          source: 'idle-handler',
          detail: 'Cleared finalizing',
          guard: current => ownsPreparation(current) && current.finalizing,
          // Prompt settlement is bookkeeping. A completion intent created by
          // that prompt must keep the revision it captured while executing.
          skipRevision: true,
          skipPersist: true,
        },
      );
    }
  }
  // Synthetic submission can wake the parent before returning. Its acceptance
  // still belongs to this attempt, but a stale refusal cannot charge the goal.
  if (!ownsAttempt() || (response.error && !ownsResponse())) return;

  // Settle at the revision a completion intent may already reference. Each
  // outcome needs its own WAL entry or replay can restore the preparation
  // over a newer snapshot at that same revision.
  const deferKey = `${sessionID}:${goal.goalId}`;
  const maxFailures = deps.defaultOpts?.maxPromptFailures ?? 3;
  let lastRevision: number | undefined;
  let pauseReason: string | undefined;
  let pauseDetail: string | undefined;
  if (promptDeferred) {
    const deferrals =
      (deferralEpochs.get(machine) === controlEpoch
        ? (runtime?.deferCounts.get(deferKey) ?? 0)
        : 0) + 1;
    const exhausted = deferrals >= maxFailures;
    const recorded = await machine.mutate(
      g => {
        g.turnCount = Math.max(0, g.turnCount - 1);
        deferralEpochs.set(machine, controlEpoch);
        if (exhausted) {
          runtime?.deferCounts.delete(deferKey);
          g.promptFailures = maxFailures;
          g.lastStatus = `Deferred ${deferrals}x (host busy); paused.`;
        } else {
          runtime?.deferCounts.set(deferKey, deferrals);
          g.continuationClaim = null;
          g.lastStatus = `Deferred (${deferrals}): host busy; will retry next idle.`;
        }
      },
      {
        source: 'idle-handler',
        detail: exhausted
          ? 'Continuation deferred past bound'
          : 'Continuation deferred (session busy)',
        skipRevision: true,
        guard: ownsResponse,
      },
    );
    if (!recorded.ok) return;
    lastRevision = recorded.revision;
    if (exhausted) {
      pauseReason = 'deferred too many times';
      pauseDetail = `Paused after ${deferrals} consecutive busy-deferrals.`;
    }
  } else if (response.error) {
    const sessionGone = isSessionGoneError(response.error);
    let failures = 0;
    const recorded = await machine.mutate(
      g => {
        runtime?.deferCounts.delete(deferKey);
        deferralEpochs.delete(machine);
        failures = ++g.promptFailures;
        const name = response.error?.name || 'unknown error';
        const message = response.error?.message;
        g.lastStatus = sessionGone
          ? "Auto-continue failed: the goal's session no longer exists (session not found)."
          : message
            ? `Auto-continue failed: ${name}: ${String(message).slice(0, 300)}`
            : `Auto-continue failed: ${name}`;
        if (g.promptFailures >= maxFailures) {
          g.lastStatus = sessionGone
            ? `The goal's session no longer exists; paused after ${g.promptFailures} failure(s).`
            : `Auto-continue failed; paused after ${g.promptFailures} failure(s).`;
        } else {
          g.continuationClaim = null;
        }
      },
      {
        source: 'idle-handler',
        detail: 'Prompt failure',
        skipRevision: true,
        guard: ownsResponse,
      },
    );
    if (!recorded.ok) return;
    lastRevision = recorded.revision;
    if (failures >= maxFailures) {
      pauseReason = sessionGone
        ? 'session not found'
        : 'auto-continue failures';
      pauseDetail = sessionGone
        ? `Paused after ${failures} consecutive prompt failures: the goal's owning session no longer exists.`
        : `Paused after ${failures} consecutive prompt failures.`;
    }
  } else {
    const recorded = await machine.mutate(
      g => {
        runtime?.deferCounts.delete(deferKey);
        deferralEpochs.delete(machine);
        // The 2.x synthetic API acknowledges admission before the model runs.
        g.promptFailures = g.executionFailures ?? 0;
        // Remove only notices included in this accepted prompt, preserving
        // additions while the host was preparing it. A semantic change keeps
        // the objective-update flag for the next turn instead of losing it.
        const delivered = new Map<string, number>();
        const key = (notice: GoalState['pendingNotices'][number]) =>
          JSON.stringify([notice.kind, notice.message, notice.timestamp]);
        for (const notice of deliveredGoal?.pendingNotices ?? []) {
          const id = key(notice);
          delivered.set(id, (delivered.get(id) ?? 0) + 1);
        }
        g.pendingNotices = g.pendingNotices.filter(notice => {
          const id = key(notice);
          const remaining = delivered.get(id) ?? 0;
          if (!remaining) return true;
          delivered.set(id, remaining - 1);
          return false;
        });
        if (g.revision === deliveredGoal?.revision)
          g.objectiveUpdatedPending = false;
      },
      {
        source: 'idle-handler',
        detail: 'Continuation prompt accepted',
        skipRevision: true,
        guard: ownsAttempt,
      },
    );
    if (!recorded.ok) return;
    lastRevision = recorded.revision;
  }
  // Keep the private owner until the terminal decision is committed. An agent
  // proposal may update the revision, but cannot evade this attempt's failure
  // bound; a newer user command, transition, or prompt supersedes its owner.
  if (pauseReason) {
    const paused = await machine.transition('paused', {
      source: 'idle-handler',
      stopReason: pauseReason,
      detail: pauseDetail,
      guard: ownsResponse,
    });
    if (!paused.ok) return;
    lastRevision = paused.revision;
  }
  if (scope.ownsMachine() && machine.currentRevision === lastRevision)
    await session.persist();
}
