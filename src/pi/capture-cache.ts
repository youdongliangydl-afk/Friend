import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { chmodSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_INLINE_MATERIAL_BYTES, MAX_MATERIAL_BYTES } from '../contracts';
import { rasterMime } from '../desktop/media';
import { WorkspaceFiles } from '../tools/files';

export interface CaptureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CaptureInfo {
  copy: boolean;
  count: number;
  bytes: number;
  kept: number;
  removableBytes: number;
}
interface Item {
  name: string;
  owner: string;
  bytes: number;
  digest: string;
  created: number;
  identity: string;
}
const lifetime = 30 * 86400000;
const byteLimit = 2 * 1024 ** 3;
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const formats = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

export function validatePicture(bytes: Buffer, mime: string) {
  const ext = formats.get(mime);
  if (!ext || !bytes.length || bytes.length > MAX_MATERIAL_BYTES)
    throw Error('请使用不超过 10 MiB 的 PNG、JPEG、GIF 或 WebP 图片。');
  rasterMime('image.' + ext, bytes);
  return ext;
}
export function boundedRegion(rect: CaptureRegion, w: number, h: number) {
  if (
    !rect ||
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
    rect.x < 0 ||
    rect.y < 0 ||
    rect.width < 4 ||
    rect.height < 4 ||
    rect.x + rect.width > w ||
    rect.y + rect.height > h
  )
    throw Error('请在当前窗口中重新框选一块区域。');
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}
function identity(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s?.isFile() || s.nlink !== 1n) return;
  return [s.dev, s.ino, s.size, s.ctimeNs].join('-');
}
/** Only generated, unchanged files indexed here can be recovered or evicted.
 * Pi messages and queued requests already hold independent frozen materials. */
export class CaptureCache {
  private readonly folder: string;
  private held = new Set<string>();
  constructor(
    root: string,
    private db: DatabaseSync,
    private now = Date.now,
  ) {
    this.folder = join(root, 'captures');
    db.exec(`CREATE TABLE IF NOT EXISTS pi_captures(
      name TEXT PRIMARY KEY,owner TEXT NOT NULL,bytes INTEGER NOT NULL,digest TEXT NOT NULL,created INTEGER NOT NULL,identity TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pi_capture_preferences(id INTEGER PRIMARY KEY,copy INTEGER NOT NULL) STRICT;`);
  }
  directory(create = true) {
    if (create) mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    const dir = lstatSync(this.folder);
    if (!dir.isDirectory() || realpathSync.native(this.folder) !== this.folder)
      throw Error('截图文件夹无效。');
    if (dir.mode & 0o077) chmodSync(this.folder, 0o700);
    return this.folder;
  }
  get copy() {
    return !!this.db.prepare('SELECT copy FROM pi_capture_preferences WHERE id=1').get()?.copy;
  }
  setCopy(value: boolean) {
    if (typeof value !== 'boolean') throw Error('截图偏好无效。');
    this.db.prepare('INSERT OR REPLACE INTO pi_capture_preferences VALUES (1,?)').run(+value);
    return this.info();
  }
  add(owner: string, bytes: Buffer, mime: string, source: '截图' | '粘贴图片', capture?: 'app' | 'system') {
    const ext = validatePicture(bytes, mime);
    const created = this.now();
    const name =
      source +
      '-' +
      new Date(created).toLocaleDateString('sv-SE') +
      '-' +
      randomUUID().slice(0, 8) +
      (capture === 'app' ? '-窗口' : capture === 'system' ? '-系统' : '') +
      '.' +
      ext;
    const path = join(this.directory(), name);
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    const key = identity(path);
    if (!key) throw Error('图片保存失败。');
    try {
      this.db
        .prepare('INSERT INTO pi_captures VALUES(?,?,?,?,?,?)')
        .run(name, owner, bytes.length, hash(bytes), created, key);
    } catch (error) {
      if (identity(path) === key) unlinkSync(path);
      throw error;
    }
    this.held.add(path);
    return path;
  }
  addText(owner: string, text: string) {
    if (typeof text !== 'string') throw Error('粘贴文本无效。');
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_INLINE_MATERIAL_BYTES)
      throw Error('粘贴文本超过 96 KiB，未加入对话。');
    const folder = this.directory();
    const used = new Set(this.rows().map((row) => row.name));
    let name: string | undefined;
    for (let i = 1; i < 100000; i++) {
      const candidate = `pasted-text-${i}.txt`;
      if (!used.has(candidate) && !lstatSync(join(folder, candidate), { throwIfNoEntry: false })) {
        name = candidate;
        break;
      }
    }
    if (!name) throw Error('无法为粘贴文本生成文件名。');
    const path = join(folder, name);
    const created = this.now();
    writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
    const key = identity(path);
    if (!key) throw Error('粘贴文本保存失败。');
    try {
      this.db
        .prepare('INSERT INTO pi_captures VALUES(?,?,?,?,?,?)')
        .run(name, owner, bytes.length, hash(bytes), created, key);
    } catch (error) {
      if (identity(path) === key) unlinkSync(path);
      throw error;
    }
    this.held.add(path);
    return path;
  }
  owns(owner: string, path: string) {
    if (typeof path !== 'string' || path !== join(this.folder, basename(path))) return false;
    const row = this.db
      .prepare('SELECT * FROM pi_captures WHERE owner=? AND name=?')
      .get(owner, basename(path));
    if (!row) return false;
    try {
      return (
        identity(path) === row.identity &&
        hash(
          new WorkspaceFiles(this.directory(false)).readPreviewBytes(basename(path), MAX_MATERIAL_BYTES),
        ) === row.digest
      );
    } catch {
      return false;
    }
  }
  sync(drafts: Record<string, string[]>) {
    const verified: Record<string, string[]> = {};
    const held = new Set<string>();
    for (const [owner, paths] of Object.entries(drafts)) {
      for (const path of paths) {
        if (!this.owns(owner, path)) continue;
        (verified[owner] ??= []).push(path);
        held.add(path);
      }
    }
    this.held = held;
    this.clean(false);
    return verified;
  }
  private rows() {
    return this.db
      .prepare('SELECT * FROM pi_captures ORDER BY created DESC,rowid DESC')
      .all() as unknown as Item[];
  }
  info(): CaptureInfo {
    const result = { copy: this.copy, bytes: 0, count: 0, kept: 0, removableBytes: 0 };
    for (const row of this.rows()) {
      result.count++;
      result.bytes += row.bytes;
      if (this.held.has(join(this.folder, row.name))) result.kept++;
      else result.removableBytes += row.bytes;
    }
    return result;
  }
  clean(manual: boolean, forgetOwner?: string) {
    const rows = this.rows();
    if (!rows.length) return this.info();
    this.directory();
    let retained = 0;
    for (const row of rows) {
      if (forgetOwner && row.owner !== forgetOwner) continue;
      const path = join(this.folder, row.name);
      if (basename(row.name) !== row.name) continue;
      const changed = identity(path) !== row.identity;
      if (!changed) {
        if (forgetOwner ? row.owner !== forgetOwner : this.held.has(path)) continue;
        if (!manual && this.now() - row.created < lifetime && retained + row.bytes <= byteLimit) {
          retained += row.bytes;
          continue;
        }
        // A modified copy belongs to the user. Never traverse or remove unknown entries.
        if (this.owns(row.owner, path) && identity(path) === row.identity) unlinkSync(path);
      }
      this.held.delete(path);
      this.db.prepare('DELETE FROM pi_captures WHERE name=?').run(row.name);
    }
    return this.info();
  }
  forget(owner: string) {
    try {
      this.clean(true, owner);
    } catch {
      /* An unavailable cache must not roll back a committed reset. */
    }
  }
}
