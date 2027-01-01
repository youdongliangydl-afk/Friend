import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, ftruncateSync,
  linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTwoFilesPatch } from 'diff';
import { FileWriteNotApplied, validDiscoveryPath, validSearchQuery,
  type FileObservation, type FileProposal, type FileWriteCall, type ToolExecutor,
} from '../contracts.js';
import { directoryEntries } from './workspace-directory';

export { FileWriteNotApplied } from '../contracts.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DISCOVERY_RESULT_BYTES = 4 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
const DARWIN = process.platform === 'darwin';
const STAGING_PREFIX = '.friend-save-';
const STAGING_FILE = 'content';
// UF_NODUMP and UF_HIDDEN do not prevent an ordinary content replacement.
const EDITABLE_MAC_FLAGS = 0x00008001;
type EditCall = Extract<FileWriteCall, { name: 'edit_file' }>;
type CreateProposal = Extract<FileProposal, { beforeHash: null }>;

export interface FileEffectProof {
  readonly path: string;
  readonly workspaceIdentity: string;
  readonly parentIdentity: string;
  readonly beforeHash: string | null;
  readonly beforeIdentity: string | null;
  readonly afterHash: string;
  readonly stagedIdentity: string;
}

type OnFileStaged = (proof: FileEffectProof) => Promise<void>;
type OnFileVerified = (identity: string) => void;

type WorkspaceFileProposal = FileProposal & { readonly approvalIdentity?: ReturnType<typeof approvalIdentity> };

interface FileHooks {
  canonicalRoot?: boolean;
  beforeRename?: (proposal: FileProposal) => void | Promise<void>;
  afterRename?: (proposal: FileProposal) => void | Promise<void>;
}

interface TargetPath {
  path: string;
  absolute: string;
  workspaceIdentity: string;
  workspaceBirthtimeNs: bigint;
  parentIdentity: string;
  parentBirthtimeNs: bigint;
  stat?: BigIntStats;
}

interface Target extends TargetPath {
  stat: BigIntStats;
}

interface Snapshot extends Target {
  bytes: Buffer;
  hash: string;
}

interface StagedFile {
  directory: string;
  directoryStat: BigIntStats;
  stat: BigIntStats;
}

interface MacMetadata {
  flags: number;
  acl: Buffer;
  attributes: Buffer;
}

function appleTool(binary: '/bin/chmod' | '/bin/ls' | '/usr/bin/ditto' | '/usr/bin/stat' | '/usr/bin/xattr', args: string[]): Buffer {
  try {
    return execFileSync(binary, args, {
      env: { LANG: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000, maxBuffer: 8 * MAX_BYTES,
    });
  } catch {
    throw new Error('无法安全验证或保留 macOS 文件元数据');
  }
}

function macMetadata(path: string): MacMetadata {
  const rawFlags = appleTool('/usr/bin/stat', ['-f', '%f', path]).toString('ascii').trim();
  if (!/^\d+$/.test(rawFlags)) throw new Error('无法验证 macOS 文件标志');
  const listing = appleTool('/bin/ls', ['-lbdne', path]);
  const aclStart = listing.indexOf(10);
  if (aclStart < 0) throw new Error('无法验证 macOS 文件 ACL');
  const attributes = appleTool('/usr/bin/xattr', ['-lsx', path]);
  return { flags: Number(rawFlags), acl: listing.subarray(aclStart + 1), attributes };
}

function sameMetadata(a: MacMetadata, b: MacMetadata): boolean {
  return a.flags === b.flags && a.acl.equals(b.acl) && a.attributes.equals(b.attributes);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function sameObject(first: BigIntStats, next: BigIntStats): boolean {
  return identity(first) === identity(next) && first.birthtimeNs === next.birthtimeNs;
}

function sameLocation(first: TargetPath, next: TargetPath): boolean {
  return first.absolute === next.absolute && first.workspaceIdentity === next.workspaceIdentity &&
    first.workspaceBirthtimeNs === next.workspaceBirthtimeNs && first.parentIdentity === next.parentIdentity &&
    first.parentBirthtimeNs === next.parentBirthtimeNs;
}

function stagedIdentity(stat: BigIntStats): string {
  // Linking, unlinking the staging name and renaming can update ctime.
  return [identity(stat), stat.birthtimeNs, stat.mtimeNs, stat.size, stat.mode, stat.uid, stat.gid].join(':');
}

function directoryIdentities(target: TargetPath) {
  return {
    workspaceIdentity: `${target.workspaceIdentity}:${target.workspaceBirthtimeNs}`,
    parentIdentity: `${target.parentIdentity}:${target.parentBirthtimeNs}`,
  };
}

function matchesStagedTarget(target: Target, proof: FileEffectProof) {
  const directories = directoryIdentities(target);
  return target.path === proof.path && directories.workspaceIdentity === proof.workspaceIdentity &&
    directories.parentIdentity === proof.parentIdentity && stagedIdentity(target.stat) === proof.stagedIdentity;
}

function approvalIdentity(target: TargetPath) {
  const { stat } = target;
  return {
    ...directoryIdentities(target),
    fileIdentity: stat ? `${identity(stat)}:${stat.birthtimeNs}` : null,
    fileVersion: stat ? `${stagedIdentity(stat)}:${stat.ctimeNs}` : null,
  };
}

export function versionedFileIdentity(workspaceIdentity: string, stat: BigIntStats): string {
  return [workspaceIdentity, identity(stat), stat.ctimeNs, stat.mtimeNs].join(':');
}

/** The first device/inode pair identifies the project, even if a restored file
 * now has a different inode or timestamp. Reject unknown and legacy formats. */
export function sameVersionedWorkspace(left: string, right: string): boolean {
  const format = /^(\d+:\d+):\d+:\d+:\d+:\d+$/u;
  const root = format.exec(left)?.[1];
  return !!root && format.exec(right)?.[1] === root;
}

function createStagingName(proposal: CreateProposal): string {
  if (typeof proposal.stagingId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(proposal.stagingId)) {
    throw new Error('新建提案的暂存位置无效');
  }
  return STAGING_PREFIX + proposal.stagingId;
}

function unchanged(first: BigIntStats, next: BigIntStats): boolean {
  return sameObject(first, next) && first.ctimeNs === next.ctimeNs &&
    first.mtimeNs === next.mtimeNs && first.size === next.size;
}

function decode(bytes: Buffer): string {
  try {
    if (!bytes.includes(0)) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { /* Rejected below with the same error as other binary content. */ }
  throw new Error('只支持 UTF-8 文本文件');
}

function encode(value: string): Buffer {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_BYTES) throw new Error('文本超过 2 MiB 或格式无效');
  const bytes = Buffer.from(value, 'utf8');
  if (decode(bytes) !== value) throw new Error('文本含无效 Unicode 字符');
  return bytes;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function discoveryDirectory(path: string): string {
  if (!validDiscoveryPath(path) || isAbsolute(path)) throw new Error('请选择工作区内的目录');
  return path.split(sep === '/' ? '/' : /[\\/]/).filter(part => part && part !== '.').join(sep);
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new FileWriteNotApplied('文件写入前已取消', 'cancelled');
}

/** Serialize filesystem publication across the desktop process and its worker processes. */
export function withFileCommitLock<T>(target: string, commit: () => T, scope: 'file' | 'project' = 'file'): T {
  let database: DatabaseSync | undefined;
  try {
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error('无法核验文件提交锁');
    // All processes use the same per-user system directory even if TMPDIR differs.
    const directory = join(realpathSync.native('/tmp'), `friend-pi-commit-${uid}`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) throw new Error('文件提交锁目录无效');
    // The canonical path stays stable across rename. Fixed shards bound the number
    // of temporary lock files while allowing most unrelated targets to commit together.
    const key = sha256(Buffer.from(target));
    const filename = join(directory, scope === 'project' ? `project-${key}.sqlite` : `commit-${key.slice(0, 3)}.sqlite`);
    const existing = lstatSync(filename, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== uid)) throw new Error('文件提交锁无效');
    database = new DatabaseSync(filename);
    database.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE;');
  } catch (error) {
    try { database?.close(); } catch { /* No filesystem commit was attempted. */ }
    throw new FileWriteNotApplied('文件正在由其他会话提交或提交锁不可用，请重新核对后重试。' + reason(error), 'conflict');
  }
  try {
    return commit();
  } finally {
    // SQLite releases the write transaction on close or process exit. The lock file
    // stays in place so all concurrent connections continue to coordinate on one inode.
    database.close();
  }
}

function replaceOnce(before: string, call: EditCall): string {
  const { oldText, newText } = call;
  encode(oldText);
  encode(newText);
  if (!oldText || oldText === newText) throw new Error('请提供非空的原文和实际替换内容');
  const index = before.indexOf(oldText);
  if (index < 0 || before.indexOf(oldText, index + 1) >= 0) throw new Error('待替换原文必须恰好出现一次');
  return before.slice(0, index) + newText + before.slice(index + oldText.length);
}

function makeDiff(path: string, before: string, after: string, creating = false): string {
  const label = /[\r\n\t]/.test(path) ? JSON.stringify(path) : path;
  const patch = createTwoFilesPatch(creating ? '/dev/null' : label, label, before, after, undefined, undefined, { context: 3, timeout: 150 });
  if (!patch || Buffer.byteLength(patch) > MAX_BYTES * 3) throw new Error('无法生成完整审批差异，请缩小改动范围');
  return patch;
}

export class WorkspaceFiles implements ToolExecutor {
  readonly root: string;

  constructor(root: string, private readonly hooks: FileHooks = {}) {
    const absolute = resolve(root);
    if (hooks.canonicalRoot) {
      this.root = absolute;
    } else {
      try { this.root = realpathSync.native(absolute); }
      catch { this.root = absolute; }
    }
  }

  target(path: string): string {
    return this.#inspect(path).absolute;
  }

  readText(path: string, limit = MAX_BYTES, onVerified?: OnFileVerified): { path: string; content: string; hash: string; size: number } {
    const current = this.#readBytes(this.#inspect(path), limit);
    const content = decode(current.bytes);
    onVerified?.(versionedFileIdentity(current.workspaceIdentity, current.stat));
    return { path: current.path, content, hash: current.hash, size: current.bytes.length };
  }

  /** Publish a user-selected batch into missing slots only. Never replace existing project content. */
  createInputs(entries: { path: string; bytes: Buffer }[], check: () => void): void {
    check();
    const pending = entries.flatMap(({ path, bytes }) => {
      const target = this.#locate(path, true);
      if (!target.stat) return [{ target, bytes }];
      if (!this.readPreviewBytes(path, bytes.length).equals(bytes))
        throw Error('项目中已有不同内容的同名文件，请先核对。');
      return [];
    });
    const staged: { target: TargetPath; file: StagedFile; created?: boolean }[] = [];
    const unused = (target: TargetPath) => {
      const current = this.#locate(target.path, true);
      if (!sameLocation(target, current) || current.stat) throw Error('项目目录或文件已变化，请重新核对。');
    };
    try {
      for (const { target, bytes } of pending) {
        const file = this.#withPinnedParent(target, () => {
          unused(target);
          return this.#prepareStage(mkdtempSync('.friend-input-'), bytes);
        });
        staged.push({ target, file });
      }
      for (const entry of staged) {
        check();
        this.#publish(entry.target, entry.file, undefined, 'create', () => unused(entry.target));
        entry.created = true;
        this.#discardStage(entry.target, entry.file);
      }
      check();
      for (const { path, bytes } of entries)
        if (!this.readPreviewBytes(path, bytes.length).equals(bytes)) throw Error('补件内容已变化，请重新核对。');
    } catch (error) {
      // Roll back only unchanged objects created by this attempt.
      for (const { target, file, created } of staged) if (created) {
        try {
          withFileCommitLock(target.absolute, () => this.#withPinnedParent(target, () => {
            const name = basename(target.absolute);
            const stat = lstatSync(name, { bigint: true, throwIfNoEntry: false });
            if (stat?.isFile() && stat.nlink === 1n && stagedIdentity(stat) === stagedIdentity(file.stat)) unlinkSync(name);
          }));
        } catch { /* A moved or changed path is no longer ours to remove. */ }
      }
      throw error;
    } finally {
      for (const { target, file } of staged) this.#discardStage(target, file);
    }
  }

  readPreviewBytes(path: string, limit = 16 * 1024 * 1024): Buffer {
    return this.#readBytes(this.#inspect(path), limit).bytes;
  }

  readPreviewSnapshot(path: string, limit = 16 * 1024 * 1024): { bytes: Buffer; hash: string } {
    const { bytes, hash } = this.#readBytes(this.#inspect(path), limit);
    return { bytes, hash };
  }

  readVersionedSnapshot(path: string, limit = 16 * 1024 * 1024,
    expected?: { identityHash: string; staged?: FileEffectProof }) {
    const target = this.#inspect(path);
    // Only open the authorized object. #readBytes also pins and rechecks the descriptor.
    if (expected && (sha256(Buffer.from(versionedFileIdentity(target.workspaceIdentity, target.stat))) !== expected.identityHash ||
        (expected.staged && !matchesStagedTarget(target, expected.staged)))) throw Error('文件身份已变化。');
    const { path: canonicalPath, bytes, hash, stat, workspaceIdentity } = this.#readBytes(target, limit);
    return {
      path: canonicalPath,
      bytes,
      hash,
      identity: versionedFileIdentity(workspaceIdentity, stat),
    };
  }

  verifyEffect(proof: FileEffectProof): string | undefined {
    try {
      if (!/^[a-f0-9]{64}$/.test(proof.afterHash)) return undefined;
      const target = this.#inspect(proof.path);
      if (!matchesStagedTarget(target, proof)) return undefined;
      const written = this.#readBytes(target);
      if (written.hash === proof.afterHash) return versionedFileIdentity(written.workspaceIdentity, written.stat);
    } catch { /* The original written version could not be verified. */ }
    return undefined;
  }

  async list(path = '.', signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const scope = discoveryDirectory(path);
    const scan = await directoryEntries(this.root, scope, { maxEntries: 1000, signal });
    const entries: Array<{ path: string; kind: 'directory' | 'file' }> = [];
    let limit = scan.truncated ? 'entry_limit' : undefined;
    let resultBytes = 0;
    for (const { path, kind } of scan.entries) {
      const entry = { path, kind };
      resultBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (entries.length === 100 || resultBytes > MAX_DISCOVERY_RESULT_BYTES) {
        limit ??= 'result_limit';
        break;
      }
      entries.push(entry);
    }
    return JSON.stringify({ path: scope || '.', entries, truncated: limit !== undefined, limit });
  }

  async search(query: string, path = '.', signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (!validSearchQuery(query)) throw new Error('搜索词必须是非空单行文本');
    const scope = discoveryDirectory(path);
    const directories = [scope];
    const matches: Array<{ path: string; line: number; text: string }> = [];
    const skipped = { oversized: 0, binary: 0, unreadable: 0 };
    let remainingEntries = 3000;
    let remainingBytes = MAX_SEARCH_BYTES;
    let resultBytes = 0;
    let limit: string | undefined;
    scan: for (const [index, directory] of directories.entries()) {
      signal?.throwIfAborted();
      if (!remainingEntries) { limit = 'entry_limit'; break; }
      const result = await directoryEntries(this.root, directory, { maxEntries: remainingEntries, signal, allowSingleFile: index === 0 }).catch(error => {
        if (index === 0 || signal?.aborted) throw error;
        skipped.unreadable++;
      });
      if (!result) continue;
      remainingEntries -= result.scanned;
      if (result.truncated) limit = 'entry_limit';

      for (const entry of result.entries) {
        signal?.throwIfAborted();
        if (entry.kind === 'directory') { directories.push(entry.path); continue; }
        let snapshot: Snapshot;
        try {
          const target = this.#inspect(entry.path);
          const size = Number(target.stat.size);
          if (size > MAX_SEARCH_FILE_BYTES) { skipped.oversized++; continue; }
          if (size > remainingBytes) { limit ??= 'byte_limit'; break scan; }
          remainingBytes -= size;
          snapshot = this.#readBytes(target, MAX_SEARCH_FILE_BYTES);
        } catch {
          skipped.unreadable++;
          continue;
        }

        let content: string;
        try { content = decode(snapshot.bytes); }
        catch { skipped.binary++; continue; }
        for (const [index, line] of content.split(/\r\n|\r|\n/).entries()) {
          const found = line.indexOf(query);
          if (found < 0) continue;
          const start = Math.max(0, found - 60);
          const end = Math.min(line.length, found + query.length + 60);
          const text = `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
          const match = { path: snapshot.path, line: index + 1, text };
          resultBytes += Buffer.byteLength(JSON.stringify(match)) + 1;
          if (matches.length === 40 || resultBytes > MAX_DISCOVERY_RESULT_BYTES) {
            limit ??= 'result_limit';
            break scan;
          }
          matches.push(match);
        }
      }
    }
    return JSON.stringify({ path: scope || '.', matches, skipped, truncated: limit !== undefined, limit });
  }

  async read(path: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    return this.readText(path).content;
  }

  async propose(call: FileWriteCall, signal?: AbortSignal,
    onEditSnapshot?: (identity:string, before:string, after:string) => void): Promise<FileProposal> {
    signal?.throwIfAborted();
    if (call.name === 'create_file') {
      const after = call.content;
      const bytes = encode(after);
      const target = this.#locate(call.path, true);
      this.#requireUnused(target);
      return Object.freeze({
        workspace: this.root,
        workspaceIdentity: target.workspaceIdentity,
        parentIdentity: target.parentIdentity,
        approvalIdentity: Object.freeze(approvalIdentity(target)),
        stagingId: randomUUID(),
        path: target.path,
        beforeHash: null,
        afterHash: sha256(bytes),
        before: '',
        after,
        diff: makeDiff(target.path, '', after, true),
        call: Object.freeze({ ...call }),
      });
    }
    if (call.name !== 'edit_file') throw new Error('不支持此文件操作');
    const current = this.#snapshot(call.path);
    this.#editableMetadata(current);
    const before = decode(current.bytes);
    const after = replaceOnce(before, call);
    const afterBytes = encode(after);
    const afterHash = sha256(afterBytes);
    onEditSnapshot?.(versionedFileIdentity(current.workspaceIdentity,current.stat),current.hash,afterHash);
    return Object.freeze({
      workspace: this.root,
      workspaceIdentity: current.workspaceIdentity,
      approvalIdentity: Object.freeze(approvalIdentity(current)),
      path: current.path,
      beforeHash: current.hash,
      afterHash,
      before,
      after,
      diff: makeDiff(current.path, before, after),
      call: Object.freeze({ ...call }),
    });
  }

  async execute(proposal: FileProposal, signal: AbortSignal, onStaged?: OnFileStaged,
    onVerified?: OnFileVerified): Promise<{ hash: string }> {
    checkCancellation(signal);
    // Local tools without a host effect channel still verify the exact staged object.
    if (onVerified) onStaged ??= async () => {};
    const approved: WorkspaceFileProposal = structuredClone(proposal);
    Object.freeze(approved.call);
    Object.freeze(approved.approvalIdentity);
    Object.freeze(approved);
    if (approved.beforeHash === null) return this.#executeCreate(approved, signal, onStaged, onVerified);
    let current: Snapshot;
    let after: Buffer;
    try {
      current = this.#approvedTarget(approved, true);
      if (current.hash !== approved.beforeHash) throw new FileWriteNotApplied('文件基线已变化，需要重新审批', 'conflict');
      const before = decode(current.bytes);
      const revised = replaceOnce(before, approved.call);
      after = encode(revised);
      if (before !== approved.before || approved.call.name !== 'edit_file' ||
          this.target(approved.call.path) !== current.absolute || revised !== approved.after ||
          sha256(after) !== approved.afterHash || makeDiff(current.path, before, revised) !== approved.diff) {
        throw new FileWriteNotApplied('已审批的文件提案发生变化，需要重新审批', 'conflict');
      }
    } catch (error) {
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }

    await this.hooks.beforeRename?.(approved);
    const staged = this.#stageReplace(current, after, signal);
    let proof: FileEffectProof | undefined;
    try {
      if (onStaged) proof = await this.#reportStaged(approved, current, staged, onStaged, signal);
      this.#publishReplacement(current, staged, signal);
    } finally {
      this.#discardStage(current, staged);
    }
    try {
      await this.hooks.afterRename?.(approved);
      const verified = proof && this.verifyEffect(proof);
      if (proof ? !verified : this.#approvedTarget(approved).hash !== approved.afterHash) {
        throw new Error('回读文件与目标版本不同');
      }
      if (verified) onVerified?.(verified);
      return { hash: approved.afterHash };
    } catch (error) {
      throw new Error(`已替换文件，无法确认执行回执。${reason(error)}`, { cause: error });
    }
  }

  async #executeCreate(approved: CreateProposal, signal: AbortSignal, onStaged?: OnFileStaged,
    onVerified?: OnFileVerified): Promise<{ hash: string }> {
    let current: TargetPath;
    let bytes: Buffer;
    try {
      current = this.#approvedCreateTarget(approved);
      this.#requireUnused(current);
      bytes = encode(approved.call.content);
      if (approved.call.name !== 'create_file' || approved.before !== '' ||
          this.#locate(approved.call.path, true).absolute !== current.absolute || approved.call.content !== approved.after ||
          sha256(bytes) !== approved.afterHash || makeDiff(current.path, '', approved.after, true) !== approved.diff) {
        throw new FileWriteNotApplied('已审批的新建提案发生变化，需要重新审批', 'conflict');
      }
    } catch (error) {
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }

    await this.hooks.beforeRename?.(approved);
    const staged = this.#stageCreate(approved, current, bytes, signal);
    let proof: FileEffectProof | undefined;
    try {
      if (onStaged) proof = await this.#reportStaged(approved, current, staged, onStaged, signal);
      this.#publish(current, staged, signal, 'create', () => this.#requireUnused(this.#approvedCreateTarget(approved)));
    } finally {
      this.#discardStage(current, staged);
    }
    try {
      await this.hooks.afterRename?.(approved);
      if (proof) {
        const verified = this.verifyEffect(proof);
        if (!verified) throw new Error('回读文件与目标版本不同');
        onVerified?.(verified);
      } else {
        const written = this.#approvedTarget(approved);
        if (identity(written.stat) !== identity(staged.stat) || written.hash !== approved.afterHash) throw new Error('回读文件与目标版本不同');
      }
      return { hash: approved.afterHash };
    } catch (error) {
      throw new Error(`已新建文件，无法确认执行回执。${reason(error)}`, { cause: error });
    }
  }

  #stageCreate(approved: CreateProposal, target: TargetPath, bytes: Buffer, signal: AbortSignal): StagedFile {
    try {
      checkCancellation(signal);
      return this.#withPinnedParent(target, () => {
        this.#requireUnused(this.#approvedCreateTarget(approved));
        const directory = createStagingName(approved);
        mkdirSync(directory, { mode: 0o700 });
        return this.#prepareStage(directory, bytes);
      });
    } catch (error) {
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }
  }

  async #reportStaged(
    proposal: FileProposal, target: TargetPath, staged: StagedFile, onStaged: OnFileStaged, signal: AbortSignal,
  ): Promise<FileEffectProof> {
    checkCancellation(signal);
    const proof = Object.freeze({
      path: target.path,
      ...directoryIdentities(target),
      beforeHash: proposal.beforeHash,
      beforeIdentity: target.stat ? versionedFileIdentity(target.workspaceIdentity, target.stat) : null,
      afterHash: proposal.afterHash,
      stagedIdentity: stagedIdentity(staged.stat),
    });
    try {
      await onStaged(proof);
    } catch (error) {
      checkCancellation(signal);
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }
    return proof;
  }

  #publish(
    target: TargetPath, staged: StagedFile, signal: AbortSignal | undefined, operation: 'create' | 'replace', checkTarget: () => void,
  ): void {
    let publishing = false;
    try {
      checkCancellation(signal);
      const publish = () => {
        checkTarget();
        const directory = lstatSync(staged.directory, { bigint: true, throwIfNoEntry: false });
        if (!directory?.isDirectory() || !sameObject(staged.directoryStat, directory) || (directory.mode & 0o077n)) {
          throw new FileWriteNotApplied('暂存目录已变化', 'conflict');
        }
        const temp = join(staged.directory, STAGING_FILE);
        const sealed = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
        if (!sealed?.isFile() || sealed.nlink !== 1n || !unchanged(staged.stat, sealed)) {
          throw new FileWriteNotApplied('暂存文件已变化', 'conflict');
        }
        checkCancellation(signal);
        publishing = true;
        if (operation === 'create') linkSync(temp, basename(target.absolute));
        else renameSync(temp, target.absolute);
      };
      withFileCommitLock(target.absolute, () => {
        if (operation === 'create') this.#withPinnedParent(target, publish);
        else publish();
      });
    } catch (error) {
      if (publishing) {
        if (operation === 'create' && typeof error === 'object' && error && 'code' in error && error.code === 'EEXIST') {
          throw new FileWriteNotApplied('目标路径已存在，无法新建文件', 'conflict');
        }
        throw error;
      }
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }
  }

  #requireOriginalParent(target: TargetPath, path: string): void {
    const directory = lstatSync(path, { bigint: true });
    if (!directory.isDirectory() || realpathSync.native(path) !== dirname(target.absolute) ||
        identity(directory) !== target.parentIdentity || directory.birthtimeNs !== target.parentBirthtimeNs) {
      throw new FileWriteNotApplied('目标目录已变化，需要重新审批', 'conflict');
    }
  }

  #withPinnedParent<T extends StagedFile | void>(target: TargetPath, action: () => T): T {
    const parent = dirname(target.absolute);
    const previousDirectory = process.cwd();
    // A replaced ancestor cannot redirect relative I/O in this synchronous section of the execution worker.
    process.chdir(parent);
    try {
      this.#requireOriginalParent(target, '.');
      return action();
    } finally {
      process.chdir(previousDirectory);
    }
  }

  #discardStage(target: TargetPath, staged: StagedFile): void {
    try {
      const discard = () => this.#removeStaging(staged.directory, staged.directoryStat, staged.stat);
      if (isAbsolute(staged.directory)) {
        this.#requireOriginalParent(target, dirname(target.absolute));
        discard();
      } else {
        this.#withPinnedParent(target, discard);
      }
    } catch { /* The original directory could not be located safely. */ }
  }

  #removeStaging(staging: string, directory: BigIntStats, staged?: BigIntStats): void {
    try {
      const onDisk = lstatSync(staging, { bigint: true, throwIfNoEntry: false });
      if (!onDisk?.isDirectory() || !sameObject(onDisk, directory)) return;
      const temp = join(staging, STAGING_FILE);
      const shadow = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
      if (staged && shadow?.isFile() && sameObject(shadow, staged)) unlinkSync(temp);
      rmdirSync(staging);
    } catch { /* Preserve the write outcome for verification. */ }
  }

  cleanupCreateStaging(proposal: FileProposal): void {
    if (proposal.beforeHash !== null) return;
    try {
      const target = this.#approvedCreateTarget(proposal);
      const before = target.stat;
      if (!before?.isFile() || before.nlink !== 2n || process.getuid === undefined) return;
      const owner = BigInt(process.getuid());
      this.#withPinnedParent(target, () => {
        const staging = createStagingName(proposal);
        const directory = lstatSync(staging, { bigint: true, throwIfNoEntry: false });
        if (!directory?.isDirectory() || directory.uid !== owner || (directory.mode & 0o077n)) return;
        const destination = lstatSync(basename(target.absolute), { bigint: true, throwIfNoEntry: false });
        const shadow = lstatSync(join(staging, STAGING_FILE), { bigint: true, throwIfNoEntry: false });
        if (!destination?.isFile() || destination.nlink !== 2n || !unchanged(before, destination) ||
            !shadow?.isFile() || shadow.uid !== owner || !unchanged(destination, shadow)) return;
        this.#removeStaging(staging, directory, shadow);
      });
    } catch { /* A shadow that cannot be verified stays untouched. */ }
  }

  async observe(proposal: FileProposal): Promise<FileObservation> {
    return this.#observe(proposal, false);
  }

  async checkWrite(proposal: FileProposal): Promise<FileObservation> {
    return this.#observe(proposal, true);
  }

  #observe(proposal: FileProposal, forWrite: boolean): FileObservation {
    try {
      if (proposal.beforeHash === null) {
        const target = this.#approvedCreateTarget(proposal);
        if (!target.stat) {
          if (forWrite) this.#requireUnused(target);
          return { kind: 'missing' };
        }
      }
      const current = this.#approvedTarget(proposal);
      const { hash } = current;
      const kind = hash === proposal.afterHash ? 'after' : hash === proposal.beforeHash ? 'before' : 'other';
      if (forWrite && kind === 'before') {
        this.#requireApprovalIdentity(proposal, current, true);
        this.#editableMetadata(current);
      }
      return { kind, hash };
    } catch (error) {
      return { kind: 'unavailable', reason: reason(error) };
    }
  }

  save(path: string, expectedHash: string, content: string, signal?: AbortSignal) {
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error('文件版本无效，请重新读取');
    const bytes = encode(content);
    const current = this.#snapshot(path);
    const currentContent = decode(current.bytes);
    if (current.hash !== expectedHash) return { conflict: true as const, currentHash: current.hash, currentContent };
    const hash = sha256(bytes);
    checkCancellation(signal);
    if (hash !== current.hash) {
      const staged = this.#stageReplace(current, bytes, signal);
      try {
        this.#publishReplacement(current, staged, signal);
      } finally {
        this.#discardStage(current, staged);
      }
    }
    return { saved: true as const, path: current.path, hash, size: bytes.length };
  }

  #requireApprovalIdentity(proposal: WorkspaceFileProposal, target: TargetPath, requireBefore = false): void {
    const approved = proposal.approvalIdentity;
    if (approved === undefined) return; // Legacy proposals used the canonical path and byte hash.
    const current = approvalIdentity(target);
    if (!approved || approved.workspaceIdentity !== current.workspaceIdentity || approved.parentIdentity !== current.parentIdentity ||
        (requireBefore && approved.fileIdentity !== current.fileIdentity)) {
      throw new FileWriteNotApplied('审批时的文件或目录已变化，需要重新审批', 'conflict');
    }
    if (requireBefore && approved.fileVersion !== current.fileVersion) {
      // Preserve permission or protection errors for the original file.
      if (target.stat) this.#editableMetadata({ ...target, stat: target.stat });
      throw new FileWriteNotApplied('审批时的文件版本已变化，需要重新审批', 'conflict');
    }
  }

  #approvedTarget(proposal: FileProposal, requireBefore = false): Snapshot {
    if (proposal.workspace !== this.root) throw new Error('提案工作区已变化');
    const target = this.#inspect(proposal.path);
    if (target.workspaceIdentity !== proposal.workspaceIdentity || target.path !== proposal.path) {
      throw new Error('提案的工作区身份或规范路径已变化');
    }
    if (proposal.beforeHash === null && target.parentIdentity !== proposal.parentIdentity) throw new Error('提案的目标目录已变化');
    this.#requireApprovalIdentity(proposal, target, requireBefore);
    return this.#readBytes(target);
  }

  #approvedCreateTarget(proposal: CreateProposal): TargetPath {
    if (proposal.workspace !== this.root) throw new Error('提案工作区已变化');
    const target = this.#locate(proposal.path, true);
    if (target.workspaceIdentity !== proposal.workspaceIdentity || target.path !== proposal.path || target.parentIdentity !== proposal.parentIdentity) {
      throw new Error('提案的工作区身份或规范路径已变化');
    }
    this.#requireApprovalIdentity(proposal, target);
    return target;
  }

  #requireUnused(target: TargetPath): void {
    if (target.stat) throw new FileWriteNotApplied('目标路径已存在，无法新建文件', 'conflict');
    accessSync(dirname(target.absolute), constants.W_OK | constants.X_OK);
  }

  #inspect(path: string): Target {
    const target = this.#locate(path);
    if (!target.stat?.isFile() || target.stat.nlink !== 1n) throw new Error('只支持没有其他硬链接的已有普通文件');
    return { ...target, stat: target.stat };
  }

  #locate(path: string, allowMissingLeaf = false): TargetPath {
    if (typeof path !== 'string' || isAbsolute(path) || path.includes('\0')) throw new Error('请使用工作区内的相对路径');
    const parts = path.split(sep === '/' ? '/' : /[\\/]/).filter(part => part && part !== '.');
    if (!parts.length || parts.some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('路径超出受控工作区文件范围');
    }
    let stat: BigIntStats | undefined = lstatSync(this.root, { bigint: true });
    if (!stat.isDirectory() || realpathSync.native(this.root) !== this.root) throw new Error('工作区目录已变化');
    const workspaceIdentity = identity(stat);
    const workspaceBirthtimeNs = stat.birthtimeNs;
    let parentIdentity = workspaceIdentity;
    let parentBirthtimeNs = workspaceBirthtimeNs;
    let pathOnDisk = this.root;
    for (const [index, part] of parts.entries()) {
      if (!stat?.isDirectory()) throw new Error('文件的父路径必须是目录');
      parentIdentity = identity(stat);
      parentBirthtimeNs = stat.birthtimeNs;
      pathOnDisk = join(pathOnDisk, part);
      stat = lstatSync(pathOnDisk, { bigint: true, throwIfNoEntry: !allowMissingLeaf || index !== parts.length - 1 });
      if (stat?.isSymbolicLink()) throw new Error('工作区文件工具拒绝符号链接');
    }

    const absolute = stat ? realpathSync.native(pathOnDisk) : join(realpathSync.native(dirname(pathOnDisk)), basename(pathOnDisk));
    const canonicalPath = relative(this.root, absolute);
    if (!canonicalPath || isAbsolute(canonicalPath) || canonicalPath.split(sep).some(part => part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('规范路径超出受控工作区文件范围');
    }
    if (stat && absolute !== pathOnDisk && !unchanged(stat, lstatSync(absolute, { bigint: true }))) throw new Error('文件路径读取时发生变化');
    if (!stat) {
      const parent = lstatSync(dirname(absolute), { bigint: true });
      if (identity(parent) !== parentIdentity || parent.birthtimeNs !== parentBirthtimeNs) throw new Error('文件的父目录已变化');
    }
    return { path: canonicalPath, absolute, workspaceIdentity, workspaceBirthtimeNs, parentIdentity, parentBirthtimeNs, stat };
  }

  #snapshot(path: string): Snapshot {
    return this.#readBytes(this.#inspect(path));
  }

  #readBytes(target: Target, limit = MAX_BYTES): Snapshot {
    const fd = openSync(target.absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || !unchanged(target.stat, before)) throw new Error('文件读取时发生变化');
      if (before.size > limit) throw new Error(`文件超过 ${limit / 1024 / 1024} MiB`);
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
      const after = this.#inspect(target.path);
      if (length !== Number(before.size) || !unchanged(before, fstatSync(fd, { bigint: true })) ||
          !sameLocation(target, after) || !unchanged(before, after.stat)) {
        throw new Error('文件读取时发生变化');
      }
      const bytes = buffer.subarray(0, length);
      return { ...target, bytes, hash: sha256(bytes) };
    } finally {
      closeSync(fd);
    }
  }

  #writable(target: Target): void {
    if (target.stat.mode & 0o7000n) throw new Error('文件包含特殊权限位，无法用工作区工具修改');
    accessSync(target.absolute, constants.W_OK);
    accessSync(dirname(target.absolute), constants.W_OK | constants.X_OK);
  }

  #editableMetadata(target: Target): MacMetadata | undefined {
    const metadata = DARWIN ? macMetadata(target.absolute) : undefined;
    if (metadata && (metadata.flags & ~EDITABLE_MAC_FLAGS) !== 0) {
      throw new Error('文件有无法安全保留的 macOS 特殊标志，请使用系统编辑器');
    }
    this.#writable(target);
    return metadata;
  }

  #sameTarget(current: Snapshot, recent: Target): void {
    if (!sameLocation(current, recent) || !unchanged(current.stat, recent.stat)) {
      throw new FileWriteNotApplied('文件路径、权限或版本已变化，需要重新审批', 'conflict');
    }
  }

  #stageReplace(current: Snapshot, content: Buffer, signal?: AbortSignal): StagedFile {
    try {
      checkCancellation(signal);
      this.#sameTarget(current, this.#inspect(current.path));
      const metadata = this.#editableMetadata(current);
      // ditto replaces existing destinations, so keep the temporary file inside a private directory on the same volume.
      const directory = mkdtempSync(join(dirname(current.absolute), STAGING_PREFIX));
      return this.#prepareStage(directory, content, current, metadata);
    } catch (error) {
      if (error instanceof FileWriteNotApplied) throw error;
      throw new FileWriteNotApplied(reason(error), 'rejected');
    }
  }

  #publishReplacement(current: Snapshot, staged: StagedFile, signal?: AbortSignal): void {
    this.#publish(current, staged, signal, 'replace', () => {
      const recent = this.#inspect(current.path);
      this.#sameTarget(current, recent);
      if (this.#readBytes(recent).hash !== current.hash) throw new FileWriteNotApplied('文件基线已变化，需要重新审批', 'conflict');
      this.#writable(recent);
    });
  }

  #prepareStage(directory: string, content: Buffer, current?: Snapshot, metadata?: MacMetadata): StagedFile {
    const directoryStat = lstatSync(directory, { bigint: true });
    if (!directoryStat.isDirectory() || (directoryStat.mode & 0o077n)) throw new FileWriteNotApplied('暂存目录已变化', 'conflict');
    const temp = join(directory, STAGING_FILE);
    let staged: BigIntStats | undefined;
    try {
      if (metadata && current) {
        appleTool('/bin/chmod', ['-N', directory]);
        appleTool('/usr/bin/ditto', ['--noclone', '--rsrc', '--acl', '--extattr', '--qtn', current.absolute, temp]);
      }
      const flags = metadata ? constants.O_WRONLY : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
      const fd = openSync(temp, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        staged = fstatSync(fd, { bigint: true });
        if (!staged.isFile() || staged.nlink !== 1n) throw new Error('暂存文件不是普通文件');
        if (metadata) ftruncateSync(fd, 0);
        writeFileSync(fd, content);
        const original = current?.stat;
        if (original) {
          if (staged.uid !== original.uid || staged.gid !== original.gid) fchownSync(fd, Number(original.uid), Number(original.gid));
          if (staged.mode !== original.mode) fchmodSync(fd, Number(original.mode & 0o777n));
        }
        fsyncSync(fd);
        staged = fstatSync(fd, { bigint: true });
        if (original && (staged.uid !== original.uid || staged.gid !== original.gid || staged.mode !== original.mode ||
            (metadata && !sameMetadata(metadata, macMetadata(temp))))) {
          throw new Error('暂存文件无法保留原权限或 macOS 文件元数据');
        }
        return { directory, directoryStat, stat: staged };
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      this.#removeStaging(directory, directoryStat, staged);
      throw error;
    }
  }
}
