import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeliveryWorkflow } from '../src/pi/delivery-workflow';
import type { PiHost } from '../src/pi/host';
import { LocalReviewStore } from '../src/pi/local-review-store';
import type { Assignment } from '../src/pi/manager';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { groupOf, parseDetail } from '../src/pi/renderer/personal-board-model';
import { BoardDetailView, BoardListView } from '../src/pi/renderer/personal-board-views';
import type { Session } from '../src/pi/shared';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'friend-delivery-status-'));
  const store = new LocalReviewStore(root);
  const owner = 'owner';
  const workspace = '/fixture/workspace';
  const project = { ownerId: owner, token: 'token', directory: { dev: 1, ino: 1 } };
  const hidden = new Set<string>();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function assignment(id: string): Assignment {
    return {
      id, matterId: 'matter', delegationId: 'request', deliveryId: 'delivery', sessionId: 'session-' + id,
      topic: '报表交付', title: id, goal: '导出 PDF', workspace, status: 'running', summary: '',
      created: 1, updated: 2, takeover: false, files: [], runs: [], current: 'run-' + id,
      authority: 0, revisions: 0, projectParticipation: { ...project },
    };
  }
  function session(id: string, taskId?: string): Session {
    return {
      id, kind: taskId ? 'task' : 'assistant', taskId, title: id, workspace, created: 1, updated: 2,
      permission: 'ask', model: 'fixture', pinned: false, archived: false, status: 'idle', temporary: false,
    };
  }

  const build = assignment('build');
  const check = assignment('check');
  const tasks = new Map([build, check].map((item) => [item.id, item]));
  const sessions = new Map([session(owner), session(build.sessionId, build.id), session(check.sessionId, check.id)]
    .map((item) => [item.id, item]));
  const workflow = new DeliveryWorkflow({
    pi: { catalog: { db, sessions }, changed() {} } as unknown as PiHost,
    now: () => 3,
    owner: () => owner,
    task: (id) => tasks.get(id),
    allowed: (task) => !hidden.has(task.sessionId),
    invalidate() {}, notify() {}, send() { assert.fail('status must never dispatch'); },
    stop() { assert.fail('status must never stop an assignment'); },
  });
  workflow.register('delivery', owner, 'request', 'entry', '导出 PDF', ['PDF'], build, check);
  const row = workflow.row(build)!;
  const developer = row.members[0];
  const tester = row.members[1];
  for (const member of row.members) {
    member.runId = tasks.get(member.taskId)!.current;
    member.state = 'adopted';
  }
  const draft = {
    path: '保留的草稿.pdf', sessionId: build.sessionId, version: 'delivery-' + 'a'.repeat(64),
    runId: build.current!, at: 3, sha256: 'b'.repeat(64), size: 1, snapshotAvailable: true as const,
  };
  row.retained.push(draft);
  const board = new PersonalBoardService(store, {
    enabled: () => true,
    snapshot: () => ({
      assistantId: owner,
      sessions: [...sessions.values()],
      tasks: [...tasks.values()].map((task) => ({
        ...task, pending: [], deliveryScoped: true, currentRunId: task.current,
        deliveryProgress: workflow.summary(task),
      })),
      matters: [],
    }),
    messages: () => assert.fail('status must not read a sibling transcript'),
  });
  const list = () => board.handle({ op: 'list', ownerId: owner }).items;
  const detail = () => board.handle({ op: 'detail', ownerId: owner, itemId: build.matterId });
  const render = () => {
    const parsed = parseDetail(detail());
    assert.ok(parsed);
    const ignore = () => {};
    return renderToStaticMarkup(createElement(BoardDetailView, {
      status: 'ready', refreshing: false, message: '', dropped: parsed.dropped, data: parsed.detail,
      onBack: ignore, onOpenThread: ignore, onOpenFile: ignore, onCloseSnapshot: ignore, onRetry: ignore,
    }));
  };
  return { board, build, check, developer, tester, draft, hidden, owner, row, sessions, store, workflow, list, detail, render };
}

test('a failed developer and a tester preparing to receive files report the actual phase', (t) => {
  const f = fixture(t);
  f.build.status = 'failed';
  f.build.summary = '尝试导出时中断 <报告未提交>';
  f.check.status = 'review';

  assert.equal(f.list()[0]?.statusLabel, '等待助理处理');
  assert.equal(groupOf(f.list()[0]!), 'active');
  const waiting = f.detail().deliveries?.[0];
  assert.equal(waiting?.label, '等待助理处理');
  assert.equal(waiting?.verified, undefined);
  assert.equal(waiting?.roles[0]?.state, 'adopted');
  assert.deepEqual(waiting?.roles.map((role) => role.execution?.state), ['failed', 'awaiting-delivery']);
  assert.match(f.render(), /执行失败[\s\S]*尝试导出时中断 &lt;报告未提交&gt;[\s\S]*等待开发提交/);
  assert.match(f.render(), /查看保留副本：保留的草稿\.pdf/);
  assert.deepEqual(f.board.handle({ op: 'decisionCount', ownerId: f.owner }), { count: 0 });

  f.check.status = 'failed';
  f.check.summary = '未收到本版文件，未运行独立测试。';
  assert.equal(f.list()[0]?.phase, 'closed');
  assert.equal(f.list()[0]?.statusLabel, '执行失败');
  assert.equal(f.detail().deliveries?.[0]?.label, '执行失败');
  assert.match(f.render(), /未收到本版文件，未运行独立测试/);
  assert.doesNotMatch(f.render(), /执行中|已按本版要求核验|aria-live/);
});

test('interruption stays visible until a different, matching repair run starts', (t) => {
  const f = fixture(t);
  f.build.status = 'stopped';
  f.build.summary = '上次执行已中断，现场已保留。';
  f.sessions.get(f.build.sessionId)!.status = 'interrupted';
  f.check.status = 'review';
  f.check.reviewInterrupted = true;

  assert.equal(f.list()[0]?.statusLabel, '核验中断');
  assert.equal(f.detail().deliveries?.[0]?.roles[0]?.execution?.state, 'interrupted');
  assert.match(f.render(), /上次执行已中断，现场已保留/);

  f.build.current = 'repair';
  f.developer.state = 'sent';
  f.row.repairs = 1;
  assert.equal(f.detail().deliveries?.[0]?.roles[0]?.execution, undefined);
  assert.doesNotMatch(f.render(), /上次执行已中断，现场已保留/);

  f.build.status = 'running';
  f.sessions.get(f.build.sessionId)!.status = 'running';
  f.developer.runId = f.build.current;
  f.developer.state = 'adopted';
  f.check.reviewInterrupted = false;
  assert.equal(f.list()[0]?.statusLabel, '修复中');
  assert.equal(f.list()[0]?.phase, 'active');
  assert.equal(f.detail().deliveries?.[0]?.verified, undefined);
  assert.match(f.render(), /查看保留副本：保留的草稿\.pdf/);
});

test('a completed and verified pair still looks done, but its old proof cannot label a new run', (t) => {
  const f = fixture(t);
  f.build.status = f.check.status = 'done';
  f.developer.state = f.tester.state = 'verified';
  f.row.archived = [f.draft];
  f.row.check = {
    scope: { deliveryId: f.row.id, version: f.row.version, requirement: f.row.requirement },
    checker: { taskId: f.check.id, sessionId: f.check.sessionId, runId: f.check.current! },
    version: { workspace: f.build.workspace, key: 'version', capturedAt: 3, paths: [], files: [], problems: [] },
    receipts: [{ id: 'receipt', tool: 'run_tests' }],
    pdfs: [], problems: [],
  };
  assert.equal(f.list()[0]?.phase, 'done');
  assert.equal(f.list()[0]?.scopeSummary, undefined);
  f.row.original.push('Excel');
  f.row.required = ['PDF'];
  f.row.excluded = ['Excel'];
  f.row.version = 2;
  f.row.check.scope.version = 2;
  const items=f.list();
  assert.equal(items[0]?.scopeSummary, '第 2 版 · 已交付 PDF · 本版不含 Excel');
  const rendered = renderToStaticMarkup(createElement(BoardListView,{
    items,status:'ready',refreshing:false,message:'',dropped:0,onOpenDetail:()=>{},onRetry:()=>{},
  }));
  assert.match(rendered,/class="pi-board-row-scope">第 2 版 · 已交付 PDF · 本版不含 Excel/);
  assert.equal(f.detail().deliveries?.[0]?.label, '已按本版要求核验');
  assert.match(f.render(), /1 条独立核验记录/);

  f.check.current = 'new-check';
  f.check.status = 'running';
  assert.doesNotMatch(f.list()[0]?.scopeSummary??'',/已交付/);
  f.sessions.get(f.check.sessionId)!.status = 'running';
  assert.equal(f.detail().deliveries?.[0]?.verified, undefined);
  assert.equal(f.list()[0]?.phase, 'active');
  assert.doesNotMatch(f.render(), /独立核验记录/);
  assert.match(f.render(), /查看保留副本：保留的草稿\.pdf/);
});

test('unknown outcomes and revoked participation keep their existing board boundaries', (t) => {
  const f = fixture(t);
  f.build.status = 'failed';
  f.build.summary = '应仅对该项目当前的助理显示';
  f.build.needsVerification = true;
  f.check.status = 'failed';

  assert.equal(f.list()[0]?.statusLabel, '待核对');
  assert.equal(groupOf(f.list()[0]!), 'active');
  f.hidden.add(f.build.sessionId);
  assert.equal(f.workflow.summary(f.check), undefined);

  f.build.projectParticipation!.withdrawn = true;
  assert.deepEqual(f.list(), []);
  assert.throws(() => f.detail(), /找不到对应事项/);
});

test('Work exposes only current paired choices and hides a private, mismatched or missing peer', async t => {
  const { workDeliveryPlan, WorkDeliveryEditor } = await import('../src/pi/renderer/DeliveryProgressView');
  const f = fixture(t);
  f.row.excluded = ['搜索和替换'];
  const tasks = [f.build,f.check].map(task => ({
    ...task,pending:[],deliveryProgress:f.workflow.summary(task),
  }));
  const links = tasks.map(task => ({ownerId:f.owner,sessionId:task.sessionId,taskId:task.id,token:task.projectParticipation!.token}));
  const plan = workDeliveryPlan(tasks,links,links[0]);
  assert.ok(plan);
  assert.equal('initialGoal' in plan,false);
  assert.equal('roles' in plan,false);
  assert.equal(workDeliveryPlan(tasks,links.slice(0,1),links[0]),undefined);
  assert.equal(workDeliveryPlan(tasks,links,{...links[0],token:'stale'}),undefined);
  assert.equal(workDeliveryPlan(tasks.slice(0,1),links,links[0]),undefined);
  const render = (canReturn?: true) => renderToStaticMarkup(createElement(WorkDeliveryEditor,{
    plan:{...plan,canReturn},onSend:async () => assert.fail('render cannot dispatch'),
  }));
  assert.match(render(),/搜索和替换（已移出）/);
  assert.match(render(),/恢复全部/);
  assert.doesNotMatch(render(),/退回返工/);
  assert.match(render(true),/退回返工/);
  assert.match(render(true),/返工说明/);
  tasks[1].deliveryProgress!.version++;
  assert.equal(workDeliveryPlan(tasks,links,links[0]),undefined);
});
