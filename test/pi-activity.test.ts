import assert from 'node:assert/strict';
import test from 'node:test';
import type { Task } from '../src/pi/shared';
import {
  personalChatProgress,
  taskActivity,
  taskPriority,
  groupTasksByMatter,
  matterMatchesSearch,
} from '../src/pi/renderer/assistant-desk';

function task(id: string, status: Task['status'], updated: number, patch: Partial<Task> = {}): Task {
  return {
    id,
    status,
    updated,
    title: id,
    topic: '事项 ' + id,
    matterId: 'matter-' + id,
    delegationId: 'delegation-' + id,
    sessionId: 'session-' + id,
    goal: '',
    workspace: '/test',
    summary: '',
    created: updated,
    pending: [],
    files: [],
    runs: [],
    takeover: false,
    ...patch,
  };
}
const ids = (tasks: Task[]) => tasks.map(({ id }) => id);

test('activity uses real statuses, manager-owned tasks and actionable-first ordering', () => {
  const tasks = [
    task('done', 'done', 12),
    task('waiting', 'waiting', 5),
    task('run', 'running', 20),
    task('review', 'review', 25),
    task('review-interrupted', 'review', 6, { reviewInterrupted: true }),
    task('interrupted', 'running', 15),
    task('failed', 'failed', 7),
    task('scheduled', 'scheduled', 14),
    task('paused', 'paused', 10),
    task('stopped', 'stopped', 13),
    task('cancelled', 'cancelled', 50),
    task('takeover', 'running', 60, { takeover: true }),
  ];
  const interrupted = new Set(['session-interrupted', 'session-done']);
  const { buckets, active, recent, summary } = taskActivity(tasks, interrupted);
  assert.deepEqual(ids(buckets.attention), ['interrupted', 'failed', 'review-interrupted', 'waiting']);
  assert.deepEqual(ids(buckets.running), ['run']);
  assert.deepEqual(ids(buckets.review), ['review']);
  assert.deepEqual(ids(buckets.done), ['done']);
  assert.deepEqual(ids(buckets.other), ['scheduled', 'stopped', 'paused']);
  assert.deepEqual(ids(active), ['interrupted', 'failed', 'review-interrupted', 'waiting', 'review', 'run']);
  assert.deepEqual(ids(recent), ['scheduled', 'stopped', 'done', 'paused']);
  assert.equal(summary, '4 项待处理 · 1 项执行中 · 1 项待核验 · 1 项已完成 · 3 项其他状态');
  assert.equal(taskPriority(tasks[0], interrupted), 3, '已结束任务不会因会话中断被重复列为待处理');
  assert.equal(tasks[0].id, 'done', 'no mutation of incoming snapshot');
});

test('recent results include all completed tasks in time order and update when active work finishes', () => {
  const items = Array.from({ length: 10 }, (_, i) => task('done-' + i, 'done', i + 1));
  const running = task('work', 'running', 11);
  const previous = taskActivity([...items, running], new Set());
  assert.equal(previous.summary, '1 项执行中 · 10 项已完成');
  assert.equal(previous.activeSummary, '1 项执行中');
  assert.equal(previous.recent.length, 10);
  assert.equal(previous.recent[0].id, 'done-9');
  const final = taskActivity([...items, { ...running, status: 'done', updated: 12 }], new Set());
  assert.equal(final.summary, '11 项已完成');
  assert.equal(final.active.length, 0);
  assert.equal(final.activeSummary, '');
  assert.equal(final.recent[0].id, 'work');
  assert.equal(taskActivity([], new Set()).summary, '');
});

test('task name finds its parent matter even when the task has already completed', () => {
  const groups = groupTasksByMatter([
    task('明细核验', 'done', 1, { matterId: 'a', topic: '项目汇总' }),
    task('项目排期', 'running', 2, { matterId: 'b', topic: '研发计划' }),
  ]);
  assert.deepEqual(
    groups.filter((matter) => matterMatchesSearch(matter, '明细核验')).map(({ id }) => id),
    ['a'],
  );
});

test('Personal chat never labels interrupted work or failed reviews as user decisions',()=>{
  const population = [task('build','failed',1),task('check','failed',2),task('approval','waiting',3)];
  assert.equal(personalChatProgress(taskActivity(population,new Set())), '');
  assert.equal(personalChatProgress(taskActivity([...population,task('repair','running',4)],new Set())), '1 项执行中');
});
