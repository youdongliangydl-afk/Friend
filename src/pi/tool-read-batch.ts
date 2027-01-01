import { isAbsolute } from 'node:path';
import { Type } from 'typebox';
import { validDiscoveryPath } from '../contracts';
import type { WorkspaceFiles } from '../tools/files';
import { documentPreviewKind, safeReadTargetPath } from './shared';
import { params, path, strict, ToolFailure, type ToolFactory } from './tool-execution';

const MAX_PATHS = 24;
const MAX_FILE_CHARS = 32_000;
const MAX_TOTAL_CHARS = 64_000;
const MAX_JSON_CHARS = 100_000;
const INVALID_PATH_LABEL = '[invalid path]';
const INVALID_PATH_ERROR = '路径无效或超出工作区范围。';
const FILE_LIMIT_ERROR = '文件超过单文件 32000 字符上限，请单独使用 read 读取。';
const TOTAL_LIMIT_ERROR = '累计原文超过 64000 字符上限，请单独使用 read 读取此文件。';
const JSON_LIMIT_ERROR = '批量返回 JSON 超过 100000 字符上限，请单独使用 read 读取此文件。';
const RESERVE_ERROR = TOTAL_LIMIT_ERROR.length >= JSON_LIMIT_ERROR.length ? TOTAL_LIMIT_ERROR : JSON_LIMIT_ERROR;
const GENERIC_ERROR = '文件无法读取。';

type BatchSuccess = { path: string; content: string; sha256: string; size: number; ok: true };
type BatchFailure = { path: string; ok: false; error: string };
type BatchItem = BatchSuccess | BatchFailure;
type Snapshot = ReturnType<WorkspaceFiles['readText']>;
type Prepared =
  | { ok: true; failPath: string; snapshot: Snapshot }
  | { ok: false; item: BatchFailure };

function allowedPath(value: string): boolean {
  return validDiscoveryPath(value) && !isAbsolute(value) && !/^~|^[a-zA-Z]:[\\/]/.test(value);
}

function disclosedPath(value: string, fallback?: string): string {
  if (safeReadTargetPath(value)) return value;
  if (fallback && safeReadTargetPath(fallback)) return fallback;
  return INVALID_PATH_LABEL;
}

function safeReadError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('符号链接')) return '不支持读取符号链接。';
  if (message.includes('UTF-8')) return '文件不是可读的 UTF-8 文本。';
  if (message.includes('超过')) return '文件超过读取大小上限，请单独使用 read 读取。';
  if (message.includes('普通文件') || message.includes('硬链接')) return '目标不是可读取的普通文件。';
  if (message.includes('发生变化')) return '文件在读取时发生变化。';
  if (message.includes('路径') || message.includes('工作区')) return INVALID_PATH_ERROR;
  return GENERIC_ERROR;
}

function cancelled(): ToolFailure {
  return new ToolFailure('读取已取消。', 'cancelled');
}

function resultOf(items: BatchItem[]) {
  const succeeded = items.reduce((count, item) => count + (item.ok ? 1 : 0), 0);
  return { items, succeeded, failed: items.length - succeeded };
}

const EMPTY_RESULT_JSON_CHARS = JSON.stringify(resultOf([])).length;

// Keep extrema attached to their source files, including ties. Report integer
// totals only while all operands and every intermediate sum are exact.
function numericColumns(items: BatchItem[]) {
  if (items.length < 2) return;
  const rows: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!item.ok) return;
    let row: unknown;
    try {
      row = JSON.parse(item.content);
    } catch {
      return;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    rows.push(row as Record<string, unknown>);
  }
  return Object.keys(rows[0]).filter((key) => key.length <= 80 && rows.every((row) =>
    Object.hasOwn(row, key) && typeof row[key] === 'number' && Number.isFinite(row[key]),
  )).slice(0, 12).map((field) => {
    const values = rows.map((r) => r[field] as number);
    const min = Math.min(...values), max = Math.max(...values);
    const filesAt = (value: number) => items.filter((_, i) => values[i] === value).map((item) => item.path);
    let sum = 0;
    let exact = true;
    for (const value of values) {
      sum += value;
      exact &&= Number.isSafeInteger(value) && Number.isSafeInteger(sum);
    }
    return { field, min, minFiles: filesAt(min), max, maxFiles: filesAt(max), ...(exact && { sum }) };
  });
}

export function addReadBatch(add: ToolFactory, files: WorkspaceFiles): void {
  add(
    'read_batch',
    'Read 1 to 24 known relative UTF-8 text files from the workspace in one call. Use read instead for DOCX/XLSX/PPTX/PDF text or individual failed paths. Read-only: cannot execute code or write files. Content is never truncated; items over batch limits report that you must use read separately.',
    params({ paths: Type.Array(path, { minItems: 1, maxItems: MAX_PATHS }) }, strict),
    async (_id, input, signal) => {
      if (signal.aborted) throw cancelled();
      if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > MAX_PATHS)
        throw new ToolFailure(`paths 必须包含 1 到 ${MAX_PATHS} 个路径。`);
      const prepared: Prepared[] = [];
      for (const raw of [...new Set(input.paths)]) {
        if (signal.aborted) throw cancelled();
        if (!allowedPath(raw) || !safeReadTargetPath(raw)) {
          prepared.push({
            ok: false,
            item: { path: INVALID_PATH_LABEL, ok: false, error: INVALID_PATH_ERROR },
          });
          continue;
        }
        if (documentPreviewKind(raw)) {
          prepared.push({ ok: false, item: { path: raw, ok: false, error: '请单独用 read 提取这份文档的正文。' } });
          continue;
        }
        try {
          const snapshot = files.readText(raw);
          if (signal.aborted) throw cancelled();
          if (snapshot.content.length > MAX_FILE_CHARS) {
            prepared.push({
              ok: false,
              item: { path: disclosedPath(raw, snapshot.path), ok: false, error: FILE_LIMIT_ERROR },
            });
          } else {
            prepared.push({ ok: true, failPath: disclosedPath(raw, snapshot.path), snapshot });
          }
        } catch (error) {
          if (signal.aborted) throw cancelled();
          prepared.push({
            ok: false,
            item: { path: disclosedPath(raw), ok: false, error: safeReadError(error) },
          });
        }
      }
      if (signal.aborted) throw cancelled();

      const items: BatchItem[] = prepared.map((entry) =>
        entry.ok ? { path: entry.failPath, ok: false, error: RESERVE_ERROR } : entry.item,
      );
      // A single candidate is measured alone, so its placeholder contributes nothing.
      const reservedChars = items.length === 1 ? [0] : items.map((item) => JSON.stringify(item).length);
      // Each item is a JSON object. Its standalone length also applies inside
      // the array, where the only extra characters are the separators.
      let itemChars = reservedChars.reduce((sum, length) => sum + length, items.length - 1);
      let succeeded = 0;
      let totalChars = 0;
      for (const [index, entry] of prepared.entries()) {
        if (!entry.ok) continue;
        const { path: filePath, content, hash, size } = entry.snapshot;
        let item: BatchItem;
        let length: number;
        if (totalChars + content.length > MAX_TOTAL_CHARS) {
          item = { path: entry.failPath, ok: false, error: TOTAL_LIMIT_ERROR };
          length = JSON.stringify(item).length;
        } else {
          item = { path: filePath, content, sha256: hash, size, ok: true };
          length = JSON.stringify(item).length;
          // The empty result already includes one digit for each count.
          const countGrowth = String(succeeded + 1).length + String(items.length - succeeded - 1).length - 2;
          if (EMPTY_RESULT_JSON_CHARS + itemChars - reservedChars[index] + length + countGrowth > MAX_JSON_CHARS) {
            item = { path: entry.failPath, ok: false, error: JSON_LIMIT_ERROR };
            length = JSON.stringify(item).length;
          } else {
            succeeded++;
            totalChars += content.length;
          }
        }
        items[index] = item;
        itemChars += length - reservedChars[index];
      }

      let message = JSON.stringify(resultOf(items));
      for (let index = items.length - 1; message.length > MAX_JSON_CHARS && index >= 0; index--) {
        const item = items[index];
        if (!item.ok) continue;
        items[index] = { path: item.path, ok: false, error: JSON_LIMIT_ERROR };
        message = JSON.stringify(resultOf(items));
      }
      if (message.length > MAX_JSON_CHARS) {
        const order = items
          .map((_, index) => index)
          .sort((left, right) => items[right].path.length - items[left].path.length);
        for (const index of order) {
          if (message.length <= MAX_JSON_CHARS) break;
          const item = items[index];
          if (item.ok || item.path.length <= 14) continue;
          items[index] = {
            path: '[path omitted]',
            ok: false,
            error: '路径过长已省略，请单独使用 read。',
          };
          message = JSON.stringify(resultOf(items));
        }
      }
      if (signal.aborted) throw cancelled();
      const result = resultOf(items);
      if (result.succeeded === 0) throw new ToolFailure(message, 'error', { ...result });
      const columns = numericColumns(items);
      if (columns?.length) {
        const details = { ...result, numericColumns: columns };
        const annotated = JSON.stringify(details);
        if (annotated.length <= MAX_JSON_CHARS) return { message: annotated, details };
      }
      return { message, details: { ...result } };
    },
  );
}
