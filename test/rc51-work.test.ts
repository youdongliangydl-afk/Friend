import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Bridge, Session, Snapshot, Task } from '../src/pi/shared';
import type { AssistantWorkExecution, AssistantWorkRequest } from '../src/pi/assistant-work-access';
import {
  executionLocation, personalSearchItems, readWorkDetail, readWorkFile, readWorkThread, resolveWorkLocation,
  workIndexFor, workRecentKey, workRecents, workScopeKey, workSearch, watchWorkRead, type WorkIndex,
} from '../src/pi/renderer/assistant-work-model';
import {
  AssistantWorkNav, AssistantWorkProject, type AssistantWorkController,
} from '../src/pi/renderer/AssistantWorkProject';
import { scopeProductSnapshot, scopeSnapshot } from '../src/pi/renderer/product-workspace-mode';

function session(id: string, extras?: Partial<Session>): Session {
  return {
    id, title: id, kind: 'chat', workspace: '/ordinary/个人助理', status: 'idle', archived: false,
    permission: 'ask', pinned: false, created: 1, updated: 2, model: 'test', ...extras,
  };
}

function fixture(): Snapshot {
  const task = (id: string, patch?: Partial<Task>): Task => ({
    id, sessionId: 'root-' + id, matterId: 'm-' + id, delegationId: 'delegation-' + id,
    topic: '工作日安排', title: '执行者和内部名称-' + id, goal: '不应显示的目标', workspace: '/private',
    status: 'running', summary: '不可搜索摘要', created: 1, updated: 2, takeover: false, pending: [],
    runs: [], files: [], ...patch,
  });
  return {
    assistantId: 'owner',
    settings: {} as Snapshot['settings'],
    sessions: [
      session('owner', {kind:'assistant'}),
      session('mine'),
      session('root-a', {kind:'task', taskId:'a', managed:true}),
      session('child', {parentId:'root-a', isChild:true}),
      session('root-b', {kind:'task', taskId:'b', managed:true}),
      session('root-c', {kind:'task', taskId:'c', takeover:true}),
      session('root-d', {kind:'task', taskId:'d', privateAssignmentHistory:true}),
      session('root-e', {kind:'task', taskId:'e'}),
      session('root-f', {kind:'task', taskId:'f', projectDiagnosis:true}),
    ],
    tasks: [
      task('a'), task('b'), task('c', {takeover:true}), task('d'),
      task('e', {projectParticipation: {ownerId: 'other', token:'no', directory:{dev:1,ino:9}}}),
      task('f'),
    ],
    workExecutions: ['a','d','f'].map((taskId) => ({
      taskId, ownerId: 'owner', token: 'private-token', sessionId:'root-' + taskId,
    })),
    terminalTasks: [{sessionId:'root-a',command:'private command'} as NonNullable<Snapshot['terminalTasks']>[number]],
    chatSchedules: [{sessionId:'root-a'} as NonNullable<Snapshot['chatSchedules']>[number]],
  };
}

function project(): WorkIndex {
  const execution = (id: string, title: string, updated: number): AssistantWorkExecution => ({
    taskId: 't-' + id, sessionId: id, title, statusLabel: '核对中', updated, runs: [],
    files: [{path:'private/subfolder/表.csv', version: 'v-' + id, role:'source'}],
  });
  return {
    ownerId: 'owner', projectId: 'p',
    items: [
      { id:'matter-a', title:'活动筹备', statusLabel:'进行中', updated:5, executionCount:2,
        executions:[execution('s-1','核对物品',3),execution('s-2','整理座位',5)] },
      { id:'matter-b', title:'活动筹备', statusLabel:'进行中', updated:9, executionCount:1,
        executions:[execution('s-3','核对物品',9)] },
    ],
  };
}

test('ordinary Work keeps same-named real directories and explicit takeovers, never editable assistant roots', () => {
  const raw = fixture();
  const work = scopeProductSnapshot(raw, 'work')!;
  assert.deepEqual(work.sessions.map((s) => s.id), ['mine','root-c']);
  assert.equal(work.sessions[0].workspace, '/ordinary/个人助理');
  assert.equal(work.workExecutions, undefined);
  assert.deepEqual(work.terminalTasks, []);
  assert.deepEqual(work.chatSchedules, []);
  assert.deepEqual(work.tasks, []);
  assert.equal(raw.sessions.length, 9);
  assert.deepEqual(scopeSnapshot(raw,'work')?.workExecutions?.map((e) => e.taskId), ['a']);
  assert.equal(scopeProductSnapshot(undefined,'work'), undefined);
});

test('Personal only navigates the owner and matches matter facts without worker titles, commands or project paths', () => {
  const personal = scopeProductSnapshot(fixture(),'personal')!;
  assert.deepEqual(personal.sessions.map((s) => s.id), ['owner']);
  assert.deepEqual(personal.tasks.map((s) => s.id), ['a','b']);
  assert.deepEqual(personal.terminalTasks, []);
  assert.equal(personal.workExecutions, undefined);
  const visible = personalSearchItems(personal,'工作日');
  assert.equal(visible.length,2);
  assert.notEqual(visible[0].title, visible[1].title);
  assert.equal(visible[0].status,'进行中');
  assert.deepEqual(visible.map((r) => r.id).sort(), ['matter:m-a','matter:m-b']);
  for (const hidden of ['执行者','摘要','目标','private','root-a','token']) {
    assert.deepEqual(personalSearchItems(personal,hidden), []);
    assert(!JSON.stringify(visible).includes(hidden));
  }
});

test('authorized list rejects owner mismatches and ambiguous bindings, sorting without mutating the source', () => {
  const raw = project();
  assert.throws(() => workIndexFor('other',raw));
  assert.throws(() => workIndexFor('owner',{ ...raw, projectId:'' }));
  assert.throws(() => workIndexFor('owner',{ ...raw, items: [...raw.items,raw.items[0]] }));
  const index = workIndexFor('owner',raw);
  assert.equal(index.items[0].id,'matter-b');
  assert.equal(raw.items[0].id,'matter-a');
  raw.items[1].executions[0].sessionId='s-1';
  assert.throws(() => workIndexFor('owner',raw));
});

test('search includes authorized matter, task and base filename, never folder paths', () => {
  const index = project();
  assert.deepEqual(workSearch(index,'活动').map((h) => h.execution.sessionId), ['s-3','s-2','s-1']);
  assert.deepEqual(workSearch(index,'物品').map((h) => h.item.id), ['matter-b','matter-a']);
  assert.equal(workSearch(index,' 表.CSV ').every((h) => h.file === '表.csv'),true);
  assert.equal(workSearch(index,'表.csv').length,3);
  assert.deepEqual(workSearch(index,'subfolder'),[]);
  assert.deepEqual(workSearch(index,'s-3'),[]);
});

test('a recent record is an ID-only hint and is resolved in its owner and project, never by same title', () => {
  const index = project();
  const [a,b] = index.items;
  const previous = executionLocation(a,a.executions[0]);
  const next = executionLocation(b,b.executions[0]);
  const poisoned = JSON.stringify([{...previous,title:'私聊',token:'secret'},previous, { ...next, taskId:'gone' }]);
  assert.deepEqual(workRecents(index,poisoned,next), [next,previous]);
  assert.deepEqual(workRecents(index,'not-json'), []);
  const withoutA = { ...index, items:[b] };
  assert.deepEqual(workRecents(withoutA,poisoned),[]);
  assert.notEqual(workRecentKey(index),workRecentKey({...index,projectId:'other'}));
  assert.notEqual(workRecentKey(index),workRecentKey({...index,ownerId:'other'}));
  const dst = {ownerId:index.ownerId,projectId:index.projectId,location:previous};
  assert.equal(resolveWorkLocation(withoutA,dst), undefined);
  assert.equal(resolveWorkLocation(index,{...dst,projectId:'other'}), undefined);
  assert.equal(resolveWorkLocation(index,{...dst,ownerId:'other'}), undefined);
  assert.equal(resolveWorkLocation(index,{...dst,location:{...previous,taskId:'changed'}}), undefined);
});

test('grant changes invalidate the Work index, ordinary drafting and stream deltas do not', () => {
  const snapshot = fixture();
  const original = workScopeKey(snapshot);
  snapshot.sessions[1].draft='unsent';
  snapshot.sessions[1].updated++;
  snapshot.sessions[2].updated++;
  assert.equal(workScopeKey(snapshot),original);
  for(const mutate of [
    (s: Snapshot) => { s.assistantId='another-owner'; },
    (s: Snapshot) => { s.sessions[2].privateAssignmentHistory=true; },
    (s: Snapshot) => { s.sessions[2].takeover=true; },
    (s: Snapshot) => { s.workExecutions![0].token='rotated'; },
    (s: Snapshot) => { s.tasks[0].workspace='/changed'; },
    (s: Snapshot) => { s.workExecutions=[]; },
  ]) {
    const next=fixture(); mutate(next);
    assert.notEqual(workScopeKey(next),original);
  }
});

test('only detail, thread and the exact archived version reach the authorized read API', async () => {
  const index=project();
  const item=index.items[0], execution=item.executions[0], file=execution.files[0];
  const requests: AssistantWorkRequest[]=[];
  const readOnly = {
    assistantWork: (async (r:AssistantWorkRequest) => {
      requests.push(r);
      switch(r.op) {
        case 'detail':return {item,executions:item.executions};
        case 'thread':return {sessionId:r.sessionId, title:'记录', messages:[],truncated:false};
        case 'savedFile':return { ...r, kind:'text',text:'示例',truncated:false };
        default:throw Error('unexpected operation');
      }
    }) as Bridge['assistantWork'],
  };
  const target={ownerId:index.ownerId,projectId:index.projectId,location:executionLocation(item,execution)};
  const selected=await readWorkDetail(readOnly,index,target);
  assert.equal(selected.current,execution);
  await readWorkThread(readOnly,index,item,execution);
  await readWorkFile(readOnly,index,item,execution,file);
  assert.deepEqual(requests,[
    {op:'detail',ownerId:'owner',itemId:'matter-a'},
    {op:'thread',ownerId:'owner',itemId:'matter-a',sessionId:'s-1'},
    {op:'savedFile',ownerId:'owner',itemId:'matter-a',sessionId:'s-1',path:file.path,version:file.version},
  ]);
  await assert.rejects(readWorkDetail(readOnly,index,{...target,ownerId:'another'}));
  await assert.rejects(readWorkThread(readOnly,index,item,{...execution,sessionId:'gone'}));
  await assert.rejects(readWorkFile(readOnly,index,item,execution,{...file,version:'no'}));
  assert.equal(requests.length,3);
});

test('mismatched detail, thread, version and file replies cannot substitute for a stale request', async () => {
  const index=project(), item=index.items[0], execution=item.executions[0], file=execution.files[0];
  const reader = (data: unknown) => ({ assistantWork: (async () => data) as Bridge['assistantWork'] });
  const target={ownerId:index.ownerId,projectId:index.projectId,location:executionLocation(item,execution)};
  await assert.rejects(readWorkDetail(reader({item:index.items[1],executions:[execution]}),index,target));
  await assert.rejects(readWorkDetail(reader({item,executions:[item.executions[1]]}),index,target));
  await assert.rejects(readWorkThread(reader({sessionId:'other'}),index,item,execution));
  for (const patch of [{sessionId:'other'},{version:'older'},{path:'other'}])
    await assert.rejects(readWorkFile(reader({sessionId:execution.sessionId,...file,...patch}),index,item,execution,file));
});

test('project entry, recent history and item list render as read-only affordances, never a composer', () => {
  const index=project();
  const fail=()=>assert.fail('rendering cannot dispatch actions');
  const controller: AssistantWorkController={
    enabled:true,ownerId:index.ownerId,index,target:{ownerId:index.ownerId,projectId:index.projectId},
    failed:undefined,recents:[executionLocation(index.items[0],index.items[0].executions[1])],
    open:fail,close:fail,refresh:fail,visited:fail,
  };
  const nav=renderToStaticMarkup(createElement(AssistantWorkNav,{controller}));
  const recent=renderToStaticMarkup(createElement(AssistantWorkNav,{controller,recent:true}));
  const main=renderToStaticMarkup(createElement(AssistantWorkProject,{controller,onSearch:fail}));
  assert.match(nav,/data-assistant-project/);
  assert.match(recent,/data-assistant-recent="s-2"/);
  assert.equal((main.match(/data-work-item=/g)||[]).length,2);
  assert.match(main,/仅查看/);
  assert.doesNotMatch(main+nav+recent,/textarea|contenteditable|接管|重新运行|private\/subfolder|执行者和内部名称/);
  const revoked=renderToStaticMarkup(createElement(AssistantWorkNav,{
    controller:{...controller,index:{...index,items:[]}},recent:true,
  }));
  assert.doesNotMatch(revoked,/整理座位/);
});


test('a stale ordinary chat row referencing an assignment remains outside editable Work', () => {
  const snapshot = fixture();
  snapshot.sessions[2] = session('root-a');
  assert.deepEqual(scopeProductSnapshot(snapshot, 'work')!.sessions.map((s) => s.id), ['mine','root-c']);
  const orphan = { ...snapshot, assistantId: 'absent' };
  const scoped = scopeProductSnapshot(orphan, 'personal')!;
  assert.deepEqual(scoped.tasks, []);
  assert.deepEqual(personalSearchItems(scoped, ''), []);
});

test('Personal status matches the current matter without indexing sensitive decision text', () => {
  const snapshot = scopeProductSnapshot(fixture(),'personal')!;
  const decision = {
    id:'request',token:'opaque',state:'pending',kind:'missing',matterId:'m-b',
    title:'不要展示的决定标题',detail:'内部资料',choices:[],canCheck:false,
  } as const;
  const decisions = [{...decision,choices:[]}];
  assert.deepEqual(personalSearchItems(snapshot, '待补件', decisions).map((r) => r.id), ['matter:m-b']);
  assert.deepEqual(personalSearchItems(snapshot,'内部资料',decisions), []);
  assert.deepEqual(personalSearchItems(snapshot,'待补件',[{...decisions[0],updated:true}]), []);
});


test('switching owners invalidates old list, thread and file replies, including a late rejection', async () => {
  const results: unknown[] = [];
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const success = new Promise<string>((done) => { resolve = done; });
  const failure = new Promise<string>((_, fail) => { reject = fail; });
  const publish = (result: unknown) => results.push(result);
  const cancelList = watchWorkRead(() => success, publish);
  const cancelFile = watchWorkRead(() => failure, publish);
  cancelList(); cancelFile();
  watchWorkRead(async () => 'new user', publish);
  await Promise.resolve();
  resolve('prior user');
  reject(new Error('prior user denied'));
  await Promise.resolve();
  assert.deepEqual(results, [{value:'new user'}]);
});
