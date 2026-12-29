import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { ContextBinding } from '../src/pi/context-binding';
import { contextUsage } from '../src/pi/context-usage';
import { readHistoryView } from '../src/pi/engine-history';
import { contextReadings } from '../src/pi/renderer/ContextDetails';

const a = { service: 'one', model: 'A', limit: 10000 };
const timestamp = new Date(0).toISOString();
const cost = { input: 11, output: 12, cacheRead: 13, cacheWrite: 14, total: 50 };

function answer(id: string, binding: ContextBinding, read: number, prompt: number, parentId: string | null = null) {
  const usage: Usage = {
    input: prompt - read, output: 10, cacheRead: read, cacheWrite: 0, totalTokens: prompt + 10, cost,
  };
  const message: AssistantMessage = {
    role: 'assistant', provider: 'fixture', api: 'openai-completions', model: binding.model, timestamp: 0,
    content: [{ type: 'text', text: 'done' }], stopReason: 'stop', usage,
  };
  const forestContext = { service: binding.service, limit: binding.limit, complete: true, cacheReported: true };
  return { type: 'message' as const, id, parentId, timestamp, message: { ...message, forestContext } };
}

test('current-model cache is weighted only within the selected service and branch, independently from the latest window', () => {
  const first = answer('first', a, 900, 1000);
  for (const b of [{ ...a, model: 'B' }, { ...a, service: 'two' }]) {
    const second = answer('second', b, 0, 100, 'first');
    const branch = [first, second];
    assert.equal(contextReadings(contextUsage([first], a)).hit, '90.0%');
    assert.equal(contextUsage([first], b), undefined);
    assert.equal(contextReadings(contextUsage(branch, b)).hit, '0.0%');
    assert.deepEqual(contextUsage(branch, a), { cache: { read: 900, input: 1000, samples: 1, missing: 0 } });
    const last = answer('last', a, 10, 100, 'second');
    last.message.usage.input = 60;
    last.message.usage.cacheWrite = 30;
    last.message.stopReason = 'toolUse';
    const usage = contextUsage([...branch, last], a);
    assert.deepEqual(usage, {
      window: { tokens: 110, limit: 10000 },
      cache: { read: 910, input: 1100, samples: 2, missing: 0 },
    });
    assert.equal(contextReadings(usage).hit, '82.7%');
    assert.deepEqual(contextUsage([...branch, last], { ...a, limit: 20000 }), { cache: usage.cache });
  }
});

test('unbound or damaged history cannot create a false window or turn an absent cache counter into zero', () => {
  const first = answer('first', a, 5, 10);
  const legacy = answer('legacy', a, 4, 4);
  Reflect.deleteProperty(legacy.message, 'forestContext');
  assert.equal(contextUsage([first]), undefined);
  assert.equal(contextUsage([legacy], a), undefined);
  const missing = answer('missing', a, 0, 1000);
  missing.message.forestContext.cacheReported = false;
  const damaged = answer('damaged', a, 3, 4);
  damaged.message.usage.input = -1;
  assert.deepEqual(contextUsage([first, missing, damaged], a), {
    cache: { read: 5, input: 10, samples: 1, missing: 2 },
  });
  assert.deepEqual(contextUsage([missing], a), { window: { tokens: 1010, limit: 10000 } });
  const conflict = answer('conflict', a, 7, 10);
  conflict.message.usage.totalTokens = 19;
  assert.deepEqual(contextUsage([conflict], a), { cache: { read: 7, input: 10, samples: 1, missing: 0 } });
  const huge = answer('large', a, 0, Number.MAX_SAFE_INTEGER - 10);
  assert.equal(contextUsage([huge, answer('more', a, 1, 11)], a)?.cache, undefined);
});

test('background coordination, child reports and auxiliary usage never enter main measurements', () => {
  const primary = answer('primary', a, 20, 100);
  const meta = { parentId: 'primary', timestamp };
  const aux = answer('aux', a, 900, 900);
  const hidden = answer('report', a, 900, 900);
  Object.assign(hidden.message, { forestChildReport: true });
  function user(id: string, flags: { internal?: boolean; goal?: boolean }): SessionEntry {
    const message = { role: 'user' as const, content: 'help', timestamp: 0, forestTrace: flags };
    return { type: 'message', ...meta, id, message };
  }
  const branch: SessionEntry[] = [
    primary, hidden,
    { type: 'usage', ...meta, id: 'warming', kind: 'cache_warm', model: a.model,
      provider: 'fixture', usage: aux.message.usage },
    { type: 'message', ...meta, id: 'tool', message: { role: 'toolResult', toolCallId: 'call',
      toolName: 'advisor', content: [], timestamp: 1, isError: false, usage: aux.message.usage } },
    user('coordination', { internal: true }), aux,
  ];
  assert.deepEqual(contextUsage(branch, a), contextUsage([primary], a));
  for (const flags of [{}, { internal: true, goal: true }]) {
    const next = answer('next', a, 30, 100);
    next.message.stopReason = 'length';
    const usage = contextUsage([...branch, user('next-input', flags), next], a);
    assert.deepEqual(usage?.cache, { read: 50, input: 200, samples: 2, missing: 0 });
  }
});

test('session reload follows only the leaf ancestry while the separate lifetime totals still include all branches', t => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-context-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture_session.jsonl');
  const root = answer('root', a, 50, 100);
  const abandoned = answer('abandoned', a, 900, 900, 'root');
  const last = answer('last', a, 0, 100, 'root');
  const rows = [{ type: 'session', id: 'session', timestamp, cwd: dir }, root, abandoned, last];
  const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(file, original);
  const history = readHistoryView(file, dir, dir, 'session', a);
  assert.deepEqual(history.contextUsage, {
    window: { tokens: 110, limit: 10000 },
    cache: { read: 50, input: 200, samples: 2, missing: 0 },
  });
  assert.equal(history.metrics.total, 1130);
  assert.equal(history.metrics.cacheReadTotal, 950);
  assert.equal(readHistoryView(file, dir, dir, 'session', { ...a, service: 'two' }).contextUsage, undefined);
  assert.equal(readFileSync(file, 'utf8'), original);
});
