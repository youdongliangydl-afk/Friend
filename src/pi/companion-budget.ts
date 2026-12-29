// Calendar boundaries use the Mac's local clock, including DST and the December rollover.
export function budgetResetAt(now: number) {
  const at = new Date(now);
  return new Date(at.getFullYear(), at.getMonth() + 1, 1).getTime();
}

export function remainingTokens(limit: number | undefined, { used, reserved = 0 }: { used: number; reserved?: number }) {
  return limit === undefined ? Infinity : Math.max(0, limit - used - reserved);
}

// Budget an attempt before contacting the model. Urgency, an explicit focus and relevance
// to current work raise the score. The time left in the month sets the ordinary pace.
// This is a per-scan workload bound, never a daily cap. Unused tokens remain available.
export function proactivePlan(now: number, remaining: number, score = 0) {
  const reset = budgetResetAt(now);
  const days = Math.max(1, (reset - now) / 86_400_000);
  const supply = remaining === Infinity ? 1 : Math.min(4, remaining / (days * 64_000));
  const relevance = Math.min(1, Math.max(0, score) / 100);
  const minutes = Math.round(90 / (1 + 2 * supply + 3 * relevance));
  return {
    nextScan: remaining === 0 ? reset : Math.min(reset, now + minutes * 60_000),
    batch: Math.ceil(1 + supply + relevance),
    estimate: Math.min(remaining, remaining === Infinity ? 64_000 :
      Math.round(16_000 + 48_000 * Math.min(1, supply / 4 + relevance))),
  };
}

// Compose the integer directly. Reject fractions of a token and unsafe inputs rather
// than rounding an invalid amount up, or implicitly removing a limit on empty input.
export function parseMillions(value: string): number | undefined {
  const parts = /^(\d*)(?:\.(\d{0,6}))?$/.exec(value);
  if (!parts || !(parts[1] || parts[2])) return;
  const amount = Number(parts[1] + (parts[2] ?? '').padEnd(6, '0'));
  if (Number.isSafeInteger(amount)) return amount;
}

export function millions(tokens: number) {
  const amount = String(tokens).padStart(7, '0');
  const digits = amount.slice(-6).replace(/0+$/, '');
  return amount.slice(0, -6) + (digits ? '.' + digits : '');
}
