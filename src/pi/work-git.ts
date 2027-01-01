import { lstat, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { WorkGitRequest, WorkGitResult, WorkGitWriteRequest } from './work-git-contract.js';
import { listWorkGitBranches, listWorkGitWorktrees, readWorkGitDiff, readWorkGitSnapshot } from './work-git-inspect.js';
import { approvedHooks } from './work-git-hooks.js';
import { commitDiff, historyPage } from './work-git-history.js';
import { checkRemoteTip, preparePush, remoteNames, sendPush } from './work-git-push.js';
import { commitRef, git, gitLine, gitText, invalid, redactGitOutput, withLocalFilters, WorkGitError } from './work-git-process.js';

export type * from './work-git-contract.js';

const requestFields: Record<WorkGitRequest['op'], readonly string[]> = {
  status: [], diff: ['base', 'path'], branches: [], worktrees: [],
  history: ['cursor', 'limit'], 'commit-diff': ['hash', 'path'], 'push-preview': ['remote', 'branch'],
  stage: ['paths'], unstage: ['paths'], 'branch-create': ['name', 'from', 'switchTo'], 'branch-switch': ['name'],
  'worktree-add': ['path', 'branch', 'newBranch', 'from'], commit: ['message'], push: ['remote', 'branch'],
};

function validateRequest(request: WorkGitRequest): void {
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.op !== 'string' || !Object.hasOwn(requestFields, request.op)) invalid('Unknown Git operation.');
  const read = ['status', 'diff', 'branches', 'worktrees', 'history', 'commit-diff', 'push-preview'].includes(request.op);
  for (const [key, value] of Object.entries(request)) {
    if (key === 'op') continue;
    if (!requestFields[request.op].includes(key) && !(!read && (key === 'expectedVersion' || key === 'allowHooks'))) invalid(`Unexpected Git parameter ${key}.`);
    if (key === 'allowHooks' || key === 'switchTo') {
      if (typeof value !== 'boolean' && value !== undefined) invalid('Invalid Git flag.');
      continue;
    }
    if (key === 'paths') {
      if (!Array.isArray(value) || !value.every(path => typeof path === 'string')) invalid('Provide a list of files.');
      continue;
    }
    if (key === 'limit' && typeof value === 'number') continue;
    if (typeof value !== 'string' && value !== undefined) invalid(`Invalid Git parameter ${key}.`);
    if (key === 'expectedVersion' && value !== undefined && !/^[0-9a-f]{64}$/.test(value as string)) invalid('Invalid Git review version.');
  }
}

async function repository(workspace: string): Promise<{ root: string; common: string }> {
  if (typeof workspace !== 'string' || !workspace || workspace.includes('\0')) invalid('Provide the Git worktree root.');
  const root = await realpath(workspace).catch(() => null);
  if (!root || !(await stat(root)).isDirectory()) throw new WorkGitError('not-repository', 'The Git worktree directory does not exist.');
  const top = await gitText(root, ['rev-parse', '--show-toplevel'], [0, 128]);
  if (!top || await realpath(gitLine(top)).catch(() => null) !== root) {
    throw new WorkGitError('not-repository', 'Select the root of a Git worktree.');
  }
  const common = await realpath(gitLine(await gitText(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])));
  return { root, common };
}

const pendingOperations = new Map<string, Promise<void>>();

async function inRepository<T>(common: string, action: () => Promise<T>): Promise<T> {
  const previous = pendingOperations.get(common) ?? Promise.resolve();
  const operation = previous.then(action);
  const barrier = operation.then(() => undefined, () => undefined);
  pendingOperations.set(common, barrier);
  try {
    return await operation;
  } finally {
    if (pendingOperations.get(common) === barrier) pendingOperations.delete(common);
  }
}

function filePath(path: string | undefined): string {
  if (!path || path.includes('\0') || isAbsolute(path) || path.endsWith('/')) invalid('Provide a file path relative to the worktree root.');
  const segments = path.split('/');
  if (segments.some(segment => segment === '..' || segment.toLowerCase() === '.git')) invalid('File paths must stay inside the worktree.');
  const normalized = segments.filter(segment => segment && segment !== '.').join('/');
  if (!normalized) invalid('Provide a file path relative to the worktree root.');
  return normalized;
}

async function entryAt(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
}

async function selectedFiles(root: string, paths: string[], head: string | null): Promise<string[]> {
  if (!Array.isArray(paths) || !paths.length) invalid('Select at least one file.');
  const selected = [...new Set(paths.map(filePath))];
  const [index, committed] = await Promise.all([
    gitText(root, ['ls-files', '-z', '--', ...selected]),
    head ? gitText(root, ['ls-tree', '-r', '--name-only', '-z', head, '--', ...selected]) : '',
  ]);
  const known = new Set(`${index}${committed}`.split('\0').filter(Boolean));
  for (const path of selected) {
    if ([...known].some(name => name.startsWith(`${path}/`))) invalid(`Select individual files inside ${path}.`);
    const segments = path.split('/');
    let parent = root;
    for (const segment of segments.slice(0, -1)) {
      parent = join(parent, segment);
      const entry = await entryAt(parent);
      if (entry && !entry.isDirectory()) invalid(`The path ${path} crosses a non-directory entry.`);
    }
    const entry = await entryAt(join(root, path));
    if (entry && !entry.isFile() && !entry.isSymbolicLink()) invalid(`Select individual files inside ${path}.`);
    if (!entry && !known.has(path)) invalid(`File ${path} is missing from the worktree and index.`);
  }
  return selected;
}

async function branchName(root: string, name: string): Promise<string> {
  if (typeof name !== 'string' || !name || name.startsWith('-') || name === 'HEAD' || /[\x00-\x20\x7f]/.test(name)) invalid('Provide a valid branch name.');
  if ((await git(root, ['check-ref-format', `refs/heads/${name}`], [0, 1])).code) invalid(`Invalid branch name ${name}.`);
  return name;
}

async function existingBranch(root: string, name: string): Promise<string> {
  const branch = await branchName(root, name);
  const ref = `refs/heads/${branch}`;
  if ((await git(root, ['show-ref', '--verify', '--quiet', ref], [0, 1])).code) invalid(`Local branch ${branch} does not exist.`);
  return branch;
}

async function worktreePath(root: string, path: string): Promise<string> {
  if (typeof path !== 'string' || !path || /[\x00-\x1f\x7f]/.test(path)) invalid('Provide a new worktree directory.');
  const requested = resolve(root, path);
  const parent = await realpath(dirname(requested)).catch(() => null);
  if (parent !== dirname(root) || parent !== dirname(requested) || !basename(requested)) invalid('Choose a new directory next to the current worktree.');
  const target = join(parent, basename(requested));
  if (await entryAt(target)) invalid(`The worktree destination already exists at ${target}.`);
  return target;
}

async function prepareWrite(root: string, request: Exclude<WorkGitWriteRequest, { op: 'push' }>, head: string | null): Promise<string[]> {
  switch (request.op) {
    case 'stage':
      return ['add', '--no-ignore-errors', '--', ...await selectedFiles(root, request.paths, head)];
    case 'unstage':
      return ['reset', '--quiet', '--', ...await selectedFiles(root, request.paths, head)];
    case 'branch-create':
      if (request.switchTo) {
        if (request.from !== undefined) invalid('创建并切换只能从当前提交开始。');
        if (!head) invalid('请先创建初始提交。');
        return ['switch', '--no-guess', '--no-overwrite-ignore', '--no-track', '-c', await branchName(root, request.name), '--', head];
      }
      return ['branch', '--no-track', '--', await branchName(root, request.name), await commitRef(root, request.from ?? 'HEAD')];
    case 'branch-switch':
      return ['switch', '--no-guess', '--no-overwrite-ignore', '--', await existingBranch(root, request.name)];
    case 'worktree-add': {
      const path = await worktreePath(root, request.path);
      if (request.branch !== undefined) {
        if (request.newBranch !== undefined || request.from !== undefined) invalid('Choose either an existing branch or a starting commit.');
        return ['worktree', 'add', '--no-guess-remote', '--', path, await existingBranch(root, request.branch)];
      }
      const start = await commitRef(root, request.from ?? 'HEAD');
      if (request.newBranch !== undefined) return ['worktree', 'add', '--no-track', '-b', await branchName(root, request.newBranch), '--', path, start];
      return ['worktree', 'add', '--detach', '--', path, start];
    }
    case 'commit':
      if (typeof request.message !== 'string' || !request.message.trim() || request.message.includes('\0')) invalid('Provide a nonempty commit message.');
      return ['commit', '--message', request.message];
  }
}

function changed(): never {
  throw new WorkGitError('stale', 'The repository changed since you reviewed it. Refresh and try again.');
}

export async function runWorkGit(workspace: string, request: WorkGitRequest, stillAllowed?: () => boolean,
  authorizeWrite?: () => boolean): Promise<WorkGitResult> {
  try {
    validateRequest(request);
    const { root, common } = await repository(workspace);
    return await inRepository(common, () => withLocalFilters(root, async (): Promise<WorkGitResult> => {
      if (stillAllowed && !stillAllowed()) changed();
      switch (request.op) {
        case 'status':
          return { ok: true, op: request.op, status: (await readWorkGitSnapshot(root)).status };
        case 'diff':
          return { ok: true, op: request.op, diff: await readWorkGitDiff(root, request.base, request.path === undefined ? undefined : filePath(request.path)) };
        case 'history':
          return { ok: true, op: request.op, root, ...await historyPage(root, request.cursor, request.limit) };
        case 'commit-diff':
          return { ok: true, op: request.op, root, ...await commitDiff(root, request.hash, request.path === undefined ? undefined : filePath(request.path)) };
        case 'branches':
          return { ok: true, op: request.op, root, branches: await listWorkGitBranches(root), remotes: await remoteNames(root) };
        case 'worktrees':
          return { ok: true, op: request.op, root, worktrees: await listWorkGitWorktrees(root) };
        case 'push-preview': {
          const { status } = await readWorkGitSnapshot(root);
          const { preview } = await preparePush(root, request.remote, await existingBranch(root, request.branch), status.version);
          return { ok: true, op: request.op, root, preview };
        }
        default: {
          const current = await repository(root);
          if (current.common !== common) changed();
          const head = (await gitText(root, ['rev-parse', '--verify', 'HEAD'], [0, 128])).trim() || null;
          const args = request.op === 'push' ? undefined : await prepareWrite(root, request, head);
          const { status, hookState } = await readWorkGitSnapshot(root);
          if (status.head !== head) changed();
          const push = request.op === 'push' ? await preparePush(root, request.remote, await existingBranch(root, request.branch), status.version) : undefined;
          if (request.expectedVersion !== undefined && request.expectedVersion !== (push?.preview.version ?? status.version)) changed();
          const hooksPath = approvedHooks(request, hookState.directory, hookState.hooks);
          if ((request.op === 'branch-switch' || request.op === 'branch-create' && request.switchTo) && status.changes.length) {
            invalid('工作区有未提交的修改，请先处理再切换分支。');
          }
          if (request.op === 'commit' && !status.changes.some(change => change.index !== '.' && change.index !== '?')) {
            invalid('没有可提交的暂存内容。');
          }
          const created = request.op === 'worktree-add' ? await worktreePath(root, request.path) : undefined;
          if (stillAllowed && !stillAllowed()) changed();
          // Remote preflight already uses the reviewed destination and can invoke authentication.
          if (authorizeWrite && !authorizeWrite()) changed();
          if (push && request.expectedVersion !== undefined) {
            await checkRemoteTip(root, push.url, push.target, push.preview.remoteHead);
            if ((await readWorkGitSnapshot(root)).status.version !== status.version) changed();
            if (stillAllowed && !stillAllowed()) changed();
          }
          const { stdout, stderr } = push ? await sendPush(root, push, hooksPath) : await git(root, args!, [0], { hooksPath });
          const output = redactGitOutput([stdout.toString('utf8').trim(), stderr].filter(Boolean).join('\n'));
          return { ok: true, op: request.op, root, output, ...(created && { worktreePath: created }) };
        }
      }
    }));
  } catch (error) {
    return {
      ok: false, code: error instanceof WorkGitError ? error.code : 'git-failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
