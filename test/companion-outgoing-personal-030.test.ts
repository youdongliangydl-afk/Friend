import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { companionSourceBinding } from '../src/pi/companion-sources';
import type { CompanionOutgoingDraft } from '../src/pi/companion-outgoing-contract';
import type { CompanionOutgoingOptions } from '../src/pi/companion-outgoing';
import { companionOutgoingLark, type OutgoingResult, type OutgoingTransport } from '../src/pi/companion-outgoing-transport';
import type { Message } from '../src/pi/shared';

const owner = 'synthetic-personal';
const first = 'oc_test_first';
const second = 'oc_test_second';
const identity = 'mock-user';
const scope = `${first}\n${second}`;
const anchor = 'invitation:test';
const draft: CompanionOutgoingDraft = { kind: 'lark', to: '', body: '周六 13:30 东馆南门见，14:00 入场。' };
const actor = { identity, sender: 'ou_test_sender', label: '许宁' };

function fixture(t: TestContext, initial: Message[] = []) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const messages = [...initial];
  const writes: CompanionOutgoingDraft[] = [];
  const announcements: string[] = [];
  let verifyReads = 0;
  let result: OutgoingResult = { status: 'accepted', providerId: 'om_mock_accepted' };
  let enabled = true;
  let time = 1_000;
  let peerChanged = false;
  const lark: OutgoingTransport = {
    async actor(_, context) { context.checkActor(actor); return actor; },
    async recipient(to, context) {
      context.checkActor(actor);
      return to === first ? { to, peer: peerChanged ? 'ou_changed_a' : 'ou_test_a', label: '林晓', detail: '同学' }
        : to === second ? { to, peer: 'ou_test_b', label: '林晓', detail: '同事' } : undefined;
    },
    async send(value, sender, _, context) { context.checkActor(sender); writes.push(value); return result; },
    async verify(_, context) { context.check(); ++verifyReads; return 'missing'; },
  };
  const options: CompanionOutgoingOptions = {
    now: () => ++time,
    grant: (who, kind) => enabled && who === owner && kind === 'lark'
      ? { scope, binding: companionSourceBinding(owner, kind, scope, identity), revision: 1 } : undefined,
    linkedCurrent: (who, item) => who === owner && item.startsWith('invitation:'),
    messages: who => who === owner ? messages : [],
    sources: who => new Map(who === owner ? messages.filter(item => item.role === 'assistant').map(m => [m.id, m.at]) : []),
    announce: (who, text) => { if (who === owner) announcements.push(text); },
    transports: { lark },
  };
  let service = new CompanionOutgoing(db, options);
  const view = () => service.view(owner);
  const location = (item = anchor) => ({ anchor: item, version: view().drafts?.find(d => d.anchor === item)?.version ?? 0 });
  const saved = (item = anchor) => view().drafts?.find(d => d.anchor === item);
  const save = (value: CompanionOutgoingDraft, item = anchor) => service.command(owner, { op: 'outgoingSave', location: location(item), draft: value });
  const review = async (value = saved()!.draft, item = anchor) => {
    await service.command(owner, { op: 'outgoingPreview', location: location(item), draft: value });
    return view().preview!;
  };
  const choose = async (item = anchor, value = saved(item)?.draft ?? draft) => {
    await service.command(owner, { op: 'outgoingFindRecipients', location: location(item) });
    const [match] = view().recipientChoices!.options;
    await service.command(owner, { op: 'outgoingChooseRecipient', location: location(item), id: match.id, draft: value });
  };
  const correct = (body: string, id = 'change') => {
    const instruction = `等等，改成${body.includes('13:50') ? '一点五十' : '一点四十五'}`;
    service.noteDialogueTurn(owner, messages, instruction, id);
    messages.push({ id, at: ++time, role: 'user', text: `【语音转写】${instruction}` },
      { id: `${id}-reply`, at: ++time, role: 'assistant', finalAnswer: true, text: `消息草稿\n正文：${body}` });
  };
  return {
    db, view, location, saved, save, review, choose, messages, writes, announcements, correct,
    get service() { return service; }, get reads() { return verifyReads; },
    confirm: (id: string) => service.command(owner, { op: 'outgoingConfirm', id }),
    open() { service = new CompanionOutgoing(db, options); },
    result(status: OutgoingResult['status']) { result = { status }; },
    enabled(value: boolean) { enabled = value; },
    replacePeer() { peerChanged = true; },
  };
}

const transcript: Message[] = [
  { id: 'first-user', at: 1, role: 'user', text: '给林晓写一条飞书消息，别发入场码' },
  { id: 'first-draft', at: 2, role: 'assistant', finalAnswer: true, text: `飞书消息草稿\n正文：${draft.body}` },
];

test('P06 a spoken correction revokes the ready review, retains old text and requires a fresh click', async t => {
  const h = fixture(t, transcript);
  await h.choose('first-draft');
  const before = await h.review(h.saved('first-draft')!.draft, 'first-draft');
  h.correct('周六 13:45 东馆南门见，14:00 入场。');
  await assert.rejects(h.confirm(before.id), /失效/);
  h.open();
  const version = h.saved('first-draft')!;
  assert.equal(version.revision?.previous.body, draft.body);
  assert.equal(version.displayVersion, 2);
  assert.equal(version.privacy?.noEntryCode, true);
  assert.equal(version.recipient?.label, '林晓');
  assert.match(version.draft.body, /13:45/);
  await h.service.command(owner, { op: 'outgoingRestore', location: h.location('first-draft') });
  assert.equal(h.saved('first-draft')?.draft.body, draft.body);
  assert.equal(h.view().preview, undefined);
  assert.equal(h.writes.length, 0);
});

test('P07 same-name destinations require explicit choice and same peer at review and confirm', async t => {
  const h = fixture(t, transcript);
  await assert.rejects(h.review({ ...draft, to: first }, 'first-draft'), /核对收件人/);
  await h.service.command(owner, { op: 'outgoingFindRecipients', location: h.location('first-draft') });
  const choices = h.view().recipientChoices!.options;
  assert.deepEqual(choices.map(item => [item.label, item.detail]), [['林晓', '同学'], ['林晓', '同事']]);
  assert.doesNotMatch(JSON.stringify(choices), /oc_test|ou_test/);
  await assert.rejects(h.service.command(owner, {
    op: 'outgoingChooseRecipient', location: h.location('first-draft'), id: first, draft,
  }), /核对收件人/);
  await h.service.command(owner, { op: 'outgoingChooseRecipient', location: h.location('first-draft'),
    id: choices[0].id, draft: { ...draft, to: second } });
  assert.equal(h.saved('first-draft')?.draft.to, first);
  const review = await h.review(h.saved('first-draft')!.draft, 'first-draft');
  assert.equal(review.addressee, '林晓');
  h.replacePeer();
  await assert.rejects(h.confirm(review.id), /核对收件人/);
  assert.equal(h.writes.length, 0);
});

test('P08 protected terms stay active across edits and restart, while clock times remain usable', async t => {
  const h = fixture(t);
  h.service.prepareLinkedDraft(owner, anchor, draft, { noEntryCode: true, privateTerms: ['EXH-792'], requiresVerifiedRecipient: true });
  await h.choose();
  const review = await h.review();
  assert.deepEqual(review.privacy, { noEntryCode: true, blocked: false });
  await assert.rejects(h.review({ ...h.saved()!.draft, body: '周六 13:30，给你 E X H-7 9 2。' }), /入场码/);
  await assert.rejects(h.confirm(review.id), /失效/);
  h.open();
  assert.equal(h.saved()?.privacy?.blocked, true);
  assert.doesNotMatch(JSON.stringify(h.view()), /privateTerms/);
  await h.save({ ...h.saved()!.draft, body: '周六 13:45 东馆南门见。' });
  assert.equal((await h.review()).privacy?.blocked, false);
  assert.equal(h.writes.length, 0);
});

test('P09 accepted receipt names the submitted version, and announces that version only once', async t => {
  const h = fixture(t);
  const trusted = { noEntryCode: true as const, requiresVerifiedRecipient: true as const, summary: '13:30 待核对' };
  h.service.prepareLinkedDraft(owner, anchor, draft, trusted);
  await h.choose();
  const review = await h.review({ ...h.saved()!.draft, body: '13:45 东馆南门见，14:00 入场。' });
  await h.confirm(review.id);
  await h.confirm(review.id);
  h.open();
  const receipt = h.view().receipts[0];
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.submission?.anchor, anchor);
  assert.equal(receipt.submission?.version, review.displayVersion);
  assert.equal(receipt.submission?.recipient, '林晓');
  assert.deepEqual(receipt.submission?.draft, h.writes[0]);
  assert.equal(receipt.submission?.summary, '13:45 碰面消息');
  assert.deepEqual(h.announcements, ['给林晓的13:45 碰面消息，飞书已接收。']);
  assert.doesNotMatch(JSON.stringify(h.db.prepare('SELECT * FROM pi_companion_outgoing').all()), /oc_test_first|ou_test_sender|东馆南门/);
});

test('P09 uncertain timing in a submitted edit falls back to recipient and acceptance', async t => {
  const h = fixture(t);
  h.service.prepareLinkedDraft(owner, anchor, draft,
    { addressee: '林晓', requiresVerifiedRecipient: true, summary: '13:30 待核对' });
  await h.choose();
  const review = await h.review({ ...h.saved()!.draft, body: '13:30 或者 13:45 东馆南门见。' });
  await h.confirm(review.id);
  assert.equal(h.view().receipts[0].submission?.summary, undefined);
  assert.deepEqual(h.announcements, ['给林晓的消息，飞书已接收。']);
});

test('P10 unknown dispatch is recoverable by original version and duplicate sends stay blocked', async t => {
  const h = fixture(t);
  h.service.prepareLinkedDraft(owner, anchor, draft, { requiresVerifiedRecipient: true });
  await h.choose();
  const review = await h.review();
  h.result('unknown');
  await h.confirm(review.id);
  h.open();
  assert.equal(h.view().receipts[0].submission?.version, review.displayVersion);
  assert.equal(h.service.linkedSubmission(owner, anchor), 'unknown');
  await h.service.command(owner, { op: 'outgoingVerify', id: review.id });
  await h.service.command(owner, { op: 'outgoingVerify', id: review.id });
  assert.equal(h.reads, 1);
  assert.equal(h.view().receipts[0].verification, 'missing');
  await assert.rejects(h.review(), /草稿已经变化/);
  assert.throws(() => h.service.prepareLinkedCorrection(owner, anchor, `${anchor}:correction:2`, draft), /失效/);
  assert.equal(h.writes.length, 1);
  assert.equal(h.announcements.length, 0);
});

test('P11 explicit refusal allows the same version to be re-reviewed after a grant recovers', async t => {
  const h = fixture(t);
  h.service.prepareLinkedDraft(owner, anchor, draft, { requiresVerifiedRecipient: true });
  await h.choose();
  const firstReview = await h.review();
  h.result('rejected');
  await h.confirm(firstReview.id);
  h.enabled(false);
  await assert.rejects(h.review(), /连接/);
  h.enabled(true);
  const newReview = await h.review();
  assert.notEqual(newReview.id, firstReview.id);
  assert.equal(newReview.displayVersion, firstReview.displayVersion);
  assert.equal(h.writes.length, 1);
  await h.confirm(newReview.id);
  assert.equal(h.writes.length, 2);
});

test('P11 Lark permits retry only after a structured and definitive provider rejection', async () => {
  let code = 230035;
  const transport = companionOutgoingLark(async (args, _signal, _failure, opts) => {
    assert.equal(args[1], '+messages-send');
    assert.equal(opts?.readRejection, true);
    return { ok: false, identity: 'user', error: { code } };
  });
  const context = { grant: { scope, binding: 'test', revision: 1 }, signal: new AbortController().signal,
    check() {}, checkActor() {} };
  const value = { ...draft, to: first };
  assert.deepEqual(await transport.send(value, actor, 'mock-1', context), { status: 'rejected' });
  code = 230049;
  assert.deepEqual(await transport.send(value, actor, 'mock-2', context), { status: 'unknown' });
});

test('P29 a change after acceptance creates a distinct correction and discarding preserves the original', async t => {
  const h = fixture(t, transcript);
  await h.choose('first-draft');
  const firstReview = await h.review(h.saved('first-draft')!.draft, 'first-draft');
  await h.confirm(firstReview.id);
  h.correct('刚才说的时间改为 13:50，还是东馆南门见。');
  const correction = h.saved('change-reply');
  assert.equal(correction?.correctionOf, 'first-draft');
  assert.match(correction?.draft.body ?? '', /更正：.*13:50/);
  assert.equal(correction?.draft.to, first);
  assert.equal(h.saved('first-draft')?.draft.body, draft.body);
  const secondReview = await h.review(correction!.draft, correction!.anchor);
  await h.service.command(owner, { op: 'outgoingDiscardCorrection', location: h.location(correction!.anchor) });
  await assert.rejects(h.confirm(secondReview.id), /失效/);
  assert.equal(h.writes.length, 1);
  assert.equal(h.view().receipts[0].submission?.draft.body, draft.body);
  assert.ok(h.view().discardedCorrections?.includes(correction!.anchor));
});

test('P29 linked correction carries the accepted route only for the same person, channel and proof', async t => {
  const h = fixture(t);
  const rules = { addressee: '林晓', requiresVerifiedRecipient: true as const };
  h.service.prepareLinkedDraft(owner, anchor, draft, rules);
  await h.choose();
  const firstReview = await h.review();
  await h.confirm(firstReview.id);
  const body = '13:45 东馆南门见。';
  const same = h.service.prepareLinkedCorrection(owner, anchor, `${anchor}:same`, { ...draft, body }, rules);
  assert.equal(same.draft.to, first);
  assert.equal(same.recipient?.label, '林晓');
  const other = h.service.prepareLinkedCorrection(owner, anchor, `${anchor}:other`,
    { ...draft, body, to: first }, { ...rules, addressee: '孟老师' });
  assert.equal(other.draft.to, '');
  assert.equal(other.recipient, undefined);
  await assert.rejects(h.review({ ...other.draft, to: first }, other.anchor), /核对收件人/);
  const otherChannel = h.service.prepareLinkedCorrection(owner, anchor, `${anchor}:mail`,
    { kind: 'mail', to: '', subject: '周六看展', body }, rules);
  assert.equal(otherChannel.draft.kind, 'mail');
  assert.equal(otherChannel.draft.to, '');
  assert.equal(otherChannel.recipient, undefined);
  assert.equal(h.view().receipts[0].submission?.draft.to, first);
  assert.equal(h.writes.length, 1);
});

test('P29 spoken change to another person or channel retires the old route and preserves its receipt', async t => {
  for (const change of [
    { text: '收件人改成孟老师。', kind: 'lark' },
    { text: '改用邮件。', kind: 'mail' },
  ]) {
    const h = fixture(t, transcript);
    await h.choose('first-draft');
    const firstReview = await h.review(h.saved('first-draft')!.draft, 'first-draft');
    await h.confirm(firstReview.id);
    h.service.noteDialogueTurn(owner, h.messages, change.text, 'change-route');
    h.messages.push({ id: 'change-route', at: 8, role: 'user', text: change.text },
      { id: 'new-route', at: 9, role: 'assistant', finalAnswer: true, text: '请核对新的收件人。' });
    const separate = h.saved('new-route');
    assert.equal(separate?.correctionOf, 'first-draft');
    assert.equal(separate.draft.kind, change.kind);
    assert.equal(separate.draft.to, '');
    assert.equal(separate.recipient, undefined);
    assert.equal(separate.draft.body, draft.body);
    assert.equal(h.view().receipts[0].submission?.draft.to, first);
    assert.equal(h.writes.length, 1);
  }
});

test('P29 a legacy exact Lark ID stays visible on its receipt but cannot prove a correction recipient', async t => {
  const messages: Message[] = [
    { id: 'first-user', at: 1, role: 'user', text: '写一条消息' },
    { id: 'first-draft', at: 2, role: 'assistant', finalAnswer: true, text: `消息草稿\n正文：${draft.body}` },
  ];
  const h = fixture(t, messages);
  await h.save({ ...draft, to: first }, 'first-draft');
  const firstReview = await h.review(h.saved('first-draft')!.draft, 'first-draft');
  await h.confirm(firstReview.id);
  h.correct('刚才说的时间改为 13:50，还是东馆南门见。');
  const correction = h.saved('change-reply');
  assert.equal(correction?.draft.to, '');
  assert.equal(correction?.requiresVerifiedRecipient, true);
  assert.equal(h.view().receipts[0].submission?.draft.to, first);
  assert.equal(h.writes.length, 1);
});
