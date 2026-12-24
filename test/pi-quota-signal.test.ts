import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { nativeModel, streamConfiguredModel } from '../src/pi/model-config';
import { quotaResetAt } from '../src/pi/quota-signal';
import type { ModelApi } from '../src/pi/shared';

const now = Date.UTC(2026, 11, 22, 12);
function reset(headers: Record<string, string>, status = 429) {
  return quotaResetAt({ status, headers: new Headers(headers) }, now);
}

test('quota signal accepts explicit time metadata and preserves retry-header precedence', () => {
  assert.equal(reset({ 'retry-after': '120' }), now + 120_000);
  assert.equal(reset({ 'Retry-After': new Date(now + 180_000).toUTCString() }), now + 180_000);
  assert.equal(reset({ 'retry-after-ms': '2500', 'retry-after': '120' }), now + 2500);
  assert.equal(reset({ 'ratelimit-reset': '30' }), now + 30_000);
  assert.equal(
    reset({ 'x-ratelimit-reset-requests': '7s', 'x-ratelimit-reset-tokens': '1m12.5s' }),
    now + 72_500,
  );
  assert.equal(reset({ 'x-ratelimit-reset-requests': '250ms' }), now + 250);
  assert.equal(
    reset({ 'anthropic-ratelimit-requests-reset': new Date(now + 90_000).toISOString() }),
    now + 90_000,
  );
  assert.equal(reset({ resets_at: String((now + 90_000) / 1000) }), now + 90_000);
  assert.equal(reset({ 'resets-at': String(now + 90_000) }), now + 90_000);
  assert.equal(reset({ 'retry-after': '4', 'x-ratelimit-reset-tokens': '10m' }), now + 4000);
});

test('quota signal rejects missing, ambiguous, malformed, expired, distant and unrelated metadata', () => {
  for (const value of [
    '',
    '0',
    '-1',
    '120seconds',
    'INF',
    '1e3',
    '0x15',
    '999999999999',
    '120, 60',
    '12/31/2026',
  ]) {
    assert.equal(reset({ 'retry-after': value }), undefined, value);
  }
  assert.equal(reset({ 'retry-after': new Date(now - 1000).toUTCString() }), undefined);
  assert.equal(reset({ resets_at: '2026-12-32T12:00:00Z' }), undefined);
  assert.equal(reset({ resets_at: '2026-12-23T24:00:00Z' }), undefined);
  assert.equal(reset({ 'x-ratelimit-reset': '60' }), undefined);
  assert.equal(reset({ 'x-ratelimit-reset-requests': '9d' }), undefined);
  assert.equal(reset({ 'retry-after-ms': '999999999999999999999' }), undefined);
  assert.equal(reset({ 'retry-after': '999999999999', 'x-ratelimit-reset-tokens': '5m' }), undefined);
  assert.equal(reset({ 'x-unrelated-quota-header': '5m' }), undefined);
  assert.equal(reset({}), undefined);
  for (const status of [200, 307, 401, 403, 500, 503]) {
    assert.equal(reset({ 'retry-after': '300' }, status), undefined, String(status));
  }
});

type Reply = { status: number; headers?: Record<string, string> };
function answer(response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'retry-after': '300' });
  const chunk = {
    id: 'quota-fixture',
    model: 'fixture',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'retry-after: 300' }, finish_reason: 'stop' }],
  };
  response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
}

async function fixture(t: TestContext, waves: Record<string, Reply[]>) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    const path = new URL(request.url ?? '/', 'http://localhost').pathname.split('/')[1];
    requests.push(path);
    const reply = waves[path]?.shift();
    if (!reply) return response.writeHead(404).end();
    if (reply.status === 0) return request.socket.destroy();
    if (reply.status === 200) return answer(response);
    response.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
    const claimedResetAt = new Date(Date.now() + 600_000).toISOString();
    response.end(
      JSON.stringify({
        error: { message: `quota error; resets_at=${claimedResetAt}`, resets_at: claimedResetAt },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function run(
    path: string,
    maxRetries = 0,
    signal?: AbortSignal,
    onCapture?: (at: number | undefined) => void,
    api: ModelApi = 'openai-completions',
  ) {
    const { model } = nativeModel({
      baseUrl: `${origin}/${path}/v1`,
      apiKey: 'fixture-key',
      model: 'fixture',
      api,
    });
    const captures: (number | undefined)[] = [];
    const stream = await streamConfiguredModel(
      model,
      normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: Date.now() }] }),
      { apiKey: 'fixture-key', maxRetries, signal, timeoutMs: 3000 },
      (at) => {
        captures.push(at);
        onCapture?.(at);
      },
    );
    return { result: await stream.result(), captures };
  }
  return { run, requests };
}

test('real final HTTP 429 with explicit reset is captured; body claims and ordinary errors are ignored', async (t) => {
  const f = await fixture(t, {
    limited: [{ status: 429, headers: { 'retry-after': '120' } }],
    noHeader: [{ status: 429 }],
    unauthorized: [{ status: 401, headers: { 'retry-after': '300' } }],
  });
  const start = Date.now();
  const [limited, noHeader, unauthorized] = await Promise.all([
    f.run('limited'),
    f.run('noHeader'),
    f.run('unauthorized'),
  ]);
  const at = limited.captures.at(-1);
  assert.equal(limited.result.stopReason, 'error');
  assert.ok(at !== undefined && at >= start + 120_000 && at <= Date.now() + 120_000);
  assert.equal(noHeader.result.stopReason, 'error');
  assert.equal(unauthorized.result.stopReason, 'error');
  assert.ok(noHeader.captures.every((value) => value === undefined));
  assert.ok(unauthorized.captures.every((value) => value === undefined));
});

test('a later Pi retry replaces an earlier 429 with success, headerless error, or ordinary error', async (t) => {
  const first = { status: 429, headers: { 'retry-after-ms': '20' } };
  const f = await fixture(t, {
    success: [first, { status: 200 }],
    missing: [first, { status: 429 }],
    ordinary: [first, { status: 401 }],
    disconnect: [first, { status: 0 }],
    final: [first, { status: 429, headers: { 'retry-after': '120' } }],
  });
  const [success, missing, ordinary, disconnect, final] = await Promise.all([
    f.run('success', 1),
    f.run('missing', 1),
    f.run('ordinary', 1),
    f.run('disconnect', 1),
    f.run('final', 1),
  ]);
  assert.equal(success.result.stopReason, 'stop');
  assert.equal(missing.result.stopReason, 'error');
  assert.equal(ordinary.result.stopReason, 'error');
  assert.equal(disconnect.result.stopReason, 'error');
  assert.equal(final.result.stopReason, 'error');
  for (const entry of [success, missing, ordinary, disconnect]) {
    assert.ok(entry.captures.some((at) => at !== undefined));
    assert.equal(entry.captures.at(-1), undefined);
  }
  const known = final.captures.filter((at): at is number => at !== undefined);
  assert.equal(known.length, 2);
  assert.ok(known[1] - known[0] > 100_000);
  for (const path of ['success', 'missing', 'ordinary', 'disconnect', 'final']) {
    assert.equal(f.requests.filter((value) => value === path).length, 2);
  }
});

test('HTTP 429 capture works for the Responses and Anthropic adapters and ignores redirects', async (t) => {
  const reply = { status: 429, headers: { 'retry-after': '120' } };
  const f = await fixture(t, {
    responses: [reply],
    anthropic: [reply],
    redirect: [{ status: 307, headers: { location: '/target/v1/chat/completions', 'retry-after': '300' } }],
    target: [reply],
  });
  const [responses, anthropic, redirect] = await Promise.all([
    f.run('responses', 0, undefined, undefined, 'openai-responses'),
    f.run('anthropic', 0, undefined, undefined, 'anthropic-messages'),
    f.run('redirect'),
  ]);
  for (const entry of [responses, anthropic]) {
    assert.equal(entry.result.stopReason, 'error');
    assert.ok(entry.captures.at(-1) !== undefined);
  }
  assert.equal(redirect.result.stopReason, 'error');
  assert.ok(redirect.captures.every((at) => at === undefined));
  assert.ok(!f.requests.includes('target'));
});

test('aborting Pi during 429 backoff clears the captured reset and sends no retry', async (t) => {
  const controller = new AbortController();
  const f = await fixture(t, {
    cancelled: [{ status: 429, headers: { 'retry-after': '30' } }, { status: 200 }],
  });
  const cancelled = await f.run('cancelled', 1, controller.signal, (at) => {
    if (at !== undefined) setTimeout(() => controller.abort(), 20);
  });
  assert.equal(cancelled.result.stopReason, 'aborted');
  assert.ok(cancelled.captures.some((value) => value !== undefined));
  assert.equal(cancelled.captures.at(-1), undefined);
  assert.deepEqual(f.requests, ['cancelled']);
});
