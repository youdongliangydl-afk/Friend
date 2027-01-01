import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionRun, CompanionView } from '../src/pi/companion-contract';
import type { ReplyWatchView } from '../src/pi/companion-reply-watches';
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
  assert.match(html, /找回旧文字.*确认发送/);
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
  assert.match(html, /选择小林.*林晓.*同学.*林林.*同事/);
  assert.doesNotMatch(html, /opaque-|oc_fixture123|确认发送|你说的|是哪一位/);
  assert.match(html, /disabled=""[^>]*>核对发送/);
});

test('P08 review shows the restriction and refuses a blocked version without a confirm control', () => {
  assert.match(review(), /发送给.*林晓.*发送账号.*许宁/);
  assert.doesNotMatch(review(), /不附带文件|纯文字|不含入场码|仅文字，无附件|仅授权这一次/);
  const blocked = review({ privacy: { noEntryCode: true, blocked: true } });
  assert.match(blocked, /入场码待核对.*返回修改/);
  assert.doesNotMatch(blocked, /待确认|>确认发送<|不含入场码/);
});

test('P09 a receipt identifies the submitted version, recipient and accepted status', () => {
  const item = receipt();
  const html = render({ receipts: [item] }, { id: anchor, at, draft: original, receipt: item });
  assert.match(html, /林晓.*第 2 版.*飞书已接收.*13:45 东馆南门见.*<summary>发送原文/);
  assert.doesNotMatch(html, /已读|同意|13:30|oc_fixture123|ou_fixture123/);
});

test('P10 after reopening, unresolved receipt is available without opening history and missing cannot retry', () => {
  const item = receipt({ status: 'unknown' });
  const html = render({ receipts: [item] });
  assert.match(html, /林晓.*第 2 版.*发送待核实.*<summary>提交原文.*核对发送记录.*停止核对/);
  assert.doesNotMatch(html, /重新核对|确认发送|暂时不会再发|仅核对原账号|我自己查看/);
  const missing = render({ receipts: [{ ...item, checkedAt: at, verification: 'missing' }] });
  assert.match(missing, /未找到记录.*提交原文.*停止核对/);
  assert.doesNotMatch(missing, /核对发送记录|重新核对|确认发送/);
});

test('P11 retry is a new review for a definite failure only after the provider is available', () => {
  const failed = receipt({ status: 'rejected' });
  const card = { id: anchor, at, draft: revised, saved, receipt: failed };
  const disconnected = render({ available: [], receipts: [failed] }, card);
  assert.match(disconnected, /未发出.*未连接.*只存草稿/);
  assert.doesNotMatch(disconnected, /重新核对|确认发送|请检查发送账号、收件人和连接/);
  const connected = render({ receipts: [failed] }, card);
  assert.match(connected, /第 2 版.*重新核对/);
  assert.doesNotMatch(connected, /确认发送/);
  const automatic = render({ automatic: true, receipts: [failed] }, card);
  assert.match(automatic, /重试发送/);
  assert.doesNotMatch(automatic, /重新核对|确认发送/);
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
  assert.match(correctionCard, /给林晓的更正.*草稿已保存.*原消息.*飞书已接收.*13:50.*放弃更正.*核对发送/);
  assert.doesNotMatch(correctionCard, /确认发送这一次|已撤回|旧确认已失效，请更新草稿/);
  assert.equal(outgoingItems([], state(outgoing)).some(row => row.summary.includes(destination)), false);
  const confirmation = render({ ...outgoing, preview: {
    id: 'correction-preview', anchor: correction.anchor, draft: correction.draft, addressee: '林晓',
    sender, senderLabel: '许宁', expires: at + 60_000,
  } }, cards.get(correction.anchor));
  assert.match(confirmation, /更正发给.*林晓.*飞书单聊.*许宁.*<summary>原消息 · 第 2 版 · 飞书已接收.*13:50.*取消.*返回修改.*发送更正/);
  assert.doesNotMatch(confirmation, /发送账号|收件方式|oc_fixture123|ou_fixture123/);
});

test('P18–21 follow-up keeps recipient, deadline, reply evidence, and available actions', async () => {
  const css = registerHooks({
    load(url, context, nextLoad) {
      return url.endsWith('/PersonalReplyWatch.css')
        ? { format: 'module', shortCircuit: true, source: '' }
        : nextLoad(url, context);
    },
  });
  const { PersonalReplyWatch } = await import('../src/pi/renderer/PersonalReplyWatch').finally(() => css.deregister());
  const offer: ReplyWatchView = {
    id: 'follow-up', receiptId: 'receipt', version: 1, title: '东馆邀约',
    recipient: '林晓', kind: 'lark', state: 'offer', deadline: at + 60_000,
  };
  function renderWatch(patch: Partial<ReplyWatchView> = {}) {
    return renderToStaticMarkup(createElement(PersonalReplyWatch, {
      view: { ...state({}), replyWatches: [{ ...offer, ...patch }] }, run, receiptId: offer.receiptId,
    }));
  }
  const permission = renderWatch();
  assert.match(permission, /跟进本次邀约.*收件人.*林晓 · 飞书单聊.*截止.*<time.*允许跟进.*修改时间/);
  assert.doesNotMatch(permission, /只等这次|不会|不会读取/);

  const received = renderWatch({ state: 'received', quote: '收到，我晚点确认。' });
  assert.match(received, /已回复 · 待确认.*<blockquote>收到，我晚点确认。/);
  assert.doesNotMatch(received, /已约好/);
  const agreed = renderWatch({ state: 'agreed', appointment: '13:45 东馆南门', quote: '好，13:45 南门见。' });
  assert.match(agreed, /已约好.*13:45 东馆南门.*<blockquote>好，13:45 南门见。/);
  assert.doesNotMatch(agreed, /停止跟进|允许跟进/);

  const correction = renderWatch({
    state: 'reschedule', inquiryAnchor: 'inquiry:visit', inquiryRevision: '2', oldDraftStopped: true,
    quote: '14:00 可以吗？',
    correction: { time: '14:00', body: '改到 14:00 可以吗？', cutoff: { label: '14:08', action: '入场', gap: 8 } },
  });
  assert.match(correction, /改约 14:00.*14:08 入场.*间隔 8 分钟.*<details[^>]*><summary>对方原话<.*14:00 可以吗？.*看新草稿.*换个时间.*暂不回复.*停止跟进/);
  assert.doesNotMatch(correction, /<details[^>]* open|旧草稿已停用|确认发送这一次/);

  const expiry = renderWatch({ state: 'expired', deadline: at - 60_000 });
  assert.match(expiry, /东馆邀约 · 尚未约好.*截止.*继续跟进/);
  assert.doesNotMatch(expiry, /前未收到确认|允许跟进|停止跟进/);
  const paused = renderWatch({ state: 'paused', reason: '本机已锁定，请解锁后恢复。' });
  assert.match(paused, /已暂停跟进.*本机已锁定.*恢复跟进.*停止跟进/);
  assert.doesNotMatch(paused, /请解锁后恢复|允许跟进/);
});
