import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MatterRail } from '../src/pi/renderer/MatterRail';
import type { Message, Session, Snapshot, Task } from '../src/pi/shared';
import { desktopSnapshot } from '../src/pi/desktop-visibility';
import { personalPauseSnapshot, pausePersonalMatter } from '../src/pi/personal-pause';
import { scopeProductSnapshot } from '../src/pi/renderer/product-workspace-mode';
import { groupTasksByMatter } from '../src/pi/renderer/assistant-desk';
import { matterBackground, matterProgress, personalMatterGroups } from '../src/pi/renderer/personal-matter-view';
import {
  draftMatter, editableMatter, historicalMatter, indexMatters, matterReferenceIssue,
  pauseMatchesDraft, personalSendContext,
} from '../src/pi/renderer/personal-navigation';

const owner = 'primary';
function assignment(id: string, matterId: string, withdrawn = false): Task {
  return {
    id, matterId, topic: '同名事项', title: '内部工作 ' + id, sessionId:'s-' + id,
    status:'running', summary:'', created:1, updated:5, takeover:false, goal:'',
    delegationId:'d-' + id, workspace:'/sample/' + id, pending:[], files:[], runs:[],
    currentRunId:'r-' + id, projectParticipation:{ ownerId:owner, token:'ticket-' + id,
      directory:{dev:1,ino:2}, ...(withdrawn && {withdrawn:true}) },
  };
}

function snapshot(tasks: Task[]): Snapshot {
  return { assistantId:owner, tasks,
    sessions:[{ id:owner, kind:'assistant', status:'idle' },
      ...tasks.map(t => ({id:t.sessionId, taskId:t.id, kind:'task', status:'running',
        workspace:t.workspace, managed:true}))] as Session[],
    settings:{} as Snapshot['settings'],
    matters:[...new Set(tasks.map(t => t.matterId))].map(id => ({
      id, title:'同名事项', goal:'', projects:[], references:[], created:1, updated:1,
    })),
  };
}

function personal(...tasks: Task[]) {
  const scope = scopeProductSnapshot(desktopSnapshot(snapshot(tasks)), 'personal')!;
  const groups = personalMatterGroups(groupTasksByMatter(scope.tasks, scope.matters));
  return {scope, groups, index:indexMatters(groups)};
}

test('partial withdrawal preserves readable history but never silently sends or retargets a restored draft', () => {
  const draft = Object.freeze({text:'好了吗？', attachments:['report.csv'], reference:'matter:m'});
  const {scope, index} = personal(assignment('a','m',true), assignment('b','m'), assignment('c','other'));
  assert.deepEqual(scope.tasks.map(t => t.id), ['b','c']);
  assert.equal(historicalMatter(index, { kind:'task', id:'a', title:'private' }), undefined);
  assert.equal(historicalMatter(index, { kind:'task', id:'b', title:'old' })?.id, 'm');
  assert.equal(draftMatter(index, draft.reference)?.key, 'matter:m');
  assert.throws(() => personalSendContext(scope, owner, draft.reference), /移除引用|重新选择/);
  assert.deepEqual(draft, {text:'好了吗？', attachments:['report.csv'], reference:'matter:m'});
  assert.deepEqual(personalSendContext(scope, owner), { personalChat:true });
  assert.deepEqual(personalSendContext(scope, owner, 'matter:other'), { personalChat:true, matterId:'other' });
});

test('a complete multi-project matter remains referenceable even without a saved record', () => {
  const {scope} = personal(assignment('a','m'), assignment('b','m'));
  scope.matters = [];
  assert.deepEqual(personalSendContext(scope, owner, 'matter:m'), { personalChat:true, matterId:'m' });
});

test('unavailable matter cannot inherit another attachment, implicit supply ticket or an edit action', () => {
  const {scope, index} = personal(assignment('a','m',true), assignment('b','m'), assignment('c','other'));
  const hint = {matterId:'m', decisionId:'decision', token:'example'};
  assert.match(matterReferenceIssue(scope, 'm')!, /授权已变化/);
  assert.equal(matterReferenceIssue(scope, 'other'), undefined);
  assert.equal(editableMatter(index.byKey.get('matter:m')!, scope), undefined);
  assert.ok(editableMatter(index.byKey.get('matter:other')!, scope));
  assert.deepEqual(personalSendContext(scope, owner, undefined, hint), {personalChat:true});
  assert.throws(() => personalSendContext(scope, owner, 'matter:m', hint), /移除引用/);
  assert.deepEqual(personalSendContext(scope, owner, 'matter:other', hint),
    {personalChat:true, matterId:'other'});
  const selected = {...hint, matterId:'other'};
  assert.deepEqual(personalSendContext(scope, owner, 'matter:other', selected),
    {personalChat:true, matterId:'other', supply:{decisionId:hint.decisionId,token:hint.token}});
});

test('an unavailable whole matter never borrows a project, the visible namesake or a historical title', () => {
  const {scope, index} = personal(assignment('a','m',true), assignment('b','m',true), assignment('c','other'));
  assert.equal(historicalMatter(index, {kind:'matter', id:'m', title:'旧标题', count:2}), undefined);
  assert.equal(draftMatter(index, 'matter:m'), undefined);
  assert.match(matterReferenceIssue(scope, 'm')!, /暂时无法查看/);
  assert.deepEqual(personalSendContext(scope, owner, 'matter:other'), {personalChat:true, matterId:'other'});
});

test('pause requires a matching owner, current explicit draft target and exact live run ticket', () => {
  const live = {...assignment('a','m'), pauseTicket:'current'};
  const {scope} = personal(live, assignment('b','other'));
  const explicit = {type:'pauseMatter', id:owner, ticket:'current', matterId:'m'} as const;
  const automatic = {type:'pauseMatter', id:owner, ticket:'current'} as const;
  assert.equal(pauseMatchesDraft(scope, owner, 'matter:m', explicit), true);
  assert.equal(pauseMatchesDraft(scope, owner, undefined, automatic), true);
  const two = personal(live, {...assignment('b','other'),pauseTicket:'other'}).scope;
  assert.equal(pauseMatchesDraft(two, owner, undefined, automatic), false);
  assert.equal(pauseMatchesDraft(two, owner, 'matter:m', explicit), true);
  const concurrent = personal(live, assignment('b','m')).scope;
  assert.equal(pauseMatchesDraft(concurrent, owner, 'matter:m', explicit), false);
  assert.equal(pauseMatchesDraft(scope, owner, 'matter:m', automatic), false);
  assert.equal(pauseMatchesDraft(scope, owner, undefined, explicit), false);
  assert.equal(pauseMatchesDraft(scope, owner, 'matter:other', explicit), false);
  assert.equal(pauseMatchesDraft(scope, owner, 'matter:m', {...explicit, id:'old-owner'}), false);
  assert.equal(pauseMatchesDraft(scope, owner, 'matter:m', {...explicit, ticket:'old-run'}), false);
  assert.equal(pauseMatchesDraft({...scope,assistantId:'other'}, owner, 'matter:m', explicit), false);
  for (const change of [
    {status:'stopped'}, {status:'done'}, {takeover:true}, {currentRunId:undefined},
    {currentRunId:'replacement', pauseTicket:'new-ticket'}, {pauseTicket:undefined}
  ] satisfies Partial<Task>[]) {
    assert.equal(pauseMatchesDraft({...scope,tasks:[{...live, ...change}]}, owner, 'matter:m', explicit), false);
  }
  const revoked = personal(live, assignment('b','m',true)).scope;
  assert.equal(pauseMatchesDraft(revoked, owner, 'matter:m', explicit), false);
  assert.equal(pauseMatchesDraft(revoked, owner, undefined, automatic), false);
});

test('main-process ticket survives both projections, binds one stop, and requires an interrupted worker receipt', () => {
  const source = assignment('one','m');
  source.runs.push({id:source.currentRunId!, at:1, status:'running', summary:'',
    sessionId:source.sessionId, delegationId:source.delegationId});
  const visible = desktopSnapshot(snapshot([source]));
  const calls: unknown[] = [];
  const manager = {
    id:owner, workProjectReadable:() => true, personalPauseKey:() => 'authorized',
    control:(command:unknown) => { calls.push(command); },
  };
  const project = () => scopeProductSnapshot(personalPauseSnapshot(visible, manager), 'personal')!;
  const ready = project();
  assert.deepEqual(ready.sessions.map(s => s.id), [owner]);
  const action = {type:'pauseMatter', id:owner, ticket:ready.tasks[0].pauseTicket!, matterId:'m'} as const;
  assert.ok(action.ticket);
  assert.equal(pauseMatchesDraft(ready, owner, 'matter:m', action), true);
  assert.equal(pauseMatchesDraft(ready, owner, 'matter:other', action), false);
  assert.deepEqual(calls, []);
  pausePersonalMatter(action, visible, manager);
  assert.deepEqual(calls, [{type:'task', taskId:source.id, op:'stop'}]);
  assert.equal(project().tasks[0].pausePending, true);
  assert.equal(pauseMatchesDraft(project(), owner, 'matter:m', action), false);
  assert.throws(() => pausePersonalMatter(action, visible, manager));
  source.status = 'stopped';
  source.runs[0].status = 'stopped';
  assert.equal(project().tasks[0].pausedByOwner, undefined);
  visible.sessions.find(s => s.id === source.sessionId)!.status = 'interrupted';
  assert.equal(project().tasks[0].pausedByOwner, true);
  assert.equal(calls.length, 1);
  source.status = 'running';
  source.currentRunId = 'next';
  source.runs.push({...source.runs[0], id:'next', status:'running'});
  visible.sessions.find(s => s.id === source.sessionId)!.status = 'running';
  const next = project();
  assert.ok(next.tasks[0].pauseTicket);
  assert.equal(next.tasks[0].pausedByOwner, undefined);
  assert.equal(pauseMatchesDraft(next, owner, 'matter:m', action), false);
  assert.throws(() => pausePersonalMatter(action, visible, manager));
  assert.equal(calls.length, 1);
});

function rail(view: ReturnType<typeof personal>, browseKey?: string, reference?: string) {
  const noAction = (): never => assert.fail('Read-only display must never execute an action');
  return renderToStaticMarkup(createElement(MatterRail, {
    tab:'matters', groups:view.groups, browseKey, reference, unavailableMatterIds:view.scope.unavailableMatterIds,
    decisions:[], expanded:false, reportTimes:new Map(), setTab:noAction,
    onBrowse:noAction, onQuote:noAction, onOpenReport:noAction, onExpand:noAction, onClose:noAction,
  }));
}

test('read-only partial matter has no quote button or active quote marker in either list or detail', () => {
  const view = personal(assignment('a','m',true), assignment('b','m'), assignment('c','other'));
  const list = rail(view, undefined, 'matter:m');
  assert.equal(list.match(/aria-label="查看事项 · /g)?.length, 2);
  assert.doesNotMatch(list, /引用事项|在主对话引用/);
  assert.match(list, /仅查看/);
  assert.doesNotMatch(list, /data-selected="true"|内部工作/);
  for (const reference of ['matter:m', 'matter:other', undefined]) {
    const detail = rail(view, 'matter:m', reference);
    assert.match(detail, /部分资料授权已变化/);
    assert.doesNotMatch(detail, /在主对话引用|主对话持续引用中|data-linked="true"|内部工作/);
  }
  assert.match(rail(view, 'matter:other', 'matter:other'), /主对话持续引用中/);
  assert.match(rail(view, 'matter:other'), /<button type="button" class="pa-quote">.*?在主对话引用<\/button>/s);
});

test('rail distinguishes a pending pause from a confirmed pause, an unrelated stop and a new run', () => {
  const source = assignment('a','m');
  const progress = (change: Partial<Task>) => {
    const view = personal({...source, ...change});
    return { state:matterProgress(view.groups[0], []), detail:rail(view, 'matter:m') };
  };
  for (const status of ['running', 'stopped'] as const) {
    const pending = progress({status, pausePending:true});
    assert.equal(pending.state.label, '正在暂停');
    assert.doesNotMatch(pending.detail, /已暂停|已停止|告诉我继续/);
  }
  const confirmed = progress({status:'stopped', pausedByOwner:true});
  assert.equal(confirmed.state.label, '已暂停');
  assert.match(confirmed.detail, /主对话.*继续/);
  assert.equal(progress({status:'stopped'}).state.label, '已停止');
  assert.equal(progress({status:'running', pausedByOwner:true}).state.label, '进行中');
  assert.equal(progress({status:'failed', pausedByOwner:true}).state.label, '需查看');
  const continued = personal({...source, status:'stopped', pausedByOwner:true}, assignment('b','m'));
  assert.equal(matterProgress(continued.groups[0], []).label, '进行中');
});

test('an unfiled matter can show a short, explicitly linked user note but not an inferred or private goal', () => {
  const task = assignment('one', 'm');
  task.goal = '内部核验指令';
  const group = personalMatterGroups(groupTasksByMatter([task]))[0];
  const note: Message = {role:'user', at:1, id:'msg', text:'把行程表补上，再告诉我哪天出发。',
    taskReference:{kind:'matter', id:'m', title:group.title, count:1}};
  assert.deepEqual(matterBackground(group, [note]), {key:group.key, label:'你上次提到', text:note.text});
  assert.equal(matterBackground(group, [note], ['m']), undefined);
  assert.equal(matterBackground(group, [{...note, taskReference:undefined}]), undefined);
  assert.equal(matterBackground(group, [{...note, taskReference:{kind:'matter', id:'other', title:group.title, count:1}}]), undefined);
  for (const change of [
    {role:'assistant'}, {role:'tool'}, {taskOrigin:'scheduled'}, {priorWorkspace:true},
    {text:task.goal}, {text:task.title}, {text:'过长内容'.repeat(40)}, {text:'本轮口令 123456'},
    {text:'请阅读 /project/notes.txt'}, {text:'first\nsecond'}, {text:'task_continue'}
  ] satisfies Partial<Message>[]) {
    assert.equal(matterBackground(group, [{...note, ...change}]), undefined);
  }
  const record = {...snapshot([task]).matters![0], goal:'比较两种方案'};
  assert.equal(matterBackground({...group,record}, [note])?.text, record.goal);
  assert.equal(matterBackground({...group,record:{...record, inheritedProject:true}}, [note]), undefined);
});
