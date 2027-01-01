import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { WorkspaceFiles } from '../src/tools/files';
import { fixture as managedProject } from './evolution-fixture';
import { PersonalContinuity, type PersonalContinuityView } from '../src/pi/personal-continuity';

const ownerId = 'owner';
const matterId = 'registration';
const minute = 60_000;
const at = Date.UTC(2026, 11, 28, 17);
const source = { label: '人数', path: 'sample.csv', operation: 'count' };
const once = { taskId: 'task', title: '复查报名', at, expiresAt: at + 10 * minute, sources: [source] };
const periodic = { ...once, repeatMinutes: 1 };
const conditional = { ...periodic, condition: { operator: 'gt', threshold: 1 } };
const target = ({ id, token }: PersonalContinuityView) => ({ ownerId, id, token });

function fixture(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-followup-recurrence-')));
  const workspace = join(dir, 'project');
  mkdirSync(workspace);
  const path = join(workspace, source.path);
  writeFileSync(path, 'name\nA\n');
  const file = join(dir, 'plans.sqlite');
  const state = { time: at - minute, paused: false, authority: 1 };
  let db = new DatabaseSync(file);
  const build = () => new PersonalContinuity(db, (owner, matter, task) =>
    owner === ownerId && matter === matterId && task === once.taskId
      ? { workspace, authority: state.authority } : undefined,
    () => state.time, () => state.paused);
  let engine = build();
  const restart = () => {
    db.close();
    db = new DatabaseSync(file);
    engine = build();
  };
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const reads = t.mock.method(WorkspaceFiles.prototype, 'readVersionedSnapshot');
  const propose = (raw: unknown, requestId = 'request') => engine.propose({ ownerId, matterId, requestId }, raw);
  const confirm = (plan: PersonalContinuityView) => engine.act({ ...target(plan), op: 'confirm' });
  const view = (id: string) => {
    const plan = engine.views(ownerId).find(item => item.id === id);
    assert.ok(plan);
    return plan;
  };
  const tick = (time: number) => {
    state.time = time;
    return engine.tick(ownerId);
  };
  return { get engine() { return engine; }, restart, state, path, propose, confirm, view, tick,
    readPaths: () => reads.mock.calls.map(call => call.arguments[0]) };
}

test('a one-time approval cannot turn into recurring or conditional access, including across restart', t => {
  const f = fixture(t);
  const single = f.propose(once);
  f.confirm(single);
  assert.throws(() => f.propose(periodic));
  assert.throws(() => f.propose(conditional));
  const repeat = f.propose(periodic, 'repeat');
  const alert = f.propose(conditional, 'alert');
  assert.throws(() => f.engine.act({ ...target(repeat), token: single.token, op: 'confirm' }));
  assert.throws(() => f.engine.act({ ...target(alert), ownerId: 'other', op: 'confirm' }));
  assert.deepEqual(f.readPaths(), []);
  f.restart();
  f.tick(at);
  assert.equal(f.view(single.id).status, 'completed');
  assert.equal(f.view(repeat.id).status, 'expired');
  assert.equal(f.view(alert.id).status, 'expired');
  assert.throws(() => f.confirm(alert));
  f.tick(at + minute);
  assert.deepEqual(f.readPaths(), [source.path]);
});

test('late periodic checks coalesce on the original cadence, respect matter pause and stop on revocation', t => {
  const f = fixture(t);
  const plan = f.propose(periodic);
  f.confirm(plan);
  f.state.paused = true;
  f.tick(at);
  f.restart();
  f.tick(at + 2 * minute);
  assert.deepEqual(f.readPaths(), []);
  f.state.paused = false;
  f.tick(at + 3 * minute + 500);
  const active = f.view(plan.id);
  assert.equal(active.status, 'scheduled');
  assert.equal(active.nextAt, at + 4 * minute);
  f.restart();
  f.tick(at + 4 * minute - 1);
  assert.deepEqual(f.readPaths(), [source.path]);
  f.tick(at + 4 * minute);
  assert.equal(f.view(plan.id).nextAt, at + 5 * minute);
  f.engine.act({ ...target(f.view(plan.id)), op: 'revoke' });
  f.restart();
  f.tick(at + 6 * minute);
  assert.equal(f.view(plan.id).status, 'revoked');
  assert.deepEqual(f.readPaths(), [source.path, source.path]);
});

test('strict threshold fires once, preserves a single unread notice and never starts another check', t => {
  const f = fixture(t);
  const plan = f.propose(conditional);
  f.confirm(plan);
  f.tick(at);
  assert.equal(f.view(plan.id).status, 'scheduled');
  assert.equal(f.view(plan.id).triggeredAt, undefined);
  assert.throws(() => f.engine.act({ ...target(f.view(plan.id)), op: 'ack' }));
  writeFileSync(f.path, 'name\nA\nB\n');
  f.restart();
  f.tick(at + minute);
  const hit = f.view(plan.id);
  assert.equal(hit.status, 'completed');
  assert.equal(hit.triggeredAt, at + minute);
  assert.ok(!hit.read);
  assert.equal(hit.nextAt, undefined);
  f.tick(at + 2 * minute);
  f.restart();
  assert.equal(f.view(plan.id).triggeredAt, hit.triggeredAt);
  assert.throws(() => f.engine.act({ ...target(hit), ownerId: 'other', op: 'ack' }));
  f.engine.act({ ...target(hit), op: 'ack' });
  f.restart();
  f.tick(once.expiresAt + minute);
  assert.equal(f.view(plan.id).read, true);
  assert.deepEqual(f.readPaths(), [source.path, source.path]);
});

test('editing the threshold rotates the approval token and requires fresh confirmation', t => {
  const f = fixture(t);
  const plan = f.propose(conditional);
  const condition = { operator: 'gte', threshold: 1 } as const;
  f.engine.act({ ...target(plan), op: 'edit', condition });
  const updated = f.view(plan.id);
  assert.equal(updated.status, 'proposed');
  assert.deepEqual(updated.condition, condition);
  assert.notEqual(updated.token, plan.token);
  assert.throws(() => f.confirm(plan));
  assert.deepEqual(f.readPaths(), []);
  f.restart();
  f.confirm(updated);
  assert.throws(() => f.engine.act({ ...target(f.view(plan.id)), op: 'edit', condition }));
  f.tick(at);
  assert.equal(f.view(plan.id).triggeredAt, at);
  assert.deepEqual(f.readPaths(), [source.path]);
});

test('missing observations do not satisfy a below-threshold condition, and expiry prevents late reads', t => {
  const f = fixture(t);
  const plan = f.propose({ ...conditional, condition: { operator: 'lt', threshold: 1 } });
  f.confirm(plan);
  rmSync(f.path);
  f.tick(at);
  assert.equal(f.view(plan.id).triggeredAt, undefined);
  assert.deepEqual(f.readPaths(), [source.path]);
  f.restart();
  f.tick(once.expiresAt);
  assert.equal(f.view(plan.id).status, 'expired');
  assert.equal(f.view(plan.id).triggeredAt, undefined);
  assert.deepEqual(f.readPaths(), [source.path]);
});

test('restoring an old project grant cannot reactivate a previously invalidated repeat', t => {
  const f = fixture(t);
  const plan = f.propose(periodic);
  f.confirm(plan);
  f.tick(at);
  f.state.authority++;
  f.engine.refresh(ownerId);
  f.state.authority--;
  f.restart();
  f.tick(at + minute);
  assert.equal(f.view(plan.id).status, 'blocked');
  assert.deepEqual(f.readPaths(), [source.path]);
});

test('rejects unbounded repetition and ambiguous or non-numeric conditions before reading any source', t => {
  const f = fixture(t);
  for (const raw of [
    ...[0, -1, 1.5, 525_601].map(repeatMinutes => ({ ...periodic, repeatMinutes })),
    { ...periodic, expiresAt: at + minute },
    { ...periodic, expiresAt: at + 10_001 * minute },
    { ...once, condition: conditional.condition },
    { ...conditional, condition: { operator: 'gt', threshold: NaN } },
    { ...conditional, condition: { operator: 'gt', threshold: '2' } },
    { ...conditional, condition: { operator: 'execute', threshold: 0 } },
    { ...conditional, sources: [source, { ...source, label: '其他' }] },
    { ...conditional, sources: [{ ...source, sampleColumn: 'name' }] },
    { ...conditional, sources: [{ ...source, previousPath: 'before.csv' }] },
  ]) assert.throws(() => f.propose(raw));
  assert.deepEqual(f.engine.views(ownerId), []);
  assert.deepEqual(f.readPaths(), []);
});

test('Manager requires an explicit ongoing request and a fresh task inspection before a threshold proposal', async t => {
  const f = managedProject(t);
  writeFileSync(join(f.workspace, source.path), 'name\nA\n');
  f.user('请只读核对项目资料并回复检查结果。');
  await f.call('task_create', { title: '报名情况', topic: '报名表', goal: '只读检查并回答。' });
  const [task] = f.records.values();
  f.finish();
  f.consume(task.sessionId);
  f.finish(task.sessionId, '已核对本期资料。');
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const inspect = () => f.call('task_inspect', { taskId: task.id });
  await inspect();
  await f.call('task_review', { taskId: task.id, runId: task.current, verdict: 'done', summary: '已核对本期资料。' });
  f.finish();
  f.manager.reconcileDeliveries();
  const start = Date.now() + 10 * minute;
  const input = {
    ...periodic, taskId: task.id, repeatMinutes: 10, at: start, expiresAt: start + 60 * minute,
    condition: { operator: 'gt', threshold: 60 },
  };
  const ask = (text: string) => f.user(text, { matterId: task.matterId });
  const plans = () => f.manager.continuityViews(f.owner.id)!.continuity;
  const propose = () => f.call('personal_followup', input);
  for (const message of [
    '明天只跟进一次报名人数。', '明天只检查一次，超过 60 人才提醒我。',
    '不要持续跟进报名人数，超过 60 人也不要提醒我。', '可以持续跟进报名人数，超过 60 人就提醒我吗？',
  ]) {
    ask(message);
    await inspect();
    await assert.rejects(propose());
    assert.deepEqual(plans(), []);
    f.finish();
  }
  for (const message of ['这周帮我盯报名表，超过 60 人才提醒我。', '每 10 分钟跟进人数，超过 60 人才提醒我。']) {
    ask(message);
    await assert.rejects(propose());
    await inspect();
    const response = await propose();
    assert.ok(response && typeof response === 'object' && !('token' in response));
    const [plan] = plans();
    assert.equal(plan.status, 'proposed');
    assert.equal(plan.repeatMinutes, 10);
    assert.deepEqual(plan.condition, input.condition);
    f.manager.actContinuity({ ...target(plan), ownerId: f.owner.id, op: 'dismiss' });
    f.finish();
  }
});

test('changed and mixed units cannot satisfy a threshold on a prior measurement basis', t => {
  const f = fixture(t);
  const plan = f.propose({
    ...conditional,
    sources:[{ ...source,operation:'sum',column:'units',basisColumns:['unit'] }],
  });
  f.confirm(plan);
  writeFileSync(f.path, 'units,unit\n1,kg\n');
  f.tick(at);
  f.restart();
  for (const [index, rows] of ['5,m\n', '1,kg\n2,g\n', '2,\n'].entries()) {
    writeFileSync(f.path, 'units,unit\n' + rows);
    f.tick(at + minute * (index + 1));
    const current = f.view(plan.id);
    assert.equal(current.triggeredAt, undefined);
    assert.equal(current.comparisons[0].status,'incomparable');
    assert.equal(current.comparisons[0].current,undefined);
  }
  writeFileSync(f.path, 'units,unit\n1.1,kg\n');
  f.tick(at + minute * 4);
  assert.equal(f.view(plan.id).triggeredAt,at + minute * 4);
});

test('the primary chat distinguishes approval scope and removes a read one-time reminder', async t => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { PersonalFollowups } = await import('../src/pi/renderer/PersonalContinuity');
  const f = fixture(t);
  const plan = f.propose(conditional);
  const never = () => assert.fail('Rendering cannot mutate authorization');
  const render = (item:PersonalContinuityView, selected?:string) =>
    renderToStaticMarkup(createElement(PersonalFollowups, {ownerId,plans:[item],selected,submit:never,show:never}));
  const preview = render(plan,plan.id);
  assert.match(preview,/每分钟.*截止时间.*超过 1.*提醒一次.*sample.csv.*data-operation="confirm".*授权跟进.*修改条件/s);
  assert.doesNotMatch(preview,/授权跟进一次|查看条件授权详情/);
  const repeat = f.propose(periodic,'cycle');
  assert.match(render(repeat,repeat.id),/资料位置.*截止时间.*读取所列资料.*授权跟进/s);
  assert.deepEqual(f.readPaths(),[]);
  f.confirm(plan);
  writeFileSync(f.path, 'name\nA\nB\n');
  f.tick(at);
  const hit = f.view(plan.id);
  assert.match(render(hit),/人数为 2/);
  assert.match(render(hit,plan.id),/标为已读/);
  f.engine.act({...target(hit),op:'ack'});
  assert.equal(render(f.view(plan.id)),'');
});
