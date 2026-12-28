import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, opendirSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MAX_INLINE_MATERIAL_BYTES, MAX_MATERIAL_BYTES, MAX_MATERIALS, MAX_TOTAL_MATERIAL_BYTES, materialSummary,
  type FrozenMaterial,
} from '../contracts';
import type { ComposerMaterial } from '../desktop-api';
import { WorkspaceFiles } from '../tools/files';
import { rasterMime } from './media';
import { extractPdfText } from '../pi/pdf-text';
import { extractOfficeText } from './office-text';

const day = 24 * 60 * 60 * 1000;
const draftLifetime = 30 * day;
const stagedByteLimit = 128 * 1024 * 1024;
const stagedEntryLimit = 1000;
const materialId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const secretNames = new Set([
  '.aws', '.azure', '.docker', '.git', '.git-credentials', '.gnupg', '.kube', '.netrc', '.npmrc', '.pypirc', '.ssh',
  'credentials.env', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa',
]);
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const documentExtensions = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp']);
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|PuTTY-User-Key-File-\d+:/i;
const invalidName = /[\x00-\x1f\x7f]/;
const batchError = '最多添加 20 份附件，单份最多 10 MiB，合计最多 20 MiB';

export function plainTextAttachmentError(text: string): string | undefined {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.includes(0)) return '文本包含空字节，不能作为附件。';
  if (privateKey.test(text)) return '不能添加私钥文件';
  if (bytes.subarray(0, 5).toString('ascii') === '%PDF-') return '文本以 PDF 标记开头，不能作为文本附件。';
  return undefined;
}

type MaterialRow = { projectId: string | null; snapshot: string };

function parseMaterialIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_MATERIALS || new Set(value).size !== value.length ||
      [...value].some(id => typeof id !== 'string' || !materialId.test(id))) throw new Error('附件标识无效');
  return [...value];
}

function sensitiveName(value: string): boolean {
  const name = value.toLowerCase();
  return secretNames.has(name) || name === '.env' || name.startsWith('.env.') || /\.(?:key|p12|pfx|ppk)$/.test(name);
}

function inDirectory(directory: string, path: string): boolean {
  const part = relative(directory, path);
  return part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

function sameDirectory(before: BigIntStats, after: BigIntStats): boolean {
  return after.isDirectory() && before.dev === after.dev && before.ino === after.ino &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

function readDirectory<T>(path: string, read: () => T): T {
  const before = lstatSync(path, { bigint: true });
  if (!before.isDirectory() || realpathSync.native(path) !== path) throw new Error('目录路径已变化');
  const result = read();
  if (!sameDirectory(before, lstatSync(path, { bigint: true })) || realpathSync.native(path) !== path) {
    throw new Error('目录读取时发生变化，请重新添加');
  }
  return result;
}

function dataHash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function clipText(text: string, maxBytes: number, label = '文档') {
  if (Buffer.byteLength(text) <= maxBytes) return { text, truncated: false };
  const suffix = `\n…（${label} 文本过长，后续内容已截断）`;
  const room = maxBytes - Buffer.byteLength(suffix);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, middle)) <= room) low = middle;
    else high = middle - 1;
  }
  return { text: text.slice(0, low) + suffix, truncated: true };
}

function fileMaterial(name: string, bytes: Buffer): FrozenMaterial {
  const extension = extname(name).toLowerCase();
  const base = { id: randomUUID(), name, sha256: dataHash(bytes), bytes: bytes.length };
  if (imageExtensions.has(extension)) {
    const mediaType = rasterMime(name, bytes);
    if (mediaType === 'image/png' || mediaType === 'image/jpeg' || mediaType === 'image/gif' || mediaType === 'image/webp') {
      return { ...base, kind: 'image', summary: '图片原件 · 需支持图片的模型', image: { mediaType, data: bytes.toString('base64') } };
    }
  }
  if (extension === '.pdf' || bytes.subarray(0, 5).toString('ascii') === '%PDF-') {
    const parsed = extractPdfText(bytes);
    const text = parsed.pages
      .map((page, index) => `--- 第 ${index + 1} 页 ---\n${page.trimEnd()}`)
      .join('\n\n')
      .trim()
      .normalize('NFKC');
    if (!text) throw new Error(`${name} 没有可提取的文本（可能是扫描件），请先用其他工具识别文字。`);
    const clipped = clipText(text, MAX_INLINE_MATERIAL_BYTES, 'PDF');
    return {
      ...base,
      kind: 'text',
      text: clipped.text,
      summary: `PDF 文本 · ${parsed.pageCount} 页 · ${clipped.text.length.toLocaleString('zh-CN')} 字符${clipped.truncated ? ' · 已截断' : ''}`,
      ...(clipped.truncated && { warnings: ['PDF 文本超过 96 KiB，已截断。'] }),
    };
  }
  if (extension === '.docx' || extension === '.xlsx' || extension === '.pptx') {
    let parsed: ReturnType<typeof extractOfficeText>;
    try {
      parsed = extractOfficeText(extension, bytes);
    } catch (error) {
      throw new Error(`${name} 无法读取：${error instanceof Error ? error.message : 'Office 文档无效'}`);
    }
    const clipped = clipText(parsed.text, MAX_INLINE_MATERIAL_BYTES, 'Office');
    return {
      ...base,
      kind: 'text',
      text: clipped.text,
      summary: `${parsed.label} · ${clipped.text.length.toLocaleString('zh-CN')} 字符${clipped.truncated ? ' · 已截断' : ''}`,
      ...(clipped.truncated && { warnings: ['Office 文本超过 96 KiB，已截断。'] }),
    };
  }
  if (extension === '.doc' || extension === '.xls' || extension === '.ppt') {
    throw new Error(`${name} 是旧版 Office 格式，暂不支持；请另存为 .docx、.xlsx 或 .pptx 后添加。`);
  }
  let text: string | undefined;
  if (!documentExtensions.has(extension) && bytes.subarray(0, 5).toString('ascii') !== '%PDF-' && !bytes.includes(0)) {
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { /* Non-text bytes. */ }
  }
  if (text === undefined) throw new Error(`${name} 的格式暂不支持，附件支持 UTF-8 文本、PDF、DOCX、XLSX、PPTX、PNG、JPEG、GIF 和 WebP`);
  const textError = plainTextAttachmentError(text);
  if (textError) throw new Error(textError);
  return { ...base, kind: 'text', text, summary: `UTF-8 原文快照 · ${text.length.toLocaleString('zh-CN')} 字符` };
}

// Apply the same filename and content restrictions to an immutable Pi delivery.
export function deliveryMaterial(path: string, content: string | Buffer): FrozenMaterial {
  if (invalidName.test(path) || path.split(sep).some(sensitiveName)) throw new Error('这份文件不能作为对话附件');
  const material = fileMaterial(basename(path), typeof content === 'string' ? Buffer.from(content, 'utf8') : content);
  assertMaterialBatch([material]);
  return material;
}

export function assertMaterialBatch(materials: readonly FrozenMaterial[]): void {
  if (materials.length > MAX_MATERIALS || materials.some(item => item.bytes > MAX_MATERIAL_BYTES) ||
      materials.reduce((total, item) => total + item.bytes, 0) > MAX_TOTAL_MATERIAL_BYTES) throw new Error(batchError);
  const inlineBytes = (item: FrozenMaterial) =>
    item.kind === 'image' ? 0 : item.kind === 'text' ? Buffer.byteLength(item.text) : item.bytes;
  if (materials.reduce((total, item) => total + inlineBytes(item), 0) > MAX_INLINE_MATERIAL_BYTES) {
    throw new Error('文本和目录索引合计最多 96 KiB，请缩小材料范围');
  }
}

interface MaterialReadOptions {
  filesOnly?: boolean;
  requireCanonical?: boolean;
  excludedDirectories?: readonly string[];
}

export class ComposerMaterials {
  private readonly dataDir: string;
  private readonly db: DatabaseSync;
  private readonly cleanup: ReturnType<typeof setInterval>;
  private readonly issuers = new WeakMap<object, string>();

  constructor(dataDir: string, private readonly now = Date.now) {
    this.dataDir = realpathSync.native(dataDir);
    const directory = join(this.dataDir, 'composer-materials');
    mkdirSync(directory, { mode: 0o700, recursive: true });
    if (realpathSync.native(directory) !== directory) throw new Error('附件暂存目录无效');
    if (lstatSync(directory).mode & 0o077) chmodSync(directory, 0o700);
    const filename = join(directory, 'snapshots.sqlite');
    const existing = lstatSync(filename, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('附件暂存文件无效');
    this.db = new DatabaseSync(filename);
    try {
      if (lstatSync(filename).mode & 0o077) chmodSync(filename, 0o600);
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS materials (
          id TEXT PRIMARY KEY, projectId TEXT, snapshot TEXT NOT NULL,
          storedBytes INTEGER NOT NULL, expiresAt INTEGER NOT NULL, stagedBy TEXT
        ) STRICT;
      `);
      if (!this.db.prepare('PRAGMA table_info(materials)').all().some(column => column.name === 'stagedBy')) {
        this.db.exec('ALTER TABLE materials ADD COLUMN stagedBy TEXT');
      }
      this.prune();
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.cleanup = setInterval(() => {
      try { this.prune(); } catch { /* The next access retries cleanup. */ }
    }, 60 * 60 * 1000).unref();
  }

  close(): void {
    clearInterval(this.cleanup);
    this.db.close();
  }

  /** Pin bytes without parsing or storing content while a native file picker closes. */
  selectionDigest(path: string, applicationData: string) {
    if (!isAbsolute(path) || realpathSync.native(path) !== path) throw Error('请选择真实的普通文件。');
    this.assertAllowed(path);
    if (inDirectory(applicationData, path)) throw Error('应用数据不能作为面板文件凭据。');
    const snapshot = new WorkspaceFiles(dirname(path), {canonicalRoot:true}).readPreviewSnapshot(basename(path), MAX_MATERIAL_BYTES);
    if (realpathSync.native(path) !== path) throw Error('附件路径已变化，请重新选择。');
    return snapshot.hash;
  }

  /** Read the same bounded material snapshots used by draft staging, without retaining a draft copy. */
  freeze(paths: readonly string[], options: MaterialReadOptions = {}): FrozenMaterial[] {
    if (!Array.isArray(paths) || paths.length > MAX_MATERIALS) throw new Error(batchError);
    const items: FrozenMaterial[] = [];
    for (const path of new Set(paths)) {
      if (typeof path !== 'string' || path.length > 4096 || path.includes('\0') || !isAbsolute(path) || lstatSync(path).isSymbolicLink()) {
        throw new Error('请选择普通文件或目录');
      }
      const canonical = realpathSync.native(path);
      if (options.requireCanonical && canonical !== path) throw new Error('附件路径已变化，请重新选择');
      this.assertAllowed(canonical);
      if (options.excludedDirectories?.some(dir => inDirectory(dir, canonical) || inDirectory(dir, path))) {
        throw new Error('请通过事项引用使用已归档资料');
      }
      const item = this.fromPath(canonical, options);
      if (options.requireCanonical && realpathSync.native(path) !== canonical) {
        throw new Error('附件路径已变化，请重新选择');
      }
      items.push(item);
      assertMaterialBatch(items);
    }
    return items;
  }

  pick(sender: object, paths: readonly string[], options: MaterialReadOptions = {}): ComposerMaterial[] {
    return this.stage(sender, this.freeze(paths, options));
  }

  settle(sender: object, accepted: readonly string[], rejected: readonly string[]): void {
    parseMaterialIds([...accepted, ...rejected]);
    const issuer = this.issuers.get(sender);
    if (!issuer || !(accepted.length || rejected.length)) return;
    this.transaction(() => {
      const publish = this.db.prepare('UPDATE materials SET stagedBy=NULL, expiresAt=? WHERE id=? AND stagedBy=? AND expiresAt>?');
      const remove = this.db.prepare('DELETE FROM materials WHERE id=? AND stagedBy=?');
      const now = this.now();
      for (const id of accepted) publish.run(now + draftLifetime, id, issuer, now);
      for (const id of rejected) remove.run(id, issuer);
    });
  }

  discard(id: string): void {
    if (!materialId.test(id)) throw new Error('附件标识无效');
    // Shorten the lifetime without invalidating another window's open copy of the draft.
    this.db.prepare('UPDATE materials SET expiresAt=min(expiresAt, ?) WHERE id=?').run(this.now() + day, id);
  }

  capture(projectId: string, ids: readonly string[]): FrozenMaterial[] {
    const requested = parseMaterialIds(ids);
    const materials = requested.map(id => {
      const entry = this.read(id);
      if (!entry) throw new Error('附件已过期，请重新添加');
      if (entry.projectId && entry.projectId !== projectId) throw new Error('引用不属于当前工作区');
      return JSON.parse(entry.snapshot) as FrozenMaterial;
    });
    assertMaterialBatch(materials);
    for (const id of requested) this.keep(id);
    return materials;
  }

  private assertAllowed(path: string): void {
    if (invalidName.test(path) || path.split(sep).some(sensitiveName) || inDirectory(this.dataDir, path)) {
      throw new Error('凭证与应用数据不能添加为附件');
    }
  }

  private fromPath(path: string, options: MaterialReadOptions): FrozenMaterial {
    const name = basename(path);
    const stat = lstatSync(path);
    if (stat.isDirectory() && !options.filesOnly) return this.directoryMaterial(path, options);
    if (!stat.isFile()) throw new Error(options.filesOnly ? '只支持普通资料文件' : '只支持普通文件或目录');
    if (stat.size > MAX_MATERIAL_BYTES) throw new Error(batchError);
    const bytes = new WorkspaceFiles(dirname(path), { canonicalRoot: true }).readPreviewBytes(name, MAX_MATERIAL_BYTES);
    if (realpathSync.native(path) !== path) throw new Error('附件路径已变化，请重新添加');
    return fileMaterial(name, bytes);
  }

  private directoryMaterial(path: string, options: MaterialReadOptions): FrozenMaterial {
    const { rows, truncated } = readDirectory(path, () => {
      const handle = opendirSync(path);
      const rows: { name: string; kind: string; bytes?: number; modified?: number }[] = [];
      let truncated = false;
      let scanned = 0;
      let size = 0;
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          if (++scanned > 1000) { truncated = true; break; }
          const target = join(path, entry.name);
          if (sensitiveName(entry.name) || inDirectory(this.dataDir, target) ||
              options.excludedDirectories?.some(dir => inDirectory(dir, target))) continue;
          const kind = entry.isDirectory() ? '目录' : entry.isFile() ? '文件' : entry.isSymbolicLink() ? '符号链接（未跟随）' : '其他';
          const stats = entry.isFile() ? lstatSync(target) : undefined;
          const row = { name: entry.name, kind, ...(stats?.isFile() && { bytes: stats.size, modified: stats.mtimeMs }) };
          size += Buffer.byteLength(JSON.stringify(row)) + 1;
          if (rows.length >= 200 || size > 60 * 1024) { truncated = true; break; }
          rows.push(row);
        }
      } finally { handle.closeSync(); }
      rows.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      return { rows, truncated };
    });
    const name = basename(path);
    const warnings = ['包含当前层的目录索引。子目录、文件正文和符号链接目标均未读取。'];
    if (truncated) warnings.push('索引达到条目或大小上限，仅展示部分条目。');
    const text = [`目录 ${JSON.stringify(name)}`, ...warnings, ...rows.map(row => JSON.stringify(row))].join('\n');
    return {
      id: randomUUID(), name, kind: 'directory', sha256: dataHash(text), bytes: Buffer.byteLength(text), text,
      summary: `目录 · ${rows.length} 项顶层条目${truncated ? '（部分）' : ''}`, warnings,
    };
  }

  private stage(sender: object, items: FrozenMaterial[]): ComposerMaterial[] {
    if (!items.length) return [];
    const rows = items.map(material => ({ material, snapshot: JSON.stringify(material) }));
    const issuer = this.issuers.get(sender) ?? randomUUID();
    this.issuers.set(sender, issuer);
    this.prune();
    this.transaction(() => {
      const total = this.db.prepare('SELECT count(*) AS entries, coalesce(sum(storedBytes), 0) AS bytes FROM materials').get();
      const nextBytes = rows.reduce((sum, item) => sum + Buffer.byteLength(item.snapshot), Number(total?.bytes));
      if (Number(total?.entries) + rows.length > stagedEntryLimit || nextBytes > stagedByteLimit) {
        throw new Error('本地草稿附件暂存已满，请待暂存过期后重试');
      }
      const insert = this.db.prepare('INSERT INTO materials (id, projectId, snapshot, storedBytes, expiresAt, stagedBy) VALUES (?, ?, ?, ?, ?, ?)');
      const expiresAt = this.now() + day;
      for (const { material, snapshot } of rows) {
        insert.run(material.id, null, snapshot, Buffer.byteLength(snapshot), expiresAt, issuer);
      }
    });
    return items.map(material => ({ id: material.id, ...materialSummary(material) }));
  }

  private transaction(write: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private read(id: string): MaterialRow | undefined {
    return this.db.prepare('SELECT projectId, snapshot FROM materials WHERE id=? AND expiresAt>?').get(id, this.now()) as MaterialRow | undefined;
  }

  private keep(id: string): void {
    this.db.prepare('UPDATE materials SET expiresAt=?, stagedBy=NULL WHERE id=?').run(this.now() + draftLifetime, id);
  }

  private prune(): void {
    this.db.prepare('DELETE FROM materials WHERE expiresAt<=?').run(this.now());
  }
}
