import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { WorkGitChange, WorkGitCommit, WorkGitDiff, WorkGitPushPreview, WorkGitStatus } from '../src/pi/work-git-contract';
import {
  appendCommits, groupChanges, patchLines, pushRequest, reviewedWrite, selectedPatch, stageFile, writeError,
} from '../src/pi/renderer/work-repository-model';
import { emptyDeck, tabTitle, visitTab, workTab } from '../src/pi/renderer/workspace-tabs';
import { emptyWorkspaceMemory, persistWorkspace, restoreWorkspace } from '../src/pi/renderer/workspace-cache';
import { contentForWork } from '../src/pi/renderer/work-content';
import type { View, Session } from '../src/pi/shared';
import { BranchReview, CommitReview, FileRows, WorktreeReview } from '../src/pi/renderer/RepositoryActions';
import { CommitList, Patch } from '../src/pi/renderer/RepositoryDiff';

const css = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { StudioHome } = await import('../src/pi/renderer/StudioHome');
const { WorkTools } = await import('../src/pi/renderer/WorkTools');
const { WorkRepository } = await import('../src/pi/renderer/WorkRepository');
css.deregister();

const noop = () => {};
const mixed: WorkGitChange = {
  kind: 'tracked', path: 'both.ts', index: 'M', worktree: 'M',
  staged: { added: 0, deleted: 1 }, unstaged: { added: 2, deleted: 0 },
};
const untracked: WorkGitChange = { kind: 'untracked', path: 'readme.md', index: '?', worktree: '?' };
const status: WorkGitStatus = {
  root: '/sample', branch: 'main', head: 'a'.repeat(40), upstream: null, ahead: null, behind: null,
  version: 'b'.repeat(64), changes: [mixed, untracked],
  hooks: [
    { name: 'pre-commit', script: 'echo review', operations: ['commit'] },
    { name: 'commit-msg', script: 'echo second', operations: ['commit'] },
    { name: 'pre-push', script: 'echo remote', operations: ['push'] },
  ],
};
const props = {
  id: 'work', disabled: false, write: noop, cancel: noop,
  repository: { status, branches: [], remotes: ['origin'] },
};

test('G01 Work opens Git directly and exposes two repository views', () => {
  const home = { id: 'work', page: noop, side: noop, terminal: noop, files: noop,
    pending: false, archived: false, recent: [] };
  assert.doesNotMatch(render(h(StudioHome, home)), />Git</);
  const withGit = render(h(StudioHome, { ...home, repository: noop }));
  assert.match(withGit, />Git<\/button>/);
  assert.doesNotMatch(withGit, />变更</);
  assert.doesNotMatch(render(h(StudioHome, { ...home, archived: true, repository: noop })), />Git</);
  const page = render(h(WorkRepository, { sessionId: 'work' }));
  assert.match(page, /aria-pressed="true">未提交<.*aria-pressed="false">提交历史</);
  assert.doesNotMatch(page, /快照|整个仓库|>工作树<|>分支</);
});

test('G01 Studio strip uses a dedicated Git tab instead of a generic file label', () => {
  const tab = workTab('work', { tab: 'repository' });
  const items = contentForWork({
    deck: visitTab(emptyDeck, tab), current: tab, view: { session: {id:'work'}, messages: [] } as unknown as View,
    memory: () => undefined, terminal:'closed', showTerminal: noop, close: noop, visit: noop,
  });
  assert.equal(items[0].kind, 'repository');
  const strip = render(h(WorkTools, { active: true, items, children: null }));
  assert.match(strip, /data-work-tool="repository".*aria-label="Git"/);
  assert.doesNotMatch(strip, /文件 · Git/);
});

test('G01 restart restores an owner Git tab only and never retains a staged approval', () => {
  const session = { id: 'work', kind: 'chat', workspace: status.root } as Session;
  let text = '';
  const storage = { getItem: () => text, setItem: (_: string, value: string) => { text = value; }, removeItem: noop };
  const memory = emptyWorkspaceMemory();
  const tab = workTab('work', { tab: 'repository' });
  assert.equal(tabTitle(tab), 'Git');
  memory.decks.work = visitTab(emptyDeck, { ...tab, selection: { ...tab.selection, messageId: 'hidden-approval' } });
  persistWorkspace(storage, [session], memory);
  assert.doesNotMatch(text, /hidden-approval/);
  assert.deepEqual(restoreWorkspace(storage, [session]).decks.work.tabs, [tab]);
  assert.equal(restoreWorkspace(storage, [{ ...session, temporary: true }]).decks.work?.tabs.length ?? 0, 0);
});

test('G02 per-side file selection keeps partially staged changes distinct, including deletion and rename', () => {
  const conflict: WorkGitChange = { ...mixed, kind: 'unmerged', index: 'U', worktree: 'U', path: 'conflict' };
  const rename: WorkGitChange = { kind: 'renamed', index: 'R', worktree: '.', path: 'b', sourcePath: 'a' };
  const groups = groupChanges([...status.changes, conflict, rename]);
  assert.deepEqual(groups.unstaged, [mixed, untracked, conflict]);
  assert.deepEqual(groups.staged, [mixed, rename]);
  assert.deepEqual(stageFile(mixed, 'unstaged'), { op: 'stage', paths: ['both.ts'] });
  assert.deepEqual(stageFile(rename, 'staged'), { op: 'unstage', paths: ['a', 'b'] });
  const diff = { staged: '-1', unstaged: '+2', untracked: [{ path: 'readme.md', patch: '+3', kind: 'file' }] } as WorkGitDiff;
  assert.equal(selectedPatch(diff, { path: mixed.path, side: 'staged' }), '-1');
  assert.equal(selectedPatch(diff, { path: mixed.path, side: 'unstaged' }), '+2');
  assert.equal(selectedPatch(diff, { path: untracked.path, side: 'unstaged' }), '+3');
  const rows = render(h(FileRows, { side: 'staged', files: groups.staged, act: noop, select: noop, disabled: false }));
  assert.match(rows, /\+0<.*−1<.*取消暂存 both.ts/);
});

test('G03 commit renders only staged rows and requires all matching current hook scripts once', () => {
  const request = { op: 'commit', message: 'reviewed' } as const;
  const hooks = status.hooks!;
  assert.equal(reviewedWrite(status, request, []), undefined);
  assert.equal(reviewedWrite(status, request, [hooks[0]]), undefined);
  assert.equal(reviewedWrite(status, request, hooks.map(hook => ({ ...hook }))), undefined);
  assert.deepEqual(reviewedWrite(status, request, hooks.slice(0, 2)), { ...request, expectedVersion: status.version, allowHooks: true });
  const html = render(h(CommitReview, { ...props, message: 'reviewed', edit: noop }));
  assert.match(html, /本次不提交.*both.ts、readme.md/);
  assert.match(html, /echo review.*echo second.*disabled="">仅提交已暂存的 1 个文件/);
  assert.doesNotMatch(html, /checked=""|echo remote|确认推送/);
});

test('G04 push requires matching repository status, target and non-empty outgoing list', () => {
  const commit: WorkGitCommit = { hash: status.head!, subject: '改动', author: '测试', refs: ['main'], parents: [], date: '2026-12-30T00:00:00Z' };
  const preview: WorkGitPushPreview = { remote: 'origin', url: 'local', head: commit.hash, remoteHead: null,
    branch: 'main', version: 'c'.repeat(64), statusVersion: status.version, commits: [commit] };
  for (const delta of [{ remote: 'upstream' }, { statusVersion: 'old' }, { head: 'other' }, { branch: 'other' }, { commits: [] }])
    assert.equal(pushRequest(status, 'origin', { ...preview, ...delta }), undefined);
  const request = pushRequest(status, 'origin', preview)!;
  assert.equal(reviewedWrite(status, request, []) ,undefined);
  assert.equal(reviewedWrite(status, request, [status.hooks![2]])?.expectedVersion, preview.version);
  assert.deepEqual(appendCommits([commit], [commit]), [commit]);
  assert.match(render(h(CommitList, { commits: [commit], selected: commit.hash, select: noop })), /改动.*测试.*main.*aaaaaaa/);
});

test('G05 dirty checkout is disabled while G06 retains its independent creation and open choice', () => {
  const branches = render(h(BranchReview, { ...props, worktree: noop, act: noop }));
  assert.match(branches, /<button class="pwr-link">新建工作树/);
  assert.match(branches, /disabled="">创建并切换/);
  assert.match(branches, /请先处理未提交改动.*切换会更新 \/sample 中所有会话共用的文件/);
  const worktree = render(h(WorktreeReview, props));
  assert.match(worktree, /起始提交.*新分支.*新目录.*checked="".*创建后作为新项目打开.*创建并打开/);
});

test('numbered Git patches preserve hunk boundaries and lines resembling file headers', () => {
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -18,2 +18,2 @@\n context\n--- actual\n+++ actual\n@@ -80 +82 @@\n-old\n+new';
  const lines = patchLines(patch);
  assert.deepEqual(lines[1], { old: 19, mark: '−', text: '-- actual' });
  assert.deepEqual(lines[2], { next: 19, mark: '+', text: '++ actual' });
  assert.equal(lines.at(-2)?.old, 80);
  assert.equal(lines.at(-1)?.next, 82);
  assert.match(render(h(Patch, { patch: 'GIT binary patch\nliteral 4' })), /二进制文件/);
});

test('failed pushes never recommend blind retry, and failed commits retain hook output', () => {
  const push = { op: 'push', branch: 'main', remote: 'origin' } as const;
  const failure = { ok: false, code: 'git-failed', message: 'hook error line 3' } as const;
  assert.match(writeError(push, failure), /先核对远程分支/);
  assert.match(writeError(push, { ...failure, code: 'stale' }), /同步远程记录/);
  assert.equal(writeError({ op: 'commit', message: 'test' }, failure), failure.message);
});
