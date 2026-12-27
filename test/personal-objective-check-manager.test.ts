import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { personalConversation } from '../src/pi/personal-delivery';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { ObjectiveReview } from '../src/pi/personal-verification';
import { fixture } from './evolution-fixture';

// Only the worker process is stubbed. Tasks, run entry consumption, event dispatch,
// review tools, stored bodies, quiet conversations and publication use Pi's real host.
async function checkedPair(t: TestContext) {
  const f = fixture(t);
  const goal = '准备展览说明。分别核实借展时段和场地，合并成一句话答复，不写文件。';
  f.user(goal);
  const topic = '借展核实';
  await f.call('task_create', { topic, title: '核对展期', goal: '只读核对借展时段，直接返回文字。' });
  await f.call('task_create', { topic, title: '核对地点', goal: '只读核对展览场地，直接返回文字。' });
  const [a, b] = f.records.values();
  assert.equal(a.matterId, b.matterId);
  assert.ok(a.personalObjective && b.personalObjective);
  f.finish();
  const when = '展期在初夏。', where = '场地是北厅。';
  f.consume(a.sessionId);
  f.finish(a.sessionId, when);
  f.consume(b.sessionId);
  f.finish(b.sessionId, where);
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  async function inspect(taskId: string) {
    const result = await f.call('task_inspect', { taskId });
    assert.ok('deliveryBody' in result && result.deliveryBody);
    assert.ok(typeof result.deliveryBody === 'object' && 'version' in result.deliveryBody && typeof result.deliveryBody.version === 'string');
    return { result, version: result.deliveryBody.version };
  }
  const one = await inspect(a.id);
  await f.call('task_review', { taskId: a.id, runId: a.current, verdict: 'done', summary: '展期已核对。' });
  assert.equal(f.manager.personalFeedback(f.owner)?.reports.length, 0);
  const two = await inspect(b.id);
  const review: ObjectiveReview = {
    conclusion: '借展安排在初夏的北厅。', limitations: ['准确开幕日期待定。'], nextStep: '建议确认进场时间。',
    basis: [{ taskId: a.id, version: one.version, quote: when },
      { taskId: b.id, version: two.version, quote: where }],
  };
  const last = (objectiveReview?: ObjectiveReview) => f.call('task_review', {
    taskId: b.id, runId: b.current, verdict: 'done', summary: '场地已核对。', objectiveReview,
  });
  return { ...f, a, b, review, inspect, last, two, goal };
}

test('a single verified report survives a second reconciliation and a separate SQLite readback', async t => {
  const f = await checkedPair(t);
  assert.ok('objectiveContext' in f.two.result && f.two.result.objectiveContext);
  const objective = f.two.result.objectiveContext;
  assert.ok(typeof objective === 'object' && 'goal' in objective && objective.goal === f.goal);
  assert.ok(f.sent.filter(s => s.sid !== f.owner.id).every(c => !c.command.text.includes(f.goal)));
  await f.last(f.review);
  f.finish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  const feedback = f.manager.personalFeedback(f.owner)!;
  assert.equal(feedback.reports.length, 1);
  const report = feedback.reports[0];
  assert.equal(report.verification?.state, 'verified');
  assert.equal(report.verification?.conclusion, f.review.conclusion);
  assert.equal(report.verification?.evidence.length, 2);
  const messages = personalConversation([], feedback).messages;
  assert.equal(messages.length, 1);
  assert.ok(messages[0].text.includes(f.review.conclusion));
  assert.doesNotMatch(messages[0].text, /展期已核对|场地已核对|核对展期|核对地点/u);
  assert.equal(f.sent.filter(s => s.sid !== f.owner.id).length, 2);
  const db = new DatabaseSync(f.host.catalog.db.location()!, { readOnly: true });
  try {
    const rows = db.prepare('SELECT data FROM pi_personal_delivery_reports WHERE owner=? AND delegation=?')
      .all(f.owner.id, f.a.delegationId);
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(String(rows[0].data)).verification, report.verification);
  } finally {
    db.close();
  }
  f.manager.close();
  await f.host.close();
  const host = new PiHost(f.host.root, '', f.host.config, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  try {
    const manager = coordinator.manager;
    manager.setProjectAccess({ candidates: () => [], permitted: (id, path) => id === f.owner.id && path === f.workspace });
    manager.reconcileDeliveries();
    const restored = manager.personalFeedback(host.catalog.get(f.owner.id))!.reports;
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, report.id);
    assert.deepEqual(restored[0].verification, report.verification);
    manager.setProjectAccess({ candidates: () => [], permitted: () => false });
    assert.deepEqual(manager.personalFeedback(host.catalog.get(f.owner.id))!.reports, []);
  } finally {
    coordinator.close();
    await host.close();
  }
});

test('an omitted review does not pass as an accepted whole or schedule another worker', async t => {
  const f = await checkedPair(t);
  const result = await f.last();
  assert.ok('objectiveCheck' in result && result.objectiveCheck);
  assert.notEqual(f.b.status, 'done');
  f.manager.reconcileDeliveries();
  assert.equal(f.manager.personalFeedback(f.owner)?.reports.length, 0);
  assert.equal(f.sent.filter(s => s.sid !== f.owner.id).length, 2);
});

test('the host matches a source read to both answers and repairs only the contradicted one', async t => {
  const f = fixture(t);
  const original = '设备,库存\nA1,3\nA2,5\n';
  const file = 'devices.csv';
  writeFileSync(join(f.workspace, file), original);
  f.user('分别核对设备库存与盘点说明，读取 devices.csv 汇总数量，合成一句话，不写文件。');
  const topic = '设备盘点';
  await f.call('task_create', { topic, title: '汇总数量', goal: '读取 devices.csv，按库存列汇总。', noTerminal: true });
  await f.call('task_create', { topic, title: '核对说明', goal: '只读核对盘点说明的库存总量，返回文字。', noTerminal: true });
  const [a, b] = f.records.values();
  f.finish();
  f.consume(a.sessionId);
  const id = randomUUID(), hash = createHash('sha256').update(original).digest('hex');
  f.receive(a.sessionId, { type: 'message', message: {
    id, entryId: id, at: Date.now(), role: 'tool', tool: 'read', outcome: 'ok', hash, file,
    text: JSON.stringify({ path: file, size: Buffer.byteLength(original), offset: 0, content: original, sha256: hash }),
  } });
  f.finish(a.sessionId, '库存汇总8件。');
  f.consume(b.sessionId);
  f.finish(b.sessionId, '库存说明9件。');
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const inspect = (taskId: string) => f.call('task_inspect', { taskId }) as unknown as Promise<{
    deliveryBody: { version: string };
    objectiveContext: { required: boolean; tasks: { taskId: string; inputSources: { version: string }[] }[] };
  }>;
  const one = await inspect(a.id);
  const review = (task: typeof a, summary: string, objectiveReview?: ObjectiveReview) =>
    f.call('task_review', { taskId: task.id, runId: task.current, verdict: 'done', summary, objectiveReview });
  await review(a, '汇总已核对。');
  const two = await inspect(b.id);
  assert.equal(two.objectiveContext.required, true);
  const pin = two.objectiveContext.tasks.find(task => task.taskId === a.id)!.inputSources[0];
  assert.ok(pin?.version);
  const key = '设备库存总量';
  const evidence: ObjectiveReview = {
    conclusion: '盘点记录可核对的库存共8件。', limitations: ['其他记录只供保管人员复查。'],
    basis: [
      { taskId: a.id, version: pin.version, key, aggregate: { operation: 'sum', column: '库存' } },
      { taskId: a.id, version: one.deliveryBody.version, quote: '库存汇总8件。', key, value: '8' },
      { taskId: b.id, version: two.deliveryBody.version, quote: '库存说明9件。', key, value: '9' },
    ],
  };
  const first = a.current, second = b.current;
  await review(b, '说明已核对。', evidence);
  assert.equal(f.manager.personalFeedback(f.owner)?.reports.length, 0);
  assert.equal(a.current, first);
  assert.equal(a.runs.length, 1);
  assert.notEqual(b.current, second);
  assert.equal(b.runs.length, 2);
  assert.equal(f.sent.filter(s => s.sid === b.sessionId).length, 2);
  const correction = f.sent.filter(s => s.sid === b.sessionId).at(-1)!.command.text;
  assert.match(correction, /设备库存总量/u);
  assert.doesNotMatch(correction, /保管人员|A1,3|A2,5/u);
  assert.equal(readFileSync(join(f.workspace, file), 'utf8'), original);
  assert.equal(f.pending().length, 0);
  f.finish();
  f.consume(b.sessionId);
  f.finish(b.sessionId, '库存说明8件。');
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const corrected = await inspect(b.id);
  assert.notEqual(corrected.deliveryBody.version, two.deliveryBody.version);
  assert.equal(corrected.objectiveContext.required, true);
  evidence.basis[2] = { taskId: b.id, version: corrected.deliveryBody.version, quote: '库存说明8件。', key, value: '8' };
  await review(b, '修订说明已核对。', evidence);
  f.finish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  const reports = f.manager.personalFeedback(f.owner)!.reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].verification?.state, 'verified');
  assert.equal(reports[0].verification?.evidence.some(e => e.version === two.deliveryBody.version), false);
  assert.equal(reports[0].verification?.evidence.some(e => e.version === corrected.deliveryBody.version), true);
  assert.equal(a.runs.length, 1);
  assert.equal(b.runs.length, 2);
});

test('a genuine scope choice is a single pending Personal decision, not a successful report or an automatic rerun', async t => {
  const f = await checkedPair(t);
  f.review.issues = [{ kind: 'choice', detail: '临时借展是否放进公开说明，会影响本次展示范围。' }];
  const decision = await f.call('task_review', { taskId: f.b.id, runId: f.b.current, verdict: 'done',
    summary: '已核对场地。', objectiveReview: f.review,
    businessChoice: { options: ['仅正式展期', '加入临时借展'], recommended: 1, reason: '临时展品尚未到场。' } });
  assert.ok('waitingForOwner' in decision && decision.waitingForOwner);
  f.finish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  const pending = f.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].chatReply, 'answer');
  assert.equal(pending[0].recommendedChoiceId, 'option-1');
  assert.equal(f.manager.personalFeedback(f.owner)?.reports.length, 0);
  assert.equal(f.sent.filter(s => s.sid !== f.owner.id).length, 2);
  const response = '仅正式展期，临时借展不列入。';
  f.user(response, { matterId: f.b.matterId });
  await f.call('task_reply', { index: 1, quote: response });
  assert.equal(f.pending().length, 0);
  f.finish();
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const after = await f.inspect(f.b.id);
  assert.ok('objectiveContext' in after.result && JSON.stringify(after.result.objectiveContext).includes(response));
  delete f.review.issues;
  f.review.conclusion = '正式借展安排在初夏的北厅，临时借展另行说明。';
  await f.last(f.review);
  f.finish();
  f.manager.reconcileDeliveries();
  const reports = f.manager.personalFeedback(f.owner)!.reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].verification?.conclusion, f.review.conclusion);
  assert.equal(reports[0].verification?.state, 'verified');
  assert.equal(f.sent.filter(s => s.sid !== f.owner.id).length, 2);
});

test('the second missing review stops as partial without another execution or duplicate report', async t => {
  const f = await checkedPair(t);
  await f.last();
  await f.inspect(f.b.id);
  await f.last();
  f.finish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  const reports = f.manager.personalFeedback(f.owner)!.reports;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].verification?.state, 'incomplete');
  assert.equal(f.sent.filter(s => s.sid !== f.owner.id).length, 2);
});
