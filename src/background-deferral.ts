const BLOCKING_BACKGROUND_KINDS = new Set([
  'subagent',
  'image',
  'video',
  'codemode',
]);

/**
 * Stable identities for background jobs (`subagent`, `image`, `video`,
 * `codemode`) that block an idle turn. Per-job identifiers (`childSessionID`,
 * `jobID`, `id`, `path`) distinguish concurrent jobs; using these keys lets a
 * later idle establish that the same job set has cleared.
 */
export function blockingBackgroundJobKeys(
  background: unknown,
  sessionID: string,
): string[] {
  if (!Array.isArray(background)) return [];
  const keys: string[] = [];
  for (const entry of background) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as {
      kind?: unknown;
      sessionID?: unknown;
      status?: unknown;
      childSessionID?: unknown;
      jobID?: unknown;
      id?: unknown;
      path?: unknown;
    };
    if (
      typeof item.kind !== 'string' ||
      !BLOCKING_BACKGROUND_KINDS.has(item.kind)
    )
      continue;
    if (item.sessionID !== undefined && item.sessionID !== sessionID) continue;
    if (item.status !== undefined && item.status !== 'running') continue;
    const identity =
      typeof item.childSessionID === 'string' && item.childSessionID.length > 0
        ? item.childSessionID
        : typeof item.jobID === 'string' && item.jobID.length > 0
          ? item.jobID
          : typeof item.id === 'string' && item.id.length > 0
            ? item.id
            : typeof item.path === 'string' && item.path.length > 0
              ? item.path
              : sessionID;
    keys.push(`${item.kind}:${identity}`);
  }
  return keys;
}

/**
 * Returns true if `experimental.idle` reports any running non-shell background
 * job (`subagent`, `image`, `video`, `codemode`) scoped to `sessionID`.
 * Shell background jobs do not block idle.
 */
export function hasBlockingBackgroundJobs(
  background: unknown,
  sessionID: string,
): boolean {
  return blockingBackgroundJobKeys(background, sessionID).length > 0;
}

/** A wait shared by the native idle hook and fallback poller. */
export interface BackgroundDeferral {
  jobKeys: string[];
  since: number;
  nextRecheckAt: number;
  extensions: number;
  /**
   * First-observed timestamp per job key. The escalation clock is the oldest
   * surviving job's age, so a job that spawns into an overlapping set starts
   * its own clock instead of inheriting the episode start. A key that
   * disappears and later returns is observed as new (its prior entry is gone).
   * Every writer must preserve it: re-dating a surviving key restarts the
   * 15-minute bound.
   */
  jobSince: Record<string, number>;
  /** Latest completed execution per child. -1 means none reported yet. */
  subagentIdle?: Record<string, number>;
}

/** Absolute bound for one overlapping set of unreported background jobs. */
export const MAX_BACKGROUND_WAIT_MS = 15 * 60_000;

/**
 * Computes the next deferral record for a blocked idle. Only an authoritative
 * empty-background idle (or bounded escalation) removes a deferral. The
 * escalation clock is the age of the oldest still-running job observed so far:
 * each key's first sighting is recorded in `jobSince`, so a job that spawns
 * into an overlapping set starts its own clock rather than inheriting the
 * episode start. The episode ends only when every previously observed job has
 * disappeared (full turnover — healthy progress); while any original job
 * survives, its age still counts, so a stuck job cannot hide behind siblings
 * completing around it. Only the capped `nextRecheckAt` moves otherwise.
 */
export function nextDeferralOnBlockedIdle(args: {
  jobKeys: string[];
  existing: BackgroundDeferral | undefined;
  now: number;
  recheckDelayMs?: number;
}): BackgroundDeferral {
  const {jobKeys, existing, now} = args;
  const recheckDelayMs = args.recheckDelayMs ?? 30_000;
  const current = new Set(jobKeys);
  const priorSince = existing?.jobSince ?? {};
  const turnedOver =
    existing !== undefined &&
    existing.jobKeys.length > 0 &&
    current.size > 0 &&
    existing.jobKeys.every(key => !current.has(key));
  // Carry over the first-seen time of every surviving job; new keys start now.
  // On full turnover every prior key is gone, so every current key is new and
  // the episode restarts at `now`.
  const jobSince: Record<string, number> = {};
  const subagentIdle: Record<string, number> = {};
  for (const key of jobKeys) {
    // A surviving key with no per-job record (a legacy or extension-written
    // record) falls back to the episode start rather than re-dating to `now`.
    const firstSeen =
      priorSince[key] ??
      (existing?.jobKeys.includes(key) ? existing.since : now);
    jobSince[key] = turnedOver ? now : firstSeen;
    const idle = existing?.subagentIdle?.[key];
    if (idle !== undefined && existing?.jobKeys.includes(key))
      subagentIdle[key] = idle;
  }
  const since =
    jobKeys.length === 0 ? now : Math.min(...Object.values(jobSince));
  return {
    jobKeys,
    since,
    jobSince,
    ...(Object.keys(subagentIdle).length ? {subagentIdle} : {}),
    nextRecheckAt: Math.min(
      now + recheckDelayMs,
      since + MAX_BACKGROUND_WAIT_MS,
    ),
    extensions: turnedOver ? 0 : (existing?.extensions ?? 0),
  };
}

/** Stop reason recorded when bounded background-wait escalation pauses a goal. */
export const BACKGROUND_PAUSE_STOP_REASON = 'background completion unreported';
