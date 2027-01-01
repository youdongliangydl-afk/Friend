import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QuoteWatchCard } from '../src/pi/quote-watch-contract';
import type { WorkQuoteCard as Card } from '../src/pi/work-quote-contract';
import { WorkQuoteCard } from '../src/pi/renderer/WorkQuoteCard';

const ready: Extract<Card, { state: 'ready' }> = {
  state: 'ready', version: 'internal-version', file: { name: '活动报价明细.xlsx', version: 'internal-file' },
  currency: 'CNY', totalCents: 288000, budgetCents: 300000, remainingCents: 12000,
  count: 2, items: [{ name: '灯光', amountCents: 240000 }, { name: '运输', amountCents: 48000 }],
};

function render(card: Card, watch?: QuoteWatchCard) {
  return renderToStaticMarkup(createElement(WorkQuoteCard, {
    row: { owner: 'internal-owner', request: 'internal-request', at: 5, text: '内部锚点', summary: '重复回执', card },
    act: async () => {},
    watch,
    watchAct: watch ? async () => {} : undefined,
  }));
}

test('W17 keeps verified line items in a closed disclosure and shows totals and the file', () => {
  const html = render(ready);
  assert.match(html, /预算余额 120 元/);
  const disclosure = html.match(/<details class="work-quote__line-items">(.*?)<\/details>/)?.[1];
  assert.ok(disclosure);
  assert.match(disclosure, /灯光<\/dt><dd>2,400 元/);
  assert.match(disclosure, /运输<\/dt><dd>480 元/);
  assert.doesNotMatch(html.replace(disclosure, ''), /灯光|运输/);
  assert.doesNotMatch(disclosure, /合计|活动报价明细/);
  assert.match(html, /合计<\/dt><dd>2,880 元/);
  assert.match(html, /活动报价明细\.xlsx/);
  assert.doesNotMatch(html, /打开表格/);
  assert.doesNotMatch(html, /internal-|重复回执|内部锚点|设置盯价/);
  assert.match(render({ ...ready, budgetCents: 280000, remainingCents: -8000 }), /超出预算 80 元/);
  assert.match(render({ ...ready, budgetCents: 288000, remainingCents: 0 }), /预算余额 0 元/);
});

test('W18 keeps two identically titled sources distinguishable and requires a selection', () => {
  const html = render({ state: 'choose', version: 'internal-version', sources: [
    { id: 'internal-a', title: '活动报价', detail: '场地组' },
    { id: 'internal-b', title: '活动报价', detail: '设备组' },
  ] });
  assert.match(html, /<legend>报价来源<\/legend>/);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 2);
  assert.match(html, /场地组/);
  assert.match(html, /设备组/);
  assert.match(html, /disabled="">使用这份报价/);
  assert.doesNotMatch(html, /checked=|internal-|打开表格/);
  const empty = render({ state: 'choose', version: 'internal-version', sources: [] });
  assert.match(empty, /未找到可用报价/);
  assert.doesNotMatch(empty, /使用这份报价/);
});

test('W19 renders the specific missing amount and no final total', () => {
  const card: Card = { state: 'needed', version: 'internal-version', canReplace: true, issue: {
    message: '还差运输费', rows: [{ label: '运输费', value: '金额未提供' }],
  } };
  const html = render(card);
  assert.match(html, /还差运输费/);
  assert.match(html, /运输费<\/dt><dd>金额未提供/);
  assert.match(html, /<textarea aria-label="补充报价"/);
  assert.match(html, /disabled="">核算报价/);
  assert.doesNotMatch(html, /合计|打开表格|<dd>0 元/);
  assert.doesNotMatch(render({ ...card, canReplace: false }), /textarea|核算报价/);
});

test('W20 shows the budget change and current balance alongside both file actions', () => {
  const html = render({ ...ready, budgetCents: 320000, remainingCents: 32000,
    previous: { version: 'internal-prior-file', budgetCents: 300000, remainingCents: 12000 },
  });
  assert.match(html, /预算余额 320 元/);
  assert.match(html, /3,000 元 → 3,200 元/);
  assert.match(html, /<details class="work-quote__line-items">.*上版余额<\/dt><dd>120 元.*<\/details>/);
  assert.match(html, /活动报价明细\.xlsx/);
  assert.match(html, /打开上一版/);
  assert.doesNotMatch(html, /internal-/);
});

test('W21 and W22 display only observed scope, costs and checked progress', () => {
  const route: Card = { state: 'route', version: 'internal-version', canConfirm: true,
    account: '备用账户', scope: '报价条目、币种和预算', cost: '每次 0.20 元' };
  assert.match(render(route), /备用账户.*报价条目、币种和预算.*每次 0\.20 元.*核对账号与费用/);
  const quota = render({ ...route, cost: '当前套餐额度已用尽' });
  assert.match(quota, /<h3>制表暂停 · 套餐额度用尽<\/h3>/);
  assert.match(quota, /账号<\/dt><dd>备用账户.*资料<\/dt><dd>报价条目、币种和预算/);
  assert.doesNotMatch(quota, /费用<\/dt>|当前套餐额度已用尽|<small>制表已暂停/);
  const unknown = render({ ...route, cost: undefined, canConfirm: false });
  assert.match(unknown, /费用<\/dt><dd>未知/);
  assert.doesNotMatch(unknown, /核对账号与费用|已切换|打开表格/);
  const takeover: Card = { state: 'paused', version: 'internal-version', title: '已停止翻页',
    checked: '第 1 页', pending: '第 2 页', resume: true };
  assert.match(render(takeover), /已停止翻页.*已核对<\/dt><dd>第 1 页.*待核对<\/dt><dd>第 2 页.*核对窗口/);
  assert.doesNotMatch(render({ ...takeover, checked: undefined, pending: undefined, resume: false }), /已核对|待核对|核对窗口/);
});

test('W23 recovery exposes one original file or a read-only check', () => {
  const recovered = render({ ...ready, recovered: true });
  assert.match(recovered, /活动报价明细\.xlsx/);
  assert.doesNotMatch(recovered, /已找回原表格|打开表格/);
  const unknown = render({ state: 'unknown', version: 'internal-version', name: '活动报价明细.xlsx' });
  assert.match(unknown, /写入结果未知.*活动报价明细\.xlsx.*只核对原文件/);
  assert.doesNotMatch(unknown, /已找回|打开表格|再生成|预算余额/);
});

test('W24 preserves verified source lines without handing off a failed sheet', () => {
  const card: Card = { state: 'mismatch', version: 'internal-version', currency: 'CNY',
    expectedCents: 288000, observedCents: 240000, items: [{ name: '运输', amountCents: 48000 }] };
  const html = render(card);
  assert.match(html, /原报价合计<\/dt><dd>2,880 元.*表内合计<\/dt><dd>2,400 元/);
  assert.match(html, /<details><summary>原报价条目<\/summary>.*运输<\/dt><dd>480 元/);
  assert.doesNotMatch(html, /<details open|打开表格|预算余额/);
  assert.doesNotMatch(render({ ...card, observedCents: undefined, items: [] }), /表内合计|原报价条目/);
});

test('W25 uses the bound watch projection embedded under the existing delivery', () => {
  const watch: QuoteWatchCard = { stage: 'ready', token: 'internal-watch', budgetMinor: 300000 };
  const html = render(ready, watch);
  assert.equal((html.match(/设置盯价/g) ?? []).length, 1);
  assert.match(html, /活动报价明细\.xlsx.*设置盯价/);
  assert.doesNotMatch(html, /internal-watch/);
  assert.doesNotMatch(render({ state: 'working', version: 'internal-version' }, watch), /设置盯价/);
});


test('W26 highlights the price increase while keeping original and current prices in a closed disclosure', () => {
  const watch: QuoteWatchCard = {
    stage: 'triggered', token: 'internal-watch', budgetMinor: 300000, source: '供应商报价.csv',
    trigger: { at: 100, overMinor: 8000, previousTotalMinor: 288000, totalMinor: 308000,
      increases: [{ label: '运输费', fromMinor: 48000, toMinor: 68000 }] },
  };
  const watchHtml = render(ready, watch).split('aria-label="盯价结果"')[1];
  const disclosure = watchHtml.match(/<details class="quote-watch__changes">(.*?)<\/details>/)?.[1];
  assert.ok(disclosure);
  const collapsed = watchHtml.replace(disclosure, '');
  assert.match(collapsed, /超出预算 80 元.*盯价已结束.*运输费<\/dt><dd>\+200 元.*3,080 元.*3,000 元.*供应商报价\.csv/);
  assert.doesNotMatch(collapsed, /480 元|680 元|2,880 元/);
  assert.match(disclosure, /查看明细.*480 元 → 680 元.*2,880 元 → 3,080 元/);
});
