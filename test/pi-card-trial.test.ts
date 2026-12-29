import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { readGeneratedUI, validateGeneratedUI, type GeneratedCalculator } from '../src/pi/generated-ui';
import { toolFactory } from '../src/pi/tool-execution';
import { addGeneratedUITool } from '../src/pi/tool-ui';
import { applyTrial, changeTrial, initialTrial, restoreTrial, trialDelta, trialPreview } from '../src/pi/renderer/card-trial';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { GeneratedUI } = await import('../src/pi/renderer/GeneratedUI').finally(() => styles.deregister());

const schedule: GeneratedCalculator = {
  title: '彩排人数', kind: 'calculator',
  sliders: [{ id: 'wed', label: '周三人数', unit: '人', min: 10, max: 24, step: 1, value: 16, trial: 20 }],
  metrics: [{ label: '周三', formula: 'wed', unit: '人' }],
  trend: [{ label: '周一', value: 12 }, { label: '周二', value: 14 }, { label: '周三', value: 'wed' },
    { label: '周四', value: 18 }, { label: '周五', value: 16 }],
};
const budget: GeneratedCalculator = {
  title: '印刷费', kind: 'calculator',
  sliders: [{ id: 'price', label: '单价', unit: '元', min: 5, max: 30, step: 1, value: 12 }],
  metrics: [{ label: '总金额', formula: '18 * price', unit: '元' }],
};

function render(text: string) {
  return renderToStaticMarkup(h(GeneratedUI, {
    sessionId: 'demo', message: { role: 'tool', id: 'demo-trial', at: 0, text, tool: 'show_ui' },
    onDraft: () => assert.fail('No implicit draft'),
  }));
}

test('show_ui returns validated what-if receipts and history renders only the changed point with its original', async () => {
  const definitions: ToolDefinition[] = [];
  addGeneratedUITool(toolFactory({ workspace: '/unused' }, () => true, definitions));
  const [tool] = definitions;
  assert.match(tool.description, /trial.*trend/);
  const reply = await tool.execute('trial', schedule, undefined, undefined, undefined as never);
  assert.equal(reply.isError, false);
  const content = reply.content[0];
  assert.equal(content.type, 'text');
  const text = content.text;
  assert.deepEqual(readGeneratedUI(text), schedule);
  const html = render(text);
  assert.equal(html.match(/class="pi-trial-change"/g)?.length, 1);
  assert.equal(html.match(/class="pi-trial-original"/g)?.length, 1);
  assert.match(html, /原值 16 人 → 试算 20 人/);
  assert.match(html, /pi-trial-delta[^>]*>\+4 人/);
  assert.match(html, /data-generated-slider="wed"[^>]*value="20"/);
  assert.match(html, /data-generated-number="wed"[^>]*value="20"/);
  assert.doesNotMatch(html, /data-generated-apply[^>]*disabled/);
  const fixed = render(JSON.stringify({ ...schedule, sliders: [{ ...schedule.sliders[0], trial: 16 }] }));
  assert.doesNotMatch(fixed, /pi-trial-(change|original)/);
  assert.match(fixed, /data-generated-apply[^>]*disabled/);
});

test('missing values leave gaps, multiple points can change, labels and units stay data', () => {
  const html = render(JSON.stringify({
    ...schedule,
    sliders: [...schedule.sliders, { ...schedule.sliders[0], id: 'fri', label: '周五人数', trial: 12 }],
    trend: [
      { label: '<svg onload=alert()>', value: 'wed' }, { label: '周四', value: null }, { label: '周五', value: 'fri' },
    ],
  }));
  assert.equal(html.match(/class="pi-trial-change"/g)?.length, 2);
  assert.doesNotMatch(html, /pi-generated-series-line|<svg onload/);
  assert.match(html, /周四 · 未知/);
  assert.match(html, /周五 · 原值 16 人 → 试算 12 人/);
});

test('invalid trends and trial values fail both at generation and when reading persisted content', () => {
  const first = schedule.trend![0];
  for (const change of [
    { trend: [first, { label: '周三', value: 'unknown' }] },
    { trend: [first, { label: '周三', value: 'wed', script: 'alert()' }] },
    { trend: [first, { label: '周三', value: 'wed + 1' }] },
    { trend: [first, { label: '周三', value: 17 }] },
    { trend: [first, { label: first.label, value: 'wed' }] },
    { trend: [{ label: '周三', value: 'wed' }] },
    { trend: [{ label: '周三', value: 'wed' }, { label: '单价', value: 'price' }],
      sliders: [...schedule.sliders, ...budget.sliders] },
    ...[9, 20.1, 25, '14', null].map(trial => ({ sliders: [{ ...schedule.sliders[0], trial }] })),
  ]) {
    const invalid = { ...schedule, ...change };
    assert.throws(() => validateGeneratedUI(invalid));
    assert.equal(readGeneratedUI(JSON.stringify(invalid)), undefined);
    assert.equal(render(JSON.stringify(invalid)), '');
  }
});

test('restore discards proposed changes, apply advances the local baseline exactly once, the original receipt survives', () => {
  const starting = structuredClone(schedule);
  const trial = initialTrial(schedule);
  assert.equal(trialPreview(schedule, trial).canApply, true);
  const reset = restoreTrial(trial);
  assert.deepEqual(trialPreview(schedule, reset).values, [16]);
  assert.equal(trialPreview(schedule, reset).canApply, false);
  const next = changeTrial(schedule, reset, 0, '21');
  assert.deepEqual(next.baseline, [16]);
  const applied = applyTrial(schedule, next);
  assert.deepEqual(applied.baseline, [21]);
  assert.equal(applyTrial(schedule, applied), applied);
  assert.deepEqual(restoreTrial(changeTrial(schedule, applied, 0, '18')).inputs[0], { raw: '21', value: 21 });
  assert.deepEqual(schedule, starting);
});

test('budget updates both results and signed difference, invalid input keeps previous value but prevents applying', () => {
  const original = initialTrial(budget);
  assert.equal(trialPreview(budget, original).canApply, false);
  const trial = changeTrial(budget, original, 0, '14');
  const preview = trialPreview(budget, trial);
  assert.deepEqual(preview.original, [216]);
  assert.deepEqual(preview.results, [252]);
  assert.equal(trialDelta(preview.original[0], preview.results[0], '元'), '+36 元');
  for (const raw of ['', 'NaN', '4', '31', '14.5']) {
    const invalid = changeTrial(budget, trial, 0, raw);
    assert.deepEqual(trialPreview(budget, invalid).results, [252]);
    assert.equal(trialPreview(budget, invalid).ready, false);
    assert.equal(applyTrial(budget, invalid), invalid);
    assert.deepEqual(restoreTrial(invalid), original);
  }
  assert.equal(trialDelta(100.2, 100.3, '元'), '+0.1 元');
  assert.equal(trialDelta(0.3, 0.1, '元', 2), '−0.20 元');
  assert.equal(trialDelta(1, 1.0001, '元', 2), '小于显示精度');
  assert.equal(trialDelta(-1e308, 1e308), '差额超出范围');
});

test('a single invalid result prevents applying any input, including zero-divisor and multiple sliders', () => {
  const card: GeneratedCalculator = {
    ...budget, sliders: [...budget.sliders, { ...schedule.sliders[0], trial: undefined }],
    metrics: [...budget.metrics, { label: '比例', formula: 'price / (wed - 18)' }],
  };
  const trial = changeTrial(card, changeTrial(card, initialTrial(card), 0, '14'), 1, '18');
  assert.deepEqual(trialPreview(card, trial).results, [252, null]);
  assert.equal(trialPreview(card, trial).canApply, false);
  assert.equal(applyTrial(card, trial), trial);
  assert.equal(trialDelta(null, 12), '无法比较');
});
