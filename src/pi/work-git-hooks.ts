import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { WorkGitHook, WorkGitWriteRequest } from './work-git-contract.js';
import { gitLine, gitText, invalid } from './work-git-process.js';

const operations: Record<string, WorkGitWriteRequest['op'][]> = {
  'post-index-change': ['stage', 'unstage', 'commit', 'branch-switch', 'branch-create', 'worktree-add'],
  'post-checkout': ['branch-switch', 'branch-create', 'worktree-add'],
  'reference-transaction': ['commit', 'branch-create', 'branch-switch', 'worktree-add', 'push'],
  'pre-commit': ['commit'],
  'prepare-commit-msg': ['commit'],
  'commit-msg': ['commit'],
  'post-commit': ['commit'],
  'pre-push': ['push'],
};

export async function readHooks(root: string) {
  const [configured, common] = await Promise.all([
    gitText(root, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']).then(gitLine),
    gitText(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).then(gitLine),
  ]);
  const directory = resolve(root, configured);
  const hooks: WorkGitHook[] = [];
  // Do not send arbitrary out-of-project files, links or binary programs to
  // the renderer just because a repository points core.hooksPath at them.
  const trusted = directory.startsWith(root + '/') || directory === join(common, 'hooks');
  for (const [name, ops] of Object.entries(operations)) {
    const path = join(directory, name);
    let executable = false;
    let script = '';
    try {
      const info = await lstat(path);
      await access(path, constants.X_OK);
      executable = true;
      if (trusted && info.isFile() && info.size <= 128 * 1024 && await realpath(path) === path) {
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const bytes = Buffer.alloc(info.size + 1);
          const { bytesRead } = await handle.read(bytes);
          if (bytesRead === info.size && !bytes.subarray(0, bytesRead).includes(0)) {
            const content = bytes.subarray(0, bytesRead);
            if (isUtf8(content)) script = content.toString('utf8');
          }
        } finally {
          await handle.close();
        }
      }
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') throw error;
    }
    if (executable) hooks.push({ name, operations: ops, script });
  }
  return { directory, hooks };
}

export function relevantWorkGitHooks(request: WorkGitWriteRequest, hooks: WorkGitHook[]) {
  return hooks.filter(hook => hook.operations.includes(request.op) &&
    !(request.op === 'branch-create' && !request.switchTo && hook.name !== 'reference-transaction'));
}

export function approvedHooks(request: WorkGitWriteRequest, directory: string, hooks: WorkGitHook[]) {
  const relevant = relevantWorkGitHooks(request, hooks);
  if (!relevant.length) return undefined;
  if (request.allowHooks !== true) {
    invalid(`Git hooks require explicit authorization (${relevant.map(hook => hook.name).join(', ')}). Use friend git --allow-hooks or run Git in your terminal.`);
  }
  if (relevant.some(hook => !hook.script)) invalid('无法安全查看该钩子的脚本，请在终端核对后操作。');
  return directory;
}
