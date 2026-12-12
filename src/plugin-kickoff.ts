/**
 * Command-dispatch seam for v1 hosts.
 *
 * Manages the delayed kickoff probe (`scheduleKickoff` and timer registry) and
 * the `command.execute.before` hook that processes commands and schedules
 * continuation prompts when goals become active.
 */

import {ActivationStops} from './activation-stops.ts';
import {handleCommandOutcome, formatCommandHeader} from './commands.ts';
import {pausedAfterActivation} from './kickoff-preparation.ts';
import {parseGoalCommand} from './commands-args.ts';
import {markCommandDispatch} from './command-dispatch.ts';
import {buildContinueMessage} from './steering.ts';
import {
  normalizeInheritedAgentForPrompt,
  stripAgentListSortPrefix,
} from './agent-resolve.ts';
import {findLatestAssistantMessage, getMessageID} from './message-helpers.ts';
import {GOAL_TUI_METADATA_KEY} from './tui-state.ts';
import type {SessionContext} from './hooks-types.ts';
import {activationBaseline, humanTurnPending} from './human-turn.ts';
import {createGoalWorkScope} from './goal-work-scope.ts';
import {
  acquirePromptInFlight,
  kickoffAdmissionGuard,
  KickoffDeferredByReplacement,
  removeKickoffDispatch,
  type RuntimeState,
  type PendingKickoffDispatch,
  type SlashCommandResult,
} from './session-runtime.ts';
import type {SessionStateManager} from './session-state-manager.ts';
import type {OpenCodeSessionApi} from './session-api.ts';
import {TERMINAL_STATUSES, type GoalState} from './state-machine.ts';
import {KickoffConfirmationError} from './plugin-v2-command.ts';

export interface KickoffWiring {
  kickoffTimers: Map<string, ReturnType<typeof setTimeout>>;
  clearKickoffTimer: (sessionID: string, goalId?: string) => void;
  scheduleKickoff: (sessionID: string, goalId: string, runId: string) => void;
  executeSlashCommand: NonNullable<RuntimeState['executeSlashCommand']>;
  commandExecuteBefore: (
    input: {sessionID?: string; command?: string; arguments?: string},
    output: {parts: unknown[]},
  ) => Promise<void>;
}

export function createKickoffWiring(args: {
  runtime: RuntimeState;
  stateManager: SessionStateManager;
  sessionApi: OpenCodeSessionApi;
  getSessionContext: (sessionID: string) => SessionContext | undefined;
  transitionReceipt: (
    sessionID: string,
    before: GoalState | null,
    after: GoalState | null,
    source: 'user-command' | 'goal-command',
    checkpointSaved: boolean,
  ) => Promise<{receipt: string; changed: boolean}>;
  commandName: string;
  registerCommand: boolean;
  kickoffDelayMs?: number;
}): KickoffWiring {
  const {
    runtime,
    stateManager,
    sessionApi,
    getSessionContext,
    transitionReceipt,
    commandName,
    registerCommand,
    kickoffDelayMs,
  } = args;

  // A v1 command can start a turn of its own. Delay the generic kickoff
  // until the host has had a chance to launch it. A failed native v2
  // admission uses the same timer with its retained payload.
  const kickoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const timerOwners = new Map<
    string,
    {sessionID: string; goalId: string; runId: string}
  >();
  const MAX_KICKOFF_RETRY_ATTEMPTS = 3;
  // Bound busy-session deferrals so a session left permanently in
  // promptInFlightSessions cannot respawn a 50ms timer forever. Reaching the
  // cap stops this timer chain; a later idle may schedule a fresh chain.
  const busyDefers = new Map<string, number>();
  const clearKickoffTimer = (sessionID: string, goalId?: string): void => {
    for (const [key, owner] of timerOwners) {
      if (
        owner.sessionID !== sessionID ||
        (goalId !== undefined && owner.goalId !== goalId)
      )
        continue;
      busyDefers.delete(key);
      const timer = kickoffTimers.get(key);
      if (timer !== undefined) clearTimeout(timer);
      kickoffTimers.delete(key);
      timerOwners.delete(key);
    }
  };
  const machineByGoalId = (
    sessionID: string,
    goalId: string,
  ): ReturnType<SessionStateManager['getMachine']> => {
    const context = getSessionContext(sessionID);
    const machine =
      context?.getMachineById?.(goalId) ??
      context?.listMachines?.().find(m => m.snapshot().goalId === goalId) ??
      stateManager.getMachine(sessionID);
    return machine?.snapshot().goalId === goalId ? machine : null;
  };
  const ownsDispatch = (
    sessionID: string,
    pending: PendingKickoffDispatch,
  ): boolean =>
    !runtime.disposed &&
    runtime.pendingKickoffDispatch?.get(sessionID)?.get(pending.goalId) ===
      pending;
  runtime.persistKickoffInputHistory = async sessionID => {
    if (runtime.disposed || runtime.canDriveSession?.(sessionID) === false)
      return false;
    return stateManager.persist(sessionID, {
      assertActive: () => {
        if (runtime.disposed || runtime.canDriveSession?.(sessionID) === false)
          throw new Error(
            'Session ownership changed before history was saved.',
          );
      },
      // Stage known=true in this checkpoint and publish it only when replacement
      // succeeds. A failed concurrent certification never rolls back another
      // successful writer's admission history.
      accepted: () => runtime.kickoffInputHistoryKnownSessions.add(sessionID),
    });
  };
  runtime.persistKickoffInput = async (sessionID, inputID, unconfirmed) => {
    let ids = runtime.unconfirmedKickoffInputs.get(sessionID);
    if (!ids)
      runtime.unconfirmedKickoffInputs.set(sessionID, (ids = new Set()));
    if (unconfirmed) ids.add(inputID);
    if (runtime.disposed || runtime.canDriveSession?.(sessionID) === false)
      return false;
    if (!unconfirmed) ids.delete(inputID);
    try {
      const saved = await runtime.persistKickoffInputHistory!(sessionID);
      if (!saved && !unconfirmed) ids.add(inputID);
      return saved;
    } catch (error) {
      if (!unconfirmed) ids.add(inputID);
      throw error;
    }
  };
  runtime.confirmKickoffInput = (sessionID, confirmation) =>
    stateManager.persist(sessionID, {
      ...confirmation,
      accepted: () => {
        // The staged snapshot omits this ID, but every ordinary writer retains
        // it until the guarded atomic replacement has actually succeeded.
        runtime.unconfirmedKickoffInputs
          .get(sessionID)
          ?.delete(confirmation.inputID);
        confirmation.accepted();
      },
    });
  const prepareKickoffAdmission = async (
    sessionID: string,
    pending: PendingKickoffDispatch,
  ): Promise<void> => {
    if (!ownsDispatch(sessionID, pending))
      throw new Error('Kickoff changed before admission.');
    if ((pending.dispatch as {method?: string}).method !== 'prompt') return;
    const machine = machineByGoalId(sessionID, pending.goalId);
    if (!machine || machine.snapshot().runId !== pending.runId)
      throw new Error('Goal changed before kickoff admission.');
    const marked = await machine.mutate(
      goal => {
        if (ownsDispatch(sessionID, pending))
          goal.kickoffAdmissionPending = true;
      },
      {
        source: 'idle-handler',
        detail: 'Retain required kickoff inputs until host admission succeeds',
        skipRevision: true,
      },
    );
    if (!marked.ok || !(await getSessionContext(sessionID)?.persist()))
      throw new Error(
        'NOT SAVED — kickoff inputs were not admitted because the recovery marker could not be saved.',
      );
    if (!ownsDispatch(sessionID, pending))
      throw new Error('Kickoff changed before admission.');
  };
  const completeKickoffAdmission = async (
    sessionID: string,
    pending: PendingKickoffDispatch,
  ): Promise<void> => {
    // Acceptance is final even if saving its receipt fails: never retry an
    // accepted host input merely because the local persistence step failed.
    if (!removeKickoffDispatch(runtime, sessionID, pending)) return;
    const machine = machineByGoalId(sessionID, pending.goalId);
    if (!machine || machine.snapshot().runId !== pending.runId) return;
    if (!machine.snapshot().kickoffAdmissionPending) return;
    try {
      const cleared = await machine.mutate(
        goal => {
          if (
            !runtime.pendingKickoffDispatch?.get(sessionID)?.has(pending.goalId)
          )
            goal.kickoffAdmissionPending = false;
        },
        {
          source: 'idle-handler',
          detail: 'Host accepted the required kickoff inputs',
          skipRevision: true,
        },
      );
      if (!cleared.ok) throw new Error(cleared.error);
      if (!(await getSessionContext(sessionID)?.persist()))
        throw new Error('session persistence returned false');
    } catch (error) {
      throw new Error(
        `Kickoff was admitted, but its cleared recovery marker could not be saved. It will not be retried automatically. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  runtime.prepareKickoffAdmission = prepareKickoffAdmission;
  runtime.completeKickoffAdmission = completeKickoffAdmission;
  runtime.hasKickoffTimer = (sessionID: string, goalId: string) =>
    kickoffTimers.has(JSON.stringify([sessionID, goalId]));
  const lastAssistantIdOf = (messages: unknown[]): string | null => {
    if (!Array.isArray(messages)) return null;
    const latest = findLatestAssistantMessage(messages);
    return latest ? getMessageID(latest) : '';
  };
  const scheduleKickoff = (
    sessionID: string,
    goalId: string,
    runId: string,
    overrideDelayMs?: number,
    busyDeferrals = 0,
  ): void => {
    if (!sessionID || runtime.disposed) return;
    clearKickoffTimer(sessionID, goalId);
    const key = JSON.stringify([sessionID, goalId]);
    busyDefers.set(key, busyDeferrals);
    const hasPendingAtSchedule =
      runtime.pendingKickoffDispatch?.get(sessionID)?.has(goalId) ?? false;
    // The first asynchronous history read can already include the host's
    // new answer. Its ID then matches at the deadline, even though the host
    // took the turn and its idle handler owns the next decision.
    const initialIdle = hasPendingAtSchedule
      ? undefined
      : runtime.observeKickoffIdle?.(sessionID);
    const baselinePromise = hasPendingAtSchedule
      ? Promise.resolve(null)
      : sessionApi
          .messages(sessionID, {limit: 5})
          .then(r => lastAssistantIdOf(Array.isArray(r) ? r : []))
          .catch(() => null);
    const baseDelayMs = Math.max(0, kickoffDelayMs ?? 2500);
    const delayMs =
      overrideDelayMs !== undefined ? overrideDelayMs : baseDelayMs;
    const busyDeferDelayMs = Math.max(baseDelayMs, 50);
    const timer = setTimeout(async () => {
      // Keep the timer registered while the previous card still owns the
      // inputs. Removal or a newer timer can cancel it during this wait.
      while (runtime.pendingReplacements?.has(sessionID))
        await runtime.pendingReplacements.get(sessionID)!.ready;
      if (kickoffTimers.get(key) !== timer) return;
      const deferrals = busyDefers.get(key) ?? 0;
      kickoffTimers.delete(key);
      timerOwners.delete(key);
      busyDefers.delete(key);
      void (async () => {
        if (runtime.disposed || !runtime.canDriveSession?.(sessionID)) return;
        // The host owns the human turn. Idle schedules retained inputs again
        // after its answer; waiting must not spend the kickoff retry budget.
        if (humanTurnPending(runtime, sessionID)) return;
        const interventionAtStart = runtime.userInterventions.get(sessionID);
        let machine = machineByGoalId(sessionID, goalId);
        let snap = machine?.snapshot();
        let pending = runtime.pendingKickoffDispatch
          ?.get(sessionID)
          ?.get(goalId);
        if (!machine || snap?.runId !== runId || machine.isTerminal()) {
          if (pending && pending.runId === runId)
            removeKickoffDispatch(runtime, sessionID, pending);
          return;
        }
        if (snap.status !== 'active') return;
        if (pending && (pending.runId !== runId || pending.exhausted)) return;
        if (!pending && (hasPendingAtSchedule || initialIdle?.() === false))
          return;
        // Busy deferrals are bounded independently of failed host attempts.
        // A later idle can start a new chain if the session stays busy.
        const deferBusy = () => {
          if (
            deferrals < MAX_KICKOFF_RETRY_ATTEMPTS &&
            !kickoffTimers.has(key) &&
            machineByGoalId(sessionID, goalId)?.state.runId === runId &&
            (!pending || ownsDispatch(sessionID, pending))
          )
            scheduleKickoff(
              sessionID,
              goalId,
              runId,
              busyDeferDelayMs,
              deferrals + 1,
            );
        };
        if (runtime.promptInFlightSessions.has(sessionID) || pending?.inFlight)
          return deferBusy();

        // Before a first token, the transcript can still match its baseline.
        // A retained input may outlive assistant activity, never interrupt it.
        let idleGuard: (() => boolean) | undefined;
        if (runtime.prepareSessionIdle) {
          idleGuard = await runtime.prepareSessionIdle(
            sessionID,
            pending ? 'retained-kickoff' : undefined,
          );
          if (!idleGuard?.()) {
            if (pending) deferBusy();
            return;
          }
        }
        if (!pending) {
          if (initialIdle) {
            const current = idleGuard;
            idleGuard = () => initialIdle() && current?.() !== false;
          }
          const [baseline, recent] = await Promise.all([
            baselinePromise,
            sessionApi.messages(sessionID, {limit: 5}).catch(() => null),
          ]);
          if (idleGuard?.() === false) return;
          const fresh = lastAssistantIdOf(Array.isArray(recent) ? recent : []);
          if (
            baseline !== null &&
            fresh !== null &&
            fresh !== '' &&
            fresh !== baseline
          )
            return;
        }
        while (runtime.pendingReplacements?.has(sessionID))
          await runtime.pendingReplacements.get(sessionID)!.ready;
        machine = machineByGoalId(sessionID, goalId);
        snap = machine?.snapshot();
        if (
          !machine ||
          runtime.disposed ||
          !runtime.canDriveSession?.(sessionID) ||
          humanTurnPending(runtime, sessionID) ||
          runtime.userInterventions.get(sessionID) !== interventionAtStart ||
          snap?.runId !== runId ||
          snap.status !== 'active'
        )
          return;
        pending = runtime.pendingKickoffDispatch?.get(sessionID)?.get(goalId);
        if (runtime.promptInFlightSessions.has(sessionID) || pending?.inFlight)
          return deferBusy();
        if (pending) {
          if (
            pending.runId !== runId ||
            pending.exhausted ||
            !runtime.retryPendingKickoffDispatch
          )
            return;
          const retained = pending;
          const busy = new Error('Session became busy before kickoff');
          const assertIdle = () => {
            if (idleGuard?.() === false) throw busy;
          };
          retained.inFlight = true;
          const releasePrompt = acquirePromptInFlight(runtime, sessionID);
          let admitted = false;
          let exhaustionAnnouncement: string | undefined;
          try {
            const dispatch = retained.dispatch as {
              payload?: Record<string, unknown>;
            };
            if (dispatch.payload)
              dispatch.payload.text = buildContinueMessage(snap, {});
            await prepareKickoffAdmission(sessionID, retained);
            const beforeAdmission = machineByGoalId(
              sessionID,
              goalId,
            )?.snapshot();
            if (
              runtime.canDriveSession?.(sessionID) === false ||
              !ownsDispatch(sessionID, retained) ||
              beforeAdmission?.status !== 'active' ||
              beforeAdmission.runId !== runId
            )
              return;
            if (
              humanTurnPending(runtime, sessionID) ||
              runtime.userInterventions.get(sessionID) !== interventionAtStart
            ) {
              if (!humanTurnPending(runtime, sessionID))
                scheduleKickoff(sessionID, goalId, runId);
              return;
            }
            assertIdle();
            await runtime.retryPendingKickoffDispatch(
              sessionID,
              retained.dispatch,
              kickoffAdmissionGuard(
                runtime,
                sessionID,
                retained,
                snap.revision,
                interventionAtStart,
              ),
              assertIdle,
            );
            admitted = true;
          } catch (error) {
            if (
              runtime.canDriveSession?.(sessionID) === false ||
              !ownsDispatch(sessionID, retained)
            )
              return;
            const current = machineByGoalId(sessionID, goalId);
            const goal = current?.snapshot();
            if (!current || goal?.runId !== runId || current.isTerminal()) {
              removeKickoffDispatch(runtime, sessionID, retained);
              return;
            }
            if (error instanceof KickoffConfirmationError) {
              removeKickoffDispatch(runtime, sessionID, retained);
              if (goal.status === 'active')
                await current.transition('paused', {
                  source: 'idle-handler',
                  stopReason: 'kickoff admission failed',
                  detail: error.message,
                });
              await runtime.announceKickoffFailure?.(sessionID, error.message);
              return;
            }
            if (goal.status !== 'active') return;
            if (
              humanTurnPending(runtime, sessionID) ||
              runtime.userInterventions.get(sessionID) !== interventionAtStart
            ) {
              // A newer human turn invalidates this attempt, not its inputs.
              // If it has already finished, arm the retained dispatch again;
              // otherwise the first answered idle owns that scheduling.
              if (!humanTurnPending(runtime, sessionID))
                scheduleKickoff(sessionID, goalId, runId);
              return;
            }
            if (error instanceof KickoffDeferredByReplacement) {
              scheduleKickoff(sessionID, goalId, runId);
              return;
            }
            if (error === busy) return deferBusy();
            retained.attempts = (retained.attempts ?? 0) + 1;
            if (retained.attempts >= MAX_KICKOFF_RETRY_ATTEMPTS) {
              retained.exhausted = true;
              const isPromptDispatch =
                (retained.dispatch as {method?: string}).method === 'prompt';
              const message = isPromptDispatch
                ? `Kickoff admission failed after ${retained.attempts} retries; attachments are retained. Run \`/${commandName} resume ${goalId}\` after the host recovers.`
                : `Kickoff failed after ${retained.attempts} retries. Run \`/${commandName} resume ${goalId}\` after the host recovers.`;
              const paused = await current.transition('paused', {
                source: 'idle-handler',
                stopReason: isPromptDispatch
                  ? 'kickoff admission failed'
                  : 'kickoff failed',
                detail: message,
              });
              if (
                !paused.ok ||
                !ownsDispatch(sessionID, retained) ||
                current.snapshot().status !== 'paused'
              )
                return;
              await current.mutate(
                g => {
                  g.lastStatus = message;
                },
                {
                  source: 'idle-handler',
                  detail: 'Retained failed kickoff for explicit resume',
                  skipPersist: true,
                },
              );
              await current.addNotice('prompt-failure', message);
              await getSessionContext(sessionID)?.persist();
              if (ownsDispatch(sessionID, retained))
                exhaustionAnnouncement = message;
            } else {
              scheduleKickoff(sessionID, goalId, runId);
            }
          } finally {
            retained.inFlight = false;
            try {
              if (admitted) {
                try {
                  await completeKickoffAdmission(sessionID, retained);
                } catch (error) {
                  await runtime.announceKickoffFailure?.(
                    sessionID,
                    error instanceof Error ? error.message : String(error),
                  );
                }
              }
            } finally {
              releasePrompt();
            }
          }
          if (exhaustionAnnouncement && ownsDispatch(sessionID, retained)) {
            await runtime.announceKickoffFailure?.(
              sessionID,
              exhaustionAnnouncement,
            );
          }
          return;
        }
        let message = buildContinueMessage(snap, {});
        if (typeof message !== 'string') message = String(message ?? '');
        const resolvedAgent = normalizeInheritedAgentForPrompt(
          snap.executionContext?.agent,
        );
        const promptInput: Record<string, unknown> = {
          parts: [
            {
              type: 'text',
              text: message,
              metadata: {[GOAL_TUI_METADATA_KEY]: {kind: 'kickoff'}},
              synthetic: true,
            },
          ],
        };
        if (resolvedAgent)
          promptInput.agent = stripAgentListSortPrefix(resolvedAgent);
        const kickoffSession = getSessionContext(sessionID);
        if (!kickoffSession) return;
        const scope = createGoalWorkScope(sessionID, kickoffSession, machine, {
          runtime,
          idleGuard,
        });
        const releasePrompt = acquirePromptInFlight(runtime, sessionID);
        try {
          await sessionApi.promptAsync(
            sessionID,
            promptInput as {parts: unknown[]},
            {
              assertActive: () => {
                scope.assertCurrent();
                if (
                  humanTurnPending(runtime, sessionID) ||
                  runtime.userInterventions.get(sessionID) !==
                    interventionAtStart ||
                  runtime.pendingKickoffDispatch?.get(sessionID)?.has(goalId)
                )
                  throw new DOMException(
                    'Kickoff was superseded',
                    'AbortError',
                  );
              },
            },
          );
        } catch {
          // A stale guard never reached the host and spends no retry budget.
          // The regular idle path owns continuation prompt failures.
        } finally {
          releasePrompt();
        }
      })().catch(() => {
        // A failed persistence/receipt must not escape as an unhandled rejection.
      });
    }, delayMs);
    kickoffTimers.set(key, timer);
    timerOwners.set(key, {sessionID, goalId, runId});
    if (typeof timer === 'object' && timer !== null && 'unref' in timer)
      (timer as {unref: () => void}).unref();
  };

  const executeSlashCommand: NonNullable<
    RuntimeState['executeSlashCommand']
  > = async (input, options) => {
    const userCommandStartedAt = options?.userCommandStartedAt ?? Date.now();
    const observedTurn = runtime.userInterventions.get(input?.sessionID ?? '');
    const emptyResult = (
      overrides: Partial<SlashCommandResult>,
    ): SlashCommandResult => ({
      handled: false,
      ok: true,
      sessionID: input?.sessionID ?? '',
      args: '',
      subcmd: '',
      text: '',
      receipt: '',
      rendered: '',
      before: null,
      after: null,
      activatedGoal: null,
      enteredActive: false,
      ...overrides,
    });

    if (!input || !input.command || runtime.disposed) {
      return emptyResult({});
    }
    if (
      typeof input.arguments !== 'string' &&
      input.arguments !== undefined &&
      input.arguments !== null
    ) {
      return emptyResult({
        handled: true,
        ok: false,
        rendered: 'Goal command arguments must be text.',
        error: 'Goal command arguments must be text.',
      });
    }
    const cmd = input.command.trim();
    let commandArgs = '';
    if (cmd === commandName) {
      commandArgs =
        typeof input.arguments === 'string' ? input.arguments.trim() : '';
    } else if (cmd.startsWith(`${commandName} `)) {
      const sub = cmd.slice(commandName.length + 1).trim();
      const extra =
        typeof input.arguments === 'string' ? input.arguments.trim() : '';
      commandArgs = extra ? `${sub} ${extra}` : sub;
    } else {
      return emptyResult({});
    }
    const args = commandArgs.trim();
    const sessionID = input.sessionID ?? '';
    if (typeof sessionID === 'string' && sessionID.trim()) {
      runtime.liveSessions.add(sessionID);
    }

    const session = getSessionContext(sessionID);
    if (!session) {
      const msg =
        'No active goal. Set one with `/' + commandName + ' <condition>`.';
      return emptyResult({
        handled: true,
        ok: false,
        sessionID,
        args,
        rendered: msg,
        error: msg,
      });
    }

    const command = parseGoalCommand(args);
    const activationStops = [
      'set',
      'add',
      'sequence',
      'resume',
      'edit',
    ].includes(command.action)
      ? new ActivationStops(runtime, sessionID)
      : undefined;
    // Reports can read the last committed view. A mutation must choose its
    // target after the preceding replacement has committed or rolled back.
    if (!command.readOnly) {
      const acquiring = runtime.prepareMutation?.(session.sessionID);
      const refusal = acquiring && (await acquiring);
      if (refusal) {
        activationStops?.release();
        return emptyResult({
          handled: true,
          ok: false,
          sessionID,
          args,
          subcmd: command.root ?? command.action,
          text: refusal,
          error: refusal,
          rendered:
            formatCommandHeader(runtime.hasTuiCompanion, commandName) +
            '\n' +
            refusal,
        });
      }
      while (runtime.pendingReplacements?.has(sessionID))
        await runtime.pendingReplacements.get(sessionID)!.ready;
      if (runtime.disposed) {
        activationStops?.release();
        return emptyResult({});
      }
    }
    const beforeMachine = session.getMachine();
    const before = beforeMachine?.snapshot() ?? null;
    const beforeByGoal = new Map(
      (session.listMachines?.() ?? (beforeMachine ? [beforeMachine] : [])).map(
        m => {
          const snap = m.snapshot();
          return [snap.goalId, snap] as const;
        },
      ),
    );
    const {action, root} = command;
    const subcmd = root ?? action;
    const header = formatCommandHeader(
      runtime.hasTuiCompanion,
      root ? `${commandName} ${root}` : commandName,
    );
    try {
      const outcome = await handleCommandOutcome(args, session, commandName, {
        activationStops,
        hasAttachments: options?.hasAttachments,
        kickoffPreparation: options?.kickoffPreparation,
        userCommandStartedAt,
      });
      const canActivate =
        !(action === 'set' && outcome.enteredActive === false) &&
        !!activationStops;
      const intervention = runtime.userInterventions.get(sessionID);
      const interventionAtStart = activationBaseline(
        observedTurn,
        intervention,
        userCommandStartedAt,
      );
      let stoppedRevision: number | undefined;
      if (
        outcome.ok &&
        canActivate &&
        activationStops?.received &&
        outcome.targetGoalId
      ) {
        const target = session.getMachineById?.(outcome.targetGoalId);
        if (
          target &&
          target.state.runId === outcome.targetRunId &&
          outcome.targetRevision !== undefined
        ) {
          if (
            target.state.status === 'active' &&
            (await activationStops.apply([target], outcome.targetRevision))
          )
            await session.persist();
          const stopped = target.snapshot();
          if (
            stopped.runId === outcome.targetRunId &&
            pausedAfterActivation(stopped, outcome.targetRevision)
          ) {
            stoppedRevision = stopped.revision;
            outcome.text = 'Goal paused. The older kickoff was cancelled.';
          }
        }
      }
      // Activation is a property of the goal the command actually targeted,
      // not of the focused presentation goal. A named resume can activate a
      // background goal while focus stays elsewhere.
      const afterMachine = session.getMachine();
      const focusedAfter = afterMachine?.snapshot() ?? null;
      const afterByGoal = new Map(
        (session.listMachines?.() ?? (afterMachine ? [afterMachine] : [])).map(
          m => {
            const snap = m.snapshot();
            return [snap.goalId, snap] as const;
          },
        ),
      );
      let activatedGoal: GoalState | null = null;
      // When the command outcome names its target goal deterministically (e.g.
      // `add`), prefer that goal over the first newly-active machine: two
      // concurrent `add` commands would otherwise both attach the first goal.
      const namedGoalId = outcome.targetGoalId;
      const supersededHumanTurn = Boolean(
        outcome.ok &&
        canActivate &&
        interventionAtStart?.pending &&
        runtime.userInterventions.get(sessionID) === interventionAtStart,
      );
      if (
        outcome.ok &&
        canActivate &&
        interventionAtStart &&
        runtime.userInterventions.get(sessionID) === interventionAtStart
      ) {
        // A successful new work command supersedes an older handoff. Retain
        // identity so a command already overtaken by newer human input cannot
        // clear that newer turn, and old admission guards remain invalidated.
        interventionAtStart.pending = false;
      }
      if (canActivate && namedGoalId) {
        const named = afterByGoal.get(namedGoalId) ?? null;
        const prior = beforeByGoal.get(namedGoalId);
        if (
          named?.status === 'active' &&
          (outcome.enteredActive ??
            (!prior ||
              prior.status !== 'active' ||
              prior.runId !== named.runId))
        )
          activatedGoal = named;
      }
      if (canActivate && !namedGoalId) {
        for (const [goalId, afterGoal] of afterByGoal) {
          if (afterGoal.status !== 'active') continue;
          const beforeGoal = beforeByGoal.get(goalId) ?? null;
          if (
            beforeGoal === null ||
            beforeGoal.goalId !== afterGoal.goalId ||
            beforeGoal.runId !== afterGoal.runId ||
            beforeGoal.status !== 'active'
          ) {
            activatedGoal = afterGoal;
            break;
          }
        }
      }
      if (outcome.ok && action === 'resume' && namedGoalId) {
        const retained = runtime.pendingKickoffDispatch
          ?.get(sessionID)
          ?.get(namedGoalId);
        const resumed = afterByGoal.get(namedGoalId);
        if (
          retained &&
          resumed?.status === 'active' &&
          retained.runId === resumed.runId
        ) {
          if (retained.inFlight) {
            activatedGoal = null;
          } else {
            retained.exhausted = false;
            retained.attempts = 0;
            activatedGoal = resumed;
          }
        }
        if (
          !retained &&
          options?.hasAttachments &&
          resumed?.status === 'active' &&
          resumed.kickoffAdmissionPending
        )
          activatedGoal = resumed;
      }
      if (outcome.ok && action === 'edit' && namedGoalId) {
        const edited = afterByGoal.get(namedGoalId);
        const retained = runtime.pendingKickoffDispatch
          ?.get(sessionID)
          ?.get(namedGoalId);
        if (
          retained &&
          edited?.status === 'active' &&
          retained.runId === edited.runId
        ) {
          if (retained.inFlight) {
            activatedGoal = null;
          } else {
            retained.exhausted = false;
            retained.attempts = 0;
            activatedGoal = edited;
          }
        }
        if (
          !retained &&
          options?.hasAttachments &&
          edited?.status === 'active' &&
          edited.kickoffAdmissionPending
        )
          activatedGoal = edited;
        if (
          edited?.status === 'active' &&
          beforeByGoal.get(namedGoalId)?.kickoffAdmissionPending &&
          !edited.kickoffAdmissionPending
        )
          activatedGoal = edited;
      }
      if (
        supersededHumanTurn &&
        (action === 'resume' || action === 'edit') &&
        namedGoalId &&
        !runtime.pendingKickoffDispatch?.get(sessionID)?.get(namedGoalId)
          ?.inFlight
      ) {
        // A held goal is already active, but an explicit work command must
        // still restart its continuation when no host reply will arrive.
        const commanded = afterByGoal.get(namedGoalId);
        if (commanded?.status === 'active') activatedGoal = commanded;
      }
      // A command waiting on persistence cannot adopt a newer activation.
      if (
        activatedGoal &&
        outcome.targetRevision !== undefined &&
        activatedGoal.revision !== outcome.targetRevision
      )
        activatedGoal = null;
      // Pair both sides of a named command with its own goal. A removed
      // target cannot transfer its receipt to whichever card has focus.
      const after = namedGoalId
        ? (afterByGoal.get(namedGoalId) ?? null)
        : (activatedGoal ?? focusedAfter);
      const receiptGoalId = namedGoalId ?? after?.goalId;
      const receiptBefore =
        (receiptGoalId ? beforeByGoal.get(receiptGoalId) : null) ??
        (namedGoalId ? null : before);
      const superseded =
        namedGoalId &&
        after &&
        (after.runId !== outcome.targetRunId ||
          after.revision !== (stoppedRevision ?? outcome.targetRevision));
      const text = superseded
        ? `${outcome.text}\nThe goal changed again. Run /${commandName} status to check its current state.`
        : outcome.text;
      const {receipt, changed: dispatchChanged} =
        outcome.ok && !superseded
          ? await transitionReceipt(
              sessionID,
              receiptBefore,
              after,
              options?.source ?? 'user-command',
              action === 'checkpoint',
            )
          : {receipt: '', changed: false};
      // Record dispatch to prevent duplicate mutations if the host also invokes the command template.
      // Native v2 commands are the only invocation (no duplicate template channel), so they must
      // not populate this cache: a later deliberate goal-command call would replay a stale receipt.
      if (!options?.skipReplayRecord) {
        markCommandDispatch(sessionID, args, text, receipt, dispatchChanged);
      }
      const rendered = `${header}\n${text}${receipt ? `\n\n${receipt}` : ''}`;
      const enteredActive = outcome.ok && activatedGoal !== null;
      // Cancel only work whose own goal actually stopped or disappeared.
      // A rejected/unrelated command cannot cancel another goal's admission.
      if (outcome.ok) {
        // Receipt persistence can yield to an unrelated new activation.
        for (const owner of [...timerOwners.values()]) {
          if (owner.sessionID !== sessionID) continue;
          const current = machineByGoalId(sessionID, owner.goalId)?.snapshot();
          if (
            !current ||
            current.runId !== owner.runId ||
            current.status !== 'active'
          )
            clearKickoffTimer(sessionID, owner.goalId);
        }
        for (const pending of runtime.pendingKickoffDispatch
          ?.get(sessionID)
          ?.values() ?? []) {
          const current = machineByGoalId(
            sessionID,
            pending.goalId,
          )?.snapshot();
          if (
            !current ||
            current.runId !== pending.runId ||
            TERMINAL_STATUSES.has(current.status)
          )
            removeKickoffDispatch(runtime, sessionID, pending);
        }
      }
      if (
        enteredActive &&
        (registerCommand || options?.source === 'goal-command') &&
        !options?.skipKickoff
      ) {
        scheduleKickoff(sessionID, after!.goalId, after!.runId);
      } else if (
        outcome.ok &&
        !options?.preserveKickoffOnSkip &&
        options?.clearKickoffOnSkip &&
        outcome.targetGoalId
      ) {
        clearKickoffTimer(sessionID, outcome.targetGoalId);
      }
      return {
        handled: true,
        ok: outcome.ok,
        sessionID,
        args,
        subcmd,
        text,
        receipt,
        rendered,
        before: receiptBefore,
        after,
        activatedGoal,
        enteredActive,
        ...(outcome.targetGoalId ? {targetGoalId: outcome.targetGoalId} : {}),
        ...(outcome.targetRunId ? {targetRunId: outcome.targetRunId} : {}),
        ...(outcome.targetRevision !== undefined
          ? {targetRevision: outcome.targetRevision}
          : {}),
        ...(stoppedRevision !== undefined ? {stoppedRevision} : {}),
        ...(outcome.ok ? {} : {error: text}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        handled: true,
        ok: false,
        sessionID,
        args,
        subcmd,
        text: message,
        receipt: '',
        rendered: `${header}\nGoal command error: ${message}`,
        before,
        after: before,
        activatedGoal: null,
        enteredActive: false,
        error: message,
      };
    } finally {
      activationStops?.release();
    }
  };

  const commandExecuteBefore = async (
    input: {sessionID?: string; command?: string; arguments?: string},
    output: {parts: unknown[]},
  ): Promise<void> => {
    if (!input || !input.command || !output) return;
    if (runtime.disposed) return;
    const res = await executeSlashCommand(input, {skipKickoff: false});
    if (!res.handled || !res.rendered) return;
    // 1.x retains this array. Only replace the command template at its
    // front, keeping the file and agent parts the host already resolved.
    const receipt = {type: 'text', text: res.rendered};
    if (!Array.isArray(output.parts)) output.parts = [receipt];
    else {
      const first = output.parts[0] as {type?: string} | undefined;
      output.parts.splice(0, first?.type === 'text' ? 1 : 0, receipt);
    }
  };

  return {
    kickoffTimers,
    clearKickoffTimer,
    scheduleKickoff,
    executeSlashCommand,
    commandExecuteBefore,
  };
}
