import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AssistantWorkAccess, ordinarySearchAllowed, type AssistantWorkHost } from '../src/pi/assistant-work-access';
import { deliveryInputs, loadDeliveryView } from '../src/pi/delivery-view';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { MatterRecord, Message, Session, Task } from '../src/pi/shared';

const list = { op: 'list', ownerId: 'owner' } as const;
const detail = { ...list, op: 'detail', itemId: 'item' } as const;
const thread = { ...detail, op: 'thread', sessionId: 'work' } as const;
const saved = { ...thread, op: 'savedFile', path: 'result.txt', version: 'write' } as const;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const session = (id: string, patch: Partial<Session>): Session => ({
  id, kind: 'chat', title: '同名', workspace: '/fixtures/original', created: 1, updated: 2,
  model: 'fixture', permission: 'ask', pinned: false, archived: false, status: 'idle', ...patch,
});

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-rc51-access-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new LocalReviewStore(root);
  const work = session('work', { kind: 'task', taskId: 'task', managed: true, draft: 'private-draft' });
  const owner = session('owner', { kind: 'assistant' });
  const task: Task = {
    id: 'task', sessionId: 'work', matterId: 'item', delegationId: 'request', title: '检查数据',
    goal: 'private-goal', topic: '统计', workspace: work.workspace, created: 1, updated: 3,
    takeover: false, pending: [], status: 'done', summary: '已完成', currentRunId: 'run-2',
    projectParticipation: { ownerId: owner.id, token: 'private-token', directory: { dev: 5, ino: 6 } },
    files: [{ path: saved.path, sessionId: 'work', version: saved.version, at: 3, runId: 'run-2', snapshotAvailable: true }],
    runs: [
      { id: 'run-1', sessionId: 'work', delegationId: 'prior', status: 'done', at: 2, summary: '前次结果' },
      { id: 'run-2', sessionId: 'work', delegationId: 'request', status: 'done', at: 3, summary: '本次结果' },
    ],
  };
  const matter: MatterRecord = { id: 'item', title: '同名', goal: '', projects: [work.workspace],
    references: [], created: 1, updated: 3 };
  const state = { assistantId: owner.id, sessions: [owner, work, session('ordinary', {})], tasks: [task], matters: [matter] };
  const result = '本版结果';
  const path = 'table.csv';
  const csv = '名称,数量\n青梅,12\n石榴,8';
  const messages: Message[] = [
    { id: 'user', role: 'user', text: '检查本期', materials: [{ name: 'private-attachment' }], at: 1 },
    { id: 'prior', role: 'assistant', text: 'private-prior', at: 1, priorWorkspace: true },
    { id: 'read', entryId: 'read', role: 'tool', tool: 'read', file: path, hash: hash(csv), outcome: 'ok',
      at: 2, text: JSON.stringify({ path, sha256: hash(csv), content: csv, offset: 0, size: Buffer.byteLength(csv) }) },
    { id: 'write', role: 'tool', tool: 'write', file: saved.path, at: 3, text: 'private-tool',
      after: result, applied: true, hash: hash(result), afterHash: hash(result) },
    { id: 'assistant', role: 'assistant', text: '完成', at: 4, command: 'private-command' },
  ];
  const inputSources = deliveryInputs(messages, task.files);
  assert.equal(inputSources.length, 1);
  const sourceFile = { ...saved, path, version: inputSources[0].version };
  const reports: PersonalDeliveryReport[] = [{
    id: 'report', delegationId: task.delegationId, at: 4,
    items: [{ sessionId: work.id, taskId: task.id, matterId: matter.id, runId: 'run-2', title: task.title,
      summary: '', files: task.files, inputSources, readSources: [] }],
  }];
  const reads: string[] = [];
  const blocked = new Set<string>();
  const board = new PersonalBoardService(store, {
    enabled: () => true, snapshot: () => state, messages: () => messages,
    checkWorkProject: task => !blocked.has(task.id),
  });
  const host: AssistantWorkHost = {
    catalogScope: 'fixture-profile',
    snapshot: () => ({ ...state, workExecutions: board.workExecutions(state) }),
    reports: () => reports,
    messages: id => { reads.push(id); return messages; },
    readable: id => !blocked.has(id),
    temporaryMatters: ownerId => new Set(board.handle({ op: 'list', ownerId }).items.map(i => i.id)),
    deliveryView: ref => {
      reads.push(ref.reportId);
      return loadDeliveryView(db, ref, r => r.reportId === 'report' && r.taskId === task.id && r.runId === 'run-2'
        ? { item: reports[0].items[0], messages, stamp: 'same-grant', canRework: true }
        : undefined);
    },
    archiveText: () => { throw Error('Unexpected archive read'); },
  };
  const access = new AssistantWorkAccess(host);
  return { state, work, owner, task, access, host, blocked, messages, reads, store, reports, sourceFile };
}

test('one stable logical project with real task/run IDs, a public text thread and no execution capability', async t => {
  const f = fixture(t);
  f.task.runs.push({ id: 'other', at: 8, sessionId: 'child', status: 'done', summary: 'private-child' });
  const before = structuredClone(f.state);
  const result = await f.access.handle(list);
  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.deepEqual(item.executions.map(e => [e.taskId, e.sessionId, e.runs.map(r => r.id)]),
    [['task', 'work', ['run-1', 'run-2']]]);
  assert.equal(item.executionCount, 1);
  assert.equal((await new AssistantWorkAccess(f.host).handle(list)).projectId, result.projectId);
  assert.deepEqual((await f.access.handle(detail)).executions, item.executions);
  assert.deepEqual(f.reads, []);
  const resultThread = await f.access.handle(thread);
  assert.deepEqual(resultThread.messages.map(m => m.text), ['检查本期', '完成']);
  assert.doesNotMatch(JSON.stringify([result, resultThread]), /private-|fixtures|delegation|permission|workToken|workspace/);
  assert.deepEqual(f.reads, ['work']);
  assert.deepEqual(f.state, before);
});

test('list, reopen, thread and file fail closed on loss of authority or ambiguous origin', async t => {
  const cases: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.work.archived = true; }, f => { f.task.takeover = true; }, f => { f.work.takeover = true; },
    f => { f.work.managed = false; }, f => { f.work.privateAssignmentHistory = true; },
    f => { f.work.detachedAssignment = true; }, f => { f.work.projectDiagnosis = true; },
    f => { f.work.isChild = true; }, f => { f.work.parentId = 'ordinary'; },
    f => { f.work.agentMode = 'create'; }, f => { f.task.creatingTool = true; }, f => { f.task.schedule = 'daily'; },
    f => { f.task.status = 'cancelled'; }, f => { f.task.projectParticipation!.withdrawn = true; },
    f => { f.task.projectParticipation!.ownerId = 'previous'; }, f => { f.task.projectParticipation = undefined; },
    f => { f.work.workspace = '/another/original'; }, f => { f.work.taskId = 'other'; },
    f => { f.state.sessions.push({ ...f.work }); }, f => { f.state.tasks.push({ ...f.task }); },
    f => { f.state.tasks.push({ ...f.task, id: 'other' }); }, f => { f.blocked.add(f.task.id); },
    f => { f.store.exclude(f.owner.id, f.work.id, true); },
    f => { f.host.readable = () => false; },
    f => { f.host.snapshot = () => ({ ...f.state, workExecutions: [] }); },
    f => { f.host.snapshot = () => ({ ...f.state, workExecutions: [{ ownerId: 'owner', sessionId: 'work', taskId: 'task', token: 'old' }] }); },
  ];
  for (const mutate of cases) {
    const f = fixture(t);
    assert.equal((await f.access.handle(list)).items.length, 1);
    mutate(f);
    assert.deepEqual((await f.access.handle(list)).items, [], String(mutate));
    for (const request of [detail, thread, saved, f.sourceFile])
      await assert.rejects(f.access.handle(request), /暂时无法查看/);
    assert.deepEqual(f.reads, []);
  }
});

test('owner changes invalidate old links and duplicate assistant accounts cannot open the project', async t => {
  const f = fixture(t);
  const original = await f.access.handle(list);
  f.state.sessions.push(session('other', { kind: 'assistant' }));
  await assert.rejects(f.access.handle(list), /暂时无法查看/);
  f.owner.archived = true;
  f.state.assistantId = 'other';
  for (const r of [list, detail, thread, saved, f.sourceFile]) await assert.rejects(f.access.handle(r), /暂时无法查看/);
  const next = await f.access.handle({ ...list, ownerId: 'other' });
  assert.notEqual(next.projectId, original.projectId);
  assert.deepEqual(next.items, []);
  assert.deepEqual(f.reads, []);
});

test('temporary work requires the manager proof and existing board visibility without a participation token', async t => {
  const f = fixture(t);
  f.work.temporary = true;
  f.task.projectParticipation = undefined;
  assert.deepEqual(f.host.snapshot().workExecutions, []);
  f.blocked.add(f.task.id);
  assert.deepEqual((await f.access.handle(list)).items, []);
  f.blocked.clear();
  assert.equal((await f.access.handle(list)).items.length, 1);
  assert.equal((await f.access.handle(thread)).messages.length, 2);
  f.store.exclude(f.owner.id, f.work.id, true);
  await assert.rejects(f.access.handle(thread), /暂时无法查看/);
});

test('explicit file and table versions re-use the recorded result and read receipts', async t => {
  const f = fixture(t);
  const result = await f.access.handle(saved);
  assert.equal(result.kind, 'text');
  assert.equal(result.text, '本版结果');
  const input = await f.access.handle(f.sourceFile);
  assert.equal(input.kind, 'text');
  assert.deepEqual(input.rows?.map(r => r.cells), [['名称','数量'], ['青梅','12'], ['石榴','8']]);
  assert.equal(input.truncated, false);
  assert.doesNotMatch(JSON.stringify(input), /canRework|private-|reportId|taskId|body/);
  f.messages[2].hash = hash('different');
  const lost = await f.access.handle(f.sourceFile);
  assert.equal(lost.kind, 'text');
  assert.equal(lost.text, '');
  assert.match(lost.reason!, /读取记录/);
  f.messages[3].after = 'another version';
  await assert.rejects(f.access.handle(saved), /回执/);
});

test('preview rechecks owner, grant, run, report and directory even if access changes during parsing', async t => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.work.archived = true; },
    (f: ReturnType<typeof fixture>) => { f.blocked.add(f.task.id); },
    (f: ReturnType<typeof fixture>) => { f.task.currentRunId = 'run-1'; },
    (f: ReturnType<typeof fixture>) => { f.state.assistantId = 'other'; },
    (f: ReturnType<typeof fixture>) => { f.task.projectParticipation!.token = 'rotated'; },
    (f: ReturnType<typeof fixture>) => { f.reports[0].id = 'another-report'; },
  ]) {
    const f = fixture(t);
    const pending = f.access.handle(f.sourceFile);
    mutate(f);
    await assert.rejects(pending, /暂时无法查看/);
  }
});

test('no arbitrary paths, write operations, adjacent reports, sessions or extra request fields', async t => {
  const f = fixture(t);
  for (const request of [
    { ...list, op: 'send' }, { ...list, op: 'adopt' }, { ...thread, op: 'openWork' }, { ...list, token: 'private-token' },
    { ...saved, path: '../result.txt' }, { ...saved, path: '/tmp/file' }, { ...saved, path: 'missing' },
    { ...saved, version: 'read' }, { ...f.sourceFile, version: 'other' }, { ...thread, itemId: 'old' },
    { ...thread, sessionId: 'ordinary' }, { ...saved, path: 'table.csv' }, { ...saved, sessionId: 'owner' },
  ]) await assert.rejects(f.access.handle(request), /暂时无法查看/);
  assert.deepEqual(f.reads, []);
});

test('ordinary search retains owner-controlled and ordinary chats but cannot open assistant branches', () => {
  assert.ok(ordinarySearchAllowed(session('ordinary', {})));
  assert.ok(ordinarySearchAllowed(session('ordinary-archive', { archived: true })));
  const takeover = session('taken', { kind: 'task', taskId: 't', takeover: true });
  assert.ok(ordinarySearchAllowed(takeover));
  assert.equal(ordinarySearchAllowed(takeover, true), false);
  for (const patch of [{ kind: 'assistant' }, { kind: 'task', taskId: 't' }, { managed: true },
    { projectDiagnosis: true }, { privateAssignmentHistory: true }] as Partial<Session>[]) {
    assert.equal(ordinarySearchAllowed(session('hidden', patch)), false);
  }
});

test('a profile change isolates the project even when source IDs were copied', async t => {
  const f = fixture(t);
  const old = await f.access.handle(list);
  const changed = await new AssistantWorkAccess({ ...f.host, catalogScope: 'another-profile' }).handle(list);
  assert.notEqual(old.projectId, changed.projectId);
  assert.doesNotMatch(changed.projectId, /another-profile/);
});

test('running writes provide progress but no preview until the exact version is eligible', async t => {
  const f = fixture(t);
  f.task.status = 'running';
  f.task.runs[1].status = 'running';
  f.work.status = 'running';
  const execution = (await f.access.handle(detail)).executions[0];
  assert.deepEqual(execution.files, []);
  assert.match(execution.fileStatus!, /1 个文件.*等待核验/);
  await assert.rejects(f.access.handle(saved), /暂时无法查看/);
  await assert.rejects(f.access.handle(f.sourceFile), /暂时无法查看/);
  assert.deepEqual(f.reads, []);
});

test('absent or ambiguous published source identity cannot be replaced by a same-named input', async t => {
  const f = fixture(t);
  f.task.runs[1].activity = [{ tool: 'read', category: '文件读取', count: 1, failed: 0 }];
  f.reports.push({ ...f.reports[0], id: 'another-report' });
  for (const stage of ['duplicate', 'missing']) {
    if (stage === 'missing') f.reports.splice(0);
    const execution = (await f.access.handle(detail)).executions[0];
    assert.deepEqual(execution.files.map(f => f.path), ['result.txt']);
    assert.match(execution.fileStatus!, /没有可核实的来源文件版本/);
    await assert.rejects(f.access.handle(f.sourceFile), /暂时无法查看/);
  }
  assert.deepEqual(f.reads, []);
});

test('same-name matters stay distinct and a private sibling contributes neither metadata nor count', async t => {
  const f = fixture(t);
  for (const [id, itemId] of [['second','item'], ['hidden','item'], ['unrelated','different']]) {
    const sid = 'session-' + id;
    const title = id === 'hidden' ? 'private-sibling' : '检查数据';
    const task: Task = { ...f.task, id, matterId: itemId, title, sessionId: sid, files: [], runs: [], currentRunId: undefined,
      status: 'waiting', updated: 5, projectParticipation: { ...f.task.projectParticipation!, token: id } };
    f.state.tasks.push(task);
    f.state.sessions.push(session(sid, { managed: true, kind: 'task', taskId: id, title }));
  }
  f.state.matters.push({ ...f.state.matters[0], id: 'different' });
  f.store.exclude('owner', 'session-hidden', true);
  const index = await f.access.handle(list);
  assert.deepEqual(index.items.map(m => m.title), ['同名','同名']);
  const group = (await f.access.handle(detail)).item;
  assert.equal(group.executionCount, 2);
  assert.deepEqual(new Set(group.executions.map(e => e.taskId)), new Set(['task', 'second']));
  assert.doesNotMatch(JSON.stringify(index), /hidden|private-sibling/);
  await assert.rejects(f.access.handle({ ...thread, sessionId: 'session-hidden' }), /暂时无法查看/);
  await assert.rejects(f.access.handle({ ...thread, itemId: 'different' }), /暂时无法查看/);
  assert.deepEqual(f.reads, []);
});

test('only the exact authorized archive version reaches the archive reader', async t => {
  const f = fixture(t);
  const version = 'delivery-' + 'a'.repeat(64);
  f.task.files[0].version = version;
  const calls: string[][] = [];
  f.host.archiveText = (...args) => { calls.push(args); return { text: '已归档结果', truncated: false }; };
  const request = { ...saved, version };
  const preview = await f.access.handle(request);
  assert.equal(preview.kind, 'text');
  assert.equal(preview.text, '已归档结果');
  await assert.rejects(f.access.handle(saved), /暂时无法查看/);
  f.work.archived = true;
  await assert.rejects(f.access.handle(request), /暂时无法查看/);
  assert.deepEqual(calls, [[f.work.id, version, saved.path]]);
  assert.deepEqual(f.reads, []);
});

test('long conversations are bounded with an explicit truncation indicator', async t => {
  const f = fixture(t);
  for (let i = 0; i < 60; i++)
    f.messages.push({ id: String(i), at: 100 + i, role: 'assistant', text: '甲'.repeat(5000) });
  const value = await f.access.handle(thread);
  assert.equal(value.truncated, true);
  assert.equal(value.messages.at(-1)?.id, '59');
  assert.ok(value.messages.length <= 40);
  assert.equal(value.messages.reduce((sum, m) => sum + m.text.length, 0), 48_000);
});
