/** A percentage of the primary context window, independent of the summary model. */
export type CompactionThreshold = 'auto' | number;

export function isCompactionThreshold(value: unknown): value is CompactionThreshold {
  return value === 'auto' || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100);
}

export function compactionTiming(contextWindow: number, maxTokens: number, threshold: CompactionThreshold = 'auto') {
  const reserveTokens = Math.min(maxTokens, 16384);
  const keepRecentTokens = Math.min(Math.floor((contextWindow - maxTokens) / 3), 20000);
  if (threshold === 'auto' || !isCompactionThreshold(threshold)) return { reserveTokens, keepRecentTokens };
  // Pi checks used > window - reserve. Trigger at the first whole token reaching
  // the percentage and never eat into the model's normal output reserve.
  const trigger = Math.ceil(contextWindow * threshold / 100);
  return {
    reserveTokens: Math.max(reserveTokens, contextWindow - trigger + 1),
    // Keep at most a fifth of the requested budget as recent original text.
    // This preserves the former 15% tail when migrating the 75% early option.
    keepRecentTokens: Math.min(keepRecentTokens, Math.floor(contextWindow * threshold / 500)),
  };
}
