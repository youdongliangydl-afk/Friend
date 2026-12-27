import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MatterRecord, Session, Snapshot, Task } from '../src/pi/shared';
import { draftDelivery, groupTasksByMatter } from '../src/pi/renderer/assistant-desk';
import { personalMatterGroups } from '../src/pi/renderer/personal-matter-view';
import {
  draftKey, draftMatter, editableMatter, historicalMatter, indexMatters, personalSendContext, revocableProjects,
} from '../src/pi/renderer/personal-navigation';
import { scopeProductSnapshot } from '../src/pi/renderer/product-workspace-mode';

function matter(id: string, created: number): MatterRecord {
  return { id, title: '同名事项', goal: '', projects: [], references: [], created, updated: created };
}
function task(id: string, matterId: string): Task {
  return {
    id, matterId, topic: '同名事项', title: '执行明细 ' + id, sessionId: 'run-' + id,
    status: 'waiting', summary: '', created: 1, updated: 5, takeover: false, goal: '',
    delegationId: 'group-' + id, workspace: '/sample', pending: [], files: [], runs: [],
  };
}
function source(): Snapshot {
  return {
    assistantId: 'me',
    sessions: [{ id: 'me', kind: 'assistant' }, { id: 'ordinary', kind: 'chat' },
      { id: 'run-a', taskId: 'a', kind: 'task' }, { id: 'run-b', taskId: 'b', kind: 'task' }] as Session[],
    settings: {} as Snapshot['settings'],
    matters: [matter('first', 1), matter('second', 2)],
    tasks: [task('a', 'first'), task('b', 'second')],
  };
}
function personal(data: Snapshot) {
  const scope = scopeProductSnapshot(data, 'personal')!;
  return { scope, index: indexMatters(personalMatterGroups(groupTasksByMatter(scope.tasks, scope.matters))) };
}

test('same-name history locates only its original matter, independently of a persistent draft', () => {
  const { scope, index } = personal(source());
  const draft = draftKey(index.byKey.get('matter:second')!);
  const first = historicalMatter(index, {kind:'matter', id:'first', title:'历史旧名', count:2});
  assert.equal(first?.key, 'matter:first');
  assert.equal(first?.hint, '第 1 项');
  assert.equal(draftMatter(index, draft)?.hint, '第 2 项');
  assert.equal(historicalMatter(index, {kind:'task', id:'a', title:'历史任务名'})?.key, first?.key);
  assert.equal(historicalMatter(index, {kind:'task', id:'first', title:'同名事项'}), undefined);
  assert.equal(historicalMatter(index, {kind:'matter', id:'a', title:'同名事项', count:1}), undefined);
  const request = {personalChat:true, matterId:'second'};
  assert.deepEqual(personalSendContext(scope, 'me', draft), request);
  assert.deepEqual(personalSendContext(scope, 'me', draft), request);
  assert.deepEqual(personalSendContext(scope, 'me'), {personalChat:true});
});

test('a matching attachment supplies a ticket, never an implicit quote, and mismatched tickets are not forwarded', () => {
  const { scope } = personal(source());
  const ticket = {decisionId:'pending', token:'example'};
  const hint = {...ticket, matterId:'first'};
  assert.deepEqual(personalSendContext(scope, 'me', undefined, hint), {personalChat:true, supply:ticket});
  assert.deepEqual(personalSendContext(scope, 'me', 'matter:first', hint),
    {personalChat:true, matterId:'first', supply:ticket});
  assert.deepEqual(personalSendContext(scope, 'me', 'matter:second', hint), {personalChat:true, matterId:'second'});
  assert.deepEqual(personalSendContext(scope, 'me', 'matter:first'), {personalChat:true, matterId:'first'});
});

test('revocation and owner changes invalidate old targets even when an accessible namesake remains', () => {
  const data = source();
  data.tasks[0].projectParticipation = {ownerId:'me', token:'example', directory:{dev:1, ino:2}, withdrawn:true};
  const { scope, index } = personal(data);
  assert.equal(historicalMatter(index, {kind:'matter', id:'first', title:'同名事项', count:1}), undefined);
  assert.equal(historicalMatter(index, {kind:'task', id:'a', title:'旧任务'}), undefined);
  assert.equal(draftMatter(index, 'matter:second')?.id, 'second');
  assert.throws(() => personalSendContext(scope, 'me', 'matter:first'), /无法查看/);
  assert.throws(() => personalSendContext(scope, 'me', 'a'), /无法查看/);
  assert.throws(() => personalSendContext(scope, 'other', 'matter:second'), /助理已切换/);
  assert.throws(() => personalSendContext(undefined, 'me'), /助理已切换/);
});

test('return from Work preserves stable IDs and ordinary projects, excludes any delegated conversation from selection', () => {
  const data = source();
  const before = personal(data);
  const draft = draftKey(before.index.byKey.get('matter:second')!);
  const reading = historicalMatter(before.index, {kind:'task', id:'a', title:'old'})?.key;
  assert.deepEqual(before.scope.sessions.map(s => s.id), ['me']);
  assert.deepEqual(scopeProductSnapshot(data, 'work')!.sessions.map(s => s.id), ['ordinary']);
  data.tasks.reverse();
  data.tasks[0].updated++;
  const after = personal(data);
  assert.equal(draftMatter(after.index, draft)?.id, 'second');
  assert.equal(after.index.byKey.get(reading!)?.id, 'first');
  assert.deepEqual(after.scope.tasks.map(t => t.id).sort(), ['a', 'b']);
});

test('an older task without a matter keeps its exact ID and a version pin cannot become the newest file', () => {
  const data = source();
  const standalone = task('standalone', '');
  const file = {sessionId:standalone.sessionId, version:'first', path:'result.txt', at:1};
  standalone.files = [file, {...file, version:'second', at:2}];
  data.tasks.push(standalone);
  const { scope, index } = personal(data);
  const key = draftKey(index.byKey.get('task:standalone')!);
  assert.deepEqual(personalSendContext(scope, 'me', key), {personalChat:true, taskId:standalone.id});
  const pin = draftDelivery(standalone.id, file);
  assert.deepEqual(personalSendContext(scope, 'me', pin), {personalChat:true, taskId:standalone.id,
    fileRef:{sessionId:standalone.sessionId, path:file.path, version:'first'}});
  standalone.files.shift();
  assert.throws(() => personalSendContext(scope, 'me', pin), /快照已失效/);
});

function granted() {
  const data = source();
  const assignment = data.tasks[0];
  const session = data.sessions.find(s => s.id === assignment.sessionId)!;
  const link = {ownerId:'me', sessionId:session.id, taskId:assignment.id, token:'sample-grant'};
  data.workExecutions = [link];
  assignment.projectParticipation = { ownerId:link.ownerId, token:link.token, directory:{dev:1,ino:2} };
  session.workspace = assignment.workspace;
  return {data, assignment, session, link};
}

test('a project permission is revocable from settings without making the associated session editable', () => {
  const {data, link} = granted();
  assert.deepEqual([...revocableProjects(data)], [['/sample', link]]);
  assert.deepEqual(scopeProductSnapshot(data, 'work')?.sessions.map(s => s.id), ['ordinary']);
  assert.deepEqual(scopeProductSnapshot(data, 'personal')?.sessions.map(s => s.id), ['me']);
  assert.equal(scopeProductSnapshot(data, 'personal')?.workExecutions, undefined);
});

test('stale, private, mismatched or temporary records cannot become a project settings entry', () => {
  for (const change of [
    ({data}) => { data.assistantId = 'other'; },
    ({link}) => { link.token = 'old'; },
    ({assignment}) => { assignment.projectParticipation!.withdrawn = true; },
    ({assignment}) => { assignment.takeover = true; },
    ({session}) => { session.temporary = true; },
    ({session}) => { session.privateAssignmentHistory = true; },
    ({session}) => { session.workspace = '/sample-different'; },
    ({session}) => { session.taskId = 'different'; },
  ] satisfies ((input: ReturnType<typeof granted>) => void)[]) {
    const input = granted();
    change(input);
    assert.equal(revocableProjects(input.data).size, 0);
  }
});

test('editing an automatically created matter never prefills private execution text or temporary locations', () => {
  const {data, assignment, session} = granted();
  data.matters = [];
  assignment.topic = '年度统计';
  assignment.goal = '内部核对指令';
  const group = personal(data).index.byKey.get('matter:first')!;
  const editable = editableMatter(group, data)!;
  assert.equal(editable.title, '年度统计');
  assert.equal(editable.goal, '');
  assert.deepEqual(editable.projects, ['/sample']);
  assert.doesNotMatch(JSON.stringify(editable), /执行明细|内部核对指令|sample-grant/);
  session.temporary = true;
  assert.deepEqual(editableMatter(group, data)?.projects, []);
  const saved = {...matter('first', 1), goal:'本人填写的说明', projects:['/another']};
  assert.equal(editableMatter({...group, record:saved}, data)?.goal, saved.goal);
});

test('first personal message can be sent without selecting a matter, project, or backend task', () => {
  const fresh = {assistantId:'me', tasks:[], matters:[]};
  assert.deepEqual(personalSendContext(fresh, 'me'), {personalChat:true});
});
