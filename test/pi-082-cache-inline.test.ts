import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { View } from '../src/pi/shared';
import { MetricsInline } from '../src/pi/renderer/SessionMetrics';

function view(kind: View['session']['kind'], metrics?: View['metrics']): View {
  return {
    session: {
      id: 's1',
      kind,
      title: 'test',
      workspace: '/workspace',
      created: 0,
      updated: 0,
      model: 'test',
      permission: 'auto',
      pinned: false,
      archived: false,
      status: 'idle',
    },
    messages: [],
    delta: '',
    pending: [],
    queue: [],
    tools: [],
    ...(metrics === undefined ? {} : { metrics }),
  };
}

function render(kind: View['session']['kind'], metrics?: View['metrics']) {
  return renderToStaticMarkup(createElement(MetricsInline, { view: view(kind, metrics) }));
}

test('ordinary chat exposes real cumulative and latest cache counts in native accessible text', () => {
  const html = render('chat', {
    total: 9999,
    cacheHitPercent: 72,
    inputTotal: 1250,
    cacheReadTotal: 900,
    latest: { usage: { input: 70, output: 999, cacheRead: 180, cacheWrite: 50, total: 999 } },
  } as View['metrics']);
  assert.match(html, /title="本会话累计命中输入 900 \/ 1250 tokens（含缓存写入，不含输出）；最近一次模型请求命中率 60%"/);
  assert.match(html, /aria-label="本会话累计命中输入 900 \/ 1250 tokens（含缓存写入，不含输出）；最近一次模型请求命中率 60%"/);
  assert.match(html, /class="pi-metrics-total"/);
  assert.doesNotMatch(html, /<(button|details|dialog)[ >]/);
});

test('cache hints are absent for other session kinds and incomplete or empty cumulative data', () => {
  const metrics = {
    total: 100,
    cacheHitPercent: 50,
    inputTotal: 200,
    cacheReadTotal: 100,
  } as View['metrics'];
  assert.doesNotMatch(render('assistant', metrics), /title=|aria-label=/);
  assert.doesNotMatch(render('task', metrics), /title=|aria-label=/);
  assert.doesNotMatch(render('chat', { total: 100, cacheHitPercent: 50 }), /title=|aria-label=/);
  assert.doesNotMatch(
    render('chat', { total: 100, cacheHitPercent: 0, inputTotal: 100 }),
    /title=|aria-label=/,
  );
  assert.doesNotMatch(
    render('chat', { total: 100, cacheHitPercent: 100, inputTotal: 100, cacheReadTotal: 101 }),
    /title=|aria-label=/,
  );
  assert.doesNotMatch(render('chat', { inputTotal: 100, cacheReadTotal: 0 } as View['metrics']), /title=|aria-label=/);
});

test('latest hit rate omits output and unavailable latest usage without affecting cumulative hint', () => {
  const cumulative = { cacheHitPercent: 40, inputTotal: 1000, cacheReadTotal: 400 } as View['metrics'];
  const html = render('chat', {
    ...cumulative,
    latest: { usage: { input: 0, output: 123, cacheRead: 0, cacheWrite: 0, total: 123 } },
  });
  assert.match(html, /title="本会话累计命中输入 400 \/ 1000 tokens（含缓存写入，不含输出）"/);
  assert.doesNotMatch(html, /最近一次/);

  const latestZero = render('chat', {
    ...cumulative,
    latest: { usage: { input: 50, output: 999, cacheRead: 0, cacheWrite: 50, total: 1099 } },
  });
  assert.match(latestZero, /；最近一次模型请求命中率 0%"/);
});

test('negative, fractional, unsafe and non-finite counts never produce a cache hint', () => {
  for (const metrics of [
    { inputTotal: -1, cacheReadTotal: 0 },
    { inputTotal: 1.5, cacheReadTotal: 0 },
    { inputTotal: Number.MAX_SAFE_INTEGER + 1, cacheReadTotal: 0 },
    { inputTotal: 100, cacheReadTotal: Number.NaN },
  ]) {
    assert.doesNotMatch(render('chat', { ...metrics, cacheHitPercent: 0 } as View['metrics']), /title=|aria-label=/);
  }
});

test('visible percentages do not round small positive values to zero or values below 100 to 100', () => {
  const small = render('chat', { total: 1001, cacheHitPercent: 0.01 });
  assert.match(small, /缓存命中 &lt;0\.1%/);
  assert.doesNotMatch(small, /缓存命中 0%/);
  const almost = render('chat', { total: 1001, cacheHitPercent: 99.99 });
  assert.match(almost, /缓存命中 &gt;99\.9%/);
  assert.doesNotMatch(almost, /缓存命中 100%/);
  assert.match(render('chat', { total: 1001, cacheHitPercent: 0 }), /缓存命中 0%/);
  assert.match(render('chat', { total: 1001, cacheHitPercent: 100 }), /缓存命中 100%/);
});

test('latest rate uses the same non-rounding boundaries', () => {
  const small = render('chat', {
    cacheHitPercent: 100 / 1001,
    inputTotal: 1001,
    cacheReadTotal: 1,
    latest: { usage: { input: 999999, output: 1, cacheRead: 1, cacheWrite: 0, total: 1000001 } },
  } as View['metrics']);
  assert.match(small, /最近一次模型请求命中率 &lt;0\.01%/);
  const almost = render('chat', {
    cacheHitPercent: (10000 * 100) / 10001,
    inputTotal: 10001,
    cacheReadTotal: 10000,
    latest: { usage: { input: 1, output: 1, cacheRead: 9999, cacheWrite: 0, total: 10001 } },
  } as View['metrics']);
  assert.match(almost, /最近一次模型请求命中率 99\.99%/);
});
