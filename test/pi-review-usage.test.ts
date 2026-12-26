import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { Usage } from '@earendil-works/pi-ai';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import { installReviewUsage, ReviewUsage } from '../src/pi/review-usage';
import { ProviderUsage, withUsageSource, type UsageEvent } from '../src/pi/provider-usage';

const input = { id: 'command', inputRevision: 2, inputOperation: 'operation' };
const base = {
  requestId: input.id, revision: input.inputRevision, operationId: input.inputOperation, sequence: 1,
  source: 'agent' as const, startedAt: 42, streamId: 'stream', transportRetry: false,
};
const binding = { owner: 'owner', delegationId: 'delegation', taskId: 'task', runId: 'run', role: 'work' as const };
const start: UsageEvent = { ...base, phase: 'start' };
const end: UsageEvent = { ...base, phase: 'finish', elapsedMs: 120, httpStatus: 200, tokens: 125 };
const zero = { requests: 0, transportRetries: 0, knownTokens: 0, missingUsage: 0, elapsedMs: 0 };

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY);
    INSERT INTO sessions VALUES('owner'),('worker'),('other');
    CREATE TABLE pi_input_handoffs(sid TEXT,request_id TEXT,revision INTEGER,operation_id TEXT,phase TEXT);
    INSERT INTO pi_input_handoffs VALUES('worker','command',1,'old','superseded'),('worker','command',2,'operation','received');`);
  installReviewUsage(db);
  installReviewUsage(db);
  const ledger = new ReviewUsage(db);
  const record = (event: UsageEvent) => ledger.record('worker', event);
  const summary = () => ledger.summarize(binding.owner, binding.delegationId);
  return { db, ledger, summary, record };
}

test('usage requires host-bound owner, delegation, input revision and original attempt', t => {
  const { ledger, record, summary } = fixture(t);
  assert.equal(record(start), false);
  assert.deepEqual(summary(), zero);
  assert.equal(ledger.bind('worker', input.id, binding), true);
  assert.equal(ledger.bind('worker', input.id, binding), true);
  assert.equal(ledger.bind('worker', input.id, { ...binding, owner: 'other' }), false);
  assert.equal(ledger.bind('worker', input.id, { ...binding, runId: 'new-run' }), false);
  assert.equal(ledger.bind('worker', input.id, { ...binding, attemptId: 'new-attempt' }), false);
  assert.equal(ledger.record('other', start), false);
  assert.equal(record({ ...start, operationId: 'old' }), false);
  assert.equal(record({ ...start, revision: 1 }), false);
  assert.equal(record({ ...start, operationId: 'old', revision: 1 }), false);
  assert.equal(record({ ...start, requestId: 'missing' }), false);
  assert.deepEqual(summary(), zero);
  assert.equal(record(start), true);
  assert.equal(record(start), false);
  assert.deepEqual(summary(), { ...zero, requests: 1, missingUsage: 1 });
  assert.equal(record({ ...end, source: 'compression' }), false);
  assert.equal(record({ ...end, startedAt: 99 }), false);
  assert.equal(record({ ...end, transportRetry: true }), false);
  assert.deepEqual(summary(), { ...zero, requests: 1, missingUsage: 1 });
  assert.equal(record(end), true);
  assert.equal(record(end), false);
  assert.equal(record(start), false);
  assert.equal(record({ ...end, tokens: 500 }), false);
  assert.deepEqual(summary(), { ...zero, requests: 1, knownTokens: 125, elapsedMs: 120 });
  assert.deepEqual(ledger.summarize('other', binding.delegationId), zero);
  assert.deepEqual(ledger.summarize(binding.owner, 'other'), zero);
});

test('finish can repair a missing start, SDK default zeros remain unknown and duplicate IPC is immutable', t => {
  const { ledger, record, summary, db } = fixture(t);
  ledger.bind('worker', input.id, binding);
  assert.equal(record(end), true);
  assert.equal(record(start), false);
  for (const [i, tokens] of [0, -1, NaN, Number.MAX_SAFE_INTEGER + 1, 0.5, undefined].entries()) {
    assert.equal(record({ ...end, sequence: i + 2, tokens, transportRetry: true, elapsedMs: 11 }), true);
  }
  assert.deepEqual(summary(), { requests: 7, transportRetries: 6, knownTokens: 125, missingUsage: 6, elapsedMs: 186 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_review_usage WHERE tokens IS NULL').get()?.n, 6);
  assert.equal(record({ ...end, elapsedMs: -1 }), false);
});

for (const sid of ['owner', 'worker']) {
  test('forgetting the ' + sid + ' removes usage rows, including unresolved attempts', t => {
    const { ledger, record, db, summary } = fixture(t);
    ledger.bind('worker', input.id, binding);
    record(start);
    db.prepare('DELETE FROM sessions WHERE id=?').run(sid);
    assert.deepEqual(summary(), zero);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_review_usage_bindings').get()?.n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pi_review_usage').get()?.n, 0);
    assert.equal(ledger.bind('worker', input.id, binding), false);
    assert.equal(record(end), false);
  });
}

test('an announced but cancelled retry counts nothing, concurrent sources preserve the original input', async () => {
  const events: UsageEvent[] = [];
  const usage = new ProviderUsage(event => events.push(event));
  assert.equal(usage.stream(), undefined);
  usage.bind(input);
  usage.observe({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 100, errorMessage: 'fixture' });
  usage.observe({ type: 'auto_retry_end', attempt: 1, success: false });
  assert.equal(events.length, 0);
  assert.equal(withUsageSource('unrelated', () => usage.stream()), undefined);
  const first = await withUsageSource('delivery-review', async () => {
    await Promise.resolve();
    return usage.stream()!;
  });
  first.start();
  usage.bind({ ...input, id: 'second', inputOperation: 'op2' });
  const second = usage.stream()!;
  second.start();
  second.response(200);
  second.finish({ input: 30, output: 8, cacheRead: 6, cacheWrite: 3, reasoning: 4, totalTokens: 47 } as Usage);
  first.response(200);
  first.finish({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } as Usage);
  assert.deepEqual(events.filter(e => e.phase === 'finish').map(e => [e.requestId, e.source, e.tokens, e.transportRetry]),
    [['second', 'agent', 47, false], ['command', 'delivery-review', undefined, false]]);
});

test('SDK adapter retries stay one physical row per fetch and never charge backoff as execution time', async () => {
  const events: UsageEvent[] = [];
  const usage = new ProviderUsage(event => events.push(event));
  usage.bind(input);
  const model = nativeModel({ model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic' }).model;
  let count = 0;
  const stream = await streamConfiguredModel(model, normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 0 }] }), {
    apiKey: 'synthetic', maxRetries: 2,
    fetch: async () => {
      count++;
      return new Response(JSON.stringify({ error: { message: 'Bad gateway' } }), {
        status: 502, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
      });
    },
  }, undefined, undefined, usage.stream());
  assert.equal((await stream.result()).stopReason, 'error');
  assert.equal(count, 3);
  const starts = events.filter(e => e.phase === 'start');
  const finished = events.filter(e => e.phase === 'finish');
  assert.deepEqual(starts.map(e => e.transportRetry), [false, true, true]);
  assert.deepEqual(finished.map(e => [e.sequence, e.httpStatus, e.tokens]),
    [[1, 502, undefined], [2, 502, undefined], [3, 502, undefined]]);
  assert.equal(new Set(starts.map(e => e.streamId)).size, 1);
});

test('telemetry observer failures never cancel or retry the provider', () => {
  const usage = new ProviderUsage(() => { throw Error('synthetic channel disconnected'); });
  usage.bind(input);
  const stream = usage.stream()!;
  assert.doesNotThrow(() => {
    stream.start();
    stream.response(502);
    stream.finish();
  });
});

test('a late terminal event can close only a pre-existing record of a cancelled input', t => {
  const { db, ledger, record, summary } = fixture(t);
  ledger.bind('worker', input.id, binding);
  record(start);
  db.exec("UPDATE pi_input_handoffs SET phase='cancelled' WHERE operation_id='operation'");
  assert.equal(record({ ...start, streamId: 'new' }), false);
  assert.equal(record({ ...end, streamId: 'new' }), false);
  assert.equal(record(end), true);
  assert.deepEqual(summary(), { ...zero, requests: 1, knownTokens: 125, elapsedMs: 120 });
});

test('unrepresentable token sums remain unknown and cannot break UI reads', t => {
  const { ledger, record, summary } = fixture(t);
  ledger.bind('worker', input.id, binding);
  for (const streamId of ['first', 'second']) record({ ...end, streamId, tokens: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(summary(), { ...zero, requests: 2, missingUsage: 2, elapsedMs: 240 });
});

for (const api of ['openai-responses', 'anthropic-messages', 'google-generative-ai'] as const) {
  test('Pi ' + api + ' exposes real fetch and normalized usage to the ledger observer', async t => {
    const events: UsageEvent[] = [];
    const usage = new ProviderUsage(event => events.push(event));
    usage.bind(input);
    const model = nativeModel({ api, model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic' }).model;
    let count = 0;
    const stream = await streamConfiguredModel(model,
      normalizeContext({ messages: [{ role: 'user', content: 'fixture', timestamp: 0 }] }), {
        apiKey: 'synthetic', maxRetries: 0,
        fetch: async () => {
          count++;
          const sse = (type: string, payload: object) =>
            'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n';
          const body = api === 'anthropic-messages'
            ? sse('message_start', { message: { id: 'a', model: 'fixture', role: 'assistant', content: [],
                usage: { input_tokens: 5, cache_read_input_tokens: 4, output_tokens: 0 } } }) +
              sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
              sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } }) +
              sse('content_block_stop', { index: 0 }) +
              sse('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }) +
              sse('message_stop', {})
            : api === 'openai-responses'
              ? sse('response.completed', { response: { id: 'b', status: 'completed',
                  output: [{ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] }],
                  usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12, input_tokens_details: { cached_tokens: 4 } },
                } })
              : 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
                  usageMetadata: { promptTokenCount: 9, cachedContentTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 12 } }) + '\n\n';
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      }, undefined, undefined, usage.stream());
    const result = await stream.result();
    const finished = events.filter(e => e.phase === 'finish');
    t.diagnostic(JSON.stringify({ api, count, status: result.stopReason, tokens: finished.map(e => e.tokens) }));
    assert.equal(count, 1);
    assert.equal(result.stopReason, 'stop');
    assert.equal(finished.length, 1);
    assert.equal(finished[0].tokens, 12);
  });
}
