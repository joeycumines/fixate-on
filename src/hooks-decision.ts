/**
 * Continuation decision executor (`executeDecision`) and recovery prompt sender (`sendRecoveryPrompt`).
 *
 * Both functions are placed in this module to maintain a directed acyclic dependency graph:
 * `executeDecision` calls `sendRecoveryPrompt`, and idle lifecycle handlers import this module.
 */

import {acquirePromptInFlight} from './session-runtime.ts';
import type {GoalStateMachine} from './state-machine.ts';
import type {ContinuationDecision, IdleContext} from './continuation-loop.ts';
import {validatePendingIntent} from './continuation-loop.ts';
import type {HookDeps, SessionContext} from './hooks-types.ts';
import {executeContinuation} from './hooks-continuation.ts';
import {createGoalWorkScope} from './goal-work-scope.ts';
import {scanPrematureExit} from './stop-guard.ts';
import {
  buildIdleTriagePrompt,
  parseIdleTriageResponse,
  shouldRunIdleTriage,
} from './idle-triage.ts';
import {runCompletionGate} from './completion-gate-run.ts';
import {buildContinueMessage, renderStopLimit} from './steering.ts';
import {
  normalizeInheritedAgentForPrompt,
  stripAgentListSortPrefix,
} from './agent-resolve.ts';
import {summarizeText} from './child-session-verifier.ts';
import {
  buildRecoveryPrompt,
  type CompletionVerdict,
  type RecoveryState,
} from './completion-gate.ts';
import {determinePressureRung} from './recovery-pressure.ts';
import {capString, MAX_GOAL_META_LENGTH} from './persistence.ts';
import {GOAL_TUI_METADATA_KEY} from './tui-state.ts';

/** Upper bound for advisory warm-cache idle triage so a hung provider never deadlocks `activeContinues`. */
export const IDLE_TRIAGE_TIMEOUT_MS = 30_000;

interface BoundedIdleTriageOutcome {
  text: string;
  aborted: boolean;
  timedOut: boolean;
  failed: boolean;
  error?: unknown;
}

async function runBoundedIdleTriage(
  generate: NonNullable<HookDeps['sessionApi']['generate']>,
  sessionID: string,
  prompt: string,
  runtime: HookDeps['runtime'],
  timeoutMs: number,
): Promise<BoundedIdleTriageOutcome> {
  const existing = runtime?.continuationControllers.get(sessionID);
  if (existing && !existing.signal.aborted) {
    existing.abort();
  }
  const controller = new AbortController();
  runtime?.continuationControllers.set(sessionID, controller);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const raceControl = new Promise<BoundedIdleTriageOutcome>(resolve => {
    if (controller.signal.aborted) {
      resolve({text: '', aborted: true, timedOut: false, failed: false});
      return;
    }
    onAbort = () =>
      resolve({text: '', aborted: true, timedOut: false, failed: false});
    controller.signal.addEventListener('abort', onAbort, {once: true});
    timer = setTimeout(() => {
      resolve({text: '', aborted: false, timedOut: true, failed: false});
    }, timeoutMs);
  });
  try {
    const genPromise: Promise<BoundedIdleTriageOutcome> = Promise.resolve()
      .then(() => generate(sessionID, {prompt}))
      .then(result => ({
        text: result?.text ?? '',
        aborted: controller.signal.aborted,
        timedOut: false,
        failed: false,
      }))
      .catch(error => ({
        text: '',
        aborted: controller.signal.aborted,
        timedOut: false,
        failed: !controller.signal.aborted,
        error,
      }));
    return await Promise.race([genPromise, raceControl]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    if (runtime?.continuationControllers.get(sessionID) === controller) {
      runtime.continuationControllers.delete(sessionID);
    }
  }
}

export async function executeDecision(
  decision: ContinuationDecision,
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  deps: HookDeps,
  opts: {
    repetitionWarning?: boolean;
    inheritedAgent?: string;
    triageTimeoutMs?: number;
  } = {},
): Promise<void> {
  const {sessionApi} = deps;
  const scope = createGoalWorkScope(sessionID, session, machine, deps);

  switch (decision.type) {
    case 'continue': {
      let triageNextStep: string | undefined;
      const goal = machine.snapshot();
      const preTriageAssistantID = goal.lastAssistantMessageID;
      if (
        !decision.budgetLimit &&
        deps.completionGate &&
        typeof sessionApi.generate === 'function' &&
        preTriageAssistantID &&
        goal.lastTriagedAssistantMessageID !== preTriageAssistantID &&
        shouldRunIdleTriage(goal, goal.lastAssistantText || '')
      ) {
        const triageOutcome = await runBoundedIdleTriage(
          sessionApi.generate,
          sessionID,
          buildIdleTriagePrompt(goal),
          deps.runtime,
          opts.triageTimeoutMs ?? IDLE_TRIAGE_TIMEOUT_MS,
        );
        if (triageOutcome.aborted) return;
        if (triageOutcome.failed) {
          await deps.logError(
            'Idle triage failed; falling back to continuation',
            triageOutcome.error,
          );
        }
        if (!scope.current()) return;
        const postTriageGoal = machine.snapshot();
        if (
          postTriageGoal.lastAssistantMessageID !== preTriageAssistantID ||
          postTriageGoal.condition !== goal.condition ||
          !shouldRunIdleTriage(
            postTriageGoal,
            postTriageGoal.lastAssistantText || '',
          )
        ) {
          return;
        }
        if (
          !(await scope.mutate(
            g => {
              g.lastTriagedAssistantMessageID = preTriageAssistantID;
            },
            {
              source: 'idle-handler',
              detail: 'Recorded idle triage turn',
              skipRevision: true,
              skipPersist: true,
            },
          ))
        ) {
          return;
        }
        const triage = parseIdleTriageResponse(triageOutcome.text);
        if (
          triage.kind === 'claiming-complete' ||
          triage.kind === 'claiming-blocked'
        ) {
          await runCompletionGate({
            goal: machine.snapshot(),
            machine,
            session,
            sessionID,
            deps: {...deps, completionGate: deps.completionGate},
            triageReason: null,
            preRunAssistantID: preTriageAssistantID,
            claimedStatus:
              triage.kind === 'claiming-blocked' ? 'blocked' : 'complete',
            sendRecoveryPrompt: a =>
              sendRecoveryPrompt(
                a.sessionID,
                session,
                a.machine,
                deps,
                a.verdict,
                a.recovery,
                a.nextState,
                a.phraseReason,
                a.claimText,
              ),
          });
          return;
        }
        if (triage.kind === 'working' && triage.nextStep) {
          triageNextStep = triage.nextStep;
        }
      }
      await executeContinuation(
        decision,
        sessionID,
        session,
        machine,
        deps,
        triageNextStep ? {...opts, triageNextStep} : opts,
      );
      return;
    }

    case 'wait':
      // A human turn is pending. Hold this idle without touching state: the goal
      // stays active and the loop continues on the next idle once the host has
      // answered the message. No transition, prompt, or persistence here.
      return;

    case 'pause': {
      if (
        !(await scope.transition('paused', {
          source: 'idle-handler',
          stopReason: decision.stopReason,
          detail: decision.reason,
        })) ||
        !(await scope.persist())
      )
        return;
      // Auto-promote next goal in ordered sequences so execution does not stall silently.
      if (scope.current() && session.autoPromote && session.isOrdered()) {
        await session.autoPromote();
      }
      break;
    }

    case 'budget-limit': {
      // The transition itself sets budgetLimitReported. A terminal goal does
      // not accept the redundant field mutation that used to follow it.
      if (
        !(await scope.transition('budgetLimited', {
          source: 'idle-handler',
          stopReason: 'budget exhausted',
          detail: 'API-cost budget exhausted',
        })) ||
        !(await scope.persist())
      )
        return;

      const goal = machine.snapshot();
      let message: string = buildContinueMessage(goal, {
        budgetLimit: true,
        warnTurnsRemaining: deps.warnTurnsRemaining,
        warnDurationMsRemaining: deps.warnDurationMsRemaining,
        warnTokensRemaining: deps.warnTokensRemaining,
      });
      if (typeof message !== 'string') {
        message = String(message ?? '');
      }
      const releasePrompt = acquirePromptInFlight(deps.runtime, sessionID);
      try {
        const promptInput: Record<string, unknown> = {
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
        else {
          const fallback = machine.snapshot().executionContext?.agent;
          const resolved = normalizeInheritedAgentForPrompt(fallback);
          if (resolved) promptInput.agent = stripAgentListSortPrefix(resolved);
        }
        await sessionApi.promptAsync(
          sessionID,
          promptInput as unknown as {
            parts: unknown[];
          } & Record<string, unknown>,
          {assertActive: scope.assertCurrent},
        );
      } catch (error) {
        if (scope.current())
          await deps.logError('Failed to send budget limit prompt', error);
      } finally {
        releasePrompt();
      }
      // Retain focus on the terminating goal until its synthetic prompt completes.
      if (scope.current() && session.autoPromote && session.isOrdered()) {
        await session.autoPromote();
      }
      break;
    }

    case 'apply-pending-intent': {
      const goal = machine.snapshot();
      try {
        const validation = validatePendingIntent(decision.intent, goal);
        if (!validation.valid) {
          // Discard stale intent and re-evaluate continuation policy.
          session.setPendingIntent(machine.snapshot().goalId, null);
          const policy = deps.getLoopPolicy();
          const idleCtx: IdleContext = {
            goal: machine.snapshot(),
            pendingIntent: null,
            latestOutputTokens: null,
            latestHasToolCall: false,
            latestHasThinkingTokens: false,
            assistantChanged: false,
            assistantRepeated: false,
            userInterventionDetected: false,
            activationBoundary: false,
          };
          const newDecision = policy.decideContinuation(idleCtx);
          await executeDecision(newDecision, sessionID, session, machine, deps);
          return;
        }

        const targetStatus = decision.intent.targetStatus;
        if (targetStatus === 'complete') {
          // Verification pipeline:
          // 1. Advisory phrase triage (captures context for potential recovery prompts).
          // 2. Candidate identity capture (git HEAD + diff digest).
          // 3. Resolve and run the configured judge.
          // 4. Evaluate verdict (fail-closed).
          // 5. Settle, recover, or escalate.
          // The verifier is authoritative; phrase triage cannot override it.
          const triage =
            goal.languageTriage !== false
              ? scanPrematureExit(goal.lastAssistantText || '')
              : {tier: 'none' as const, reason: ''};
          const triageReason = triage.tier === 'phrase' ? triage.reason : null;
          // Track the message ID to detect if a new assistant message arrived during
          // verifier execution, bypassing revision CAS checks.
          const preRunAssistantID = goal.lastAssistantMessageID;

          if (deps.completionGate) {
            await runCompletionGate({
              goal,
              machine,
              session,
              sessionID,
              deps: {...deps, completionGate: deps.completionGate},
              triageReason,
              preRunAssistantID,
              sendRecoveryPrompt: a =>
                sendRecoveryPrompt(
                  a.sessionID,
                  session,
                  a.machine,
                  deps,
                  a.verdict,
                  a.recovery,
                  a.nextState,
                  a.phraseReason,
                  a.claimText,
                ),
            });
            break;
          }

          // Custom completionJudge implementations obey the same ownership rules
          // as the main gate. A later human turn owns both the state and its reason.
          if (deps.completionJudge) {
            let judgeResult;
            try {
              judgeResult = await deps.completionJudge({
                goal: machine.snapshot(),
                sessionID,
                latestText: goal.lastAssistantText || '',
              });
            } catch (err) {
              judgeResult = {
                approved: false,
                reason: `judge error: ${err instanceof Error ? err.message : String(err)}`,
              };
            }
            if (!scope.current()) return;
            const reason = judgeResult.reason || 'the judge rejected the claim';
            if (
              !(await scope.recordClaim({
                actor: 'agent',
                claimedStatus: 'complete',
                claimText:
                  goal.lastAssistantText || 'update_goal { status: complete }',
                check: {
                  path: 'judge',
                  verdict: judgeResult.approved
                    ? 'JUDGE_APPROVED'
                    : 'JUDGE_REJECTED',
                  evidence: [
                    judgeResult.approved
                      ? 'The judge approved completion.'
                      : reason,
                  ],
                  timestamp: Date.now(),
                },
                outcome: {
                  status: judgeResult.approved
                    ? 'verified-complete'
                    : 'claim-refuted',
                  detail: judgeResult.approved
                    ? 'The judge approved completion.'
                    : reason,
                  timestamp: Date.now(),
                },
              }))
            )
              return;
            if (!judgeResult.approved) {
              if (
                !(await scope.transition('paused', {
                  source: 'update_goal',
                  stopReason: 'judge rejected',
                  detail: reason,
                }))
              )
                return;
              if (
                !(await scope.mutate(
                  g => {
                    g.lastStatus = `The judge rejected the claim: ${reason}`;
                  },
                  {
                    source: 'update_goal',
                    detail: "Set last status to the judge's rejection reason",
                    skipPersist: true,
                  },
                ))
              )
                return;
              if (!scope.current()) return;
              session.setPendingIntent(goal.goalId, null);
              await scope.persist();
              return;
            }
          } else {
            if (
              !(await scope.recordClaim({
                actor: 'agent',
                claimedStatus: 'complete',
                claimText:
                  goal.lastAssistantText || 'update_goal { status: complete }',
                check: {
                  path: 'none',
                  verdict: 'NONE',
                  evidence: [],
                  timestamp: Date.now(),
                },
                outcome: {
                  status: 'unverifiable-claim',
                  detail: 'No verifier configured',
                  timestamp: Date.now(),
                },
              }))
            )
              return;
            if (
              !(await scope.mutate(
                g => {
                  g.stopReason = 'completion verification unavailable';
                  g.lastStatus =
                    'Completion verification unavailable: no verifier configured';
                },
                {
                  source: 'update_goal',
                  detail: 'Completion check abstained without a verifier',
                },
              ))
            )
              return;
            if (!scope.current()) return;
            session.setPendingIntent(goal.goalId, null);
            if (!(await scope.persist()) || !scope.current()) return;
            await deps.announceGoalDecision?.(
              sessionID,
              'Completion verification unavailable: no verifier configured. Goal remains active; no completion was recorded.',
            );
            return;
          }

          if (
            !(await scope.transition('complete', {
              source: 'update_goal',
              stopReason: 'completed (judge approved)',
              detail:
                'Goal marked complete via update_goal tool (pending intent applied)',
            }))
          )
            return;
        } else if (targetStatus === 'blocked') {
          const blockedReason = goal.lastAssistantText
            ? summarizeText(goal.lastAssistantText, 200)
            : 'Marked blocked via update_goal tool';
          if (
            !(await scope.recordClaim({
              actor: 'agent',
              claimedStatus: 'blocked',
              claimText:
                goal.lastAssistantText || 'update_goal { status: blocked }',
              check: {
                path: 'none',
                verdict: 'BLOCKED',
                evidence: [],
                timestamp: Date.now(),
              },
              outcome: {
                status: 'blocked-acknowledged',
                detail: blockedReason,
                timestamp: Date.now(),
              },
            }))
          )
            return;
          if (
            !(await scope.transition('blocked', {
              source: 'update_goal',
              stopReason: 'blocked',
              blockedReason,
              detail:
                'Goal marked blocked via update_goal tool (pending intent applied)',
            }))
          )
            return;
        }

        if (!scope.current()) return;
        session.setPendingIntent(machine.snapshot().goalId, null);
        if (!(await scope.persist())) return;

        if (scope.current() && session.autoPromote && session.isOrdered()) {
          await session.autoPromote();
        }
        if (targetStatus === 'complete') {
          await session.removeGoal(goal.goalId, 'update_goal');
          await session.persist();
        }
      } finally {
        if (session.getPendingIntent(goal.goalId) === decision.intent)
          session.setPendingIntent(goal.goalId, null);
      }
      break;
    }

    case 'stop': {
      if (
        !(await scope.transition('paused', {
          source: 'idle-handler',
          stopReason: decision.reason,
          detail: `Goal stopped: ${decision.reason}`,
        })) ||
        !(await scope.persist())
      )
        return;

      // Send a final wrap-up prompt to notify the session rather than stopping silently.
      const stopGoal = machine.snapshot();
      const stopMessage = renderStopLimit(stopGoal, decision.reason);
      const releasePrompt = acquirePromptInFlight(deps.runtime, sessionID);
      try {
        await sessionApi.promptAsync(
          sessionID,
          {
            parts: [
              {
                type: 'text',
                text: stopMessage,
                metadata: {[GOAL_TUI_METADATA_KEY]: {kind: 'continuation'}},
                synthetic: true,
              },
            ],
          },
          {assertActive: scope.assertCurrent},
        );
      } catch (error) {
        if (scope.current())
          await deps.logError('Failed to send stop wrap-up prompt', error);
      } finally {
        releasePrompt();
      }
      // Retain focus on the stopped goal until its synthetic wrap-up prompt completes.
      if (scope.current() && session.autoPromote && session.isOrdered()) {
        await session.autoPromote();
      }
      break;
    }
  }
}

export async function sendRecoveryPrompt(
  sessionID: string,
  session: SessionContext,
  machine: GoalStateMachine,
  deps: HookDeps,
  verdict: CompletionVerdict,
  recovery: {recoveryTurns: number; maxRecoveryTurns: number},
  nextState: RecoveryState,
  phraseReason: string | null,
  claimText?: string,
): Promise<void> {
  const scope = createGoalWorkScope(sessionID, session, machine, deps);
  const goal = machine.snapshot();
  if (goal.status !== 'active' && !goal.finalizing) return;
  const recoverySummary = capString(
    `Recovery ${recovery.recoveryTurns}/${recovery.maxRecoveryTurns}: ${verdict.outstanding.join('; ')}`,
    MAX_GOAL_META_LENGTH,
  );
  // Persist updated recovery state on the goal for crash resilience.
  if (
    !(await scope.mutate(
      g => {
        g.recoveryTurns = nextState.recoveryTurns;
        g.unchangedResults = nextState.unchangedResults;
        g.lastCandidate = nextState.lastCandidate;
        g.lastFingerprint = nextState.lastFingerprint;
        g.continuationClaim = null;
        g.lastStatus = recoverySummary;
      },
      {
        source: 'update_goal',
        detail: `Verifier WORKING — recovery ${recovery.recoveryTurns}/${recovery.maxRecoveryTurns}`,
      },
    ))
  )
    return;

  // Record pressure-ladder rung transitions to make escalation visible in goal history and UI.
  const rung = determinePressureRung(
    recovery.recoveryTurns,
    recovery.maxRecoveryTurns,
  );
  if (machine.snapshot().pressureRung !== rung) {
    if (
      !(await scope.mutate(
        g => {
          g.pressureRung = rung;
        },
        {source: 'update_goal', detail: `Pressure rung escalated to ${rung}`},
      ))
    )
      return;
  }

  const message = buildRecoveryPrompt(
    verdict,
    recovery.recoveryTurns,
    recovery.maxRecoveryTurns,
    phraseReason,
    claimText,
  );

  // Clear pending intent to grant the agent a recovery turn to address outstanding verification gates.
  if (!scope.current()) return;
  session.setPendingIntent(machine.snapshot().goalId, null);
  await machine.addNotice('premature-exit', message, {guard: scope.current});
  if (!(await scope.persist()) || !scope.current()) return;

  if (deps.announceGoalDecision) {
    await deps.announceGoalDecision(sessionID, recoverySummary);
  }
  if (!scope.current()) return;

  // Send recovery prompt as a synthetic continuation, inheriting the active agent name when set.
  const releasePrompt = acquirePromptInFlight(deps.runtime, sessionID);
  try {
    const promptInput: Record<string, unknown> = {
      parts: [
        {
          type: 'text',
          text: message,
          metadata: {[GOAL_TUI_METADATA_KEY]: {kind: 'recovery'}},
          synthetic: true,
        },
      ],
    };
    const fallbackAgent = machine.snapshot().executionContext?.agent;
    const resolved = normalizeInheritedAgentForPrompt(fallbackAgent);
    if (resolved) promptInput.agent = stripAgentListSortPrefix(resolved);
    await deps.sessionApi.promptAsync(
      sessionID,
      promptInput as unknown as {
        parts: unknown[];
      } & Record<string, unknown>,
      {assertActive: scope.assertCurrent},
    );
  } catch (error) {
    if (scope.current())
      await deps.logError('Failed to send recovery prompt', error);
  } finally {
    releasePrompt();
  }
}
