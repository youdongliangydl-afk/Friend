import type {
  WorkGitChange, WorkGitCommit, WorkGitDiff, WorkGitHook, WorkGitPushPreview, WorkGitResult, WorkGitStatus, WorkGitWriteRequest,
} from '../work-git-contract';

export type FileSide = 'unstaged' | 'staged';
export type FileChoice = { side: FileSide; path: string };

export function groupChanges(changes: WorkGitChange[]) {
  return {
    unstaged: changes.filter(c => c.kind === 'untracked' || c.kind === 'unmerged' || !['.', ' '].includes(c.worktree)),
    staged: changes.filter(c => c.kind !== 'untracked' && c.kind !== 'unmerged' && !['.', ' '].includes(c.index)),
  };
}

export function stageFile(change: WorkGitChange, side: FileSide): WorkGitWriteRequest {
  // Undo both sides of an indexed rename. Re-staging later edits only touches the new path.
  const paths = side === 'staged' && change.index === 'R' && change.sourcePath
    ? [change.sourcePath, change.path] : [change.path];
  return { op: side === 'staged' ? 'unstage' : 'stage', paths };
}

export function selectedPatch(diff: WorkGitDiff, choice: FileChoice) {
  if (choice.side === 'staged') return diff.staged;
  const entry = diff.untracked.find(item => item.path === choice.path);
  return entry?.kind === 'repository' ? '嵌套 Git 仓库' : entry?.patch ?? diff.unstaged;
}

export function relevantHooks(status: WorkGitStatus, request: WorkGitWriteRequest) {
  return (status.hooks ?? []).filter(hook => hook.operations.includes(request.op) ||
    (request.op === 'branch-create' && request.switchTo && hook.operations.includes('branch-switch')));
}

export function reviewedWrite(status: WorkGitStatus, request: WorkGitWriteRequest, allowed: WorkGitHook[]) {
  const hooks = relevantHooks(status, request);
  if (!hooks.every(hook => hook.script && allowed.includes(hook))) return;
  if (request.op === 'push' && !request.expectedVersion) return;
  return {
    ...request,
    expectedVersion: request.op === 'push' ? request.expectedVersion : status.version,
    allowHooks: hooks.length > 0,
  };
}

export function pushRequest(status: WorkGitStatus, remote: string, preview: WorkGitPushPreview): WorkGitWriteRequest | undefined {
  if (!status.branch || preview.statusVersion !== status.version || preview.head !== status.head || preview.branch !== status.branch ||
      preview.remote !== remote || !preview.version || !preview.url || !preview.commits.length) return;
  return { op: 'push', branch: status.branch, remote, expectedVersion: preview.version };
}

export function appendCommits(previous: WorkGitCommit[], next: WorkGitCommit[]) {
  return [...new Map([...previous, ...next].map(c => [c.hash, c])).values()];
}

// Number each side separately. Keep metadata for non-text patches and mode-only changes.
export function patchLines(patch: string, showFirstHunk = false) {
  let before = 0, after = 0, inHunk = false;
  const lines: { old?: number; next?: number; mark: string; text: string }[] = [];
  for (const line of patch.split('\n')) {
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) {
      before = Number(match[1]);
      after = Number(match[2]);
      if (showFirstHunk || lines.length) lines.push({ mark: '', text: line });
      inHunk = true;
    } else if (line.startsWith('diff --git ')) {
      inHunk = false;
    } else if (inHunk && line[0] === '+') {
      lines.push({ next: after++, mark: '+', text: line.slice(1) });
    } else if (inHunk && line[0] === '-') {
      lines.push({ old: before++, mark: '−', text: line.slice(1) });
    } else if (inHunk && line[0] === ' ') {
      lines.push({ old: before++, next: after++, mark: '', text: line.slice(1) });
    } else if (inHunk && line) lines.push({ mark: '', text: line });
  }
  return lines;
}

export function writeError(request: WorkGitWriteRequest, result: Extract<WorkGitResult, { ok: false }>) {
  if (result.code === 'stale')
    return request.op === 'push' ? '推送条件已变化，请同步远程记录并重新核对。' : '仓库已变化，请重新核对后操作。';
  if (result.code === 'invalid-request') {
    if (/^(The worktree destination already exists|Choose a new directory|Provide a new worktree)/.test(result.message))
      return '请在当前项目旁选择未占用的新目录。';
    if (/^(Invalid branch name|Provide a valid branch name)/.test(result.message))
      return '分支名无效，请更换名称。';
  }
  if (result.code === 'git-failed' && request.op === 'push')
    return '请先核对远程分支，再决定是否重试。\n' + result.message;
  return result.message;
}
