import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkGitBranch, WorkGitChange, WorkGitDiff, WorkGitStatus, WorkGitWorktree } from './work-git-contract.js';
import { readHooks } from './work-git-hooks.js';
import { commitRef, git, gitText, localBranch, maxGitOutput, WorkGitError } from './work-git-process.js';

export const patchFlags = [
  '--patch', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color',
  '--no-relative', '--ignore-submodules=dirty', '--submodule=short', '--find-renames',
  '--src-prefix=a/', '--dst-prefix=b/',
];

// List gitlink changes but never spawn a nested status that might run another repository's filters.
const statusArgs = ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=dirty', '--find-renames'];
const branchArgs = ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(worktreepath)%00', 'refs/heads/', 'refs/remotes/'];
const worktreeArgs = ['worktree', 'list', '--porcelain', '-z'];

function parseStatus(root: string, porcelain: string): Omit<WorkGitStatus, 'version'> {
  const result: Omit<WorkGitStatus, 'version'> = { root, branch: null, head: null, upstream: null, ahead: null, behind: null, changes: [] };
  const records = porcelain.split('\0');
  for (let position = 0; position < records.length; position++) {
    const entry = records[position];
    if (entry.startsWith('# branch.')) {
      const [, property, value] = /^# branch\.([^ ]+) (.*)$/s.exec(entry) ?? [];
      if (property === 'oid' && value !== '(initial)') result.head = value;
      if (property === 'head' && value !== '(detached)') result.branch = value;
      if (property === 'upstream') result.upstream = value;
      if (property === 'ab') {
        const counts = /^\+(\d+) -(\d+)$/.exec(value);
        if (counts) {
          result.ahead = Number(counts[1]);
          result.behind = Number(counts[2]);
        }
      }
      continue;
    }
    if (entry.startsWith('? ')) {
      result.changes.push({ kind: 'untracked', path: entry.slice(2), index: '?', worktree: '?' });
      continue;
    }
    if (!entry) continue;
    const kind = entry[0];
    const recordPattern = kind === '1' ? /^1 (..) (\S+) (?:\S+ ){5}(.*)$/s :
      kind === '2' ? /^2 (..) (\S+) (?:\S+ ){6}(.*)$/s : /^u (..) (\S+) (?:\S+ ){7}(.*)$/s;
    const fields = recordPattern.exec(entry);
    if (!fields) throw new WorkGitError('git-failed', 'Unexpected Git status record.');
    const change: WorkGitChange = {
      kind: kind === '1' ? 'tracked' : kind === '2' ? 'renamed' : 'unmerged',
      path: fields[3], index: fields[1][0], worktree: fields[1][1],
    };
    if (fields[2] !== 'N...') change.submodule = fields[2];
    if (kind === '2') change.sourcePath = records[++position];
    result.changes.push(change);
  }
  return result;
}

export function displayPatch(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    // Git can emit a text hunk for legacy encodings. Map bytes one-to-one instead of replacing them.
    return bytes.toString('latin1');
  }
}

async function untrackedPatch(root: string, path: string): Promise<{ path: string; bytes: Buffer; kind: 'file' | 'repository' }> {
  const file = await lstat(join(root, path));
  if (file.isDirectory()) return { path, bytes: Buffer.alloc(0), kind: 'repository' };
  if (!file.isFile() && !file.isSymbolicLink()) throw new WorkGitError('git-failed', `Git cannot diff the untracked entry ${path}.`);
  const { stdout } = await git(root, ['diff', '--no-index', ...patchFlags, '--', '/dev/null', path], [0, 1]);
  return { path, bytes: stdout, kind: 'file' };
}

function recordCounts(changes: WorkGitChange[], side: 'staged' | 'unstaged', text: string) {
  const byName = new Map(changes.filter(change => change.kind !== 'untracked').map(change => [change.path, change]));
  const records = text.split('\0');
  for (let i = 0; i < records.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[i]);
    if (!match) continue;
    // With -z, renames are followed by two independent path records.
    const path = match[3] || records[i += 2];
    const change = byName.get(path);
    if (change && match[1] !== '-' && match[2] !== '-') {
      change[side] = { added: Number(match[1]), deleted: Number(match[2]) };
    }
  }
}

async function trackedPatches(root: string, paths: string[] = []): Promise<[Buffer, Buffer]> {
  const [staged, unstaged] = await Promise.all([
    git(root, ['diff', ...patchFlags, '--cached', '--', ...paths]),
    git(root, ['diff', ...patchFlags, '--', ...paths]),
  ]);
  return [staged.stdout, unstaged.stdout];
}

export async function readWorkGitSnapshot(root: string) {
  const counts = ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '--ignore-submodules=dirty', '--find-renames', '-z'];
  const [porcelain, [staged, unstaged], refs, worktrees, config, hookState, stagedStats, unstagedStats, index, tags] = await Promise.all([
    gitText(root, statusArgs), trackedPatches(root), git(root, branchArgs),
    git(root, worktreeArgs), git(root, ['config', '--null', '--list']), readHooks(root),
    gitText(root, [...counts, '--cached']), gitText(root, counts), git(root, ['ls-files', '--stage', '-z']),
    git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/tags/']),
  ]);
  const status = parseStatus(root, porcelain);
  status.hooks = hookState.hooks;
  const commitSigning = config.stdout.toString('utf8').split('\0').findLast(
    value => value === 'commit.gpgsign' || value.startsWith('commit.gpgsign\n'));
  // A signed commit can launch a configured signing program. Keep its existing review.
  if (commitSigning !== undefined && !/^commit\.gpgsign\n(?:|false|no|off|0)$/i.test(commitSigning)) status.commitSigning = true;
  status.stagedVersion = createHash('sha256')
    .update(JSON.stringify([root, status.branch, status.head, staged.length, index.stdout.length]))
    .update(staged).update(index.stdout).digest('hex');
  recordCounts(status.changes, 'staged', stagedStats);
  recordCounts(status.changes, 'unstaged', unstagedStats);
  const untracked = [];
  let snapshotSize = Buffer.byteLength(porcelain) + staged.length + unstaged.length + refs.stdout.length + worktrees.stdout.length + config.stdout.length;
  const deadline = Date.now() + 30_000;
  for (const change of status.changes) {
    if (snapshotSize > maxGitOutput) throw new WorkGitError('git-failed', 'The combined Git diff exceeds the 32 MiB limit.');
    if (Date.now() > deadline) throw new WorkGitError('git-failed', 'Git did not finish reading the repository in time.');
    if (change.kind !== 'untracked') continue;
    const entry = await untrackedPatch(root, change.path);
    const patch = entry.bytes.toString('utf8');
    if (entry.kind === 'file' && !patch.includes('\nGIT binary patch\n')) {
      const start = patch.indexOf('\n@@ ');
      change.unstaged = { added: start === -1 ? 0 : patch.slice(start).split('\n+').length - 1, deleted: 0 };
    }
    snapshotSize += entry.bytes.length;
    untracked.push(entry);
  }
  if (snapshotSize > maxGitOutput) throw new WorkGitError('git-failed', 'The combined Git diff exceeds the 32 MiB limit.');
  if (await gitText(root, statusArgs) !== porcelain) throw new WorkGitError('stale', 'The repository changed while Git was reading it. Refresh and try again.');
  const hash = createHash('sha256');
  function include(value: Buffer | string): void {
    const bytes = typeof value === 'string' ? Buffer.from(value) : value;
    hash.update(`${bytes.length}:`);
    hash.update(bytes);
  }
  for (const content of [root, porcelain, staged, unstaged, refs.stdout, worktrees.stdout, config.stdout, index.stdout, tags.stdout, JSON.stringify(hookState)]) include(content);
  for (const entry of untracked) {
    include(entry.path);
    include(entry.kind);
    include(entry.bytes);
  }
  return { status: { ...status, version: hash.digest('hex') }, staged, unstaged, untracked, hookState };
}

export async function readWorkGitDiff(root: string, base?: string, path?: string): Promise<WorkGitDiff> {
  const { status, staged, unstaged, untracked } = await readWorkGitSnapshot(root);
  const matching = path && status.changes.find(change => change.path === path || change.sourcePath === path);
  const paths = path ? [...new Set([path, matching ? matching.path : path, matching ? matching.sourcePath ?? path : path])] : [];
  const [selectedStaged, selectedUnstaged] = paths.length ? await trackedPatches(root, paths) : [staged, unstaged];
  const branchBase = base ?? status.upstream;
  let branch: WorkGitDiff['branch'] = null;
  if (branchBase && status.head) {
    const baseHead = base ? await commitRef(root, base) : (await gitText(root, ['rev-parse', '--verify', '@{upstream}^{commit}'], [0, 128])).trim();
    if (baseHead) {
      const patch = await git(root, ['diff', ...patchFlags, baseHead, status.head, '--', ...paths]);
      branch = { base: branchBase, head: status.head, patch: displayPatch(patch.stdout) };
    }
  }
  return {
    status, staged: displayPatch(selectedStaged), unstaged: displayPatch(selectedUnstaged), branch,
    untracked: untracked.filter(entry => !path || path === entry.path).map(({ path: name, bytes, kind }) => ({ path: name, patch: displayPatch(bytes), kind })),
  };
}

export async function listWorkGitBranches(root: string): Promise<WorkGitBranch[]> {
  const raw = await gitText(root, branchArgs);
  return raw.split('\0\n').filter(Boolean).map(record => {
    const [ref, head, current, upstream, worktreePath] = record.split('\0');
    return {
      ref, head, current: current === '*', upstream: upstream || null, worktreePath: worktreePath || null,
      name: ref.replace(/^refs\/(heads|remotes)\//, ''), remote: ref.startsWith('refs/remotes/'),
    };
  });
}

export async function listWorkGitWorktrees(root: string): Promise<WorkGitWorktree[]> {
  const raw = await gitText(root, worktreeArgs);
  return raw.split('\0\0').filter(Boolean).map(record => {
    const fields = new Map(record.split('\0').map(line => {
      const index = line.indexOf(' ');
      return index < 0 ? [line, ''] : [line.slice(0, index), line.slice(index + 1)];
    }));
    const path = fields.get('worktree') ?? '';
    const head = fields.get('HEAD');
    return {
      path, head: head && !/^0+$/.test(head) ? head : null, current: path === root,
      branch: fields.has('branch') ? localBranch(fields.get('branch')!) : null,
      bare: fields.has('bare'), detached: fields.has('detached'),
      locked: fields.get('locked') ?? null, prunable: fields.get('prunable') ?? null,
    };
  });
}
