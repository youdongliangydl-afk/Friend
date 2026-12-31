import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { StoredSession } from './catalog';
import type { PiHost } from './host';
import { projectCertificate, projectDirectoryCurrent, type ProjectCertificate } from './project-target';

type Checkout = {
  source: ProjectCertificate;
  checkout: ProjectCertificate;
  common: ProjectCertificate;
  admin: ProjectCertificate;
  base: string;
};
export type DelegationWorktree = Checkout & { child: string; owner: string; parentWorkspace: string };

const run = promisify(execFile);
const changed = '子任务工作树或原项目已变化，请先核对目录。';

function directory(path: string) {
  const cert = projectCertificate(path);
  if (!cert) throw Error(changed);
  return cert;
}

function line(path: string) {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.size > 8192) throw Error(changed);
  return readFileSync(path, 'utf8').replace(/\r?\n$/, '');
}

// Only accept a project root with its own .git directory or a real linked
// checkout. A gitfile pointing at an unrelated repository is not sufficient.
function repository(path: string) {
  const marker = join(path, '.git');
  if (lstatSync(marker).isDirectory()) return { common: directory(marker) };
  const match = /^gitdir: (.+)$/.exec(line(marker));
  if (!match) throw Error(changed);
  const admin = directory(resolve(path, match[1]));
  const common = directory(resolve(admin.path, line(join(admin.path, 'commondir'))));
  if (dirname(admin.path) !== join(common.path, 'worktrees') ||
      resolve(admin.path, line(join(admin.path, 'gitdir'))) !== marker) throw Error(changed);
  return { common, admin };
}

function current(checkout: Checkout) {
  try {
    const { source, common, admin } = checkout;
    const tree = repository(checkout.checkout.path);
    return [source, checkout.checkout, common, admin].every(projectDirectoryCurrent) &&
      repository(source.path).common.path === common.path &&
      tree.common.path === common.path && tree.admin?.path === admin.path;
  } catch { return false; }
}

export function currentDelegationWorktree(session: StoredSession) {
  const tree = session.delegationWorktree;
  return !!tree && session.id === tree.child && session.parentId === tree.owner &&
    session.workspace === tree.checkout.path && current(tree);
}

// Never infer an exception from two sibling paths, a shared Git repository,
// an isChild flag, or a name supplied by the renderer.
export function delegationWorkspace(parent: StoredSession, child: StoredSession) {
  const tree = child.delegationWorktree;
  if (!tree) return !parent.delegationWorktree && parent.workspace === child.workspace;
  return parent.kind === 'chat' && !parent.taskId && tree.owner === parent.id &&
    tree.parentWorkspace === parent.workspace && currentDelegationWorktree(child) &&
    (!parent.delegationWorktree || currentDelegationWorktree(parent)) &&
    (parent.workspace === child.workspace ? !!parent.delegationWorktree : tree.source.path === parent.workspace);
}

export function canIsolate(host: PiHost, parent: StoredSession, root: StoredSession) {
  return [parent, root].every(s => s.kind === 'chat' && !s.archived && !s.taskId && !s.takeover &&
    !s.temporary && !s.managed && !s.projectDiagnosis && !s.delegationRoot && !s.privateAssignmentHistory &&
    !s.detachedAssignment && !s.readFiles && !s.sideChat && !s.disabledTools?.includes('run_shell') &&
    !host.extension.managed?.(s) && !host.extension.handoffPermissions?.(s) &&
    !host.extension.terminalBlocked?.(s) && !host.extension.unattended?.(s));
}

// An automated checkout is local-only. Do not load user Git configuration,
// invoke checkout hooks, recursively initialize submodules or fetch objects.
async function git(cwd: string, signal: AbortSignal, args: string[]) {
  const { stdout } = await run('/usr/bin/git', [
    '--no-optional-locks', '-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', '-c', 'core.sparseCheckout=false', '-c', 'gc.auto=0', ...args,
  ], {
    signal, timeout: 30_000, encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.replace(/\r?\n$/, '');
}

async function disabledFilters(root: string, signal: AbortSignal) {
  const keys = await git(root, signal, ['config', '--null', '--name-only', '--list']);
  const overrides = new Set<string>();
  for (const key of keys.split('\0')) {
    if (!/^filter\..*\.(?:process|smudge|clean|required)$/.test(key)) continue;
    if (/[=\r\n]/.test(key)) throw Error('无法停用 Git 过滤器。');
    overrides.add(key + (key.endsWith('.required') ? '=false' : '='));
  }
  return [...overrides].flatMap(value => ['-c', value]);
}

export async function createDelegationWorktree(host: PiHost, parent: StoredSession, signal: AbortSignal,
    check: () => void, revision?: number, callId?: string): Promise<Checkout> {
  const root = parent.workspace;
  const source = directory(root);
  const path = join(dirname(root), basename(root).slice(0, 48) + '-agent-' + randomUUID().slice(0, 12));
  let common: ProjectCertificate, base: string;
  try {
    common = repository(root).common;
    if (await git(root, signal, ['rev-parse', '--show-toplevel']) !== root) throw Error(changed);
    base = await git(root, signal, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw Error(changed);
  } catch {
    signal.throwIfAborted();
    throw Error('请使用已有提交的 Git 项目根目录。未派发子任务。');
  }
  check();
  if (!await host.confirm(parent.id, {
    tool: 'spawn_agent', risk: 'execute', callId, title: '为子任务创建独立工作树？',
    target: path, detail: path + '\n从提交 ' + base.slice(0, 12) + ' 检出，保留子任务的改动。',
  }, signal, revision)) throw Error('未获准创建独立工作树。未派发子任务。');
  check();
  const filters = await disabledFilters(root, signal);
  if (!projectDirectoryCurrent(source) || !projectDirectoryCurrent(common) ||
      repository(root).common.path !== common.path ||
      await git(root, signal, ['rev-parse', '--verify', 'HEAD^{commit}']) !== base) throw Error(changed);
  check();
  // Reserve an empty private sibling. Never overwrite, merge, commit, remove
  // or prune a checkout, even on abort: a child can have unreported work.
  mkdirSync(path, { mode: 0o700 });
  const checkout = directory(path);
  try {
    await git(root, signal, [...filters, 'worktree', 'add', '--detach', '--', path, base]);
    const { admin } = repository(path);
    if (!admin || line(join(admin.path, 'HEAD')) !== base) throw Error(changed);
    const tree = { source, checkout, common, admin, base };
    if (!current(tree)) throw Error(changed);
    check();
    return tree;
  } catch {
    signal.throwIfAborted();
    throw Error('子任务未启动。请核对工作树 ' + path + '。');
  }
}
