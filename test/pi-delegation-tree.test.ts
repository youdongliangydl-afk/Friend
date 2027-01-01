import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TeamProgress } from '../src/pi/renderer/TeamProgress';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';
import type { Session, Settings } from '../src/pi/shared';
import type { TeamTask } from '../src/pi/team-board';

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-tree-')));
  const desktop: NonNullable<Settings['desktop']> = {};
  const settings: Settings = {
    desktop,
    permission: 'allPermissions',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
    profiles: [{ id: 'fixture', model: 'model', baseUrl: '', active: true, locked: false }],
  };
  const config = {
    get: () => settings,
    model: () => {
      throw Error('Unexpected model connection');
    },
    web: () => ({ provider: 'duckduckgo' as const }),
  };
  function open() {
    const host = new PiHost(dir, '', config, () => {});
    const service = new Collaboration(host);
    host.extension = {
      teamTasks: (s) => service.teamTasks(s),
      stopChildren: (id) => service.stopChildren(id),
    };
    const signal = new AbortController().signal;
    const call = (s: Session, name: string, args: Record<string, unknown> = {}) =>
      service.call(s, name, args, signal);
    const spawn = async (s: Session) => {
      const result = await call(s, 'spawn_agent', { title: 'task', prompt: 'check' });
      assert.ok(result.id);
      return host.catalog.get(result.id);
    };
    const settle = (id: string, status: Session['status'] = 'idle') => {
      const child = host.catalog.get(id);
      child.status = status;
      host.catalog.save(child);
      service.event(child, 'settled');
    };
    host.stop = (id) => settle(id, 'interrupted');
    host.send = (input) => {
      const child = host.catalog.get(input.id);
      child.status = 'starting';
      host.catalog.save(child);
      return child.id;
    };
    const close = async () => {
      service.close();
      await host.close();
    };
    t.after(close);
    return { host, service, spawn, settle, call, close };
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { ...open(), open, desktop };
}

test('recursive delegation uses the live preference and one capacity across all branches', async (t) => {
  const { host, desktop, service, spawn, call } = fixture(t);
  const root = host.create();
  const other = host.create();
  assert.equal(desktopPrefs().childDepth, 1);
  assert.equal(desktopPrefs().teamEnabled, false);
  for (const childDepth of [0, 4, 2.5, '2']) assert.throws(() => desktopPatch({ childDepth }));
  const a = await spawn(root);
  await assert.rejects(spawn(a), /层数/);
  desktop.childDepth = 2;
  desktop.childLimit = 3;
  const b = await spawn(root);
  const attempts = await Promise.allSettled([spawn(a), spawn(b)]);
  assert.deepEqual(
    attempts.map((item) => item.status),
    ['fulfilled', 'rejected'],
  );
  const grandchild = host.catalog.get(service.activeChildren(a.id)[0]);
  assert.equal(grandchild.permission, 'ask');
  assert.ok(!service.tools(grandchild).some((tool) => tool.name === 'spawn_agent'));
  await assert.rejects(spawn(grandchild), /层数/);
  await assert.rejects(spawn(root), /并发/);
  await assert.rejects(call(root, 'stop_agent', { id: grandchild.id }), /本会话/);
  await spawn(other);
  desktop.childDepth = 3;
  desktop.childLimit = 4;
  const leaf = await spawn(grandchild);
  await assert.rejects(spawn(leaf), /层数/);
  desktop.childDepth = 1;
  await assert.rejects(spawn(a), /层数/);
  await call(a, 'stop_agent', { id: grandchild.id });
  assert.equal(leaf.status, 'interrupted');
  assert.equal(grandchild.status, 'interrupted');
  assert.deepEqual(service.activeChildren(root.id).sort(), [a.id, b.id].sort());
  assert.equal(service.activeChildren(other.id).length, 1);
});

test('only validated live parent links confer task authority, and reset drains every level', async (t) => {
  const { host, desktop, service, spawn, call } = fixture(t);
  desktop.childDepth = 3;
  const task = host.create({ kind: 'task', taskId: 'managed' });
  task.disabledTools = ['read_image'];
  const a = await spawn(task);
  const b = await spawn(a);
  const c = await spawn(b);
  assert.deepEqual(c.disabledTools, ['read_image']);
  assert.equal(service.delegatedTask(c.id), task);
  c.status = 'idle';
  assert.equal(service.delegatedTask(c.id), undefined);
  assert.equal(service.delegatedTask(c.id, true), task);
  c.status = 'running';
  task.takeover = true;
  assert.equal(service.delegatedTask(c.id), undefined);
  task.takeover = false;
  a.parentId = c.id;
  assert.equal(service.delegatedTask(c.id), undefined);
  await assert.rejects(spawn(b), /无法使用/);
  a.parentId = task.id;
  a.archived = true;
  assert.equal(service.delegatedTask(c.id), undefined);
  a.archived = false;
  b.workspace = '/another/workspace';
  assert.equal(service.delegatedTask(c.id), undefined);
  b.workspace = task.workspace;
  const wait = call(b, 'wait_agent', { id: c.id });
  service.interruptChildren(task.id);
  assert.equal((await wait).status, 'interrupted');
  assert.deepEqual([a.status, b.status, c.status], ['interrupted', 'interrupted', 'interrupted']);
  assert.deepEqual(service.activeChildren(task.id), []);
  c.status = 'running';
  assert.equal(service.delegatedTask(c.id), undefined);
  await assert.rejects(spawn(c), /无法使用/);
});

test('the board checks tree, dependencies, revision, owner, readiness and live opt-in', async (t) => {
  const { host, desktop, service, spawn, call, settle } = fixture(t);
  const root = host.create();
  const fork = host.create({ parentId: root.id, workspace: root.workspace });
  const a = await spawn(root);
  const b = await spawn(root);
  assert.ok(!service.tools(root).some((tool) => tool.name.startsWith('team_task_')));
  await assert.rejects(call(a, 'team_task_list'));
  desktop.teamEnabled = true;
  assert.equal(service.tools(a).filter((tool) => tool.name.startsWith('team_task_')).length, 4);
  const create = (s: Session, subject: string, blocked_by: string[] = []) =>
    call(s, 'team_task_create', { subject, description: 'details', blocked_by }) as Promise<TeamTask>;
  const update = (s: Session, task: TeamTask, action: string, extra = {}) =>
    call(s, 'team_task_update', {
      task_id: task.id,
      action,
      expected_revision: task.revision,
      ...extra,
    }) as Promise<TeamTask>;
  const first = await create(root, 'first');
  const second = await create(a, 'second', [first.id]);
  await assert.rejects(update(a, second, 'claim'), /依赖/);
  await assert.rejects(update(root, first, 'set_dependencies', { blocked_by: [second.id] }), /循环/);
  await assert.rejects(call(fork, 'team_task_get', { task_id: first.id }), /本任务树/);
  await assert.rejects(update(fork, first, 'claim'), /本任务树/);
  await assert.rejects(create(fork, 'foreign', [first.id]), /本任务树/);
  await assert.rejects(call(fork, 'team_task_list', { root: root.id }), /参数/);
  assert.deepEqual(host.view(fork.id).teamTasks, []);
  const disposable = host.create();
  await create(disposable, 'temporary');
  await host.forget(disposable.id);
  assert.equal(
    host.catalog.db.prepare('SELECT 1 FROM pi_team_tasks WHERE root=?').get(disposable.id),
    undefined,
  );
  const claimed = await update(a, first, 'claim');
  const markup = renderToStaticMarkup(
    createElement(TeamProgress, {
      tasks: host.view(root.id).teamTasks!,
      sessions: host.catalog.list(),
    }),
  );
  assert.match(markup, /共享任务板/);
  assert.match(markup, /等待 first/);
  assert.ok(markup.includes(a.title));
  await assert.rejects(update(b, first, 'claim'), /版本/);
  await assert.rejects(update(b, claimed, 'edit', { subject: 'other' }), /无权/);
  await assert.rejects(update(root, claimed, 'complete'), /无权/);
  const updated = await update(a, claimed, 'edit', { subject: 'verified' });
  await update(a, updated, 'complete');
  assert.match(JSON.stringify(await call(b, 'team_task_list')), /"ready":true/);
  await update(b, second, 'claim');
  assert.equal(host.view(root.id).teamTasks?.[1].owner, b.id);
  settle(b.id);
  assert.equal(host.view(root.id).teamTasks?.[1].status, 'pending');
  assert.equal(host.view(b.id).teamTasks, undefined);
  await assert.rejects(call(b, 'team_task_list'));
  desktop.teamEnabled = false;
  await assert.rejects(call(a, 'team_task_list'));
  assert.equal(host.view(root.id).teamTasks, undefined);
});

test('reopening SQLite preserves shared work and releases interrupted claims without replay', async (t) => {
  const { host, desktop, spawn, call, close, open } = fixture(t);
  desktop.teamEnabled = true;
  desktop.childDepth = 2;
  const root = host.create();
  const a = await spawn(root);
  const b = await spawn(a);
  const task = await call(root, 'team_task_create', { subject: 'recover', description: 'details' });
  await call(b, 'team_task_update', { task_id: task.id, action: 'claim', expected_revision: 1 });
  await close();
  const reopened = open();
  assert.deepEqual(reopened.service.activeChildren(root.id), []);
  assert.equal(reopened.host.view(root.id).teamTasks?.[0].revision, 3);
  assert.equal(reopened.host.view(root.id).teamTasks?.[0].status, 'pending');
  assert.equal((await reopened.call(root, 'wait_agent', { id: a.id })).status, 'interrupted');
  await assert.rejects(reopened.call(b, 'team_task_list'));
});

test('child startup failure returns its slot and an early parent exit stops its subtree', async (t) => {
  const { host, desktop, service, spawn, settle } = fixture(t);
  desktop.childDepth = 3;
  desktop.childLimit = 2;
  const root = host.create();
  const a = await spawn(root);
  const send = host.send;
  host.send = () => {
    throw Error('boot failed');
  };
  await assert.rejects(spawn(a), /boot failed/);
  host.send = send;
  const b = await spawn(a);
  settle(a.id);
  assert.equal(b.status, 'interrupted');
  assert.deepEqual(service.activeChildren(root.id), []);
});

test('036 a live child displays its effective root policy until local restriction or detachment', async t => {
  const {host, service, spawn, settle}=fixture(t);
  host.extension.isDelegatedChild=s=>service.childIds().has(s.id);
  const root=host.create();
  const child=await spawn(root);
  assert.equal(child.permission,'ask');
  assert.equal(host.describe(child).permission,'allPermissions');
  assert.equal('followDelegationPermission' in host.describe(child),false);
  host.update(root.id,{permission:'auto'});
  assert.equal(host.describe(child).permission,'auto');
  host.update(child.id,{permission:'ask'});
  host.update(root.id,{permission:'allPermissions'});
  assert.equal(host.describe(child).permission,'ask');
  const next=await spawn(root);
  assert.equal(host.describe(next).permission,'allPermissions');
  settle(next.id);
  assert.equal(host.describe(next).permission,'ask');
});
