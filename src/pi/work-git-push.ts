import { createHash } from 'node:crypto';
import type { WorkGitPushPreview } from './work-git-contract.js';
import { readCommits } from './work-git-history.js';
import { git, gitLine, gitText, invalid, redactGitOutput, WorkGitError } from './work-git-process.js';

export async function remoteNames(root: string): Promise<string[]> {
  return (await gitText(root, ['remote'])).split('\n').filter(Boolean);
}

// No transport or dry-run here. The proposed range is based on the last
// locally known remote tip and checked against the server only after consent.
export async function preparePush(root: string, remote: string, branch: string, snapshot: string) {
  if (typeof remote !== 'string' || !remote || remote.startsWith('-') || /[\x00-\x20\x7f:]/.test(remote) ||
    !(await remoteNames(root)).includes(remote)) invalid('Choose a configured Git remote.');
  const target = 'refs/heads/' + branch;
  const [urls, head, tracked] = await Promise.all([
    gitText(root, ['remote', 'get-url', '--push', '--all', '--', remote]),
    gitText(root, ['rev-parse', '--verify', '--end-of-options', target]),
    gitText(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'refs/remotes/' + remote + '/' + branch], [0, 1]),
  ]);
  const url = gitLine(urls);
  if (!url || url.startsWith('-') || /[\x00-\x1f\x7f]/.test(url) || /^[\w+.-]+::/.test(url)) {
    invalid('请选择只有一个有效推送地址的远程仓库。');
  }
  const local = head.trim();
  const remoteHead = tracked.trim() || null;
  if (remoteHead && (await git(root, ['merge-base', '--is-ancestor', remoteHead, local], [0, 1])).code) {
    invalid('远程跟踪分支已领先或分叉，请先同步再核对。');
  }
  const commits = await readCommits(root, [remoteHead ? remoteHead + '..' + local : local]);
  const version = createHash('sha256').update(JSON.stringify([snapshot, remote, branch, url, local, remoteHead, commits])).digest('hex');
  const preview: WorkGitPushPreview = { remote, branch, url: redactGitOutput(url), head: local, remoteHead, commits, statusVersion: snapshot, version };
  return { preview, url, target };
}

export async function checkRemoteTip(root: string, url: string, target: string, expected: string | null) {
  const { stdout } = await git(root, ['ls-remote', '--refs', '--heads', '--', url, target], [0], { transport: true });
  const text = stdout.toString('utf8').trim();
  if (text !== (expected ? expected + '\t' + target : '')) {
    throw new WorkGitError('stale', '远程分支已变化，请先获取最新记录并重新核对。');
  }
}

export async function sendPush(root: string, prepared: Awaited<ReturnType<typeof preparePush>>, hooksPath?: string) {
  const { preview, target } = prepared;
  const { remote, head } = preview;
  // Pin the object, specify exactly one destination and let receive-pack
  // reject a non-fast-forward even if the server advances during the push.
  const result = await git(root, [
    '-c', 'remote.' + remote + '.mirror=false', '-c', 'push.pushOption=', 'push', '--porcelain',
    '--no-force', '--no-follow-tags', '--recurse-submodules=no', '--', remote, head + ':' + target,
  ], [0], { hooksPath, transport: true });
  const updates = result.stdout.toString('utf8').split('\n').filter(line => /^.\t/.test(line));
  if (updates.length !== 1 || !/^[ *=]\t/.test(updates[0]) || updates[0].split('\t')[1] !== head + ':' + target) {
    throw new WorkGitError('git-failed', '无法确认推送结果，请先核对远程分支。');
  }
  return result;
}
