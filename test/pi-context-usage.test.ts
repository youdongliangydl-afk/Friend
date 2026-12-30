import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { captureContext, takeContextStamp } from '../src/pi/context-capture';
import { nativeModel } from '../src/pi/model-config';
import { ContextDetails, contextReadings } from '../src/pi/renderer/ContextDetails';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { contextBinding } from '../src/pi/context-binding';
import { contextUsage, type ContextStamp } from '../src/pi/context-usage';
import { readHistoryView } from '../src/pi/engine-history';
import type { FromWorker, ToWorker } from '../src/pi/wire';

async function loadTrigger() {
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
      return next(url, context);
    },
  });
  const { ContextUsage } = await import('../src/pi/renderer/ContextUsage').finally(() => hooks.deregister());
  return ContextUsage;
}

function response(cacheRead: number, stamp?: Partial<ContextStamp>): SessionEntry {
  const message: AssistantMessage & { forestContext?: Partial<ContextStamp> } = {
    role: 'assistant', model: 'chat', provider: 'fixture', api: 'openai-completions',
    timestamp: 0, stopReason: 'toolUse', content: [],
    usage: {
      input: 60, output: 10, cacheRead, cacheWrite: 10, totalTokens: 80 + cacheRead,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...(stamp && { forestContext: stamp }),
  };
  return { id: 'a', parentId: null, timestamp: new Date(0).toISOString(), type: 'message', message };
}

test('context belongs to the measured model and branch, cache only to explicitly measured requests', () => {
  const binding = { model: 'chat', service: 'fixture-service', limit: 2048 };
  const current = response(20, { service: binding.service, limit: 2048, complete: true, cacheReported: true });
  const old = response(0);
  assert.equal(contextUsage([old]), undefined);
  const unreported = response(0, { service: binding.service, cacheReported: false });
  const measured = response(10, { service: binding.service, cacheReported: true });
  assert.equal(contextUsage([old, response(10)], binding), undefined, 'unbound legacy hits have no service');
  assert.deepEqual(contextUsage([old, unreported, measured, current], binding), {
    window: { tokens: 100, limit: 2048 },
    cache: { read: 30, input: 170, samples: 2, missing: 1 },
  });
  assert.equal(contextUsage([current], { ...binding, model: 'different' })?.window, undefined);
  assert.equal(contextUsage([current, old], binding)?.window, undefined);
  const zero = response(0, { service: binding.service, cacheReported: true });
  assert.equal(contextUsage([zero], binding)?.cache?.read, 0);
  assert.equal(contextUsage([zero]), undefined);
  const inherited = { ...current, id: 'inherited' };
  assert.deepEqual(contextUsage([inherited], binding, inherited.id), { window: { tokens: 100, limit: 2048 } });
  assert.deepEqual(contextUsage([inherited, zero], binding, inherited.id), contextUsage([zero], binding));
  assert.equal(contextUsage([inherited, zero], binding, 'gone')?.cache, undefined);
  const compact: SessionEntry = {
    type: 'compaction', id: 'b', parentId: 'a', timestamp: new Date(0).toISOString(),
    firstKeptEntryId: 'a', tokensBefore: 100, summary: 'short',
    usage: { input: 10, output: 5, cacheRead: 950, cacheWrite: 0, totalTokens: 965,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
  assert.deepEqual(contextUsage([current, compact], binding), { cache: { read: 20, input: 90, samples: 1, missing: 0 } });
  assert.deepEqual(contextReadings(contextUsage([old, unreported, measured, current, compact], binding)),
    { context: '未知', hit: '17.6%', fraction: undefined });
  assert.equal(contextUsage([current, compact, current], binding)?.window?.tokens, 100);
  assert.equal(contextUsage([response(-1, { ...binding, complete: true, cacheReported: true })], binding), undefined);
  const impossible = response(20, {
    service: binding.service, limit: 2048, complete: true,
    parts: { messages: 200, tools: 3, skills: 5, memory: 0, system: 1, other: 0 },
  });
  assert.deepEqual(contextUsage([impossible], binding)?.window, { tokens: 100, limit: 2048 });
});

test('profile, endpoint, protocol, provider and limit bind a window without leaking connection data', () => {
  const config = {
    baseUrl: 'http://127.0.0.1:12345/sample/v1/chat/completions', modelProfileId: 'first-profile',
    model: 'chat', provider: 'fixture-provider', contextWindow: 2048,
    apiKey: 'not-a-credential', headers: { 'X-Example': 'example-value' },
  };
  const binding = contextBinding(config);
  assert.ok(binding && /^[0-9a-f]{64}$/.test(binding.service));
  const row = response(20, { complete: true, cacheReported: true, service: binding.service, limit: binding.limit });
  assert.equal(contextUsage([row], binding)?.window?.tokens, 100);
  assert.equal(contextUsage([row])?.window, undefined);
  const legacy = response(20, { complete: true, cacheReported: true, limit: binding.limit });
  assert.equal(contextUsage([legacy], binding)?.window, undefined);
  assert.deepEqual(contextBinding({ ...config, id: config.modelProfileId, active: true, locked: true }), binding);
  const otherCredentials = { ...config, apiKey: 'different', headers: {} };
  assert.deepEqual(contextBinding(otherCredentials), binding);
  assert.doesNotMatch(JSON.stringify(row), /127\.0\.0\.1|first-profile|example-value|not-a-credential|fixture-provider/);
  for (const change of [
    { modelProfileId: 'second-profile' },
    { provider: 'second-provider' },
    { baseUrl: 'http://127.0.0.1:12345/other/v1' },
    { baseUrl: 'http://127.0.0.1:12345/sample/v1', api: 'openai-responses' as const },
    { contextWindow: 4096 },
  ]) {
    const changed = contextBinding({ ...config, ...change });
    assert.ok(changed);
    assert.equal(contextUsage([row], changed)?.window, undefined);
    assert.equal(contextUsage([row], changed)?.cache?.read, 'contextWindow' in change ? 20 : undefined);
  }
});

test('real Pi adapter collects request shares and cache evidence, worker and offline history agree',
  { timeout: 30000 }, async t => {
    const ContextUsage = await loadTrigger();
    const ring = (usage: ReturnType<typeof contextUsage>) =>
      renderToStaticMarkup(createElement(ContextUsage, { view: { contextUsage: usage } }));
    const workspace = mkdtempSync(join(tmpdir(), 'friend-context-'));
    const dataDir = join(workspace, 'session');
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      requests.push(body);
      const send = (choices: object[], usage?: object) => res.write('data: ' + JSON.stringify({
        id: 'fixture', model: 'chat', choices, usage,
      }) + '\n\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      send([{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      if (requests.length <= 3) send([], {
        prompt_tokens: 10000, completion_tokens: 200,
        ...(requests.length === 1 && { prompt_tokens_details: { cached_tokens: 4000, cache_write_tokens: 300 } }),
        ...(requests.length === 2 && { prompt_cache_hit_tokens: 0 }),
      });
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'], env: { HOME: workspace, PATH: process.env.PATH },
    });
    t.after(() => {
      child.kill();
      server.closeAllConnections();
      server.close();
      rmSync(workspace, { recursive: true, force: true });
    });
    const events: FromWorker[] = [];
    child.on('message', (event: FromWorker) => events.push(event));
    let cursor = 0;
    const send = (command: ToWorker) => child.send(command);
    async function wait<K extends FromWorker['type']>(type: K) {
      const signal = AbortSignal.timeout(20000);
      while (true) {
        while (cursor < events.length) {
          const event = events[cursor++];
          if (event.type === 'fatal') throw Error(event.error);
          if (event.type === type) return event as Extract<FromWorker, { type: K }>;
        }
        await once(child, 'message', { signal });
      }
    }
    const latest = () => events.findLast(e => e.type === 'context')?.contextUsage;
    const recall = 'Only projected into the first request. '.repeat(10);
    const baseUrl = 'http://127.0.0.1:' + address.port + '/v1/chat/completions';
    const initial = { model: 'chat', apiKey: 'fixture', baseUrl, contextWindow: 65536, modelProfileId: 'one' };
    let selected = initial;
    send({
      type: 'init', id: 'test', kind: 'chat', workspace, dataDir,
      config: initial,
      web: { provider: 'duckduckgo' }, system: 'Test system prompt.',
    });
    const ready = await wait('ready');
    const history = () => readHistoryView(ready.file, dataDir, workspace, ready.piSessionId,
      contextBinding(selected)).contextUsage;
    send({ type: 'send', id: '1', text: 'hello', recall, context: 'Transient task facts.'.repeat(16), mode: 'steer' });
    assert.equal((await wait('settled')).error, undefined);
    assert.match(requests[0], /Only projected into the first request/);
    assert.deepEqual(latest()?.cache, { input: 10000, read: 4000, samples: 1, missing: 0 });
    assert.deepEqual(contextReadings(latest()), { context: '16%', hit: '40.0%', fraction: 10200 / 65536 });
    assert.match(ring(latest()), /上下文窗口 16%，缓存命中率 40\.0%/);
    assert.equal(latest()?.window?.limit, 65536);
    assert.equal(latest()?.window?.tokens, 10200);
    const parts = latest()?.window?.parts;
    assert.ok(parts && parts.memory > 0 && parts.tools > 0 && parts.system > 0 && parts.other > 0);
    assert.equal(parts.skills, 0);
    assert.ok(parts.messages >= 200);
    assert.equal(Object.values(parts).reduce((sum, value) => sum + value, 0), 10200);
    assert.deepEqual(history(), latest());
    const raw = readFileSync(ready.file, 'utf8');
    assert.doesNotMatch(raw, /Only projected into the first request|Transient task facts/);
    assert.doesNotMatch(JSON.stringify(latest()), /Test system prompt|hello|done|Only projected/);

    assert.ok(!raw.includes(baseUrl));
    assert.equal(readHistoryView(ready.file, dataDir, workspace, ready.piSessionId).contextUsage?.window, undefined);
    for (const [index, change] of [
      { modelProfileId: 'two' }, { provider: 'second-service' },
      { baseUrl: baseUrl.replace('/v1/', '/other/v1/') }, { contextWindow: 131072 }, { model: 'next' },
      { model: 'next', contextWindow: 131072 },
    ].entries()) {
      selected = { ...initial, ...change };
      send({ type: 'model', id: 'change-' + index, config: selected });
      assert.equal((await wait('ack')).status, 'sent');
      assert.equal(latest()?.window, undefined);
      assert.deepEqual(contextReadings(latest()), {
        context: '未知',
        hit: selected.contextWindow !== initial.contextWindow && selected.model === initial.model ? '40.0%' : '未知',
        fraction: undefined,
      });
      assert.deepEqual(history(), latest());
    }
    assert.equal(requests.length, 1, 'switches must not probe or replay the request');
    for (const id of ['2', '3', '4']) {
      send({ type: 'send', id, text: '<text_memory>this is a user quote</text_memory>', mode: 'steer' });
      assert.equal((await wait('settled')).error, undefined);
      assert.deepEqual(history(), latest());
      assert.doesNotMatch(requests.at(-1)!, /forestContext|Only projected into the first request/);
      assert.deepEqual(latest()?.cache, { input: 10000, read: 0, samples: 1, missing: Number(id) - 2 });
      assert.equal(contextReadings(history()).hit, '0.0%');
      assert.equal(contextReadings(latest()).context, id === '4' ? '未知' : '8%');
      const live = ring(latest());
      assert.equal(live.replace(/<[^>]+>/g, ''), '0.0');
      assert.equal(ring(history()), live);
      assert.equal(requests.length, Number(id), 'reading context must not cause additional requests');
      if (id === '4') assert.equal(latest()?.window, undefined);
      else {
        assert.equal(latest()?.window?.limit, 131072);
        assert.equal(latest()?.window?.parts?.memory, 0);
      }
    }
    selected = initial;
    send({ type: 'model', id: 'restore', config: selected });
    assert.equal((await wait('ack')).status, 'sent');
    assert.deepEqual(history(), latest());
    assert.deepEqual(latest(), { cache: { read: 4000, input: 10000, samples: 1, missing: 0 } });
    assert.equal(ring(history()).replace(/<[^>]+>/g, ''), '40.0');
    assert.equal(requests.length, 4, 'restoring the original profile must not replay a request');
  });

test('non-chat adapters preserve split counters and separate a loaded skill from tool declarations', () => {
  const { model } = nativeModel({ model: 'fixture', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:12345/v1' });
  const context = normalizeContext({
    systemPrompt: 'Write plain text.',
    messages: [
      { role: 'user', content: 'Summarize the article.', timestamp: 0 },
      { role: 'toolResult', toolCallId: 'a', toolName: 'read_skill', content: [{ type: 'text', text: 'Explain the steps.' }],
        isError: false, timestamp: 1 },
      { role: 'toolResult', toolCallId: 'b', toolName: 'read', content: [{ type: 'text', text: 'Some article.' }],
        isError: false, timestamp: 2 },
    ],
  });
  for (const [api, events] of [
    ['openai-responses', [{ type: 'response.completed', response: { status: 'completed', usage: {
      input_tokens: 90, input_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 }, output_tokens: 10,
    } } }]],
    ['anthropic-messages', [{ type: 'message_start', message: { usage: {
      input_tokens: 60, cache_read_input_tokens: 20, cache_creation_input_tokens: 10,
    } } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } },
      { type: 'message_stop' }]],
    ['google-generative-ai', [{ candidates: [{ finishReason: 'STOP' }], usageMetadata: {
      promptTokenCount: 90, cachedContentTokenCount: 20, candidatesTokenCount: 7, thoughtsTokenCount: 3,
    } }]],
  ] as const) {
    const capture = captureContext({ ...model, api }, context);
    const message = response(20);
    assert.ok(message.type === 'message' && message.message.role === 'assistant');
    const result = message.message;
    if (api === 'google-generative-ai') Object.assign(result.usage, { input: 70, cacheWrite: 0 });
    let forwarded = 0;
    const options = capture.options({ onProviderStreamEvent: () => { forwarded++; } });
    for (const event of events) options.onProviderStreamEvent!(event, model);
    capture.finish(result);
    const stamp = takeContextStamp(result);
    assert.equal(takeContextStamp(result), undefined);
    assert.equal(forwarded, events.length);
    assert.ok(stamp?.complete && stamp.cacheReported);
    const parts = stamp.parts;
    assert.ok(parts && parts.skills > 0 && parts.tools > 0 && parts.messages > 0 && parts.system > 0);
    assert.equal(Object.values(parts).reduce((sum, value) => sum + value, 0), 100);
  }
});

test('context cache rounds token ratios half up to one decimal without losing ties or trailing zeros', () => {
  for (const [read, input, expected] of [
    [0, 100, '0.0%'], [1, 2000, '0.1%'], [87, 100, '87.0%'],
    [9944, 10000, '99.4%'], [9945, 10000, '99.5%'], [9994, 10000, '99.9%'],
    [9995, 10000, '100.0%'], [100, 100, '100.0%'],
    // The exact ratio is just below 99.95%, but read * 1000 / input as a Number is 999.5.
    [9_002_695_655_113_620, Number.MAX_SAFE_INTEGER, '99.9%'],
  ] as const) {
    const usage = { cache: { read, input, samples: 1, missing: 0 } };
    assert.deepEqual(contextReadings(usage), { context: '未知', hit: expected, fraction: undefined });
    const html = renderToStaticMarkup(createElement(ContextDetails, { usage }));
    assert.ok(html.includes('<span>缓存命中率</span><span>' + expected + '</span>'));
  }
});

test('invalid window and cache readings remain independently unknown without leaking bad counts into details', () => {
  const cache = { read: 0, input: 100, samples: 1, missing: 0 };
  const window = { tokens: 250, limit: 1000 };
  assert.deepEqual(contextReadings(undefined), { fraction: undefined, context: '未知', hit: '未知' });
  assert.deepEqual(contextReadings({ window: { ...window, tokens: 0 } }),
    { fraction: 0, context: '0%', hit: '未知' });
  for (const change of [
    { samples: 0 }, { samples: NaN }, { samples: -1 }, { missing: -1 }, { input: 0 }, { input: Infinity },
    { input: 1.2 }, { input: Number.MAX_SAFE_INTEGER + 1 }, { read: -1 }, { read: 101 }, { read: 1.2 }, { read: NaN },
  ]) {
    const usage = { window, cache: { ...cache, ...change } };
    assert.deepEqual(contextReadings(usage), { fraction: 0.25, context: '25%', hit: '未知' });
    const html = renderToStaticMarkup(createElement(ContextDetails, { usage }));
    assert.doesNotMatch(html, /读取|已报告|NaN|Infinity|∞/);
    assert.match(html, /250 \/ 1,000 Token/);
  }
  for (const change of [
    { limit: 0 }, { limit: Infinity }, { limit: -1 }, { limit: 100.4 },
    { tokens: -1 }, { tokens: 0.5 }, { tokens: NaN }, { tokens: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const usage = { window: { ...window, ...change }, cache };
    assert.deepEqual(contextReadings(usage), { fraction: undefined, context: '未知', hit: '0.0%' });
    const html = renderToStaticMarkup(createElement(ContextDetails, { usage, fullWindow: true }));
    assert.match(html, /上下文用量未知/);
    assert.match(html, /缓存命中率<\/span><span>0\.0%/);
    assert.doesNotMatch(html,/读取|输入 100|aria-description/);
    assert.doesNotMatch(html, /cu-fill|还剩|NaN|Infinity|∞/);
  }
});

test('context detail renders measured totals, six local shares and a concise cache reading, never fallback zero', () => {
  const usage = {
    window: { tokens: 320, limit: 1000, parts: { messages: 160, tools: 40, skills: 20, memory: 60, system: 24, other: 16 } },
    cache: { read: 90, input: 120, samples: 3, missing: 1 },
  };
  assert.deepEqual(contextReadings(usage), { context: '32%', hit: '75.0%', fraction: .32 });
  const html = renderToStaticMarkup(createElement(ContextDetails, { usage }));
  for (const label of ['消息', '工具', '技能', '系统提示词', '记忆', '其他', '缓存命中率']) assert.ok(html.includes(label));
  assert.doesNotMatch(html, /cu-source|加权|本地估算|回执|样本/);
  assert.doesNotMatch(html, /已报告|有效读数|读取|aria-description/);
  assert.match(html, /320 \/ 1,000 Token/);
  assert.match(html, /50\.0%/);
  assert.match(html, /width:32%/);
  assert.match(html, /75\.0%/);
  const detail = renderToStaticMarkup(createElement(ContextDetails, { usage, fullWindow: true }));
  assert.match(detail, /还剩 68% 可用/);
  assert.match(detail, /可用空间/);
  assert.match(detail, /16%/);
  assert.match(detail, /width:32%/);
  assert.doesNotMatch(detail, /50.0%/);
  const unknown = renderToStaticMarkup(createElement(ContextDetails, { usage: undefined }));
  assert.match(unknown, /未知/);
  assert.doesNotMatch(unknown, /[0-9]%|估算约/);
  assert.equal(contextReadings({ window: { tokens: 1, limit: 1000 } }).context, '<1%');
  assert.equal(contextReadings({ window: { tokens: 999, limit: 1000 } }).context, '>99%');
  assert.equal(contextReadings({ window: { tokens: 1001, limit: 1000 } }).context, '>100%');
  assert.deepEqual(contextReadings({ window: { tokens: 200, limit: 100 } }),
    { context: '200%', hit: '未知', fraction: 1 });
});

test('compact trigger is keyboard accessible and keeps a missing reading distinct from a measured zero', async () => {
  const ContextUsage = await loadTrigger();
  const unknown = renderToStaticMarkup(createElement(ContextUsage, { view: {} }));
  assert.match(unknown, /<button type="button"/);
  assert.match(unknown, /上下文窗口 未知，缓存命中率 未知/);
  assert.equal(unknown.replace(/<[^>]+>/g, ''), '—');
  const measured = renderToStaticMarkup(createElement(ContextUsage, { view: { contextUsage: {
    window: { tokens: 250, limit: 1000 }, cache: { read: 0, input: 225, samples: 1, missing: 0 },
  } } }));
  assert.match(measured, /上下文窗口 25%，缓存命中率 0\.0%/);
  assert.equal(measured.replace(/<[^>]+>/g, ''), '0.0');
  assert.match(measured, /stroke-dasharray="25 100"/);
  assert.match(measured, /aria-haspopup="dialog"/);
});


test('direct ring details include measured remaining space without changing the six local share denominators', () => {
  for (const [tokens, label] of [
    [10240, '还剩 92% 可用 · 117,760 Token'],
    [0, '还剩 100% 可用 · 128,000 Token'],
    [128000, '还剩 0% 可用 · 0 Token'],
    [128001, '还剩 0% 可用 · 0 Token'],
    [127999, '还剩 &lt;1% 可用 · 1 Token'],
  ] as const) {
    const html = renderToStaticMarkup(createElement(ContextDetails, { usage: { window: { tokens, limit: 128000 } } }));
    assert.ok(html.includes(label));
  }
  const html = renderToStaticMarkup(createElement(ContextDetails, { usage: undefined }));
  assert.match(html, /可用空间未知/);
  assert.doesNotMatch(html, /还剩|NaN|Infinity|[0-9]%/);
});
