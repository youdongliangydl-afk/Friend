import { lstatSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { validSearchQuery } from '../contracts';
import { WorkspaceFiles } from '../tools/files';
import { directoryEntries } from '../tools/workspace-directory';

export interface ProjectSearchResult {
  matches: Array<{
    path: string;
    line: number;
    column: number;
    text: string;
    start: number;
    length: number;
    hash: string;
  }>;
  truncated: boolean;
  skipped: { binary: number; oversized: number; unreadable: number };
}

const MAX_ENTRIES = 3000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const MAX_MATCHES = 500;
const MAX_RESULT_BYTES = 512 * 1024;
const CONTEXT = 60;
const dependencies = new Set(['node_modules', 'bower_components', 'vendor', 'site-packages', '__pycache__']);

function excerpt(line: string, index: number, length: number): { text: string; start: number } {
  let from = Math.max(0, index - CONTEXT);
  let to = Math.min(line.length, index + length + CONTEXT);
  // Keep the excerpt's boundaries outside UTF-16 surrogate pairs.
  if (from && /[\uDC00-\uDFFF]/.test(line[from])) from--;
  if (to < line.length && /[\uDC00-\uDFFF]/.test(line[to])) to++;
  const prefix = from ? '…' : '';
  const suffix = to < line.length ? '…' : '';
  return { text: prefix + line.slice(from, to) + suffix, start: prefix.length + index - from };
}

/** Bounded, cancellable project lookup for the desktop. Line columns and excerpt offsets use UTF-16. */
export async function searchProject(
  root: string,
  query: string,
  signal?: AbortSignal,
): Promise<ProjectSearchResult> {
  signal?.throwIfAborted();
  if (!validSearchQuery(query)) throw new Error('搜索词必须是非空单行文本');
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const files = new WorkspaceFiles(root);
  const result: ProjectSearchResult = {
    matches: [],
    truncated: false,
    skipped: { binary: 0, oversized: 0, unreadable: 0 },
  };
  const directories = [''];
  let remainingEntries = MAX_ENTRIES;
  let remainingBytes = MAX_READ_BYTES;
  let resultBytes = 0;

  scan: for (const directory of directories) {
    signal?.throwIfAborted();
    if (!remainingEntries) {
      result.truncated = true;
      break;
    }
    const listing = await directoryEntries(files.root, directory, {
      maxEntries: remainingEntries,
      signal,
    }).catch((error) => {
      if (!directory || signal?.aborted) throw error;
      result.skipped.unreadable++;
    });
    if (!listing) continue;
    remainingEntries -= listing.scanned;
    result.truncated ||= listing.truncated;

    for (const entry of listing.entries) {
      signal?.throwIfAborted();
      if (entry.name.startsWith('.')) continue;
      if (entry.kind === 'directory') {
        if (!dependencies.has(entry.name.toLowerCase())) directories.push(entry.path);
        continue;
      }

      // WorkspaceFiles uses synchronous, verified snapshots. Yield between files.
      await setImmediate();
      signal?.throwIfAborted();
      let snapshot: ReturnType<WorkspaceFiles['readText']>;
      try {
        const size = lstatSync(files.target(entry.path)).size;
        if (size > MAX_FILE_BYTES) {
          result.skipped.oversized++;
          continue;
        }
        // Allow for the snapshot reader's extra byte used to detect file growth.
        if (size + 1 > remainingBytes) {
          result.truncated = true;
          break scan;
        }
        remainingBytes -= size + 1;
        snapshot = files.readText(entry.path, size);
      } catch (error) {
        if (error instanceof Error && error.message === '只支持 UTF-8 文本文件') result.skipped.binary++;
        else result.skipped.unreadable++;
        continue;
      }

      for (const [index, line] of snapshot.content.split(/\r\n|\r|\n/).entries()) {
        for (const found of line.matchAll(literal)) {
          const length = found[0].length;
          const match = {
            path: snapshot.path,
            line: index + 1,
            column: found.index + 1,
            ...excerpt(line, found.index, length),
            length,
            hash: snapshot.hash,
          };
          resultBytes += Buffer.byteLength(JSON.stringify(match)) + 1;
          if (result.matches.length === MAX_MATCHES || resultBytes > MAX_RESULT_BYTES) {
            result.truncated = true;
            break scan;
          }
          result.matches.push(match);
        }
      }
    }
  }
  signal?.throwIfAborted();
  return result;
}
