import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { readPortableGoal } from '../src/pi/companion-data-archive';
import { CompanionGoals } from '../src/pi/companion-goals';

const day = 86_400_000;
const start = Date.UTC(2027, 1, 1);
const owner = 'synthetic-owner';

function fixture(t: TestContext, followup?: 'once' | 'progress') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start;
  const goals = new CompanionGoals(db, () => at);
  const goal = goals.act(owner, { op: 'goalCreate', title: '练习', followup, cadenceDays: 2, deadline: at + day * 40 });
  const stop = (version: number, roundId?: string) =>
    goals.act(owner, { op: 'goalUpdate', id: goal.id, action: 'stopRound', version, roundId });
  return { goals, goal, stop, move: (ms: number) => { at = start + ms; } };
}

test('stop one review only, never accept a late result or reissue the skipped cycle', t => {
  const { goals, goal, stop, move } = fixture(t);
  assert.throws(() => stop(goal.version), /本轮跟进/);
  const first = goals.claim(owner, goal.id)!;
  const saved = goals.complete(owner, first, '第一轮成果')!;
  const initialResults = goals.get(owner, goal.id)!.results;
  move(5 * day);
  const second = goals.claim(owner, goal.id)!;
  assert.equal(goals.list(owner, true)[0].activeRound, second.id);
  assert.equal(goals.list(owner)[0].activeRound, undefined);
  assert.equal(goals.get(owner, goal.id)?.activeRound, undefined);
  assert.throws(() => stop(saved.version, first.id), /本轮跟进/);
  const next = stop(saved.version, second.id);
  assert.equal(next.state, 'active');
  assert.equal(next.due, start + 6 * day);
  assert.deepEqual(next.results, initialResults);
  assert.equal(next.scheduleLog?.at(-1)?.count, 2);
  assert.equal(goals.list(owner, true)[0].activeRound, undefined);
  assert.equal(goals.complete(owner, second, '迟到的成果'), undefined);
  assert.equal(goals.fail(owner, second), undefined);
  goals.settle(owner, second);
  assert.deepEqual(goals.due(owner), []);
  move(6 * day);
  const third = goals.claim(owner, goal.id)!;
  assert.throws(() => stop(next.version, second.id), /本轮跟进/);
  assert.equal(goals.complete(owner, third, '新结果')!.results.length, 2);
});

test('stopping an unscheduled replan preserves the next scheduled date and the reported progress', t => {
  const { goals, goal, stop, move } = fixture(t);
  const initial = goals.complete(owner, goals.claim(owner, goal.id)!, '已备材料')!;
  move(day);
  const update = goals.act(owner, {
    op: 'goalUpdate', id: goal.id, version: initial.version, action: 'progress', progress: '已采样',
  });
  const replan = goals.claim(owner, goal.id)!;
  const after = stop(update.version, replan.id);
  goals.settle(owner, replan);
  assert.equal(after.due, initial.due);
  assert.equal(after.progress, '已采样');
  assert.equal(after.scheduleLog, undefined);
  assert.deepEqual(goals.due(owner), []);
  move(2 * day);
  assert.ok(goals.claim(owner, goal.id));
});

test('a paused or expired round cannot be stopped again or used to extend its authority', t => {
  const { goals, goal, stop, move } = fixture(t);
  const first = goals.claim(owner, goal.id)!;
  move(6 * 60_000);
  assert.equal(goals.list(owner,true)[0].activeRound, undefined);
  assert.throws(() => stop(goal.version, first.id), /本轮跟进/);
  const paused = goals.act(owner, { op: 'goalUpdate', id: goal.id, action: 'pause', version: goal.version });
  assert.throws(() => stop(paused.version, first.id), /本轮跟进/);
  assert.equal(goals.get(owner, goal.id)?.state, 'paused');
});

test('a single review stops after delivery and never marks personal progress complete', t => {
  const { goals, goal, move } = fixture(t, 'once');
  const first = goals.claim(owner, goal.id)!;
  const delivered = goals.complete(owner, first, '提交一份材料')!;
  assert.equal(delivered.state, 'paused');
  assert.equal(delivered.progress, '');
  assert.equal(delivered.results.length, 1);
  move(day * 8);
  assert.equal(goals.claim(owner, goal.id), undefined);
  const updated = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'progress', version:delivered.version, progress:'复习了第一节' });
  assert.equal(goals.claim(owner, goal.id), undefined);
  const resumed = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'resume', version:updated.version });
  const second = goals.claim(owner, goal.id)!;
  const stopped = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'stopRound', roundId:second.id, version:resumed.version });
  assert.equal(stopped.state, 'paused');
  goals.settle(owner, second);
  assert.equal(goals.claim(owner, goal.id), undefined);
  assert.equal(stopped.results.length, 1);
});

test('conditional review waits for new user progress, never fires from the calendar, paused history or duplicate updates', t => {
  const { goals, goal, move } = fixture(t, 'progress');
  const claim = () => goals.claim(owner, goal.id);
  move(day * 8);
  assert.equal(claim(), undefined);
  const changed = goals.act(owner, {op:'goalUpdate', id:goal.id, action:'change', version:goal.version, title:'新练习'});
  assert.equal(claim(), undefined);
  const first = goals.act(owner, {op:'goalUpdate', id:goal.id, action:'progress', progress:'第一节', version:changed.version});
  const run = claim()!;
  assert.ok(run);
  assert.throws(() => goals.act(owner, { op:'goalUpdate', id:goal.id, action:'progress', progress:' 第一节 ', version:first.version }), /已记录/);
  assert.ok(goals.isCurrent(owner, run));
  const completed = goals.complete(owner, run, '提供复习提纲')!;
  move(day * 25);
  assert.equal(claim(), undefined);
  const paused = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'pause', version:completed.version });
  const additional = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'progress', progress:'第二节', version:paused.version });
  assert.equal(claim(), undefined);
  const resumed = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'resume', version:additional.version });
  const next = claim()!;
  assert.ok(next.task.includes('第二节'));
  const stopped = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'stopRound', roundId:next.id, version:resumed.version });
  goals.settle(owner, next);
  assert.equal(claim(), undefined);
  const periodic = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'change', followup:'periodic', version:stopped.version });
  const final = claim()!;
  assert.ok(final);
  const switched = goals.act(owner, { op:'goalUpdate', id:goal.id, action:'change', followup:'progress', version:periodic.version });
  goals.settle(owner, final);
  assert.equal(claim(), undefined);
  assert.equal(switched.results.length, 1);
});

test('portable goals retain the selected followup, reject unknown modes and never replay old progress on restore', t => {
  const { goals, goal } = fixture(t, 'progress');
  const portable = readPortableGoal(goal, value => value);
  assert.equal(portable.followup, 'progress');
  assert.throws(() => readPortableGoal({...goal, followup:'daily'}, value => value));
  assert.throws(() => goals.act(owner, {op:'goalCreate', title:'无效', cadenceDays:1, followup:'wrong' as 'once'}));
  assert.ok(goals.restore('backup', portable));
  const restored = goals.list('backup')[0];
  assert.equal(restored.state, 'paused');
  const resumed = goals.act('backup', { op:'goalUpdate', id:goal.id, action:'resume', version:restored.version });
  assert.equal(resumed.followup, 'progress');
  assert.equal(goals.claim('backup', goal.id), undefined);
});
