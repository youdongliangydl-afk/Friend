import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { CompanionReplyWatches, type ReplySubmission, type ReplyWatchCommand } from '../src/pi/companion-reply-watches';
import { isReplyWatchDelegation, replyAppointment, replyDeadline } from '../src/pi/companion-reply-intent';
import { companionLarkAccount, readCompanionLark, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { CompanionWatches } from '../src/pi/companion-watches';
import type { CompanionOutgoingView } from '../src/pi/companion-outgoing-contract';

const owner = 'person';
const chat = 'oc_fixture';
const contact = 'ou_peer_fixture';
const message = 'om_invitation_fixture';
const sent = new Date(2027, 0, 8, 12).getTime();
const end = new Date(2027, 0, 8, 18).getTime();
const subject = '周六一起看展？周六 13:45 东馆南门见。14:00 入场。';
const model = { id: 'fixture', label: 'Synthetic', identity: 'c'.repeat(64), active: true };
const emptyOutgoing: CompanionOutgoingView = { receipts: [], larkChats: [], available: [] };

async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = sent + 60_000;
  let rows: unknown[] = [];
  let accepted = true;
  let correction: ReplySubmission | undefined;
  let remembered = true;
  let automatic = false;
  let mode = 'p2p';
  const invalidated: string[] = [];
  const retired: string[] = [];
  const scans: boolean[] = [];
  let externalSends = 0;
  const cli: CompanionLarkCli = async args => args[0] === 'auth'
    ? { identities: { user: { available: true, openId: 'ou_fixture_owner' } }, appId: 'fixture' }
    : { ok: true, identity: 'user', data: { chat_id: chat, chat_mode: mode, messages: rows } };
  const signal = new AbortController().signal;
  const account = await companionLarkAccount(cli, signal, () => {});
  const binding = companionSourceBinding(owner, 'lark', chat, account);
  const policy = new CompanionPolicy(db, () => now);
  policy.update(owner, { proactive: true });
  policy.source(owner, 'lark', true, chat, true);
  policy.model(owner, model.identity, ['apps', 'chat']);
  const watches = new CompanionWatches(db, {
    prefs: o => policy.get(o), profile: () => model, online: () => true, locked: () => false,
    route: () => 'fixture', binding: () => binding, valid: () => true, available: () => Infinity,
  }, () => now);
  const submission: ReplySubmission = {
    anchor: 'invitation:one', at: sent, kind: 'lark', to: chat, body: subject, providerId: message, grantBinding: binding,
  };
  const replies = new CompanionReplyWatches(db, {
    watches, prefs: o => policy.get(o), binding: () => binding,
    automatic: () => automatic,
    submission: (o, id) => accepted && o === owner && id === 'receipt' ? submission : undefined,
    submissionAt: (o, anchor) => o === owner && anchor === correction?.anchor ? correction : undefined,
    contact: (_o, _kind, to) => remembered && to === chat ? { name: '小林', display: '林晓（小林）', sender: contact } : undefined,
    changed: (_o, _id, scan) => scans.push(scan),
    invalidate: (o, anchor) => { invalidated.push(anchor); outgoing.invalidateDraft(o, anchor); },
    invalidateAlternatives: (_o, original) => { retired.push(original); return true; },
  }, () => now);
  const outgoing = new CompanionOutgoing(db, {
    now: () => now,
    grant: (o, kind) => kind === 'lark' && o === owner
      ? { scope: chat, binding, revision: policy.get(owner).grants.lark.updatedAt } : undefined,
    inquiry: (o, anchor) => replies.inquiry(o, anchor),
    beforeInquiryConfirm: async () => { if (!await scan()) throw Error('改约依据已更新'); },
    transports: { lark: {
      actor: async () => ({ identity: account, sender: 'ou_fixture_owner', label: '测试用户' }),
      send: async () => { externalSends++; return { status: 'accepted', providerId: 'om_confirmed_fixture' }; },
      verify: async () => 'unavailable',
    } },
  });
  const offer = (text = '帮我盯着小林的回复，到周五下午六点。') =>
    replies.offer(owner, text, [], emptyOutgoing, 'receipt');
  const view = () => replies.view(owner)[0];
  const act = (action: ReplyWatchCommand['action'], deadline = end) => {
    const { id, version } = view();
    const command = { op: 'replyWatch' as const, id, version };
    if (action === 'allow') replies.command(owner, { ...command, action, deadline });
    else replies.command(owner, { ...command, action });
  };
  function push(body: string, options: { root?: string; sender?: string; at?: number } = { root: message }) {
    now += 60_000;
    rows = [{
      message_id: 'om_reply_fixture_' + now, msg_type: 'text', chat_id: chat, parent_id: options.root,
      create_time: options.at ?? now, sender: { id: options.sender ?? contact, sender_type: 'user' },
      content: JSON.stringify({ text: body }),
    }, ...rows];
  }
  async function scan() {
    const watch = watches.active(owner)[0]?.item;
    if (!watch) return false;
    const samples = await readCompanionLark(chat, account, cli, signal, () => {}, undefined, [], [chat]);
    return replies.scan(owner, watch, [{ target: watch.targets[0], samples }], policy.get(owner));
  }
  return { replies, offer, view, act, watches, policy, scans, invalidated, retired, push, scan, submission, outgoing,
    auto: () => { automatic = true; },
    externalSends: () => externalSends,
    acceptedCorrection: (anchor: string, body: string, providerId: string) => {
      correction = { ...submission, anchor, body, providerId, at: now };
    },
    setNow: (at: number) => now = at, setAccepted: (yes: boolean) => accepted = yes, forget: () => remembered = false,
    setMode: (next: string) => mode = next, clearSource: () => rows = [],
  };
}

test('036 an authorized follow-up with an explicit deadline starts once; a missing deadline stays open', async t => {
  const ready = await fixture(t);
  ready.auto();
  assert.equal(ready.offer(), true);
  assert.equal(ready.view().state, 'waiting');
  assert.equal(ready.view().deadline, end);
  assert.equal(ready.replies.delegationStarted(owner, [], emptyOutgoing, 'receipt'), true);
  assert.equal(ready.offer(), false);
  assert.deepEqual(ready.scans, [true]);
  assert.equal(ready.externalSends(), 0);

  const missing = await fixture(t);
  missing.auto();
  assert.equal(missing.offer('帮我盯着小林的回复。'), true);
  assert.equal(missing.view().state, 'offer');
  assert.deepEqual(missing.scans, []);
});

test('P18 requires an explicit scoped delegation and a known anchored submission, then separate approval', async t => {
  const f = await fixture(t);
  assert.equal(isReplyWatchDelegation('怎么帮我等小林的回复？'), false);
  assert.equal(isReplyWatchDelegation('帮我盯着小林的回复，到周五下午六点。'), true);
  assert.equal(replyDeadline('到周五下午六点。', sent), end);
  assert.equal(replyAppointment(subject, sent)?.place, '东馆南门');
  const yearEnd = new Date(2026, 11, 31, 12).getTime();
  assert.equal(replyDeadline('到1月2日下午6:00。', yearEnd), new Date(2027, 0, 2, 18).getTime());
  const january = replyAppointment('小林，1月2日（周六） 13:45 在东馆南门见面，14:00 入场。', yearEnd);
  assert.equal(january?.day, '2027-01-02');
  assert.equal(january?.cutoff?.minute, 14 * 60);
  assert.equal(f.offer('帮我盯着其他人的回复。'), false);
  f.setAccepted(false);
  assert.equal(f.offer(), false);
  f.setAccepted(true);
  assert.equal(f.offer(), true);
  assert.equal(f.view().state, 'offer');
  assert.equal(f.view().deadline, end);
  assert.deepEqual(f.scans, []);
  assert.deepEqual(f.watches.list(owner), []);
  assert.throws(() => f.replies.command('another', { op: 'replyWatch', action: 'allow',
    id: f.view().id, version: f.view().version, deadline: end }));
  f.act('allow');
  assert.equal(f.view().state, 'waiting');
  assert.deepEqual(f.scans, [true]);
  assert.deepEqual(f.watches.list(owner)[0].targets, [{ kind: 'lark', object: chat }]);
  assert.throws(() => f.act('allow'));
  assert.equal(f.replies.linked(owner, 'invitation:one').length, 1);
});

test('P19 remembers a quiet acknowledgement and closes only on an explicit exact appointment', async t => {
  const f = await fixture(t);
  assert.equal(f.offer(), true);
  f.act('allow');
  f.forget(); // A restart does not erase the author identity confirmed at approval.
  f.push('好，周六 13:45 东馆南门见。', { root: message, sender: 'ou_other' });
  await f.scan();
  assert.equal(f.view().state, 'waiting');
  f.clearSource();
  f.push('收到，我看下。', {});
  await f.scan();
  assert.equal(f.view().state, 'waiting');
  f.push('收到，我看下。');
  await f.scan();
  assert.equal(f.view().state, 'received');
  const version = f.view().version;
  f.push('收到，我看下。');
  assert.equal(await f.scan(), true);
  assert.equal(f.view().version, version);
  f.push('我大概周六 13:45 东馆南门见。');
  await f.scan();
  assert.equal(f.view().state, 'received');
  f.push('好，周六 13:45 东馆南门见。');
  await f.scan();
  assert.equal(f.view().state, 'agreed');
  assert.equal(f.view().appointment, '周六 13:45 东馆南门');
  assert.equal(f.watches.list(owner)[0].state, 'handled');
});

test('P20 shows evidenced arrival margin, invalidates stale review, and requires a successful current read', async t => {
  const f = await fixture(t);
  f.offer(); f.act('allow');
  f.push('我最早 13:55 到。');
  assert.equal(await f.scan(), false);
  const first = f.view();
  assert.equal(first.state, 'reschedule');
  assert.equal(first.correction?.cutoff?.gap, 5);
  assert.equal(first.correction?.body, '那就 周六 13:55 东馆南门见？');
  assert.equal(f.replies.inquiry(owner, first.inquiryAnchor!)?.canAsk, true);
  assert.deepEqual(f.retired, ['invitation:one']);
  assert.equal(first.oldDraftStopped, true);
  assert.equal(await f.scan(), true);
  f.clearSource();
  assert.equal(await f.scan(), false);
  f.push('我只能 13:58 到。');
  assert.equal(await f.scan(), false);
  assert.equal(f.view().correction?.cutoff?.gap, 2);
  assert.notEqual(f.view().inquiryRevision, first.inquiryRevision);
  assert.equal(f.invalidated.at(-1), first.inquiryAnchor);
  f.act('skip');
  assert.equal(f.view().correction, undefined);
  assert.equal(f.replies.inquiry(owner, first.inquiryAnchor!)?.canAsk, false);
});

test('a confirmed correction supersedes the old appointment for subsequent replies', async t => {
  const f = await fixture(t);
  f.offer(); f.act('allow');
  f.push('我最早 13:55 到。');
  await f.scan();
  const pending = f.view();
  const correctionId = 'om_correction_fixture';
  f.acceptedCorrection(pending.inquiryAnchor!, pending.correction!.body, correctionId);
  f.push('好，周六 13:45 东馆南门见。', { root: message });
  await f.scan();
  assert.notEqual(f.view().state, 'agreed');
  f.push('好，周六 13:55 东馆南门见。', { root: correctionId });
  await f.scan();
  assert.equal(f.view().state, 'agreed');
  assert.equal(f.view().appointment, '周六 13:55 东馆南门');
});

test('P20 uses the existing confirmation path and rejects an in-flight stale preview before transport', async t => {
  const f = await fixture(t);
  f.offer(); f.act('allow');
  f.push('我最早 13:55 到。');
  await f.scan();
  async function review() {
    const { inquiryAnchor: anchor, inquiryRevision: revision, correction } = f.view();
    const version = f.outgoing.view(owner).drafts?.find(item => item.anchor === anchor)?.version ?? 0;
    await f.outgoing.command(owner, { op: 'outgoingInquiry', location: { anchor: anchor!, version },
      revision: revision!, body: correction!.body, review: true });
    const preview = f.outgoing.view(owner).preview;
    assert.ok(preview);
    return preview.id;
  }
  const first = await review();
  f.push('我只能 13:58 到。');
  await assert.rejects(f.outgoing.command(owner, { op: 'outgoingConfirm', id: first }), /改约依据已更新/u);
  assert.equal(f.externalSends(), 0);
  const updated = await review();
  await f.outgoing.command(owner, { op: 'outgoingConfirm', id: updated });
  await f.outgoing.command(owner, { op: 'outgoingConfirm', id: updated }).catch(() => {});
  assert.equal(f.externalSends(), 1);
});

test('P21 expiry leaves an in-place result, stopping does not renew, and changed authority cannot read', async t => {
  const f = await fixture(t);
  f.offer(); f.act('allow');
  f.setNow(end);
  f.watches.reconcile(owner);
  assert.equal(f.view().state, 'expired');
  assert.deepEqual(f.scans, [true]);
  f.act('renew');
  assert.equal(f.view().state, 'offer');
  assert.equal(f.view().deadline, undefined);
  assert.deepEqual(f.scans, [true]);
  f.act('allow', end + 3_600_000);
  f.act('stop');
  assert.equal(f.view().state, 'stopped');
  assert.equal(f.watches.active(owner).length, 0);
  f.replies.clear(owner, { since: sent, until: end });
  assert.deepEqual(f.replies.view(owner), []);
  assert.deepEqual(f.scans, [true, true, false, false]);
});

test('a revoked watch cannot disclose current reply text or give the sender an inquiry', async t => {
  const f = await fixture(t);
  f.offer(); f.act('allow');
  f.push('我最早 13:55 到。');
  await f.scan();
  const old = f.view();
  f.policy.source(owner, 'lark', false, '');
  f.watches.reconcile(owner);
  assert.equal(f.view().quote, undefined);
  assert.equal(f.view().state, 'paused');
  assert.equal(f.replies.inquiry(owner, old.inquiryAnchor!), undefined);
});

test('037 structured reply watch resolves a real receipt and peer; a pronoun string is not authority', async t=>{
  const f=await fixture(t);
  f.auto();
  f.submission.subject='超过八人提醒我，拟一份场地询问。';
  const offer=(reference:string|null)=>f.replies.offerScope(owner,{reference,deadline:end},[],emptyOutgoing,'receipt');
  assert.equal(offer('这次邀约'),false);
  assert.equal(offer('林晓'),false);
  f.setAccepted(false);
  assert.equal(offer(null),false);
  f.setAccepted(true);
  assert.equal(offer('小林'),true);
  assert.equal(f.watches.list(owner)[0].condition,undefined);
  assert.equal(offer(null),false);
  assert.deepEqual(f.scans,[true]);
  assert.equal(f.view().deadline,end);
  assert.equal(f.externalSends(),0);
});
