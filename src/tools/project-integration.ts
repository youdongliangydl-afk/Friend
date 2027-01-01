import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  accessSync, chmodSync, chownSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { lstat, open, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { versionedFileIdentity, WorkspaceFiles, withFileCommitLock } from './files';
import { runShell, SHELL_TIMEOUT_MS } from './shell';

export interface ProjectExecution {
  /** Private, persistent application storage owned by this exact session. */
  recoveryRoot: string;
  /** Host-issued operation binding for validating a local conflict receipt. */
  effectOperation?: string;
}

export interface ProjectSandbox {
  readonly source: string;
  readonly draft: string;
  readonly scratch: string;
  /** Provided only to fixed Git plumbing, never to a workspace command. */
  readonly linkedGit?: LinkedGit;
  /** A verification draft has no live source overlays or Git access. */
  readonly snapshotOnly?: true;
  /** A vetted npm build may use the private, offline npm runtime. */
  readonly npmBuild?: true;
}

export interface LinkedGit {
  readonly admin: string;
  readonly common: string;
  readonly ref?: string;
}

/** Transient preview for the final publish decision. Never written to the journal. */
export interface ProjectPublication {
  operationId: string;
  replacements: { path: string; before: string; after: string }[];
}

export interface ProjectPathChange {
  path: string;
  before: string | null;
  after: string | null;
  patch?: string;
  /** Hash of the post-publication file identity, never the device or inode itself. */
  afterIdentity?: string;
}

export interface ProjectChangeReceipt {
  status: 'unchanged' | 'integrated' | 'conflict' | 'retained' | 'unknown';
  beforeVersion: string;
  integratedVersion?: string;
  changes: ProjectPathChange[];
  totalChanges: number;
  recovery?: string;
  /** Exact finalized recovery journal, needed by the manual candidate review. */
  recoveryRecord?: string;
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
  worktree?: WorktreeGuard;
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

// Keep these marks in the host's receipt-bound journal only. A directory's
// mtime can change when Git operates on a sibling worktree.
type WorktreeGuard = {
  kind: 'plain' | 'git' | 'linked';
  marks: [string, string | null][];
};

function gitMark(stat: BigIntStats) {
  return stat.isDirectory() ? identity(stat) : stamp(stat);
}

function checkWorktree(guard: WorktreeGuard | undefined) {
  if (!guard?.marks.length) throw Error('缺少执行时的工作树记录，请保留候选并核对原项目。');
  for (const [path, expected] of guard.marks) {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if ((stat ? gitMark(stat) : null) !== expected || (stat && realpathSync.native(path) !== path))
      throw Error('工作树、分支或 Git 暂存区已变化，请回到原版本核对候选。');
  }
}

function treeVersion(entries: Map<string, Entry>, edit?: { path: string; hash: string }) {
  return digest(JSON.stringify([...entries].map(([path, row]) =>
    [path, row.kind, row.mode, edit?.path === path ? edit.hash : row.value])));
}

type WorkCheckScope = {
  current?: () => boolean;
  identity?: string;
};
type ScanOptions = { draft?: string; base?: string; fromDraft?: true; snapshotOnly?: true; workCheck?: WorkCheckScope };
const checkIdentity = (root: string, stat: BigIntStats) => digest(JSON.stringify([root, identity(stat)]));

async function scan(root: string, signal?: AbortSignal, options: ScanOptions = {}): Promise<Tree> {
  const workCheck = options.workCheck;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    if (workCheck?.current?.() === false) throw Error('项目核对已失效');
  };
  assertCurrent();
  const initial = await lstat(root, { bigint: true });
  if (!initial.isDirectory() || realpathSync.native(root) !== root) throw Error('项目目录已变化');
  if (workCheck?.identity && workCheck.identity !== checkIdentity(root, initial)) throw Error('工作树已变化');
  const entries = new Map<string, Entry>();
  const metadata: Tree['metadata'] = new Map();
  let git: LinkedGit | undefined;
  let worktree: WorktreeGuard = { kind: 'plain', marks: [[join(root, '.git'), null]] };
  let bytesRead = 0;
  let scopeBytes = 0;
  const walk = async (dir: string, dirStat: BigIntStats, prefix: string) => {
    assertCurrent();
    if (workCheck && realpathSync.native(dir) !== dir) throw Error('项目目录已变化');
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      assertCurrent();
      if (workCheck && overlay(name)) continue;
      if (entries.size >= (workCheck ? 6_000 : maxFiles)) throw Error('项目文件较多，无法生成完整的隔离版本');
      const path = prefix ? join(prefix, name) : name;
      if (workCheck) {
        scopeBytes += Buffer.byteLength(path);
        if (scopeBytes > 160_000 || path.length > 1024 ||
            /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || name !== name.trim() || name.endsWith('.'))
          throw Error('无法保存完整的测试范围');
      }
      const absolute = join(dir, name);
      const destination = options.draft && join(options.draft, path);
      const saved = options.base && join(options.base, path);
      const stat = await lstat(absolute, { bigint: true });
      const mode = Number(stat.mode & 0o777n);
      if (workCheck && (stat.dev !== initial.dev || realpathSync.native(absolute) !== absolute ||
          (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1n))))
        throw Error('测试输入包含无法核实的文件');
      if (options.snapshotOnly && (
        stat.dev !== initial.dev || name.toLowerCase() === 'node_modules' ||
        !(stat.isFile() || stat.isDirectory())
      )) throw Error('此项目需要依赖、链接或设备，无法建立独立构建副本。');
      if (overlay(name)) {
        let value: string;
        if (options.fromDraft) value = stat.isSymbolicLink() ? await readlink(absolute) : '';
        else if (name.toLowerCase() === '.git') {
          const marks: Tree['metadata'] = new Map();
          const gitSnapshot = await gitVersion(absolute, stat, marks, !prefix);
          for (const [key, mark] of marks) metadata.set(key, mark);
          value = gitSnapshot.version;
          if (!prefix) {
            git = gitSnapshot.git;
            const guard: WorktreeGuard['marks'] = [[absolute, gitMark(stat)]];
            for (const [key, mark] of marks) {
              const directory = key === git?.admin || key === git?.common;
              guard.push([key, directory && mark ? mark.split(':', 2).join(':') : mark]);
            }
            worktree = { kind: git ? 'linked' : 'git', marks: guard };
          }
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
        if (stat.size > BigInt(workCheck ? 8 * 1024 * 1024 : maxFileBytes) ||
            bytesRead > (workCheck ? 64 * 1024 * 1024 : maxBytes))
          throw Error('项目文件超出可核验的隔离容量');
        assertCurrent();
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
  return { entries, root: initial, version, metadata, git, worktree };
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

/** Proof of the checked workspace sources. Git administration and installed dependencies
 * are outside this source-version comparison. Nothing in the project is executed. */
const checksInputStamp = (marks: ReadonlyArray<readonly [string, string]>) => digest(JSON.stringify(marks));

export async function workCheckInputSnapshot(root: string, scope: WorkCheckScope = {}, signal?: AbortSignal) {
  const snapshot = await scan(root, signal, { workCheck: scope });
  const marks: [string, string][] = [['', stamp(snapshot.root)],
    ...[...snapshot.entries].map(([path, row]): [string, string] => [path, stamp(row.stat)])];
  const verify = async (currentSignal?: AbortSignal, currentScope = scope) => {
    for (const [path, expected] of marks) {
      currentSignal?.throwIfAborted();
      if (currentScope.current?.() === false) return false;
      const live = await lstat(join(root, path), { bigint: true }).catch(() => undefined);
      if (!live || stamp(live) !== expected) return false;
    }
    return realpathSync.native(root) === root;
  };
  if (!(await verify(signal))) throw Error('测试输入在核对期间有变化');
  const manifest = snapshot.entries.get('package.json');
  if (manifest?.kind !== 'file') throw Error('缺少测试规则');
  return {
    identity: checkIdentity(root, snapshot.root),
    version: snapshot.version,
    manifestHash: manifest.value,
    metadata: { inputs: checksInputStamp(marks), manifest: digest(stamp(manifest.stat)) },
    inputPaths: [...snapshot.entries.keys()],
    fileHash: (path: string) => {
      const entry = snapshot.entries.get(path);
      return entry?.kind === 'file' ? entry.value : undefined;
    },
    verify,
  };
}

interface FrozenWorkCheckScope {
  identity: string;
  inputPaths: readonly string[];
  metadata: { inputs: string; manifest: string; targetHash?: string };
  targetPath?: string;
  authorize: (path: string) => boolean;
  current: () => boolean;
}

/** Only the specifically approved target may be opened. Every other input
 * contributes just its original filesystem stamp and relative position. */
export async function verifyFrozenWorkCheck(root: string, scope: FrozenWorkCheckScope,
  signal: AbortSignal): Promise<'current' | 'stale' | 'unconfirmed'> {
  const check = () => {
    signal.throwIfAborted();
    if (!scope.current()) throw Error('项目核对已失效');
  };
  check();
  if (scope.targetPath && !scope.authorize(scope.targetPath)) return 'unconfirmed';
  const initial = await lstat(root, { bigint: true });
  if (!initial.isDirectory() || realpathSync.native(root) !== root || checkIdentity(root, initial) !== scope.identity)
    return 'unconfirmed';
  const manifest = await lstat(join(root, 'package.json'), { bigint: true }).catch(() => undefined);
  if (!manifest?.isFile() || digest(stamp(manifest)) !== scope.metadata.manifest) return 'unconfirmed';
  const marks: [string, string][] = [['', stamp(initial)]];
  const directories = new Set(['.']);
  let target: BigIntStats | undefined;
  for (const path of scope.inputPaths) {
    check();
    const parent = dirname(path);
    if (!directories.has(parent)) return 'unconfirmed';
    const absolute = join(root, path);
    const live = await lstat(absolute, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!live) return path === scope.targetPath ? 'stale' : 'unconfirmed';
    if (live.dev !== initial.dev || (!live.isFile() && !live.isDirectory()) ||
        (live.isFile() && live.nlink !== 1n)) return 'unconfirmed';
    if (live.isDirectory()) {
      if (realpathSync.native(absolute) !== absolute) return 'unconfirmed';
      directories.add(path);
    }
    if (path === scope.targetPath) target = live;
    marks.push([path, stamp(live)]);
  }
  check();
  if (scope.targetPath) {
    const path = scope.targetPath;
    if (!scope.metadata.targetHash || !target?.isFile() || target.size > 8n * 1024n * 1024n ||
        !scope.authorize(path)) return 'unconfirmed';
    const absolute = join(root, path);
    if (realpathSync.native(absolute) !== absolute) return 'unconfirmed';
    check();
    if (digest(await readRegular(absolute, target)) !== scope.metadata.targetHash) return 'stale';
  }
  if (checksInputStamp(marks) !== scope.metadata.inputs) return 'unconfirmed';
  // Reject a result when a previously inspected entry changed during the scan.
  for (const [path, expected] of marks) {
    check();
    const live = await lstat(join(root, path), { bigint: true }).catch(() => undefined);
    if (!live || stamp(live) !== expected) return 'unconfirmed';
  }
  check();
  return 'current';
}

export interface ProjectVerificationBaseline {
  /** The build inputs after exactly one proven edit to the version captured at its original dispatch. */
  editedVersion(path: string, beforeHash: string, afterHash: string): string | undefined;
}

type BuildCoordinates = { command: string; cwd: string };

function npmBuildScript(command: string): 'build' | 'check' | undefined {
  if (command === 'npm run build') return 'build';
  if (command === 'npm run check') return 'check';
}

/** npm may replay a single local JavaScript entry point with no alternate shell or lifecycle hooks. */
async function npmBuildEntry(root: string, tree: Tree, build: BuildCoordinates, scriptName: 'build' | 'check') {
  const directory = resolve(root, build.cwd);
  if (isAbsolute(build.cwd) || !childOf(root, directory)) return;
  const paths = [...tree.entries.keys()].map((path) => path.toLowerCase());
  if (paths.some((path) => basename(path) === '.npmrc')) return;
  // An enclosing package can silently change npm's workspace and script selection.
  for (let parent = directory; parent !== root;) {
    parent = dirname(parent);
    if (paths.includes(join(relative(root, parent), 'package.json').toLowerCase())) return;
  }
  const manifestPath = join(relative(root, directory), 'package.json');
  const manifestFile = tree.entries.get(manifestPath);
  if (manifestFile?.kind !== 'file') return;
  const manifest = JSON.parse((await readRegular(join(root, manifestPath), manifestFile.stat)).toString());
  if (!manifest || typeof manifest !== 'object' || manifest.workspaces !== undefined ||
      ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']
        .some((name) => manifest[name] != null && (typeof manifest[name] !== 'object' || Object.keys(manifest[name]).length > 0))) return;
  const scripts = manifest.scripts;
  if (!scripts || typeof scripts !== 'object' || Object.hasOwn(scripts, 'pre' + scriptName) ||
      Object.hasOwn(scripts, 'post' + scriptName)) return;
  const script: unknown = scripts[scriptName];
  if (typeof script !== 'string') return;
  const match = /^node (?:\.\/)?((?:\w[\w.-]*\/)*\w[\w.-]*\.[cm]?js)$/.exec(script);
  if (!match || match[0] !== script) return;
  const entry = join(relative(root, directory), match[1]!);
  if (tree.entries.get(entry)?.kind === 'file') return { entry, manifestPath };
}

export async function captureProjectVerification(
  root: string, signal: AbortSignal, build?: BuildCoordinates,
): Promise<ProjectVerificationBaseline> {
  const baseline = await scan(root, signal, { snapshotOnly: true });
  const scriptName = build && npmBuildScript(build.command);
  const npm = build && scriptName ? await npmBuildEntry(root, baseline, build, scriptName) : undefined;
  if (scriptName && !npm) throw Error('npm 构建配置不适合隔离复验。');
  signal.throwIfAborted();
  if (!stillCurrent(root, baseline)) throw Error('构建输入已变化。');
  return {
    editedVersion(path, beforeHash, afterHash) {
      const original = baseline.entries.get(path);
      if (path !== npm?.entry && path !== npm?.manifestPath && original?.kind === 'file' && original.value === beforeHash)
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
  return command === 'make build' || !!npmBuildScript(command);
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
    const scriptName = npmBuildScript(command);
    if (scriptName) {
      const npm = await npmBuildEntry(workspace, initial, options, scriptName);
      if (!current() || !stillCurrent(workspace, initial)) return { status: 'stale' };
      if (!npm) return { status: 'unavailable' };
    }
    const result = await runShell({
      root: draft, projectSandbox: { source: workspace, draft, scratch, snapshotOnly: true, ...(scriptName && { npmBuild: true as const }) }, command,
      cwd: options.cwd, signal, timeoutMs: Math.min(options.timeoutMs ?? SHELL_TIMEOUT_MS, SHELL_TIMEOUT_MS),
    });
    if ('blocked' in result) return { status: 'unavailable' };
    if (result.exitCode === null && !result.termination && !result.signal) return { status: 'unavailable' };
    if (scriptName && (result.exitCode === 126 || result.exitCode === 127)) return { status: 'unavailable' };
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
  const content = JSON.stringify(state, null, 2) + '\n';
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, join(operation, 'journal.json'));
  return digest(content);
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

function checkOriginal(root: string, baseline: Tree, path: string): string {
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
  return identity(stat);
}

function createDirectory(root: string, path: string, baseline: Tree, mode: number) {
  const parent = dirname(join(root, path));
  const file = path.split(sep).at(-1)!;
  const previous = process.cwd();
  const expected = checkOriginal(root, baseline, path);
  process.chdir(parent);
  try {
    if (realpathSync.native('.') !== parent || identity(lstatSync('.', { bigint: true })) !== expected)
      throw Error('目标目录在集成前发生变化');
    mkdirSync(file, { mode });
    chmodSync(file, mode);
  } finally {
    process.chdir(previous);
  }
}

function publishFile(root: string, path: string, before: Entry | undefined, after: Entry, draft: string, operation: string, baseline: Tree,
  assertAuthorized?: () => void) {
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
  return withFileCommitLock(target, () => {
    process.chdir(parent);
    try {
      if (realpathSync.native('.') !== parent || identity(lstatSync('.', { bigint: true })) !== expectedParent)
        throw Error('目标目录在集成前发生变化');
      assertAuthorized?.();
      if (before) {
        const original = lstatSync(file, { bigint: true });
        if (!original.isFile() || original.nlink !== 1n || (original.mode & 0o7000n) ||
            stamp(original) !== stamp(before.stat) || original.dev !== lstatSync(operation, { bigint: true }).dev)
          throw Error('原文件已变化、包含特殊权限或位于另一卷');
        // Moving the original keeps the actual inode, including a concurrent editor’s open writes.
        renameSync(file, displaced);
        try {
          const displacedStat = lstatSync(displaced, { bigint: true });
          if (!sameData(original, displacedStat) || digest(readFileSync(displaced)) !== before.value)
            throw Error('原文件在集成时发生并发修改');
          if (process.platform === 'darwin') {
            execFileSync('/usr/bin/ditto', ['--noclone', '--rsrc', '--acl', '--extattr', '--qtn', displaced, replacement],
              { stdio: 'ignore', timeout: 5000 });
          } else {
            copyFileSync(displaced, replacement, constants.COPYFILE_EXCL);
          }
          writeFileSync(replacement, bytes, { flush: true });
          const prepared = lstatSync(replacement, { bigint: true });
          if (prepared.uid !== original.uid || prepared.gid !== original.gid)
            chownSync(replacement, Number(original.uid), Number(original.gid));
          chmodSync(replacement, after.mode);
          if (stamp(displacedStat) !== stamp(lstatSync(displaced, { bigint: true })))
            throw Error('原文件在集成时发生并发修改');
          assertAuthorized?.();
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
        writeFileSync(replacement, bytes, { flag: 'wx', mode: after.mode, flush: true });
        chmodSync(replacement, after.mode);
        assertAuthorized?.();
        linkSync(replacement, file);
      }
      return identity(lstatSync(replacement, { bigint: true }));
    } finally {
      process.chdir(currentDirectory);
      rmSync(replacement, { force: true });
    }
  });
}

async function gitOverlap(paths: string[], tree: Tree, project: ProjectSandbox, base: string, signal: AbortSignal) {
  if (!paths.length || tree.worktree?.kind === 'plain') return [];
  if (!tree.entries.has('.git')) return paths;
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
    return paths;
  const records = (output: string, pattern: RegExp) => {
    const entries = new Map<string, { mode: string; hash: string }>();
    for (const record of output.split('\0')) {
      if (!record) continue;
      const match = pattern.exec(record);
      // An unresolved index, unreadable name or mixed diagnostic output
      // cannot establish that a missing file is safe to recreate.
      if (!match || match[3].includes('\uFFFD') || entries.has(match[3])) return;
      entries.set(match[3], { mode: match[1], hash: match[2] });
    }
    return entries;
  };
  const selected = records(index.output, /^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/);
  const committed = records(head.output, /^(\d{6}) (?:blob|commit|tree) ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/);
  if (!selected || !committed) return paths;
  const key = (path: string) => path.normalize('NFC').toLowerCase();
  const tracked = new Set<string>();
  if (paths.some(path => !tree.entries.has(path))) {
    for (const path of [...selected.keys(), ...committed.keys()]) {
      // Include parent directories so a file cannot replace a removed subtree.
      let name = key(path);
      while (name !== '.' && !tracked.has(name)) {
        tracked.add(name);
        name = dirname(name);
      }
    }
  }
  return paths.filter((path) => {
    if (!tree.entries.has(path)) return tracked.has(key(path));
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
  canCommit?: (changed: boolean, paths?: readonly string[], review?: ProjectPublication) => Promise<boolean> | boolean,
): Promise<IntegratedResult<T>> {
  signal.throwIfAborted();
  if (childOf(root, execution.recoveryRoot)) throw Error('项目不能包含 Friend 的恢复目录');
  const operation = mkdtempSync(join(privateDirectory(execution.recoveryRoot), 'change-'));
  const draft = join(operation, 'draft');
  const base = join(operation, 'base');
  const scratch = join(operation, 'temp');
  const journal = { workspace: root, startedAt: Date.now(), workspaceIdentity: undefined as string | undefined,
    ...(execution.effectOperation && { effectOperation: execution.effectOperation }) };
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
  journal.workspaceIdentity = identity(baseline.root);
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
    let previewBudget = maxPatchBytes;
    const replacements: ProjectPublication['replacements'] = [];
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
      // Exact, bounded text only. A patch is a summary, not approval for a
      // binary change, permission change or a truncated replacement.
      if (execution.effectOperation && before?.kind === 'file' && after?.kind === 'file' &&
          previous && following && before.mode === after.mode && previous.length + following.length <= previewBudget &&
          !previous.includes(0) && !following.includes(0) && digest(previous) === before.value &&
          digest(following) === after.value && Buffer.from(previous.toString()).equals(previous) &&
          Buffer.from(following.toString()).equals(following)) {
        replacements.push({path, before:previous.toString(), after:following.toString()});
        previewBudget -= previous.length + following.length;
      }
      change.changes.push({ path, before: before?.value ?? null, after: after?.value ?? null, ...(preview && { patch: preview }) });
    }
    if (signal.aborted || !succeeded(result)) {
      change.status = 'retained';
      change.reason = '命令中断或失败，候选改动尚未集成。';
    } else {
      const live = await scan(root, signal);
      if (identity(live.root) !== identity(baseline.root) || live.version !== baseline.version ||
          JSON.stringify(live.worktree) !== JSON.stringify(baseline.worktree)) {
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
        change.reason = '候选涉及未提交的改动、已删除的路径或无法核实的 Git 版本。请核对差异后处理。';
      } else if (canCommit && !await canCommit(changed.length > 0, changed,
          execution.effectOperation && replacements.length ? { operationId: execution.effectOperation, replacements } : undefined)) {
        change.status = 'conflict';
        change.reason = '写回未获确认，或会话权限和生效要求已变化。隔离候选等待重新核对。';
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
            checkWorktree(baseline.worktree);
            const after = staged.entries.get(path)!;
            if (after.kind === 'dir') {
              createDirectory(root, path, baseline, after.mode);
            } else {
              publishFile(root, path, baseline.entries.get(path), after, draft, operation, baseline,
                () => checkWorktree(baseline.worktree));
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
          if (!matches || identity(integrated.root) !== identity(baseline.root) || !stillCurrent(root, integrated))
            throw Error('读取集成版本时发现额外变更');
          checkWorktree(baseline.worktree);
          change.status = 'integrated';
          change.integratedVersion = integrated.version;
          for (const item of change.changes) {
            const file = integrated.entries.get(item.path);
            if (file?.kind === 'file') item.afterIdentity = digest(versionedFileIdentity(identity(integrated.root), file.stat));
          }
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
    const recoveryRecord = saveJournal(operation, { ...journal, ...change, applied, worktree: baseline.worktree,
      ...(change.status === 'conflict' && !applied.length && { choiceVersion:1 }) });
    if (change.status !== 'unknown') change.recoveryRecord = recoveryRecord;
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
  const owner = await lstat(root, { bigint: true });
  if (!owner.isDirectory() || realpathSync.native(root) !== root) return [];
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
      if (row.workspace !== root || !Number.isSafeInteger(row.startedAt) ||
          (row.workspaceIdentity && row.workspaceIdentity !== identity(owner))) continue;
      const uncertain = ['staging', 'running', 'integrating'].includes(row.status);
      delete row.worktree; // private metadata paths are never returned to the tool
      journals.push({ ...row, recovery: operation, ...(uncertain && { status: 'unknown', lastRecordedPhase: row.status }) });
    } catch { /* No authoritative journal for this entry. */ }
  }
  return journals.sort((a, b) => Number(b.startedAt) - Number(a.startedAt)).slice(0, 8);
}

export const projectCandidateTextLimit = 128 * 1024;
const candidateHash = /^[0-9a-f]{64}$/u;

function candidatePath(path: string) {
  if (typeof path !== 'string' || path.length > 512 || /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
      /^[a-z]:/iu.test(path) || path.split('/').some((part) => !part || part !== part.trim() ||
        part.startsWith('.') || part.startsWith('~') || overlay(part)))
    throw Error('仅支持项目内明确的普通文件路径。');
  return path;
}

function candidateSnapshot(root: string, path: string) {
  const absolute = join(root, path);
  const stat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  const file = new WorkspaceFiles(root, { canonicalRoot: true }).readVersionedSnapshot(path, projectCandidateTextLimit);
  if (file.path.normalize('NFC') !== path.normalize('NFC') || file.bytes.includes(0) ||
      stamp(stat) !== stamp(lstatSync(absolute, { bigint: true })))
    throw Error('不是可安全核对的 UTF-8 文本文件。');
  return { stat, bytes: file.bytes, sha256: file.hash,
    text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes) };
}

function candidateDirectories(workspace: string, path: string) {
  const root = lstatSync(workspace, { bigint: true });
  const entries = new Map<string, Entry>();
  if (!root.isDirectory() || realpathSync.native(workspace) !== workspace) throw Error('项目目录已变化。');
  const parts = path.split('/').slice(0, -1);
  let parent = workspace;
  for (const part of parts) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory() || realpathSync.native(parent) !== parent) throw Error('目标文件需要已有且可安全访问的项目目录。');
    entries.set(relative(workspace, parent), { kind: 'dir', value: '', mode: Number(stat.mode & 0o777n), stat });
  }
  return { root, entries };
}

/** Sources are the exact bytes from a finalized recovery journal and a trusted session receipt. */
function retainedRecord(execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt) {
  const recovery = receipt.recovery;
  if (!isAbsolute(workspace) || typeof recovery !== 'string' ||
      !['conflict','retained','integrated'].includes(receipt.status) ||
      !receipt.recoveryRecord || !candidateHash.test(receipt.recoveryRecord) ||
      dirname(recovery) !== execution.recoveryRoot || !/^change-[A-Za-z0-9_-]+$/u.test(basename(recovery)))
    throw Error('此回执没有可核对的保留候选。');
  const recoveryStat = lstatSync(recovery, { bigint: true });
  if (!recoveryStat.isDirectory() || realpathSync.native(recovery) !== recovery ||
      process.getuid === undefined || recoveryStat.uid !== BigInt(process.getuid()) || (recoveryStat.mode & 0o077n))
    throw Error('恢复记录目录不可用。');
  const summary = new WorkspaceFiles(recovery, { canonicalRoot: true }).readText('journal.json', 2_000_000);
  if (summary.hash !== receipt.recoveryRecord) throw Error('恢复日志与会话回执不同，无法核对候选。');
  const record = JSON.parse(summary.content) as ProjectChangeReceipt & { choiceVersion?: number; workspace?: string; workspaceIdentity?: string; worktree?: WorktreeGuard; startedAt?: number };
  if (record?.workspace !== workspace || !record.workspaceIdentity || record.recovery !== recovery ||
      record.status !== receipt.status || record.beforeVersion !== receipt.beforeVersion || !candidateHash.test(record.beforeVersion) ||
      record.integratedVersion !== receipt.integratedVersion || record.totalChanges !== receipt.totalChanges ||
      !Array.isArray(record.changes) || !Array.isArray(receipt.changes) ||
      record.changes.length !== receipt.changes.length || record.changes.some((item, i) =>
        item.path !== receipt.changes[i].path || item.before !== receipt.changes[i].before ||
        item.after !== receipt.changes[i].after || item.afterIdentity !== receipt.changes[i].afterIdentity))
    throw Error('恢复记录属于其他项目、版本或执行。');
  const root = lstatSync(workspace, { bigint: true });
  if (!root.isDirectory() || realpathSync.native(workspace) !== workspace || identity(root) !== record.workspaceIdentity)
    throw Error('项目已更换，无法使用旧候选。');
  checkWorktree(record.worktree);
  return { record, recovery, recoveryStat, summary };
}

/** A finalized conflict is conclusive only for this one isolated publication.
 * It does not authorize repeating the command, integrating the candidate or
 * assuming that a crash, cancellation or nonzero exit had no effect. */
export function confirmedProjectHold(
  execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt,
) {
  if (!execution.effectOperation || !candidateHash.test(execution.effectOperation) ||
      receipt.status !== 'conflict' || receipt.integratedVersion !== undefined) return false;
  try {
    const { record } = retainedRecord(execution, workspace, receipt);
    const binding = record as typeof record & { effectOperation?: string; applied?: string[] };
    return binding.effectOperation === execution.effectOperation &&
      Array.isArray(binding.applied) && binding.applied.length === 0;
  } catch { return false; }
}

/** Metadata only. The host must supply a trusted execution receipt. retainedRecord
 * authenticates the journal against that receipt before reading any Git marks.
 * Neither project traversal nor reading candidate file contents is needed here. */
export function retainedProjectChangeInTurn(
  execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt, since: number, at: number,
) {
  if ((receipt.status !== 'conflict' && receipt.status !== 'retained') || receipt.integratedVersion !== undefined ||
      !Number.isSafeInteger(receipt.totalChanges) || receipt.totalChanges <= 0 ||
      !Array.isArray(receipt.changes) || receipt.changes.length !== Math.min(reviewChanges, receipt.totalChanges))
    return false;
  const { record } = retainedRecord(execution, workspace, receipt);
  return typeof record.startedAt === 'number' && Number.isSafeInteger(record.startedAt) &&
    since <= record.startedAt && record.startedAt <= at;
}

// A user-named in-place edit requires an original file and a finalized, same-session
// publication journal. Neither a new file nor a worker's narrative establishes this.
export function requireIntegratedEdit(
  execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt,
  path: string, since: number, at: number,
) {
  const { record } = retainedRecord(execution, workspace, receipt);
  const matches = record.changes.filter(item => item.path === path);
  const target = matches[0];
  if (record.status !== 'integrated' || !candidateHash.test(record.integratedVersion ?? '') ||
      typeof record.startedAt !== 'number' || !Number.isSafeInteger(record.startedAt) || !(since <= record.startedAt && record.startedAt <= at) ||
      matches.length !== 1 || !candidateHash.test(target.before ?? '') || !candidateHash.test(target.afterIdentity ?? ''))
    throw Error('本轮未取得原件修改的集成记录。');
}

export function loadRetainedProjectCandidate(execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt, path: string) {
  candidatePath(path);
  if (receipt.status === 'integrated') throw Error('已集成的回执仅供核对，不可重写。');
  const { record, recovery, recoveryStat, summary } = retainedRecord(execution, workspace, receipt);
  const matches = receipt.changes.filter((item) => item.path === path);
  const recorded = record.changes.filter((item) => item.path === path);
  const item = matches[0];
  if (matches.length !== 1 || recorded.length !== 1 || !item.after || !candidateHash.test(item.after) ||
      (item.before !== null && !candidateHash.test(item.before)) || item.before === item.after ||
      recorded[0].before !== item.before || recorded[0].after !== item.after)
    throw Error('这份文件没有本次真实文本改动的回执。');

  const original = candidateSnapshot(join(recovery, 'base'), path);
  const candidate = candidateSnapshot(join(recovery, 'draft'), path);
  if ((original?.sha256 ?? null) !== item.before || !candidate || candidate.sha256 !== item.after)
    throw Error('原始文件或保留候选已发生变化。');
  const { root, entries } = candidateDirectories(workspace, path);
  if (identity(root) !== record.workspaceIdentity) throw Error('项目已更换，无法使用旧候选。');
  const current = candidateSnapshot(workspace, path);
  const baseline: Tree = { root, entries, metadata: new Map(), version: receipt.beforeVersion, worktree: record.worktree };
  const parent = entries.get(dirname(path))?.stat ?? root;
  const revision = digest(JSON.stringify([workspace, recovery, identity(recoveryStat), summary.hash, path,
    identity(root), [...entries.values()].map(({ stat }) => identity(stat)),
    original && stamp(original.stat), stamp(candidate.stat),
    current ? [stamp(current.stat), current.sha256] : stamp(parent)]));
  return { workspace, recovery, revision, receiptHash: summary.hash, path, original, current, candidate, baseline,
    // Existing manually reviewed archives retain their original behavior.
    conflict: receipt.status === 'conflict' && record.choiceVersion === 1 };
}

type RetainedFile = ReturnType<typeof loadRetainedProjectCandidate>;

export type RetainedFileDecision =
  | { state: 'pending' | 'uncertain' }
  | { state: 'resolved'; action: 'keep' | 'stop' | 'copy' | 'merge'; path: string; sha256: string };

/** One decision per original path in a finalized conflict. Work and Personal share the
 * existing write journal. An interrupted write stays uncertain even if bytes match. */
export function retainedFileDecision(file: RetainedFile): RetainedFileDecision {
  const { recovery, workspace, receiptHash, candidate, path: source } = file;
  const files = new WorkspaceFiles(recovery, { canonicalRoot: true });
  const choice = 'choice-' + digest(source);
  const folders = readdirSync(recovery).filter(name => name === choice || /^review-[a-f0-9]{64}$/u.test(name));
  const uncertain = { state: 'uncertain' } as const;
  if (folders.length > 256) return uncertain;
  let result: RetainedFileDecision | undefined;
  for (const name of folders) {
    try {
      const row = JSON.parse(files.readText(join(name, 'journal.json'), 16_384).content);
      const { sourcePath, path, action, revision, after, appliedAt } = row;
      if (typeof sourcePath !== 'string' || row.workspace !== workspace || row.receipt !== receiptHash ||
          !candidateHash.test(revision) || !candidateHash.test(after)) return uncertain;
      if (name !== choice && sourcePath !== source) continue;
      if (sourcePath !== source || result || row.status !== 'applied' ||
          !Number.isSafeInteger(appliedAt) || appliedAt <= 0) return uncertain;
      if (name === choice) {
        if ((action !== 'keep' && action !== 'stop') || path !== source || row.candidate !== candidate.sha256)
          return uncertain;
      } else if (name !== 'review-' + digest(JSON.stringify([revision, path, action])) ||
          (action === 'merge' ? path !== source : action !== 'save-copy' || after !== candidate.sha256 ||
            path === source || dirname(candidatePath(path)) !== dirname(source))) return uncertain;
      result = { state: 'resolved', action: action === 'save-copy' ? 'copy' : action, path, sha256: after };
    } catch { return uncertain; }
  }
  return result ?? { state: 'pending' };
}

/** A no-write answer is itself the receipt. No application or command is inferred. */
export function keepRetainedProjectFile(file: RetainedFile, action: 'keep' | 'stop', assertCurrent: () => void) {
  const { workspace, recovery, receiptHash, path, current, candidate, revision } = file;
  if (!file.conflict || !current || (action !== 'keep' && action !== 'stop')) throw Error('文件冲突已变化。');
  return withFileCommitLock(join(workspace, '.friend-project-integration'), () => {
    assertCurrent();
    if (retainedFileDecision(file).state !== 'pending') throw Error('这项确认已使用或执行结果待核对。');
    const directory = join(recovery, 'choice-' + digest(path));
    mkdirSync(directory, { mode: 0o700 });
    saveJournal(directory, { workspace, sourcePath: path, path, action, revision, receipt: receiptHash,
      status: 'applied', appliedAt: Date.now(), after: current.sha256, candidate: candidate.sha256 });
  }, 'project');
}

export interface CandidateResolution {
  sourcePath: string;
  path: string;
  action: 'merge' | 'save-copy';
  state: 'matches' | 'changed' | 'uncertain';
  appliedAt?: number;
}

/** Read-only snapshot for one receipt. Never infer integration from a copy or an interrupted write. */
export async function inspectProjectResolutions(
  execution: ProjectExecution, workspace: string, receipt: ProjectChangeReceipt, current: () => boolean,
) {
  const { recovery, record, summary } = retainedRecord(execution, workspace, receipt);
  const tree = await scan(workspace);
  if (!current() || identity(tree.root) !== record.workspaceIdentity)
    throw Error('项目或授权已变化，请重新核对。');
  const resolutions: CandidateResolution[] = [];
  const reviews = readdirSync(recovery).filter(name => /^review-[a-f0-9]{64}$/u.test(name));
  const files = new WorkspaceFiles(recovery, { canonicalRoot: true });
  let incomplete = reviews.length > 256;
  for (const name of reviews.slice(0, 256)) {
    try {
      const row = JSON.parse(files.readText(join(name, 'journal.json'), 16_384).content);
      const { sourcePath, path, action, revision, after, appliedAt } = row;
      const item = record.changes.find(entry => entry.path === sourcePath);
      if (!item?.after || row.workspace !== workspace || !candidateHash.test(revision) || !candidateHash.test(after) ||
          name !== 'review-' + digest(JSON.stringify([revision, path, action])) ||
          (action === 'merge' ? path !== sourcePath : action !== 'save-copy' || after !== item.after ||
            path === sourcePath || dirname(candidatePath(path)) !== dirname(candidatePath(sourcePath)))) {
        incomplete = true;
        continue;
      }
      const live = tree.entries.get(path);
      const applied = row.status === 'applied' && row.receipt === summary.hash &&
        Number.isSafeInteger(appliedAt) && appliedAt > 0;
      resolutions.push({ sourcePath, path, action, ...(applied && { appliedAt }),
        state: !applied ? 'uncertain' : live?.kind === 'file' && live.value === after ? 'matches' : 'changed' });
    } catch { incomplete = true; }
  }
  return {
    version: tree.version, kind: tree.worktree!.kind, resolutions, incomplete,
    // A missing draft file is a deletion proposal, never proof of a published deletion.
    deletionState(file: ProjectPathChange) {
      if (file.after !== null || !file.before || !candidateHash.test(file.before)) return 'unavailable' as const;
      const live = tree.entries.get(file.path);
      if (!live) return 'delete-missing' as const;
      return live.kind === 'file' && live.value === file.before ? 'delete-kept' as const : 'delete-changed' as const;
    },
    matchesPublished(file: ProjectPathChange) {
      const entry = tree.entries.get(file.path);
      return record.status === 'integrated' && (entry?.kind === 'file' || entry?.kind === 'dir') &&
        entry.value === file.after;
    },
    assertCurrent() {
      if (!current() || !stillCurrent(workspace, tree) ||
          retainedRecord(execution, workspace, receipt).summary.hash !== summary.hash ||
          readdirSync(recovery).filter(name => name.startsWith('review-')).length !== reviews.length)
        throw Error('核对期间项目或记录已变化，请重新读取。');
    },
  };
}

/** Publish just one explicitly confirmed file. The original recovery record remains immutable. */
export function publishRetainedProjectFile(
  selected: ReturnType<typeof loadRetainedProjectCandidate>, action: 'merge' | 'save-copy', path: string, text: string,
  assertAuthorized: () => void,
) {
  const { workspace, baseline, recovery, current } = selected;
  const bytes = Buffer.from(text, 'utf8');
  const sha256 = digest(bytes);
  const target = join(workspace, candidatePath(path));
  if (action === 'merge' ? path !== selected.path : path === selected.path || dirname(path) !== dirname(selected.path))
    throw Error('副本必须是同一目录下的新文件。');
  if (bytes.length > projectCandidateTextLimit) throw Error('合并结果超出安全文本大小。');
  const old = action === 'merge' ? current : undefined;
  return withFileCommitLock(join(workspace, '.friend-project-integration'), () => {
    assertAuthorized();
    checkWorktree(baseline.worktree);
    checkOriginal(workspace, baseline, path);
    const live = candidateSnapshot(workspace, selected.path);
    if (live?.sha256 !== current?.sha256 || (live && current && stamp(live.stat) !== stamp(current.stat)))
      throw Error('当前文件已变化，请重新对照。');
    const expectedParent = baseline.entries.get(dirname(path))?.stat ?? baseline.root;
    if (!current && stamp(lstatSync(dirname(target), { bigint: true })) !== stamp(expectedParent))
      throw Error('当前目录已变化，请重新对照。');
    if (action === 'save-copy' && lstatSync(target, { throwIfNoEntry: false }))
      throw Error('目标文件已存在，请选择新文件名。');
    if (selected.conflict) {
      const previous = retainedFileDecision(selected);
      if (previous.state === 'resolved') throw Error('此项已处理，确认已使用。请重新读取对照查看处理记录。');
      if (previous.state === 'uncertain') throw Error('这项确认已使用或执行结果待核对，请核实项目文件，勿重复写入。');
    }
    if (old) {
      if ((old.stat.mode & 0o7000n) || process.getuid === undefined || old.stat.uid !== BigInt(process.getuid()))
        throw Error('当前文件权限无法安全保留。');
      accessSync(target, constants.W_OK);
      if (process.platform === 'darwin') {
        const flags = Number(execFileSync('/usr/bin/stat', ['-f', '%f', target], { encoding: 'ascii', timeout: 5000 }).trim());
        if (!Number.isSafeInteger(flags) || (flags & ~0x00008001) !== 0)
          throw Error('当前文件含无法安全保留的系统标志。');
      }
    }
    const resolution = join(recovery, 'review-' + digest(JSON.stringify([selected.revision, path, action])));
    try { mkdirSync(resolution, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('这项确认已使用或执行结果待核对，请核实项目文件，勿重复写入。');
      throw Error('无法建立恢复记录，尚未写入项目。请重新对照后再试。');
    }
    const draft = join(resolution, 'draft');
    const staged = join(draft, path);
    const mode = old ? Number(old.stat.mode & 0o777n) : 0o600;
    const record = { workspace, action, sourcePath: selected.path, path, revision: selected.revision,
      receipt: selected.receiptHash, before: old?.sha256 ?? null, after: sha256 };
    let started = false;
    try {
      mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
      writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600, flush: true });
      if (old) writeFileSync(join(resolution, 'current'), old.bytes, { flag: 'wx', mode: 0o600, flush: true });
      const before: Entry | undefined = old && { kind: 'file', stat: old.stat, value: old.sha256, mode };
      const resultIdentity = publishFile(workspace, path, before, { kind: 'file', mode, value: sha256,
        stat: lstatSync(staged, { bigint: true }) }, draft, resolution, baseline, () => {
        // publishFile checks authority under the target lock before moving or linking anything.
        assertAuthorized();
        checkWorktree(baseline.worktree);
        if (!started) {
          saveJournal(resolution, { ...record, status: 'applying' });
          started = true;
        }
      });
      checkWorktree(baseline.worktree);
      const written = candidateSnapshot(workspace, path);
      if (!written || written.sha256 !== sha256 || identity(written.stat) !== resultIdentity)
        throw Error('文件回读不一致。');
    } catch {
      if (started) throw Error('写入结果未确认，已保留恢复记录。请核实项目文件，勿重复写入。');
      // Only this call's uncommitted draft can be discarded. Existing confirmations stay intact.
      try { rmSync(resolution, { recursive: true, force: true }); }
      catch { throw Error('尚未写入项目，暂存记录未能清理。请核实恢复记录。'); }
      throw Error('写入前的准备或授权核对未完成，尚未写入项目。请重新对照后再试。');
    }
    try { saveJournal(resolution, { ...record, status: 'applied', appliedAt: Date.now() }); }
    catch { throw Error('文件已写入并回读，但最终记录未保存。请核实项目文件，勿重复写入。'); }
    return { path, sha256, action };
  }, 'project');
}
