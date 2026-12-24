import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GoalProgress,
  goalCheckpointContext,
  goalCheckpointSummary,
  goalFacts,
  type GoalCheckpoint,
} from '../src/pi/goal-progress';
import { SessionGoals } from '../src/pi/session-goal';
import type { HostExtension, PiHost } from '../src/pi/host';
import type { StoredSession } from '../src/pi/catalog';
import type { Message, SessionGoal } from '../src/pi/shared';

function goalWith(extra: Partial<SessionGoal> = {}): SessionGoal {
  return {
    version: 'g1',
    objective: '完成交付',
    status: 'paused',
    attempts: 0,
    updated: 1,
    ...extra,
  };
}

function message(role: Message['role'], fields: Partial<Message>): Message {
  return { id: fields.entryId ?? 'm', role, text: '', at: 1, ...fields };
}

function readMessage(entryId: string, offset: number, length: number): Message {
  return message('tool', {
    entryId,
    callId: 'call-' + entryId,
    tool: 'read',
    outcome: 'ok',
    file: 'src/a.ts',
    hash: 'hash-a',
    text: JSON.stringify({ offset, content: 'x'.repeat(length) }),
  });
}

function writeMessage(entryId: string, fields: Partial<Message> = {}): Message {
  return message('tool', {
    entryId,
    callId: 'call-' + entryId,
    tool: 'write',
    outcome: 'ok',
    file: 'src/a.ts',
    applied: true,
    beforeHash: 'before',
    afterHash: 'after',
    ...fields,
  });
}

test('recovery context and summary cover claimed, unclaimed, waiting, failed and unverified work', () => {
  const checkpoint: GoalCheckpoint = {
    subtasks: [
      { id: 'c1', status: 'claimed', entryId: 'e1' },
      { id: 'u1', status: 'unclaimed' },
      { id: 'w1', status: 'waiting_user' },
      { id: 'f1', status: 'failed' },
      { id: 'd1', status: 'completed', entryId: 'e2' },
    ],
    subtaskTotal: 5,
    subtaskDone: 1,
    issues: [
      { kind: 'unknown_write', text: 'write src/a.ts' },
      { kind: 'pending', text: 'question · ask_user · 继续吗' },
      { kind: 'obstacle', text: '工具操作被拒绝或取消，请核对后继续。' },
    ],
    recent: [{ entryId: 'r1', tool: 'write', file: 'src/a.ts' }],
  };
  const goal = goalWith({ checkpoint: checkpoint as unknown as SessionGoal['checkpoint'] });

  const context = goalCheckpointContext(goal);
  assert.ok(context.length < 8000);
  assert.match(context, /"status":"claimed"/);
  assert.match(context, /"status":"unclaimed"/);
  assert.match(context, /"status":"waiting_user"/);
  assert.match(context, /已领取或运行中的子任务不得重新派发/);
  assert.match(context, /未领取的子任务先核对/);
  assert.match(context, /待用户回答的问题或子任务必须等待用户确认/);
  assert.match(context, /工具失败或写入结果无证据/);
  assert.match(context, /禁止直接重派或重复写入/);
  assert.match(context, /已核实的写入不得重复提交/);

  const summary = goalCheckpointSummary(goal);
  assert.match(summary, /子任务 1\/5 已完成。/);
  assert.match(summary, /已领取 1 项/);
  assert.match(summary, /未领取 1 项/);
  assert.match(summary, /待用户回答 2 项/);
  assert.match(summary, /失败 1 项/);
  assert.match(summary, /写入结果无证据或未核实 1 项/);
  assert.match(summary, /工具失败或中断 1 项/);
  assert.match(summary, /待处理问题 3 项。/);
});

test('goalFacts only accepts applied writes with hash evidence and complete read pages', () => {
  assert.equal(goalFacts(writeMessage('w1')).length, 1);
  assert.deepEqual(goalFacts(writeMessage('w2', { applied: false })), []);
  assert.deepEqual(goalFacts(writeMessage('w3', { afterHash: 'before' })), []);
  assert.deepEqual(goalFacts(writeMessage('w4', { afterHash: undefined })), []);
  assert.deepEqual(goalFacts(writeMessage('w5', { outcome: 'error', error: true })), []);
  assert.deepEqual(goalFacts(writeMessage('w6', { priorWorkspace: true })), []);

  const full = goalFacts(readMessage('r1', 0, 8192));
  const partial = goalFacts(readMessage('r2', 0, 4096));
  assert.equal(full.length, 2);
  assert.equal(partial.length, 1);
  assert.ok(full.includes(partial[0]));
});

test('GoalProgress treats subset and repeated results as unchanged, but lets evidenced recovery continue', () => {
  const progress = new GoalProgress();
  assert.equal(progress.observe(readMessage('r1', 0, 8192)), undefined);
  // A subset of already verified pages is not new evidence.
  assert.equal(progress.observe(readMessage('r2', 0, 4096)), undefined);
  assert.equal(progress.observe(readMessage('r3', 0, 4096)), undefined);
  assert.equal(progress.observe(readMessage('r4', 0, 4096)), true);
  assert.match(progress.reason ?? '', /相同工具结果已连续重复三次/);

  // A failed or evidence-less write does not renew progress and cannot reset the stall counter.
  const recovery = new GoalProgress();
  for (let i = 0; i < 11; i++)
    recovery.observe(writeMessage('bad-' + i, { applied: false, text: 'noise-' + i }));
  assert.equal(recovery.reason, undefined);
  assert.equal(recovery.observe(writeMessage('ok-1')), undefined);
  for (let i = 0; i < 11; i++)
    assert.equal(
      recovery.observe(
        message('tool', { entryId: 'noop-' + i, tool: 'update_plan', outcome: 'ok', text: 'step-' + i }),
      ),
      undefined,
    );
  assert.equal(
    recovery.observe(
      message('tool', { entryId: 'noop-last', tool: 'update_plan', outcome: 'ok', text: 'step-last' }),
    ),
    true,
  );

  // Verified recovery clears an earlier unknown-result reason.
  const unknown = new GoalProgress();
  assert.equal(
    unknown.observe(message('tool', { entryId: 'u1', tool: 'write', outcome: 'unknown', file: 'src/a.ts' })),
    true,
  );
  assert.match(unknown.reason ?? '', /未核实/);
  assert.equal(unknown.observe(writeMessage('w-ok')), undefined);
  assert.equal(unknown.reason, undefined);
});

test('ordinary goal does not auto-continue on tool calls or the same result repeated', () => {
  const continued: SessionGoal[] = [];
  const s = {
    id: 's1',
    kind: 'chat',
    title: '会话',
    workspace: '/workspace',
    created: 1,
    updated: 1,
    model: 'model',
    permission: 'auto',
    pinned: false,
    archived: false,
    status: 'running',
    workMode: 'goal',
    goal: goalWith({ status: 'active', attempts: 0 }),
  } as unknown as StoredSession;
  const host = {
    extension: {} as HostExtension,
    catalog: {
      get: (id: string) => {
        if (id !== s.id) throw Error('unknown session');
        return s;
      },
      save: () => {},
      unresolved: () => [],
      queue: () => [],
      sessions: new Map([[s.id, s]]),
      db: { prepare: () => ({ all: () => [] }) },
    },
    pending: () => [],
    changed: () => {},
    continueGoal: (_session: StoredSession, goal: SessionGoal) => {
      continued.push(goal);
      s.goal = goal;
    },
  } as unknown as PiHost;
  const goals = new SessionGoals(host, () => false);
  const runRound = (messages: Message[]) => {
    s.status = 'running';
    goals.event(s, 'started');
    for (const item of messages) goals.event(s, 'message', item);
    s.status = 'idle';
    goals.event(s, 'settled');
  };
  const pass = (entryId: string) =>
    message('tool', {
      entryId,
      callId: 'call-' + entryId,
      tool: 'run_tests',
      outcome: 'ok',
      text: 'ok',
    });

  runRound([pass('t1')]);
  assert.equal(continued.length, 1);
  runRound([pass('t2')]);
  assert.equal(continued.length, 2);
  runRound([pass('t3')]);
  assert.equal(continued.length, 3);
  runRound([pass('t4')]);
  assert.equal(continued.length, 3);
  assert.equal(s.goal!.status, 'paused');
  assert.match(s.goal!.reason ?? '', /连续 3 轮没有新增可核验的工具结果/);

  // Tool calls without observable facts (evidence-less writes) also stall out.
  s.goal = goalWith({ status: 'active', attempts: 0 });
  const rounds = continued.length;
  runRound([writeMessage('w1', { applied: false })]);
  runRound([writeMessage('w2', { applied: false })]);
  runRound([writeMessage('w3', { applied: false })]);
  runRound([writeMessage('w4', { applied: false })]);
  assert.equal(continued.length, rounds + 2);
  assert.equal(s.goal!.status, 'paused');
  assert.match(s.goal!.reason ?? '', /连续 3 轮没有新增可核验的工具结果/);
});
