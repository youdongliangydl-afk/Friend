/** Bound automatic quota recovery to an approximately weekly window. */
const maxQuotaDelayMs = 8 * 24 * 60 * 60 * 1_000;

function decimal(value: string | null): number | undefined {
  if (value === null || !/^\d+(?:\.\d+)?$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function httpDate(value: string): number | undefined {
  const parsed = Date.parse(value);
  // HTTP-date uses IMF-fixdate. Round-trip to reject malformed and normalized dates.
  return Number.isFinite(parsed) && new Date(parsed).toUTCString() === value ? parsed : undefined;
}

function absoluteDate(value: string): number | undefined {
  if (/^\d{10}$/.test(value)) return Number(value) * 1_000;
  if (/^\d{13}$/.test(value)) return Number(value);
  const iso =
    /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
      value,
    );
  if (!iso) return httpDate(value);
  const [, year, month, day] = iso;
  if (Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** OpenAI reset headers use durations such as 6m0s and 250ms. */
function resetDuration(value: string): number | undefined {
  const match =
    /^(?:(\d+(?:\.\d+)?)d)?(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(
      value,
    );
  if (!match || !value) return undefined;
  const [, days, hours, minutes, seconds, milliseconds] = match;
  return (
    Number(days ?? 0) * 86_400_000 +
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes ?? 0) * 60_000 +
    Number(seconds ?? 0) * 1_000 +
    Number(milliseconds ?? 0)
  );
}

/** Read only explicit quota reset metadata on a real HTTP 429. Returns Unix epoch milliseconds. */
export function quotaResetAt(
  response: Pick<Response, 'status' | 'headers'>,
  now = Date.now(),
): number | undefined {
  if (response.status !== 429) return undefined;
  const valid = (at: number | undefined) =>
    at !== undefined && Number.isSafeInteger(Math.ceil(at)) && at > now && at - now <= maxQuotaDelayMs
      ? Math.ceil(at)
      : undefined;
  const relative = (delay: number | undefined) => (delay === undefined ? undefined : valid(now + delay));
  const { headers } = response;

  // An explicit retry instruction takes precedence over individual bucket resets.
  const retryMs = decimal(headers.get('retry-after-ms'));
  if (retryMs !== undefined) return relative(retryMs);
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = decimal(retryAfter);
    if (seconds !== undefined) return relative(seconds * 1_000);
    const date = httpDate(retryAfter);
    if (date !== undefined) return valid(date);
  }

  // RateLimit-Reset has standard delta-seconds semantics. Vendor resets have either
  // explicit duration units or an absolute time; ambiguous bare durations are ignored.
  const standard = decimal(headers.get('ratelimit-reset'));
  const resets = [relative(standard === undefined ? undefined : standard * 1_000)];
  for (const name of [
    'x-ratelimit-reset',
    'x-ratelimit-reset-requests',
    'x-ratelimit-reset-tokens',
    'ratelimit-reset-requests',
    'ratelimit-reset-tokens',
    'anthropic-ratelimit-requests-reset',
    'anthropic-ratelimit-tokens-reset',
    'anthropic-ratelimit-input-tokens-reset',
    'anthropic-ratelimit-output-tokens-reset',
  ]) {
    const value = headers.get(name);
    if (value === null) continue;
    const duration = resetDuration(value);
    resets.push(duration === undefined ? valid(absoluteDate(value)) : relative(duration));
  }
  for (const name of ['resets_at', 'resets-at', 'x-ratelimit-resets-at']) {
    const value = headers.get(name);
    if (value !== null) resets.push(valid(absoluteDate(value)));
  }
  // When several quota buckets are reported, wait for the latest valid reset.
  const candidates = resets.filter((at): at is number => at !== undefined);
  return candidates.length ? Math.max(...candidates) : undefined;
}
