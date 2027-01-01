import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionMessageEntry, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { displayMessage } from '../src/pi/engine-history';
import { toolFactory } from '../src/pi/tool-execution';
import { addWidgetTool } from '../src/pi/tool-ui';
import { widgetReviewResult, type WidgetReviewResult } from '../src/pi/widget';
import { createWidgetVerifier } from '../src/pi/widget-review';

const styles = registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    return next(url, context);
  },
});
const { WidgetReview } = await import('../src/pi/renderer/WidgetReview').finally(() => styles.deregister());
const render = (review: WidgetReviewResult) => renderToStaticMarkup(createElement(WidgetReview, { review }));
const card = { title: '读数演示', html: '<input type="range"><output>10</output>' };
const samples = [{ control: '初始', text: '10 cm' }, { control: '调节', text: '12 cm' }];
const views = [680, 360].map((width, i) => ({
  width, issues: [], warnings: [], image: { marker: String(8231 + i), jpeg: '/9j/AABB', blank: false },
}));
const reply = (data: unknown) => ({
  stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(data) }],
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
}) as AssistantMessage;

async function run(visual: 'pass' | 'uncertain' | 'wrong frame' | 'fix', readings: 'pass' | 'missing' | 'uncertain', empty = false) {
  const verify = createWidgetVerifier({
    owner: () => 'turn', question: () => '调节长度', redact: (s) => s,
    probe: async () => ({ samples: empty ? [] : samples, views }), canSee: () => true,
    complete: async ({ images }) => {
      if (images) return reply({ frames: views.map((view, i) => ({
        marker: visual === 'wrong frame' ? '0000' : view.image.marker,
        verdict: visual === 'wrong frame' ? 'pass' : visual, observation: '标尺读数' + i,
      })) });
      if (readings === 'missing') return reply({});
      return reply({
        verdict: readings, observed: '10 cm', checks: ['调节后标尺读数改变'],
        comparisons: [10, 12].map((expected, sample) => ({ sample, shown: String(expected), expected })),
      });
    },
  });
  const tools: ToolDefinition[] = [];
  addWidgetTool(toolFactory({ workspace: '/unused' }, () => true, tools), verify);
  const result = await tools[0].execute('id', card, undefined, undefined, undefined as never);
  const saved: SessionMessageEntry = {
    type: 'message', id: 'saved', parentId: null, timestamp: new Date(1).toISOString(),
    message: {
      role: 'toolResult', toolName: 'show_widget', toolCallId: 'id', timestamp: 1,
      content: result.content, details: JSON.parse(JSON.stringify(result.details)), isError: !!result.isError,
    },
  };
  const message = displayMessage(saved)!;
  assert.doesNotMatch(JSON.stringify(saved), /8231|8232|\/9j\//);
  return message;
}

test('image confirmation and unverified readouts stay independent in the tool response and restored card', async () => {
  const msg = await run('pass', 'missing');
  const review = msg.widgetReview!;
  assert.equal(review.status, 'limited');
  assert.equal(review.model, false);
  assert.equal(review.visual?.status, 'checked');
  assert.equal(review.visual.frames, 2);
  const html = render(review);
  assert.match(msg.text, /试运行 2 组/);
  assert.doesNotMatch(html, /试运行 2 组|布局宽度|未核对后续回复/);
  for (const text of [html, msg.text]) {
    assert.match(text, /读数未核实/);
    assert.match(text, /画面抽查通过/);
    assert.doesNotMatch(text, /仅沙箱检查|未取得有画面依据|读数已核对|读数抽查通过/);
  }
  assert.match(render(review), /标尺读数0/);
});

test('visual uncertainty, a bad image receipt and missing samples cannot promote another check', async () => {
  for (const result of ['pass', 'uncertain'] as const) {
    const msg = await run('uncertain', result);
    assert.equal(msg.widgetReview?.status, 'limited');
    const html = render(msg.widgetReview!);
    assert.match(html, result === 'pass' ? /读数抽查通过/ : /读数待确认/);
    assert.match(msg.text, result === 'pass' ? /读数已核对/ : /读数待确认/);
    for (const text of [html, msg.text]) {
      assert.match(text, /画面待确认/);
      assert.doesNotMatch(text, /画面抽查通过/);
    }
  }
  const bad = await run('wrong frame', 'pass');
  assert.equal(bad.widgetReview?.visual?.frames, 0);
  for (const text of [render(bad.widgetReview!), bad.text]) {
    assert.match(text, /画面仅检查布局/);
    assert.doesNotMatch(text, /画面抽查通过/);
  }
  const empty = await run('pass', 'missing', true);
  assert.match(empty.text, /未取得试运行样本/);
  for (const text of [render(empty.widgetReview!), empty.text]) {
    assert.match(text, /读数未核实/);
    assert.match(text, /画面抽查通过/);
    assert.doesNotMatch(text, /桌面画面不可用|无法试运行/);
  }
  const failed = await run('fix', 'pass');
  assert.equal(failed.error, true);
  assert.equal(failed.widgetReview, undefined);
  assert.match(failed.text, /请修正实际画面/);
});

test('old cards retain their findings and never infer a successful readout check from the visual result', () => {
  const old = {
    status: 'limited', model: false, samples: 2, attempts: 1,
    findings: ['已试运行，未取得有画面依据的模型复核结果。', '旧记录中另有一条说明。'],
    visual: { status: 'checked', widths: [680, 360], frames: 2, findings: ['标注可见'] },
  };
  const review = widgetReviewResult(old)!;
  const html = render(review);
  assert.deepEqual(review, old);
  assert.doesNotMatch(html, /仅沙箱检查|未取得有画面依据|读数抽查通过/);
  assert.match(html, /读数未核实/);
  assert.match(html, /画面抽查通过/);
  assert.match(html, /旧记录中另有一条说明/);
  const ambiguous = widgetReviewResult({ ...old, model: true, findings: [], visual: { ...old.visual, status: 'limited' } })!;
  assert.doesNotMatch(render(ambiguous), /读数抽查通过|画面抽查通过/);
  assert.doesNotMatch(render(widgetReviewResult({ ...old, readoutStatus: 'checked' })!), /读数抽查通过/);
  const noFindings = render({ ...review, findings: [], visual: undefined });
  assert.match(noFindings, /读数未核实.*画面未核对/);
  assert.doesNotMatch(noFindings, /<summary>/);
});
