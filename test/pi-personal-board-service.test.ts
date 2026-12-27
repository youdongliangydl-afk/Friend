import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { LocalReviewStore } from '../src/pi/local-review-store';
import type { PersonalBoardActivity, PersonalBoardDetailResult, PersonalBoardResult } from '../src/pi/personal-board-contract';
import type { PersonalDeliveryReport, ReceivedDeliveryFile } from '../src/pi/personal-delivery';
import type { MatterRecord, Message, Session, Task } from '../src/pi/shared';

const WS = '/fixtures/friend-work';
const agent = (name: string) => ({ name }) as unknown as NonNullable<Session['agent']>;

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id, kind: 'chat', title: id, workspace: WS, created: 8, updated: 10, model: 'fixture',
  permission: 'ask', pinned: false, archived: false, status: 'idle', temporary: false, ...extra,
});
const run = (id: string, sessionId: string, status: string, extra: Partial<Task['runs'][number]> = {}): Task['runs'][number] => ({
  id, at: 10, status, summary: '', sessionId, ...extra,
});
const task = (extra: Partial<Task> = {}): Task => ({
  id: 't', matterId: 'm', delegationId: 'd', topic: '主题', title: '任务', goal: '目标',
  sessionId: 'task-session', workspace: WS, status: 'running', summary: '', created: 1, updated: 10,
  takeover: false, pending: [], files: [], runs: [], ...extra,
});
const matter = (extra: Partial<MatterRecord> = {}): MatterRecord => ({
  id: 'm', title: '事项', goal: '事项目标', projects: [], references: [], created: 1, updated: 10, ...extra,
});
const msg = (id: string, role: Message['role'], text: string, at: number, extra: Partial<Message> = {}): Message => ({
  id, role, text, at, ...extra,
});

function setup(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'friend-personal-board-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new LocalReviewStore(root);
  const state: { assistantId: string; sessions: Session[]; tasks: Task[]; matters: MatterRecord[] } = {
    assistantId: 'owner',
    sessions: [session('owner', { kind: 'assistant', title: '个人助理' })],
    tasks: [], matters: [],
  };
  const messages = new Map<string, Message[]>();
  const reports: PersonalDeliveryReport[] = [];
  const reads: string[] = [];
  let enabled = true;
  const unavailableProjects = new Set<string>();
  const service = new PersonalBoardService(store, {
    enabled: () => enabled,
    snapshot: () => state,
    messages: (id) => { reads.push(id); return messages.get(id) ?? []; },
    checkWorkProject: (item) => !unavailableProjects.has(item.workspace),
    reports: () => reports,
  });
  const call = (raw: unknown) => service.handle(raw as never) as unknown as PersonalBoardResult;
  const dispatch = (extra: Partial<Task> = {}, sessionExtra: Partial<Session> = {}) => {
    const item = task(extra);
    state.tasks.push(item);
    state.sessions.push(session(item.sessionId, {
      kind: 'task', taskId: item.id, managed: true, workspace: item.workspace, title: item.title, ...sessionExtra,
    }));
    return item;
  };
  return {
    root, store, state, messages, reports, call, dispatch, unavailableProjects,
    setEnabled: (value: boolean) => { enabled = value; },
    reads: () => reads,
  };
}

function dirState(root: string): string {
  const walk = (dir: string): string => {
    const entries = readdirSync(dir).sort();
    return entries.map((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? name + '/{' + walk(path) + '}' : name + '=' + readFileSync(path).toString('hex');
    }).join('|');
  };
  return walk(root);
}

test('a zero decision count has a dedicated read-only result and never discloses task details', t => {
  const h = setup(t);
  h.dispatch({ title: 'private task information' });
  assert.deepEqual(h.call({ op: 'decisionCount', ownerId: 'owner' }), { count: 0 });
  assert.throws(() => h.call({ op: 'decisionCount', ownerId: 'elsewhere' }), /助理/);
  assert.throws(() => h.call({ op: 'decisionCount', ownerId: 'owner', details: true }), /无效/);
  assert.deepEqual(h.reads(), []);
});

test('direct local work shows pending and verified matter status without inventing a Work execution', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'direct', title: '本地模拟' }));
  let activity: PersonalBoardActivity = { state: 'review', at: 21, label: '等待核对模拟投递' };
  const service = new PersonalBoardService(h.store, {
    enabled: () => true,
    snapshot: () => h.state,
    messages: () => { throw Error('direct local delivery does not have a Work transcript'); },
    activities: (owner, id) => owner === 'owner' && id === 'direct' ? [activity] : [],
  });
  const read = () => service.handle({ op: 'list', ownerId: 'owner' }).items[0]!;
  assert.equal(read().phase, 'active');
  assert.equal(read().statusLabel, activity.label);
  assert.equal(read().executionCount, 0);
  activity = { state: 'unknown', at: 22, label: '模拟投递结果待核对' };
  assert.equal(read().phase, 'active');
  assert.equal(read().updated, 22);
  activity = { state: 'sent', at: 23, label: '模拟收件箱已回执', reportId: 'local-delivery-example' };
  assert.equal(read().phase, 'done');
  assert.equal(read().statusLabel, activity.label);
  const detail = service.handle({ op: 'detail', ownerId: 'owner', itemId: 'direct' });
  assert.deepEqual(detail.executions, []);
  assert.equal(detail.activities?.[0].reportId, activity.reportId);
  assert.throws(() => service.handle({ op: 'detail', ownerId: 'another-owner', itemId: 'direct' }), /助理/);
});

test('board resolution uses only the live token and an offered action; work-side projection is count only', async t => {
  const h = setup(t);
  const decisions = new PersonalDecisionService((id) => id === h.state.assistantId);
  const service = new PersonalBoardService(h.store, {
    enabled: () => true,
    snapshot: () => h.state,
    messages: () => { throw Error('decision reads must not fetch Work transcripts'); },
  }, decisions);
  let applied = 0;
  const binding = decisions.publish({
    ownerId: 'owner', key: 'project-pick', title: '报告项目选择', detail: '项目路径是个人信息',
    choices: [{ id: 'a', label: '目录 A' }], allowReject: true,
    current: () => true,
    resolve: response => { assert.deepEqual(response, { kind: 'reject' }); applied++; },
  })!;
  assert.deepEqual(service.handle({ op: 'decisionCount', ownerId: 'owner' }), { count: 1 });
  const card = service.handle({ op: 'decisions', ownerId: 'owner' }).decisions.at(0)!;
  assert.equal(card.title, '报告项目选择');
  const params = { op: 'resolveDecision', ownerId: 'owner', decisionId: binding.id, token: binding.token } as const;
  assert.throws(() => service.handle({ ...params, response: { kind: 'reject', alwaysAllowTool: true } }), /选项无效/);
  await assert.rejects(service.handle({ ...params, token: 'old', response: { kind: 'reject' } }), /失效/);
  await service.handle({ ...params, response: { kind: 'reject' } });
  assert.equal(applied, 1);
  assert.deepEqual(service.handle({ op: 'decisionCount', ownerId: 'owner' }), { count: 0 });
});

test('planning → active → done；未派发 matter 独立规划且 detail 无执行', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1', title: '年度报告', goal: '写年度报告', status: 'done', updated: 20 }));
  let list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  assert.deepEqual(list, [{
    id: 'm1', title: '年度报告', phase: 'planning', statusLabel: '待派发',
    owner: '个人助理', updated: 20, executionCount: 0,
  }]);
  let detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions, []);
  assert.equal(detail.goal, '写年度报告');
  assert.equal(detail.summary, '暂无');

  h.dispatch({
    id: 't1', matterId: 'm1', sessionId: 's1', title: '起草报告', status: 'running', updated: 30,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')],
  }, { status: 'running', updated: 31, agent: agent('研究员') });
  list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  assert.equal(list[0].phase, 'active');
  assert.equal(list[0].statusLabel, '执行中');
  assert.equal(list[0].owner, '研究员');
  assert.equal(list[0].executionCount, 1);
  assert.equal(list[0].updated, 30);
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions, [{
    sessionId: 's1', taskId: 't1', title: '起草报告', statusLabel: '执行中',
    owner: '研究员', updated: 30, files: [],
  }]);

  const item = h.state.tasks.find(x => x.id === 't1')!;
  Object.assign(item, {
    status: 'done', updated: 40, currentRunId: 'r2',
    runs: [run('r2', 's1', 'done', { at: 40 }), run('r1', 's1', 'done', { at: 30 })],
    files: [
      { path: 'report.md', sessionId: 's1', runId: 'r2', at: 40, version: 'v2', snapshotAvailable: true },
      { path: 'report.md', sessionId: 's1', runId: 'r1', at: 30, version: 'v1', snapshotAvailable: true },
      { path: 'old.md', sessionId: 's1', runId: 'r1', at: 29, version: 'v0', snapshotAvailable: true },
    ],
  });
  Object.assign(h.state.sessions.find(x => x.id === 's1')!, { status: 'idle', updated: 41 });
  list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  assert.equal(list[0].phase, 'done');
  assert.equal(list[0].statusLabel, '已完成');
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions[0].files, [{ path: 'report.md', version: 'v2' }]);

  // 新的一轮尚未产出文件时，不把上一轮成果当成本轮成果。
  Object.assign(item, {
    currentRunId: 'r3', updated: 50,
    runs: [run('r3', 's1', 'done', { at: 50 }), run('r2', 's1', 'done', { at: 40 }), run('r1', 's1', 'done', { at: 30 })],
  });
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions[0].files, []);
  // currentRun 不精确匹配时失败关闭，不回退旧轮次文件。
  Object.assign(item, { currentRunId: 'missing-run' });
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions[0].files, []);
});

test('the board opens only the linked, currently eligible Work execution', t => {
  const h = setup(t);
  h.state.matters.push(matter({ projects: [WS] }));
  const development = h.dispatch({
    id: 'development-task', sessionId: 'development',
    projectParticipation: { ownerId: 'owner', token: 'development-link', directory: { dev: 1, ino: 1 } },
  });
  h.dispatch({ id: 'temporary-task', sessionId: 'temporary' }, { temporary: true });
  const request = {
    op: 'openWork', ownerId: 'owner', itemId: 'm', sessionId: 'development', token: 'development-link',
  };
  const detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm' }) as { executions: any[] };
  assert.equal(detail.executions.find(s => s.sessionId === 'development').workToken, request.token);
  assert.equal(detail.executions.find(s => s.sessionId === 'temporary').workToken, undefined);
  assert.deepEqual(h.call(request), {
    ownerId: 'owner', sessionId: 'development', taskId: 'development-task', token: 'development-link',
  });
  assert.throws(() => h.call({ ...request, sessionId: 'temporary' }), /已失效/);
  assert.throws(() => h.call({ ...request, itemId: 'another-matter' }), /已失效/);
  h.unavailableProjects.add(WS);
  assert.throws(() => h.call(request), /已失效/);
  h.unavailableProjects.delete(WS);
  development.takeover = true;
  assert.throws(() => h.call(request), /已失效/);
  development.takeover = false;
  development.status = 'cancelled';
  assert.throws(() => h.call(request), /已失效/);
  development.status = 'running';
  h.store.exclude('owner', 'development', true);
  assert.throws(() => h.call(request), /已失效/);
  h.state.assistantId = 'new-owner';
  h.state.sessions[0]!.id = 'new-owner';
  h.store.project('new-owner', WS, true);
  assert.throws(() => h.call(request), /助理已切换/);
  assert.throws(() => h.call({ ...request, ownerId: 'new-owner' }), /已失效/);
  assert.deepEqual(h.reads(), []);
});

test('实际状态：待确认/待核验/暂停为 active，未开始定时为 planning，失败/取消/停止单列 closed', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm-wait' }), matter({ id: 'm-review' }), matter({ id: 'm-pause' }),
    matter({ id: 'm-sched' }), matter({ id: 'm-fail' }), matter({ id: 'm-stop' }), matter({ id: 'm-cancel' }));
  h.dispatch({ id: 't-wait', matterId: 'm-wait', sessionId: 's-wait', status: 'waiting', updated: 20,
    pending: [{ id: 'p1', kind: 'question', title: '确认', detail: '是否继续' }] }, { status: 'waiting' });
  h.dispatch({ id: 't-review', matterId: 'm-review', sessionId: 's-review', status: 'review', updated: 21 });
  h.dispatch({ id: 't-pause', matterId: 'm-pause', sessionId: 's-pause', status: 'paused', updated: 22 });
  h.dispatch({ id: 't-sched', matterId: 'm-sched', sessionId: 's-sched', status: 'scheduled', updated: 23, paused: false });
  h.dispatch({ id: 't-fail', matterId: 'm-fail', sessionId: 's-fail', status: 'failed', updated: 24 });
  h.dispatch({ id: 't-stop', matterId: 'm-stop', sessionId: 's-stop', status: 'stopped', updated: 25 });
  // 取消后 manager 会把会话 detach 回普通 chat，用户还可能继续私人聊天；
  // 该会话不能再作为执行入口暴露，也不能读取其消息，只保留 task 元数据的终态信息。
  h.state.matters.push(matter({ id: 'm-cancel', goal: '取消事项目标' }), matter({ id: 'm-mixed' }));
  h.state.tasks.push(task({ id: 't-cancel', matterId: 'm-cancel', sessionId: 's-cancel', title: '取消的任务', status: 'cancelled', updated: 26, summary: '已取消，已有会话和文件保留。' }));
  h.state.sessions.push(session('s-cancel', { kind: 'chat', title: '取消后继续的私人会话', updated: 99 }));
  h.messages.set('s-cancel', [msg('private-1', 'user', 'PRIVATE_AFTER_CANCEL', 99)]);
  h.dispatch({ id: 't-mix-done', matterId: 'm-mixed', sessionId: 's-mix-done', status: 'done', updated: 27,
    currentRunId: 'r-mix-done', runs: [run('r-mix-done', 's-mix-done', 'done')], summary: '已完成分工' });
  h.state.tasks.push(task({ id: 't-mix-cancel', matterId: 'm-mixed', sessionId: 's-mix-cancel', status: 'cancelled', updated: 28 }));
  h.state.sessions.push(session('s-mix-cancel', { kind: 'chat', title: '取消后私人会话' }));

  const listed = h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] };
  const byId = new Map(listed.items.map(x => [x.id, x]));
  assert.equal(byId.get('m-wait').phase, 'active');
  assert.equal(byId.get('m-wait').statusLabel, '待回答');
  assert.equal(byId.get('m-review').phase, 'active');
  assert.equal(byId.get('m-review').statusLabel, '待核验');
  assert.equal(byId.get('m-pause').phase, 'active');
  assert.equal(byId.get('m-pause').statusLabel, '已暂停');
  assert.equal(byId.get('m-sched').phase, 'planning');
  assert.equal(byId.get('m-sched').statusLabel, '待计划执行');
  assert.equal(byId.get('m-fail').phase, 'closed');
  assert.equal(byId.get('m-fail').statusLabel, '执行失败');
  assert.equal(byId.get('m-stop').phase, 'closed');
  assert.equal(byId.get('m-stop').statusLabel, '已停止');
  assert.equal(byId.get('m-cancel').phase, 'closed');
  assert.equal(byId.get('m-cancel').statusLabel, '已取消');
  assert.equal(byId.get('m-cancel').executionCount, 0);
  assert.equal(byId.get('m-cancel').owner, '个人助理');
  assert.equal(byId.get('m-mixed').phase, 'closed');
  assert.equal(byId.get('m-mixed').statusLabel, '部分完成，部分未成功');
  assert.equal(byId.get('m-mixed').executionCount, 1);

  const cancelDetail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-cancel' }) as any;
  assert.deepEqual(cancelDetail.executions, []);
  assert.equal(cancelDetail.item.executionCount, 0);
  assert.equal(cancelDetail.goal, '取消事项目标');
  assert.equal(cancelDetail.summary, '已取消，已有会话和文件保留。');
  const mixedDetail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-mixed' }) as any;
  assert.deepEqual(mixedDetail.executions.map((e: any) => e.taskId), ['t-mix-done']);
  assert.ok(!JSON.stringify({ listed, cancelDetail, mixedDetail }).includes('PRIVATE_AFTER_CANCEL'));
  assert.ok(!JSON.stringify({ listed, cancelDetail, mixedDetail }).includes('s-cancel'));
  assert.ok(!JSON.stringify({ listed, cancelDetail, mixedDetail }).includes('s-mix-cancel'));
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm-cancel', sessionId: 's-cancel' }), /不属于/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm-mixed', sessionId: 's-mix-cancel' }), /不属于/);
  assert.ok(!h.reads().includes('s-cancel'));
  assert.ok(!h.reads().includes('s-mix-cancel'));
});

test('多分工按 matterId 汇总；部分完成不写整单完成；同名执行按 ID 精确绑定', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1', title: '同名事项' }), matter({ id: 'm2', title: '同名事项' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', title: '同名任务', status: 'done', updated: 30,
    currentRunId: 'r1', runs: [run('r1', 's1', 'done')] });
  h.dispatch({ id: 't2', matterId: 'm1', sessionId: 's2', title: '同名任务', status: 'running', updated: 40,
    currentRunId: 'r2', runs: [run('r2', 's2', 'running')] }, { status: 'running' });
  h.dispatch({ id: 't3', matterId: 'm2', sessionId: 's3', title: '同名任务', status: 'running', updated: 50,
    currentRunId: 'r3', runs: [run('r3', 's3', 'running')] }, { status: 'running' });
  h.messages.set('s1', [msg('u1', 'user', '第一项', 1)]);
  h.messages.set('s2', [msg('u2', 'user', '第二项', 2)]);
  h.messages.set('s3', [msg('u3', 'user', '第三项', 3)]);

  const list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  const m1 = list.find(x => x.id === 'm1');
  assert.equal(m1.executionCount, 2);
  assert.equal(m1.phase, 'active');
  const detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.deepEqual(detail.executions.map((e: any) => [e.taskId, e.sessionId]), [['t2', 's2'], ['t1', 's1']]);
  // 同名任务只按 itemId + sessionId 精确绑定，不能串到同名事项/执行。
  const thread = h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }) as any;
  assert.deepEqual(thread.messages.map((m: any) => m.text), ['第一项']);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's3' }), /不属于/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm2', sessionId: 's1' }), /不属于/);

  // 一项完成、一项失败：整单 closed 而非 done。
  Object.assign(h.state.tasks.find(x => x.id === 't2')!, { status: 'failed', updated: 60, summary: '失败摘要' });
  Object.assign(h.state.sessions.find(x => x.id === 's2')!, { status: 'idle' });
  const partial = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items.find(x => x.id === 'm1');
  assert.equal(partial.phase, 'closed');
  assert.equal(partial.statusLabel, '部分完成，部分未成功');
  assert.notEqual(partial.statusLabel, '已完成');
  assert.equal((h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any).summary, '失败摘要');
});

test('隐藏与撤权：排除/子/归档/接管/失去归属不泄漏；全排除 matter 不变规划项；部分隐藏整单省略', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm-only-excluded' }), matter({ id: 'm-partial', title: '部分隐藏事项', goal: '隐藏目标' }),
    matter({ id: 'm-child' }), matter({ id: 'm-archived' }), matter({ id: 'm-takeover' }), matter({ id: 'm-lost' }),
    matter({ id: 'm-visible', title: '可见事项', goal: '可见目标' }));
  h.dispatch({ id: 't-visible', matterId: 'm-visible', sessionId: 's-visible', title: '可见任务', status: 'running', updated: 30,
    currentRunId: 'r-v', runs: [run('r-v', 's-visible', 'running')] }, { status: 'running' });
  h.dispatch({ id: 't-ex', matterId: 'm-only-excluded', sessionId: 's-ex', status: 'done', updated: 20,
    currentRunId: 'r-ex', runs: [run('r-ex', 's-ex', 'done')] });
  h.dispatch({ id: 't-vis', matterId: 'm-partial', sessionId: 's-pvis', status: 'done', updated: 21,
    currentRunId: 'r-vis', runs: [run('r-vis', 's-pvis', 'done')] });
  h.dispatch({ id: 't-ex2', matterId: 'm-partial', sessionId: 's-ex2', status: 'running', updated: 22,
    currentRunId: 'r-ex2', runs: [run('r-ex2', 's-ex2', 'running')] }, { status: 'running' });
  h.dispatch({ id: 't-child', matterId: 'm-child', sessionId: 's-child', status: 'running', updated: 23,
    currentRunId: 'r-c', runs: [run('r-c', 's-child', 'running')] }, { isChild: true });
  h.dispatch({ id: 't-arch', matterId: 'm-archived', sessionId: 's-arch', status: 'running', updated: 24,
    currentRunId: 'r-a', runs: [run('r-a', 's-arch', 'running')] }, { archived: true });
  h.dispatch({ id: 't-take', matterId: 'm-takeover', sessionId: 's-take', status: 'running', updated: 25,
    currentRunId: 'r-t', runs: [run('r-t', 's-take', 'running')], takeover: true }, { takeover: true });
  // 失去归属：会话存在但没有配对到该任务（taskId 指向别处）。
  h.state.tasks.push(task({ id: 't-lost', matterId: 'm-lost', sessionId: 's-lost', status: 'running', updated: 26 }));
  h.state.sessions.push(session('s-lost', { kind: 'task', taskId: 'other-task', managed: true }));

  h.store.exclude('owner', 's-ex', true);
  h.store.exclude('owner', 's-ex2', true);

  const listed = h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] };
  assert.deepEqual(listed.items.map(x => x.id), ['m-visible']);
  assert.equal(listed.items[0].executionCount, 1);
  const visibleDetail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-visible' }) as any;
  assert.deepEqual(visibleDetail.executions.map((e: any) => e.sessionId), ['s-visible']);
  const encoded = JSON.stringify({ listed, visibleDetail });
  for (const secret of ['m-partial', '部分隐藏事项', '隐藏目标', 's-pvis', 's-ex2', 'm-child', 's-child', 'm-archived', 'm-takeover', 'm-lost'])
    assert.ok(!encoded.includes(secret));
  for (const id of ['m-only-excluded', 'm-partial', 'm-child', 'm-archived', 'm-takeover', 'm-lost'])
    assert.throws(() => h.call({ op: 'detail', ownerId: 'owner', itemId: id }), /找不到/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm-only-excluded', sessionId: 's-ex' }), /不属于/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm-partial', sessionId: 's-pvis' }), /不属于/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm-child', sessionId: 's-child' }), /不属于/);
});

test('其他 owner、重置、多助理、普通观察会话：不串入助理事项或原文', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  h.messages.set('s1', [msg('u1', 'user', '任务原文', 1)]);
  h.state.sessions.push(session('chat-1', { title: '普通聊天', status: 'running' }));
  h.messages.set('chat-1', [msg('u2', 'user', '普通聊天原文', 2)]);
  h.store.project('owner', WS, true);

  assert.throws(() => h.call({ op: 'list', ownerId: 'old' }), /切换/);
  assert.throws(() => h.call({ op: 'detail', ownerId: 'old', itemId: 'm1' }), /切换/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'old', itemId: 'm1', sessionId: 's1' }), /切换/);
  assert.throws(() => h.call({ op: 'scopeTargets', ownerId: 'old' }), /切换/);

  // 获准观察的普通聊天不进入助理事项列表，也不能借事项读取其原文。
  const list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  assert.deepEqual(list.map(x => x.id), ['m1']);
  assert.ok(!JSON.stringify(list).includes('普通聊天'));
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 'chat-1' }), /不属于/);
  assert.ok(!h.reads().includes('chat-1'));

  // 同时存在两个未归档助理时失败关闭。
  h.state.sessions.push(session('assistant-2', { kind: 'assistant' }));
  assert.throws(() => h.call({ op: 'list', ownerId: 'owner' }), /请先打开当前个人助理/);
  h.state.sessions = h.state.sessions.filter(x => x.id !== 'assistant-2');

  // 模拟重置：新 owner 不继承旧 owner 的事项；旧 owner 请求被拒。
  h.state.assistantId = 'new-owner';
  h.state.sessions = [session('new-owner', { kind: 'assistant' })];
  h.state.tasks = [];
  h.state.matters = [];
  assert.throws(() => h.call({ op: 'list', ownerId: 'owner' }), /切换/);
  assert.deepEqual((h.call({ op: 'list', ownerId: 'new-owner' }) as { items: any[] }).items, []);
  h.setEnabled(false);
  assert.throws(() => h.call({ op: 'list', ownerId: 'new-owner' }), /已关闭/);
});

test('伪造 item-session 对、未知 item、无效请求与撤权后只读拒绝', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  assert.throws(() => h.call({ op: 'detail', ownerId: 'owner', itemId: 'missing' }), /找不到/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 'other' }), /不属于/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 'bad id' }), /无效/);
  assert.throws(() => h.call({ op: 'list', ownerId: 'owner', extra: true }), /无效/);
  assert.throws(() => h.call({ op: 'unknown', ownerId: 'owner' }), /无效/);
  assert.throws(() => h.call({ op: 'list', ownerId: '' }), /无效/);
  assert.throws(() => h.call(null), /无效/);

  // 撤权后立即从详情与线程中消失。
  h.store.exclude('owner', 's1', true);
  assert.throws(() => h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }), /找不到/);
  assert.throws(() => h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }), /不属于/);
  h.store.exclude('owner', 's1', false);
  assert.equal((h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any).executions.length, 1);
});

test('thread 仅返回有界最近 user/assistant 公开消息，不含 tool/系统/草稿/其他会话/私有全文', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running', draft: 'DRAFT_SECRET' });
  h.messages.set('s1', [
    msg('u1', 'user', '请起草', 1),
    msg('a1', 'assistant', '好的', 2, { agentName: '研究员' }),
    msg('tool1', 'tool', 'TOOL_SECRET', 3, { tool: 'write', after: 'AFTER_SECRET', file: 'x.md' }),
    msg('a2', 'assistant', '完成', 4, { agentName: null }),
    msg('a3', 'assistant', '   ', 5, { running: true }),
    msg('sys', 'system' as Message['role'], 'SYSTEM_SECRET', 6),
  ]);
  h.messages.set('other', [msg('o1', 'user', 'OTHER_SECRET', 7)]);
  const thread = h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }) as any;
  assert.equal(thread.sessionId, 's1');
  assert.equal(thread.title, '任务');
  assert.equal(thread.truncated, false);
  assert.deepEqual(thread.messages, [
    { id: 'u1', role: 'user', text: '请起草', at: 1 },
    { id: 'a1', role: 'assistant', text: '好的', at: 2, agentName: '研究员' },
    { id: 'a2', role: 'assistant', text: '完成', at: 4, agentName: null },
  ]);
  const encoded = JSON.stringify(thread);
  for (const secret of ['TOOL_SECRET', 'AFTER_SECRET', 'DRAFT_SECRET', 'OTHER_SECRET', 'SYSTEM_SECRET'])
    assert.ok(!encoded.includes(secret));
  assert.deepEqual(h.reads(), ['s1']);

  // 只读无副作用：scope 文件与目录内容保持不变。
  const before = dirState(h.root);
  h.call({ op: 'list', ownerId: 'owner' });
  h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' });
  h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' });
  h.call({ op: 'scopeTargets', ownerId: 'owner' });
  assert.equal(dirState(h.root), before);
});

test('thread 截断明确：超过 40 条取最近 40 条，超长文本截断并标记 truncated', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  h.messages.set('s1', Array.from({ length: 45 }, (_, i) => msg('m' + i, i % 2 ? 'assistant' : 'user', 'text-' + i, i)));
  let thread = h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }) as any;
  assert.equal(thread.messages.length, 40);
  assert.equal(thread.messages[0].id, 'm5');
  assert.equal(thread.messages.at(-1).id, 'm44');
  assert.equal(thread.truncated, true);
  h.messages.set('s1', [msg('big', 'assistant', 'x'.repeat(5000), 1)]);
  thread = h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }) as any;
  assert.equal(thread.messages[0].text.length, 4000);
  assert.equal(thread.truncated, true);
});

test('scopeTargets 仅用于授权管理：包含普通/任务会话与排除/项目状态，不含助理/子/归档/接管/失去归属', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  h.state.sessions.push(
    session('chat-1', { title: '普通会话', updated: 30 }),
    session('temp-1', { title: '临时会话', temporary: true, updated: 31 }),
    session('chat-ex', { title: '已排除会话', updated: 32 }),
    session('arch', { title: '归档会话', archived: true }),
    session('child', { title: '子会话', isChild: true }),
    session('old-owner', { kind: 'assistant', title: '旧助理', archived: true }),
    session('orphan', { kind: 'task', taskId: 'missing-task', title: '孤儿任务' }),
  );
  h.dispatch({ id: 't-take', matterId: 'm1', sessionId: 's-take', title: '接管任务', status: 'running', updated: 33,
    takeover: true, currentRunId: 'r-t', runs: [run('r-t', 's-take', 'running')] }, { takeover: true });
  h.store.project('owner', WS, true);
  h.store.exclude('owner', 'chat-ex', true);
  h.store.exclude('owner', 's1', true);

  const before = dirState(h.root);
  const readsBefore = h.reads().length;
  const { targets } = h.call({ op: 'scopeTargets', ownerId: 'owner' }) as any;
  assert.equal(h.reads().length, readsBefore);
  assert.equal(dirState(h.root), before);
  const byId = new Map(targets.map((x: any) => [x.sessionId, x]));
  assert.deepEqual([...byId.keys()].sort(), ['chat-1', 'chat-ex', 's1', 'temp-1']);
  assert.deepEqual(byId.get('chat-1'), {
    sessionId: 'chat-1', title: '普通会话', workspace: WS, temporary: false, excluded: false, projectAllowed: true,
  });
  assert.deepEqual(byId.get('temp-1'), {
    sessionId: 'temp-1', title: '临时会话', workspace: WS, temporary: true, excluded: false, projectAllowed: false,
  });
  assert.deepEqual(byId.get('chat-ex'), {
    sessionId: 'chat-ex', title: '已排除会话', workspace: WS, temporary: false, excluded: true, projectAllowed: true,
  });
  assert.deepEqual(byId.get('s1'), {
    sessionId: 's1', title: '任务', workspace: WS, temporary: false, excluded: true, projectAllowed: true,
  });
});

test('只读查询不创建本地评审文件，也不调用消息读取（thread 除外）', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  const before = readdirSync(h.root);
  h.call({ op: 'list', ownerId: 'owner' });
  h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' });
  h.call({ op: 'scopeTargets', ownerId: 'owner' });
  assert.deepEqual(readdirSync(h.root), before);
  assert.deepEqual(h.reads(), []);
});

test('主助理自身 delegationRoot 是项目选择而非子会话标识；任务会话的 delegationRoot 仍隐藏', t => {
  const h = setup(t);
  Object.assign(h.state.sessions.find(x => x.id === 'owner')!, {
    delegationRoot: '/fixtures/assistant-project', workspace: '/fixtures/assistant-home',
  });
  h.state.matters.push(matter({ id: 'm1' }), matter({ id: 'm-child' }));
  h.dispatch({ id: 't1', matterId: 'm1', sessionId: 's1', status: 'running', updated: 20,
    currentRunId: 'r1', runs: [run('r1', 's1', 'running')] }, { status: 'running' });
  h.dispatch({ id: 't-child', matterId: 'm-child', sessionId: 's-child', status: 'running', updated: 21,
    currentRunId: 'r-c', runs: [run('r-c', 's-child', 'running')] }, { delegationRoot: '/fixtures/delegated-child' });
  h.messages.set('s1', [msg('u1', 'user', '可见原文', 1)]);
  const list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items;
  assert.deepEqual(list.map(x => x.id), ['m1']);
  const detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.equal(detail.executions[0].sessionId, 's1');
  const thread = h.call({ op: 'thread', ownerId: 'owner', itemId: 'm1', sessionId: 's1' }) as any;
  assert.equal(thread.messages[0].text, '可见原文');
  const targets = (h.call({ op: 'scopeTargets', ownerId: 'owner' }) as any).targets;
  assert.deepEqual(targets.map((x: any) => x.sessionId), ['s1']);
});

test('较新完成的写手 + 较早执行中的调研员：表头 owner/status/summary 同源于执行中的调研员', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm1', title: '联合报告' }));
  h.dispatch({ id: 't-writer', matterId: 'm1', sessionId: 's-writer', title: '成稿', status: 'done', updated: 50,
    currentRunId: 'r-w', runs: [run('r-w', 's-writer', 'done', { at: 50 })], summary: '写手回执' },
    { status: 'idle', agent: agent('写手') });
  h.dispatch({ id: 't-research', matterId: 'm1', sessionId: 's-research', title: '调研', status: 'running', updated: 20,
    currentRunId: 'r-r', runs: [run('r-r', 's-research', 'running', { at: 20 })], summary: '' },
    { status: 'running', agent: agent('研究员') });

  let list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items[0];
  let detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.equal(list.phase, 'active');
  assert.equal(list.statusLabel, '执行中');
  assert.equal(list.owner, '研究员');
  assert.equal(detail.item.owner, '研究员');
  assert.equal(detail.item.statusLabel, '执行中');
  // 调研员尚无实际回执：明确暂无，不能借用较新写手的回执。
  assert.equal(detail.summary, '暂无');
  assert.deepEqual(detail.executions.map((e: any) => [e.taskId, e.owner, e.statusLabel]), [
    ['t-writer', '写手', '已完成'],
    ['t-research', '研究员', '执行中'],
  ]);

  Object.assign(h.state.tasks.find(x => x.id === 't-research')!, { summary: '调研中回执' });
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.equal(detail.summary, '调研中回执');
  assert.notEqual(detail.summary, '写手回执');
  assert.equal(detail.item.owner, '研究员');

  // 终态回退最近合法执行；各分工仍保留各自真实 owner。
  Object.assign(h.state.tasks.find(x => x.id === 't-research')!, { status: 'done', updated: 30 });
  Object.assign(h.state.sessions.find(x => x.id === 's-research')!, { status: 'idle' });
  list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items[0];
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm1' }) as any;
  assert.equal(list.phase, 'done');
  assert.equal(list.statusLabel, '已完成');
  assert.equal(list.owner, '写手');
  assert.equal(detail.item.owner, '写手');
  assert.equal(detail.summary, '写手回执');
  assert.deepEqual(detail.executions.map((e: any) => e.owner), ['写手', '研究员']);
});

test('等待与多分工：待用户决定的分工优先并与其 owner/summary 一致，无回执明确暂无', t => {
  const h = setup(t);
  h.state.matters.push(matter({ id: 'm-wait', title: '等待事项' }), matter({ id: 'm-multi', title: '多等待事项' }));
  h.dispatch({ id: 't-done', matterId: 'm-wait', sessionId: 's-done', title: '已完成分工', status: 'done', updated: 60,
    currentRunId: 'r-d', runs: [run('r-d', 's-done', 'done', { at: 60 })], summary: '完成回执' },
    { status: 'idle', agent: agent('完成者') });
  h.dispatch({ id: 't-run', matterId: 'm-wait', sessionId: 's-run', title: '执行中分工', status: 'running', updated: 50,
    currentRunId: 'r-u', runs: [run('r-u', 's-run', 'running', { at: 50 })], summary: '写手进行中' },
    { status: 'running', agent: agent('写手') });
  h.dispatch({ id: 't-wait', matterId: 'm-wait', sessionId: 's-wait', title: '等待分工', status: 'waiting', updated: 20,
    currentRunId: 'r-w', runs: [run('r-w', 's-wait', 'running', { at: 20 })], summary: '等待你确认口径',
    pending: [{ id: 'p1', kind: 'question', title: '口径', detail: '请确认' }] },
    { status: 'waiting', agent: agent('研究员') });

  let list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items.find(x => x.id === 'm-wait');
  let detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-wait' }) as any;
  assert.equal(list.phase, 'active');
  assert.equal(list.statusLabel, '待回答');
  assert.equal(list.owner, '研究员');
  assert.equal(detail.item.owner, '研究员');
  assert.equal(detail.item.statusLabel, '待回答');
  assert.equal(detail.summary, '等待你确认口径');
  assert.deepEqual(detail.executions.map((e: any) => [e.taskId, e.owner]), [
    ['t-done', '完成者'], ['t-run', '写手'], ['t-wait', '研究员'],
  ]);

  h.dispatch({ id: 't-w1', matterId: 'm-multi', sessionId: 's-w1', title: '等待甲', status: 'waiting', updated: 20,
    currentRunId: 'r-1', runs: [run('r-1', 's-w1', 'running', { at: 20 })], summary: '甲等待回执',
    pending: [{ id: 'p2', kind: 'question', title: '甲', detail: '请确认' }] },
    { status: 'waiting', agent: agent('甲') });
  h.dispatch({ id: 't-w2', matterId: 'm-multi', sessionId: 's-w2', title: '等待乙', status: 'waiting', updated: 30,
    currentRunId: 'r-2', runs: [run('r-2', 's-w2', 'running', { at: 30 })], summary: '',
    pending: [{ id: 'p3', kind: 'question', title: '乙', detail: '请确认' }] },
    { status: 'waiting', agent: agent('乙') });
  list = (h.call({ op: 'list', ownerId: 'owner' }) as { items: any[] }).items.find(x => x.id === 'm-multi');
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-multi' }) as any;
  assert.equal(list.statusLabel, '待回答');
  assert.equal(list.owner, '乙');
  assert.equal(detail.item.owner, '乙');
  assert.equal(detail.summary, '暂无');
  assert.notEqual(detail.summary, '甲等待回执');
  assert.deepEqual(detail.executions.map((e: any) => [e.taskId, e.owner]), [['t-w2', '乙'], ['t-w1', '甲']]);

  Object.assign(h.state.tasks.find(x => x.id === 't-w2')!, { summary: '乙回执' });
  detail = h.call({ op: 'detail', ownerId: 'owner', itemId: 'm-multi' }) as any;
  assert.equal(detail.summary, '乙回执');
});


test('交付记录沿用同一消息 ID，历史成果只读取验收绑定的确切版本', (t) => {
  const h = setup(t);
  const sid = 'task-session';
  const old = { sessionId: sid, runId: 'r1', path: 'report.md', version: 'v1', at: 10, snapshotAvailable: true };
  const latest = {
    sessionId: sid, runId: 'r2', path: 'report.pdf',
    version: 'delivery-' + 'a'.repeat(64), at: 20, snapshotAvailable: true,
  };
  const assignment = h.dispatch({
    status: 'done', currentRunId: 'r2', delegationId: 'd2', files: [latest, old],
    runs: [run('r2', sid, 'done', { delegationId: 'd2' }), run('r1', sid, 'done', { delegationId: 'd1' })],
  });
  h.reports.push(...[old, latest].map((file, index) => ({
    id: 'report-' + (index + 1), at: file.at, delegationId: 'd' + (index + 1),
    items: [{
      taskId: assignment.id, matterId: assignment.matterId, sessionId: sid, runId: file.runId,
      title: '交付', summary: '已核对', files: [file], readSources: [],
    }],
  })));
  h.messages.set(sid, [msg('v1', 'tool', '写入', 10, { tool: 'write', file: old.path, applied: true, after: '首版' })]);

  const request = { op: 'detail', ownerId: 'owner', itemId: assignment.matterId };
  const detail = h.call(request) as PersonalBoardDetailResult;
  assert.deepEqual(detail.reports?.map((report) => report.id), ['report-2', 'report-1']);
  assert.deepEqual(detail.executions[0].files, [{ path: latest.path, version: latest.version }]);
  assert.deepEqual(h.reads(), []);
  const open = { ...request, op: 'reportFile', reportId: 'report-1', sessionId: sid, path: old.path, version: old.version };
  assert.deepEqual(h.call(open), {
    sessionId: sid, path: old.path, version: old.version, kind: 'text', text: '首版', truncated: false,
  });
  assert.deepEqual(h.call({ ...open, reportId: 'report-2', path: latest.path, version: latest.version }), {
    sessionId: sid, path: latest.path, version: latest.version, kind: 'archive',
  });
  assert.throws(() => h.call({ ...open, reportId: 'report-2' }), /不属于/);
  assert.throws(() => h.call({ ...open, ownerId: 'other' }), /助理已切换/);
  h.store.exclude('owner', sid, true);
  assert.throws(() => h.call(open), /不属于/);
});

test('未通过终报仅从对应的失败执行回到原消息', (t) => {
  const h = setup(t);
  const sid = 'task-session';
  const assignment = h.dispatch({
    status: 'failed', currentRunId: 'r2', delegationId: 'd2',
    runs: [run('r2', sid, 'failed', { delegationId: 'd2' }), run('r1', sid, 'done', { delegationId: 'd1' })],
  });
  const item = {
    taskId: assignment.id, matterId: assignment.matterId, sessionId: sid, runId: 'r2',
    title: '回归测试', status: 'failed' as const, summary: '缺少样本。', files: [], readSources: [],
  };
  h.reports.push({ id: 'report-failed', at: 25, delegationId: 'd2', items: [item] });
  h.reports.push({ id: 'mismatched-run', at: 28, delegationId: 'd1', items: [{ ...item, runId: 'r1' }] });
  const request = { op: 'detail', ownerId: 'owner', itemId: assignment.matterId };
  const detail = h.call(request) as PersonalBoardDetailResult;
  assert.deepEqual(detail.reports, [{ id: 'report-failed', at: 25, files: [], outcome: 'failed' }]);
  h.store.exclude('owner', sid, true);
  assert.throws(() => h.call(request), /找不到|不存在|不可见/);
});

test('交接记录只投影当前可见的同一事项、同一执行和同一文件版本', t => {
  const h=setup(t);
  const sources=['left','right'].map((taskId,i)=>{
    const sid='s-'+taskId;
    const runId='run-'+taskId;
    const origin=i===0 ? 'original-left' : runId;
    const file={sessionId:sid,runId:origin,path:'input'+i+'.csv',version:'v'+i,at:10,snapshotAvailable:true};
    const worker=h.dispatch({id:taskId,sessionId:sid,status:'done',currentRunId:runId,files:[file],
      runs:origin===runId ? [run(runId,sid,'done',{delegationId:'d'})] : [
        run(runId,sid,'done',{delegationId:'d',revisionOf:origin}),run(origin,sid,'revised',{delegationId:'d'}),
      ]});
    return {taskId,sessionId:sid,runId,matterId:worker.matterId,title:worker.title,files:[file],summary:'已核对',readSources:[]};
  });
  const consumer=h.dispatch({id:'consumer',sessionId:'s-final',currentRunId:'final',status:'done',
    runs:[run('final','s-final','done',{delegationId:'d'})]});
  const inputs: ReceivedDeliveryFile[]=sources.map(({taskId,runId,files:[file]})=>({
    taskId,runId,path:file.path,version:file.version,sha256:'a'.repeat(64),
    ...(file.runId!==runId && {fileRunId:file.runId}),
  }));
  h.reports.push({id:'batch',at:30,delegationId:'d',items:[...sources,{
    taskId:consumer.id,matterId:consumer.matterId,title:consumer.title,sessionId:consumer.sessionId,runId:'final',
    summary:'已交付',files:[],readSources:[],receivedInputs:inputs,
  }]});
  const transfers=()=>(h.call({op:'detail',ownerId:'owner',itemId:consumer.matterId}) as PersonalBoardDetailResult)
    .reports?.[0]?.transfers;
  const expected=sources.map(({sessionId,files:[file]})=>({consumerId:'consumer',sessionId,path:file.path,version:file.version}));
  assert.deepEqual(transfers(),expected);
  assert.deepEqual(h.reads(),[]);
  inputs[0].fileRunId=inputs[0].runId;
  assert.deepEqual(transfers(),[expected[1]]);
  inputs[0].fileRunId='original-left';
  inputs[1].version='different';
  assert.deepEqual(transfers(),[expected[0]]);
  inputs[0].runId='another';
  assert.equal(transfers(),undefined);
});

test('a pending local decision keeps a delivered matter active without changing the underlying Work run', t => {
  const h = setup(t);
  h.state.matters.push(matter());
  h.dispatch({ status: 'done', currentRunId: 'r', runs: [run('r', 'task-session', 'done')], updated: 30 });
  let activities: PersonalBoardActivity[] = [
    { at: 50, state: 'sent', label: '另一份已收件' },
    { at: 40, state: 'review', label: '等待核对模拟投递', detail: '私密主题' },
  ];
  const service = new PersonalBoardService(h.store, {
    enabled: () => true, snapshot: () => h.state, messages: () => [],
    activities: (owner, id) => owner === 'owner' && id === 'm' ? activities : [],
  });
  const list = () => service.handle({ op: 'list', ownerId: 'owner' }).items;
  assert.equal(list()[0].phase, 'active');
  assert.equal(list()[0].statusLabel, '等待核对模拟投递');
  assert.equal(list()[0].updated, 50);
  assert.doesNotMatch(JSON.stringify(list()), /私密主题/);
  const detail = service.handle({ op: 'detail', ownerId: 'owner', itemId: 'm' });
  assert.equal(detail.executions.length, 1);
  assert.equal(detail.executions[0].taskId, 't');
  assert.equal(detail.activities?.[1].detail, '私密主题');
  activities = [{ at: 60, state: 'unchecked', label: '已结束核对，结果不明' }];
  assert.equal(list()[0].phase, 'closed');
  assert.equal(h.state.tasks[0].status, 'done');
  activities = [{ at: 70, state: 'sent', label: '模拟收件箱已回执' }];
  assert.equal(list()[0].phase, 'done');
});

test('ending an uncertain wait requires live owner, exact token and explicit domain support', async t => {
  const h = setup(t);
  const panel = new PersonalDecisionService(id => id === 'owner');
  const service = new PersonalBoardService(h.store, {
    enabled: () => true, snapshot: () => h.state, messages: () => [],
  }, panel);
  let stopped = 0;
  const registration = {
    ownerId: 'owner', key: 'unrelated', title: '检查', detail: '', choices: [],
    initialState: 'uncertain' as const, current: () => true,
    resolve: () => assert.fail('must not resolve by replay'), reconcile: () => 'uncertain' as const,
  };
  const ordinary = panel.publish(registration)!;
  const local = panel.publish({ ...registration, key: 'local', stopChecking: () => { stopped++; } })!;
  const request = { op: 'stopDecisionCheck', ownerId: 'owner', decisionId: local.id, token: local.token } as const;
  await assert.rejects(service.handle({ ...request, decisionId: ordinary.id, token: ordinary.token }));
  await assert.rejects(service.handle({ ...request, ownerId: 'another' }));
  await assert.rejects(service.handle({ ...request, token: 'stale' }));
  assert.throws(() => service.handle({ ...request, draftId: 'new' }));
  assert.equal(stopped, 0);
  assert.equal((await service.handle(request)).status, 'resolved');
  await assert.rejects(service.handle(request));
  assert.equal(stopped, 1);
  assert.equal(panel.count('owner'), 1);
});

test('one shared decision marks every affected matter without loading the comparison for lists or counts', t => {
  const h = setup(t);
  h.state.matters.push(matter({id:'first'}),matter({id:'second'}));
  const decisions = new PersonalDecisionService(id=>id==='owner');
  const board = new PersonalBoardService(h.store,{
    enabled:()=>true,snapshot:()=>h.state,messages:()=>[],
  },decisions);
  let reads = 0;
  let ids = ['first','second'];
  decisions.publish({
    ownerId:'owner',key:'shared',title:'项目资料',detail:'原件',choices:[],allowReject:true,
    current:()=>ids.length>0,
    binding:()=>JSON.stringify(ids),matterIds:()=>ids,
    impact:()=>{ reads++; return {kind:'missing',blockedSteps:[{title:'私密分工',statusLabel:'等待资料'}]}; },
    resolve:()=>assert.fail('read-only projections cannot resolve a card'),
  });
  const items = () => board.handle({op:'list',ownerId:'owner'}).items;
  assert.deepEqual(board.handle({op:'decisionCount',ownerId:'owner'}),{count:1});
  assert.equal(items().filter(item=>item.statusLabel==='待你处理').length,2);
  ids = ['second'];
  assert.deepEqual(items().filter(item=>item.statusLabel==='待你处理').map(item=>item.id),['second']);
  assert.equal(reads,0);
  const [card] = board.handle({op:'decisions',ownerId:'owner'}).decisions;
  assert.equal(card.matterId,'second');
  assert.equal(reads,1);
});
