// Turns a goal's state into a human-readable label.
//
// A `paused` goal can be halted by a brake, stalled by absent progress, or
// paused by an explicit stop directive. Distinguishing these states prevents
// ambiguous "paused" displays.

/**
 * Legacy stop reason: a goal persisted as paused for `user intervention` before
 * the old pause-on-message behavior was removed. Ordinary human messages no
 * longer pause a goal (the idle path holds the continuation instead), so
 * nothing writes this reason any more. It is kept readable so an
 * already-stuck goal is shown and can be resumed explicitly via `/goal resume`,
 * rather than silently re-driven.
 */
export const USER_INTERVENTION_STOP_REASON = 'user intervention';

/**
 * Stops that the plugin resolves automatically.
 *
 * A goal in one of these states resumes on its own; running `/goal resume`
 * manually would inadvertently reset the goal's turn count to zero.
 *
 * - "recovery": re-armed on the first idle after hydration
 * - "queued": ordered sequence position; started via auto-promote
 *
 * Legacy "user intervention" is deliberately absent: ordinary messages no longer
 * pause a goal, so a paused one is stale state that requires `/goal resume`.
 *
 * Located here because `status-label.ts` is a leaf module shared between the
 * server and TUI, ensuring both sides stay synchronized without duplicate lists.
 */
export const SELF_RESOLVING_STOP_REASONS: ReadonlySet<string> = new Set([
  'recovery',
  'queued',
]);

/**
 * Whether this stopped goal will resume without user intervention.
 *
 * Only applies when `status === "paused"`; "recovery" and "queued" re-arm on
 * idle or promotion.
 */
export function isSelfResolvingStop(
  status: string,
  stopReason: string | undefined,
): boolean {
  if (status !== 'paused') return false;
  return SELF_RESOLVING_STOP_REASONS.has(stopReason ?? '');
}

/**
 * Short status tag for list rows. The tag is simply the goal's status.
 */
export function statusTag(status: string, _stopReason?: string): string {
  return status;
}

/**
 * Detailed stop reason label for detail cards explaining current state and next step.
 *
 * The legacy `user intervention` token is translated to plain words so it never
 * reaches a reader raw; it now denotes an ordinary pause that requires
 * `/goal resume`. Every other reason passes through unchanged.
 */
export function stopReasonLabel(stopReason: string): string {
  if (stopReason === USER_INTERVENTION_STOP_REASON) {
    return 'paused by an earlier message; run /goal resume';
  }
  return stopReason;
}
