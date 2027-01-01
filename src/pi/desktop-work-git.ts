import { lstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { StoredSession } from './catalog';
import { executionApprovals, type ApprovalBinding } from './execution-approval';
import { relevantWorkGitHooks } from './work-git-hooks';
import { canOpenWorkRepository } from './work-repository-guard';
import type { Session } from './shared';
import type { WorkGitHook, WorkGitPushPreview, WorkGitRequest, WorkGitResult, WorkGitWriteRequest } from './work-git-contract';

type RepositorySession = Session & Readonly<Pick<StoredSession, 'effectEpoch'>>;

type RepositoryHost = {
  // The caller revalidates membership and window permissions on every lookup.
  session: (id: string) => RepositorySession;
  canChange: (directory: string) => boolean;
  confirm: (message: string, detail: string) => Promise<boolean>;
  execute: (workspace: string, request: WorkGitRequest, stillAllowed?: () => boolean, authorizeWrite?: () => boolean) => Promise<WorkGitResult>;
};

function directoryKey(session: Session) {
  if (!canOpenWorkRepository(session)) throw Error('请打开普通 Work 项目。');
  const path = session.workspace;
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw Error('项目目录不可用。');
  return JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

function worktreeIdentity(directory: string, workspace: string) {
  const metadata = lstatSync(join(workspace, '.git'), { bigint: true, throwIfNoEntry: false });
  const key = metadata && [String(metadata.dev), String(metadata.ino), String(metadata.birthtimeNs),
    metadata.isDirectory() ? '' : String(metadata.mtimeNs)];
  return createHash('sha256').update(JSON.stringify([directory, key])).digest('hex');
}

function prompt(request: WorkGitWriteRequest, preview?: WorkGitPushPreview): [string, string] {
  switch (request.op) {
    case 'stage': return ['暂存文件？', request.paths.join('\n')];
    case 'unstage': return ['取消暂存？', request.paths.join('\n')];
    case 'commit': return ['提交当前暂存区？', request.message];
    case 'push': return ['推送本地分支？', '远端 ' + request.remote + '\n分支 ' + request.branch +
      '\n' + preview!.url + '\n' + preview!.commits.length + ' 个提交 · ' + preview!.head.slice(0, 10)];
    case 'branch-create': return [request.switchTo ? '创建分支并切换当前目录？' : '创建本地分支？', request.name];
    case 'branch-switch': return ['切换当前项目分支？', request.name];
    case 'worktree-add': return [
      '新建工作树？',
      request.path + '\n' + (request.newBranch ? '新分支 ' + request.newBranch : request.branch ?? '分离 HEAD') +
        (request.from ? '\n起点 ' + request.from : ''),
    ];
  }
}

const invalid = (message: string): WorkGitResult => ({ ok: false, code: 'invalid-request', message });
const stale = (): WorkGitResult => ({ ok: false, code: 'stale', message: '项目或操作条件已改变，请刷新后重试。' });
type Review = {
  directory: string; identity: string; permission: Session['permission']; effectEpoch: RepositorySession['effectEpoch'];
  version: string; hooks: WorkGitHook[]; commitSigning?: true; preview?: WorkGitPushPreview;
};

/** A renderer supplies a session, never a repository root. Bind mutations to a
 * snapshot actually returned to that session, including across native dialogs. */
export function desktopWorkGit(host: RepositoryHost) {
  const reviews = new Map<string, Review>();
  const changing = new Set<string>();

  return async (id: string, request: WorkGitRequest): Promise<WorkGitResult> => {
    if (typeof id !== 'string' || !id || !request || typeof request !== 'object') return invalid('请选择项目和操作。');
    const session = host.session(id);
    if (session.id !== id) return stale();
    const directory = directoryKey(session);
    const workspace = session.workspace;
    const { permission, effectEpoch } = session;
    const currentSession = () => {
      try {
        const next = host.session(id);
        if (next.id === id && directoryKey(next) === directory) return next;
      } catch {
        // Access can be revoked while a read, native dialog, or Git process is pending.
      }
    };
    const current = () => !!currentSession();
    const currentPolicy = () => {
      const live = currentSession();
      return !!live && live.permission === permission && live.effectEpoch === effectEpoch;
    };
    const identity = worktreeIdentity(directory, workspace);
    const matchesReview = (view: Review | undefined): view is Review =>
      !!view && view.identity === identity && view.permission === permission && view.effectEpoch === effectEpoch;
    switch (request.op) {
      case 'history': case 'commit-diff': case 'push-preview':
      case 'status': case 'diff': case 'branches': case 'worktrees': {
        const result = await host.execute(workspace, request, currentPolicy);
        if (!currentPolicy() || identity !== worktreeIdentity(directory, workspace)) return stale();
        const previous = reviews.get(id);
        if (result.ok && (result.op === 'status' || result.op === 'diff')) {
          const { version, hooks = [], commitSigning } = result.op === 'status' ? result.status : result.diff.status;
          if (!matchesReview(previous) || previous.version !== version) {
            reviews.delete(id);
            if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!);
            reviews.set(id, { directory, identity, permission, effectEpoch, version, hooks, commitSigning });
          }
        }
        if (result.ok && result.op === 'push-preview') {
          if (!matchesReview(previous) || previous.version !== result.preview.statusVersion) return stale();
          reviews.set(id, { ...previous, preview: result.preview });
        }
        if (!result.ok) return result;
        if (result.op === 'status') return { ...result, status: { ...result.status, worktreeIdentity: identity } };
        if (result.op === 'diff')
          return { ...result, diff: { ...result.diff, status: { ...result.diff.status, worktreeIdentity: identity } } };
        if (result.op === 'history' || result.op === 'commit-diff' || result.op === 'branches')
          return { ...result, worktreeIdentity: identity };
        return result;
      }
      case 'stage': case 'unstage': case 'commit': case 'push':
      case 'branch-create': case 'branch-switch': case 'worktree-add': break;
      default: return invalid('未知的 Git 操作。');
    }
    if ((request.op === 'stage' || request.op === 'unstage') &&
        (!Array.isArray(request.paths) || !request.paths.every(path => typeof path === 'string'))) return invalid('请选择文件。');
    const reviewed = reviews.get(id);
    if (!matchesReview(reviewed) || !request.expectedVersion) return stale();
    const preview = reviewed.preview;
    if (request.op === 'push') {
      if (!preview || preview.version !== request.expectedVersion || preview.branch !== request.branch ||
          preview.remote !== request.remote || !preview.commits.length) return stale();
    } else if (reviewed.version !== request.expectedVersion) return stale();
    if (changing.has(directory) || !host.canChange(workspace)) {
      return invalid('同一项目还有操作未结束，请稍后再试。');
    }
    changing.add(directory);
    let token: string | undefined;
    try {
      const hooks = relevantWorkGitHooks(request, reviewed.hooks);
      const names = hooks.map(hook => hook.name).join('、');
      if (hooks.some(hook => !hook.script)) return invalid('无法安全查看钩子，请在终端核对后操作。');
      if (hooks.length && request.allowHooks !== true) return invalid('请先确认本次运行的钩子 ' + names);
      const write = structuredClone({ ...request, allowHooks: hooks.length > 0 });
      const signing = request.op === 'commit' && reviewed.commitSigning;
      const binding: ApprovalBinding | undefined = request.op === 'push' || hooks.length || signing || permission === 'ask'
        ? {
            owner: id, task: id, action: 'git:' + request.op,
            target: request.op === 'push' ? `${preview!.url} · ${preview!.remote}/${preview!.branch}` : workspace,
            version: createHash('sha256').update(JSON.stringify([identity, permission, effectEpoch, write])).digest('hex'),
          }
        : undefined;
      let consume: (() => boolean) | undefined;
      if (binding) {
        const [title, target] = prompt(write, preview);
        const detail = [workspace, target, names && '运行钩子 ' + names, signing && '使用 Git 签名'].filter(Boolean).join('\n');
        const issued = executionApprovals.issue(binding);
        token = issued;
        consume = () => executionApprovals.consume(issued, binding, true);
        if (!await host.confirm(title, detail)) return { ok: false, code: 'cancelled', message: '已取消。' };
      }
      const authorized = () => currentPolicy() && identity === worktreeIdentity(directory, workspace) &&
        host.canChange(workspace) && reviews.get(id) === reviewed;
      if (!authorized()) return stale();
      try {
        const result = await host.execute(workspace, write, authorized, consume);
        if (!current()) return invalid('项目已切换，请在原仓库核对操作结果。');
        return result;
      } finally {
        // A failed or interrupted write can still have changed the repository.
        for (const [key, view] of reviews) if (view.directory === directory) reviews.delete(key);
      }
    } finally {
      if (token) executionApprovals.revoke(token);
      changing.delete(directory);
    }
  };
}
