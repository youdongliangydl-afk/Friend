import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import type { WorkspaceFileEntry } from '../desktop-api';

const ignored = new Set(['.git', 'node_modules', '.ds_store', '.env', 'dist', 'out', '.venv', '.cache', '.artifacts']);
function hiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return ignored.has(lower) || lower.startsWith('.env.') || lower.startsWith('.friend-save-');
}

export async function directoryEntries(root: string, directory: string, budget?: { maxEntries: number; signal?: AbortSignal; allowSingleFile?: boolean }): Promise<{
  entries: WorkspaceFileEntry[]; scanned: number; truncated: boolean;
}> {
  const parts = directory ? directory.split(sep) : [];
  if (isAbsolute(directory) || directory.includes('\0') || parts.some(part => !part || part === '.' || part === '..' || hiddenName(part))) {
    throw new Error('请选择工作区内的目录');
  }
  const path = join(root, directory);
  const changed = () => new Error('目录已发生变化，请刷新目录');
  const missing = () => { throw new Error('无法读取工作区目录'); };
  const snapshots: Array<{ path: string; stat: BigIntStats }> = [];
  if (budget) {
    let parent = root;
    for (const part of parts) {
      budget.signal?.throwIfAborted();
      const stat = await lstat(parent, { bigint: true }).catch(missing);
      if (!stat.isDirectory()) throw changed();
      snapshots.push({ path: parent, stat });
      parent = join(parent, part);
    }
  }
  const before = await lstat(path, { bigint: true }).catch(missing);
  // Only an explicitly targeted grep may select a file. Reuse the directory
  // path, visibility and identity checks, then let WorkspaceFiles validate the read.
  const single = budget?.allowSingleFile === true && parts.length > 0 && before.isFile();
  if ((!before.isDirectory() && !single) || await realpath(path).catch(missing) !== path) throw changed();

  let rows: Dirent[];
  let truncated = false;
  if (budget) {
    rows = [];
    budget.signal?.throwIfAborted();
    if (!single) for await (const entry of await opendir(path).catch(missing)) {
      budget.signal?.throwIfAborted();
      if (rows.length === budget.maxEntries) { truncated = true; break; }
      rows.push(entry);
    }
    // Replacing and restoring a parent during a scan still changes its ancestor's metadata.
    for (const parent of snapshots) {
      const stat = await lstat(parent.path, { bigint: true }).catch(missing);
      if (stat.ino !== parent.stat.ino || stat.dev !== parent.stat.dev || stat.ctimeNs !== parent.stat.ctimeNs) throw changed();
    }
  } else {
    rows = await readdir(path, { withFileTypes: true });
  }
  const after = await lstat(path, { bigint: true }).catch(missing);
  if (before.ino !== after.ino || before.dev !== after.dev || budget && before.ctimeNs !== after.ctimeNs ||
      await realpath(path).catch(missing) !== path) throw changed();
  if (single) {
    budget?.signal?.throwIfAborted();
    return { entries: [{ name: parts.at(-1)!, path: directory, kind: 'file' }], scanned: 1, truncated: false };
  }
  const entries = rows.filter(entry => !hiddenName(entry.name) && (entry.isDirectory() || entry.isFile()))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, 'zh-CN'))
    .map((entry): WorkspaceFileEntry => ({ name: entry.name, path: join(directory, entry.name), kind: entry.isDirectory() ? 'directory' : 'file' }));
  return { entries, scanned: rows.length, truncated };
}
