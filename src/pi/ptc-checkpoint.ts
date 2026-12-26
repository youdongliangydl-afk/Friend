import { checkpointTotals } from './ptc-totals';
import { ensureCheckpointStore } from './ptc-checkpoint-store';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { validDiscoveryPath } from '../contracts';
import { WorkspaceFiles } from '../tools/files';
import type { RemoteTool } from './wire';

const MAX_PATHS = 64;
const MAX_FIELDS = 16;
const MAX_COUNTS = 16;
const READ_CONCURRENCY = 4;
const MAX_PATH_CHARS = 1000;
const MAX_ARG_CHARS = 200;
// Extracted values are deliberately bounded: only these restricted facts are cached,
// never the source file text.
const MAX_VALUE_CHARS = 500;
const MAX_CACHED_RESULT_CHARS = 64 * 1024;
const MAX_COUNT = 10_000_000;
const PARAMS_VERSION = 1;
const UNSAFE_PATH_LABEL = '(不安全路径)';
// Same-file count rows that may be consulted after an exact cache miss. Kept small so a
// miss inspects a bounded number of already-indexed rows instead of scanning the table.
const MAX_CANDIDATE_ROWS = 32;
// Marks count results that carry a per-literal hash map; fields results never contain it.
const COUNT_RESULT_KIND = 'count_literals_v1';
const LITERAL_HASH_DOMAIN = 'ptc-count-literal\0';
const LITERAL_KEY_PATTERN = /^[a-f0-9]{64}$/;
const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
];
const RELATED_COUNT_NOTE =
  '另一词的历史缓存，仅供核对。不是原词的计数。';

export const ptcCheckpointTool: RemoteTool = {
  name: 'ptc_checkpoint',
  description:
    'Batch up to 64 UTF-8 workspace files. Choose fields (top-level JSON scalars; check missing/truncated) OR count (array of exact literals, one read per file). ' +
    'Keep count an array even for one term. For subsets copy entries from countedLiterals without re-encoding. Use totals.counts or totals.fields for exact aggregates, not another scan. ' +
    'Check countedLiterals. On zero hits relatedCount may separately give cached results for a different unquoted term. Never conflate them. ' +
    'Matching subsets reuse session-local facts across restarts after a fresh safe read and hash check. Inspect failed items.',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['paths'],
    properties: {
      paths: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: MAX_PATH_CHARS },
        minItems: 1,
        maxItems: MAX_PATHS,
        uniqueItems: true,
        description: 'Workspace-relative file paths, in result order.',
      },
      fields: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: MAX_ARG_CHARS },
        minItems: 1,
        maxItems: MAX_FIELDS,
        uniqueItems: true,
        description: 'Top-level simple JSON field names to extract. Provide exactly one of fields or count.',
      },
      count: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: MAX_ARG_CHARS },
          {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: MAX_ARG_CHARS },
            minItems: 1,
            maxItems: MAX_COUNTS,
            uniqueItems: true,
          },
        ],
        // Applies to the string form only; kept for schema compatibility.
        maxLength: MAX_ARG_CHARS,
        description:
          'Array of 1–16 distinct literal texts in result order. Match non-overlapping occurrences. A one-item array selects one term. Quotes inside items are searched literally. Choose count or fields.',
      },
    },
  },
};

type Scalar = string | number | boolean | null;

interface ExtractResult {
  value: Record<string, Scalar>;
  missing?: string[];
  truncated?: string[];
}

interface CountResult {
  hits: number;
}

interface CountManyResult {
  counts: number[];
}

type Request =
  | { mode: 'json_fields'; paths: string[]; fields: string[] }
  | { mode: 'count'; paths: string[]; text: string }
  | { mode: 'count_many'; paths: string[]; counts: string[] };

interface CheckpointExtractItem {
  path: string;
  ok: true;
  value: Record<string, Scalar>;
  sha256: string;
  cached: boolean;
  missing?: string[];
  truncated?: string[];
}

interface CheckpointCountItem {
  path: string;
  ok: true;
  hits: number;
  sha256: string;
  cached: boolean;
}

interface CheckpointCountManyItem {
  path: string;
  ok: true;
  counts: number[];
  sha256: string;
  cached: boolean;
}

interface CheckpointFailure {
  path: string;
  ok: false;
  error: string;
}

interface RelatedCount {
  literal: string;
  hits: number[];
  cached: number;
  note: string;
}

type CheckpointItem =
  | CheckpointExtractItem
  | CheckpointCountItem
  | CheckpointCountManyItem
  | CheckpointFailure;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Literals are addressed inside cached results by digest only, never as plain text. */
function literalKey(text: string): string {
  return sha256Hex(LITERAL_HASH_DOMAIN + text);
}

/** Removes exactly one layer of paired wrapping quotes; never trims or changes the inner text. */
function unwrapQuotedLiteral(text: string): string | undefined {
  if (text.length < 3) return undefined;
  for (const [open, close] of QUOTE_PAIRS) {
    if (text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, text.length - close.length);
      if (inner.length >= 1 && inner.length <= MAX_ARG_CHARS) return inner;
    }
  }
  return undefined;
}

function validHits(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_COUNT
  );
}

function ownValue(target: Record<string, Scalar>, key: string, value: Scalar): void {
  // JSON field names are attacker-controlled; defineProperty keeps keys such as
  // "__proto__" as ordinary own data properties instead of invoking setters.
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Same workspace-relative boundary as the standard read tool. */
function checkpointPath(value: string): string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > MAX_PATH_CHARS ||
    value !== value.trim() ||
    !validDiscoveryPath(value) ||
    isAbsolute(value) ||
    /^(?:\/|\\|~|[a-zA-Z]:)/.test(value) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  ) {
    throw new Error('请使用工作区内的安全相对路径');
  }
  const parts = value.split(/[\\/]/);
  if (
    !parts.some((part) => part !== '' && part !== '.') ||
    parts.some(
      (part) => part !== part.trim() || part.endsWith('.') || part === '..' || part.toLowerCase() === '.git',
    )
  ) {
    throw new Error('路径超出受控工作区文件范围');
  }
  return value;
}

function parseArgs(args: Record<string, unknown>): Request {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('参数必须是对象');
  for (const key of Object.keys(args)) {
    if (key !== 'paths' && key !== 'fields' && key !== 'count') {
      throw new Error('参数包含未支持字段');
    }
  }
  const paths = args.paths;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_PATHS) {
    throw new Error(`paths 必须是 1–${MAX_PATHS} 个工作区相对路径`);
  }
  if (!paths.every((path): path is string => typeof path === 'string')) {
    throw new Error('paths 必须全部是字符串');
  }
  const hasFields = Object.hasOwn(args, 'fields') && args.fields !== undefined;
  const hasCount = Object.hasOwn(args, 'count') && args.count !== undefined;
  if (hasFields === hasCount) throw new Error('fields 与 count 必须且只能提供一个');

  if (hasFields) {
    const fields = args.fields;
    if (
      !Array.isArray(fields) ||
      fields.length < 1 ||
      fields.length > MAX_FIELDS ||
      !fields.every(
        (field): field is string =>
          typeof field === 'string' &&
          field.length >= 1 &&
          field.length <= MAX_ARG_CHARS &&
          field === field.trim() &&
          !/[\p{Cc}\p{Cf}]/u.test(field),
      )
    ) {
      throw new Error(`fields 必须是 1–${MAX_FIELDS} 个简单字段名`);
    }
    if (new Set(fields).size !== fields.length) throw new Error('fields 不能包含重复字段');
    return { mode: 'json_fields', paths, fields };
  }

  const count = args.count;
  if (typeof count === 'string') {
    if (count.length < 1 || count.length > MAX_ARG_CHARS) {
      throw new Error(`count 必须是 1–${MAX_ARG_CHARS} 个字符的文本`);
    }
    return { mode: 'count', paths, text: count };
  }
  if (Array.isArray(count)) {
    if (count.length < 1 || count.length > MAX_COUNTS) {
      throw new Error(`count 数组必须是 1–${MAX_COUNTS} 个非空唯一文本`);
    }
    const literals: string[] = [];
    for (let index = 0; index < count.length; index++) {
      const literal = count[index];
      if (typeof literal !== 'string' || literal.length < 1 || literal.length > MAX_ARG_CHARS) {
        throw new Error(`count 数组每项必须是 1–${MAX_ARG_CHARS} 个字符的文本`);
      }
      literals.push(literal);
    }
    if (new Set(literals).size !== literals.length) throw new Error('count 数组不能包含重复文本');
    return { mode: 'count_many', paths, counts: literals };
  }
  throw new Error(`count 必须是 1–${MAX_ARG_CHARS} 个字符的文本，或 1–${MAX_COUNTS} 个非空唯一文本的数组`);
}

/** Parameters are reduced to a digest so query text is not retained in SQLite. */
function paramsDigest(request: Request): string {
  const canonical =
    request.mode === 'json_fields'
      ? { v: PARAMS_VERSION, mode: request.mode, fields: [...request.fields].sort() }
      : request.mode === 'count'
        ? { v: PARAMS_VERSION, mode: request.mode, text: request.text }
        : { v: PARAMS_VERSION, mode: request.mode, counts: [...request.counts].sort() };
  return sha256Hex(JSON.stringify(canonical));
}

function isScalar(value: unknown): value is Scalar {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function extractFields(content: string, fields: string[]): ExtractResult {
  let parsed: unknown;
  try {
    // The shared reader keeps a UTF-8 BOM; JSON.parse does not accept it.
    const source = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
    parsed = JSON.parse(source);
  } catch {
    // Never echo parser messages: they can contain raw file snippets.
    throw new Error('JSON 解析失败');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 顶层必须是对象');
  }
  const record = parsed as Record<string, unknown>;
  const value: Record<string, Scalar> = {};
  const missing: string[] = [];
  const truncated: string[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(record, field) || record[field] === undefined) {
      ownValue(value, field, null);
      missing.push(field);
      continue;
    }
    const raw = record[field];
    if (raw === null || typeof raw === 'boolean') {
      ownValue(value, field, raw);
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      ownValue(value, field, raw);
    } else if (typeof raw === 'string') {
      if (raw.length > MAX_VALUE_CHARS) {
        ownValue(value, field, raw.slice(0, MAX_VALUE_CHARS));
        truncated.push(field);
      } else {
        ownValue(value, field, raw);
      }
    } else {
      throw new Error(`字段 ${JSON.stringify(field)} 不是简单值`);
    }
  }
  return {
    value,
    ...(missing.length ? { missing } : {}),
    ...(truncated.length ? { truncated } : {}),
  };
}

function countText(content: string, text: string): CountResult {
  let hits = 0;
  let index = 0;
  for (;;) {
    const found = content.indexOf(text, index);
    if (found < 0) break;
    hits++;
    index = found + text.length;
  }
  return { hits };
}

interface StoredFields {
  value: Record<string, Scalar>;
  missing: string[];
  truncated: string[];
}

/**
 * Validates a persisted json_fields row before any field (subset or exact) is restored.
 * Missing entries must point at null values and truncated entries at values clipped to the
 * stored width, so a damaged or partially overwritten row is never reused.
 */
function parseStoredFields(record: Record<string, unknown>): StoredFields | undefined {
  for (const key of Object.keys(record)) {
    if (key !== 'value' && key !== 'missing' && key !== 'truncated') return undefined;
  }
  const rawValue = record.value;
  if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) return undefined;
  const value = rawValue as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > MAX_FIELDS) return undefined;
  const restored: Record<string, Scalar> = {};
  for (const field of keys) {
    if (
      field.length < 1 ||
      field.length > MAX_ARG_CHARS ||
      field !== field.trim() ||
      /[\p{Cc}\p{Cf}]/u.test(field)
    ) {
      return undefined;
    }
    const item = value[field];
    if (!isScalar(item) || (typeof item === 'string' && item.length > MAX_VALUE_CHARS)) return undefined;
    ownValue(restored, field, item);
  }
  const parseList = (raw: unknown, expectNull: boolean): string[] | null => {
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.length > keys.length) return null;
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || !Object.hasOwn(restored, entry) || seen.has(entry)) return null;
      const item = restored[entry];
      if (expectNull ? item !== null : !(typeof item === 'string' && item.length === MAX_VALUE_CHARS)) {
        return null;
      }
      seen.add(entry);
      list.push(entry);
    }
    return list;
  };
  const missing = parseList(record.missing, true);
  const truncated = parseList(record.truncated, false);
  if (missing === null || truncated === null) return undefined;
  if (missing.some((field) => truncated.includes(field))) return undefined;
  return { value: restored, missing, truncated };
}

/** Parses one cached fields row; damaged rows are skipped before any value is reused. */
function parseCachedFields(raw: unknown): StoredFields | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_CACHED_RESULT_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  return parseStoredFields(parsed as Record<string, unknown>);
}

interface FieldFact {
  value: Scalar;
  missing: boolean;
  truncated: boolean;
}

function fieldFact(stored: StoredFields, field: string): FieldFact {
  return {
    value: stored.value[field]!,
    missing: stored.missing.includes(field),
    truncated: stored.truncated.includes(field),
  };
}

function sameFact(left: FieldFact, right: FieldFact): boolean {
  return (
    left.value === right.value && left.missing === right.missing && left.truncated === right.truncated
  );
}

/**
 * Combines several complete, structurally valid projections of the same file version into a
 * new field subset. Every requested field must come from at least one valid row; if two rows
 * disagree on a requested field (value, missing or truncated state) the whole combination is
 * rejected so the caller falls back to a fresh extraction.
 */
function combineCachedFields(rows: unknown[], fields: string[]): ExtractResult | undefined {
  const facts = new Map<string, FieldFact>();
  for (const row of rows) {
    const stored = parseCachedFields(row);
    if (!stored) continue;
    for (const field of fields) {
      if (!Object.hasOwn(stored.value, field)) continue;
      const fact = fieldFact(stored, field);
      const existing = facts.get(field);
      if (!existing) {
        facts.set(field, fact);
      } else if (!sameFact(existing, fact)) {
        return undefined;
      }
    }
  }
  if (facts.size !== fields.length) return undefined;
  const value: Record<string, Scalar> = {};
  const missing: string[] = [];
  const truncated: string[] = [];
  for (const field of fields) {
    const fact = facts.get(field)!;
    ownValue(value, field, fact.value);
    if (fact.missing) missing.push(field);
    if (fact.truncated) truncated.push(field);
  }
  return {
    value,
    ...(missing.length ? { missing } : {}),
    ...(truncated.length ? { truncated } : {}),
  };
}

function matchingLiteralLits(
  record: Record<string, unknown>,
  literals: string[],
  counts: number[],
): boolean {
  const lits = record.lits;
  if (!lits || typeof lits !== 'object' || Array.isArray(lits)) return false;
  const table = lits as Record<string, unknown>;
  for (let index = 0; index < literals.length; index++) {
    const key = literalKey(literals[index]!);
    if (!Object.hasOwn(table, key)) return false;
    const hits = table[key];
    if (!validHits(hits) || hits !== counts[index]) return false;
  }
  return true;
}

function cachedResult(
  raw: unknown,
  request: Request,
): ExtractResult | CountResult | CountManyResult | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_CACHED_RESULT_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;

  if (request.mode === 'count') {
    const hits = record.hits;
    if (!validHits(hits)) return undefined;
    if (record.k !== undefined && record.k !== COUNT_RESULT_KIND) return undefined;
    if (record.k === COUNT_RESULT_KIND && !matchingLiteralLits(record, [request.text], [hits])) {
      return undefined;
    }
    return { hits };
  }

  if (request.mode === 'count_many') {
    const counts = record.counts;
    if (
      !Array.isArray(counts) ||
      counts.length !== request.counts.length ||
      !counts.every(validHits)
    ) {
      return undefined;
    }
    const numbers = counts as number[];
    if (record.k !== undefined && record.k !== COUNT_RESULT_KIND) return undefined;
    if (
      record.k === COUNT_RESULT_KIND &&
      !matchingLiteralLits(record, [...request.counts].sort(), numbers)
    ) {
      return undefined;
    }
    return { counts: numbers.slice() };
  }

  const stored = parseStoredFields(record);
  if (!stored) return undefined;
  if (
    Object.keys(stored.value).length !== request.fields.length ||
    !request.fields.every((field) => Object.hasOwn(stored.value, field))
  ) {
    return undefined;
  }
  const restored: Record<string, Scalar> = {};
  for (const field of request.fields) {
    ownValue(restored, field, stored.value[field]!);
  }
  const missing = stored.missing.filter((field) => request.fields.includes(field));
  const truncated = stored.truncated.filter((field) => request.fields.includes(field));
  return {
    value: restored,
    ...(missing.length ? { missing } : {}),
    ...(truncated.length ? { truncated } : {}),
  };
}

function countLiteralMap(literals: string[], counts: number[]): Record<string, number> {
  const lits: Record<string, number> = {};
  for (let index = 0; index < literals.length; index++) {
    lits[literalKey(literals[index]!)] = counts[index]!;
  }
  return lits;
}

/**
 * Extracts only the requested literal digests from a stored count result. Rows without the
 * explicit count marker or with malformed entries are treated as unusable so a corrupt or
 * unrelated cache entry is never reused.
 */
function cachedLiteralHits(raw: unknown, wanted: string[]): Map<string, number> | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_CACHED_RESULT_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.k !== COUNT_RESULT_KIND) return undefined;
  const lits = record.lits;
  if (!lits || typeof lits !== 'object' || Array.isArray(lits)) return undefined;
  const table = lits as Record<string, unknown>;
  const keys = Object.keys(table);
  if (keys.length < 1 || keys.length > MAX_COUNTS) return undefined;
  const values: number[] = [];
  for (const key of keys) {
    if (!LITERAL_KEY_PATTERN.test(key)) return undefined;
    const value = table[key];
    if (!validHits(value)) return undefined;
    values.push(value);
  }
  // Reject half-damaged rows whose counts/hits disagree with the literal map.
  if (Array.isArray(record.counts)) {
    const counts = record.counts;
    if (counts.length !== values.length || !counts.every(validHits)) return undefined;
    const sortedCounts = [...(counts as number[])].sort((a, b) => a - b);
    const sortedValues = [...values].sort((a, b) => a - b);
    if (sortedCounts.some((hits, index) => hits !== sortedValues[index])) return undefined;
  } else if (validHits(record.hits)) {
    if (keys.length !== 1 || values[0] !== record.hits) return undefined;
  } else {
    return undefined;
  }
  const found = new Map<string, number>();
  for (const key of wanted) {
    if (!Object.hasOwn(table, key)) continue;
    found.set(key, table[key] as number);
  }
  return found.size ? found : undefined;
}

function itemFor(
  path: string,
  result: ExtractResult | CountResult | CountManyResult,
  sha256: string,
  cached: boolean,
  order?: number[],
): CheckpointExtractItem | CheckpointCountItem | CheckpointCountManyItem {
  if ('hits' in result) return { path, ok: true, hits: result.hits, sha256, cached };
  if ('counts' in result) {
    const counts = order ? order.map((index) => result.counts[index]!) : [...result.counts];
    return { path, ok: true, counts, sha256, cached };
  }
  return {
    path,
    ok: true,
    value: result.value,
    sha256,
    cached,
    ...(result.missing?.length ? { missing: result.missing } : {}),
    ...(result.truncated?.length ? { truncated: result.truncated } : {}),
  };
}

function safeError(error: unknown): string {
  // Node's filesystem errors include the full host path. Keep the relative path in
  // the structured field and only return the actionable reason to the model.
  if (error instanceof Error && 'code' in error) {
    switch (error.code) {
      case 'ENOENT': return '文件不存在，请检查相对路径。';
      case 'ENOTDIR': return '路径中的目录不存在。';
      case 'EISDIR': return '需要文件，当前目标是目录。';
      case 'EPERM':
      case 'EACCES': return '没有读取权限。';
      default: if ('syscall' in error) return '文件读取失败，请核对路径与权限。';
    }
  }
  const message = error instanceof Error ? error.message : '';
  return (message || '文件读取或分析失败').slice(0, 300);
}

function failureItem(path: string, error: unknown): CheckpointFailure {
  let shown: string;
  try {
    shown = checkpointPath(path);
  } catch {
    // Mirror the standard read tool: unsafe targets are not echoed back.
    shown = UNSAFE_PATH_LABEL;
  }
  return { path: shown, ok: false, error: safeError(error) };
}

// Host-only projection of one already versioned WorkspaceFiles read. This is not
// part of the model tool schema. The opaque root keeps ordinary cache rows and
// other runs out of every lookup, including the bounded cross-parameter search.
interface ReviewCheckpoint {
  namespace: string;
  source: ReturnType<WorkspaceFiles['readVersionedSnapshot']>;
  guard(): void;
}

function reviewText(review: ReviewCheckpoint, path: string) {
  review.guard();
  const { bytes, hash, path: source } = review.source;
  if (source !== path || bytes.length > 2 * 1024 * 1024 || bytes.includes(0))
    throw Error('需原版本的 UTF-8 文本文件。');
  const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return { path, content, hash, size: bytes.length };
}

export async function ptcCheckpoint(
  db: DatabaseSync,
  sessionId: string,
  workspace: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  review?: ReviewCheckpoint,
): Promise<{
  items: CheckpointItem[];
  totals?: ReturnType<typeof checkpointTotals>;
  countedLiterals?: string[];
  relatedCount?: RelatedCount;
  succeeded: number;
  failed: number;
  cached: number;
  elapsedMs: number;
}> {
  const started = Date.now();
  signal.throwIfAborted();
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId.length > MAX_ARG_CHARS ||
    sessionId.includes('\0')
  ) {
    throw new Error('会话标识无效');
  }
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) {
    throw new Error('工作区路径无效');
  }
  const request = parseArgs(args);
  const files = new WorkspaceFiles(workspace);
  if (review && (request.paths.length !== 1 || !/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(review.namespace)))
    throw Error('文件核验范围无效。');
  const root = review ? 'review:' + review.namespace + ':' + PARAMS_VERSION : files.root;
  const keyPath = (path: string) => review ? sha256Hex(path) : path;
  const params = paramsDigest(request);
  // Ordinary PTC retains its on-disk format. For review, bind the stored result
  // to the exact source and parameter key even when it is used as a subset.
  const checksum = (key: string, payload: string) =>
    sha256Hex(JSON.stringify([root, key, review?.source.hash, payload]));
  const cachedValue = (raw: unknown, key: unknown): unknown => {
    if (!review) return raw;
    if (typeof key !== 'string' || typeof raw !== 'string' || raw.length > MAX_CACHED_RESULT_CHARS) return;
    try {
      const entry = JSON.parse(raw);
      if (entry && typeof entry.payload === 'string' && entry.digest === checksum(key, entry.payload))
        return entry.payload;
    } catch { /* Unverified material cannot contribute to a review. */ }
    return;
  };

  ensureCheckpointStore(db);
  const lookup = db.prepare(
    'SELECT sha256, result FROM ptc_checkpoints WHERE sid = ? AND root = ? AND params = ? AND path = ?',
  );
  const candidateLookup = db.prepare(
    'SELECT params, result FROM ptc_checkpoints WHERE sid = ? AND root = ? AND path = ? AND sha256 = ? ' +
      'AND params != ? AND length(result) <= ? ORDER BY updated DESC, rowid DESC LIMIT ?',
  );
  const upsert = db.prepare(
    'INSERT INTO ptc_checkpoints(sid, root, params, path, sha256, result, updated) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(sid, root, params, path) DO UPDATE SET sha256 = excluded.sha256, result = excluded.result, updated = excluded.updated',
  );

  const canonicalCounts = request.mode === 'count_many' ? [...request.counts].sort() : [];
  const restoreOrder =
    request.mode === 'count_many'
      ? request.counts.map((literal) => canonicalCounts.indexOf(literal))
      : undefined;
  const neededLiterals =
    request.mode === 'count' ? [request.text] : request.mode === 'count_many' ? canonicalCounts : [];
  const literalKeyByText = new Map<string, string>(
    neededLiterals.map((literal): [string, string] => [literal, literalKey(literal)]),
  );
  const wantedKeys = [...literalKeyByText.values()];
  const singleParamsByLiteral = new Map<string, string>(
    neededLiterals.map((literal): [string, string] => [
      literal,
      paramsDigest({ mode: 'count', paths: [], text: literal }),
    ]),
  );
  const singleParamsList = [...new Set(singleParamsByLiteral.values())];
  const literalBySingleParams = new Map<string, string>(
    [...singleParamsByLiteral].map(([literal, digest]): [string, string] => [digest, literal]),
  );
  // One batched query covers all single-literal params for a file instead of up to 16
  // individual primary-key lookups per file.
  const batchLookup = request.mode === 'count_many' && singleParamsList.length
    ? db.prepare(
        'SELECT params, sha256, result FROM ptc_checkpoints WHERE sid = ? AND root = ? AND path = ? ' +
          `AND params IN (${singleParamsList.map(() => '?').join(', ')})`,
      )
    : undefined;
  /**
   * Collects per-literal hits already cached for this exact session/root/path and current
   * sha256. Single-literal rows are read through their primary key (so legacy and single
   * string caches work for arrays and vice versa); remaining literals come from at most
   * MAX_CANDIDATE_ROWS newest same-file rows that carry the count marker.
   */
  const resolveCachedHits = (path: string, sha256: string): Map<string, number> => {
    const found = new Map<string, number>();
    if (batchLookup) {
      for (const row of batchLookup.all(sessionId, root, path, ...singleParamsList)) {
        if (row.sha256 !== sha256) continue;
        const literal = literalBySingleParams.get(row.params as string);
        if (literal === undefined) continue;
        const key = literalKeyByText.get(literal)!;
        if (found.has(key)) continue;
        const restored = cachedResult(cachedValue(row.result, row.params), { mode: 'count', paths: [], text: literal });
        if (restored && 'hits' in restored) found.set(key, restored.hits);
      }
    }
    if (found.size === wantedKeys.length) return found;
    const candidates = candidateLookup.all(
      sessionId,
      root,
      path,
      sha256,
      params,
      MAX_CACHED_RESULT_CHARS,
      MAX_CANDIDATE_ROWS,
    );
    for (const candidate of candidates) {
      const hits = cachedLiteralHits(cachedValue(candidate.result, candidate.params), wantedKeys);
      if (!hits) continue;
      for (const [key, value] of hits) {
        if (!found.has(key)) found.set(key, value);
      }
      if (found.size === wantedKeys.length) break;
    }
    return found;
  };
  /**
   * Exact matches are checked first; this only inspects bounded same-file candidates for the
   * same session, root, path and sha256. Valid historical projections may be combined field
   * by field; incomplete or conflicting combinations return undefined to force re-extraction.
   */
  const resolveCachedFields = (
    path: string,
    sha256: string,
    fields: string[],
  ): ExtractResult | undefined => {
    const candidates = candidateLookup.all(
      sessionId,
      root,
      path,
      sha256,
      params,
      MAX_CACHED_RESULT_CHARS,
      MAX_CANDIDATE_ROWS,
    );
    return combineCachedFields(
      candidates.map((candidate) => cachedValue(candidate.result, candidate.params)),
      fields,
    );
  };
  const items: CheckpointItem[] = new Array(request.paths.length);
  let nextIndex = 0;
  let bytes = 0;
  let stopped = false;
  // Bounded workers claim input indexes; each item keeps its input slot so results stay
  // ordered even if the standard read boundary yields between items. The boundary itself
  // remains the single synchronous WorkspaceFiles.readText call.
  const runWorker = async (): Promise<void> => {
    for (;;) {
      if (stopped || signal.aborted) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= request.paths.length) return;
      const path = request.paths[index]!;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (stopped || signal.aborted) return;
      try {
        signal.throwIfAborted();
        const target = checkpointPath(path);
        // Reading first is mandatory: cache hits only skip analysis, never the safe read
        // or the sha256 comparison against the actual file. Batch counts share this read.
        const snapshot = review ? reviewText(review, target) : files.readText(target);
        bytes += snapshot.size;
        if (bytes > 8 * 1024 * 1024) throw Error('整批输入超过 8 MiB');
        const row = lookup.get(sessionId, root, params, keyPath(snapshot.path));
        if (row && row.sha256 === snapshot.hash) {
          const restored = cachedResult(cachedValue(row.result, params), request);
          if (restored) {
            items[index] = itemFor(snapshot.path, restored, snapshot.hash, true, restoreOrder);
            continue;
          }
        }
        let result: ExtractResult | CountResult | CountManyResult;
        let storedLits: Record<string, number> | undefined;
        let fullyReused = false;
        if (request.mode === 'json_fields') {
          const reused = resolveCachedFields(keyPath(snapshot.path), snapshot.hash, request.fields);
          if (reused) {
            items[index] = itemFor(snapshot.path, reused, snapshot.hash, true);
            continue;
          }
          result = extractFields(snapshot.content, request.fields);
        } else if (request.mode === 'count') {
          const key = literalKeyByText.get(request.text)!;
          const cachedHits = resolveCachedHits(keyPath(snapshot.path), snapshot.hash).get(key);
          if (cachedHits !== undefined) {
            result = { hits: cachedHits };
            fullyReused = true;
          } else {
            result = countText(snapshot.content, request.text);
            storedLits = countLiteralMap([request.text], [result.hits]);
          }
        } else {
          const found = resolveCachedHits(keyPath(snapshot.path), snapshot.hash);
          const values = canonicalCounts.map((literal) => {
            const cachedHits = found.get(literalKeyByText.get(literal)!);
            return cachedHits !== undefined
              ? cachedHits
              : countText(snapshot.content, literal).hits;
          });
          result = { counts: values };
          fullyReused = canonicalCounts.every((literal) =>
            found.has(literalKeyByText.get(literal)!),
          );
          if (!fullyReused) storedLits = countLiteralMap(canonicalCounts, values);
        }
        if (fullyReused) {
          items[index] = itemFor(snapshot.path, result, snapshot.hash, true, restoreOrder);
          continue;
        }
        const stored =
          'hits' in result
            ? { k: COUNT_RESULT_KIND, hits: result.hits, ...(storedLits ? { lits: storedLits } : {}) }
            : 'counts' in result
              ? {
                  k: COUNT_RESULT_KIND,
                  counts: result.counts,
                  ...(storedLits ? { lits: storedLits } : {}),
                }
              : result;
        const payload = JSON.stringify(stored);
        const serialized = review ? JSON.stringify({ payload, digest: checksum(params, payload) }) : payload;
        if (typeof serialized !== 'string' || serialized.length > MAX_CACHED_RESULT_CHARS) {
          throw new Error('结果超过缓存大小限制');
        }
        signal.throwIfAborted();
        review?.guard();
        upsert.run(sessionId, root, params, keyPath(snapshot.path), snapshot.hash, serialized, Date.now());
        items[index] = itemFor(snapshot.path, result, snapshot.hash, false, restoreOrder);
      } catch (error) {
        if (signal.aborted) {
          stopped = true;
          return;
        }
        items[index] = failureItem(path, error);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(READ_CONCURRENCY, request.paths.length) }, () => runWorker()),
  );
  if (signal.aborted) {
    signal.throwIfAborted();
    throw new Error('已取消');
  }
  const completed: CheckpointItem[] = [];
  for (let index = 0; index < request.paths.length; index++) {
    const item = items[index];
    if (!item) throw new Error('检查点结果不完整');
    completed.push(item);
  }

  // A quoted single literal that legitimately matched nothing may be a wording mistake.
  // Only cached history for the unquoted different literal is reported, read from SQLite
  // alone (no second file read, no text scan), and never persisted or substituted.
  let relatedCount: RelatedCount | undefined;
  const singleText = request.mode === 'count' ? request.text
    : request.mode === 'count_many' && request.counts.length === 1 ? request.counts[0] : undefined;
  if (singleText !== undefined) {
    const relatedLiteral = unwrapQuotedLiteral(singleText);
    if (
      relatedLiteral !== undefined &&
      completed.every((item) => item.ok && (
        ('hits' in item && item.hits === 0) ||
        ('counts' in item && item.counts.length === 1 && item.counts[0] === 0)
      ))
    ) {
      const relatedDigest = paramsDigest({ mode: 'count', paths: [], text: relatedLiteral });
      const relatedKey = literalKey(relatedLiteral);
      const relatedHits: number[] = [];
      let allCached = true;
      for (const item of completed) {
        if (!item.ok) {
          allCached = false;
          break;
        }
        let hit: number | undefined;
        const row = lookup.get(sessionId, root, relatedDigest, keyPath(item.path));
        if (row && row.sha256 === item.sha256) {
          const restored = cachedResult(cachedValue(row.result, relatedDigest), {
            mode: 'count',
            paths: [],
            text: relatedLiteral,
          });
          if (restored && 'hits' in restored) hit = restored.hits;
        }
        if (hit === undefined) {
          const candidates = candidateLookup.all(
            sessionId,
            root,
            keyPath(item.path),
            item.sha256,
            params,
            MAX_CACHED_RESULT_CHARS,
            MAX_CANDIDATE_ROWS,
          );
          for (const candidate of candidates) {
            const found = cachedLiteralHits(cachedValue(candidate.result, candidate.params), [relatedKey]);
            const value = found?.get(relatedKey);
            if (value !== undefined) {
              hit = value;
              break;
            }
          }
        }
        if (hit === undefined) {
          allCached = false;
          break;
        }
        relatedHits.push(hit);
      }
      if (allCached) {
        relatedCount = {
          literal: relatedLiteral,
          hits: relatedHits,
          cached: relatedHits.length,
          note: RELATED_COUNT_NOTE,
        };
      }
    }
  }

  db.prepare(
    'DELETE FROM ptc_checkpoints WHERE sid=? AND rowid NOT IN (SELECT rowid FROM ptc_checkpoints WHERE sid=? ORDER BY updated DESC, rowid DESC LIMIT 512)',
  ).run(sessionId, sessionId);
  const succeeded = completed.filter((item) => item.ok).length;
  const cached = completed.reduce((count, item) => count + (item.ok && item.cached ? 1 : 0), 0);
  const totals = checkpointTotals(completed);
  return {
    ...(totals && { totals }),
    // Echo the actual search terms once in the response, never into the persisted cache.
    // This distinguishes a literal JSON string from a real list without changing the user's input.
    ...(request.mode === 'count' ? { countedLiterals: [request.text] }
      : request.mode === 'count_many' ? { countedLiterals: request.counts } : {}),
    ...(relatedCount ? { relatedCount } : {}),
    items: completed,
    succeeded,
    failed: completed.length - succeeded,
    cached,
    elapsedMs: Math.max(0, Date.now() - started),
  };
}
