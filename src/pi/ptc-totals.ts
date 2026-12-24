import type { CheckpointItem } from './ptc-receipt';

const MIN_ITEMS = 2;
const MAX_ITEMS = 64;
const MAX_FIELDS = 16;
const MAX_COUNTS = 16;

type Totals = { fields: Record<string, number> } | { counts: number[] };
type Kind = 'hits' | 'counts' | 'fields';

interface FieldFacts {
  value: Record<string, unknown>;
  missing: ReadonlySet<string>;
  truncated: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function nameSet(value: unknown): ReadonlySet<string> | undefined {
  if (value === undefined) return new Set<string>();
  if (!Array.isArray(value)) return undefined;
  const names: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    names.push(entry);
  }
  return new Set(names);
}

function kindOf(item: unknown): Kind | undefined {
  if (!isRecord(item) || item.ok !== true) return undefined;
  const hasHits = Object.hasOwn(item, 'hits');
  const hasCounts = Object.hasOwn(item, 'counts');
  const hasValue = Object.hasOwn(item, 'value');
  if (Number(hasHits) + Number(hasCounts) + Number(hasValue) !== 1) return undefined;
  if (hasHits) return 'hits';
  if (hasCounts) return 'counts';
  return 'fields';
}

function sumHits(items: readonly CheckpointItem[]): Totals | undefined {
  let total = 0;
  for (const item of items) {
    if (!('hits' in item)) return undefined;
    const hits: unknown = item.hits;
    if (!isSafeCount(hits)) return undefined;
    const next = total + hits;
    if (!Number.isSafeInteger(next)) return undefined;
    total = next;
  }
  return { counts: [total] };
}

function sumCounts(items: readonly CheckpointItem[]): Totals | undefined {
  let width = 0;
  let totals: number[] = [];
  for (const item of items) {
    if (!('counts' in item)) return undefined;
    const counts: unknown = item.counts;
    if (!Array.isArray(counts) || counts.length < 1 || counts.length > MAX_COUNTS) return undefined;
    if (width === 0) {
      width = counts.length;
      totals = new Array<number>(width).fill(0);
    } else if (counts.length !== width) {
      return undefined;
    }
    for (let index = 0; index < width; index++) {
      const count: unknown = counts[index];
      if (!isSafeCount(count)) return undefined;
      const next = totals[index]! + count;
      if (!Number.isSafeInteger(next)) return undefined;
      totals[index] = next;
    }
  }
  if (width < 1) return undefined;
  return { counts: totals };
}

function sumFields(items: readonly CheckpointItem[]): Totals | undefined {
  const facts: FieldFacts[] = [];
  for (const item of items) {
    if (!('value' in item)) return undefined;
    const rawValue = item.value;
    if (!isRecord(rawValue)) return undefined;
    const names = Object.keys(rawValue);
    if (names.length < 1 || names.length > MAX_FIELDS) return undefined;
    const missing = nameSet(item.missing);
    const truncated = nameSet(item.truncated);
    if (!missing || !truncated) return undefined;
    facts.push({ value: rawValue, missing, truncated });
  }
  const first = facts[0];
  if (!first) return undefined;
  const totals: Record<string, number> = {};
  let included = 0;
  for (const name of Object.keys(first.value)) {
    let sum = 0;
    let valid = true;
    let overflow = false;
    for (const fact of facts) {
      if (!Object.hasOwn(fact.value, name)) {
        valid = false;
        break;
      }
      if (fact.missing.has(name) || fact.truncated.has(name)) {
        valid = false;
        break;
      }
      const value = fact.value[name];
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        valid = false;
        break;
      }
      if (!overflow) {
        const next = sum + value;
        if (Number.isSafeInteger(next)) sum = next;
        else overflow = true;
      }
    }
    if (!valid) continue;
    if (overflow) return undefined;
    // Field names come from document content: define an own data property so names such as
    // "__proto__" can never reach a prototype setter.
    Object.defineProperty(totals, name, {
      value: sum,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    included += 1;
  }
  if (included === 0) return undefined;
  return { fields: totals };
}

export function checkpointTotals(items: readonly CheckpointItem[]): Totals | undefined {
  if (!Array.isArray(items) || items.length < MIN_ITEMS || items.length > MAX_ITEMS) {
    return undefined;
  }
  const paths = new Set<string>();
  let kind: Kind | undefined;
  for (const item of items) {
    if (!isRecord(item) || typeof item.path !== 'string') return undefined;
    if (paths.has(item.path)) return undefined;
    paths.add(item.path);
    const current = kindOf(item);
    if (!current) return undefined;
    if (kind === undefined) kind = current;
    else if (kind !== current) return undefined;
  }
  if (kind === 'hits') return sumHits(items);
  if (kind === 'counts') return sumCounts(items);
  if (kind === 'fields') return sumFields(items);
  return undefined;
}
