import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { SessionEntry, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { sessionMetrics } from '../src/pi/session-metrics';
import { readHistoryView } from '../src/pi/engine-history';
import { MetricsInline } from '../src/pi/renderer/SessionMetrics';
import type { View } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';

const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const entryTime = new Date(0).toISOString();
function assistant(
  id: string,
  parentId: string | null,
  fields: Partial<AssistantMessage> & {
    forestFirstOutputMs?: number;
  } = {},
): SessionMessageEntry {
  return {
    id,
    parentId,
    type: 'message',
    timestamp: entryTime,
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
  };
}
const compaction: SessionEntry = {
  type: 'compaction',
  id: 'summary',
  parentId: 'a',
  timestamp: entryTime,
  firstKeptEntryId: 'a',
  tokensBefore: 100,
  summary: 'summary',
  usage: usage(30, 5),
};

test('Pi metrics aggregate native entry usage, including invisible tool-only calls and compactions', (t) => {
  const first = assistant('a', null, { forestFirstOutputMs: 250 });
  const retry = assistant('b', 'summary', { stopReason: 'error', usage: usage(0, 0) });
  const finished = assistant('c', 'b', {
    stopReason: 'stop',
    usage: usage(10, 5, 20),
    forestFirstOutputMs: 400,
  });
  const warm: SessionEntry = {
    type: 'usage',
    id: 'warm',
    parentId: 'c',
    timestamp: entryTime,
    kind: 'cache_warm',
    provider: 'test',
    model: 'test',
    usage: usage(10, 0),
  };
  const rows = [first, compaction, retry, finished, warm];
  const actual = sessionMetrics(rows, rows);
  assert.equal(actual.total, 180);
  assert.equal(actual.latest?.usage?.total, 35);
  assert.equal(actual.latest?.firstOutputMs, 400);
  assert.equal(actual.latest?.durationMs, 2000);

  const dir = mkdtempSync(join(tmpdir(), 'friend-metrics-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture_history.jsonl');
  writeFileSync(
    file,
    [{ type: 'session', id: 'history', cwd: dir, timestamp: entryTime }, ...rows]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  const restored = readHistoryView(file, dir, dir, 'history');
  assert.deepEqual(restored.metrics, actual);
  // Nothing relies on the visible transcript. Empty tool-call messages are excluded by displayMessage.
  assert.ok(restored.messages.length < rows.length);
});

test('failed retry, missing provider usage, invalid timing, and selected branch stay distinct', () => {
  const first = assistant('a', null, { forestFirstOutputMs: 250 });
  const failed = assistant('b', 'a', { stopReason: 'error', usage: usage(0, 0), forestFirstOutputMs: 40 });
  const third = assistant('c', 'a', { durationMs: 50, forestFirstOutputMs: 100 });
  assert.deepEqual(sessionMetrics([], []), { total: undefined, latest: undefined });
  const retry = sessionMetrics([first, failed], [first, failed]);
  assert.equal(retry.total, 100);
  assert.deepEqual(retry.latest, { usage: undefined, durationMs: undefined, firstOutputMs: undefined });
  const switched = sessionMetrics([first, failed, third], [first, third]);
  assert.equal(switched.total, 200);
  assert.equal(switched.latest?.firstOutputMs, undefined);
  assert.equal(switched.latest?.durationMs, 50);
});

function view(patch: Partial<View> = {}): View {
  return {
    session: {
      id: 'chat',
      kind: 'chat',
      title: 'test',
      workspace: '',
      model: 'test',
      created: 0,
      updated: 0,
      permission: 'ask',
      pinned: false,
      archived: false,
      status: 'idle',
    },
    messages: [],
    delta: '',
    pending: [],
    queue: [],
    tools: [],
    ...patch,
  };
}
const metricsFooter = (value: View, showUsage = true, showContext = true) =>
  renderToStaticMarkup(createElement(MetricsInline, { view: value, showUsage, showContext }));

test('static metrics footer renders gauge, usage cache hit and context ring without interactive details', () => {
  const data = view({
    context: { contextWindow: 1000, tokens: 150, percent: 15 },
    metrics: {
      total: 1_125_000_000,
      rounds: 38,
      steps: 2928,
      tokensPerSecond: 216,
      cacheHitPercent: 99.6,
      latest: { usage: { ...usage(20, 10, 60, 10), total: 100 }, durationMs: 2000, firstOutputMs: 250 },
    },
  });
  const footer = metricsFooter(data);
  assert.match(footer, /^<span[^>]*class="[^"]*pi-metrics-inline/);
  assert.match(footer, /class="pi-metrics-gauge"/);
  assert.match(footer, /38 轮/);
  assert.match(footer, /2928 步/);
  assert.match(footer, /216(?:\.0)? tok\/s/);
  assert.match(footer, /class="pi-metrics-total"/);
  assert.match(footer, /1125M tok/);
  assert.match(footer, /缓存命中 99\.6%/);
  assert.match(footer, /class="pi-context-meter"/);
  assert.match(footer, /15%/);
  assert.doesNotMatch(
    footer,
    /<button|aria-haspopup|role="dialog"|pi-popover|pi-context-popover|pi-metrics-popover|<details|<summary/,
  );
  assert.doesNotMatch(footer, /\stitle="/);

  const noUsage = metricsFooter(data, false, true);
  assert.doesNotMatch(noUsage, /pi-metrics-total|1125M tok|缓存命中/);
  assert.match(noUsage, /pi-context-meter/);
  assert.match(noUsage, /15%/);

  const noContext = metricsFooter(data, true, false);
  assert.doesNotMatch(noContext, /pi-context-meter|15%/);
  assert.match(noContext, /pi-metrics-gauge/);
  assert.match(noContext, /pi-metrics-total/);
  assert.match(noContext, /1125M tok/);

  const neither = metricsFooter(data, false, false);
  assert.doesNotMatch(neither, /pi-metrics-total|pi-context-meter|1125M tok|缓存命中|15%/);
});

test('static metrics prefer context.percent and only show metrics with real data', () => {
  const preferred = metricsFooter(
    view({
      context: { contextWindow: 1000, tokens: 150, percent: 15 },
      metrics: { total: 100, contextPercent: 42 },
    }),
  );
  assert.match(preferred, /pi-metrics-total/);
  assert.match(preferred, /100 tok/);
  assert.match(preferred, /pi-context-meter/);
  assert.match(preferred, /15%/);
  assert.doesNotMatch(preferred, /42%/);
  assert.doesNotMatch(preferred, /pi-metrics-gauge|缓存命中/);

  const fallback = metricsFooter(
    view({
      context: { contextWindow: 1000, tokens: 150, percent: null },
      metrics: { contextPercent: 42 },
    }),
  );
  assert.match(fallback, /pi-context-meter/);
  assert.match(fallback, /42%/);
  assert.doesNotMatch(fallback, /pi-metrics-gauge|pi-metrics-total/);

  const partial = metricsFooter(
    view({
      metrics: { rounds: 3, steps: 7, tokensPerSecond: 12.5 },
    }),
  );
  assert.match(partial, /3 轮/);
  assert.match(partial, /7 步/);
  assert.match(partial, /12\.5 tok\/s/);
  assert.doesNotMatch(partial, /pi-metrics-total|pi-context-meter|缓存命中/);
});

test('static metrics omit missing counters instead of showing unknown placeholders', () => {
  const message = assistant('a', null, { usage: usage(20, 10), durationMs: undefined });
  const footer = metricsFooter(
    view({
      context: { contextWindow: 65536, tokens: null, percent: null },
      metrics: sessionMetrics([message], [message]),
    }),
  );
  assert.match(footer, /pi-metrics-total/);
  assert.match(footer, /30 tok/);
  assert.match(footer, /缓存命中 0%/);
  assert.match(footer, /1 步/);
  assert.doesNotMatch(footer, /—|未知|暂无|tok\/s|pi-context-meter/);
  assert.doesNotMatch(footer, /<button|aria-haspopup|role="dialog"|pi-popover/);
});

test(
  'real Pi SDK worker records streamed first-output timing and provider usage and restores the same counters',
  { timeout: 20000 },
  async (t) => {
    const workspace = mkdtempSync(join(tmpdir(), 'friend-metrics-sdk-'));
    const dataDir = join(workspace, 'session');
    const baseSystem = 'Fixture system: follow these stable instructions carefully and concisely.';
    const memoryContext = 'Fixture memory: remember the blue lantern for this request.';
    assert.ok(memoryContext.length < baseSystem.length);
    const fullSystem = `${baseSystem}\n${memoryContext}`;
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
        /* drain fixture request */
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: object, finish_reason: string | null = null) =>
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'sample',
              model: 'fixture-model',
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            '\n\n',
        );
      send({ role: 'assistant' });
      await delay(40);
      send({ content: 'hello' });
      await delay(100);
      send({}, 'stop');
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'sample',
            model: 'fixture-model',
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 40 },
            },
          }) +
          '\n\n',
      );
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: { HOME: workspace, PATH: process.env.PATH },
    });
    t.after(() => child.kill());
    const events: FromWorker[] = [];
    child.on('message', (event: FromWorker) => events.push(event));
    const send = (cmd: ToWorker) => child.send(cmd);
    async function waitFor<K extends FromWorker['type']>(type: K) {
      const signal = AbortSignal.timeout(15000);
      while (!signal.aborted) {
        const fatal = events.find((event) => event.type === 'fatal');
        if (fatal) throw Error(fatal.error);
        const event = events.find((event): event is Extract<FromWorker, { type: K }> => event.type === type);
        if (event) return event;
        await delay(10);
      }
      throw Error(`worker did not emit ${type} (${events.map((event) => event.type).join(', ')})`);
    }
    send({
      type: 'init',
      id: 'test',
      kind: 'chat',
      workspace,
      dataDir,
      config: {
        model: 'fixture-model',
        apiKey: 'fixture-only',
        baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        contextWindow: 65536,
      },
      web: { provider: 'duckduckgo' },
      system: fullSystem,
    });
    const ready = await waitFor('ready');
    send({ type: 'send', id: 'prompt', text: 'ping', mode: 'steer' });
    const settled = await waitFor('settled');
    assert.equal(settled.error, undefined);
    const latest = events.findLast((event) => event.type === 'context');
    assert.equal(latest?.type, 'context');
    assert.equal(latest.metrics?.total, 120);
    assert.deepEqual(latest.metrics?.latest?.usage, {
      input: 60,
      cacheRead: 40,
      cacheWrite: 0,
      output: 20,
      total: 120,
    });
    const first = latest.metrics?.latest?.firstOutputMs;
    const duration = latest.metrics?.latest?.durationMs;
    assert.ok(
      first !== undefined && duration !== undefined && first >= 0 && first <= duration,
      JSON.stringify(latest),
    );
    assert.equal(latest.usage?.contextWindow, 65536);
    const footer = metricsFooter(view({ metrics: latest.metrics, context: latest.usage }));
    assert.match(footer, /120 tok/);
    assert.match(footer, /tok\/s/);
    assert.match(footer, /缓存命中 40%/);
    assert.doesNotMatch(footer, /上次输入构成|记忆|pi-popover|<button/);
    const wirePayload = JSON.stringify(events);
    assert.equal(wirePayload.includes(baseSystem), false);
    assert.equal(wirePayload.includes(memoryContext), false);
    assert.deepEqual(
      readHistoryView(ready.file, dataDir, workspace, ready.piSessionId).metrics,
      latest.metrics,
    );
  },
);
