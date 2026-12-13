/**
 * Companion hydration and refresh over persisted disk state.
 *
 * The v1 server does not publish events via client.tui.publish, as every envelope
 * there renders as an on-screen toast. The companion polls persisted state files,
 * diffs snapshot revisions, and synthesizes GoalTuiEvents to maintain store state
 * and trigger curated toasts. Both companions use the same reader for their
 * initial hydration, on-demand refreshes, and background polling.
 */

import {
  readDiskGoalSnapshots,
  type DiskArchivedResult,
} from './tui-disk-state.ts';
import type {
  GoalTuiEvent,
  GoalTuiSnapshot,
  TuiStateStore,
} from './tui-state.ts';

export interface DiskRefreshLoopOptions {
  /**
   * Root directory containing `<directory>/<stateRoot>/sessions/<sessionID>/state.json`.
   * Defaults to process.cwd.
   */
  directory?: string;

  /**
   * Explicit path to a single state file. Overrides stateRoot resolution.
   *
   * Note: Single-file mode bypasses session directory discovery. If the target file
   * contains no goals, remove events are omitted to prevent generating false "Goal cleared"
   * events without verifiable session context.
   */
  explicitPath?: string;

  /**
   * Configured state root relative path (e.g. ".opencode/goals").
   * @default ".opencode/goals"
   */
  stateRoot?: string;

  /** Polling interval in milliseconds. @default 1000 */
  intervalMs?: number;

  store: TuiStateStore;

  /** Callback invoked for each synthesized event after applying to the store. */
  onEvent: (event: GoalTuiEvent) => void;
}

export interface DiskRefreshLoop {
  start: () => void;
  stop: () => void;

  /**
   * Hydrates silently on the first readable pass, then applies lifecycle diffs.
   * Concurrent callers await the same read rather than racing separate snapshots.
   */
  tick: () => Promise<void>;

  /**
   * Snapshots last read from this root, including unreadable sessions retained
   * from an earlier pass. Membership survives live updates to the store.
   */
  getSnapshots: () => GoalTuiSnapshot[];
}

/**
 * Composite diff key scoped by session to prevent cross-session ID collisions.
 */
function keyOf(sessionID: string, goalId: string): string {
  return `${sessionID}\u0000${goalId}`;
}

/**
 * Polling loop that diffs persisted disk snapshots against previous state
 * and dispatches synthetic lifecycle events (create, transition, remove).
 */
export function createDiskRefreshLoop(
  options: DiskRefreshLoopOptions,
): DiskRefreshLoop {
  const {store, onEvent} = options;
  const intervalMs = options.intervalMs ?? 1000;

  let timer: ReturnType<typeof setInterval> | null = null;
  let pending: Promise<void> | null = null;
  let cancelRead: (() => void) | null = null;
  let generation = 0;
  let stopped = false;
  let baselined = false;
  let previous = new Map<string, GoalTuiSnapshot>();

  interface SynthesizedDiff {
    storeEvent: GoalTuiEvent;
    notifyEvent: GoalTuiEvent;
  }

  function synthesize(
    current: GoalTuiSnapshot[],
    readableSessions: ReadonlySet<string>,
    archivedResults?: ReadonlyMap<string, DiskArchivedResult>,
  ): SynthesizedDiff[] {
    const events: SynthesizedDiff[] = [];
    const seen = new Set<string>();
    const now = Date.now();
    for (const snap of current) {
      const key = keyOf(snap.sessionID, snap.goalId);
      seen.add(key);
      const prev = previous.get(key);
      if (!prev) {
        const ev: GoalTuiEvent = {
          kind: 'create',
          sessionID: snap.sessionID,
          timestamp: now,
          snapshot: {...snap, origin: 'disk'},
        };
        events.push({storeEvent: ev, notifyEvent: ev});
      } else if (
        prev.revision !== snap.revision ||
        prev.status !== snap.status ||
        prev.totalTokens !== snap.totalTokens ||
        prev.turnCount !== snap.turnCount ||
        // A note can be saved on a paused card without advancing the
        // activation revision or recording any usage.
        prev.lastCheckpoint?.summary !== snap.lastCheckpoint?.summary ||
        !Object.is(
          prev.lastCheckpoint?.timestamp,
          snap.lastCheckpoint?.timestamp,
        )
      ) {
        // High-frequency token/turn updates do not bump the revision server-side.
        // The store's monotonicity check only rejects strictly lower revisions, so
        // same-revision updates are accepted. Do not fabricate revision increments,
        // which would cause subsequent genuine server updates to be rejected as stale.
        const ev: GoalTuiEvent = {
          kind: 'transition',
          sessionID: snap.sessionID,
          timestamp: now,
          snapshot: {...snap, origin: 'disk'},
          // Persisted snapshots do not record previous status; supplying it from
          // the diff allows consumers to detect status transitions.
          previousStatus: prev.status,
        };
        events.push({storeEvent: ev, notifyEvent: ev});
      }
    }
    // A tool can create and settle a goal between two polls. An exact
    // archive receipt establishes its removal even without a prior disk
    // snapshot. Absence alone says nothing about other live-only cards.
    const candidates = new Map(previous);
    if (archivedResults?.size) {
      for (const snap of store.getAllSnapshots()) {
        const key = keyOf(snap.sessionID, snap.goalId);
        if (archivedResults.has(key) && !candidates.has(key))
          candidates.set(key, snap);
      }
    }
    for (const [key, prev] of candidates) {
      if (seen.has(key)) continue;
      // Absence indicates deletion only if the session's file was successfully read
      // this tick. If a file is unreadable or missing, retain its goals to avoid false
      // removal events caused by transient I/O issues or torn writes.
      if (!readableSessions.has(prev.sessionID)) continue;
      const removeEvent: GoalTuiEvent = {
        kind: 'remove',
        sessionID: prev.sessionID,
        goalId: prev.goalId,
        snapshot: prev,
        timestamp: now,
      };
      // Settled goals are archived into `results[]` and removed from `goals[]`
      // atomically between polls. Surface the archived settlement to `onEvent`
      // so toasts/chimes report completion or blocking rather than "Goal cleared".
      const archived = archivedResults?.get(key);
      let notifyEvent: GoalTuiEvent = removeEvent;
      if (archived?.state === 'achieved') {
        notifyEvent = {
          kind: 'transition',
          sessionID: prev.sessionID,
          goalId: prev.goalId,
          previousStatus: prev.status,
          timestamp: now,
          snapshot: {
            ...prev,
            status: 'complete',
            stopReason: archived.reason || prev.stopReason,
            lastClaim: archived.lastClaim ?? prev.lastClaim,
            origin: 'disk',
          },
        };
      } else if (archived?.state === 'blocked') {
        notifyEvent = {
          kind: 'transition',
          sessionID: prev.sessionID,
          goalId: prev.goalId,
          previousStatus: prev.status,
          timestamp: now,
          snapshot: {
            ...prev,
            status: 'blocked',
            stopReason: archived.reason || prev.stopReason,
            blockedReason: archived.blockedReason || prev.blockedReason,
            lastClaim: archived.lastClaim ?? prev.lastClaim,
            origin: 'disk',
          },
        };
      }
      events.push({storeEvent: removeEvent, notifyEvent});
    }
    return events;
  }

  async function readAndApply(): Promise<void> {
    const started = generation;
    // Live events can arrive after a file was read but before the whole scan
    // finishes. Do not replay an older snapshot over any intervening mutation,
    // including a removal of a goal that was not yet present in the store.
    const changed = new Map<string, {sessionID: string; goalId: string}>();
    const unsubscribe = store.subscribe(event => {
      const goalId = event.goalId ?? event.snapshot?.goalId;
      if (goalId) {
        changed.set(keyOf(event.sessionID, goalId), {
          sessionID: event.sessionID,
          goalId,
        });
      }
    });
    cancelRead = unsubscribe;
    try {
      const read = await readDiskGoalSnapshots(
        options.directory,
        options.explicitPath,
        options.stateRoot,
      );
      // Stopped while reading: the reader may already follow another state root.
      if (stopped || started !== generation) return;
      unsubscribe();
      const initial = !baselined;
      if (!baselined) {
        // Baseline only on a readable workspace or when the state directory is absent.
        // A transiently unreadable file must not be treated as empty, which would cause
        // the subsequent read to emit false "create" events for existing goals.
        if (read.filesRead === 0 && !read.stateDirMissing) return;
        baselined = true;
      }

      // If no files could be read this tick (e.g. torn write or atomic replacement window),
      // preserve the baseline rather than assuming all goals were deleted.
      if (read.filesRead === 0 && previous.size > 0) return;
      for (const {storeEvent, notifyEvent} of synthesize(
        read.snapshots,
        read.readableSessions,
        read.archivedResults,
      )) {
        const goalId = storeEvent.goalId ?? storeEvent.snapshot!.goalId;
        if (changed.has(keyOf(storeEvent.sessionID, goalId))) continue;
        store.applyEvent(storeEvent);
        if (!initial) onEvent(notifyEvent);
      }

      // Reconcile persisted focus pointers so hydrating multi-goal/sequence runs
      // keeps the server-focused goal highlighted instead of defaulting to the
      // last goal created in the batch.
      const changedSessions = new Set(
        [...changed.values()].map(ref => ref.sessionID),
      );
      store.restoreOrder(
        read.snapshots.filter(s => !changedSessions.has(s.sessionID)),
      );
      if (read.focusedGoalIds) {
        for (const [sid, focusedGoalId] of read.focusedGoalIds) {
          if (changedSessions.has(sid)) continue;
          if (store.getSnapshot(sid, focusedGoalId)) {
            store.setFocused(sid, focusedGoalId);
          }
        }
      }
      if (initial) {
        for (const sid of read.readableSessions) {
          if (changedSessions.has(sid)) continue;
          if (read.focusedGoalIds?.has(sid)) continue;
          if (store.getFocused(sid)?.status === 'active') continue;
          const firstActive = store
            .getSnapshots(sid)
            .find(s => s.status === 'active');
          if (firstActive) store.setFocused(sid, firstActive.goalId);
        }
      }

      // Preserve goals from sessions whose files were not readable this tick.
      // Iterating oldPrevious ensures unread sessions are not lost when rebuilding previous.
      const oldPrevious = previous;
      previous = new Map(
        read.snapshots.map(s => [keyOf(s.sessionID, s.goalId), s]),
      );
      for (const [key, snap] of oldPrevious) {
        if (!read.readableSessions.has(snap.sessionID) && !previous.has(key)) {
          previous.set(key, snap);
        }
      }
      // For goals that received live store mutations during the disk read, sync
      // the baseline from live store truth instead of overwriting it with stale
      // disk state. Leave purely live-only goals (absent from both disk passes)
      // out of `previous` so disk ownership remains exact.
      for (const [key, ref] of changed) {
        if (!oldPrevious.has(key) && !previous.has(key)) continue;
        const live = store.getSnapshot(ref.sessionID, ref.goalId);
        if (live) {
          previous.set(key, live);
        } else {
          previous.delete(key);
        }
      }
    } catch {
      // On unexpected read failure, retain existing state and retry on next tick.
    } finally {
      unsubscribe();
      if (cancelRead === unsubscribe) cancelRead = null;
    }
  }

  function tick(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (pending) return pending;
    const current = readAndApply().finally(() => {
      if (pending === current) pending = null;
    });
    pending = current;
    return current;
  }

  return {
    tick,
    getSnapshots: () => [...previous.values()],
    start() {
      if (timer) return;
      stopped = false;
      if (!baselined) void tick();
      timer = setInterval(() => void tick(), intervalMs);
      // Do not keep the host event loop alive solely for background polling.
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as unknown as {unref: () => void}).unref();
      }
    },
    stop() {
      stopped = true;
      generation++;
      cancelRead?.();
      cancelRead = null;
      pending = null;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
