import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { Goal, GoalCommand } from '../src/pi/companion-contract';
import { CompanionGoals } from '../src/pi/companion-goals';

const OWNER = 'personal-owner';
const OTHER = 'another-owner';
const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1, 12);
const createCommand = {
  op: 'goalCreate',
  title: '在三个月内找到新工作',
  cadenceDays: 7,
  deadline: START + 90 * DAY,
  stages: ['岗位评估', '准备面试'],
} as const;

function create(goals: CompanionGoals, patch: Partial<Extract<GoalCommand, { op: 'goalCreate' }>> = {}) {
  return goals.act(OWNER, { ...createCommand, stages: [...createCommand.stages], ...patch });
}

function update(goals: CompanionGoals, goal: Goal, action: Extract<GoalCommand, { op: 'goalUpdate' }>['action'],
  patch: Partial<Extract<GoalCommand, { op: 'goalUpdate' }>> = {}) {
  return goals.act(OWNER, { op: 'goalUpdate', id: goal.id, version: goal.version, action, ...patch });
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = START;
  const now = () => at;
  return { goals: new CompanionGoals(db, now), db, now, setTime: (time: number) => { at = time; } };
}

test('creation receipts and durable leases are scoped to one owner', (t) => {
  const { goals, db, now } = fixture(t);
  const cmd = { ...createCommand, stages: [...createCommand.stages] };
  const goal = goals.act(OWNER, cmd, 'confirmed-message');
  assert.equal(goals.act(OWNER, cmd, 'confirmed-message').id, goal.id);
  assert.notEqual(goals.act(OTHER, cmd, 'confirmed-message').id, goal.id);
  assert.equal(goals.list(OWNER).length, 1);
  assert.equal(goals.get(OTHER, goal.id), undefined);
  assert.throws(() => goals.act(OTHER, { op: 'goalUpdate', action: 'pause', id: goal.id, version: goal.version }), /找不到/);
  assert.equal(goals.claim(OTHER, goal.id), undefined);
  assert.deepEqual(goals.due(OWNER).map(item => item.id), [goal.id]);

  const claim = goals.claim(OWNER, goal.id);
  assert.ok(claim);
  assert.match(claim.task, /岗位评估/);
  const anotherService = new CompanionGoals(db, now);
  assert.equal(anotherService.claim(OWNER, goal.id), undefined);
  assert.equal(anotherService.isCurrent(OWNER, claim), true);
  assert.equal(anotherService.isCurrent(OTHER, claim), false);
  assert.equal(goals.complete(OTHER, claim, '越权成果'), undefined);
  const result = anotherService.complete(OWNER, claim, '候选岗位要求清单', { title: '岗位对照', sessionId: 'private-run', version: 2 });
  assert.ok(result);
  assert.equal(result.results[0].title, '岗位对照');
  assert.equal(result.results[0].evidence?.sessionId, 'private-run');
  assert.equal(result.results[0].evidence?.version, 2);
  assert.equal(result.results[0].evidence?.goalVersion, goal.version);
  assert.equal(result.results[0].stageId, goal.stages[0].id);
  assert.equal(result.progress, '');
  assert.equal(result.stages[0].done, false);
  assert.equal(result.due, START + 7 * DAY);
  assert.equal(goals.complete(OWNER, claim, '相同回执'), undefined);
  assert.equal(goals.fail(OWNER, claim), undefined);
  assert.equal(goals.list(OWNER)[0].results.length, 1);
  assert.deepEqual(goals.due(OWNER), []);
});

test('an owner progress report invalidates a stale review and a plan cannot complete user work', (t) => {
  const { goals } = fixture(t);
  const goal = create(goals);
  const claim = goals.claim(OWNER, goal.id)!;
  const first = goal.stages[0];
  const second = goal.stages[1];
  const completedStage = update(goals, goal, 'complete', { stageId: first.id, progress: '我已核对 3 个岗位。' });
  assert.equal(completedStage.state, 'active');
  assert.equal(completedStage.stages[0].done, true);
  assert.equal(goals.isCurrent(OWNER, claim), false);
  assert.equal(goals.complete(OWNER, claim, '过时的结果'), undefined);
  assert.equal(goals.claim(OWNER, goal.id), undefined);
  goals.settle(OWNER, claim);

  const progress = update(goals, completedStage, 'progress', { stageId: second.id, progress: '我练习了第 1 题，评测部分还卡住。' });
  const revised = goals.claim(OWNER, goal.id)!;
  assert.match(revised.task, /评测部分还卡住/);
  const review = {
    title: '评测练习与参考答案',
    body: '先解释指标，再给一个例子。',
    progress: '用户全部完成了',
    deadline: START + 120 * DAY,
    next: '做一次评测专项练习。',
    plan: {
      reason: '你报告评测部分卡住。',
      stages: [
        { id: first.id, title: '不应覆盖的完成阶段', tasks: ['不应替换'] },
        { id: second.id, title: '准备面试与评测', tasks: ['专项练习', '整理项目案例'], done: true },
        { title: '模拟面试', tasks: ['准备提问清单'] },
      ],
    },
  };
  const result = goals.complete(OWNER, revised, `\`\`\`json\n${JSON.stringify(review)}\n\`\`\``)!;
  assert.equal(result.title, goal.title);
  assert.equal(result.deadline, goal.deadline);
  assert.equal(result.progress, progress.progress);
  assert.equal(result.progressLog?.length, 2);
  assert.equal(result.progressLog?.[1].stageId, second.id);
  assert.deepEqual(result.stages[0], { ...first, done: true });
  assert.deepEqual(result.stages[1], { id: second.id, title: '准备面试与评测', tasks: ['专项练习', '整理项目案例'], done: false });
  assert.equal(result.stages[2].title, '模拟面试');
  assert.equal(result.next, review.next);
  assert.match(result.planChanges?.[0].summary ?? '', /新增 模拟面试/);
  assert.match(result.lastNote ?? '', /评测部分卡住/);
  assert.equal(result.results[0].body, review.body);
  assert.equal(result.results[0].evidence?.stageTitle, second.title);
  assert.equal(result.state, 'active');

  assert.throws(() => update(goals, progress, 'change', { title: '过期的确认' }), /已更新/);
  const finished = update(goals, result, 'complete', { progress: '我已接受录用通知。' });
  assert.equal(finished.state, 'completed');
  assert.equal(finished.progressLog?.at(-1)?.text, '我已接受录用通知。');
  assert.equal(finished.stages[1].done, false);
  assert.equal(finished.results.length, 1);
  assert.throws(() => update(goals, finished, 'resume'), /已结束/);
});

test('plan derivation can create the first stages and ignores invalid stage references', (t) => {
  const { goals } = fixture(t);
  const goal = create(goals, { stages: [] });
  assert.deepEqual(goal.stages, []);
  const first = goals.claim(OWNER, goal.id)!;
  const filled = goals.complete(OWNER, first, JSON.stringify({
    body: '已整理能力对照表。',
    plan: { reason: '先确认岗位再准备案例。', stages: [
      { title: '核对岗位与能力', tasks: ['列出候选岗位'] },
      { title: '完善案例', tasks: ['挑选一个项目'] },
    ] },
  }));
  assert.ok(filled);
  assert.equal(filled.stages.length, 2);
  assert.equal(filled.next, '列出候选岗位');
  const progressed = update(goals, filled, 'progress', { progress: '已找到两条岗位。' });
  const second = goals.claim(OWNER, goal.id)!;
  const result = goals.complete(OWNER, second, JSON.stringify({
    body: '核对两条岗位的共同要求。',
    plan: { reason: '无效调整', stages: [{ id: 'not-your-stage', title: '别的阶段', tasks: ['测试'] }] },
  }));
  assert.ok(result);
  assert.equal(result.due, progressed.due);
  assert.deepEqual(result.stages, progressed.stages);
  assert.deepEqual(result.planChanges, progressed.planChanges);
});

test('large plans fit within the worker input bound and compacted stages keep their tasks', (t) => {
  const { goals } = fixture(t);
  const goal = create(goals, { stages: [] });
  const stages = Array.from({ length: 12 }, (_, i) => ({
    title: `阶段 ${i + 1}`,
    tasks: Array.from({ length: 12 }, (_, j) => `第 ${j + 1} 项。` + '已安排的详细步骤'.repeat(30)),
  }));
  const first = goals.claim(OWNER, goal.id)!;
  const planned = goals.complete(OWNER, first, JSON.stringify({ body: '具体计划', plan: { reason: '拆出阶段', stages } }))!;
  assert.equal(planned.stages.length, 12);
  const reported = update(goals, planned, 'progress', { progress: '进展'.repeat(1900) });
  const second = goals.claim(OWNER, goal.id)!;
  assert.ok(second.task.length <= 32_000);
  assert.match(second.task, /"taskCount":12/);
  const renumbered = goals.complete(OWNER, second, JSON.stringify({
    body: '把需要更多练习的一步提前。',
    plan: { reason: '你已报告这一步的进展。', stages: [...reported.stages].reverse().map(({ id, title }) => ({ id, title })) },
  }));
  assert.ok(renumbered);
  assert.deepEqual(renumbered.stages, [...reported.stages].reverse());
  assert.equal(renumbered.planChanges?.at(-1)?.summary, '调整阶段顺序');
});

test('pausing across multiple cadence dates merges timely work once and keeps the schedule anchored', (t) => {
  const { goals, setTime } = fixture(t);
  const goal = create(goals);
  const first = goals.claim(OWNER, goal.id)!;
  const initial = goals.complete(OWNER, first, '首份材料')!;
  const paused = update(goals, initial, 'pause');
  setTime(START + 22 * DAY);
  assert.deepEqual(goals.tick(OWNER), []);
  assert.deepEqual(goals.due(OWNER), []);
  const resumed = update(goals, paused, 'resume');
  assert.equal(resumed.due, initial.due);
  const catchUp = goals.claim(OWNER, goal.id)!;
  assert.match(catchUp.task, /"scheduledPeriods":3/);
  assert.equal(goals.claim(OWNER, goal.id), undefined);
  const recovered = goals.complete(OWNER, catchUp, '# 当前仍有用的准备\n\n一份更新')!;
  assert.equal(recovered.due, START + 28 * DAY);
  assert.equal(recovered.scheduleLog?.length, 1);
  assert.equal(recovered.scheduleLog?.[0].kind, 'coalesced');
  assert.equal(recovered.scheduleLog?.[0].count, 3);
  assert.equal(recovered.scheduleLog?.[0].from, START + 7 * DAY);
  assert.equal(recovered.scheduleLog?.[0].through, START + 21 * DAY);
  assert.equal(goals.complete(OWNER, catchUp, '重复提交'), undefined);

  setTime(START + 29 * DAY);
  const running = goals.claim(OWNER, goal.id)!;
  const cancelled = update(goals, recovered, 'cancel');
  assert.equal(goals.isCurrent(OWNER, running), false);
  assert.equal(goals.complete(OWNER, running, '迟到成果'), undefined);
  assert.equal(goals.fail(OWNER, running), undefined);
  goals.settle(OWNER, running);
  assert.equal(cancelled.results.length, 2);
  assert.equal(goals.get(OWNER, goal.id)?.state, 'cancelled');
  assert.deepEqual(goals.due(OWNER), []);
});

test('past deadlines skip expired work, block an in-flight result and emit one durable notice identity', (t) => {
  const { goals, setTime } = fixture(t);
  const goal = create(goals, { cadenceDays: 1, deadline: START + 3 * DAY });
  setTime(START + 3 * DAY - 1000);
  const claim = goals.claim(OWNER, goal.id)!;
  assert.ok(claim);
  setTime(START + 3 * DAY);
  assert.equal(goals.isCurrent(OWNER, claim), false);
  assert.equal(goals.complete(OWNER, claim, '过期的结果'), undefined);
  const notices = goals.tick(OWNER);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].priority, 'important');
  assert.equal(notices[0].target, goal.id);
  assert.deepEqual(goals.tick(OWNER), notices);
  assert.deepEqual(goals.tick(OTHER), []);
  const expired = goals.get(OWNER, goal.id)!;
  assert.equal(expired.state, 'paused');
  assert.equal(expired.scheduleLog?.[0].kind, 'skipped');
  assert.equal(expired.scheduleLog?.[0].count, 3);
  assert.deepEqual(expired.results, []);
  assert.throws(() => update(goals, expired, 'resume'), /超过截止时间/);
  goals.settle(OWNER, claim);
  const extended = update(goals, expired, 'change', { deadline: START + 6 * DAY });
  assert.equal(extended.state, 'paused');
  assert.equal(extended.deadline, START + 6 * DAY);
  const active = update(goals, extended, 'resume');
  assert.equal(active.state, 'active');
  assert.deepEqual(goals.tick(OWNER), []);
  assert.ok(goals.claim(OWNER, goal.id));
});

test('resuming after a deadline lapsed during pause records skipped reviews without dispatch', (t) => {
  const { goals, setTime } = fixture(t);
  const goal = create(goals, { cadenceDays: 1, deadline: START + 2 * DAY });
  const paused = update(goals, goal, 'pause');
  setTime(START + 3 * DAY);
  assert.deepEqual(goals.tick(OWNER), []);
  const expired = update(goals, paused, 'resume');
  assert.equal(expired.state, 'paused');
  assert.equal(expired.scheduleLog?.[0].count, 2);
  assert.equal(expired.scheduleLog?.[0].kind, 'skipped');
  assert.deepEqual(goals.due(OWNER), []);
  assert.equal(goals.tick(OWNER).length, 1);
  assert.throws(() => update(goals, expired, 'resume'), /超过截止时间/);
});

test('restart waits out a persisted lease and bounds safe retries', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'friend-goals-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'data.db');
  let at = START;
  const db = new DatabaseSync(file);
  const before = new CompanionGoals(db, () => at);
  const goal = create(before);
  const claim = before.claim(OWNER, goal.id)!;
  db.close();

  const reopened = new DatabaseSync(file);
  t.after(() => reopened.close());
  const after = new CompanionGoals(reopened, () => at);
  assert.equal(after.get(OWNER, goal.id)?.created, START);
  assert.equal(after.claim(OWNER, goal.id), undefined);
  at = claim.expiresAt;
  assert.equal(after.complete(OWNER, claim, '旧客户端的回执'), undefined);
  assert.deepEqual(after.tick(OWNER), []);
  assert.equal(after.claim(OWNER, goal.id), undefined);
  at += 60_000;
  const second = after.claim(OWNER, goal.id)!;
  assert.notEqual(second.id, claim.id);
  const failed = after.fail(OWNER, second, { kind: 'retryable', reason: '网络暂不可用。' });
  assert.ok(failed);
  assert.equal(after.fail(OWNER, second), undefined);
  assert.match(failed.lastNote ?? '', /重试/);
  at += 5 * 60_000;
  const third = after.claim(OWNER, goal.id)!;
  assert.ok(third);
  const blocked = after.fail(OWNER, third)!;
  assert.equal(blocked.state, 'paused');
  assert.match(blocked.lastNote ?? '', /主对话/);
  assert.equal(after.tick(OWNER).length, 1);
  assert.equal(after.claim(OWNER, goal.id), undefined);
  const resumed = update(after, blocked, 'resume');
  assert.ok(after.claim(OWNER, resumed.id));
});

test('unknown results are held for review and the ambiguous cycle is never rerun', (t) => {
  const { goals } = fixture(t);
  const goal = create(goals);
  const claim = goals.claim(OWNER, goal.id)!;
  const waiting = goals.fail(OWNER, claim, { kind: 'unknown' })!;
  assert.equal(waiting.state, 'paused');
  assert.match(waiting.lastNote ?? '', /结果待核对/);
  assert.equal(waiting.scheduleLog?.[0].kind, 'skipped');
  assert.equal(waiting.due, START + 7 * DAY);
  assert.equal(goals.complete(OWNER, claim, '未经核对的结果'), undefined);
  const resumed = update(goals, waiting, 'resume');
  assert.equal(resumed.state, 'active');
  assert.deepEqual(goals.due(OWNER), []);
});

test('delete waits for in-flight settlement and restored snapshots require explicit resumption', (t) => {
  const { goals, setTime } = fixture(t);
  const goal = create(goals);
  const claim = goals.claim(OWNER, goal.id)!;
  assert.equal(goals.hasClaim(OWNER, goal.id), true);
  assert.equal(goals.remove(OWNER, goal.id), false);
  const paused = update(goals, goal, 'pause');
  assert.equal(goals.remove(OWNER, goal.id), false);
  goals.settle(OWNER, claim);
  assert.equal(goals.remove(OWNER, goal.id), true);
  assert.equal(goals.complete(OWNER, claim, '已删除的目标成果'), undefined);

  setTime(START + DAY);
  assert.equal(goals.restore(OWNER, { ...paused, state: 'active' }), true);
  assert.equal(goals.restore(OWNER, goal), false);
  const restored = goals.get(OWNER, goal.id)!;
  assert.equal(restored.created, START);
  assert.equal(restored.state, 'paused');
  assert.equal(goals.hasClaim(OWNER, restored.id), false);
  assert.deepEqual(goals.due(OWNER), []);
  update(goals, restored, 'resume');
  const newClaim = goals.claim(OWNER, restored.id)!;
  assert.ok(newClaim);
  assert.notEqual(newClaim.id, claim.id);
  assert.equal(goals.isCurrent(OWNER, claim), false);
  goals.clear(OTHER);
  assert.equal(goals.isCurrent(OWNER, newClaim), true);
  goals.clear(OWNER);
  assert.equal(goals.isCurrent(OWNER, newClaim), false);
  assert.deepEqual(goals.list(OWNER), []);
});
