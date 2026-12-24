import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  type BigIntStats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { WorkspaceFiles, withFileCommitLock } from '../tools/files';
import type { Message } from './shared';

export interface RewindItem {
  path: string;
  action: 'restore' | 'delete' | 'skip';
  reason?: string;
  // Opaque binding to the selected history, file version, and workspace/directory identities.
  version?: string;
}

interface Change {
  path: string;
  before: string;
  after: string;
  create: boolean;
  at: number;
  entries: string[];
  reason?: string;
}

interface FileSnapshot {
  root: string;
  absolute: string;
  parent: string;
  parentIdentity: string;
  stat: BigIntStats;
  content: string;
  hash: string;
  version: string;
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
const stamp = (stat: BigIntStats) =>
  [identity(stat), stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode, stat.nlink].map(String).join(':');
const skipped = (path: string, reason: string): RewindItem => ({ path, action: 'skip', reason });

function historyChanges(messages: Message[], messageId: string): Change[] {
  const boundary = messages.findIndex((message) => message.id === messageId && message.role === 'user');
  if (boundary < 0 || messages.filter((message) => message.id === messageId).length !== 1)
    throw new Error('回退边界不是唯一的用户消息。');
  const changes = new Map<string, Change>();
  let unbound = false;
  for (const message of messages.slice(boundary + 1)) {
    if (message.role !== 'tool' || !['write', 'edit'].includes(message.tool ?? '')) continue;
    const path = message.file;
    if (message.applied === false) continue;
    if (!path) {
      // No file was approved or identified. An explicit failed result may simply be a validation rejection.
      if (!message.error || message.running) unbound = true;
      continue;
    }
    const before = message.before ?? '';
    const after = message.after ?? '';
    const create = message.tool === 'write';
    const prior = changes.get(path);
    const change: Change = prior ?? { path, before, after, create, at: message.at, entries: [] };
    changes.set(path, change);
    if (change.reason) continue;
    const afterHash = digest(after);
    const beforeHash = create ? null : digest(before);
    let receipt: { status?: string; path?: string; sha256?: string } | undefined;
    try {
      receipt = JSON.parse(message.text);
    } catch {
      /* Missing result receipt is uncertain. */
    }
    if (
      message.error ||
      message.running ||
      typeof message.before !== 'string' ||
      typeof message.after !== 'string' ||
      (create && before !== '') ||
      receipt?.status !== 'applied' ||
      receipt.path !== path ||
      receipt.sha256 !== afterHash ||
      (message.beforeHash !== undefined && message.beforeHash !== beforeHash) ||
      (message.afterHash !== undefined && message.afterHash !== afterHash) ||
      (message.hash !== undefined && message.hash !== afterHash)
    ) {
      change.reason = '文件操作没有可核验的成功回执。';
    } else if (prior && (create || prior.after !== before)) {
      change.reason = '中间文件版本不连续，可能有会话外修改。';
    } else {
      change.after = after;
      change.at = message.at;
      change.entries.push(message.id);
    }
  }
  if (unbound)
    for (const change of changes.values()) change.reason ??= '有未定位的文件写入，无法确认完整修改记录。';
  return [...changes.values()];
}

function checkedPath(path: string): string[] {
  const parts = path.split('/');
  if (
    !path ||
    isAbsolute(path) ||
    /^[a-zA-Z]:|^~/.test(path) ||
    path.includes('\\') ||
    path.includes('\0') ||
    parts.some((part) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new Error('路径不在允许回退的工作区文件范围内。');
  }
  return parts;
}

function snapshot(workspace: string, path: string): FileSnapshot {
  const parts = checkedPath(path);
  const absoluteRoot = resolve(workspace);
  const initialRoot = lstatSync(absoluteRoot, { bigint: true });
  if (!initialRoot.isDirectory()) throw new Error('工作区必须为普通目录。');
  const root = realpathSync.native(absoluteRoot);
  if (identity(initialRoot) !== identity(lstatSync(root, { bigint: true }))) throw new Error('工作区目录已变化。');
  const absolute = join(root, ...parts);
  const parent = dirname(absolute);
  function inspect() {
    const chain: string[] = [];
    let current = root;
    let stat = lstatSync(current, { bigint: true });
    if (identity(stat) !== identity(initialRoot)) throw new Error('工作区目录已变化。');
    for (const part of parts) {
      if (!stat.isDirectory() || realpathSync.native(current) !== current)
        throw new Error('工作区或父目录已变化。');
      chain.push(identity(stat));
      current = join(current, part);
      stat = lstatSync(current, { bigint: true });
    }
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      (stat.mode & 0o7000n) !== 0n ||
      realpathSync.native(absolute) !== absolute
    ) {
      throw new Error('文件路径、类型或权限不支持安全回退。');
    }
    return { chain, stat, version: digest(JSON.stringify([root, chain, stamp(stat)])) };
  }
  const before = inspect();
  const file = new WorkspaceFiles(root, { canonicalRoot: true }).readText(path);
  const after = inspect();
  if (before.version !== after.version || file.path !== path) throw new Error('读取时文件版本已变化。');
  return {
    root,
    absolute,
    parent,
    parentIdentity: after.chain.at(-1)!,
    stat: after.stat,
    content: file.content,
    hash: file.hash,
    version: digest(after.version + file.hash),
  };
}

function makeItem(workspace: string, change: Change, boundary: string): RewindItem {
  if (change.reason) return skipped(change.path, change.reason);
  try {
    const current = snapshot(workspace, change.path);
    if (current.content !== change.after) return skipped(change.path, '文件在会话外发生变化或缺少最终版本。');
    // The tool result is emitted after its filesystem write. A subsequent metadata or content
    // change (even if the bytes were later restored) invalidates the history receipt.
    if (
      !Number.isFinite(change.at) ||
      change.at <= 0 ||
      current.stat.mtimeNs >= BigInt(Math.floor(change.at) + 1) * 1_000_000n ||
      current.stat.ctimeNs >= BigInt(Math.floor(change.at) + 1) * 1_000_000n
    ) {
      return skipped(change.path, '文件时间戳晚于最后一次已确认操作。');
    }
    if (!change.create && change.before === change.after) return skipped(change.path, '文件已处于回退目标版本。');
    const version = digest(
      JSON.stringify([
        boundary,
        change.path,
        change.create,
        change.entries,
        digest(change.before),
        digest(change.after),
        current.version,
      ]),
    );
    return { path: change.path, action: change.create ? 'delete' : 'restore', version };
  } catch (error) {
    return skipped(change.path, error instanceof Error ? error.message : String(error));
  }
}

export async function previewRewind(
  workspace: string,
  messages: Message[],
  messageId: string,
): Promise<RewindItem[]> {
  workspace = resolve(workspace);
  return historyChanges(messages, messageId).map((change) => makeItem(workspace, change, messageId));
}

// Apply in a synchronous, pinned-parent section. All mutations use relative destinations,
// so replacing a workspace ancestor cannot redirect the final rename or unlink.
function publish(workspace: string, change: Change, boundary: string, approved: RewindItem): void {
  const current = snapshot(workspace, change.path);
  const previousDirectory = process.cwd();
  const leaf = './' + basename(current.absolute);
  process.chdir(current.parent);
  let staging: string | undefined;
  let stagingIdentity: string | undefined;
  try {
    function assertApproved() {
      if (
        realpathSync.native('.') !== current.parent ||
        identity(lstatSync('.', { bigint: true })) !== current.parentIdentity ||
        makeItem(workspace, change, boundary).version !== approved.version ||
        stamp(lstatSync(leaf, { bigint: true })) !== stamp(current.stat)
      ) {
        throw new Error('回退预览后文件或父目录已变化。');
      }
    }
    assertApproved();
    if (approved.action === 'delete') {
      withFileCommitLock(current.absolute, () => {
        assertApproved();
        unlinkSync(leaf);
      });
      if (lstatSync(leaf, { throwIfNoEntry: false })) throw new Error('删除已尝试，回读时目标文件仍存在。');
      return;
    }
    // Preserve the current file's metadata using the same WorkspaceFiles save path as an ordinary edit.
    // The private staging directory is on the target volume, allowing atomic publication.
    staging = mkdtempSync('.friend-rewind-');
    stagingIdentity = identity(lstatSync(staging, { bigint: true }));
    const stagedFile = join(staging, 'content');
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/ditto', ['--noclone', '--rsrc', '--acl', '--extattr', '--qtn', leaf, stagedFile], {
        stdio: 'pipe',
        timeout: 5000,
      });
    } else {
      copyFileSync(leaf, stagedFile, constants.COPYFILE_EXCL);
      chownSync(stagedFile, Number(current.stat.uid), Number(current.stat.gid));
      chmodSync(stagedFile, Number(current.stat.mode & 0o777n));
    }
    const staged = new WorkspaceFiles(join(current.parent, staging), { canonicalRoot: true });
    const result = staged.save('content', current.hash, change.before);
    if (!('saved' in result) || !result.saved || result.hash !== digest(change.before))
      throw new Error('暂存文件的版本已变化。');
    if (
      identity(lstatSync(staging, { bigint: true })) !== stagingIdentity ||
      staged.readText('content').hash !== result.hash
    ) {
      throw new Error('暂存文件已变化。');
    }
    withFileCommitLock(current.absolute, () => {
      assertApproved();
      renameSync(stagedFile, leaf);
    });
    if (snapshot(workspace, change.path).hash !== result.hash)
      throw new Error('恢复已尝试，回读时无法确认目标版本。');
  } finally {
    if (staging && stagingIdentity) {
      try {
        if (identity(lstatSync(staging, { bigint: true })) === stagingIdentity)
          rmSync(staging, { recursive: true, force: true });
      } catch {
        /* Leave an unverified staging path untouched. */
      }
    }
    process.chdir(previousDirectory);
  }
}

export async function applyRewind(
  workspace: string,
  messages: Message[],
  messageId: string,
  preview: RewindItem[],
): Promise<RewindItem[]> {
  workspace = resolve(workspace);
  const changes = new Map(historyChanges(messages, messageId).map((change) => [change.path, change]));
  const outcomes: RewindItem[] = [];
  const seen = new Set<string>();
  for (const approved of preview) {
    if (seen.has(approved.path)) continue;
    seen.add(approved.path);
    if (approved.action === 'skip') {
      outcomes.push(approved);
      continue;
    }
    const change = changes.get(approved.path);
    if (!change || !approved.version) {
      outcomes.push(skipped(approved.path, '回退操作没有有效预览。'));
      continue;
    }
    const live = makeItem(workspace, change, messageId);
    if (live.action !== approved.action || live.version !== approved.version) {
      outcomes.push(skipped(approved.path, live.reason ?? '回退预览已过期。'));
      continue;
    }
    try {
      publish(workspace, change, messageId, approved);
      outcomes.push(live);
    } catch (error) {
      outcomes.push(skipped(approved.path, error instanceof Error ? error.message : String(error)));
    }
  }
  return outcomes;
}
