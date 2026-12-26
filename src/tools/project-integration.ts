import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, chownSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { lstat, open, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { withFileCommitLock } from './files';
import { runShell, SHELL_TIMEOUT_MS } from './shell';

export interface ProjectExecution {
  /** Private, persistent application storage owned by this exact session. */
  recoveryRoot: string;
}

export interface ProjectSandbox {
  readonly source: string;
  readonly draft: string;
  readonly scratch: string;
  /** Provided only to fixed Git plumbing, never to a workspace command. */
  readonly linkedGit?: LinkedGit;
  /** A verification draft has no live source overlays or Git access. */
  readonly snapshotOnly?: true;
}

export interface LinkedGit {
  readonly admin: string;
  readonly common: string;
  readonly ref?: string;
}

export interface ProjectPathChange {
  path: string;
  before: string | null;
  after: string | null;
  patch?: string;
}

export interface ProjectChangeReceipt {
  status: 'unchanged' | 'integrated' | 'conflict' | 'retained' | 'unknown';
  beforeVersion: string;
  integratedVersion?: string;
  changes: ProjectPathChange[];
  totalChanges: number;
  recovery?: string;
  reason?: string;
}

const maxFiles = 20_000;
const maxBytes = 256 * 1024 * 1024;
const maxFileBytes = 64 * 1024 * 1024;
const reviewChanges = 64;
const maxPatchBytes = 24_000;

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
const stamp = (stat: BigIntStats) => `${identity(stat)}:${stat.mode}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
const sameData = (a: BigIntStats, b: BigIntStats) =>
  identity(a) === identity(b) && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid &&
  a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.size === b.size;

function childOf(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

interface Entry {
  kind: 'file' | 'dir' | 'link' | 'overlay' | 'unsupported';
  value: string;
  mode: number;
  stat: BigIntStats;
}
interface Tree {
  entries: Map<string, Entry>;
  root: BigIntStats;
  git?: LinkedGit;
  metadata: Map<string, string | null>;
  version: string;
}

function overlay(name: string): boolean {
  return ['.git', 'node_modules'].includes(name.toLowerCase());
}

async function readRegular(file: string, stat: BigIntStats) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(stat)) throw Error('文件在复制前已变化');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw Error('文件在复制期间已变化');
      offset += result.bytesRead;
    }
    if (stamp(await handle.stat({ bigint: true })) !== stamp(stat)) throw Error('文件在复制期间已变化');
    return bytes;
  } finally {
    await handle.close();
  }
}

function gitPath(line: string, parent: string): string {
  if (!line || /[\x00-\x1f\x7f]/u.test(line)) throw Error('Git 工作树登记路径无效');
  return resolve(parent, line);
}

async function readGit(path: string, limit: bigint, metadata: Tree['metadata']) {
  const current = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  metadata.set(path, current ? stamp(current) : null);
  if (!current) return undefined;
  if (!current.isFile() || realpathSync.native(path) !== path) throw Error('Git 元数据路径无法核实');
  if (current.size > limit) return undefined;
  return readRegular(path, current);
}

function absoluteGitRef(directory: string, head: string): string | undefined {
  const ref = /^ref: (refs\/[^\r\n]+)\r?\n?$/.exec(head)?.[1];
  if (!ref || /[\x00-\x20\x7f\\]/u.test(ref) || ref.split('/').some((part) => !part || part === '.' || part === '..'))
    return undefined;
  return join(directory, ref);
}

/** Read the administrative files that Git registered for this exact workspace. */
async function linkedGit(path: string, pointer: Buffer, metadata: Tree['metadata']): Promise<LinkedGit> {
  const forward = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer.toString())?.[1];
  if (!forward) throw Error('Git 工作树没有有效登记');
  const admin = gitPath(forward, dirname(path));
  const worktrees = dirname(admin);
  const common = dirname(worktrees);
  const adminStat = await lstat(admin, { bigint: true });
  const commonStat = await lstat(common, { bigint: true });
  metadata.set(admin, stamp(adminStat));
  metadata.set(common, stamp(commonStat));
  if (basename(worktrees) !== 'worktrees' || !adminStat.isDirectory() || !commonStat.isDirectory() ||
      realpathSync.native(admin) !== admin || realpathSync.native(common) !== common)
    throw Error('Git 工作树登记目录不符合标准布局');
  const backlink = (await readGit(join(admin, 'gitdir'), 4096n, metadata))?.toString().replace(/\r?\n$/, '');
  const commonLink = (await readGit(join(admin, 'commondir'), 4096n, metadata))?.toString().replace(/\r?\n$/, '');
  if (!backlink || gitPath(backlink, admin) !== path || !commonLink || gitPath(commonLink, admin) !== common)
    throw Error('Git 工作树登记与当前项目不匹配');
  const headPath = join(admin, 'HEAD');
  const head = (await readGit(headPath, 4096n, metadata))?.toString();
  if (!head) throw Error('无法读取该 Git 工作树的 HEAD');
  const ref = absoluteGitRef(common, head);
  if (!ref && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\r?\n?$/.test(head)) throw Error('Git 工作树 HEAD 格式无效');
  return { admin, common, ref };
}

async function gitVersion(path: string, stat: BigIntStats, metadata: Tree['metadata'], validateLinked: boolean) {
  let git: LinkedGit | undefined;
  let pointer: Buffer | undefined;
  if (stat.isFile() && stat.size <= 4096n) {
    pointer = await readRegular(path, stat);
    if (validateLinked) git = await linkedGit(path, pointer, metadata);
    if (!git) return { version: digest(pointer) };
  }
  if (!stat.isDirectory() && !git) {
    if (validateLinked) throw Error('Git 工作树登记格式不可核实');
    return { version: stamp(stat) };
  }
  const head = (await readGit(join(git?.admin ?? path, 'HEAD'), 4096n, metadata))?.toString() ?? '';
  const ref = absoluteGitRef(git?.common ?? path, head);
  if (git && ref !== git.ref) throw Error('Git 工作树 HEAD 在读取期间已变化');
  const refPayload = ref && await readGit(ref, 4096n, metadata);
  const packedRef = join(git?.common ?? path, 'packed-refs');
  const packed = ref && !refPayload ? await readGit(packedRef, 2_000_000n, metadata) : undefined;
  const selectedPacked = git && ref && packed ? packed.toString().split('\n')
    .find((line) => line.endsWith(' ' + relative(git.common, ref))) : undefined;
  const index = join(git?.admin ?? path, 'index');
  const indexPayload = await readGit(index, 8_000_000n, metadata);
  const version = digest(JSON.stringify([pointer && digest(pointer), head,
    refPayload && digest(refPayload), git ? selectedPacked ?? metadata.get(packedRef) : packed && digest(packed),
    indexPayload ? digest(indexPayload) : metadata.get(index)]));
  return { version, git };
}

function treeVersion(entries: Map<string, Entry>, edit?: { path: string; hash: string }) {
  return digest(JSON.stringify([...entries].map(([path, row]) =>
    [path, row.kind, row.mode, edit?.path === path ? edit.hash : row.value])));
}

type ScanOptions = { draft?: string; base?: string; fromDraft?: true; snapshotOnly?: true };
async function scan(root: string, signal?: AbortSignal, options: ScanOptions = {}): Promise<Tree> {
  const initial = await lstat(root, { bigint: true });
  if (!initial.isDirectory() || realpathSync.native(root) !== root) throw Error('项目目录已变化');
  const entries = new Map<string, Entry>();
  const metadata: Tree['metadata'] = new Map();
  let git: LinkedGit | undefined;
  let bytesRead = 0;
  const walk = async (dir: string, dirStat: BigIntStats, prefix: string) => {
    signal?.throwIfAborted();
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      signal?.throwIfAborted();
      if (entries.size >= maxFiles) throw Error('项目文件较多，无法生成完整的隔离版本');
      const path = prefix ? join(prefix, name) : name;
      const absolute = join(dir, name);
      const destination = options.draft && join(options.draft, path);
      const saved = options.base && join(options.base, path);
      const stat = await lstat(absolute, { bigint: true });
      const mode = Number(stat.mode & 0o777n);
      if (options.snapshotOnly && (
        stat.dev !== initial.dev || name.toLowerCase() === 'node_modules' ||
        !(stat.isFile() || stat.isDirectory())
      )) throw Error('此项目需要依赖、链接或设备，无法建立独立构建副本。');
      if (overlay(name)) {
        let value: string;
        if (options.fromDraft) value = stat.isSymbolicLink() ? await readlink(absolute) : '';
        else if (name.toLowerCase() === '.git') {
          const gitSnapshot = await gitVersion(absolute, stat, metadata, !prefix);
          value = gitSnapshot.version;
          if (!prefix) git = gitSnapshot.git;
        } else value = stamp(stat);
        // The draft has a read-only reference to the exact original dependency or Git entry.
        if (destination && !options.snapshotOnly) await symlink(absolute, destination);
        entries.set(path, { kind: 'overlay', value, mode, stat });
        continue;
      }
      if (stat.isDirectory()) {
        entries.set(path, { kind: 'dir', value: '', mode, stat });
        if (destination) mkdirSync(destination, { mode: 0o700 });
        if (saved) mkdirSync(saved, { mode: 0o700 });
        await walk(absolute, stat, path);
        if (destination) chmodSync(destination, mode);
      } else if (stat.isSymbolicLink()) {
        const value = await readlink(absolute);
        if (destination) await symlink(value, destination);
        if (saved) await symlink(value, saved);
        entries.set(path, { kind: 'link', value, mode, stat });
      } else if (stat.isFile()) {
        bytesRead += Number(stat.size);
        if (stat.size > BigInt(maxFileBytes) || bytesRead > maxBytes)
          throw Error('项目文件超出可核验的隔离容量');
        const bytes = await readRegular(absolute, stat);
        if (destination) {
          await writeFile(destination, bytes, { flag: 'wx', mode });
          chmodSync(destination, mode);
          // Copy-on-write on APFS, with ordinary copying on other volumes. The command cannot mutate this base.
          if (saved) copyFileSync(destination, saved, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        }
        entries.set(path, { kind: 'file', value: digest(bytes), mode, stat });
      } else {
        entries.set(path, { kind: 'unsupported', value: stamp(stat), mode, stat });
      }
    }
    const after = await lstat(dir, { bigint: true });
    if (stamp(dirStat) !== stamp(after) || realpathSync.native(dir) !== dir)
      throw Error('项目在读取期间已变化，请核对后重试');
  };
  await walk(root, initial, '');
  const version = treeVersion(entries);
  return { entries, root: initial, version, metadata, git };
}

/** All the source and metadata marks captured before the shell's final authorization. */
function stillCurrent(root: string, snapshot: Tree): boolean {
  const matches = (path: string, expected: string | null) => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return (stat ? stamp(stat) : null) === expected;
  };
  return matches(root, stamp(snapshot.root)) && realpathSync.native(root) === root &&
    [...snapshot.entries].every(([path, entry]) => matches(join(root, path), stamp(entry.stat))) &&
    [...snapshot.metadata].every(([path, expected]) => matches(path, expected));
}

/** Identity of covered source files, Git metadata and dependency roots. */
export async function projectVersion(root: string, signal?: AbortSignal) {
  return (await scan(root, signal)).version;
}

export interface ProjectVerificationBaseline {
  /** The build inputs after exactly one proven edit to the version captured at its original dispatch. */
  editedVersion(path: string, beforeHash: string, afterHash: string): string | undefined;
}

export async function captureProjectVerification(root: string, signal: AbortSignal): Promise<ProjectVerificationBaseline> {
  const baseline = await scan(root, signal, { snapshotOnly: true });
  signal.throwIfAborted();
  if (!stillCurrent(root, baseline)) throw Error('构建输入已变化。');
  return {
    editedVersion(path, beforeHash, afterHash) {
      const original = baseline.entries.get(path);
      if (original?.kind === 'file' && original.value === beforeHash)
        return treeVersion(baseline.entries, { path, hash: afterHash });
    },
  };
}

export interface ProjectVerificationResult {
  status: 'verified' | 'failed' | 'unavailable' | 'stale';
  version?: string;
  exitCode?: number;
  durationMs?: number;
  /** Names a private subdirectory containing the draft, outputs and bounded receipt. */
  retainedId?: string;
}

export function supportsIsolatedBuild(command: string): boolean {
  return command === 'make build';
}

/** A read-only verification of the source project. This path has no publication callback. */
export async function verifyProjectBuild(options: {
  recoveryRoot: string;
  workspace: string;
  version: string;
  command: string;
  cwd: string;
  timeoutMs?: number;
  signal: AbortSignal;
  current(): boolean;
}): Promise<ProjectVerificationResult> {
  const { workspace, version, command, signal } = options;
  const current = () => !signal.aborted && options.current();
  if (!current()) return { status: 'stale' };
  if (!supportsIsolatedBuild(command) || childOf(workspace, options.recoveryRoot)) return { status: 'unavailable' };
  let operation: string | undefined;
  let retained = false;
  try {
    operation = mkdtempSync(join(privateDirectory(options.recoveryRoot), 'build-'));
    const draft = join(operation, 'draft');
    const scratch = join(operation, 'temp');
    mkdirSync(draft, { mode: 0o700 });
    mkdirSync(scratch, { mode: 0o700 });
    const initial = await scan(workspace, signal, { draft, snapshotOnly: true });
    if (!current() || initial.version !== version || !stillCurrent(workspace, initial))
      return { status: 'stale' };
    const result = await runShell({
      root: draft, projectSandbox: { source: workspace, draft, scratch, snapshotOnly: true }, command,
      cwd: options.cwd, signal, timeoutMs: Math.min(options.timeoutMs ?? SHELL_TIMEOUT_MS, SHELL_TIMEOUT_MS),
    });
    if ('blocked' in result) return { status: 'unavailable' };
    if (result.exitCode === null && !result.termination && !result.signal) return { status: 'unavailable' };
    retained = true;
    const receipt: ProjectVerificationResult = {
      status: 'stale', version: initial.version, durationMs: result.durationMs,
      retainedId: basename(operation), ...(result.exitCode !== null && { exitCode: result.exitCode }),
    };
    if (current()) {
      const final = await scan(workspace, signal, { snapshotOnly: true }).catch(() => undefined);
      if (current() && final?.version === version && stillCurrent(workspace, initial))
        receipt.status = !result.termination && !result.signal && result.exitCode === 0 ? 'verified' : 'failed';
    }
    saveJournal(operation, {
      ...receipt, command, cwd: options.cwd, output: result.output, truncated: result.truncated, termination: result.termination,
    });
    return receipt;
  } catch {
    return { status: retained || !current() ? 'stale' : 'unavailable' };
  } finally {
    if (operation && !retained) rmSync(operation, { force: true, recursive: true });
  }
}

function privateDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.() || realpathSync.native(path) !== path)
    throw Error('项目恢复目录不可用');
  return path;
}

function saveJournal(operation: string, state: Record<string, unknown>) {
  const temp = join(operation, 'journal.next');
  writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, join(operation, 'journal.json'));
}

function textPatch(path: string, before: Buffer, after: Buffer, creating: boolean): string | undefined {
  if (before.length + after.length > maxPatchBytes || before.includes(0) || after.includes(0)) return;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    const label = /[\p{Cc}\p{Cf}]/u.test(path) ? JSON.stringify(path) : path;
    const diff = createTwoFilesPatch(creating ? '/dev/null' : label, label, decoder.decode(before), decoder.decode(after), '', '', { context: 3, timeout: 100 });
    return diff && Buffer.byteLength(diff) <= maxPatchBytes ? diff : undefined;
  } catch {
    return undefined;
  }
}

function checkOriginal(root: string, baseline: Tree, path: string): bigint {
  let parent = root;
  let expected: BigIntStats | undefined = baseline.root;
  const parts = path.split(sep).slice(0, -1);
  for (const part of parts) {
    const stat = lstatSync(parent, { bigint: true });
    if (!stat.isDirectory() || (expected && identity(stat) !== identity(expected)) || realpathSync.native(parent) !== parent)
      throw Error('目标路径已变化');
    parent = join(parent, part);
    expected = baseline.entries.get(relative(root, parent))?.stat;
  }
  const stat = lstatSync(parent, { bigint: true });
  if (!stat.isDirectory() || (expected && identity(stat) !== identity(expected)) || realpathSync.native(parent) !== parent)
    throw Error('目标目录已变化');
  return stat.ino;
}

function createDirectory(root: string, path: string, baseline: Tree, mode: number) {
  const parent = dirname(join(root, path));
  const file = path.split(sep).at(-1)!;
  const previous = process.cwd();
  const expected = checkOriginal(root, baseline, path);
  process.chdir(parent);
  try {
    if (realpathSync.native('.') !== parent || lstatSync('.', { bigint: true }).ino !== expected)
      throw Error('目标目录在集成前发生变化');
    mkdirSync(file, { mode });
    chmodSync(file, mode);
  } finally {
    process.chdir(previous);
  }
}

function publishFile(root: string, path: string, before: Entry | undefined, after: Entry, draft: string, operation: string, baseline: Tree) {
  const target = join(root, path);
  const parent = dirname(target);
  const currentDirectory = process.cwd();
  const expectedParent = checkOriginal(root, baseline, path);
  const staged = join(draft, path);
  const replacement = join(operation, 'publish');
  const displaced = join(operation, 'before', path);
  const file = path.split(sep).at(-1)!;
  const bytes = readFileSync(staged);
  if (digest(bytes) !== after.value || realpathSync.native(staged) !== staged)
    throw Error('隔离文件在集成前发生变化');
  mkdirSync(dirname(displaced), { recursive: true, mode: 0o700 });
  withFileCommitLock(target, () => {
    process.chdir(parent);
    try {
      if (realpathSync.native('.') !== parent || lstatSync('.', { bigint: true }).ino !== expectedParent)
        throw Error('目标目录在集成前发生变化');
      if (before) {
        const original = lstatSync(file, { bigint: true });
        if (!original.isFile() || original.nlink !== 1n || (original.mode & 0o7000n) ||
            stamp(original) !== stamp(before.stat) || original.dev !== lstatSync(operation, { bigint: true }).dev)
          throw Error('原文件已变化、包含特殊权限或位于另一卷');
        // Moving the original keeps the actual inode, including a concurrent editor’s open writes.
        renameSync(file, displaced);
        try {
          if (!sameData(original, lstatSync(displaced, { bigint: true })) || digest(readFileSync(displaced)) !== before.value)
            throw Error('原文件在集成时发生并发修改');
          if (process.platform === 'darwin') {
            execFileSync('/usr/bin/ditto', ['--noclone', '--rsrc', '--acl', '--extattr', '--qtn', displaced, replacement],
              { stdio: 'ignore', timeout: 5000 });
          } else {
            copyFileSync(displaced, replacement, constants.COPYFILE_EXCL);
          }
          writeFileSync(replacement, bytes);
          const prepared = lstatSync(replacement, { bigint: true });
          if (prepared.uid !== original.uid || prepared.gid !== original.gid)
            chownSync(replacement, Number(original.uid), Number(original.gid));
          chmodSync(replacement, after.mode);
          if (!sameData(original, lstatSync(displaced, { bigint: true })))
            throw Error('原文件在集成时发生并发修改');
          // Never clobber a user-created replacement, including one published during the comparison.
          linkSync(replacement, file);
        } catch (error) {
          try {
            linkSync(displaced, file);
            unlinkSync(displaced);
          } catch { /* The original remains in the recovery journal if the destination is occupied. */ }
          throw error;
        }
      } else {
        writeFileSync(replacement, bytes, { flag: 'wx', mode: after.mode });
        chmodSync(replacement, after.mode);
        linkSync(replacement, file);
      }
    } finally {
      process.chdir(currentDirectory);
      rmSync(replacement, { force: true });
    }
  });
}

async function gitOverlap(paths: string[], tree: Tree, project: ProjectSandbox, base: string, signal: AbortSignal) {
  const existing = paths.filter((path) => tree.entries.get(path)?.kind === 'file');
  if (!existing.length || !tree.entries.has('.git')) return [];
  // These plumbing commands read index/tree objects only. They do not use working-tree filters.
  const inspect = (command: string) => runShell({
    root: project.draft, projectSandbox: { ...project, linkedGit: tree.git }, command,
    timeoutMs: 5000, maxBytes: 4 * 1024 * 1024, signal,
  });
  const [index, head] = await Promise.all([
    inspect('git -c core.fsmonitor=false ls-files --stage -z'),
    inspect('git -c core.fsmonitor=false ls-tree -r -z HEAD'),
  ]);
  if ('blocked' in index || 'blocked' in head || index.exitCode !== 0 || head.exitCode !== 0 || index.truncated || head.truncated)
    return existing;
  const records = (output: string, pattern: RegExp) => {
    const entries = new Map<string, { mode: string; hash: string }>();
    for (const record of output.split('\0')) {
      if (!record) continue;
      const match = pattern.exec(record);
      if (match) entries.set(match[3], { mode: match[1], hash: match[2] });
    }
    return entries;
  };
  const selected = records(index.output, /^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/);
  const committed = records(head.output, /^(\d{6}) (?:blob|commit|tree) ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/);
  return existing.filter((path) => {
    const staged = selected.get(path);
    const version = committed.get(path);
    if (!staged || staged.hash !== version?.hash || staged.mode !== version.mode) return true;
    const bytes = readFileSync(join(base, path));
    const algorithm = staged.hash.length === 40 ? 'sha1' : 'sha256';
    const content = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const mode = tree.entries.get(path)!.mode;
    return content !== staged.hash || ((mode & 0o100) !== 0) !== (staged.mode === '100755');
  });
}

export interface IntegratedResult<T> {
  result: T;
  change: ProjectChangeReceipt;
}

/** A command runs only in its draft. Publication never replays the command. */
export async function executeProject<T>(
  execution: ProjectExecution,
  root: string,
  signal: AbortSignal,
  run: (sandbox: ProjectSandbox) => Promise<T>,
  succeeded: (result: T) => boolean,
  canCommit?: (changed: boolean, paths?: readonly string[]) => Promise<boolean> | boolean,
): Promise<IntegratedResult<T>> {
  signal.throwIfAborted();
  if (childOf(root, execution.recoveryRoot)) throw Error('项目不能包含 Friend 的恢复目录');
  const operation = mkdtempSync(join(privateDirectory(execution.recoveryRoot), 'change-'));
  const draft = join(operation, 'draft');
  const base = join(operation, 'base');
  const scratch = join(operation, 'temp');
  const journal = { workspace: root, startedAt: Date.now() };
  saveJournal(operation, { ...journal, status: 'staging' });
  mkdirSync(draft, { mode: 0o700 });
  mkdirSync(base, { mode: 0o700 });
  mkdirSync(scratch, { mode: 0o700 });
  let baseline: Tree;
  try {
    baseline = await scan(root, signal, { draft, base });
  } catch (error) {
    rmSync(operation, { force: true, recursive: true });
    throw error;
  }
  saveJournal(operation, { ...journal, status: 'running', beforeVersion: baseline.version });
  const project = { source: root, draft, scratch };
  const result = await run(project);
  const change: ProjectChangeReceipt = {
    status: 'unknown', beforeVersion: baseline.version, changes: [], totalChanges: 0, recovery: operation,
  };
  const applied: string[] = [];
  try {
    const staged = await scan(draft, undefined, { fromDraft: true });
    const paths = [...new Set([...baseline.entries.keys(), ...staged.entries.keys()])];
    const changed = paths.filter((path) => {
      const before = baseline.entries.get(path);
      const after = staged.entries.get(path);
      if (before?.kind === 'overlay' && after?.kind === 'overlay')
        return after.value !== join(root, path);
      if (before?.kind === 'unsupported' && !after) return false; // Never copied or published.
      return before?.kind !== after?.kind || before?.value !== after?.value || before?.mode !== after?.mode;
    });
    change.totalChanges = changed.length;
    let remainingPatchBytes = maxPatchBytes;
    for (const path of changed.slice(0, reviewChanges)) {
      const before = baseline.entries.get(path);
      const after = staged.entries.get(path);
      const previous = before?.kind === 'file' && before.stat.size <= BigInt(remainingPatchBytes)
        ? readFileSync(join(base, path)) : undefined;
      const following = after?.kind === 'file' && after.stat.size <= BigInt(remainingPatchBytes)
        ? await readRegular(join(draft, path), after.stat) : undefined;
      const patch = following && (!before || previous) ? textPatch(path, previous ?? Buffer.alloc(0), following, !before) : undefined;
      const preview = patch && Buffer.byteLength(patch) <= remainingPatchBytes ? patch : undefined;
      if (preview) remainingPatchBytes -= Buffer.byteLength(preview);
      change.changes.push({ path, before: before?.value ?? null, after: after?.value ?? null, ...(preview && { patch: preview }) });
    }
    if (signal.aborted || !succeeded(result)) {
      change.status = 'retained';
      change.reason = '命令中断或失败，候选改动尚未集成。';
    } else {
      const live = await scan(root, signal);
      if (identity(live.root) !== identity(baseline.root) || live.version !== baseline.version) {
        change.status = 'conflict';
        change.reason = '运行期间项目发生了其他改动，原文件和隔离候选均已保留。';
      } else if (changed.length && live.root.dev !== lstatSync(operation, { bigint: true }).dev) {
        change.status = 'conflict';
        change.reason = '项目与恢复记录位于不同磁盘卷，保留候选以待集成。';
      } else if (changed.length > reviewChanges || changed.some((path) => {
        const before = baseline.entries.get(path);
        const after = staged.entries.get(path);
        return !after || (after.kind !== 'file' && after.kind !== 'dir') ||
          !!before && (before.kind !== 'file' || after.kind !== 'file');
      })) {
        change.status = 'conflict';
        change.reason = '候选包含删除、特殊文件、目录替换或大量改动，需核对后集成。';
      } else if ((await gitOverlap(changed, baseline, project, base, signal)).length) {
        change.status = 'conflict';
        change.reason = '候选触及有未提交内容或 Git 版本无法核实的已有文件。请核对差异后处理。';
      } else if (canCommit && !await canCommit(changed.length > 0, changed)) {
        change.status = 'conflict';
        change.reason = '会话权限或生效要求已变化，隔离候选等待重新核对。';
      } else if (!changed.length) {
        if (stillCurrent(root, live)) {
          change.status = 'unchanged';
          change.integratedVersion = live.version;
        } else {
          change.status = 'conflict';
          change.reason = '等待权限或 Git 核对期间项目已变化，请重新核验。';
        }
      } else {
        const appliedCurrent = withFileCommitLock(join(root, '.friend-project-integration'), () => {
          if (!stillCurrent(root, live)) return false;
          // The journal is durable before the first path can be displaced.
          saveJournal(operation, { ...journal, ...change, status: 'integrating', planned: changed });
          for (const path of changed) {
            signal.throwIfAborted();
            const after = staged.entries.get(path)!;
            if (after.kind === 'dir') {
              createDirectory(root, path, baseline, after.mode);
            } else {
              publishFile(root, path, baseline.entries.get(path), after, draft, operation, baseline);
            }
            applied.push(path);
          }
          return true;
        }, 'project');
        if (!appliedCurrent) {
          change.status = 'conflict';
          change.reason = '等待权限或 Git 核对期间项目已变化，隔离候选等待重新核对。';
        } else {
          const integrated = await scan(root, signal);
          const expected = new Map(baseline.entries);
          for (const path of changed) expected.set(path, staged.entries.get(path)!);
          const matches = expected.size === integrated.entries.size && [...expected].every(([path, row]) => {
            const actual = integrated.entries.get(path);
            return actual?.kind === row.kind && actual.value === row.value && actual.mode === row.mode;
          });
          if (!matches) throw Error('读取集成版本时发现额外变更');
          change.status = 'integrated';
          change.integratedVersion = integrated.version;
        }
      }
    }
  } catch (error) {
    change.status = 'unknown';
    change.reason = `项目集成结果待核对。${error instanceof Error ? error.message : '回读失败'}`;
  }
  if (change.status === 'unchanged' || change.status === 'retained' && !change.totalChanges) {
    rmSync(operation, { force: true, recursive: true });
    delete change.recovery;
  } else {
    saveJournal(operation, { ...journal, ...change, applied });
    // The journal and original inodes are sufficient after verified publication.
    if (change.status === 'integrated') {
      rmSync(draft, { force: true, recursive: true });
      rmSync(base, { force: true, recursive: true });
    }
    rmSync(scratch, { force: true, recursive: true });
  }
  return { result, change };
}

export function projectChangeSummary(change: ProjectChangeReceipt): string {
  if (change.status === 'unchanged') return '已核对当前项目集成版本。';
  if (change.status === 'integrated') return `已集成 ${change.totalChanges} 项改动，并回读集成版本。`;
  return change.reason ?? '存在待核对的项目改动。';
}

/** Interruption leaves a journal and the exact candidate or displaced files within this session’s recovery directory. */
export async function projectRecovery(execution: ProjectExecution, root: string, signal?: AbortSignal) {
  const directory = execution.recoveryRoot;
  const entries = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const journals: Record<string, unknown>[] = [];
  for (const name of entries) {
    signal?.throwIfAborted();
    if (!/^change-[\w-]+$/.test(name)) continue;
    const operation = join(directory, name);
    const journal = join(operation, 'journal.json');
    try {
      if (realpathSync.native(journal) !== journal) continue;
      const stat = await lstat(journal, { bigint: true });
      if (!stat.isFile() || stat.size > 2_000_000n) continue;
      const row = JSON.parse((await readRegular(journal, stat)).toString());
      if (row.workspace !== root || !Number.isSafeInteger(row.startedAt)) continue;
      const uncertain = ['staging', 'running', 'integrating'].includes(row.status);
      journals.push({ ...row, recovery: operation, ...(uncertain && { status: 'unknown', lastRecordedPhase: row.status }) });
    } catch { /* No authoritative journal for this entry. */ }
  }
  return journals.sort((a, b) => Number(b.startedAt) - Number(a.startedAt)).slice(0, 8);
}
