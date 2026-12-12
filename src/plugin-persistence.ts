/**
 * Persistence wiring extracted from the GoalsPlugin composition root:
 * handles per-session lease acquisition (`prepareSession`), serialized state
 * persistence (`persistFn`), and startup recovery across all existing sessions.
 */

import {createHash} from 'node:crypto';
import {needsBackgroundNotice} from './background-pause.ts';
import {TERMINAL_STATUSES} from './goal-types.ts';
import {
  deserializeGoal,
  readBoundedText,
  type PersistedState,
} from './persistence.ts';
import {
  initWalSeqFromLedger,
  recoverState,
  writeStateFile,
} from './persistence-wal.ts';
import {
  acquirePersistenceLease,
  LeaseConflictError,
  type PersistenceLease,
} from './persistence-lease.ts';
import {
  assertContainedInStateRoot,
  listSessionIDs,
  sessionStatePaths,
} from './session-paths.ts';
import {MAX_STATE_FILE_BYTES, portableFileSize} from './fs-portable.ts';
import type {RuntimeState, KickoffHistoryCommit} from './session-runtime.ts';
import type {SessionStateManager} from './session-state-manager.ts';
import {mergeRecovered, type PluginOptions} from './plugin-options.ts';

export interface PersistenceWiring {
  prepareSession: (
    sessionID: string,
    opts?: {report?: boolean},
  ) => Promise<boolean>;
  persistFn: (
    sessionID?: string,
    confirmation?: KickoffHistoryCommit,
  ) => Promise<boolean>;
  unreadableSessions: Set<string>;
  refusedSessions: Map<string, string>;
  heldLeases: Map<string, PersistenceLease>;
  sessionOwnership: Map<string, Promise<boolean>>;
  initialState: PersistedState | undefined;
  initialStateError: unknown;
  invalidatedBySession: Map<string, string[]>;
  persistenceRecoveryFailed: boolean;
}

export async function createPersistenceWiring(args: {
  runtime: RuntimeState;
  persistState: boolean;
  stateRoot: string;
  pathsForSession: (sessionID: string) => {
    sessionDir: string;
    statePath: string;
    ledgerPath: string;
  };
  getStateManager: () => SessionStateManager;
  pluginOptions: PluginOptions;
  logError: (message: string, error?: unknown) => Promise<void>;
}): Promise<PersistenceWiring> {
  const {
    runtime,
    persistState,
    stateRoot,
    pathsForSession,
    getStateManager,
    pluginOptions,
  } = args;

  /**
   * Per-session lease acquisition promise, resolved lazily on first write.
   * Allows concurrent processes in the same worktree to read state; only a session
   * actively owned by a running process is declined. Same-PID reclaims avoid self-deadlock
   * when re-activating in-process.
   */
  const sessionOwnership = new Map<string, Promise<boolean>>();

  /**
   * Tracks the latest lease refusal reason per session. Refusals are not memoized,
   * allowing a session to become drivable if the previous owner releases or exits.
   */
  const refusedSessions = new Map<string, string>();

  /**
   * Prevents repeated error logging across consecutive write attempts for the same
   * refusal or ceiling condition.
   */
  const announcedRefusals = new Map<string, string>();

  // De-duplication keys for error reporting when file size ceilings are exceeded.
  const LEDGER_OVER_CEILING = 'ledger-over-ceiling';
  const SNAPSHOT_OVER_CEILING = 'snapshot-over-ceiling';

  /** Leases held by this process, released during disposal. */
  const heldLeases = new Map<string, PersistenceLease>();
  runtime.ownsKickoffInputHistory = sessionID =>
    !persistState ||
    (heldLeases.has(sessionID) &&
      runtime.canDriveSession?.(sessionID) !== false);
  runtime.readKickoffInputHistory = async sessionID => {
    if (!persistState) return {known: false, unconfirmed: new Set()};
    const paths = pathsForSession(sessionID);
    // A foreign owner can admit inputs after this process's startup scan. Read
    // the same strictly validated snapshot fields again, after fetching host
    // history; never infer acceptance from this process's stale clean cache.
    const state = await recoverState(
      paths.statePath,
      paths.ledgerPath,
      pluginOptions.ledgerRetentionFiles,
    );
    return {
      known: state.kickoffInputHistoryKnown === true,
      unconfirmed: new Set(
        (state.unconfirmedKickoffInputs ?? [])
          .filter(record => record.sessionID === sessionID)
          .map(record => record.inputID),
      ),
    };
  };

  // State persistence writes are serialized via a promise chain to prevent race conditions.
  let persistChain = Promise.resolve(true);
  let persistenceRecoveryFailed = false;

  /**
   * Sessions whose state or ledger file exceeded size ceilings or failed to read.
   * Fenced individually so one oversized or unreadable session does not block others.
   */
  const unreadableSessions = new Set<string>();
  const recoveredVersions = new Map<string, string>();
  const emptyVersion = createHash('sha256').digest('hex');
  const changedSessions = new Set<string>();

  const persistFn = (
    sessionID?: string,
    confirmation?: KickoffHistoryCommit,
  ): Promise<boolean> => {
    if (runtime.disposed) return Promise.resolve(false);
    if (!persistState) {
      // With persistence disabled the same boundary is process-local only.
      confirmation?.assertActive();
      confirmation?.accepted();
      return Promise.resolve(true);
    }
    if (persistenceRecoveryFailed) return Promise.resolve(false);
    if (sessionID && unreadableSessions.has(sessionID))
      return Promise.resolve(false);
    if (!sessionID) return Promise.resolve(false);

    persistChain = persistChain
      .catch(() => false)
      .then(async () => {
        if (persistenceRecoveryFailed) return false;
        // Acquire lease and seed sequence counters on first write.
        if (persistState && !(await prepareSession(sessionID))) return false;
        const state = getStateManager().getPersistedState(sessionID);
        return writeStateFile(
          pathsForSession(sessionID).statePath,
          state.goals.map(g => deserializeGoal(g)),
          state.results,
          state.sessionOrdered,
          state.invalidatedGoalIds,
          state.pendingIntents,
          state.settlementReceipts,
          state.focusedGoalIds,
          confirmation
            ? state.unconfirmedKickoffInputs?.filter(
                record => record.inputID !== confirmation.inputID,
              )
            : state.unconfirmedKickoffInputs,
          confirmation ? true : state.kickoffInputHistoryKnown,
          confirmation
            ? {
                beforeInstall: confirmation.assertActive,
                afterInstall: confirmation.accepted,
              }
            : undefined,
        );
      });
    return persistChain;
  };
  runtime.drainPersistence = () => persistChain.catch(() => false);

  /**
   * Prepares a session for writing by verifying size ceilings, seeding the WAL
   * sequence counter from the ledger, and acquiring a file lock lease.
   *
   * Refusals are not memoized so locks from terminated processes can be reclaimed.
   * Size ceiling violations are latched via `unreadableSessions` because ledgers
   * do not shrink at runtime without manual intervention.
   */
  const prepareSession = (
    sessionID: string,
    opts: {report?: boolean} = {},
  ): Promise<boolean> => {
    if (!persistState) return Promise.resolve(true);
    if (persistenceRecoveryFailed || unreadableSessions.has(sessionID))
      return Promise.resolve(false);

    const inFlight = sessionOwnership.get(sessionID);
    if (inFlight) return inFlight;

    const pending = (async (): Promise<boolean> => {
      let lease: PersistenceLease | undefined;
      try {
        const paths = pathsForSession(sessionID);
        lease = await acquirePersistenceLease(paths.statePath);
        const version = createHash('sha256');
        const size = await portableFileSize(paths.statePath);
        // Enforce snapshot size ceiling to avoid truncating or overwriting valid large state.
        if (size > MAX_STATE_FILE_BYTES) {
          unreadableSessions.add(sessionID);
          if (
            opts.report !== false &&
            announcedRefusals.get(sessionID) !== SNAPSHOT_OVER_CEILING
          ) {
            announcedRefusals.set(sessionID, SNAPSHOT_OVER_CEILING);
            console.error(
              `[fixate-on] session ${sessionID}'s state file is larger than the plugin's read ceiling and was not ` +
                'read. Its goals, results and any pending completion were NOT recovered from it, and this host ' +
                'will not write over it — the file on disk is intact and is the only copy of those fields. ' +
                'No option raises this ceiling. Lower maxStoredResults to shrink what a session accumulates, or ' +
                `trim the file by hand (state root ${stateRoot}).`,
            );
          }
          return false;
        }

        // Under the lease, compare exactly the snapshot and retained ledger
        // generations we hydrated. An owner may have rotated away every
        // entry, or appended work that never reached the snapshot.
        if (size >= 0) await readBoundedText(paths.statePath, version);
        const partialView = await initWalSeqFromLedger(
          paths.ledgerPath,
          pluginOptions.ledgerRetentionFiles,
          version,
        );
        if (partialView) {
          unreadableSessions.add(sessionID);
          if (
            opts.report !== false &&
            announcedRefusals.get(sessionID) !== LEDGER_OVER_CEILING
          ) {
            announcedRefusals.set(sessionID, LEDGER_OVER_CEILING);
            console.error(
              `[fixate-on] session ${sessionID}'s goal ledger is larger than the plugin's read ceiling and was ` +
                'not read. Its history is incomplete — the newest entries, including any removal, were NOT ' +
                'recovered — and this host will not write to it, because the sequence numbers come from that ' +
                'history and a number issued from a partial view is one the ledger already holds. ' +
                'The ledger itself is intact. Nothing this plugin does will rotate a ledger it has declined to ' +
                'read, so it has to shrink by hand: delete the rotated generations beside it, or move it aside ' +
                `(state root ${stateRoot}).`,
            );
          }
          return false;
        }

        if (
          version.digest('hex') !==
          (recoveredVersions.get(sessionID) ?? emptyVersion)
        ) {
          changedSessions.add(sessionID);
          unreadableSessions.add(sessionID);
          console.error(
            `[fixate-on] Session ${sessionID} changed in another process. Reload the plugin before making changes.`,
          );
          return false;
        }
        if (runtime.disposed) return false;
        heldLeases.set(sessionID, lease);
        lease = undefined;
        recoveredVersions.delete(sessionID);
        refusedSessions.delete(sessionID);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const conflict = error instanceof LeaseConflictError;
        refusedSessions.set(
          sessionID,
          conflict
            ? 'This host could not acquire the session file. Check for another running process.'
            : message,
        );

        // Only log if reporting is enabled and the owner/message changed.
        if (
          opts.report !== false &&
          announcedRefusals.get(sessionID) !== message
        ) {
          announcedRefusals.set(sessionID, message);
          if (conflict)
            console.error(
              `[fixate-on] goal persistence for session ${sessionID} is already owned by another process; ` +
                "this host will not write that session's file, and goal state there will not advance. " +
                message,
            );
          else
            console.error(
              `[fixate-on] Cannot prepare session ${sessionID}. ${message}`,
            );
        }

        return false;
      } finally {
        if (lease) await lease.release().catch(() => false);
      }
    })().then(owned => {
      if (!owned) sessionOwnership.delete(sessionID);
      return owned;
    });

    sessionOwnership.set(sessionID, pending);
    return pending;
  };

  if (persistState) {
    runtime.prepareMutation = sessionID => {
      if (runtime.disposed)
        return Promise.resolve(
          'NOT SAVED — this session is no longer available.',
        );
      if (
        heldLeases.has(sessionID) &&
        !unreadableSessions.has(sessionID) &&
        !persistenceRecoveryFailed
      )
        return;
      return prepareSession(sessionID).then(owned => {
        if (owned && !runtime.disposed) return;
        if (changedSessions.has(sessionID))
          return 'NOT SAVED — another process changed this session. Reload the plugin and check the goals before retrying.';
        const reason = refusedSessions.get(sessionID);
        if (reason) return `NOT SAVED — ${reason}`;
        return 'NOT SAVED — this host cannot write the session. Check the saved state and reload the plugin.';
      });
    };
  }

  let initialState: PersistedState | undefined;
  let initialStateError: unknown;

  // Tracks invalidated goal IDs per session so tombstones remain attributed to their origin session.
  const invalidatedBySession = new Map<string, string[]>();

  if (persistState) {
    try {
      // Scan all sessions in stateRoot to recover goals for sessions that may be resumed.
      for (const sessionID of await listSessionIDs(stateRoot)) {
        const paths = sessionStatePaths(stateRoot, sessionID);

        // Verify session paths stay strictly within stateRoot to prevent traversal attacks.
        try {
          assertContainedInStateRoot(stateRoot, paths.sessionDir);
          assertContainedInStateRoot(stateRoot, paths.statePath);
          assertContainedInStateRoot(stateRoot, paths.ledgerPath);
        } catch (error) {
          console.error(
            `[fixate-on] session ${sessionID}'s goal state is outside the state root and was not read or written: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }

        // Read snapshot and replay WAL entries without holding a lease (read-only phase).
        const version = createHash('sha256');
        const recovered = await recoverState(
          paths.statePath,
          paths.ledgerPath,
          pluginOptions.ledgerRetentionFiles,
          version,
        );
        recoveredVersions.set(sessionID, version.digest('hex'));
        if (recovered.kickoffInputHistoryKnown)
          runtime.kickoffInputHistoryKnownSessions.add(sessionID);
        if (recovered.snapshotUnreadable && !recovered.snapshotOverCeiling) {
          console.error(
            `[fixate-on] session ${sessionID}'s state snapshot could not be recovered. ` +
              'Snapshot-only records, including unconfirmed kickoff inputs, cannot be reconstructed from the goal ledger. ' +
              'This host will not overwrite the missing or unreadable snapshot; restore it or start a new session.',
          );
          unreadableSessions.add(sessionID);
        }

        // If the state file exceeds read limits, fence this session to prevent overwriting
        // durable state with an incomplete snapshot. Other sessions remain unaffected.
        if (recovered.snapshotOverCeiling) {
          console.error(
            `[fixate-on] session ${sessionID}'s state file is larger than the plugin's read ceiling and was not read. ` +
              'Its goals, results and any pending completion were NOT recovered from it, and this host will not write ' +
              'over it — the file on disk is intact and is the only copy of those fields. ' +
              'No option raises this ceiling. Lower maxStoredResults to shrink what a session ' +
              `accumulates, or trim the file by hand (state root ${stateRoot}).`,
          );
          unreadableSessions.add(sessionID);
        }

        // If the ledger exceeds read limits, fence writes so a partial WAL view does not overwrite
        // or re-issue existing sequence numbers.
        if (recovered.ledgerOverCeiling) {
          console.error(
            `[fixate-on] session ${sessionID}'s ledger is larger than the plugin's read ceiling and was only partly ` +
              'read — the newest entries, including any removal, were NOT seen. This host will not append to it or ' +
              'write its state file, because doing so would make a half-read ledger the new durable truth. ' +
              `The ledger itself is intact. Reduce it (the state root is ${stateRoot}) by letting rotation run — ` +
              'check that no rotated generation has become undeletable — or lower ledgerMaxBytes.',
          );
          unreadableSessions.add(sessionID);
        }

        // Report lease contention when startup would park work or repair a notice.
        const startupWillWrite = recovered.goals.some(
          g =>
            g.status === 'active' ||
            g.finalizing ||
            g.continuationClaim ||
            needsBackgroundNotice(g),
        );
        const writable = await prepareSession(sessionID, {
          report: startupWillWrite,
        });

        // Filter all recovered entities by sessionID. Discard foreign records in untrusted disk state
        // to prevent cross-session contamination or phantom directory creation.
        const ownedResults = recovered.results.filter(
          result => result.sessionID === sessionID,
        );
        const ownedSessionOrdered = recovered.sessionOrdered.filter(
          id => id === sessionID,
        );
        const ownedFocus = recovered.focusedGoalIds.filter(
          p => p.sessionID === sessionID,
        );
        const records = (recovered.settlementOrder ?? recovered.goals).filter(
          goal => goal.sessionID === sessionID,
        );
        // A spent budget remains a terminal card until explicitly cleared.
        // Only completed steps archive automatically. recoverSettlements
        // checks the exact successor before promoting any queued work.
        const first = records.findIndex(
          goal => !TERMINAL_STATUSES.has(goal.status),
        );
        const owned = records.filter(
          goal =>
            goal.status !== 'complete' ||
            (writable &&
              !unreadableSessions.has(sessionID) &&
              !ownedResults.some(result => result.goalId === goal.goalId)),
        );
        const ownedReceipts = recovered.settlementReceipts.filter(
          r => r.sessionID === sessionID,
        );
        const ownedIntents = recovered.pendingIntents.filter(
          intent => intent.sessionID === sessionID,
        );

        // Without a surviving focus the manager would pick the last
        // created goal, which can still be waiting behind its predecessor.
        const head = records[first];
        if (
          head &&
          owned.some(goal => goal.stopReason === 'queued') &&
          !ownedFocus.some(item =>
            owned.some(goal => goal.goalId === item.goalId),
          )
        ) {
          ownedFocus.splice(0, ownedFocus.length, {
            sessionID,
            goalId: head.goalId,
          });
        }

        for (const stray of recovered.goals.filter(
          goal => goal.sessionID !== sessionID,
        )) {
          // Log discarded foreign goals without adding to `refusedSessions`, which is reserved
          // for active ownership lease contention.
          console.error(
            `[fixate-on] a goal in session ${sessionID}'s file names session ${stray.sessionID}; ` +
              "it was not loaded, because loading it would create that session's directory and write to it. " +
              'The rest of this file was loaded normally.',
          );
        }

        initialState = mergeRecovered(initialState, {
          ...recovered,
          goals: owned,
          results: ownedResults,
          sessionOrdered: ownedSessionOrdered,
          focusedGoalIds: ownedFocus,
          settlementReceipts: ownedReceipts,
          pendingIntents: ownedIntents,
          unconfirmedKickoffInputs: recovered.unconfirmedKickoffInputs?.filter(
            entry => entry.sessionID === sessionID,
          ),
        });
        invalidatedBySession.set(sessionID, recovered.invalidatedGoalIds);
      }
    } catch (error) {
      // If recovery fails catastrophically, fence all future writes to prevent
      // overwriting durable on-disk state with empty snapshots.
      initialStateError = error;
      persistenceRecoveryFailed = true;
    }
  }

  return {
    prepareSession,
    persistFn,
    unreadableSessions,
    refusedSessions,
    heldLeases,
    sessionOwnership,
    initialState,
    initialStateError,
    invalidatedBySession,
    persistenceRecoveryFailed,
  };
}
