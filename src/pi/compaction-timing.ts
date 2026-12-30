/** Pi compares used > window - reserve. Include the first whole token at 80%. */
export function compactionTiming(contextWindow: number, maxTokens: number) {
  const trigger = Math.ceil(contextWindow * 4 / 5);
  return {
    reserveTokens: contextWindow - trigger + 1,
    keepRecentTokens: Math.min(Math.floor((contextWindow - maxTokens) / 3), Math.floor(contextWindow * 4 / 25), 20000),
  };
}
