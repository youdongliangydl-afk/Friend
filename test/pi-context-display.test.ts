import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { View } from '../src/pi/shared';
import { ContextDetails, contextReadings } from '../src/pi/renderer/ContextDetails';
import { MetricsInline, cachePercentText } from '../src/pi/renderer/SessionMetrics';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { ContextUsage } = await import('../src/pi/renderer/ContextUsage');
const { WorkUsage } = await import('../src/pi/renderer/WorkUsage');
styles.deregister();

const renderDetails = (usage: View['contextUsage'], fullWindow = false) =>
  renderToStaticMarkup(createElement(ContextDetails, { usage, fullWindow }));

test('one integer occupancy reading drives remaining percent without rounding the measured arc or remaining tokens', () => {
  for (const [used, label, available, count] of [
    [0, '0%', '100%', '10,000'],
    [1, '<1%', '&gt;99%', '9,999'],
    [50, '1%', '99%', '9,950'],
    [1250, '13%', '87%', '8,750'],
    [2849, '28%', '72%', '7,151'],
    [2850, '29%', '71%', '7,150'],
    [2851, '29%', '71%', '7,149'],
    [9950, '>99%', '&lt;1%', '50'],
    [10000, '100%', '0%', '0'],
    [10001, '>100%', '0%', '0'],
    [13050, '131%', '0%', '0'],
  ] as const) {
    const usage = { window: { tokens: used, limit: 10000 } };
    const { context, fraction } = contextReadings(usage);
    assert.equal(context, label);
    assert.equal(fraction, Math.min(1, used / 10000));
    const direct = renderDetails(usage);
    assert.ok(direct.includes(`还剩 ${available} 可用 · ${count} Token`), direct);
    const inline = renderDetails(usage, true);
    assert.ok(inline.includes(`还剩 ${available} 可用`));
    assert.ok(inline.includes(`可用空间</dt><dd>${available}</dd>`));
  }
  const max = Number.MAX_SAFE_INTEGER;
  // Just below 50.5%, which a Number can round up before display.
  const near = Number(BigInt(max) * 505n / 1000n);
  assert.equal(contextReadings({ window: { tokens: near, limit: max } }).context, '50%');
  assert.equal(contextReadings({ window: { tokens: near + 1, limit: max } }).context, '51%');
  assert.equal(contextReadings({ window: { tokens: max, limit: 1 } }).context, '900719925474099100%');
});

test('scoped cache uses exact input weighting in ring and compact footer, including half ties and large counts', () => {
  for (const [read, input, fixed, compact] of [
    [0, 10000, '0.0%', '0%'],
    [1, 10000, '0.0%', '<0.1%'],
    [9945, 10000, '99.5%', '99.5%'],
    [9995, 10000, '100.0%', '>99.9%'],
    [10000, 10000, '100.0%', '100%'],
    [409827566090715, Number.MAX_SAFE_INTEGER, '4.5%', '4.5%'],
    [9002695655113620, Number.MAX_SAFE_INTEGER, '99.9%', '99.9%'],
  ] as const) {
    const cache = { read, input, samples: 3, missing: 1 };
    assert.equal(cachePercentText(cache), compact);
    assert.equal(contextReadings({ cache }).hit, fixed);
    const details = renderDetails({ cache });
    assert.match(details, /当前分支.*主模型.*服务.*输入.*加权/);
    assert.match(details, /仅统计主模型已报告的 3 次请求/);
    assert.ok(details.includes(`读取 ${read.toLocaleString('en-US')} / 输入 ${input.toLocaleString('en-US')} Token`));
  }
});

test('session-wide totals, costs and estimates cannot fill a missing scoped reading', () => {
  const metrics = { total: 5000, cacheHitPercent: 90, cacheReadTotal: 3600, inputTotal: 4000, cost: 42.71 };
  const view: View = {
    session: {
      id: 'sample', kind: 'chat', title: 'sample', workspace: '', model: 'sample', created: 0,
      updated: 0, permission: 'ask', pinned: false, archived: false, status: 'idle',
    },
    messages: [], delta: '', pending: [], queue: [], tools: [],
    context: { percent: 44, tokens: 440, contextWindow: 1000 },
    metrics,
  };
  const ring = () => renderToStaticMarkup(createElement(ContextUsage, { view }));
  const work = () => renderToStaticMarkup(createElement(WorkUsage, { view }));
  assert.match(ring(), /上下文窗口 未知，缓存命中率 未知/);
  assert.doesNotMatch(work(), /缓存命中|90%|42.71/);
  assert.match(work(), /会话累计 Token 用量 · 5,000 tok/);
  view.contextUsage = {
    window: { tokens: 2850, limit: 10000 },
    cache: { read: 160, input: 1000, samples: 2, missing: 0 },
  };
  assert.match(ring(), /上下文窗口 29%，缓存命中率 16.0%/);
  assert.match(ring(), /最近一次有效主请求占会话配置窗口/);
  assert.match(renderDetails(view.contextUsage), /最近一次有效主请求.*会话配置窗口 2,850 \/ 10,000 Token/);
  assert.match(renderDetails(view.contextUsage, true), /未填写窗口时默认使用 32,768 Token/);
  assert.match(work(), /当前分支主模型缓存命中率 16%/);
  assert.match(renderToStaticMarkup(createElement(MetricsInline, { view })), /会话缓存命中 90%/);
  assert.doesNotMatch(renderDetails(view.contextUsage), /44%|90%|42.71|5,000/);
  assert.match(renderDetails(view.contextUsage), /读取 160 \/ 输入 1,000 Token/);
});
