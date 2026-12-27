import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { assertAssignmentRead } from '../src/pi/assistant-work-access';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { desktopSnapshot } from '../src/pi/desktop-visibility';
import { PiHost } from '../src/pi/host';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { pausePersonalMatter, personalPauseSnapshot } from '../src/pi/personal-pause';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { historicalMatter, indexMatters } from '../src/pi/renderer/personal-navigation';
import { groupTasksByMatter } from '../src/pi/renderer/assistant-desk';
import type { Session, Settings, Snapshot } from '../src/pi/shared';

function setup(t: TestContext) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'pi-visibility-')));
  const root = join(folder, 'profile');
  const path = join(folder, 'user-data');
  mkdirSync(path);
  const store = new LocalReviewStore(root);
  const settings: Settings = {
    profiles: [{ id: 'local', model: 'fixture', baseUrl: '', active: true, locked: false }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(root, '', {
    get: () => settings, model: () => assert.fail('no model'), web: () => ({ provider:'duckduckgo' }),
  }, () => {});
  const app = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  t.after(async () => { app.close(); await host.close(); rmSync(folder, { recursive:true, force:true }); });
  const { manager } = app;
  const owner = host.catalog.get(manager.ensure());
  const ownerId = owner.id;
  const decisions = new PersonalDecisionService(id => id === ownerId);
  manager.setProjectDecisionService(decisions);
  manager.setDecisionService(decisions, (id, sid) => store.scope(id).excluded.includes(sid));
  manager.setProjectAccess({ candidates: () => [], permitted: (id, dir) => id === ownerId && dir === path });
  // Keep the real catalog, ownership state, grants and receipts. Only model execution is replaced.
  // The queue-only fixture has no subprocess. Model the worker identity
  // separately so a catalog status alone cannot issue a pause ticket.
  const workers = new Map<string,number>();
  host.waitWorker = id => workers.get(id);
  const text = '核对本次活动人数';
  let current = '';
  host.currentRequestId = id => id === ownerId ? current : undefined;
  host.currentInput = id => id === ownerId ? text : undefined;
  host.currentUserEntryId = id => id === ownerId ? 'message-' + current : undefined;
  host.send = (input, _context, internal) => {
    const id = input.requestId ?? randomUUID();
    host.catalog.admit(host.catalog.get(input.id), {
      id, text: input.text, attachments: [], mode: input.mode ?? 'steer', status: 'queued',
    }, internal);
    return id;
  };
  const canReadAssignment = (taskId: string, sid: string) => manager.desktopAssignmentReadable(taskId, sid);
  const reads: string[] = [];
  const board = new PersonalBoardService(store, {
    enabled: () => true, snapshot: () => app.snapshot(), canReadAssignment,
    checkWorkProject: task => manager.workProjectReadable(task.id),
    messages: id => { reads.push(id); return [{id: 'answer', role:'assistant', text:'内部记录', at:1}]; },
  }, decisions);
  const projected = () => desktopSnapshot(app.snapshot(), canReadAssignment);
  const create = async (matterId?: string) => {
    current = randomUUID();
    manager.input({ type:'send', id: ownerId, text, requestId: current, matterId });
    host.catalog.mark(current, ownerId, 'consumed');
    await manager.call(owner, 'task_create', {
      title: '核对人员', goal: text, ...(matterId && { matterId, projectIndex:1 }),
    }, new AbortController().signal);
    const task = manager.list().find(item => item.delegationId === current);
    assert.ok(task);
    const session = host.catalog.get(task.sessionId);
    return { task, session, entry: { ownerId, itemId: task.matterId, sessionId: task.sessionId } };
  };
  const matter = () => manager.createMatter({
    type:'createMatter', id:ownerId, requestId:randomUUID(), title:'同名活动',
    goal:text, projects:[path], files:[], dispatch:false,
  });
  const changeDefault = (dir?: string) => {
    if (owner.delegationRoot && owner.delegationRoot !== dir) manager.revokeProjectSelection(ownerId, owner.delegationRoot, 'default');
    owner.delegationRoot = dir;
    host.catalog.save(owner);
  };
  function consumeReply() {
    current = randomUUID();
    manager.input({ type:'send', id:ownerId, requestId:current, text, personalChat:true });
    host.catalog.mark(current,ownerId,'consumed');
  }
  return { host, workers, folder, board, store, ownerId, manager, projected, reads, create, path, matter, changeDefault,
    consumeReply, decisions };
}

test('excluded temporary task invalidates the old direct desktop reader as well as the current project', async t => {
  const h = setup(t);
  const { task, session } = await h.create();
  assert.equal(session.temporary, true);
  assert.doesNotThrow(() => assertAssignmentRead(session, h.manager));
  h.store.exclude(h.ownerId, session.id, true);
  assert.equal(h.manager.workProjectReadable(task.id), false);
  assert.throws(() => assertAssignmentRead(session, h.manager), /暂时无法查看/);
  assert.equal(h.projected().tasks.length, 0);
});

test('old list, detail, thread and authorization targets disappear on matter source removal', async t => {
  const h = setup(t);
  const itemId = h.matter();
  const { entry, task } = await h.create(itemId);
  const detail = { op:'detail', ownerId:h.ownerId, itemId } as const;
  const scope = { op:'scopeTargets', ownerId:h.ownerId } as const;
  const before = await h.board.handle(detail);
  assert.ok('executions' in before);
  assert.equal(before.executions[0].sessionId, entry.sessionId);
  assert.equal(h.board.handle({ op:'thread', ...entry }).messages.length, 1);
  h.manager.updateMatter({ type:'updateMatter', id:h.ownerId, matterId:itemId, patch:{projects:[]} });
  assert.equal(h.manager.workProjectReadable(task.id), false);
  assert.throws(() => h.board.handle(detail), /事项/);
  assert.deepEqual(h.board.handle({ op:'list', ownerId:h.ownerId }).items, []);
  assert.throws(() => h.board.handle({ op:'thread', ...entry }), /不可见/);
  assert.equal(h.board.handle(scope).targets.some(target => target.sessionId === entry.sessionId), false);
  assert.deepEqual(h.reads, [entry.sessionId]);
});

test('a stale default-project citation cannot resolve in a fresh desktop snapshot, even after reselecting that path', async t => {
  const h = setup(t);
  h.changeDefault(h.path);
  const { task } = await h.create();
  assert.ok(h.projected().tasks.length);
  h.changeDefault();
  for (const dir of [undefined, h.path]) {
    h.changeDefault(dir);
    const view = h.projected();
    assert.ok(!view.sessions.some(s => s.id === task.sessionId));
    assert.ok(!view.tasks.some(row => row.id === task.id));
    const index = indexMatters(groupTasksByMatter(view.tasks, view.matters));
    assert.equal(historicalMatter(index,{ kind:'matter', id:task.matterId, title:'旧引用', count:1 }), undefined);
    assert.equal(historicalMatter(index,{ kind:'task', id:task.id, title:'旧执行' }), undefined);
  }
});

test('changing the default does not revoke an independently authorized matter at the same path', async t => {
  const h = setup(t);
  h.changeDefault(h.path);
  const { task, session } = await h.create(h.matter());
  assert.ok(h.manager.workProjectReadable(task.id));
  h.changeDefault();
  assert.equal(h.manager.workProjectReadable(task.id), true);
  assert.doesNotThrow(() => assertAssignmentRead(session,h.manager));
  assert.equal(h.projected().tasks[0]?.id, task.id);
  assert.equal(h.board.handle({op:'detail',ownerId:h.ownerId,itemId:task.matterId}).executions.length, 1);
});

test('revocation removes derived rows, keeps ordinary and taken-over roots and does not mutate the catalog', () => {
  const original = {
    assistantId:'owner', sessions:[
      {id:'owner',kind:'assistant'}, {id:'ordinary',kind:'chat'}, {id:'held',taskId:'t',kind:'task'},
      {id:'child',parentId:'held'}, {id:'mine',kind:'task',taskId:'mine-t',takeover:true},
    ], tasks:[
      { id:'t',sessionId:'held',matterId:'gone',runs:[] },
      { id:'mine-t',sessionId:'mine',matterId:'active',runs:[],takeover:true },
    ], matters:[{id:'gone'},{id:'active'}], workExecutions:[{taskId:'t',sessionId:'held'}],
    chatSchedules:[{sessionId:'child'}],terminalTasks:[{sessionId:'child'}],doroBrief:{tasks:[{id:'t'}]},
  } as unknown as Snapshot;
  const originalJson = JSON.stringify(original);
  const view = desktopSnapshot(original, () => false);
  assert.deepEqual(view.sessions.map(s => s.id),['owner','ordinary','mine']);
  assert.deepEqual(view.matters?.map(m => m.id),['active']);
  assert.deepEqual(view.workExecutions,[]);
  assert.deepEqual(view.chatSchedules,[]);
  assert.deepEqual(view.terminalTasks,[]);
  assert.equal(view.doroBrief,undefined);
  assert.equal(JSON.stringify(original),originalJson);
  const deny = {id:'owner', desktopAssignmentReadable: () => false};
  for (const id of ['ordinary','mine']) {
    const session = view.sessions.find(s => s.id === id) as Session;
    assert.doesNotThrow(() => assertAssignmentRead(session,deny));
  }
});

test('partial access marks only a still-visible matter without exposing a hidden sibling or obsolete ids', () => {
  const snapshot = {
    assistantId:'owner', sessions:[
      {id:'owner',kind:'assistant'}, {id:'ok',kind:'task',taskId:'one'},
      {id:'revoked',kind:'task',taskId:'two'}, {id:'hidden',kind:'task',taskId:'three'},
    ], tasks:[
      {id:'one',sessionId:'ok',matterId:'common',runs:[]},
      {id:'two',sessionId:'revoked',matterId:'common',title:'secret-name',runs:[]},
      {id:'three',sessionId:'hidden',matterId:'private-id',runs:[]},
    ], matters:[{id:'common',projects:['secret-path']},{id:'private-id'}],
  } as unknown as Snapshot;
  const projected = desktopSnapshot(snapshot, (id, session) => id === 'one' && session === 'ok');
  assert.deepEqual(projected.unavailableMatterIds, ['common']);
  assert.deepEqual(projected.tasks.map(t => t.id), ['one']);
  assert.doesNotMatch(JSON.stringify(projected),/private-id|secret-|revoked|hidden/);
  const none = desktopSnapshot(projected, () => false);
  assert.equal(none.unavailableMatterIds, undefined);
  assert.doesNotMatch(JSON.stringify(none),/common/);
});

test('prior assistant identity and a detached ordinary chat are distinguished even without a current task', () => {
  const deny = {id:'owner', desktopAssignmentReadable: () => false};
  assert.throws(() => assertAssignmentRead({kind:'assistant', id:'prior'} as Session,deny),/暂时无法查看/);
  assert.doesNotThrow(() => assertAssignmentRead({kind:'chat', id:'mine',detachedAssignment:true} as Session,deny));
  const view = desktopSnapshot({
    assistantId:'owner', sessions:[{kind:'assistant',id:'owner'},{kind:'assistant',id:'prior'},
      {kind:'chat',id:'mine',detachedAssignment:true}], tasks:[
      {id:'earlier',sessionId:'mine',matterId:'old',runs:[],status:'cancelled'},
    ],
  } as unknown as Snapshot, () => false);
  assert.deepEqual(view.sessions.map(s => s.id),['owner','mine']);
});

test('stopping an unrelated assistant reply leaves the earlier project decision usable exactly once', async t => {
  const h = setup(t);
  const paths = ['north','south'].map(part => join(h.folder,part,'报表助手'));
  for (const dir of paths) mkdirSync(dir,{recursive:true});
  h.manager.setProjectAccess({ candidates:() => paths, permitted:(id,dir) => id === h.ownerId && paths.includes(dir) });
  const matterId = h.manager.createMatter({
    type:'createMatter', id:h.ownerId, requestId:randomUUID(), title:'月度报表',
    goal:'给报表助手加 PDF 和 Excel 导出，做好告诉我', projects:paths, files:[], dispatch:true,
  });
  const [before] = h.decisions.pending(h.ownerId);
  assert.equal(before.matterId,matterId);
  h.consumeReply();
  const owner = h.host.catalog.get(h.ownerId);
  owner.status = 'running';
  h.manager.stopPersonalReply(h.ownerId);
  h.manager.stopMacRequest(h.ownerId);
  h.host.stop(h.ownerId);
  // No model runner is attached in this catalog test.
  owner.status = 'idle';
  const [after] = h.decisions.pending(h.ownerId);
  assert.equal(after.id,before.id);
  assert.equal(after.token,before.token);
  const choice = after.choices.find(c => c.detail === paths[0]);
  assert.ok(choice);
  const resolve = () => h.decisions.resolve(h.ownerId,after.id,after.token,{kind:'choice',choiceId:choice.id});
  assert.equal((await resolve()).status,'resolved');
  await assert.rejects(resolve(),/失效/);
  assert.equal(h.decisions.count(h.ownerId),0);
});

test('the current desktop projection gates a precise stop, without claiming a worker acknowledgment', async t => {
  const h = setup(t);
  h.changeDefault(h.path);
  const a = await h.create(h.matter());
  const b = await h.create(h.matter());
  for (const { session } of [a, b]) {
    for (const queued of h.host.catalog.queue(session.id)) h.host.catalog.mark(queued.id, session.id, 'consumed');
    session.status = 'running';
  }
  const snapshot = () => personalPauseSnapshot(h.projected(),h.manager);
  assert.ok(snapshot().tasks.every(item => !item.pauseTicket));
  h.workers.set(a.session.id, 101);
  h.workers.set(b.session.id, 102);
  const shown = snapshot();
  const ticket = shown.tasks.find(item => item.id === a.task.id)?.pauseTicket;
  assert.ok(ticket);
  assert.ok(shown.tasks.find(item => item.id === b.task.id)?.pauseTicket);
  const stop = { type:'pauseMatter',id:h.ownerId,ticket } as const;
  const pause = (matterId?: string) => pausePersonalMatter({...stop,matterId},h.projected(),h.manager);
  assert.throws(() => pause(),/变化/);
  assert.throws(() => pause(b.task.matterId),/变化/);
  assert.ok(h.manager.list().every(item => item.status === 'running'));
  pause(a.task.matterId);
  const after = snapshot();
  assert.equal(after.tasks.find(item => item.id === b.task.id)?.status,'running');
  const stopped = after.tasks.find(item => item.id === a.task.id);
  assert.equal(stopped?.status,'stopped');
  assert.equal(stopped?.pausedByOwner,undefined);
  assert.throws(() => pause(a.task.matterId),/变化/);
});

test('an outstanding stop ticket cannot operate after a grant is removed', async t => {
  const h = setup(t);
  const { session, task } = await h.create(h.matter());
  for (const queued of h.host.catalog.queue(session.id)) h.host.catalog.mark(queued.id,session.id,'consumed');
  session.status = 'running';
  h.workers.set(session.id, 101);
  const shown = personalPauseSnapshot(h.projected(),h.manager);
  const ticket = shown.tasks[0]?.pauseTicket;
  assert.ok(ticket);
  h.manager.updateMatter({type:'updateMatter',id:h.ownerId,matterId:task.matterId,patch:{projects:[]}});
  const action = {type:'pauseMatter',id:h.ownerId,matterId:task.matterId,ticket} as const;
  assert.throws(() => pausePersonalMatter(action,h.projected(),h.manager), /变化/);
  assert.equal(h.manager.list()[0].status,'running');
});

test('a real mixed matter keeps its authorized Work branch but the original whole-item link cannot be used', async t => {
  const h = setup(t);
  const itemId = h.matter();
  const left = await h.create(itemId);
  const right = await h.create(itemId);
  assert.notEqual(left.session.id,right.session.id);
  h.manager.revokeProjectParticipation(h.ownerId,{ sessionId:left.session.id });
  const view = h.projected();
  assert.deepEqual(view.unavailableMatterIds,[itemId]);
  assert.deepEqual(view.tasks.map(item => item.id),[right.task.id]);
  assert.deepEqual(h.board.workExecutions().map(link => link.sessionId),[right.session.id]);
  assert.doesNotThrow(() => assertAssignmentRead(right.session,h.manager));
  assert.throws(() => assertAssignmentRead(left.session,h.manager),/暂时无法查看/);
  assert.throws(() => h.board.handle({op:'detail',ownerId:h.ownerId,itemId}),/事项/);
  assert.throws(() => h.manager.input({type:'send',id:h.ownerId,requestId:randomUUID(),
    personalChat:true,matterId:itemId,text:'补充原要求'}),/引用|不可见|协作|权限/);
});
