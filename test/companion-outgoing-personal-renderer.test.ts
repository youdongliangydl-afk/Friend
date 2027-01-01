import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionRun, CompanionView } from '../src/pi/companion-contract';
import type {
  CompanionOutgoingDraft, CompanionOutgoingPreview, CompanionOutgoingReceipt, CompanionOutgoingView, SavedOutgoingDraft,
} from '../src/pi/companion-outgoing-contract';
import { CompanionOutgoing } from '../src/pi/renderer/CompanionOutgoing';
import { outgoingBodyChange } from '../src/pi/renderer/OutgoingRevision';
import { outgoingCards, outgoingItems, type OutgoingCardData } from '../src/pi/renderer/outgoing-drafts';

const at = Date.now();
const destination = 'oc_fixture123';
const sender = 'ou_fixture123';
const original: CompanionOutgoingDraft = { kind: 'lark', to: destination, body: '小林，13:30 东馆南门见！' };
const revised = { ...original, body: '小林，13:45 东馆南门见！' };
const anchor = 'invitation:synthetic-visit';
const saved: SavedOutgoingDraft = {
  anchor, draft: revised, version: 6, updated: at, displayVersion: 2, requiresVerifiedRecipient: true,
  recipient: { label: '林晓' }, revision: { previous: original, canRestore: true },
  privacy: { noEntryCode: true, blocked: false },
};
const run: CompanionRun = async () => { throw Error('Static render must not dispatch'); };

function state(outgoing: Partial<CompanionOutgoingView>): CompanionView {
  return { owner: 'isolated-renderer', alerts: [], outgoing: {
    available: ['lark'], larkChats: [destination], receipts: [], ...outgoing,
  } } as unknown as CompanionView;
}

function render(outgoing: Partial<CompanionOutgoingView>, card?: OutgoingCardData) {
  return renderToStaticMarkup(createElement(CompanionOutgoing, { view: state(outgoing), run, card }));
}

function review(extras: Partial<CompanionOutgoingPreview> = {}) {
  const preview: CompanionOutgoingPreview = {
    id: 'preview', anchor, draft: revised, sender, senderLabel: '许宁', addressee: '林晓',
    expires: at + 60_000, displayVersion: 2, revision: saved.revision, privacy: saved.privacy, ...extras,
  };
  return render({ preview }, { id: anchor, at, draft: revised, saved });
}

function receipt(extras: Partial<CompanionOutgoingReceipt> = {}): CompanionOutgoingReceipt {
  return { id: 'receipt', kind: 'lark', status: 'accepted', at, submission: {
    anchor, draft: revised, version: 2, recipient: '林晓', sender, senderLabel: '许宁', summary: '13:45 东馆南门见',
  }, ...extras };
}

test('P06 highlights the full changed time and keeps exact current content in the existing review', () => {
  assert.deepEqual(outgoingBodyChange(original.body, revised.body), {
    prefix: '小林，', before: '13:30', after: '13:45', suffix: ' 东馆南门见！',
  });
  const html = review();
  assert.match(html, /本轮改动.*<del>13:30<\/del>.*<ins>13:45<\/ins>/);
  assert.match(html, /小林，<mark>13:45<\/mark> 东馆南门见！/);
  assert.match(html, /找回旧文字.*确认发送这一次/);
  assert.doesNotMatch(html, /oc_fixture123|ou_fixture123/);
  assert.equal(outgoingBodyChange('甲🙂乙', '甲乙')?.before, '🙂');
  assert.equal(outgoingBodyChange('不变', '不变'), undefined);
});

test('P07 shows only trustworthy selectable labels before a recipient has been chosen', () => {
  const draft = { ...revised, to: '' };
  const card = { id: anchor, at, draft, addressee: '小林', requiresVerifiedRecipient: true } as const;
  const unresolved = render({}, card);
  assert.match(unresolved, /查找收件人.*只存草稿/);
  const html = render({ recipientChoices: { anchor, options: [
    { id: 'opaque-1', label: '林晓', detail: '同学' }, { id: 'opaque-2', label: '林林', detail: '同事' },
  ] } }, card);
  assert.match(html, /你说的小林是哪一位？.*林晓.*同学.*林林.*同事/);
  assert.doesNotMatch(html, /opaque-|oc_fixture123|确认发送这一次/);
  assert.match(html, /disabled=""[^>]*>核对发送内容/);
});

test('P08 review shows the restriction and refuses a blocked version without a confirm control', () => {
  assert.match(review(), /不含入场码.*不附带文件/);
  const blocked = review({ privacy: { noEntryCode: true, blocked: true } });
  assert.match(blocked, /入场码待核对.*返回修改/);
  assert.doesNotMatch(blocked, /确认发送这一次|不含入场码/);
});

test('P09 a receipt identifies the submitted version, recipient and accepted status', () => {
  const item = receipt();
  const html = render({ receipts: [item] }, { id: anchor, at, draft: original, receipt: item });
  assert.match(html, /第 2 版.*飞书已接收.*林晓.*13:45 东馆南门见.*查看发送原文/);
  assert.doesNotMatch(html, /已读|同意|13:30|oc_fixture123|ou_fixture123/);
});

test('P10 after reopening, unresolved receipt is available without opening history and missing cannot retry', () => {
  const item = receipt({ status: 'unknown' });
  const html = render({ receipts: [item] });
  assert.match(html, /第 2 版.*结果待核实.*林晓.*允许核对一次.*我自己查看/);
  assert.doesNotMatch(html, /重新核对|确认发送/);
  const missing = render({ receipts: [{ ...item, checkedAt: at, verification: 'missing' }] });
  assert.match(missing, /未找到记录.*查看提交原文.*我自己查看/);
  assert.doesNotMatch(missing, /允许核对一次|重新核对|确认发送/);
});

test('P11 retry is a new review for a definite failure only after the provider is available', () => {
  const failed = receipt({ status: 'rejected' });
  const card = { id: anchor, at, draft: revised, saved, receipt: failed };
  const disconnected = render({ available: [], receipts: [failed] }, card);
  assert.match(disconnected, /未发出.*未连接.*只存草稿/);
  assert.doesNotMatch(disconnected, /重新核对|确认发送/);
  const connected = render({ receipts: [failed] }, card);
  assert.match(connected, /重新核对第 2 版/);
  assert.doesNotMatch(connected, /确认发送这一次/);
});

test('P29 the approved original remains available beside a separate unsubmitted correction', () => {
  const item = receipt();
  const correction: SavedOutgoingDraft = {
    ...saved, anchor: 'revised-reply', draft: { ...revised, body: '改为 13:50 东馆南门见。' },
    correctionOf: anchor, displayVersion: 1, receipt: undefined,
  };
  const outgoing = { drafts: [{ ...saved, receipt: item.id }, correction], receipts: [item] };
  const cards = outgoingCards([], state(outgoing));
  assert.equal(cards.size, 2);
  const originalCard = render(outgoing, cards.get(anchor));
  const correctionCard = render(outgoing, cards.get(correction.anchor));
  assert.match(originalCard, /第 2 版.*飞书已接收.*13:45/);
  assert.match(correctionCard, /给林晓的更正.*草稿已保存.*原消息.*飞书已接收.*13:50.*放弃更正.*核对发送内容/);
  assert.doesNotMatch(correctionCard, /确认发送这一次|已撤回/);
  assert.equal(outgoingItems([], state(outgoing)).some(row => row.summary.includes(destination)), false);
});
