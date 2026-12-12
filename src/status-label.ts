import {BACKGROUND_PAUSE_STOP_REASON} from './background-deferral.ts';

// Persisted by earlier versions. No current event resumes this pause.
export const USER_INTERVENTION_STOP_REASON = 'user intervention';

// Explicit resume resets the turn window. These waits preserve it.
const automaticWaits = new Map([
  [
    'recovery',
    {
      tag: 'paused: awaiting idle',
      detail:
        'Restart recovery continues automatically when the session becomes idle.',
    },
  ],
  [
    'queued',
    {
      tag: 'paused: queued',
      detail:
        'This goal starts automatically when earlier goals finish in order. If no earlier step remains, resume this goal manually.',
    },
  ],
  [
    BACKGROUND_PAUSE_STOP_REASON,
    {
      tag: 'paused: awaiting background completion',
      detail:
        'The goal continues automatically at idle when no blocking jobs remain. On 2.x, a new primary turn also resumes it.',
    },
  ],
]);

export const SELF_RESOLVING_STOP_REASONS: ReadonlySet<string> = new Set(
  automaticWaits.keys(),
);

export function isSelfResolvingStop(
  status: string,
  stopReason: string | undefined,
): boolean {
  return status === 'paused' && automaticWaits.has(stopReason ?? '');
}

export function statusTag(status: string, stopReason?: string): string {
  return status === 'paused'
    ? (automaticWaits.get(stopReason ?? '')?.tag ?? status)
    : status;
}

export function stopReasonLabel(
  stopReason: string,
  commandName: string | null = 'goal',
  status = 'paused',
): string {
  if (status !== 'paused') return stopReason;
  if (stopReason === 'max context tokens reached')
    return 'max context tokens reached (use a higher limit on a new goal or start a new session)';
  if (stopReason === USER_INTERVENTION_STOP_REASON)
    return commandName
      ? `paused by an earlier message; run /${commandName} resume`
      : 'paused by an earlier message';
  return automaticWaits.get(stopReason)?.detail ?? stopReason;
}
