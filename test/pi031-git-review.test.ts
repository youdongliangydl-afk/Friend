import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { desktopWorkGit } from '../src/pi/desktop-work-git';
import { CommitReview } from '../src/pi/renderer/RepositoryActions';
import {
  anchorIndex, createRepositoryMemory, hasFile, initialRepositoryView, repositoryScope, stagedChange, stagedScope,
} from '../src/pi/renderer/work-repository-memory';
import { patchLines } from '../src/pi/renderer/work-repository-model';
import type { Session } from '../src/pi/shared';
import { runWorkGit, type WorkGitStatus } from '../src/pi/work-git';

const file = { kind: 'tracked', path: '报名须知.md', index: 'M', worktree: 'M' } as const;
const status: WorkGitStatus = {
  root: '/fixture', branch: 'main', head: 'a'.repeat(40), upstream: null, ahead: null, behind: null,
  version: 'status', stagedVersion: 'staged', worktreeIdentity: 'original', changes: [file],
};

test('W03–05 retain each view and draft in the original session, window and worktree', () => {
  const memory = createRepositoryMemory();
  const scope = repositoryScope(status.root, status);
  const view = {
    page: 'history',
    file: { side: 'unstaged', path: file.path },
    history: { hash: status.head!, path: file.path },
    draft: { message: '调整到场时间', scope: stagedScope(status) },
  } as const;
  memory.set('a', scope, view);
  assert.equal(memory.get('a', scope), view);
  assert.equal(memory.get('b', scope), initialRepositoryView);
  assert.equal(createRepositoryMemory().get('a', scope), initialRepositoryView);
  const otherWorktree = repositoryScope('/another-worktree', { ...status, root: '/another-worktree' });
  assert.equal(memory.get('a', otherWorktree), initialRepositoryView);
  const replaced = repositoryScope(status.root, { ...status, worktreeIdentity: 'replaced' });
  assert.equal(memory.get('a', replaced), initialRepositoryView);
  assert.deepEqual(Object.keys(view.draft), ['message', 'scope']);
});

test('W03/07 only restore the exact numbered row on the original side and path', () => {
  const lines = patchLines('@@ -42 +42 @@\n-九点前到场\n+九点半前到场');
  const anchor = { ...lines[1], offset: 0, left: 0 };
  assert.equal(anchorIndex(lines, anchor), 1);
  assert.equal(anchorIndex([lines[0], { ...lines[1], next: 43 }], anchor), -1);
  assert.equal(anchorIndex([lines[0], { ...lines[1], text: '十点前到场' }], anchor), -1);
  assert.equal(anchorIndex([...lines, lines[1]], anchor), -1);
  const choice = { side: 'unstaged', path: file.path } as const;
  assert.equal(hasFile(status, choice), true);
  assert.equal(hasFile({ ...status, changes: [{ ...file, worktree: '.' }] }, choice), false);
  assert.equal(hasFile({ ...status, changes: [{ ...file, path: '新名称.md' }] }, choice), false);
});

test('W06 retains text but withholds submission and hook approval until the changed scope is reviewed', () => {
  const originalScope = stagedScope(status);
  const next = { ...status, stagedVersion: 'next', changes: [file, { ...file, path: '通知模板.md' }] };
  assert.deepEqual(stagedChange(originalScope, stagedScope(next)), { added: ['通知模板.md'], removed: [] });
  assert.deepEqual(stagedChange(originalScope, stagedScope({ ...status, stagedVersion: 'edited' })), { added: [], removed: [] });
  const markup = renderToStaticMarkup(createElement(CommitReview, {
    id: 'fixture', disabled: false, message: '调整到场时间', originalScope, edit() {}, cancel() {}, write() {},
    repository: { status: next, branches: [], remotes: [] },
  }));
  assert.match(markup, /新增 「通知模板.md」/);
  assert.match(markup, /调整到场时间/);
  assert.match(markup, />核对新差异</);
  assert.doesNotMatch(markup, /仅提交已暂存|允许运行/);
});

test('W05–07 local Git separates index changes from worktree edits and detects a replaced repository', async t => {
  const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-031-git-')));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args: string[]) => execFileSync('git', ['-C', fixture, ...args], { env, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(fixture, 'tracked'), 'first index\n');
  git('add', '--', 'tracked');
  const bridge = desktopWorkGit({
    session: id => ({ id, kind: 'chat', workspace: fixture } as Session),
    canChange: () => false,
    confirm: () => { throw Error('A restored view must not request permission'); },
    execute: runWorkGit,
  });
  async function read() {
    const result = await bridge('fixture', { op: 'status' });
    assert(result.ok && result.op === 'status', JSON.stringify(result));
    return result.status;
  }
  const before = await read();
  writeFileSync(join(fixture, 'tracked'), 'new worktree content\n');
  const worktreeEdit = await read();
  assert.notEqual(worktreeEdit.version, before.version);
  assert.equal(worktreeEdit.stagedVersion, before.stagedVersion);
  assert.equal(worktreeEdit.worktreeIdentity, before.worktreeIdentity);
  git('add', '--', 'tracked');
  const stagedEdit = await read();
  assert.equal(stagedEdit.changes[0].path, before.changes[0].path);
  assert.notEqual(stagedEdit.stagedVersion, before.stagedVersion);
  const diff = await bridge('fixture', { op: 'diff', path: 'tracked' });
  assert(diff.ok && diff.op === 'diff');
  assert.equal(diff.diff.status.worktreeIdentity, stagedEdit.worktreeIdentity);
  renameSync(join(fixture, '.git'), join(fixture, 'old-git'));
  git('init', '-q', '-b', 'main');
  const replaced = await read();
  assert.notEqual(replaced.worktreeIdentity, before.worktreeIdentity);
});
