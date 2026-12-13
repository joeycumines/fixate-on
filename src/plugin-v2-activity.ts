import {
  nextDeferralOnBlockedIdle,
  type BackgroundDeferral,
} from './background-deferral.ts';
import {isMissingSessionError} from './session-api.ts';
import type {RuntimeState} from './session-runtime.ts';
import {
  unwrapV2Data,
  type V2SessionDomain,
  type V2SessionOp,
} from './plugin-v2-helpers.ts';

type Guard = () => boolean;
type Observation = {
  controller?: AbortController;
  waiting?: Promise<void>;
  settled?: boolean;
  missing?: unknown;
};

function checkResponse(value: unknown) {
  if (
    value &&
    typeof value === 'object' &&
    'error' in value &&
    value.error != null
  )
    throw value.error;
  return unwrapV2Data(value);
}

const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

async function readTime(get: V2SessionOp, sessionID: string) {
  const row = checkResponse(await get({sessionID})) as {
    id?: unknown;
    time?: {created?: unknown; busy?: unknown; idle?: unknown};
    revert?: unknown;
  } | null;
  if (
    row?.id !== sessionID ||
    !row.time ||
    typeof row.time !== 'object' ||
    Array.isArray(row.time)
  )
    return;
  const {idle, busy} = row.time;
  if (idle !== undefined && !timestamp(idle)) return;
  if (busy !== undefined && !timestamp(busy)) return;
  return {
    idle,
    busy,
    created: row.time.created,
    undoStaged: row.revert != null,
  };
}

/**
 * Native idle runs inside the execution, before session.wait can resolve.
 * Fallbacks instead need the coordinator to have drained its pending wakes.
 * time.busy is absent on early v2 and may tie time.idle in newer projections.
 * A server stopped mid-turn never records that turn's end, so its time.busy
 * stays ahead of time.idle until the session next runs.
 */
export function createV2Activity(
  runtime: RuntimeState,
  get: V2SessionOp | undefined,
  wait?: V2SessionDomain['wait'],
) {
  const observations = new Map<string, Observation>();
  const startedAt = Date.now();
  let disposed = false;
  const owns = (id: string) =>
    !disposed && !runtime.disposed && runtime.canDriveSession?.(id) !== false;
  function clear(id: string) {
    const previous = observations.get(id);
    observations.delete(id);
    previous?.controller?.abort();
  }
  function observe(id: string) {
    clear(id);
    const observed: Observation = {};
    if (owns(id) && runtime.sessionGoals.has(id))
      observations.set(id, observed);
    return () => observations.get(id) === observed && owns(id);
  }

  // Start at most one passive waiter when a fallback actually needs it. A
  // single busy session must never block the poller or event subscription.
  function probe(id: string, observed: Observation) {
    if (!wait || observed.settled || observed.waiting || observed.missing)
      return;
    const controller = new AbortController();
    observed.controller = controller;
    observed.waiting = (async () => {
      try {
        checkResponse(await wait({sessionID: id}, {signal: controller.signal}));
        observed.settled = true;
      } catch (error) {
        if (isMissingSessionError(error, id)) observed.missing = error;
      }
    })().finally(() => {
      observed.waiting = undefined;
      observed.controller = undefined;
    });
  }

  async function prepareSessionIdle(
    id: string,
    purpose?: 'after-execution' | 'retained-kickoff',
  ): Promise<Guard | undefined> {
    if (!owns(id) || !runtime.sessionGoals.has(id)) return;
    if (!observations.has(id)) observe(id);
    const observed = observations.get(id)!;
    const current = () => observations.get(id) === observed && owns(id);
    probe(id, observed);
    const afterExecution = purpose === 'after-execution';
    if (afterExecution) await observed.waiting;
    if (!current()) return;
    if (observed.missing) {
      clear(id);
      throw observed.missing;
    }
    if (wait && !observed.settled) return;
    if (get && (!afterExecution || wait)) {
      try {
        const time = await readTime(get, id);
        if (!time) return;
        // The host keeps input in the inbox without starting a turn until the
        // user restores the undone messages or sends something new.
        if (time.undoStaged) return;
        // This process has drained the session, and the turn began before this
        // plugin did: no execution here can still end it.
        const abandoned =
          observed.settled && time.busy !== undefined && time.busy < startedAt;
        if (abandoned) return current() ? current : undefined;
        if (time.idle === undefined) {
          // A rejected first submission can leave a new session with neither
          // timestamp. Only a drained native waiter can authorize its retry.
          if (
            purpose !== 'retained-kickoff' ||
            !observed.settled ||
            !timestamp(time.created) ||
            time.busy !== undefined
          )
            return;
        } else if (time.busy !== undefined && time.busy > time.idle) return;
      } catch (error) {
        if (current() && isMissingSessionError(error, id)) throw error;
        return;
      }
    }
    return current() ? current : undefined;
  }

  return {
    prepareSessionIdle,
    idle: observe,
    executionStarted: observe,
    async primary(id: string) {
      const current = observe(id);
      if (current()) await runtime.resumeBackgroundPause?.(id, current);
    },
    clear,
    dispose() {
      disposed = true;
      for (const id of observations.keys()) clear(id);
    },
  };
}

/**
 * A child session can run several jobs with the same ID. Only an advancing
 * completion time distinguishes them. Reads never clear the native job set.
 */
export async function refreshV2BackgroundDeferral(
  sessionID: string,
  runtime: RuntimeState,
  get?: V2SessionOp,
): Promise<BackgroundDeferral | undefined> {
  const map = runtime.backgroundDeferrals;
  const observed = map?.get(sessionID);
  const owns = () =>
    !runtime.disposed &&
    runtime.canDriveSession?.(sessionID) !== false &&
    map?.get(sessionID) === observed;
  if (!map || !observed || !owns()) return;
  if (!get) return observed;
  const prefix = 'subagent:';
  const children = [...new Set(observed.jobKeys)].filter(key =>
    key.startsWith(prefix),
  );
  if (!children.length) return observed;
  const readings = await Promise.allSettled(
    children.map(key => readTime(get, key.slice(prefix.length))),
  );
  if (!owns()) return;
  const now = Date.now();
  const jobSince = {...observed.jobSince};
  const subagentIdle = {...observed.subagentIdle};
  let advanced = false;
  for (const [index, reading] of readings.entries()) {
    if (reading.status !== 'fulfilled' || !reading.value) continue;
    const key = children[index];
    const idle = reading.value.idle ?? -1;
    const previous = subagentIdle[key];
    // After a failed first read, an old completion is only a baseline.
    if (idle > (previous ?? jobSince[key] ?? observed.since)) {
      jobSince[key] = now;
      advanced = true;
    }
    subagentIdle[key] = Math.max(previous ?? -1, idle);
  }
  if (!advanced) {
    if (Object.keys(subagentIdle).length) observed.subagentIdle = subagentIdle;
    return observed;
  }
  const refreshed = nextDeferralOnBlockedIdle({
    jobKeys: observed.jobKeys,
    existing: {...observed, jobSince, subagentIdle},
    now,
  });
  map.set(sessionID, refreshed);
  runtime.backgroundBlockedUntil.set(sessionID, refreshed.nextRecheckAt);
  return refreshed;
}
