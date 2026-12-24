import test from 'node:test';
import assert from 'node:assert/strict';
import { GoalProgress, goalFacts } from '../src/pi/goal-progress';
import { SessionGoals } from '../src/pi/session-goal';
import type { HostExtension, PiHost } from '../src/pi/host';
import type { StoredSession } from '../src/pi/catalog';
import type { Message, SessionGoal } from '../src/pi/shared';

type Item = Record<string, unknown>;

function ptcMessage(
  items: Item[],
  options: { extra?: Record<string, unknown>; fields?: Partial<Message> } = {},
): Message {
  const ok = items.filter((item) => item.ok === true);
  return {
    id: 'm',
    entryId: 'e1',
    callId: 'call-1',
    role: 'tool',
    tool: 'ptc_checkpoint',
    outcome: 'ok',
    at: 1,
    text: JSON.stringify({
      items,
      succeeded: ok.length,
      failed: items.length - ok.length,
      cached: ok.filter((item) => item.cached === true).length,
      elapsedMs: 7,
      ...options.extra,
    }),
    ...options.fields,
  };
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

const fieldA: Item = {
  path: 'src/a.json',
  ok: true,
  value: { title: 'private-file-content' },
  sha256: SHA_A,
  cached: false,
};
const fieldB: Item = {
  path: 'src/b.json',
  ok: true,
  value: { count: 2 },
  sha256: SHA_B,
  cached: false,
};
const failB: Item = { path: 'src/b.json', ok: false, error: '文件不存在，请检查相对路径。' };
const unsafeFail: Item = { path: '(不安全路径)', ok: false, error: '请使用工作区内的安全相对路径' };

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

test('ptc_checkpoint 回执按路径与版本生成稳定事实，顺序、重复视图和缓存命中不产生新进展', () => {
  const facts = goalFacts(ptcMessage([fieldA, fieldB]));
  assert.equal(facts.length, 2);
  for (const fact of facts) {
    assert.ok(!fact.includes('private-file-content'));
    assert.ok(!fact.includes(SHA_A));
  }
  // Different item order yields the same canonical fact set.
  assert.deepEqual(goalFacts(ptcMessage([fieldB, fieldA])), facts);
  // Cache hits and a different field projection of the same version keep the fact.
  assert.deepEqual(
    goalFacts(
      ptcMessage([
        { ...fieldA, cached: true, value: { title: 'other' } },
        { ...fieldB, cached: true },
      ]),
    ),
    facts,
  );
  // Repeated projection of a single file cannot split into a new fact.
  const single = goalFacts(ptcMessage([fieldA]));
  assert.deepEqual(
    goalFacts(ptcMessage([{ ...fieldA, value: { title: 'private-file-content', other: 1 } }])),
    single,
  );
  // Counts and count batches for the same version collapse onto the same fact.
  const counted = goalFacts(
    ptcMessage([{ path: 'src/a.json', ok: true, hits: 0, sha256: SHA_A, cached: true }], {
      extra: { countedLiterals: ['needle'] },
    }),
  );
  assert.deepEqual(counted, single);
  assert.deepEqual(
    goalFacts(
      ptcMessage([{ path: 'src/a.json', ok: true, counts: [3, 0], sha256: SHA_A, cached: false }], {
        extra: { countedLiterals: ['x', 'y'] },
      }),
    ),
    single,
  );
  // A different file version is new evidence.
  const changed = goalFacts(ptcMessage([{ ...fieldA, sha256: SHA_C }]));
  assert.equal(changed.length, 1);
  assert.notEqual(changed[0], single[0]);
});

test('局部失败保留成功文件，全失败、缺失、截断与不完整回执不产生进展', () => {
  assert.deepEqual(goalFacts(ptcMessage([fieldA, failB, unsafeFail])), goalFacts(ptcMessage([fieldA])));
  assert.deepEqual(
    goalFacts(ptcMessage([fieldB, { ...fieldA, value: { title: null }, missing: ['title'] }])),
    goalFacts(ptcMessage([fieldB])),
  );
  assert.deepEqual(goalFacts(ptcMessage([failB])), []);
  assert.deepEqual(goalFacts(ptcMessage([failB, unsafeFail])), []);
  // Missing and clipped fields make that file incomplete.
  assert.deepEqual(goalFacts(ptcMessage([{ ...fieldA, value: { title: null }, missing: ['title'] }])), []);
  assert.deepEqual(
    goalFacts(ptcMessage([{ ...fieldA, value: { title: 'x'.repeat(500) }, truncated: ['title'] }])),
    [],
  );
  // Incomplete receipts are rejected rather than partially credited.
  assert.deepEqual(goalFacts(ptcMessage([{ ...fieldA, sha256: 'short' }])), []);
  assert.deepEqual(
    goalFacts(ptcMessage([{ path: 'src/a.json', ok: true, sha256: SHA_A, cached: false }])),
    [],
  );
  assert.deepEqual(goalFacts(ptcMessage([{ ...fieldA, value: { title: null }, missing: ['other'] }])), []);
  assert.deepEqual(
    goalFacts(
      ptcMessage([
        { ...fieldA, value: { title: 'x'.repeat(500) }, truncated: ['title'], missing: ['title'] },
      ]),
    ),
    [],
  );
});

test('拒绝错误、伪造计数、路径穿越、历史工作区、中止、非普通回执与 codemode 自报结果', () => {
  const valid = ptcMessage([fieldA]);
  for (const patch of [
    { error: true },
    { outcome: 'error' },
    { outcome: 'rejected' },
    { outcome: 'cancelled' },
    { outcome: 'unknown' },
    { outcome: undefined },
    { priorWorkspace: true },
    { running: true },
    { truncated: true },
    { failureKind: 'rate_limited' },
    { resultStatus: 'empty' as const },
    { tool: 'codemode' },
    { tool: 'ptc' },
  ])
    assert.deepEqual(goalFacts({ ...valid, ...patch }), [], JSON.stringify(patch));

  assert.deepEqual(goalFacts({ ...valid, text: 'not json' }), []);
  assert.deepEqual(goalFacts({ ...valid, text: JSON.stringify({ items: [fieldA] }) }), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA], { extra: { succeeded: 2 } })), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA], { extra: { failed: 1 } })), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA], { extra: { cached: 1 } })), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA], { extra: { elapsedMs: -1 } })), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA], { extra: { selfReported: true } })), []);
  assert.deepEqual(
    goalFacts(
      ptcMessage([{ path: 'src/a.json', ok: true, hits: 10_000_001, sha256: SHA_A, cached: false }], {
        extra: { countedLiterals: ['x'] },
      }),
    ),
    [],
  );
  assert.deepEqual(
    goalFacts(
      ptcMessage([{ path: 'src/a.json', ok: true, hits: -1, sha256: SHA_A, cached: false }], {
        extra: { countedLiterals: ['x'] },
      }),
    ),
    [],
  );
  assert.deepEqual(
    goalFacts(
      ptcMessage([{ path: 'src/a.json', ok: true, counts: [1.5], sha256: SHA_A, cached: false }], {
        extra: { countedLiterals: ['x'] },
      }),
    ),
    [],
  );
  assert.deepEqual(
    goalFacts(
      ptcMessage([{ path: 'src/a.json', ok: true, counts: [1, 2], sha256: SHA_A, cached: false }], {
        extra: { countedLiterals: ['x'] },
      }),
    ),
    [],
  );
  // Path traversal rejects the whole receipt, even beside an otherwise valid file.
  assert.deepEqual(goalFacts(ptcMessage([{ ...fieldA, path: '../secret.json' }])), []);
  assert.deepEqual(goalFacts(ptcMessage([{ ...fieldA, path: '/etc/passwd' }])), []);
  assert.deepEqual(goalFacts(ptcMessage([fieldA, { ...fieldB, path: '..\\secret' }])), []);
  assert.deepEqual(goalFacts(ptcMessage([failB, { path: '../x', ok: false, error: 'x' }])), []);
});

test('普通目标模式将 ptc_checkpoint 计为进展，文件变更后重启仍可续跑，重复回执跨重启不会续命', () => {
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
  let goals = new SessionGoals(host, () => false);
  const runRound = (entryId: string, message: Message) => {
    s.status = 'running';
    goals.event(s, 'started');
    goals.event(s, 'message', { ...message, entryId, callId: 'call-' + entryId });
    s.status = 'idle';
    goals.event(s, 'settled');
  };

  runRound('p1', ptcMessage([fieldA]));
  assert.equal(continued.length, 1);
  assert.equal(s.goal!.status, 'active');
  assert.equal(s.goal!.progress?.tool, 'ptc_checkpoint');
  assert.equal(s.goalLedger?.facts.length, 1);

  // Restart: the persisted fact still suppresses the same file version.
  goals.close();
  goals = new SessionGoals(host, () => false);
  runRound('p2', ptcMessage([{ ...fieldA, cached: true }]));
  assert.equal(continued.length, 2);
  assert.equal(s.goal!.status, 'active');

  // A changed file version is new evidence and resets the stall counter.
  runRound('p3', ptcMessage([{ ...fieldA, sha256: SHA_C }]));
  assert.equal(continued.length, 3);
  assert.equal(s.goal!.status, 'active');
  assert.equal(s.goal!.unchanged, 0);
  assert.equal(s.goalLedger?.facts.length, 2);

  // Repeating already-seen versions across further restarts stalls at the unchanged limit.
  goals.close();
  goals = new SessionGoals(host, () => false);
  for (const entryId of ['p4', 'p5', 'p6', 'p7']) {
    if (s.goal!.status !== 'active') break;
    runRound(entryId, ptcMessage([fieldA, { ...fieldA, sha256: SHA_C, cached: true }]));
  }
  assert.equal(s.goal!.status, 'paused');
  assert.match(s.goal!.reason ?? '', /连续 3 轮没有新增可核验的工具结果/);
  // p4 and p5 each still continued once with unchanged 1 and 2; p6 hit the existing limit.
  assert.equal(continued.length, 5);
});

test('GoalProgress 对同版本 ptc_checkpoint 重复回执不视为新进展，文件变更后可恢复', () => {
  const repeated = new GoalProgress();
  assert.equal(repeated.observe(ptcMessage([fieldA])), undefined);
  assert.equal(
    repeated.observe(ptcMessage([{ ...fieldA, cached: true, value: { title: 'other' } }])),
    undefined,
  );
  assert.equal(repeated.reason, undefined);
  // A third identical file version is still the same result, not fresh progress.
  assert.equal(repeated.observe(ptcMessage([{ ...fieldA, value: { title: 'another' } }])), true);
  assert.match(repeated.reason ?? '', /相同工具结果已连续重复三次/);

  // A changed version is genuine progress and clears an earlier unverified-write reason.
  const unknown = new GoalProgress();
  assert.equal(
    unknown.observe({
      id: 'u',
      entryId: 'u1',
      callId: 'call-u',
      role: 'tool',
      tool: 'write',
      outcome: 'unknown',
      file: 'src/a.json',
      text: '',
      at: 1,
    }),
    true,
  );
  assert.equal(unknown.observe(ptcMessage([{ ...fieldA, sha256: SHA_C }])), undefined);
  assert.equal(unknown.reason, undefined);
  // Re-observing the new version is not new progress.
  assert.equal(unknown.observe(ptcMessage([{ ...fieldA, sha256: SHA_C, cached: true }])), undefined);
});
