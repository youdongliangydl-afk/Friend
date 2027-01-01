import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView, ScheduleConflict } from '../src/pi/companion-contract';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import type { CompanionOutgoingDraft, CompanionOutgoingView } from '../src/pi/companion-outgoing-contract';
import { OutgoingContext, OutgoingReply } from '../src/pi/renderer/CompanionOutgoing';
import { ConflictChoice } from '../src/pi/renderer/ConflictChoice';
import { draftFromReply, outgoingCards, outgoingItems } from '../src/pi/renderer/outgoing-drafts';
import type { Message } from '../src/pi/shared';

const owner = 'personal-test';
const prompt = '给 qa@example.invalid 写一封项目邀请函，先不要发送。';
const answer = '邮件草稿\n主题：项目交流\n收件人：other@example.invalid\n正文：\n你好，方便下周来看演示吗？';
const original: CompanionOutgoingDraft = { kind: 'mail', subject: '项目交流', to: 'qa@example.invalid', body: '你好，方便下周来看演示吗？' };
const user: Message = { id: 'user-1', at: 1, role: 'user', text: prompt };
const reply: Message = { id: 'reply-1', at: 2, role: 'assistant', finalAnswer: true, text: answer };
const messages = [user, reply];
const view = (outgoing: Partial<CompanionOutgoingView> = {}) => ({
  owner, alerts: [], outgoing: { available: [], larkChats: [], receipts: [], ...outgoing },
} as unknown as CompanionView);
const run = async (): Promise<CompanionView> => { throw Error('Rendering must not dispatch'); };

test('only a finished Personal assistant reply can become a draft, no inferred address or automatic authorization', () => {
  assert.deepEqual(draftFromReply(prompt, answer), original);
  assert.deepEqual(draftFromReply('给同事写封邀请函。', answer), { ...original, to: '' });
  assert.equal(draftFromReply('给 a@example.invalid 和 b@example.invalid 写封邀请函。', answer)?.to, '');
  assert.equal(draftFromReply('怎么写邀请函？', answer), undefined);
  assert.equal(draftFromReply('看看本周日程。', '这里是日程摘要。'), undefined);
  assert.equal(draftFromReply('看看本周日程。', answer), undefined);
  assert.equal(draftFromReply('帮我写一个邮件发送工具。', '我会编写实现。'), undefined);
  assert.equal(draftFromReply('请帮我问问王老师是否有空。', '王老师，周五有空吗？')?.body, '王老师，周五有空吗？');
  assert.deepEqual(draftFromReply('起草一条飞书消息。', '飞书消息草稿\n正文：明早见。'), {
    kind: 'lark', to: '', body: '明早见。',
  });
  for (const patch of [{ role: 'tool' as const }, { running: true }, { error: true }, { finalAnswer: undefined },
    { lengthTruncated: true as const }, { priorWorkspace: true }, { taskOrigin: 'assistant' as const }]) {
    assert.equal(outgoingCards([user, { ...reply, ...patch }], view()).size, 0);
  }
  assert.equal(outgoingCards([reply], view()).size, 0);
  assert.equal(outgoingCards([{ ...user, priorWorkspace: true }, reply], view()).size, 0);
  assert.equal(outgoingItems(messages, view({ available: ['mail'] }))[0].pending, true);
  assert.equal(outgoingItems(messages, view())[0].pending, true);
  assert.match(outgoingItems(messages, view())[0].summary, /需连接/);
  assert.equal(outgoingItems([{ ...user, text: '拟一封邀请函' }, reply], view())[0].status, '待补充');
});

test('an offline reply stays editable, links to the original message and changes to its own receipt in place', () => {
  const render = (current: CompanionView) => renderToStaticMarkup(createElement(OutgoingContext.Provider, {
    value: { view: current, run, cards: outgoingCards(messages, current) },
  }, createElement(OutgoingReply, { id: reply.id }, answer)));
  const html = render(view());
  assert.match(html, /邮件正文.*下周来看演示吗/);
  assert.match(html, /在右侧展开编辑/);
  assert.match(html, /让助理改/);
  assert.match(html, /保存/);
  assert.match(html, /未连接/);
  assert.doesNotMatch(html, /拟消息|确认发送/);
  const current = view({
    drafts: [{ draft: { ...original, body: '只保留我的改稿' }, anchor: reply.id, version: 3, updated: 12, receipt: 'a' }],
    receipts: [{ id: 'b', kind: 'lark', status: 'accepted', at: 18 }, { id: 'a', kind: 'mail', status: 'unknown', at: 15 }],
  });
  const after = render(current);
  assert.match(after, /只保留我的改稿/);
  assert.match(after, /在「应用与服务」选择原账号的已发送邮箱/);
  assert.match(after, /<button[^>]+disabled=""[^>]*>允许核对一次/);
  assert.doesNotMatch(after, /飞书已接收|确认发送|核对发送内容|<textarea/);
  const [row] = outgoingItems(messages, current);
  assert.equal(row.id, reply.id);
  assert.equal(row.pending, false);
  assert.equal(row.status, '待查回执');
});

test('local save and explicit rewrite never select a transport or silently replace a saved version', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let request: string[] = [];
  const visible = new Map([[reply.id, reply.at]]);
  const service = new CompanionOutgoing(db, {
    grant: () => undefined,
    sources: who => who === owner ? visible : new Map(),
    revise: async (...args) => { request = args; return '方便来吗？'; },
  });
  const location = { anchor: reply.id, version: 0 };
  await service.command(owner, { op: 'outgoingSave', draft: original, location });
  assert.deepEqual(request, []);
  const instruction = '改短一点';
  const next = await service.command(owner, { op: 'outgoingRevise', location: { ...location, version: 1 }, body: original.body, instruction });
  assert.equal(next, '方便来吗？');
  assert.deepEqual(request, [owner, reply.id, original.body, instruction]);
  assert.deepEqual(service.view(owner).drafts?.[0].draft, original);
  assert.equal(service.view(owner).preview, undefined);
  await assert.rejects(service.command(owner, { op: 'outgoingSave', draft: original, location }), /变化/);
  await assert.rejects(service.command('other', { op: 'outgoingSave', draft: original, location }), /变化/);
  visible.delete(reply.id);
  assert.deepEqual(service.view(owner).drafts, []);
  await assert.rejects(service.command(owner, { op: 'outgoingRevise', location: { ...location, version: 1 }, body: original.body, instruction }), /变化/);
  visible.set(reply.id, reply.at);
  service.beforeClear(owner, { since: reply.at, until: reply.at });
  assert.deepEqual(service.view(owner).drafts, []);
});

test('conflicts use one time scale and actual intersection, then retain an unaddressed suggestion in the original alert', () => {
  const start = Date.now() + 600_000;
  const minute = 60_000;
  const conflict: ScheduleConflict = {
    slots: [{ start, end: start + 30 * minute }, { start: start + 15 * minute, end: start + 45 * minute }],
    suggestion: { start: start + 60 * minute, end: start + 90 * minute },
    until: start + 30 * minute, version: 1, grants: [],
  };
  const html = renderToStaticMarkup(createElement(ConflictChoice, { id: 'conflict:id', conflict, run }));
  assert.match(html, /冲突时间带/);
  assert.match(html, /重叠 15 分钟/);
  assert.match(html, /建议改到/);
  assert.match(html, /仍需向对方确认/);
  const current = view();
  current.alerts = [{ id: 'conflict:id', at: start, priority: 'important', title: '', text: '', conflict: { ...conflict, decision: 'draft' } }];
  const card = outgoingCards([], current).get('companion-alert-conflict:id');
  assert.equal(card?.draft.to, '');
  assert.match(card!.draft.body, /方便改到/);
  assert.equal(outgoingItems([], current)[0].status, '待补充');
  assert.equal(outgoingCards([], view()).size, 0);
});

test('a missing or invalid address has an inline correction and never counts as a pending approval', () => {
  const render = (to: string) => {
    const current = view({ drafts: [{ draft: { ...original, to }, anchor: reply.id, version: 1, updated: 2 }] });
    const [row] = outgoingItems(messages, current);
    assert.equal(row.id, reply.id);
    assert.equal(row.pending, false);
    assert.equal(row.status, '待补充');
    return renderToStaticMarkup(createElement(OutgoingContext.Provider, {
      value: { view: current, run, cards: outgoingCards(messages, current) },
    }, createElement(OutgoingReply, { id: reply.id })));
  };
  assert.match(render(''), /已保存 · 待补充.*收件人邮箱<input.*disabled=""[^>]*>核对发送内容/);
  assert.doesNotMatch(render(''), /正文已起草|补充收件人邮箱后/);
  assert.match(render('oops@'), /请填写一个完整的收件人邮箱/);
});
