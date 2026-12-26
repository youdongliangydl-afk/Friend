/** A read-only projection, never an approval, a retry allowance or a delivery verdict. */
const reviewStates = ['checking', 'waiting', 'blocked', 'completed', 'ended', 'invalid'] as const;
const reviewReasons = [
  'transport',
  'receipt',
  'configuration',
  'budget',
  'expired',
  'changed',
  'authority',
  'uncertain',
  'paused',
  'stopped',
  'restart',
  'manual',
] as const;

export type ReviewProgressReason = (typeof reviewReasons)[number];
export interface ReviewProgress {
  state: (typeof reviewStates)[number];
  reason?: ReviewProgressReason;
  finished: number;
  total: number;
  autoUsed: number;
  autoLimit?: number;
  deadline?: number;
  requests: number;
  transportRetries: number;
  knownTokens: number;
  missingUsage: number;
  elapsedMs: number;
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Whitelist the projection on both sides of the board bridge. No paths, raw errors or identifiers. */
export function parseReviewProgress(raw: unknown): ReviewProgress | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const {
    state,
    reason,
    finished,
    total,
    autoUsed,
    autoLimit,
    deadline,
    requests,
    transportRetries,
    knownTokens,
    missingUsage,
    elapsedMs,
  } = raw as Partial<ReviewProgress>;
  if (
    !state ||
    !reviewStates.includes(state) ||
    !count(finished) ||
    !count(total) ||
    finished > total ||
    !count(autoUsed) ||
    !count(requests) ||
    !count(transportRetries) ||
    !count(knownTokens) ||
    !count(missingUsage) ||
    typeof elapsedMs !== 'number' ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0
  )
    return;
  return {
    state,
    finished,
    total,
    autoUsed,
    requests,
    transportRetries,
    knownTokens,
    missingUsage,
    elapsedMs,
    ...(reason && reviewReasons.includes(reason) && { reason }),
    ...(count(autoLimit) && { autoLimit }),
    ...(count(deadline) && deadline > 0 && deadline <= 8.64e15 && { deadline }),
  };
}
