import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { GeneratedTable } from '../src/pi/generated-ui';
import { lineChartFrame } from '../src/pi/renderer/line-chart';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const { InteractiveCard } = await import('../src/pi/renderer/GeneratedUI').finally(() => styles.deregister());
const labels = Array.from({ length: 6 }, (_, i) => ({ name: '时段 ' + i, number: (12 + i) + ' 件' }));
const ticks = ['0', '6', '12', '18', '24'];

test('line axis reserves space for a full leading label and keeps six point centres stable', () => {
  const frame = lineChartFrame(722, ticks, labels);
  assert.equal(frame.width, 722);
  assert.equal(frame.x(0), 76);
  assert.equal(frame.x(5), 668);
  // Reserve a 92px label plus 6px clearance even when unselected text expands.
  assert.ok(frame.x(0) - frame.axisX >= 52);
  assert.ok(frame.width - frame.x(5) >= 54);
  assert.ok(frame.axisX > 16);
});

test('wide labels and axis values expand the scrollable plot instead of overlapping neighbours', () => {
  const wide = labels.map(label => ({ ...label, number: '10,000 千瓦时' }));
  for (const available of [0, 264, 520, 1050]) {
    const frame = lineChartFrame(available, ['-0.0001225', '0', '4.501e-8'], wide);
    assert.ok(frame.axisX >= 84);
    assert.ok(frame.x(0) - frame.axisX > 60);
    assert.ok(frame.width - frame.x(5) > 60);
    for (let i = 1; i < wide.length; i++) assert.ok(frame.x(i) - frame.x(i - 1) >= 130);
  }
  const single = lineChartFrame(320, ticks, labels.slice(0, 1));
  assert.ok(Number.isFinite(single.x(0)) && single.x(0) > single.axisX + 60);
});

test('each accessible line button is centred on its hit circle, never on the category or number', () => {
  const card: GeneratedTable = {
    kind: 'table', title: '库存趋势', view: 'line',
    columns: [{ label: '时段', type: 'text' }, { label: '库存', type: 'number', unit: '件' }],
    rows: [['周五', 10], ['周三', null], ['周一', 15]],
  };
  const html = render(h(InteractiveCard, { card, trialKey: 'work:stock' }));
  const groups = [...html.matchAll(/<g class="pi-generated-line-point"([^>]*)>([\s\S]*?)<\/g>/gu)];
  assert.equal(groups.length, card.rows.length);
  assert.match(groups[0][1], /周一 · 15 件/);
  assert.match(groups[1][1], /周三 · 未知/);
  for (const [, attributes, content] of groups) {
    assert.match(attributes, /role="button" tabindex="0" aria-pressed="false"/i);
    assert.doesNotMatch(content, /<text\b/);
    const circles = [...content.matchAll(/<circle [^>]*cx="([^"]+)" cy="([^"]+)" r="([^"]+)"/gu)];
    assert.ok(circles.length >= 2);
    assert.equal(circles[0][3], '15');
    assert.equal(new Set(circles.map(([, x, y]) => x + ':' + y)).size, 1);
  }
  assert.equal((html.match(/<\/g><text class="pi-generated-point-number" aria-hidden="true"/gu) ?? []).length, 3);
  assert.match(html, /<text x="24"[^>]*text-anchor="end"/);
});
