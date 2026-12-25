import { checkpointTotals } from './ptc-totals';
import { safeReadTargetPath, type Message } from './shared';

const MAX_ITEMS = 64;
const MAX_COUNTS = 16;
const MAX_FIELDS = 16;
const MAX_PATH_CHARS = 1000;
const MAX_VALUE_CHARS = 500;
const MAX_COUNT = 10_000_000;
const UNSAFE_PATH_LABEL = '(不安全路径)';
const RESULT_KEYS = ['items', 'totals', 'countedLiterals', 'relatedCount', 'succeeded', 'failed', 'cached', 'elapsedMs'];

export type Scalar = string | number | boolean | null;
export type CheckpointItem =
  | { path: string; ok: false; error: string }
  | { path: string; ok: true; hits: number; sha256: string; cached: boolean }
  | { path: string; ok: true; counts: number[]; sha256: string; cached: boolean }
  | {
      path: string;
      ok: true;
      value: Record<string, Scalar>;
      sha256: string;
      cached: boolean;
      missing?: string[];
      truncated?: string[];
    };
type CheckpointResult = {
  totals?: ReturnType<typeof checkpointTotals>;
  items: CheckpointItem[];
  countedLiterals?: string[];
  relatedCount?: {literal:string; hits:number[]; cached:number};
  succeeded: number;
  failed: number;
  cached: number;
  elapsedMs: number;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function boundedText(value: unknown, maximum: number, allowEmpty = false): value is string {
  return typeof value === 'string' && (allowEmpty || value.length > 0) && value.length <= maximum;
}

export function validPath(value: unknown): value is string {
  return (
    value !== UNSAFE_PATH_LABEL &&
    boundedText(value, MAX_PATH_CHARS) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) &&
    safeReadTargetPath(value)
  );
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT;
}

function validCountedLiterals(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_COUNTS &&
    value.every((literal) => boundedText(literal, 200)) &&
    new Set(value).size === value.length
  );
}

function parseFieldList(
  value: unknown,
  fields: string[],
  validField: (field: string) => boolean,
): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > fields.length ||
    new Set(value).size !== value.length ||
    !value.every((field) => typeof field === 'string' && fields.includes(field) && validField(field))
  ) {
    return null;
  }
  return value as string[];
}

function parseItem(value: unknown): CheckpointItem | undefined {
  const item = record(value);
  if (!item || !(validPath(item.path) || item.path === UNSAFE_PATH_LABEL)) return undefined;
  if (item.ok === false) {
    return onlyKeys(item, ['path', 'ok', 'error']) && boundedText(item.error, 300)
      ? { path: item.path, ok: false, error: item.error }
      : undefined;
  }
  if (
    item.ok !== true ||
    !validPath(item.path) ||
    item.path === UNSAFE_PATH_LABEL ||
    typeof item.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(item.sha256) ||
    typeof item.cached !== 'boolean'
  ) {
    return undefined;
  }
  const success = { path: item.path, ok: true, sha256: item.sha256, cached: item.cached } as const;
  if (validCount(item.hits)) {
    return onlyKeys(item, ['path', 'ok', 'hits', 'sha256', 'cached'])
      ? { ...success, hits: item.hits }
      : undefined;
  }
  if (
    Array.isArray(item.counts) &&
    item.counts.length >= 1 &&
    item.counts.length <= MAX_COUNTS &&
    item.counts.every(validCount)
  ) {
    return onlyKeys(item, ['path', 'ok', 'counts', 'sha256', 'cached'])
      ? { ...success, counts: item.counts }
      : undefined;
  }
  const fields = record(item.value);
  if (!fields || !onlyKeys(item, ['path', 'ok', 'value', 'sha256', 'cached', 'missing', 'truncated'])) {
    return undefined;
  }
  const names = Object.keys(fields);
  if (
    names.length < 1 ||
    names.length > MAX_FIELDS ||
    !names.every((name) => boundedText(name, 200) && name === name.trim() && !/[\p{Cc}\p{Cf}]/u.test(name)) ||
    !Object.values(fields).every(
      (field) =>
        field === null ||
        typeof field === 'boolean' ||
        (typeof field === 'number' && Number.isFinite(field)) ||
        boundedText(field, MAX_VALUE_CHARS, true),
    )
  ) {
    return undefined;
  }
  const scalars = fields as Record<string, Scalar>;
  const missing = parseFieldList(item.missing, names, (name) => scalars[name] === null);
  const truncated = parseFieldList(
    item.truncated,
    names,
    (name) => typeof scalars[name] === 'string' && scalars[name].length === MAX_VALUE_CHARS,
  );
  if (item.missing !== undefined && (!missing || missing.some((name) => truncated?.includes(name)))) {
    return undefined;
  }
  if (item.truncated !== undefined && !truncated) return undefined;
  return {
    ...success,
    value: scalars,
    ...(missing?.length ? { missing } : {}),
    ...(truncated?.length ? { truncated } : {}),
  };
}

export function parseCheckpoint(message: Message): CheckpointResult | undefined {
  if (
    message.role !== 'tool' ||
    message.tool !== 'ptc_checkpoint' ||
    message.error ||
    message.running ||
    message.truncated ||
    !message.text ||
    message.text.length > 1024 * 1024
  ) {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(message.text);
  } catch {
    return undefined;
  }
  const result = record(json);
  if (
    !result ||
    !onlyKeys(result, RESULT_KEYS) ||
    !Array.isArray(result.items) ||
    result.items.length < 1 ||
    result.items.length > MAX_ITEMS ||
    !validCount(result.succeeded) ||
    !validCount(result.failed) ||
    !validCount(result.cached) ||
    typeof result.elapsedMs !== 'number' ||
    !Number.isSafeInteger(result.elapsedMs) ||
    result.elapsedMs < 0
  ) {
    return undefined;
  }
  const items: CheckpointItem[] = [];
  for (const item of result.items) {
    const parsed = parseItem(item);
    if (!parsed) return undefined;
    items.push(parsed);
  }
  const succeeded = items.filter((item) => item.ok).length;
  const cached = items.filter((item) => item.ok && item.cached).length;
  if (
    result.succeeded !== succeeded ||
    result.failed !== items.length - succeeded ||
    result.cached !== cached
  ) {
    return undefined;
  }
  const countedLiterals = result.countedLiterals;
  if (countedLiterals !== undefined && !validCountedLiterals(countedLiterals)) return undefined;
  const kinds = new Set(
    items
      .filter((item) => item.ok)
      .map((item) => ('hits' in item ? 'hits' : 'counts' in item ? 'counts' : 'value')),
  );
  if (kinds.size > 1) return undefined;
  const kind = kinds.values().next().value;
  if ((kind === 'hits' || kind === 'counts') && !countedLiterals) return undefined;
  if (
    (kind === 'hits' && countedLiterals?.length !== 1) ||
    items.some((item) => item.ok && 'counts' in item && item.counts.length !== countedLiterals?.length) ||
    (kind === 'value' && countedLiterals !== undefined)
  ) {
    return undefined;
  }
  let relatedCount: CheckpointResult['relatedCount'];
  if (result.relatedCount !== undefined) {
    const hint = record(result.relatedCount);
    const original = countedLiterals?.[0];
    if (!hint || !original || !boundedText(hint.literal, 200) || !Array.isArray(hint.hits) ||
        !onlyKeys(hint, ['literal','hits','cached','note']) ||
        hint.hits.length !== items.length || hint.cached !== items.length ||
        !hint.hits.every(validCount) || countedLiterals?.length !== 1 ||
        !items.every(item => item.ok && (('hits' in item && item.hits === 0) ||
          ('counts' in item && item.counts.length === 1 && item.counts[0] === 0))) ||
        !['""', "''",'“”','‘’','「」','『』'].some(pair=>original===pair[0]+hint.literal+pair[1])) return;
    relatedCount = { literal:hint.literal,hits:hint.hits,cached:items.length };
  }
  // Totals are derived, never trust the value of an imported or damaged transcript.
  const totals = result.totals === undefined ? undefined : checkpointTotals(items);
  if (result.totals !== undefined && JSON.stringify(totals) !== JSON.stringify(result.totals)) return undefined;
  return {
    items,
    ...(totals && { totals }),
    ...(countedLiterals ? { countedLiterals } : {}),
    ...(relatedCount && {relatedCount}),
    succeeded,
    failed: items.length - succeeded,
    cached,
    elapsedMs: result.elapsedMs,
  };
}
