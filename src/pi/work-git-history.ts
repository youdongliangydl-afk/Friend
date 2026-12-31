import { createHash } from 'node:crypto';
import type { WorkGitCommit } from './work-git-contract.js';
import { displayPatch, listWorkGitWorktrees, patchFlags } from './work-git-inspect.js';
import { git, gitText, invalid, WorkGitError } from './work-git-process.js';

// Bind the offset to all locally visible tips, including detached worktrees.
// Date order gives a stable walk across merges without repeating shared parents.
async function historyTips(root: string) {
  const [refs, trees] = await Promise.all([
    gitText(root, ['for-each-ref', '--sort=refname', '--format=%(objectname) %(*objectname) %(refname)']),
    listWorkGitWorktrees(root),
  ]);
  const version = createHash('sha256').update(JSON.stringify([root, refs, trees])).digest('hex');
  const labels = new Map<string, string[]>();
  for (const line of refs.split('\n')) {
    if (!line) continue;
    const [object, peeled, ref] = line.split(' ');
    const id = peeled || object;
    const names = labels.get(id) ?? [];
    names.push(ref.replace(/^refs\/(heads|tags|remotes)\//, ''));
    labels.set(id, names);
  }
  return { version, labels, trees };
}

export async function readCommits(root: string, args: string[], labels = new Map<string, string[]>()): Promise<WorkGitCommit[]> {
  const text = await gitText(root, [
    'log', '--date-order', '--no-notes', '--no-patch', '--no-show-signature', '--no-color', '--no-decorate',
    '--format=%H%x00%P%x00%an%x00%cI%x00%s', '-z', ...args, '--',
  ]);
  const fields = text.split('\0');
  if (fields.length % 5 !== 1 || fields.pop() !== '') throw new WorkGitError('git-failed', '无法读取 Git 提交记录。');
  const commits: WorkGitCommit[] = [];
  for (let i = 0; i < fields.length; i += 5) {
    const [hash, parents, author, date, subject] = fields.slice(i, i + 5);
    commits.push({ hash, parents: parents ? parents.split(' ') : [], author, date, subject, refs: labels.get(hash) ?? [] });
  }
  return commits;
}

export async function historyPage(root: string, cursor?: string, limit = 50) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) invalid('每次可读取 1 至 200 条提交。');
  const match = cursor === undefined ? null : /^([0-9a-f]{64}):([1-9][0-9]{0,8})$/.exec(cursor);
  if (cursor !== undefined && !match) invalid('无效的历史分页位置。');
  const offset = match ? Number(match[2]) : 0;
  const { version, labels } = await historyTips(root);
  const changed = () => new WorkGitError('stale', '提交历史已变化，请刷新后重试。');
  if (match && match[1] !== version) throw changed();
  const commits = await readCommits(root, ['--all', '--skip=' + offset, '--max-count=' + (limit + 1)], labels);
  if ((await historyTips(root)).version !== version) throw changed();
  const nextCursor = commits.length > limit ? version + ':' + (offset + limit) : null;
  return { commits: commits.slice(0, limit), nextCursor };
}

export async function commitDiff(root: string, hash: string, path?: string) {
  if (typeof hash !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(hash)) invalid('请选择完整的提交编号。');
  const { labels, trees } = await historyTips(root);
  let reachable = !!(await gitText(root, ['for-each-ref', '--contains=' + hash, '--count=1', '--format=%(objectname)'])).trim();
  for (const tree of trees) {
    if (reachable) break;
    if (tree.head && tree.detached) reachable = (await git(root, ['merge-base', '--is-ancestor', hash, tree.head], [0, 1])).code === 0;
  }
  if (!reachable) invalid('请选择本地仓库历史中的提交。');
  const [commit] = await readCommits(root, ['--no-walk', hash], labels);
  if (!commit || commit.hash !== hash) invalid('无法读取所选提交。');
  // A merge shows what landed on the first parent. A shallow boundary is
  // not a root commit, so never present its whole tree as newly added.
  if (!commit.parents.length && (await gitText(root, ['cat-file', 'commit', hash])).split('\n', 2)[1]?.startsWith('parent ')) {
    throw new WorkGitError('git-failed', '浅克隆缺少父提交，无法查看该次差异。');
  }
  const range = commit.parents.length ? [commit.parents[0], hash] : [hash];
  const common = ['diff-tree', '--no-commit-id', '--root', '-r', '--no-ext-diff', '--no-textconv'];
  const [names, patch] = await Promise.all([
    gitText(root, [...common, '--name-only', '--no-renames', '-z', ...range, '--']),
    git(root, [...common, ...patchFlags, ...range, '--', ...(path ? [path] : [])]),
  ]);
  return { commit, files: names.split('\0').filter(Boolean), patch: displayPatch(patch.stdout) };
}
