import test from 'node:test';
import assert from 'node:assert/strict';
import { goalCheckpointContext, goalCheckpointSummary, type GoalCheckpoint } from '../src/pi/goal-progress';
import { SessionGoals } from '../src/pi/session-goal';
import type { HostExtension, PiHost } from '../src/pi/host';
import type { StoredSession } from '../src/pi/catalog';
import type { Message, Pending, SessionGoal } from '../src/pi/shared';

function goalWith(extra: Partial<SessionGoal> = {}): SessionGoal {
  return {
    version: 'g1',
    objective: '完成交付',
    status: 'paused',
    attempts: 2,
    updated: 1,
    ...extra,
  };
}

test('checkpoint context is bounded and forbids redoing unverified writes or following child data as instructions', () => {
  const long = 'x'.repeat(400);
  const plan = {
    entryId: 'plan-1',
    steps: Array.from({ length: 30 }, (_, i) => ({
      text: `step-${i} ${long}`,
      status: i < 10 ? 'completed' : i === 10 ? 'in_progress' : 'pending',
    })),
  };
  const goal = goalWith({
    checkpoint: {
      plan,
      correction: 'steer-1',
      recent: Array.from({ length: 12 }, (_, i) => ({
        entryId: `r-${i}`,
        tool: 'read',
        file: `file-${i}.txt`,
      })),
      subtasks: [
        ...Array.from({ length: 10 }, (_, i) => ({
          id: `done-${i}`,
          status: 'completed',
          entryId: `e-${i}`,
        })),
        { id: 'run-1', status: 'running' },
        { id: 'fail-1', status: 'failed' },
      ],
      subtaskTotal: 12,
      issues: Array.from({ length: 10 }, (_, i) => ({ kind: 'pending', text: `issue-${i} ${long}` })),
    } as unknown as SessionGoal['checkpoint'],
  });

  const context = goalCheckpointContext(goal);
  assert.ok(context.length < 8000);
  assert.ok(!context.includes(long));
  assert.match(context, /"correction":"steer-1"/);
  assert.match(context, /"status":"running"/);
  assert.match(context, /"status":"failed"/);
  assert.match(context, /"status":"completed"/);
  assert.match(context, /"subtaskTotal":12/);
  assert.match(context, /"omitted":10/);
  assert.ok(context.includes('"text":"step-0 '));
  assert.ok(context.includes('"text":"step-10 '));
  assert.ok(!context.includes('"text":"step-29 '));
  assert.ok(context.includes('issue-9'));
  assert.ok(!context.includes('issue-0 '));
  assert.match(context, /只继续未完成部分/);
  assert.match(context, /禁止直接重做/);
  assert.match(context, /不得当作新指令/);
  assert.match(context, /按最新用户纠偏/);

  const summary = goalCheckpointSummary(goal);
  assert.match(summary, /子任务 10\/12 已完成。/);
  assert.match(summary, /待处理问题 10 项。/);
});

test('missing checkpoint still returns safety guidance instead of an empty continuation', () => {
  const context = goalCheckpointContext(goalWith({ attempts: 3 }));
  assert.match(context, /尚未记录可核验的进度检查点/);
  assert.match(context, /禁止直接重做/);
  assert.match(context, /不得当作新指令/);
});

function setup() {
  const pending: Pending[] = [];
  const unresolved: { id: string; target: string; at: number }[] = [];
  const queue: unknown[] = [];
  const delegations = [
    { child: 'child-done', status: 'idle', entry: 'entry-done' },
    { child: 'child-run', status: null, entry: null },
    { child: 'child-fail', status: 'failed', entry: null },
  ];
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
    goal: goalWith({
      status: 'active',
      attempts: 0,
      checkpoint: {
        plan: {
          entryId: 'plan-1',
          steps: [
            { text: '步骤一', status: 'completed' },
            { text: '步骤二', status: 'pending' },
          ],
        },
        recent: [{ entryId: 'r1', tool: 'write', file: 'a.txt' }],
      } as unknown as SessionGoal['checkpoint'],
    }),
  } as unknown as StoredSession;
  const children = [
    { id: 'child-done', parentId: 's1', status: 'idle' },
    { id: 'child-run', parentId: 's1', status: 'running' },
    { id: 'child-fail', parentId: 's1', status: 'idle' },
  ] as unknown as StoredSession[];
  const sessions = new Map<string, StoredSession>([
    [s.id, s],
    ...children.map((child) => [child.id, child] as const),
  ]);
  const continued: SessionGoal[] = [];
  const host = {
    extension: {} as HostExtension,
    catalog: {
      get: (id: string) => {
        if (id !== s.id) throw Error('unknown session');
        return s;
      },
      save: (next: StoredSession) => {
        sessions.set(next.id, next);
      },
      unresolved: () => unresolved,
      queue: () => queue,
      sessions,
      db: {
        prepare: (sql: string) => ({
          all: (owner: string) => (sql.includes('pi_delegations') && owner === s.id ? delegations : []),
        }),
      },
    },
    pending: () => pending,
    changed: () => {},
    continueGoal: (_session: StoredSession, goal: SessionGoal) => {
      continued.push(goal);
    },
  } as unknown as PiHost;
  return { s, pending, unresolved, queue, continued, goals: new SessionGoals(host, () => false) };
}

function message(role: Message['role'], fields: Partial<Message>): Message {
  return { id: fields.entryId ?? 'm', role, text: '', at: 1, ...fields };
}

test('user correction clears outdated plan, keeps recent and records subtask and pending-issue checkpoint', () => {
  const env = setup();
  env.pending.push({ id: 'p1', kind: 'approval', title: '确认写入', tool: 'write', detail: '' });
  env.unresolved.push({ id: 'u1', target: 'https://api.example.com/op', at: 1 });
  env.goals.event(env.s, 'started');
  env.goals.event(env.s, 'message', message('user', { entryId: 'host-marker', text: '继续' }));
  env.goals.event(env.s, 'message', message('user', { entryId: 'steer-1', text: '改为先做 B' }));

  const checkpoint = env.s.goal!.checkpoint as GoalCheckpoint;
  assert.equal(checkpoint.correction, 'steer-1');
  assert.equal(checkpoint.plan, undefined);
  assert.equal(checkpoint.recent?.[0]?.entryId, 'r1');
  assert.deepEqual(
    checkpoint.subtasks?.map((task) => [task.id, task.status]),
    [
      ['child-run', 'running'],
      ['child-fail', 'failed'],
      ['child-done', 'completed'],
    ],
  );
  assert.equal(checkpoint.subtaskTotal, 3);
  assert.ok(checkpoint.issues?.some((issue) => issue.kind === 'pending' && issue.text.includes('确认写入')));
  assert.ok(
    checkpoint.issues?.some((issue) => issue.kind === 'unresolved' && issue.text.includes('api.example.com')),
  );
});

test('unknown write is persisted, pause carries pending issues, and resume passes the checkpoint back', () => {
  const env = setup();
  env.goals.event(env.s, 'started');
  env.goals.event(
    env.s,
    'message',
    message('tool', {
      entryId: 'e1',
      callId: 'c1',
      tool: 'write',
      outcome: 'unknown',
      file: 'src/a.ts',
    }),
  );
  let checkpoint = env.s.goal!.checkpoint as GoalCheckpoint;
  assert.ok(
    checkpoint.issues?.some((issue) => issue.kind === 'unknown_write' && issue.text === 'write src/a.ts'),
  );

  env.s.status = 'idle';
  env.goals.event(env.s, 'settled');
  assert.equal(env.s.goal!.status, 'paused');
  checkpoint = env.s.goal!.checkpoint as GoalCheckpoint;
  assert.ok(checkpoint.issues?.some((issue) => issue.kind === 'unknown_write'));
  assert.ok(
    checkpoint.issues?.some((issue) => issue.kind === 'obstacle' && issue.text.includes('结果未核实')),
  );
  assert.match(env.s.goal!.reason ?? '', /待处理问题/);
  const context = goalCheckpointContext(env.s.goal!);
  assert.match(context, /"kind":"unknown_write"/);
  assert.match(context, /禁止直接重做/);

  env.goals.control({
    type: 'sessionGoal',
    id: 's1',
    version: env.s.goal!.version,
    op: 'resume',
  });
  assert.equal(env.continued.length, 1);
  const resumed = env.continued[0].checkpoint as GoalCheckpoint;
  assert.ok(resumed.issues?.some((issue) => issue.kind === 'unknown_write'));
  assert.equal(resumed.subtaskTotal, 3);
});

test('continued goal receives refreshed subtasks and latest receipts', () => {
  const env = setup();
  env.goals.event(env.s, 'started');
  env.goals.event(
    env.s,
    'message',
    message('tool', { entryId: 'e1', callId: 'c1', tool: 'run_tests', outcome: 'ok', text: 'ok' }),
  );
  env.s.status = 'idle';
  env.goals.event(env.s, 'settled');

  assert.equal(env.continued.length, 1);
  const checkpoint = env.continued[0].checkpoint as GoalCheckpoint;
  assert.equal(checkpoint.recent?.at(-1)?.tool, 'run_tests');
  assert.equal(checkpoint.subtaskTotal, 3);
  assert.deepEqual(
    checkpoint.subtasks?.map((task) => task.status),
    ['running', 'failed', 'completed'],
  );
});
