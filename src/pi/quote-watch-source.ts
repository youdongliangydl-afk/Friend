import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { sourceRows } from './delivery-source-rows';
import type { QuoteWatchLine } from './quote-watch-contract';

const maxBytes = 200_000;
const maxLineCount = 200;
const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const totalLabels = new Set([
  '合计', '合計', '总计', '總計', '总合计', '總合計', '合计金额', '合計金額',
  '总额', '總額', '总金额', '總金額', '总价', '總價', 'total', 'grandtotal',
]);

export interface QuoteSource {
  path: string;
  name: string;
  identity: string;
}

type SourceRead =
  { kind: 'ok'; digest: string; lines: QuoteWatchLine[]; totalMinor: number } |
  { kind: 'revoked' | 'changing' | 'format' };

const identity = (file: { dev: bigint; ino: bigint; birthtimeNs: bigint }) =>
  [file.dev, file.ino, file.birthtimeNs].join(':');
const metadata = (file: { size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [file.size, file.mtimeNs, file.ctimeNs].join(':');

export const validQuoteAmount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 99_999_999_999_999;
export const validQuoteLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && !!value && value.length <= 120 && !hidden.test(value);

export function quoteAmount(text: string): number | undefined {
  const parts = /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(text.trim());
  if (!parts) return;
  const value = Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
  if (validQuoteAmount(value)) return value;
}

function summaryKind(label: string): 'total' | 'unsupported' | undefined {
  const name = label.normalize('NFKC').toLowerCase();
  const compact = name.replace(/[\s:]/gu, '');
  if (totalLabels.has(compact)) return 'total';
  if (/(?:合[计計]|[总總](?:[计計额額价價]|金[额額])|小[计計]|汇总|彙總)/u.test(compact) ||
      /\b(?:sub[\s-]*total|grand[\s-]+total|total)\b/u.test(name))
    return 'unsupported';
}

export function quoteLineTotal(lines: readonly QuoteWatchLine[]): number | undefined {
  if (!lines.length || lines.length > maxLineCount) return;
  const labels = new Set<string>();
  let total = 0;
  for (const { label, amountMinor } of lines) {
    if (!validQuoteLabel(label) || summaryKind(label) || labels.has(label) || !validQuoteAmount(amountMinor)) return;
    labels.add(label);
    total += amountMinor;
    if (!validQuoteAmount(total)) return;
  }
  return total;
}

/** Source choice records only the path and file identity. Content is opened after consent. */
export async function chooseQuoteSource(selected: string): Promise<QuoteSource | undefined> {
  if (!isAbsolute(selected) || !/\.(?:csv|tsv)$/iu.test(selected)) return;
  try {
    const chosen = await lstat(selected, { bigint: true });
    if (!chosen.isFile()) return;
    const path = await realpath(selected);
    const name = basename(path);
    if (!validQuoteLabel(name) || !/\.(?:csv|tsv)$/iu.test(name)) return;
    const file = await lstat(path, { bigint: true });
    if (file.isFile() && identity(file) === identity(chosen)) return { path, name, identity: identity(file) };
  } catch {
    return;
  }
}

function quoteTable(path: string, data: Buffer): { lines: QuoteWatchLine[]; totalMinor: number } | undefined {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { return; }
  const parsed = sourceRows(path, text);
  if (!parsed.complete) return;
  const [header, ...rows] = parsed.rows.map(row => row.cells);
  const fields = header.map(value => value.trim().normalize('NFKC'));
  if (new Set(fields).size !== fields.length) return;
  const label = fields.indexOf('项目');
  const yuan = fields.indexOf('金额(元)');
  const amount = fields.indexOf('金额');
  const currency = fields.indexOf('币种');
  if (label < 0 || (yuan < 0 && (currency < 0 || amount < 0)) || (yuan >= 0 && amount >= 0)) return;
  const lines: QuoteWatchLine[] = [];
  let reportedTotal: number | undefined;
  for (const [index, cells] of rows.entries()) {
    const name = cells[label].trim();
    const summary = summaryKind(name);
    if (summary === 'unsupported' || (summary === 'total' && index !== rows.length - 1)) return;
    const unit = currency >= 0 ? cells[currency].trim() : undefined;
    if (unit !== undefined && !(summary === 'total' && unit === '') && !/^(?:CNY|人民币)$/iu.test(unit)) return;
    const amountMinor = quoteAmount(cells[yuan >= 0 ? yuan : amount]);
    if (amountMinor === undefined) return;
    if (summary === 'total') reportedTotal = amountMinor;
    else lines.push({ label: name, amountMinor });
  }
  const totalMinor = quoteLineTotal(lines);
  if (totalMinor === undefined || (reportedTotal !== undefined && reportedTotal !== totalMinor)) return;
  return { lines, totalMinor };
}

export async function readQuoteSource(source: QuoteSource, current: () => boolean): Promise<SourceRead> {
  try {
    const original = await lstat(source.path, { bigint: true });
    if (!original.isFile() || identity(original) !== source.identity || await realpath(source.path) !== source.path)
      return { kind: 'revoked' };
    if (!current()) return { kind: 'revoked' };
    const handle = await open(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || identity(before) !== source.identity || !current()) return { kind: 'revoked' };
      if (before.size <= 0 || before.size > maxBytes) return { kind: 'format' };
      const data = Buffer.alloc(Number(before.size) + 1);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      const after = await handle.stat({ bigint: true });
      const file = await lstat(source.path, { bigint: true });
      if (identity(file) !== source.identity || await realpath(source.path) !== source.path || !current())
        return { kind: 'revoked' };
      if (bytesRead !== Number(before.size) || metadata(before) !== metadata(original) ||
          metadata(after) !== metadata(before) || metadata(file) !== metadata(after)) return { kind: 'changing' };
      const bytes = data.subarray(0, bytesRead);
      const table = quoteTable(source.path, bytes);
      if (!table) return { kind: 'format' };
      const digest = createHash('sha256').update(bytes).update(metadata(after)).digest('hex');
      return { kind: 'ok', digest, ...table };
    } finally { await handle.close(); }
  } catch (error) {
    return ['EACCES', 'EPERM', 'ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '')
      ? { kind: 'revoked' } : { kind: 'changing' };
  }
}
