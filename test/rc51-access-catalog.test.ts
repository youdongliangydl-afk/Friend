import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AssistantWorkAccess, assertAssignmentRead } from '../src/pi/assistant-work-access';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import type { Settings } from '../src/pi/shared';

// The original Pi catalog, manager, grant checks, task creation, board and on-disk store
// are exercised together. Only model execution is replaced with queue admission.
function catalog(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'pi-rc51-work-')));
  const root = join(base, 'profile');
  const path = join(base, 'project');
  mkdirSync(path);
  const settings: Settings = {
    profiles: [{ id: 'stub', model: 'stub', baseUrl: '', active: true, locked: false }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const grants = new Set<string>();
  const store = new LocalReviewStore(root);
  let admissions = 0;
  function start() {
    const host = new PiHost(root, '', {
      get: () => settings,
      model: () => { throw Error('No model in access tests'); },
      web: () => ({ provider: 'duckduckgo' }),
    }, () => {});
    const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
    const manager = coordinator.manager;
    const owner = host.catalog.get(manager.ensure());
    manager.setProjectAccess({ candidates: () => [...grants], permitted: (id, ws) => id === owner.id && ws === path });
    let current: string | undefined;
    let input: string | undefined;
    host.currentRequestId = id => id === owner.id ? current : undefined;
    host.currentInput = id => id === owner.id ? input : undefined;
    host.currentUserEntryId = id => id === owner.id && current ? 'entry-' + current : undefined;
    host.send = (a, _context, internal) => {
      const id = a.requestId ?? randomUUID();
      admissions++;
      host.catalog.admit(host.catalog.get(a.id), {
        id, text: a.text, attachments: [], mode: a.mode ?? 'steer', status: 'queued',
      }, internal);
      return id;
    };
    const board = new PersonalBoardService(store, {
      enabled: () => coordinator.assistantEnabled,
      snapshot: () => coordinator.snapshot(),
      messages: id => host.view(id).messages,
      checkWorkProject: task => manager.workProjectReadable(task.id),
    });
    const access = new AssistantWorkAccess({
      catalogScope: root,
      snapshot: () => {
        const state = coordinator.snapshot();
        return { ...state, workExecutions: board.workExecutions(state) };
      },
      readable: id => manager.workProjectReadable(id),
      temporaryMatters: ownerId => new Set(board.handle({ op: 'list', ownerId }).items.filter(i => i.executionCount).map(i => i.id)),
      reports: ownerId => manager.personalFeedback(host.catalog.get(ownerId))?.reports ?? [],
      messages: id => host.view(id).messages,
      deliveryView: ref => manager.deliveryView(ref),
      archiveText: () => { throw Error('Unexpected archive read'); },
    });
    async function create(matterId?: string) {
      const text = '整理本次活动的物品统计';
      const requestId = randomUUID();
      manager.input({ type: 'send', id: owner.id, text, requestId, matterId });
      host.catalog.mark(requestId, owner.id, 'consumed');
      current = requestId;
      input = text;
      await manager.call(owner, 'task_create', {
        title: '活动清单', goal: '整理物品数量', ...(matterId && { matterId, projectIndex: 1 }),
      }, new AbortController().signal);
      const task = manager.list().find(s => s.delegationId === requestId);
      assert.ok(task, 'task_create must have admitted a real task');
      return task;
    }
    return {
      host, manager, access, owner, board, create,
      list: () => access.handle({ op: 'list', ownerId: owner.id }),
      close: async () => { coordinator.close(); await host.close(); },
    };
  }
  let running = start();
  t.after(async () => { await running.close(); rmSync(base, { recursive: true, force: true }); });
  return {
    path, store,
    get admissions() { return admissions; },
    get app() { return running; },
    restart: async () => { await running.close(); running = start(); },
  };
}

test('real catalog survives reopen and denies a replaced directory, revoked grant and stale execution link', async t => {
  const h = catalog(t);
  const { manager, owner } = h.app;
  const matterId = manager.createMatter({
    type: 'createMatter', id: owner.id, requestId: randomUUID(), title: '活动', goal: '核对数量',
    projects: [h.path], files: [], dispatch: false,
  });
  const task = await h.app.create(matterId);
  const thread = { op: 'thread', ownerId: owner.id, itemId: matterId, sessionId: task.sessionId } as const;
  const [link] = h.app.board.workExecutions();
  assert.equal(link?.sessionId, task.sessionId);
  const before = h.admissions;
  const original = await h.app.list();
  const list = original.items[0];
  assert.equal(list?.id, matterId);
  assert.equal(list.executions[0].taskId, task.id);
  assert.equal(list.executions[0].runs[0].id, task.currentRunId);
  await h.app.access.handle(thread);
  assert.equal(h.admissions, before);
  assert.equal(manager.list()[0].takeover, false);
  assert.equal(manager.list()[0].runs.length, 1);

  await h.restart();
  const after = await h.app.list();
  assert.equal(after.projectId, original.projectId);
  assert.equal(after.items[0]?.executions[0]?.sessionId, task.sessionId);
  assert.equal(h.app.manager.list()[0].takeover, false);
  assert.equal(h.app.manager.list()[0].runs.length, 1);
  assert.equal(h.admissions, before);

  renameSync(h.path, h.path + '-old');
  mkdirSync(h.path);
  assert.deepEqual((await h.app.list()).items, []);
  await assert.rejects(h.app.access.handle(thread), /暂时无法查看/);
  assert.throws(() => h.app.board.assertWorkExecution(task.sessionId, link), /失效/);
  renameSync(h.path, h.path + '-replacement');
  renameSync(h.path + '-old', h.path);
  assert.equal((await h.app.list()).items.length, 1);
  h.app.manager.revokeProjectParticipation(owner.id, { sessionId: task.sessionId });
  await assert.rejects(h.app.access.handle(thread), /暂时无法查看/);
  assert.deepEqual((await h.app.list()).items, []);
  assert.throws(() => h.app.board.assertWorkExecution(task.sessionId, link), /失效/);
  await h.restart();
  assert.deepEqual((await h.app.list()).items, []);
});

test('an admitted temporary root is browseable, with no editable Work entry and no permission after exclusion', async t => {
  const h = catalog(t);
  const task = await h.app.create();
  const id = h.app.owner.id;
  assert.equal(h.app.host.catalog.get(task.sessionId).temporary, true);
  assert.equal(task.projectParticipation, undefined);
  assert.deepEqual(h.app.board.workExecutions(), []);
  const before = h.admissions;
  assert.equal((await h.app.list()).items[0]?.executions[0]?.sessionId, task.sessionId);
  assert.equal(h.admissions, before);
  await h.restart();
  assert.equal((await h.app.list()).items[0]?.executions[0]?.sessionId, task.sessionId);
  h.store.exclude(id, task.sessionId, true);
  assert.deepEqual((await h.app.list()).items, []);
  assert.deepEqual(h.app.board.workExecutions(), []);
});

test('removing a matter grant invalidates tokenless desktop reads even while the directory is unchanged', async t => {
  const h = catalog(t);
  const { manager, owner, host, board, access } = h.app;
  const matterId = manager.createMatter({
    type: 'createMatter', id: owner.id, requestId: randomUUID(), title: '活动', goal: '核对数量',
    projects: [h.path], files: [], dispatch: false,
  });
  const task = await h.app.create(matterId);
  const session = host.catalog.get(task.sessionId);
  const [link] = board.workExecutions();
  const request = { op: 'thread', ownerId: owner.id, itemId: matterId, sessionId: session.id } as const;
  assert.doesNotThrow(() => assertAssignmentRead(session, manager));
  await access.handle(request);
  manager.updateMatter({ type: 'updateMatter', id: owner.id, matterId, patch: { projects: [] } });
  assert.equal(manager.projectParticipationCurrent(task.id), true);
  assert.equal(manager.workProjectReadable(task.id), false);
  assert.throws(() => board.assertWorkExecution(session.id, link), /失效/);
  assert.throws(() => assertAssignmentRead(session, manager), /暂时无法查看/);
  await assert.rejects(access.handle(request), /暂时无法查看/);
  assert.deepEqual((await h.app.list()).items, []);
});

test('clearing the default grant invalidates a direct request, including after selecting the same path again', async t => {
  const h = catalog(t);
  const { owner, host, manager } = h.app;
  owner.delegationRoot = h.path;
  host.catalog.save(owner);
  const task = await h.app.create();
  const request = { op: 'thread', ownerId: owner.id, itemId: task.matterId, sessionId: task.sessionId } as const;
  const savedSession = host.catalog.get(task.sessionId);
  await h.app.access.handle(request);
  const before = h.admissions;
  manager.revokeProjectSelection(owner.id, h.path);
  owner.delegationRoot = undefined;
  host.catalog.save(owner);
  for (const target of [undefined, h.path]) {
    owner.delegationRoot = target;
    host.catalog.save(owner);
    assert.deepEqual((await h.app.list()).items, []);
    await assert.rejects(h.app.access.handle(request), /暂时无法查看/);
    assert.throws(() => assertAssignmentRead(savedSession, manager), /暂时无法查看/);
  }
  assert.equal(h.admissions, before);
});
