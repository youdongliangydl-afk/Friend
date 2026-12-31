import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { desktopWorkGit } from '../src/pi/desktop-work-git';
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
  const session = { id: 'mine', kind: 'chat', workspace, archived: false } as Session;
  const calls: string[] = [];
  const prompts: string[] = [];
  const controls = {
    busy: false,
    authorize: async () => true,
    duringRead: () => {},
  };
  const invoke = desktopWorkGit({
    session: (id) => ({ ...session, id }),
    canChange: () => !controls.busy,
    confirm: (title, detail) => {
      prompts.push(title + ' ' + detail);
      return controls.authorize();
    },
    execute: async (root, request) => {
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
