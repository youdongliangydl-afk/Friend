import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { desktopWorkGit } from '../src/pi/desktop-work-git';
import { executionApprovals } from '../src/pi/execution-approval';
import type { Session } from '../src/pi/shared';
import type { WorkGitRequest, WorkGitStatus } from '../src/pi/work-git-contract';

function client(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-work-review-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const version = 'b'.repeat(64);
  const status: WorkGitStatus = {
    root: workspace, branch: 'main', head: '1'.repeat(40), upstream: null,
    ahead: 0, behind: 0, changes: [], version,
  };
  const session = { id: 'mine', kind: 'chat', workspace, archived: false, permission: 'allPermissions', effectEpoch: 0 } as Session & { effectEpoch: number };
  const calls: string[] = [];
  const prompts: string[] = [];
  const controls = {
    busy: false,
    authorize: async () => true,
    duringRead: () => {},
  };
  const invoke = desktopWorkGit({
    session: id => id === session.id ? session : { ...session, id },
    canChange: () => !controls.busy,
    confirm: (title, detail) => {
      prompts.push(title + ' ' + detail);
      return controls.authorize();
    },
    execute: async (root, request, stillAllowed, authorizeWrite) => {
      assert(stillAllowed?.());
      if (authorizeWrite) {
        if (!authorizeWrite()) return { ok: false, code: 'stale', message: 'Test approval expired.' };
        assert.equal(authorizeWrite(), false);
      }
      calls.push(request.op);
      assert.equal(root, workspace);
      if (request.op === 'status') {
        controls.duringRead();
        return { ok: true, op: 'status', status };
      }
      if (request.op === 'push-preview') {
        return { ok: true, op: 'push-preview', root, preview: {
          remote: request.remote, branch: request.branch, url: 'file:///tmp/fixture.git', head: status.head!, remoteHead: null,
          commits: [{ hash: status.head!, author: 'Tester', date: '2026-01-01', subject: 'demo', refs: [], parents: [] }],
          version: 'c'.repeat(64), statusVersion: version,
        } };
      }
      if (request.op !== 'push' && request.op !== 'stage') throw Error('Unexpected operation');
      return { ok: true, op: request.op, root, output: '' };
    },
  });
  const read = () => invoke('mine', { op:'status' });
  const push: WorkGitRequest = { op: 'push', remote: 'origin', branch: 'demo', expectedVersion: 'c'.repeat(64) };
  const preview = () => invoke('mine', { op: 'push-preview', remote: 'origin', branch: 'demo' });
  return { session, invoke, calls, prompts, read, push, preview, controls, version };
}

test('only independent Work projects can reach the repository bridge', async t => {
  for (const extra of [{ kind:'assistant' },{ kind:'task' },{ taskId:'x' },{ parentId:'x' },{ privateAssignmentHistory:true },
    { isChild:true },{ archived:true },{ temporary:true },{ sideChat:true },{ detachedAssignment:true },{ managed:true },{ personalHome:true },{ readFiles:true },{ delegationRoot:'other' }]) {
    const c = client(t);
    Object.assign(c.session, extra);
    await assert.rejects(c.read());
    assert.deepEqual(c.calls, []);
  }
});

test('write requires review by the same session and a fresh, unconsumed version', async t => {
  const c = client(t);
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  await c.read();
  assert.equal((await c.invoke('other', c.push)).ok, false);
  assert.equal((await c.invoke('mine', {op:'stage',paths:['a']})).ok, false);
  assert.equal((await c.invoke('mine', {op:'stage',paths:['a'],expectedVersion:c.version})).ok, true);
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.deepEqual(c.calls, ['status', 'stage']);
  assert.deepEqual(c.prompts, []);
});

test('native approval is target-specific and cannot race a second submission', async t => {
  const c = client(t);
  await c.read();
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.equal((await c.preview()).ok, true);
  assert.equal((await c.invoke('mine', { ...c.push, remote: 'other' })).ok, false);
  assert.deepEqual(c.prompts, []);
  c.controls.authorize = async () => false;
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.match(c.prompts[0]!, /origin\n分支 demo/);
  c.controls.authorize = async () => {
    assert.equal((await c.invoke('mine', c.push)).ok, false);
    return true;
  };
  assert.equal((await c.invoke('mine', c.push)).ok, true);
  assert.deepEqual(c.calls, ['status','push-preview','push']);
  assert.equal(c.prompts.length, 2);
});

test('a busy, moved or replaced workspace invalidates the pending native confirmation', async t => {
  const c = client(t);
  await c.read();
  await c.preview();
  c.controls.authorize = async () => { c.controls.busy = true; return true; };
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  c.controls.busy = false;
  const other = client(t);
  c.controls.authorize = async () => { c.session.workspace = other.session.workspace; return true; };
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.deepEqual(c.calls, ['status', 'push-preview']);
  assert.equal(c.prompts.length, 2);
});

test('a result from a workspace left during a read is not returned to the chat', async t => {
  const c = client(t);
  const other = client(t);
  c.controls.duringRead = () => { c.session.workspace = other.session.workspace; };
  assert.equal((await c.read()).ok, false);
});

test('a stricter preference requires the exact file confirmation and changes invalidate it', async t => {
  const c = client(t);
  const stage: WorkGitRequest = { op: 'stage', paths: ['note.md'], expectedVersion: c.version };
  c.session.permission = 'ask';
  await c.read();
  c.controls.authorize = async () => { c.session.permission = 'allPermissions'; return true; };
  const result = await c.invoke('mine', stage);
  assert(!result.ok && result.code === 'stale');
  assert.match(c.prompts[0], /^暂存文件？ /);
  assert.match(c.prompts[0], /\nnote\.md$/);
  assert.deepEqual(c.calls, ['status']);
  assert.equal((await c.invoke('mine', stage)).ok, false);
  await c.read();
  assert.equal((await c.invoke('mine', stage)).ok, true);
  assert.equal(c.prompts.length, 1);
});

test('restoring the original permission still invalidates the pending decision and old push preview', async t => {
  const c = client(t);
  await c.read();
  await c.preview();
  c.controls.authorize = async () => {
    c.session.permission = 'ask';
    c.session.effectEpoch++;
    c.session.permission = 'allPermissions';
    c.session.effectEpoch++;
    return true;
  };
  const stale = await c.invoke('mine', c.push);
  assert(!stale.ok && stale.code === 'stale');
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.equal((await c.preview()).ok, false);
  await c.read();
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.equal(c.prompts.length, 1);
  assert.deepEqual(c.calls.filter(op => op === 'push'), []);
  await c.preview();
  c.controls.authorize = async () => true;
  assert.equal((await c.invoke('mine', c.push)).ok, true);
  assert.deepEqual(c.calls.filter(op => op === 'push'), ['push']);
  assert.equal(c.prompts.length, 2);
});

test('revoking the shared approval before execution requires a fresh review and decision', async t => {
  const c = client(t);
  await c.read();
  await c.preview();
  c.controls.authorize = async () => { executionApprovals.clear('mine'); return true; };
  const revoked = await c.invoke('mine', c.push);
  assert(!revoked.ok && revoked.code === 'stale');
  assert.equal((await c.invoke('mine', c.push)).ok, false);
  assert.deepEqual(c.calls, ['status', 'push-preview']);
  assert.equal(c.prompts.length, 1);
});

test('replacing Git metadata during confirmation invalidates the reviewed repository identity', async t => {
  const c = client(t);
  await c.read();
  await c.preview();
  c.controls.authorize = async () => { mkdirSync(join(c.session.workspace, '.git')); return true; };
  const result = await c.invoke('mine', c.push);
  assert(!result.ok && result.code === 'stale');
  assert.deepEqual(c.calls, ['status', 'push-preview']);
});
