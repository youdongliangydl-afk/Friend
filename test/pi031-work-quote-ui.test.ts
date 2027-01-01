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

test('W17 shows verified line items, balance and a single file action', () => {
  const html = render(ready);
  assert.match(html, /预算还剩 120 元/);
  assert.match(html, /灯光<\/dt><dd>2,400 元/);
  assert.match(html, /运输<\/dt><dd>480 元/);
  assert.match(html, /合计<\/dt><dd>2,880 元/);
  assert.match(html, /活动报价明细\.xlsx/);
  assert.equal((html.match(/打开表格/g) ?? []).length, 1);
  assert.doesNotMatch(html, /internal-|重复回执|内部锚点|设置盯价/);
  assert.match(render({ ...ready, budgetCents: 280000, remainingCents: -8000 }), /超出预算 80 元/);
  assert.match(render({ ...ready, budgetCents: 288000, remainingCents: 0 }), /预算还剩 0 元/);
});

test('W18 keeps two identically titled sources distinguishable and requires a selection', () => {
  const html = render({ state: 'choose', version: 'internal-version', sources: [
    { id: 'internal-a', title: '活动报价', detail: '场地组' },
    { id: 'internal-b', title: '活动报价', detail: '设备组' },
  ] });
  assert.match(html, /<legend>用哪份报价？<\/legend>/);
  assert.equal((html.match(/type="radio"/g) ?? []).length, 2);
  assert.match(html, /场地组/);
  assert.match(html, /设备组/);
  assert.match(html, /disabled="">使用所选报价/);
  assert.doesNotMatch(html, /checked=|internal-|打开表格/);
  const empty = render({ state: 'choose', version: 'internal-version', sources: [] });
  assert.match(empty, /未找到可用报价/);
  assert.doesNotMatch(empty, /使用所选报价/);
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

test('W20 shows the actual prior budget and balance alongside the new file', () => {
  const html = render({ ...ready, budgetCents: 320000, remainingCents: 32000,
    previous: { version: 'internal-prior-file', budgetCents: 300000, remainingCents: 12000 },
  });
  assert.match(html, /预算还剩 320 元/);
  assert.match(html, /3,000 元 → 3,200 元/);
  assert.match(html, /上版余额<\/dt><dd>120 元/);
  assert.match(html, /打开表格/);
  assert.match(html, /打开上一版/);
  assert.doesNotMatch(html, /internal-/);
});

test('W21 and W22 display only observed scope, costs and checked progress', () => {
  const route: Card = { state: 'route', version: 'internal-version', canConfirm: true,
    account: '备用账户', scope: '报价条目、币种和预算', cost: '每次 0.20 元' };
  assert.match(render(route), /备用账户.*报价条目、币种和预算.*每次 0\.20 元.*核对账号与费用/);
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
  assert.match(recovered, /已找回原表格/);
  assert.equal((recovered.match(/打开表格/g) ?? []).length, 1);
  const unknown = render({ state: 'unknown', version: 'internal-version', name: '活动报价明细.xlsx' });
  assert.match(unknown, /写入结果未知.*活动报价明细\.xlsx.*只核对原文件/);
  assert.doesNotMatch(unknown, /已找回|打开表格|再生成|预算还剩/);
});

test('W24 preserves verified source lines without handing off a failed sheet', () => {
  const card: Card = { state: 'mismatch', version: 'internal-version', currency: 'CNY',
    expectedCents: 288000, observedCents: 240000, items: [{ name: '运输', amountCents: 48000 }] };
  const html = render(card);
  assert.match(html, /原报价合计<\/dt><dd>2,880 元.*表内合计<\/dt><dd>2,400 元/);
  assert.match(html, /<details><summary>查看已核对的原条目<\/summary>.*运输<\/dt><dd>480 元/);
  assert.doesNotMatch(html, /<details open|打开表格|预算还剩/);
  assert.doesNotMatch(render({ ...card, observedCents: undefined, items: [] }), /表内合计|查看已核对的原条目/);
});

test('W25 uses the bound watch projection embedded under the existing delivery', () => {
  const watch: QuoteWatchCard = { stage: 'ready', token: 'internal-watch', budgetMinor: 300000 };
  const html = render(ready, watch);
  assert.equal((html.match(/设置盯价/g) ?? []).length, 1);
  assert.match(html, /打开表格.*设置盯价/);
  assert.doesNotMatch(html, /internal-watch/);
  assert.doesNotMatch(render({ state: 'working', version: 'internal-version' }, watch), /设置盯价/);
});
