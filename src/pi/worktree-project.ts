import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Session } from './shared';
import type { WorkGitRequest, WorkGitResult } from './work-git-contract';
import { canOpenWorkRepository } from './work-repository-guard';

type Host = {
  session: (id: string) => Session;
  git: (id: string, request: WorkGitRequest) => Promise<WorkGitResult>;
  choose: (suggested: string) => Promise<string | undefined>;
  register: (path: string, name: string) => void;
};

function directory(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync.native(path) !== path) throw Error('项目目录已变化。');
  return JSON.stringify([path, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

// A picker only proposes a name. Registration requires a successful Git receipt
// for this session and the same pair of physical directories at open time.
export function worktreeProjects(host: Host) {
  const receipts = new Map<string, { source: string; target: string }>();
  const key = (id: string, path: string) => JSON.stringify([id, path]);
  function source(id: string) {
    const session = host.session(id);
    if (!canOpenWorkRepository(session) || session.delegationRoot) throw Error('请打开普通 Work 项目。');
    return session.workspace;
  }
  return {
    async workGit(id: string, request: WorkGitRequest) {
      const origin = request?.op === 'worktree-add' ? directory(source(id)) : undefined;
      const result = await host.git(id, request);
      if (origin && result.ok && result.op === 'worktree-add' && result.worktreePath) {
        const path = result.worktreePath;
        try {
          if (result.root === source(id) && directory(result.root) === origin &&
              dirname(path) === dirname(result.root) && path !== result.root) {
            if (receipts.size >= 128) receipts.delete(receipts.keys().next().value!);
            receipts.set(key(id, path), { source: origin, target: directory(path) });
          }
        } catch {
          // Creation succeeded. Keep the receipt visible even if opening must be refused.
        }
      }
      return result;
    },
    async pickWorktreePath(id: string) {
      const root = source(id);
      const origin = directory(root);
      const path = await host.choose(join(dirname(root), basename(root) + '-review'));
      if (!path) return;
      if (directory(source(id)) !== origin) throw Error('项目已切换，请重新选择。');
      if (dirname(path) !== dirname(root) || path !== join(dirname(root), basename(path)) ||
          lstatSync(path, { throwIfNoEntry: false })) throw Error('请在当前项目旁选择未占用的新目录。');
      return path;
    },
    openWorktreeProject(id: string, path: string) {
      const receipt = receipts.get(key(id, path));
      if (!receipt || directory(source(id)) !== receipt.source || directory(path) !== receipt.target)
        throw Error('工作树目录已变化，请重新选择项目文件夹。');
      const name = basename(path).normalize('NFKC').replace(/[\\/:\x00-\x1f\x7f]/g, ' ').trim().slice(0, 40).trimEnd();
      host.register(path, !name || /^\.+$/.test(name) ? '工作树' : name);
      receipts.delete(key(id, path));
    },
  };
}
