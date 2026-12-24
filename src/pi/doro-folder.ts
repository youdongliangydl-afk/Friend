import { createHash, randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const MAX_FILES = 256;
const MAX_ENTRIES = 1024;
const CONCURRENCY = 8;

const CANCELED = Symbol('canceled');
const TOO_MANY = '文件夹内文件过多。';

class FolderIssue extends Error {}

const nameDigest = (name: string) => createHash('sha256').update(name).digest('hex');
const fileDigest = (name: string, st: BigIntStats) =>
  createHash('sha256')
    .update(name)
    .update('\0')
    .update(String(st.dev))
    .update('\0')
    .update(String(st.ino))
    .update('\0')
    .update(String(st.size))
    .update('\0')
    .update(String(st.mtimeNs))
    .digest('hex');

const fsMessage = (err: unknown) => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return '文件夹不存在或已被移除。';
  if (code === 'EACCES' || code === 'EPERM') return '无法读取文件夹。';
  return '文件夹访问失败。';
};

// Bounded worker pool so a large directory never fans out unbounded filesystem calls.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (failed === undefined && next < items.length) {
      const index = next++;
      try {
        out[index] = await fn(items[index]!);
      } catch (err) {
        if (failed === undefined) failed = err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== undefined) throw failed;
  return out;
}

// Lists direct regular files only. Symlinks are skipped and never followed; contents are never read.
async function scanFolder(folder: string, alive: () => boolean): Promise<Map<string, string>> {
  if (!alive()) throw CANCELED;
  const entries = await readdir(folder, { withFileTypes: true });
  if (entries.length > MAX_ENTRIES) throw new FolderIssue(TOO_MANY);
  // Include unknown entry types and let lstat classify them; only regular files are kept.
  const files = entries.filter((entry) => !entry.isDirectory() && !entry.isSymbolicLink());
  if (files.length > MAX_FILES) throw new FolderIssue(TOO_MANY);
  const rows = await mapLimit(files, CONCURRENCY, async (entry) => {
    if (!alive()) throw CANCELED;
    let st: BigIntStats;
    try {
      st = await lstat(join(folder, entry.name), { bigint: true });
    } catch (err) {
      // A file that vanished between readdir and lstat is simply no longer present.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    return [nameDigest(entry.name), fileDigest(entry.name, st)] as const;
  });
  if (!alive()) throw CANCELED;
  const out = new Map<string, string>();
  for (const row of rows) if (row) out.set(row[0], row[1]);
  return out;
}

interface Connection {
  folder: string;
  identity: string;
  token: string;
  lastEvent?: number;
}

interface StoredFile {
  sig: string;
  pending: string | null;
}

// Local folder arrival source. Only digests, metadata and event times are persisted; file names
// and paths are never returned by poll() or exposed to the model.
export class DoroFolder {
  private readonly generations = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  private readonly busy = new Set<string>();

  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_doro_folder(
      owner TEXT PRIMARY KEY,
      folder TEXT NOT NULL,
      identity TEXT NOT NULL,
      token TEXT NOT NULL,
      last_event INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_doro_folder_file(
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      sig TEXT NOT NULL,
      pending TEXT,
      PRIMARY KEY(owner,name)
    ) STRICT;`);
  }

  async connect(owner: string, path: string): Promise<void> {
    if (typeof owner !== 'string' || !owner) throw Error('无效的账户。');
    const folder = this.folderPath(path);
    let dir: BigIntStats;
    try {
      dir = await lstat(folder, { bigint: true });
    } catch {
      throw Error('无法打开所选文件夹。');
    }
    if (dir.isSymbolicLink() || !dir.isDirectory()) throw Error('所选位置不是普通文件夹。');
    const identity = `${dir.dev}:${dir.ino}`;
    const token = randomBytes(16).toString('hex');
    let files: Map<string, string>;
    try {
      files = await scanFolder(folder, () => true);
    } catch (err) {
      throw Error(err instanceof FolderIssue ? err.message : '无法读取所选文件夹。');
    }
    let again: BigIntStats;
    try {
      again = await lstat(folder, { bigint: true });
    } catch {
      throw Error('所选文件夹在读取期间发生变化，请重试。');
    }
    if (again.isSymbolicLink() || !again.isDirectory() || `${again.dev}:${again.ino}` !== identity)
      throw Error('所选文件夹在读取期间发生变化，请重试。');

    // Connect only records a baseline; nothing already present counts as an arrival.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM pi_doro_folder_file WHERE owner=?').run(owner);
      this.db.prepare('DELETE FROM pi_doro_folder WHERE owner=?').run(owner);
      this.db
        .prepare('INSERT INTO pi_doro_folder(owner,folder,identity,token,last_event) VALUES (?,?,?,?,NULL)')
        .run(owner, folder, identity, token);
      const insert = this.db.prepare(
        'INSERT INTO pi_doro_folder_file(owner,name,sig,pending) VALUES (?,?,?,NULL)',
      );
      for (const [name, sig] of files) insert.run(owner, name, sig);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.bump(owner);
    this.errors.delete(owner);
  }

  disconnect(owner: string): void {
    if (typeof owner !== 'string' || !owner) return;
    this.bump(owner);
    this.errors.delete(owner);
    this.db.prepare('DELETE FROM pi_doro_folder_file WHERE owner=?').run(owner);
    this.db.prepare('DELETE FROM pi_doro_folder WHERE owner=?').run(owner);
  }

  state(owner: string): { folder?: string; error?: string; lastEvent?: number } {
    if (typeof owner !== 'string' || !owner) return {};
    try {
      const conn = this.connection(owner);
      if (!conn) return {};
      const result: { folder?: string; error?: string; lastEvent?: number } = { folder: conn.folder };
      const error = this.errors.get(owner);
      if (error) result.error = error;
      if (conn.lastEvent !== undefined) result.lastEvent = conn.lastEvent;
      return result;
    } catch {
      return {};
    }
  }

  grant(owner: string) {
    const conn = this.connection(owner);
    return conn && `${conn.token}:${conn.identity}`;
  }

  async poll(
    owner: string,
    now: number,
    onStable?: () => void,
    valid: () => boolean = () => true,
  ): Promise<{ count: number; types: string[] } | undefined> {
    if (typeof owner !== 'string' || !owner) return undefined;
    if (typeof now !== 'number' || !Number.isFinite(now)) return undefined;
    const conn = this.connection(owner);
    if (!conn) return undefined;
    const gen = this.generations.get(owner) ?? 0;
    const key = `${owner}\0${gen}`;
    if (this.busy.has(key)) return undefined;
    this.busy.add(key);
    const alive = () => (this.generations.get(owner) ?? 0) === gen && valid();
    try {
      const dir = await lstat(conn.folder, { bigint: true });
      if (!alive()) return undefined;
      if (dir.isSymbolicLink() || !dir.isDirectory()) throw new FolderIssue('不支持的文件夹。');
      const identity = `${dir.dev}:${dir.ino}`;
      const files = await scanFolder(conn.folder, alive);
      if (!alive()) return undefined;
      const after = await lstat(conn.folder, { bigint: true });
      if (!alive()) return undefined;
      if (!after.isDirectory() || after.isSymbolicLink() || `${after.dev}:${after.ino}` !== identity)
        throw new FolderIssue('文件夹在检查期间发生变化，请重新确认。');

      // Same path but a different directory (dev:ino) means the folder was swapped out:
      // only re-establish a baseline, never report the new directory's files as arrivals.
      if (identity !== conn.identity) {
        this.replaceBaseline(owner, conn.token, identity, files);
        if (alive()) this.errors.delete(owner);
        return undefined;
      }

      const result = this.applyChanges(owner, conn.token, identity, files, now, onStable);
      if (alive()) this.errors.delete(owner);
      return result;
    } catch (err) {
      if (err === CANCELED || !alive()) return undefined;
      if (!this.connection(owner)) return undefined;
      this.errors.set(owner, err instanceof FolderIssue ? err.message : fsMessage(err));
      return undefined;
    } finally {
      this.busy.delete(key);
    }
  }

  private folderPath(path: string): string {
    if (typeof path !== 'string' || !path || path.includes('\0') || !isAbsolute(path))
      throw Error('请选择绝对路径的本地文件夹。');
    const folder = resolve(path);
    if (process.platform === 'win32' && folder.startsWith('\\\\')) throw Error('请选择本地文件夹。');
    if (folder === parse(folder).root || folder === resolve(homedir()))
      throw Error('不能选择系统根目录或用户根目录。');
    return folder;
  }

  private bump(owner: string): void {
    this.generations.set(owner, (this.generations.get(owner) ?? 0) + 1);
  }

  private connection(owner: string): Connection | undefined {
    const row = this.db
      .prepare('SELECT folder,identity,token,last_event FROM pi_doro_folder WHERE owner=?')
      .get(owner) as Record<string, unknown> | undefined;
    if (
      !row ||
      typeof row.folder !== 'string' ||
      !row.folder ||
      typeof row.identity !== 'string' ||
      typeof row.token !== 'string'
    )
      return undefined;
    return {
      folder: row.folder,
      identity: row.identity,
      token: row.token,
      lastEvent:
        typeof row.last_event === 'number' && Number.isFinite(row.last_event) ? row.last_event : undefined,
    };
  }

  private replaceBaseline(owner: string, token: string, identity: string, files: Map<string, string>): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT token FROM pi_doro_folder WHERE owner=?').get(owner) as
        | Record<string, unknown>
        | undefined;
      if (!row || row.token !== token) {
        this.db.exec('ROLLBACK');
        return;
      }
      this.db.prepare('DELETE FROM pi_doro_folder_file WHERE owner=?').run(owner);
      const insert = this.db.prepare(
        'INSERT INTO pi_doro_folder_file(owner,name,sig,pending) VALUES (?,?,?,NULL)',
      );
      for (const [name, sig] of files) insert.run(owner, name, sig);
      this.db.prepare('UPDATE pi_doro_folder SET identity=? WHERE owner=?').run(identity, owner);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // A new or changed signature must be seen on two consecutive polls before it is reported.
  // The transaction serializes concurrent polls (including across processes) so an arrival is
  // reported at most once; deletion only drops the baseline silently.
  private applyChanges(
    owner: string,
    token: string,
    identity: string,
    files: Map<string, string>,
    now: number,
    onStable?: () => void,
  ): { count: number; types: string[] } | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT token,identity FROM pi_doro_folder WHERE owner=?').get(owner) as
        | Record<string, unknown>
        | undefined;
      if (!row || row.token !== token || row.identity !== identity) {
        this.db.exec('ROLLBACK');
        return undefined;
      }
      const stored = this.db
        .prepare('SELECT name,sig,pending FROM pi_doro_folder_file WHERE owner=?')
        .all(owner) as Record<string, unknown>[];
      const rows = new Map<string, StoredFile>();
      for (const item of stored) {
        if (
          typeof item.name === 'string' &&
          typeof item.sig === 'string' &&
          (item.pending === null || typeof item.pending === 'string')
        )
          rows.set(item.name, { sig: item.sig, pending: item.pending });
      }
      const insert = this.db.prepare(
        'INSERT INTO pi_doro_folder_file(owner,name,sig,pending) VALUES (?,?,?,?)',
      );
      const update = this.db.prepare(
        'UPDATE pi_doro_folder_file SET sig=?,pending=? WHERE owner=? AND name=?',
      );
      const remove = this.db.prepare('DELETE FROM pi_doro_folder_file WHERE owner=? AND name=?');
      const types = new Set<string>();
      let count = 0;
      for (const [name, sig] of files) {
        const prev = rows.get(name);
        if (!prev) {
          insert.run(owner, name, '', sig);
        } else if (prev.pending === sig) {
          types.add(prev.sig ? 'update' : 'new');
          count++;
          update.run(sig, null, owner, name);
        } else if (prev.sig === sig) {
          if (prev.pending !== null) update.run(prev.sig, null, owner, name);
        } else {
          update.run(prev.sig, sig, owner, name);
        }
      }
      for (const name of rows.keys()) if (!files.has(name)) remove.run(owner, name);
      let result: { count: number; types: string[] } | undefined;
      if (count > 0) {
        this.db.prepare('UPDATE pi_doro_folder SET last_event=? WHERE owner=?').run(now, owner);
        result = { count, types: [...types].sort() };
        onStable?.();
      }
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
