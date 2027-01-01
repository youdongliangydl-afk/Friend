import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView } from '../src/pi/companion-contract';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { dialogueDrafts, draftFromReply } from '../src/pi/companion-outgoing-cards';
import type { CompanionOutgoingDraft, CompanionOutgoingView } from '../src/pi/companion-outgoing-contract';
import { localDraftOnly, outgoingDialoguePrompt, outgoingDraftTurn, outgoingReviewIntent } from '../src/pi/companion-outgoing-dialogue';
import type { OutgoingTransport, Verification } from '../src/pi/companion-outgoing-transport';
import { CompanionService } from '../src/pi/companion-service';
import type { PiHost } from '../src/pi/host';
import type { Manager } from '../src/pi/manager';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { CompanionOutgoing as Editor } from '../src/pi/renderer/CompanionOutgoing';
import type { Message } from '../src/pi/shared';

const owner = 'assistant';
const scope = 'oc_alpha\noc_beta';
const actor = { identity: 'synthetic', sender: 'ou_sender', label: '合成账号' };
const text = '【语音转写】把这两个数记到预算备忘录，再给方南拟消息，先别发。';
const full = '合计 2,100 元，每组 300 元。';
const revised = '您好，每组 300 元，请核对，谢谢！';
const transcript: Message[] = [
  { id: 'p1', at: 1, role: 'user', text },
  { id: 't1', at: 2, role: 'tool', tool: 'mac_note', text: '原文保留。' },
  { id: 'a1', at: 3, role: 'assistant', finalAnswer: true, text: '已追加。没有发送。\n\n**消息草稿**\n收件人：oc_guess\n正文：' + full },
  { id: 'p2', at: 4, role: 'user', text: '【语音转写】只留每组数，客气点。' },
  { id: 'a2', at: 5, role: 'assistant', finalAnswer: true, text: '消息草稿\n正文：' + revised },
];
const letter: CompanionOutgoingDraft = { kind: 'lark', to: 'oc_alpha', body: revised };
function render(outgoing: CompanionOutgoingView, messages = transcript) {
  const view = { owner, outgoing } as CompanionView;
  const card = dialogueDrafts(messages, outgoing).active;
  return renderToStaticMarkup(createElement(Editor, {
    view, card, run: async () => { throw Error('不能在渲染时提交'); },
  }));
}

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 100;
  let pending: Promise<void> | undefined;
  const submitted: { draft: CompanionOutgoingDraft; id: string }[] = [];
  let acknowledged = true;
  let proof: Partial<Record<'id'|'target'|'fingerprint'|'sender', string>> = {};
  let reads = 0;
  const recorder: OutgoingTransport = {
    async actor() { await pending; return actor; },
    async send(draft, _actor, id) {
      submitted.push({ draft, id });
      if (!acknowledged) throw Error('accepted but receipt lost');
      return { status: 'accepted', providerId: 'om_local_id' };
    },
    async verify(attempt): Promise<Verification> {
      reads++;
      return { ...attempt, status: 'accepted', providerId: 'om_local_id', ...proof };
    },
  };
  const restart = () => new CompanionOutgoing(db, {
    sources: id => new Map(id === owner ? [['a1', 3], ['a2', 5]] : []),
    now: () => now,
    grant: (id, kind) => id === owner && kind === 'lark' ? {
      scope, binding: companionSourceBinding(owner, kind, scope, actor.identity), revision: 1,
    } : undefined,
    transports: { lark: recorder, mail: recorder },
  });
  let service = restart();
  const view = () => service.view(owner);
  return {
    submitted, view, current: () => service,
    save: (draft: CompanionOutgoingDraft) => service.command(owner, { op: 'outgoingSave', draft,
      location: { anchor: 'a1', version: view().drafts?.[0]?.version ?? 0 } }),
    review: (current?: () => boolean) => service.review(owner, transcript, current),
    confirm: (id: string) => service.command(owner, { op: 'outgoingConfirm', id }),
    verify: (id: string) => service.command(owner, { op: 'outgoingVerify', id }),
    cancel() { service.cancelReview(owner); },
    restart() { service = restart(); },
    expire() { now += 600_000; },
    hold() { let release!: () => void; pending = new Promise<void>(r => { release = r; }); return release; },
    loseReceipt() { acknowledged = false; },
    proof(fields: typeof proof) { proof = fields; },
    reads: () => reads,
  };
}

test('主对话和定稿转写只识别明确的本地指令，分离拟稿与新增笔记范围', () => {
  for (const request of ['发吧。', '【语音转写】就发出去吧！', '再发一下', '发送', '确认发送', '请打开核对卡']) {
    assert.equal(outgoingReviewIntent(request), 'review');
    assert.equal(localDraftOnly(request), true);
  }
  for (const request of ['取消发送', '先别发', '不要发送了']) assert.equal(outgoingReviewIntent(request), 'cancel');
  for (const request of ['别人说“发吧”', '如果我说发吧呢？', '发给另一个人', '发吧，但改一下', '确认', '发吗？', '拟一封邮件，先别发']) {
    assert.equal(outgoingReviewIntent(request), undefined);
  }
  assert.equal(outgoingDraftTurn(text), 'draft');
  assert.equal(localDraftOnly(text), false);
  assert.equal(localDraftOnly('只给周老师拟封邮件，别发送。'), true);
  assert.equal(localDraftOnly('给李明拟一条飞书消息。'), true);
  assert.equal(outgoingDraftTurn('消息里只留每一份的数，客气一点'), 'revise');
  assert.equal(localDraftOnly(transcript[3].text), true);
  assert.match(outgoingDialoguePrompt(text)!, /不得发送/);
  for (const ordinary of ['读取报告正文，保留换行', '展示正文，按原文换页', '核对表格正文的单位换算', '帮我写一个邮件发送工具', '只留 PDF 文件', '改写报告', '重写这段代码', '只保留第 3 个标签']) {
    assert.equal(outgoingDialoguePrompt(ordinary), undefined);
    assert.equal(localDraftOnly(ordinary), false);
  }
  assert.equal(outgoingDraftTurn('给唐老师拟一条消息，语气客气点'), 'draft');
  assert.equal(draftFromReply(text, '已写入笔记，尚未发送。'), undefined);
});

test('N01、M01 复合答复只取正文，跨轮改稿与手改保留同一身份，重开只有一份未发送草稿', async t => {
  const h = setup(t);
  const original = dialogueDrafts(transcript.slice(0, 3), h.view()).active!;
  assert.equal(original.introduction, '已追加。没有发送。');
  assert.equal(original.addressee, '方南');
  assert.equal(original.draft.body, full);
  assert.equal(original.draft.to, '');
  const { cards, active } = dialogueDrafts(transcript, h.view());
  assert.equal(cards.size, 1);
  assert.equal(active?.id, original.id);
  assert.equal(active?.draft.body, revised);
  assert.equal(active?.revisionId, 'a2');
  assert.match(await h.review(), /补充收件地址和主题/);
  assert.match(render(h.view()), /给方南.*待补充.*收件人邮箱<input.*主题<input/);
  assert.doesNotMatch(render(h.view()), /确认发送|2,100|oc_guess/);
  assert.equal(h.view().preview, undefined);
  const manual = { ...letter, body: revised + '\n辛苦了。' };
  await h.save(manual);
  h.restart();
  const restored = dialogueDrafts(transcript, h.view());
  assert.equal(restored.cards.size, 1);
  assert.deepEqual(restored.active?.draft, manual);
  assert.equal(restored.active?.revisionId, undefined);
  assert.equal(h.submitted.length, 0);
});

test('M02 说发吧只打开对象与完整正文，双击、重放和重开不重复提交', async t => {
  const h = setup(t);
  await h.save(letter);
  assert.match(await h.review(), /核对收件人和正文/);
  const { id, draft } = h.view().preview!;
  assert.deepEqual(draft, letter);
  const html = render(h.view());
  for (const expected of ['飞书会话', letter.body, actor.label, '返回修改', '取消', '确认发送'])
    assert.ok(html.includes(expected), expected);
  assert.doesNotMatch(html, /ou_sender|oc_alpha/);
  assert.equal(h.submitted.length, 0);
  const sending = h.confirm(id);
  await assert.rejects(h.confirm(id), /正在处理/);
  await sending;
  await h.confirm(id);
  h.restart();
  await h.confirm(id);
  assert.match(await h.review(), /已提交/);
  assert.equal(h.view().preview, undefined);
  assert.deepEqual(h.submitted, [{ draft: letter, id }]);
  assert.equal(h.view().receipts[0].status, 'accepted');
  assert.equal(dialogueDrafts(transcript, h.view()).cards.size, 1);
});

test('M03 换人、改末行、两者同改及改回原文，都要重新核对一次', async t => {
  for (const changes of [{ to: 'oc_beta' }, { body: '新末行' }, { to: 'oc_beta', body: '新末行' }, {}]) {
    const h = setup(t);
    await h.save(letter);
    await h.review();
    const before = h.view().preview!.id;
    if (!Object.keys(changes).length) await h.save({ ...letter, body: '中间版本' });
    const final: CompanionOutgoingDraft = { ...letter, ...changes };
    await h.save(final);
    await assert.rejects(h.confirm(before), /失效/);
    assert.equal(h.submitted.length, 0);
    await h.review();
    const after = h.view().preview!.id;
    assert.notEqual(before, after);
    await h.confirm(after);
    assert.deepEqual(h.submitted, [{ draft: final, id: after }]);
  }
});

test('M04 取消、过期、切话题、未完成回复或通话结束均不能提交旧版', async t => {
  const h = setup(t);
  await h.save(letter);
  await h.review();
  const before = h.view().preview!.id;
  h.cancel();
  await assert.rejects(h.confirm(before), /失效/);
  await h.review();
  const expires = h.view().preview!.id;
  h.expire();
  await assert.rejects(h.confirm(expires), /失效/);
  for (const messages of [transcript.slice(0, -1), [...transcript, { ...transcript[0], text: '几点了？' }]]) {
    assert.match(await h.current().review(owner, messages), /选择/);
    assert.equal(h.view().preview, undefined);
  }
  for (const cancel of [true, false]) {
    const release = h.hold();
    let current = true;
    const opening = h.review(() => current);
    if (cancel) h.cancel(); else current = false;
    release();
    await assert.rejects(opening, /失效/);
    assert.equal(h.view().preview, undefined);
  }
  assert.deepEqual(h.view().drafts?.[0].draft, letter);
  assert.equal(h.submitted.length, 0);
});

test('M05、M06 未知结果跨重启只核实，不接受他人、旧版或不同投递回执，原单回执仅处理一次', async t => {
  const h = setup(t);
  h.loseReceipt();
  await h.save(letter);
  await h.review();
  const id = h.view().preview!.id;
  await h.confirm(id);
  h.restart();
  assert.match(await h.review(), /发送待核实/);
  assert.equal(h.view().preview, undefined);
  assert.equal(h.view().receipts[0].status, 'unknown');
  assert.equal(h.reads(), 0);
  for (const proof of [{ id: 'different' }, { sender: 'other' }, { target: 'other' }, { fingerprint: 'old' }]) {
    h.proof(proof);
    await h.verify(id);
    assert.equal(h.view().receipts[0].status, 'unknown');
    assert.equal(h.view().receipts[0].providerId, undefined);
  }
  h.proof({});
  await h.verify(id);
  await h.verify(id);
  await h.confirm(id);
  assert.equal(h.reads(), 5);
  assert.equal(h.view().receipts[0].status, 'accepted');
  assert.equal(h.view().receipts[0].providerId, 'om_local_id');
  assert.equal(h.view().reviewNotice, undefined);
  assert.doesNotMatch(render(h.view()), /请先核对原回执|待核实/);
  assert.deepEqual(h.submitted, [{ draft: letter, id }]);
});

test('口述换人清除旧路由，回复内出现新对象也只能等本人选择，保留最新手改', async t => {
  const h = setup(t);
  await h.save(letter);
  await h.review();
  const id = h.view().preview!.id;
  h.cancel();
  const messages: Message[] = [...transcript,
    { id: 'p3', role: 'user', at: 101, text: '【语音转写】收件人改成孟老师。' },
    { id: 'a3', role: 'assistant', at: 102, text: '消息草稿\n收件人：oc_beta\n正文：您好。', finalAnswer: true },
  ];
  await assert.rejects(h.confirm(id), /失效/);
  await h.current().review(owner, messages);
  assert.equal(h.view().preview, undefined);
  const { active, cards } = dialogueDrafts(messages, h.view());
  assert.equal(cards.size, 1);
  assert.deepEqual(active?.draft, { kind: 'lark', body: '您好。', to: '' });
  const html = render(h.view(), messages);
  assert.match(html, /查找收件人/);
  assert.match(html, /disabled="">核对发送<\/button>/);
  assert.doesNotMatch(html, /oc_alpha|oc_beta|确认发送/);
  h.expire();
  const manual = { ...letter, to: 'oc_beta', body: '本人已改好的正文。' };
  await h.save(manual);
  h.restart();
  assert.deepEqual(dialogueDrafts(messages, h.view()).active?.draft, manual);
  assert.equal(h.submitted.length, 0);
});

test('主对话本地发吧与语音共用核对，未连接时不访问模型，不调投递工具，锁屏拒绝', async t => {
  const db = new DatabaseSync(':memory:');
  const session = { id: owner, kind: 'assistant' };
  let locked = false;
  let refreshed = 0;
  const host = {
    catalog: { db, sessions: new Map([[owner, session]]), get: () => session, has: () => false },
    view: () => ({ messages: transcript }),
  } as unknown as PiHost;
  const service = new CompanionService(host, {} as Manager, {
    owner: () => owner, available: () => true, locked: () => locked, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() { refreshed++; }, urgent() {}, pickScope: async () => undefined,
  });
  t.after(async () => { await service.close(); db.close(); });
  const send = (request: string) => service.send(owner, request, request, () => assert.fail('不应提交模型'), { allowPreference: true });
  send('发吧');
  await new Promise<void>(resolve => setImmediate(resolve));
  const notice = service.outgoing.view(owner).reviewNotice;
  assert.equal(notice?.anchor, 'a1');
  assert.match(notice!.text, /补充收件地址和主题/);
  assert.equal(refreshed, 1);
  send('先别发');
  assert.equal(service.outgoing.view(owner).reviewNotice, undefined);
  assert.equal(await service.reviewOutgoing(owner), notice!.text);
  locked = true;
  await assert.rejects(service.reviewOutgoing(owner), /变化/);
  assert.deepEqual(service.outgoing.view(owner).receipts, []);
});
