import { lstatSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { canOpenWorkRepository } from './work-repository-guard';
import type { Session } from './shared';
import type { WorkGitHook, WorkGitPushPreview, WorkGitRequest, WorkGitResult, WorkGitWriteRequest } from './work-git-contract';

type RepositoryHost = {
  // The caller revalidates membership and window permissions on every lookup.
  session: (id: string) => Session;
  canChange: (directory: string) => boolean;
  confirm: (message: string, detail: string) => Promise<boolean>;
  execute: (workspace: string, request: WorkGitRequest, stillAllowed?: () => boolean) => Promise<WorkGitResult>;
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

function prompt(request: WorkGitWriteRequest, preview?: WorkGitPushPreview): [string, string] | undefined {
  switch (request.op) {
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
type Review = { directory: string; version: string; hooks: WorkGitHook[]; preview?: WorkGitPushPreview };

/** A renderer supplies a session, never a repository root. Bind mutations to a
 * snapshot actually returned to that session, including across native dialogs. */
export function desktopWorkGit(host: RepositoryHost) {
  const reviews = new Map<string, Review>();
  const changing = new Set<string>();

  return async (id: string, request: WorkGitRequest): Promise<WorkGitResult> => {
    if (typeof id !== 'string' || !id || !request || typeof request !== 'object') return invalid('请选择项目和操作。');
    const session = host.session(id);
    const directory = directoryKey(session);
    const workspace = session.workspace;
    const current = () => directoryKey(host.session(id)) === directory;
    switch (request.op) {
      case 'history': case 'commit-diff': case 'push-preview':
      case 'status': case 'diff': case 'branches': case 'worktrees': {
        const identity = request.op === 'push-preview' || request.op === 'worktrees'
          ? undefined : worktreeIdentity(directory, workspace);
        const result = await host.execute(workspace, request, current);
        if (!current()) return stale();
        if (identity && identity !== worktreeIdentity(directory, workspace)) return stale();
        const previous = reviews.get(id);
        if (result.ok && (result.op === 'status' || result.op === 'diff')) {
          const { version, hooks = [] } = result.op === 'status' ? result.status : result.diff.status;
          if (previous?.directory !== directory || previous.version !== version) {
            reviews.delete(id);
            if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!);
            reviews.set(id, { directory, version, hooks });
          }
        }
        if (result.ok && result.op === 'push-preview') {
          if (!previous || previous.directory !== directory || previous.version !== result.preview.statusVersion) return stale();
          reviews.set(id, { ...previous, preview: result.preview });
        }
        if (!result.ok || !identity) return result;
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
    const reviewed = reviews.get(id);
    if (!reviewed || reviewed.directory !== directory || !request.expectedVersion) return stale();
    const preview = reviewed.preview;
    if (request.op === 'push') {
      if (!preview || preview.version !== request.expectedVersion || preview.branch !== request.branch ||
          preview.remote !== request.remote || !preview.commits.length) return stale();
    } else if (reviewed.version !== request.expectedVersion) return stale();
    if (changing.has(directory) || !host.canChange(workspace)) {
      return invalid('同一项目还有操作未结束，请稍后再试。');
    }
    changing.add(directory);
    try {
      const hooks = reviewed.hooks.filter(hook => hook.operations.includes(request.op)).map(hook => hook.name);
      if (hooks.length && request.allowHooks !== true) return invalid('请先确认本次运行的钩子 ' + hooks.join('、'));
      const question = prompt(request, preview) ?? (hooks.length ? ['运行 Git 钩子？', ''] : undefined);
      const detail = hooks.length ? '\n仅本次运行 ' + hooks.join('、') : '';
      if (question && !await host.confirm(question[0], workspace + '\n' + question[1] + detail)) {
        return { ok: false, code: 'cancelled', message: '已取消。' };
      }
      const authorized = () => current() && host.canChange(workspace) && reviews.get(id) === reviewed;
      if (!authorized()) return stale();
      // Re-check availability after a shared worktree queue or remote preflight.
      const result = await host.execute(workspace, { ...request, allowHooks: hooks.length > 0 }, authorized);
      // Even failed hooks can have edited files. Require a fresh review.
      for (const [key, view] of reviews) if (view.directory === directory) reviews.delete(key);
      if (!current()) return invalid('项目已切换，请在原仓库核对操作结果。');
      return result;
    } finally {
      changing.delete(directory);
    }
  };
}
