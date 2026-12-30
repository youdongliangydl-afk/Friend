// Only explicit plan windows are accepted. Token / request rate limits are unrelated.
export type Allowance = { remaining: number | 'unlimited'; resetAt?: number };
export type Balance = { five?: Allowance; week?: Allowance; sampledAt: number };
const percent = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
function time(value: unknown, now: number, maxSeconds: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return;
  const ms = value < 1e11 ? value * 1000 : value;
  return ms > now && ms <= now + (maxSeconds + 120) * 1000 ? ms : undefined;
}
export function miniMaxBalance(rows: unknown, now = Date.now()): Balance {
  const result: Balance = { sampledAt: now };
  const general = Array.isArray(rows) ? rows.filter(row => row?.model_name === 'general') : [];
  if (general.length !== 1) return result;
  const pool = general[0];
  for (const [name, key, end, period] of [['interval','five','end_time',18000], ['weekly','week','weekly_end_time',604800]] as const) {
    const status = pool[`current_${name}_status`];
    const value = pool[`current_${name}_remaining_percent`];
    const resetAt = time(pool[end] ?? pool[`current_${name}_end_time`], now, period);
    if (status === 3) result[key] = { remaining: 'unlimited' };
    else if (status === 2) result[key] = { remaining: 0, resetAt };
    else if ((status === 1 || status === undefined) && percent(value)) result[key] = { remaining: value, resetAt };
  }
  return result;
}
export function chatPlanBalance(headers: Headers, now = Date.now()): Balance | undefined {
  const result: Balance = { sampledAt: now };
  for (const name of ['primary', 'secondary']) {
    const read = (field: string) => headers.get(`x-codex-${name}-${field}`);
    const minutes = read('window-minutes');
    const key = minutes === '300' ? 'five' : minutes === '10080' ? 'week' : undefined;
    const raw = read('used-percent');
    if (!key || !raw || !/^\d+(?:\.\d+)?$/.test(raw) || !percent(Number(raw))) continue;
    if (result[key]) return; // Ambiguous window.
    result[key] = { remaining: 100 - Number(raw), resetAt: time(Number(read('reset-at')), now, Number(minutes) * 60) };
  }
  return result.five || result.week ? result : undefined;
}
export function freshBalance(value?: Balance, now = Date.now()): Balance | undefined {
  if (!value || value.sampledAt > now || now - value.sampledAt >= 300_000) return;
  const fresh = (a?: Allowance) => a && (!a.resetAt || a.resetAt > now) ? a : undefined;
  return { sampledAt: value.sampledAt, five: fresh(value.five), week: fresh(value.week) };
}
