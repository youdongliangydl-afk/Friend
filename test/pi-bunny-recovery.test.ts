import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session, Task } from '../src/pi/shared';
import {
  recoveryOperationAllowed,
  taskActivity,
  taskRecovery,
  taskSummary,
} from '../src/pi/renderer/assistant-desk';

const task: Task = {
  id: 'task',
  matterId: 'matter',
  delegationId: 'delegation',
  topic: 'matter',
  title: 'task',
  goal: 'goal',
  sessionId: 'session',
  workspace: '/fixture',
  status: 'failed',
  summary: '失败',
  created: 1,
  updated: 2,
  takeover: false,
  pending: [],
  files: [],
  runs: [],
};
const session: Session = {
  id: 'session',
  taskId: 'task',
  kind: 'task',
  title: 'task',
  workspace: '/fixture',
  model: 'fixture',
  created: 1,
  updated: 2,
  status: 'failed',
  permission: 'ask',
  pinned: false,
  archived: false,
};

test('failure, missed schedule, and stopped execution use same-task recovery only when action is safe', () => {
  assert.equal(taskRecovery(task, session)?.operation, 'retry');
  assert.equal(taskRecovery({ ...task, status: 'missed', schedule: '每天' }, session)?.operation, 'retry');
  assert.equal(
    taskRecovery({ ...task, status: 'stopped' }, { ...session, status: 'interrupted' })?.operation,
    'retry',
  );
  assert.equal(
    taskRecovery({ ...task, status: 'stopped', needsVerification: true }, session)?.operation,
    undefined,
  );
  assert.equal(
    taskRecovery({ ...task, status: 'stopped', summary: '待核实消息已全部处理' }, session)?.operation,
    'retry',
  );
  for (const separator of [' ', ': ']) {
    assert.equal(
      taskSummary({ ...task, summary: '400' + separator + '{"message":"文件已保留。"}' }),
      '文件已保留。',
    );
  }
  assert.equal(taskRecovery({ ...task, takeover: true }, session), undefined);
  assert.equal(taskRecovery(task, { ...session, status: 'running' }), undefined);
  assert.equal(recoveryOperationAllowed(task, { ...session, taskId: 'other' }, 'retry'), false);
});

test('interrupted review resumes review while quota waits cannot start workers or reviews again', () => {
  const review: Task = { ...task, status: 'review', reviewInterrupted: true };
  const source: Session = { ...session, status: 'idle' };
  assert.equal(taskRecovery(review, source)?.operation, 'reviewAgain');
  assert.equal(recoveryOperationAllowed(review, source, 'reviewAgain'), true);
  assert.equal(recoveryOperationAllowed(review, source, 'retry'), false);
  const waiting = { ...task, status: 'running' as const };
  for (const state of ['waiting', 'confirm', 'blocked'] as const) {
    const quota: Session = { ...source, quota: { state, resetAt: 2000, queuedAt: 1000 } };
    assert.equal(taskRecovery(waiting, quota)?.operation, 'quotaCancel');
    assert.equal(recoveryOperationAllowed(waiting, quota, 'quotaCancel'), true);
    assert.equal(recoveryOperationAllowed(task, quota, 'retry'), false);
    assert.equal(recoveryOperationAllowed(review, quota, 'reviewAgain'), false);
  }
  assert.deepEqual(taskActivity([waiting], new Set(), new Set(['session'])).buckets.attention, [waiting]);
});
