import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Session } from '../src/pi/shared';
import { WorkProjects } from '../src/pi/work-projects';
import { worktreeProjects } from '../src/pi/worktree-project';

function fixture(t: TestContext) {
  const base = mkdtempSync(join(process.cwd(), '.git-project-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'origin');
  const data = join(base, 'data');
  const path = join(base, 'review');
  mkdirSync(root);
  mkdirSync(data);
  const session = { id: 'owner', kind: 'chat', workspace: root } as Session;
  const projects = new WorkProjects(data, base, p => p);
  const control = { writes: 0, fail: false, cancel: false, choose: async (): Promise<string | undefined> => path };
  const api = worktreeProjects({
    session: id => ({ ...session, id }),
    choose: () => control.choose(),
    git: async () => {
      control.writes++;
      if (control.cancel) return { ok: false, code: 'cancelled', message: '取消' };
      mkdirSync(path);
      return { ok: true, op: 'worktree-add', root, output: '', worktreePath: path };
    },
    register: (created, name) => {
      if (control.fail) throw Error('项目列表不可用');
      projects.pick(created);
      projects.create(name, created);
    },
  });
  const add = () => api.workGit(session.id, { op: 'worktree-add', path, newBranch: 'review' });
  const open = () => api.openWorktreeProject(session.id, path);
  return { base, api, control, open, add, session, path, projects, root };
}

test('G06 picker neither creates nor grants a project; registration retries only the open step', async t => {
  const { api, path, session, root, projects, control, add, open } = fixture(t);
  assert.equal(await api.pickWorktreePath(session.id), path);
  assert.throws(open);
  assert.deepEqual(projects.list(), []);
  await add();
  assert.deepEqual(projects.list(), []);
  assert.throws(() => api.openWorktreeProject('other', path));
  assert.throws(() => api.openWorktreeProject(session.id, root));
  control.fail = true;
  assert.throws(open, /项目列表不可用/);
  control.fail = false;
  open();
  assert.deepEqual(projects.list(), [{ name: 'review', path }]);
  assert.ok(projects.valid(path));
  assert.throws(open);
  assert.equal(session.workspace, root);
  assert.equal(control.writes, 1);
});

test('G06 refuses replaced source and target directories, archived sessions and cancelled creation', async t => {
  for (const replaced of ['root', 'path'] as const) {
    const f = fixture(t);
    await f.add();
    renameSync(f[replaced], f[replaced] + '-old');
    mkdirSync(f[replaced]);
    assert.throws(f.open);
    assert.deepEqual(f.projects.list(), []);
  }
  const f = fixture(t);
  f.control.cancel = true;
  await f.add();
  mkdirSync(f.path);
  assert.throws(f.open);
  f.session.archived = true;
  await assert.rejects(f.api.pickWorktreePath(f.session.id));
  await assert.rejects(f.add());
  assert.equal(f.control.writes, 1);
});

test('G06 picker revalidates session and only accepts an unused sibling', async t => {
  const { api, session, control, root, base, path } = fixture(t);
  for (const invalid of [root, join(root, 'nested')]) {
    control.choose = async () => invalid;
    await assert.rejects(api.pickWorktreePath(session.id), /未占用/);
  }
  control.choose = async () => undefined;
  assert.equal(await api.pickWorktreePath(session.id), undefined);
  control.choose = async () => { session.workspace = base; return path; };
  await assert.rejects(api.pickWorktreePath(session.id), /已切换/);
});
