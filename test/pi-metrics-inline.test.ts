import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { sessionMetrics } from '../src/pi/session-metrics';

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function assistant(
  id: string,
  parentId: string | null,
  fields: Partial<AssistantMessage> & { forestFirstOutputMs?: number } = {},
): SessionMessageEntry {
  return {
    id,
    parentId,
    type: 'message',
    timestamp: new Date(0).toISOString(),
    message: {
      role: 'assistant',
      content: [],
      api: 'openai-completions',
      provider: 'test',
      model: 'test',
      usage: usage(20, 10, 60, 10),
      stopReason: 'toolUse',
      timestamp: 0,
      durationMs: 2000,
      ...fields,
    },
  } as SessionMessageEntry;
}

function user(id: string, parentId: string | null, text: string): SessionMessageEntry {
  return {
    id,
    parentId,
    type: 'message',
    timestamp: new Date(0).toISOString(),
    message: { role: 'user', content: text, timestamp: 0 },
  } as unknown as SessionMessageEntry;
}

function toolResult(id: string, parentId: string | null, value: Usage): SessionMessageEntry {
  return {
    id,
    parentId,
    type: 'message',
    timestamp: new Date(0).toISOString(),
    message: {
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: 0,
      usage: value,
    },
  } as unknown as SessionMessageEntry;
}

test('empty sessions keep only the legacy fields', () => {
  assert.deepEqual(sessionMetrics([], []), { total: undefined, latest: undefined });
});

test('rounds, steps, cumulative cache hit and decode speed aggregate the selected branch', () => {
  const compaction: SessionEntry = {
    type: 'compaction',
    id: 'summary',
    parentId: null,
    timestamp: new Date(0).toISOString(),
    firstKeptEntryId: 'u1',
    tokensBefore: 100,
    summary: 'summary',
    usage: usage(30, 5),
  };
  const u1 = user('u1', 'summary', 'hello');
  const a1 = assistant('a1', 'u1', {
    stopReason: 'toolUse',
    usage: usage(100, 20, 300, 50),
    durationMs: 1000,
    forestFirstOutputMs: 200,
  });
  const result = toolResult('tr', 'a1', usage(50, 7, 30, 20));
  const a2 = assistant('a2', 'tr', {
    stopReason: 'stop',
    usage: usage(200, 30, 100, 0),
    durationMs: 2000,
  });
  const failed = assistant('failed', 'a2', {
    stopReason: 'error',
    usage: usage(40, 0),
    durationMs: 400,
    forestFirstOutputMs: 100,
  });
  const internalUser = user('internal', 'failed', '[Friend 任务事件] 子任务状态已更新');
  if (internalUser.type === 'message')
    Object.assign(internalUser.message, { forestTrace: { internal: true } });
  const internalAssistant = assistant('internal-a', 'internal', {
    stopReason: 'toolUse',
    usage: usage(50, 10),
    durationMs: 500,
    forestFirstOutputMs: 100,
  });
  const u2 = user('u2', 'internal-a', '继续');
  const a3 = assistant('a3', 'u2', {
    stopReason: 'length',
    usage: usage(0, 5),
    durationMs: 100,
    forestFirstOutputMs: 150,
  });
  const sibling = assistant('sibling', 'u1', {
    stopReason: 'stop',
    usage: usage(10, 10, 10, 10),
    durationMs: 1000,
  });
  const entries = [compaction, u1, a1, result, a2, failed, internalUser, internalAssistant, u2, a3, sibling];
  const branch = [compaction, u1, a1, result, a2, failed, internalUser, internalAssistant, u2, a3];
  const metrics = sessionMetrics(entries, branch);
  assert.equal(metrics.rounds, 2);
  assert.equal(metrics.steps, 3);
  assert.equal(metrics.total, 1087);
  assert.equal(metrics.cacheHitPercent, 44);
  assert.ok(Math.abs((metrics.tokensPerSecond ?? 0) - 55000 / 2900) < 1e-9);
  assert.equal(metrics.latest?.usage?.total, 5);

  const internalOnly = user('only', null, '【Friend 子任务事件】完成');
  if (internalOnly.type === 'message')
    Object.assign(internalOnly.message, { forestTrace: { internal: true } });
  const onlyInternal = sessionMetrics([internalOnly, a1], [internalOnly, a1]);
  assert.equal('rounds' in onlyInternal, false);
  assert.equal('steps' in onlyInternal, false);
  const nextUser = user('next', 'only', '新问题');
  const switched = sessionMetrics(entries, [internalOnly, nextUser, a1]);
  assert.equal(switched.rounds, 1);
  assert.equal(switched.steps, 1);
});

test('timing rejects invalid durations and uses durationMs when first output is unavailable', () => {
  const first = assistant('first', null, {
    stopReason: 'stop',
    usage: usage(10, 10),
    durationMs: 1000,
    forestFirstOutputMs: 100,
  });
  const second = assistant('second', 'first', {
    stopReason: 'stop',
    usage: usage(10, 30),
    durationMs: 1000,
    forestFirstOutputMs: Number.NaN,
  });
  const invalid = assistant('invalid', 'second', {
    stopReason: 'stop',
    usage: usage(10, 100),
    durationMs: Number.NaN,
    forestFirstOutputMs: 10,
  });
  const zeroOutput = assistant('zero', 'invalid', {
    stopReason: 'stop',
    usage: usage(10, 0),
    durationMs: 1000,
  });
  const metrics = sessionMetrics([first, second, invalid, zeroOutput], [first, second, invalid, zeroOutput]);
  assert.equal(metrics.steps, 4);
  assert.equal(metrics.tokensPerSecond, ((10 + 30) * 1000) / (900 + 1000));
  assert.ok(Number.isFinite(metrics.tokensPerSecond));

  const untimed = sessionMetrics([invalid], [invalid]);
  assert.equal(untimed.steps, 1);
  assert.equal(untimed.total, 110);
  assert.equal('tokensPerSecond' in untimed, false);
  assert.equal(untimed.cacheHitPercent, 0);
  assert.equal('rounds' in untimed, false);
  assert.equal(untimed.latest?.durationMs, undefined);
});

test('cache hit rate is zero with usage but no cache reads and absent without usage', () => {
  const noCache = assistant('a', null, { stopReason: 'stop', usage: usage(100, 10) });
  const metrics = sessionMetrics([noCache], [noCache]);
  assert.equal(metrics.cacheHitPercent, 0);
  const hit = metrics.cacheHitPercent ?? -1;
  assert.ok(hit >= 0 && hit <= 100);
  assert.equal(metrics.tokensPerSecond, (10 * 1000) / 2000);

  const empty = assistant('empty', null, { stopReason: 'stop', usage: usage(0, 0), durationMs: 0 });
  const none = sessionMetrics([empty], [empty]);
  assert.equal(none.total, undefined);
  assert.equal('cacheHitPercent' in none, false);
  assert.equal('tokensPerSecond' in none, false);
  assert.equal('rounds' in none, false);
  for (const key of ['total', 'rounds', 'steps', 'cacheHitPercent', 'tokensPerSecond'] as const) {
    const value = none[key];
    assert.ok(value === undefined || Number.isFinite(value));
  }
});
