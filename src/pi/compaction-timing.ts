/** Automatic compaction thresholds for a model, independent of the selected summary model. */
export function compactionTiming(contextWindow: number, maxTokens: number, earlyAutoCompaction = false) {
  const reserveTokens = Math.min(maxTokens, 16384);
  const keepRecentTokens = Math.min(Math.floor((contextWindow - maxTokens) / 3), 20000);
  return {
    // The early option raises the reserve so compaction starts around 75% of the window.
    // It also trims recent context; otherwise a large summary could leave the next
    // request above the new threshold and trigger compaction again immediately.
    reserveTokens: earlyAutoCompaction
      ? Math.max(reserveTokens, Math.floor(contextWindow * 0.25))
      : reserveTokens,
    keepRecentTokens: earlyAutoCompaction
      ? Math.min(keepRecentTokens, Math.floor(contextWindow * 0.15))
      : keepRecentTokens,
  };
}
