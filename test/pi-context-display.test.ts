import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { View } from '../src/pi/shared';
import { ContextDetails, contextReadings } from '../src/pi/renderer/ContextDetails';
import { ComposerMetrics, MetricsInline, cachePercentText } from '../src/pi/renderer/SessionMetrics';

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
    assert.ok(details.includes('<span>缓存命中率</span><span>'+fixed+'</span>'));
    for(const html of [details,renderDetails({cache},true)])
      assert.doesNotMatch(html,/读取|样本|加权|已报告|当前分支|有效读数|aria-description|title=|cu-source/);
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
  assert.doesNotMatch(work(), /缓存命中|16%|90%/);
  const toolbar = renderToStaticMarkup(createElement(ComposerMetrics, { view }));
  assert.doesNotMatch(toolbar, /缓存命中|16%|90%/);
  assert.doesNotMatch(ring(), /aria-description|title=|加权|样本|回执/);
  for(const html of [renderDetails(view.contextUsage),renderDetails(view.contextUsage,true)]){
    assert.match(html,/已用 2,850 \/ 10,000 Token/);
    assert.doesNotMatch(html,/cu-source|上报|回执|默认使用|加权|样本|读取|aria-description/);
  }
  assert.match(renderToStaticMarkup(createElement(MetricsInline, { view })), /会话缓存命中 90%/);
  assert.doesNotMatch(renderDetails(view.contextUsage), /44%|90%|42.71|5,000/);
});

test('both detail surfaces keep names and values without moving sample information into hidden text',()=>{
  const window={tokens:80000,limit:1000000,parts:{messages:50000,tools:10000,system:12000,memory:2000,skills:3000,other:3000}};
  const cache={read:12000,input:24000,samples:3,missing:3};
  for(const fullWindow of [false,true]){
    const html=renderDetails({window,cache},fullWindow);
    assert.ok(html.includes('<span>缓存命中率</span><span>50.0%</span>'));
    assert.doesNotMatch(html,/aria-description|cu-source|已报告|缺少|样本|读取 |\/ 输入|回执|加权|次请求|按整个|分项为/);
    assert.equal(html,renderDetails({window,cache:{...cache,samples:6,missing:0}},fullWindow));
    for(const label of ['消息','工具','技能','系统提示词','记忆','其他'])assert.ok(html.includes(label));
    assert.ok(renderDetails({window,cache:{...cache,read:0}},fullWindow).includes('>0.0%</span>'));
    assert.ok(renderDetails({window,cache:{...cache,read:24001}},fullWindow).includes('>未知</span>'));
  }
});
