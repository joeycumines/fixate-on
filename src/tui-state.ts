/**
 * Cross-plugin state synchronization engine for the TUI companion.
 *
 * Responsibilities:
 * - TUI snapshot projection of a `GoalState`
 * - Event payload contract and wire validation
 * - In-process `TuiStateStore` (subscriber registry and current state)
 * - `GoalBroadcaster` (server adapter publishing transitions and lifecycle events)
 * - Buffering transport for host environments where tool metadata carries events
 *
 * Architecture and design invariants:
 * - Shared snapshot-detail validation imports types only from `goal-types.ts`,
 *   keeping the TUI state graph independent of plugin, hooks, and persistence.
 * - Transport abstraction: The broadcaster publishes via a generic `publish` callback,
 *   decoupling state updates from host-specific IPC or toast APIs.
 * - Monotonic revisions: The store drops stale revisions for existing goals, ensuring
 *   out-of-order event delivery cannot corrupt client state.
 * - Immutability: Snapshots are deeply frozen before emission and storage to prevent
 *   display surfaces from mutating shared state.
 */

import type {
  ClaimRecord,
  CommitTransition,
  GoalProposal,
  GoalState,
  GoalStatus,
} from './state-machine.ts';
import {contextTokens, type UsageSnapshot} from './accounting.ts';
import {
  copyClaimRecord,
  copyGoalProposal,
  isNonNegativeFinite,
  parseTuiSnapshotDetails,
} from './tui-snapshot-details.ts';

/**
 * Event title marker stamped on published TUI events. The TUI companion filters
 * incoming host events by this marker to separate goal events from general host toast traffic.
 */
export const GOAL_TUI_EVENT_TITLE = 'fixate-on';

/**
 * Valid GoalStatus values used for payload validation. Malformed or unrecognized
 * status strings are rejected at the transport boundary.
 */
export const VALID_GOAL_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'paused',
  'blocked',
  'budgetLimited',
  'finalizing',
  'complete',
]);

export type GoalTuiEventKind = 'create' | 'transition' | 'usage' | 'remove';

/**
 * Frozen, serializable projection of a `GoalState` for consumption by the TUI layer.
 * Contains rendering state and claim provenance, omitting internal bookkeeping and pending intents.
 */
export interface GoalTuiSnapshot {
  readonly goalId: string;
  readonly sessionID: string;
  readonly condition: string;
  readonly artifactPointers?: ReadonlyArray<string>;
  readonly pendingProposal?: Readonly<GoalProposal> | null;
  readonly claims?: ReadonlyArray<Readonly<ClaimRecord>>;
  readonly lastClaim?: Readonly<ClaimRecord> | null;
  readonly status: GoalStatus;
  readonly revision: number;
  readonly turnCount: number;
  readonly totalTokens: number;
  readonly maxTokens: number;
  readonly maxTurns: number;
  readonly tokenBudget: number | null;
  readonly usage: Readonly<UsageSnapshot>;
  readonly stopReason: string;
  readonly blockedReason: string;
  /**
   * Timestamp (epoch ms) when the elapsed-time clock was paused; 0 while it runs.
   * Used to exclude paused intervals from elapsed run time.
   */
  readonly pausedAt: number;
  /**
   * Timestamp (epoch ms) when the current stop state was applied; 0 when not stopped.
   * Renewed on each stop, while `pausedAt` is set once per paused interval.
   */
  readonly stoppedAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly finishedAt: number | null;
  readonly lastCheckpoint: Readonly<{
    summary: string;
    timestamp: number;
  }> | null;
  readonly history: ReadonlyArray<
    Readonly<{type: string; detail: string; timestamp: number}>
  >;
  /**
   * Origin of the snapshot:
   * - "live": Dispatched during the active session.
   * - "disk": Rehydrated from disk persistence (may originate from a pre-restart session).
   */
  readonly origin?: 'live' | 'disk';
}

/**
 * Projects a `GoalState` into a deeply frozen, immutable `GoalTuiSnapshot`.
 */
export function serializeGoalForTui(
  state: Readonly<GoalState>,
): GoalTuiSnapshot {
  const snapshot: GoalTuiSnapshot = {
    goalId: state.goalId,
    sessionID: state.sessionID,
    condition: state.condition,
    artifactPointers: state.artifactPointers ? [...state.artifactPointers] : [],
    pendingProposal: state.pendingProposal
      ? copyGoalProposal(state.pendingProposal)
      : null,
    claims: state.claims ? state.claims.map(copyClaimRecord) : [],
    lastClaim: state.lastClaim ? copyClaimRecord(state.lastClaim) : null,
    status: state.status,
    revision: state.revision,
    turnCount: state.turnCount,
    totalTokens: contextTokens(state),
    maxTokens: state.maxTokens,
    maxTurns: state.maxTurns,
    tokenBudget: state.tokenBudget,
    usage: {
      input: state.usage.input,
      output: state.usage.output,
      reasoning: state.usage.reasoning,
      cacheRead: state.usage.cacheRead,
      cacheWrite: state.usage.cacheWrite,
      cost: state.usage.cost,
      costKnown: state.usage.costKnown,
    },
    stopReason: state.stopReason,
    blockedReason: state.blockedReason,
    pausedAt: state.pausedAt,
    stoppedAt: state.stoppedAt,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    finishedAt: state.finishedAt,
    lastCheckpoint: state.lastCheckpoint
      ? {
          summary: state.lastCheckpoint.summary,
          timestamp: state.lastCheckpoint.timestamp,
        }
      : null,
    // History is mutable and length-capped; reference plus length cannot
    // establish freshness once an append evicts the oldest entry.
    history: state.history.map(entry => ({
      type: entry.type,
      detail: entry.detail,
      timestamp: entry.timestamp,
    })),
  };
  return deepFreeze(snapshot);
}

/**
 * Event payload exchanged between the server broadcaster and TUI state stores.
 */
export interface GoalTuiEvent {
  readonly kind: GoalTuiEventKind;
  readonly sessionID: string;
  readonly timestamp: number;
  /** Included for create, transition, and usage events. */
  readonly snapshot?: GoalTuiSnapshot;
  /** Included only for transition events. */
  readonly transition?: Readonly<CommitTransition>;
  /**
   * The status preceding this transition. Differentiates state entry from
   * continuation churn within the same status.
   */
  readonly previousStatus?: GoalStatus;
  /** Included only for remove events. */
  readonly goalId?: string;
}

/**
 * Parses and validates a JSON string into a `GoalTuiEvent`. Accepts either the raw
 * event payload or an envelope formatted as `{ title: GOAL_TUI_EVENT_TITLE, payload: ... }`.
 * Returns null if parsing fails or fields are invalid.
 */
export function parseTuiSyncEvent(raw: string): GoalTuiEvent | null {
  if (!raw || typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return validateTuiEvent(parsed);
}

function validateTuiEvent(value: unknown): GoalTuiEvent | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;

  if (
    obj.title === GOAL_TUI_EVENT_TITLE &&
    obj.payload &&
    typeof obj.payload === 'object'
  ) {
    return validateTuiEvent(obj.payload);
  }

  const kind = obj.kind;
  if (
    kind !== 'create' &&
    kind !== 'transition' &&
    kind !== 'usage' &&
    kind !== 'remove'
  ) {
    return null;
  }
  const sessionID = obj.sessionID;
  if (typeof sessionID !== 'string' || sessionID.length === 0) return null;
  const timestamp = obj.timestamp;
  if (!isNonNegativeFinite(timestamp)) return null;

  if (kind === 'remove') {
    const goalId = obj.goalId;
    if (typeof goalId !== 'string' || goalId.length === 0) return null;
    return {kind, sessionID, timestamp, goalId};
  }

  const snapshot = validateSnapshot(obj.snapshot);
  if (!snapshot) return null;

  // Invariant: The envelope sessionID and snapshot sessionID must match to prevent
  // misrouted events from corrupting the session store index.
  if (snapshot.sessionID !== sessionID) return null;

  const previousStatus = obj.previousStatus;
  if (
    previousStatus !== undefined &&
    (typeof previousStatus !== 'string' ||
      !VALID_GOAL_STATUSES.has(previousStatus))
  )
    return null;
  const prior =
    previousStatus === undefined
      ? {}
      : {previousStatus: previousStatus as GoalStatus};

  if (kind === 'transition') {
    const transition = validateTransition(obj.transition);
    if (!transition) return null;
    return {kind, sessionID, timestamp, snapshot, transition, ...prior};
  }

  return {kind, sessionID, timestamp, snapshot, ...prior};
}

function validateSnapshot(value: unknown): GoalTuiSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const s = value as Record<string, unknown>;
  if (
    typeof s.goalId !== 'string' ||
    s.goalId.length === 0 ||
    typeof s.sessionID !== 'string' ||
    s.sessionID.length === 0 ||
    typeof s.condition !== 'string' ||
    typeof s.status !== 'string' ||
    !VALID_GOAL_STATUSES.has(s.status) ||
    !isNonNegativeFinite(s.revision) ||
    !isNonNegativeFinite(s.turnCount) ||
    !isNonNegativeFinite(s.totalTokens) ||
    !isNonNegativeFinite(s.maxTokens) ||
    !isNonNegativeFinite(s.maxTurns) ||
    (s.tokenBudget !== null && !isNonNegativeFinite(s.tokenBudget)) ||
    typeof s.stopReason !== 'string' ||
    !isNonNegativeFinite(s.pausedAt) ||
    !isNonNegativeFinite(s.stoppedAt) ||
    typeof s.blockedReason !== 'string' ||
    !isNonNegativeFinite(s.createdAt) ||
    !isNonNegativeFinite(s.updatedAt)
  ) {
    return null;
  }
  if (s.finishedAt !== null && !isNonNegativeFinite(s.finishedAt)) return null;
  const usage = validateUsage(s.usage);
  if (!usage) return null;
  const history = validateHistory(s.history);
  if (history === null) return null;

  const checkpoint = validateCheckpoint(s.lastCheckpoint);
  if (checkpoint === INVALID_CHECKPOINT) return null;

  const details = parseTuiSnapshotDetails(s);
  if (details === null) return null;

  const snapshot: GoalTuiSnapshot = {
    ...details,
    goalId: s.goalId,
    sessionID: s.sessionID,
    condition: s.condition,
    status: s.status as GoalStatus,
    revision: s.revision,
    turnCount: s.turnCount,
    totalTokens: s.totalTokens,
    maxTokens: s.maxTokens,
    maxTurns: s.maxTurns,
    tokenBudget: s.tokenBudget === null ? null : (s.tokenBudget as number),
    usage,
    stopReason: s.stopReason,
    blockedReason: s.blockedReason,
    pausedAt: s.pausedAt,
    stoppedAt: s.stoppedAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    finishedAt: s.finishedAt === null ? null : (s.finishedAt as number),
    lastCheckpoint: checkpoint,
    history,
  };
  return deepFreeze(snapshot);
}

function validateUsage(value: unknown): UsageSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const u = value as Record<string, unknown>;
  if (
    !isNonNegativeFinite(u.input) ||
    !isNonNegativeFinite(u.output) ||
    !isNonNegativeFinite(u.reasoning) ||
    !isNonNegativeFinite(u.cacheRead) ||
    !isNonNegativeFinite(u.cacheWrite) ||
    !isNonNegativeFinite(u.cost) ||
    typeof u.costKnown !== 'boolean'
  ) {
    return null;
  }
  return {
    input: u.input,
    output: u.output,
    reasoning: u.reasoning,
    cacheRead: u.cacheRead,
    cacheWrite: u.cacheWrite,
    cost: u.cost,
    costKnown: u.costKnown,
  };
}

function validateHistory(value: unknown): ReadonlyArray<
  Readonly<{
    type: string;
    detail: string;
    timestamp: number;
  }>
> | null {
  if (!Array.isArray(value)) return null;
  const result: Array<
    Readonly<{type: string; detail: string; timestamp: number}>
  > = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return null;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.type !== 'string' ||
      typeof e.detail !== 'string' ||
      !isNonNegativeFinite(e.timestamp)
    ) {
      return null;
    }
    result.push({type: e.type, detail: e.detail, timestamp: e.timestamp});
  }
  return result;
}

/** Sentinel indicating a present but malformed checkpoint. */
const INVALID_CHECKPOINT: Readonly<{summary: string; timestamp: number}> =
  Object.freeze({summary: '', timestamp: -1});

function validateCheckpoint(value: unknown):
  | Readonly<{
      summary: string;
      timestamp: number;
    }>
  | null
  | typeof INVALID_CHECKPOINT {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return INVALID_CHECKPOINT;
  const c = value as Record<string, unknown>;
  if (typeof c.summary !== 'string' || !isNonNegativeFinite(c.timestamp))
    return INVALID_CHECKPOINT;
  return {summary: c.summary, timestamp: c.timestamp};
}

function validateTransition(value: unknown): Readonly<CommitTransition> | null {
  if (!value || typeof value !== 'object') return null;
  const t = value as Record<string, unknown>;
  if (
    typeof t.source !== 'string' ||
    typeof t.from !== 'string' ||
    !VALID_GOAL_STATUSES.has(t.from) ||
    typeof t.to !== 'string' ||
    !VALID_GOAL_STATUSES.has(t.to) ||
    typeof t.detail !== 'string'
  ) {
    return null;
  }
  // Unknown transition sources are preserved for forward compatibility across companion versions.
  return {
    source: t.source as CommitTransition['source'],
    from: t.from as GoalStatus,
    to: t.to as GoalStatus,
    detail: t.detail,
  };
}

type TuiSubscriber = (event: GoalTuiEvent) => void;

/**
 * In-process state cache for the TUI companion.
 *
 * Maintains the latest snapshot per goal indexed by session and goalId.
 * Enforces revision monotonicity: incoming events with an older revision
 * than the stored snapshot are ignored to prevent out-of-order race conditions.
 */
export interface TuiStateStore {
  applyEvent(event: GoalTuiEvent): void;
  getSnapshots(sessionID: string): GoalTuiSnapshot[];
  getAllSnapshots(): GoalTuiSnapshot[];
  getSnapshot(sessionID: string, goalId: string): GoalTuiSnapshot | undefined;
  getFocused(sessionID: string): GoalTuiSnapshot | undefined;
  setFocused(sessionID: string, goalId: string | null): void;
  restoreOrder(snapshots: readonly GoalTuiSnapshot[]): void;
  subscribe(fn: TuiSubscriber): () => void;
  clear(): void;
}

interface SessionStore {
  goals: Map<string, GoalTuiSnapshot>;
  focusedId: string | null;
  order: string[];
}

function createSessionStore(): SessionStore {
  return {goals: new Map(), focusedId: null, order: []};
}

export function createTuiStateStore(): TuiStateStore {
  const sessions = new Map<string, SessionStore>();
  const subscribers = new Set<TuiSubscriber>();

  function getOrCreateSession(sessionID: string): SessionStore {
    let s = sessions.get(sessionID);
    if (!s) {
      s = createSessionStore();
      sessions.set(sessionID, s);
    }
    return s;
  }

  function notify(event: GoalTuiEvent): void {
    for (const sub of subscribers) {
      try {
        sub(event);
      } catch {
        // Isolate subscriber errors to prevent listener chain interruption.
      }
    }
  }

  function applyEvent(event: GoalTuiEvent): void {
    if (event.kind === 'remove') {
      const session = sessions.get(event.sessionID);
      if (session && event.goalId) {
        session.goals.delete(event.goalId);
        session.order = session.order.filter(id => id !== event.goalId);
        if (session.focusedId === event.goalId) {
          session.focusedId = session.order[session.order.length - 1] ?? null;
        }
      }
      notify(event);
      return;
    }

    if (!event.snapshot) return;
    const snapshot = deepFreeze(event.snapshot);
    const session = getOrCreateSession(event.sessionID);

    const existing = session.goals.get(snapshot.goalId);
    if (existing && snapshot.revision < existing.revision) {
      return;
    }

    if (!existing) {
      session.order.push(snapshot.goalId);
    }
    session.goals.set(snapshot.goalId, snapshot);
    session.focusedId = snapshot.goalId;
    notify(event);
  }

  function getSnapshots(sessionID: string): GoalTuiSnapshot[] {
    const session = sessions.get(sessionID);
    if (!session) return [];
    return session.order
      .map(id => session.goals.get(id))
      .filter((s): s is GoalTuiSnapshot => !!s);
  }

  function getAllSnapshots(): GoalTuiSnapshot[] {
    const all: GoalTuiSnapshot[] = [];
    for (const session of sessions.values()) {
      for (const id of session.order) {
        const snap = session.goals.get(id);
        if (snap) all.push(snap);
      }
    }
    return all;
  }

  function getSnapshot(
    sessionID: string,
    goalId: string,
  ): GoalTuiSnapshot | undefined {
    const session = sessions.get(sessionID);
    if (!session) return undefined;
    return session.goals.get(goalId);
  }

  function getFocused(sessionID: string): GoalTuiSnapshot | undefined {
    const session = sessions.get(sessionID);
    if (!session || !session.focusedId) return undefined;
    return session.goals.get(session.focusedId);
  }

  // A replacement gets a new ID in the same numbered slot. Follow the
  // saved order and keep entries that have only arrived via live delivery.
  function restoreOrder(snapshots: readonly GoalTuiSnapshot[]): void {
    const saved = new Map<string, Map<string, number>>();
    for (const {sessionID, goalId} of snapshots) {
      if (!sessions.get(sessionID)?.goals.has(goalId)) continue;
      let ids = saved.get(sessionID);
      if (!ids) saved.set(sessionID, (ids = new Map()));
      if (!ids.has(goalId)) ids.set(goalId, ids.size);
    }
    for (const [sessionID, ids] of saved) {
      const session = sessions.get(sessionID);
      if (!session) continue;
      const persisted = [...ids.keys()];
      const order: string[] = [];
      let next = 0;
      // Insert any missing predecessors before each known card. Live-only
      // cards keep their place relative to the entries already in order.
      for (const id of session.order) {
        const index = ids.get(id);
        if (index === undefined) order.push(id);
        else while (next <= index) order.push(persisted[next++]);
      }
      if (order.every((id, index) => id === session.order[index])) continue;
      session.order = order;
      notifyView(
        sessionID,
        getFocused(sessionID) ?? session.goals.get(order[0])!,
      );
    }
  }

  function setFocused(sessionID: string, goalId: string | null): void {
    const session = sessions.get(sessionID);
    if (!session) return;
    if (goalId === null) {
      if (session.focusedId === null) return;
      session.focusedId = null;
      return;
    }
    if (!session.goals.has(goalId) || session.focusedId === goalId) return;
    session.focusedId = goalId;
    notifyView(sessionID, session.goals.get(goalId)!);
  }

  function notifyView(sessionID: string, snapshot: GoalTuiSnapshot): void {
    notify({
      kind: 'usage',
      sessionID,
      goalId: snapshot.goalId,
      snapshot,
      timestamp: Date.now(),
    });
  }

  function subscribe(fn: TuiSubscriber): () => void {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  }

  function clear(): void {
    sessions.clear();
    subscribers.clear();
  }

  return {
    applyEvent,
    getSnapshots,
    getAllSnapshots,
    getSnapshot,
    getFocused,
    setFocused,
    restoreOrder,
    subscribe,
    clear,
  };
}

/**
 * Transport callback invoked by the broadcaster to send events to the client.
 */
export type GoalTuiPublishFn = (
  sessionID: string,
  event: GoalTuiEvent,
) => Promise<void> | void;

/**
 * Server-side adapter bridging state machine commits to the TUI event channel.
 */
export interface GoalBroadcaster {
  onCommit: (
    snapshot: Readonly<GoalState>,
    transition: CommitTransition,
  ) => Promise<void>;
  emitCreate: (snapshot: Readonly<GoalState>) => Promise<void>;
  emitRemove: (sessionID: string, goalId: string) => Promise<void>;
  emitUsage: (snapshot: Readonly<GoalState>) => Promise<void>;
}

export function createGoalBroadcaster(config: {
  publish: GoalTuiPublishFn;
  /**
   * Invoked when broadcast transmission fails. Failures are caught to protect
   * state machine execution, but this callback allows logging delivery failures
   * (such as dropped removals). Must never throw.
   */
  onDeliveryFailure?: (info: {
    kind: GoalTuiEventKind;
    sessionID: string;
    goalId?: string;
    error: unknown;
  }) => void;
}): GoalBroadcaster {
  const {publish, onDeliveryFailure} = config;

  async function emit(
    snapshot: Readonly<GoalState>,
    kind: GoalTuiEventKind,
    transition?: CommitTransition,
  ): Promise<void> {
    const event: GoalTuiEvent = {
      kind,
      sessionID: snapshot.sessionID,
      timestamp: Date.now(),
      snapshot: serializeGoalForTui(snapshot),
      ...(transition ? {transition, previousStatus: transition.from} : {}),
    };
    try {
      await publish(snapshot.sessionID, event);
    } catch (error) {
      try {
        onDeliveryFailure?.({
          kind,
          sessionID: snapshot.sessionID,
          goalId: snapshot.goalId,
          error,
        });
      } catch {
        // Prevent telemetry errors from disrupting caller flow.
      }
    }
  }

  return {
    onCommit: async (snapshot, transition) => {
      await emit(snapshot, 'transition', transition);
    },
    emitCreate: async snapshot => {
      await emit(snapshot, 'create');
    },
    emitRemove: async (sessionID, goalId) => {
      const event: GoalTuiEvent = {
        kind: 'remove',
        sessionID,
        goalId,
        timestamp: Date.now(),
      };
      try {
        await publish(sessionID, event);
      } catch (error) {
        try {
          onDeliveryFailure?.({kind: 'remove', sessionID, goalId, error});
        } catch {
          // Prevent telemetry errors from disrupting caller flow.
        }
      }
    },
    emitUsage: async snapshot => {
      await emit(snapshot, 'usage');
    },
  };
}

/**
 * Maximum events buffered per session before oldest entries are evicted.
 * Bounds memory consumption if high-frequency usage events occur between tool executions.
 */
const BUFFER_MAX_EVENTS = 64;

/**
 * Envelope key used to carry sync events inside `session.tool.success` metadata.
 */
export const GOAL_TUI_METADATA_KEY = 'fixate-on';

/**
 * Buffering transport for host architectures lacking a direct server-to-TUI channel.
 *
 * Events are queued in memory per session and drained into tool execution metadata
 * payloads, propagating to the companion over the standard tool success event stream.
 */
export interface BufferingTransport {
  publish: GoalTuiPublishFn;
  drain: (sessionID: string) => GoalTuiEvent[];
  peek: (sessionID: string) => GoalTuiEvent[];
  clear: () => void;
}

export function createBufferingTransport(): BufferingTransport {
  const buffers = new Map<string, GoalTuiEvent[]>();

  function get(sessionID: string): GoalTuiEvent[] {
    let buf = buffers.get(sessionID);
    if (!buf) {
      buf = [];
      buffers.set(sessionID, buf);
    }
    return buf;
  }

  return {
    publish: (_sessionID, event) => {
      const sessionID = event.sessionID;
      if (!sessionID) return;
      const buf = get(sessionID);
      buf.push(event);
      // When the buffer overflows, evict the oldest entries. The client store's
      // revision monotonicity guard safely handles discarded interim states.
      if (buf.length > BUFFER_MAX_EVENTS) {
        buf.splice(0, buf.length - BUFFER_MAX_EVENTS);
      }
    },
    drain: sessionID => {
      const buf = buffers.get(sessionID);
      if (!buf || buf.length === 0) return [];
      return buf.splice(0, buf.length);
    },
    peek: sessionID => {
      const buf = buffers.get(sessionID);
      return buf ? buf.slice() : [];
    },
    clear: () => {
      buffers.clear();
    },
  };
}

/**
 * Encodes buffered events into a tool result metadata payload.
 * Returns undefined if no events are queued, avoiding extraneous metadata on unmutated runs.
 */
export function encodeGoalToolMetadata(
  events: GoalTuiEvent[],
): Record<string, unknown> | undefined {
  if (!events || events.length === 0) return undefined;
  return {[GOAL_TUI_METADATA_KEY]: {events}};
}

/**
 * Extracts and validates sync events from a tool result metadata payload.
 * Returns null if the metadata is missing, malformed, or contains no valid events.
 */
export function decodeGoalToolMetadata(
  metadata: unknown,
): GoalTuiEvent[] | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const envelope = (metadata as Record<string, unknown>)[GOAL_TUI_METADATA_KEY];
  if (!envelope || typeof envelope !== 'object') return null;
  const events = (envelope as {events?: unknown}).events;
  if (!Array.isArray(events)) return null;

  const valid: GoalTuiEvent[] = [];
  for (const raw of events) {
    const event = validateTuiEvent(raw);
    if (event) valid.push(event);
  }
  return valid.length > 0 ? valid : null;
}

/**
 * Recursively freezes plain objects and arrays to ensure state immutability.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}
