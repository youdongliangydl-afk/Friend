import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import { voiceFixture } from './voice-model-fixture';
import test from 'node:test';
import { PersonalInvitationService, type InvitationDependencies } from '../src/pi/companion-invitations';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { companionSourceBinding } from '../src/pi/companion-sources';
import type { CompanionOutgoingDraft, CompanionOutgoingReceipt, LinkedOutgoingRules } from '../src/pi/companion-outgoing-contract';
import type { OutgoingTransport } from '../src/pi/companion-outgoing-transport';
import type { SourceSample } from '../src/pi/companion-contract';

const now = new Date(2027, 0, 1, 10).getTime();
const local = (hour: number, minute: number) => new Date(2027, 0, 2, hour, minute).getTime();
const request = '帮我核对周六看展的预约邮件和日历，约小周提前半小时在入口碰面，用飞书发给小周，别带入场码。';
const owner = 'personal';
const reservation: SourceSample = {
  kind: 'mail',
  key: 'reservation',
  title: '美术馆展览预约确认',
  text: '1月2日 入场时间：14:00\n入口：东馆南门\n入场码：AX7P91',
  at: now - 3600000,
};

function fixture() {
  const db = new DatabaseSync(':memory:');
  const source = (kind: string, revision = 1) => ({ scope: kind === 'mail' ? '测试帐户/收件箱' : '本人的日历',
    binding: kind.padEnd(64, '0'), revision });
  const config = {
    live: true, stamp: 'model-route', mail: [reservation],
    calendar: 'covered' as 'covered' | 'partial' | 'fail',
    busy: [] as { start: number; end: number }[],
    source: { mail: source('mail'), calendar: source('calendar') } as Record<'mail'|'calendar', ReturnType<typeof source> | undefined>,
  };
  const reads: { kind: string; calendar?: { start: number; end: number } }[] = [];
  const writes = new Map<string, CompanionOutgoingDraft>();
  const rules = new Map<string, LinkedOutgoingRules>();
  const invalidated: string[] = [];
  const status = new Map<string, CompanionOutgoingReceipt['status']>();
  const correction: [string, string][] = [];
  const automaticSends: string[] = [];
  let changed = 0;
  let wait: (() => Promise<void>) | undefined;
  const dep: InvitationDependencies = {
    live: who => who === owner && config.live,
    stamp: () => config.stamp || undefined,
    source: (_who, kind) => config.source[kind],
    changed: () => { changed++; },
    now: () => now,
    async read(_who, kind, guard, evidence) {
      guard.check();
      reads.push({ kind, calendar: evidence && { start: evidence.start, end: evidence.end } });
      if (wait) await wait();
      guard.check();
      if (kind === 'mail') return config.mail;
      if (config.calendar === 'fail') throw Error('模拟权限错误');
      if (config.calendar === 'covered' && evidence) {
        const busy = config.busy.map(slot => ({ start: Math.max(slot.start, evidence.start), end: Math.min(slot.end, evidence.end) }))
          .filter(slot => slot.start < slot.end);
        evidence.onCoverage({ start: evidence.start, end: evidence.end, busy });
      }
      return [];
    },
  };
  const outgoing = {
    invalidateDraft: (_who: string, anchor: string) => {
      invalidated.push(anchor);
      return status.has(anchor) ? 'submitted' as const : 'invalidated' as const;
    },
    forgetLinkedDraft: (_who: string, anchor: string) => { writes.delete(anchor); rules.delete(anchor); },
    linkedSubmission: (_who: string, anchor: string) => status.get(anchor),
    prepareLinkedDraft: (_who: string, anchor: string, draft: CompanionOutgoingDraft, checked: LinkedOutgoingRules) => {
      writes.set(anchor, draft);
      rules.set(anchor, checked);
    },
    prepareLinkedCorrection: (who: string, original: string, anchor: string, draft: CompanionOutgoingDraft, checked: LinkedOutgoingRules) => {
      correction.push([original, anchor]);
      outgoing.prepareLinkedDraft(who, anchor, draft, checked);
    },
    view: () => ({ available: ['lark'] as const }),
    deliverPrepared: async (_who: string, current: () => boolean, anchor: string) => {
      if (!current()) return;
      automaticSends.push(anchor);
      status.set(anchor, 'accepted');
      return '飞书已接收。';
    },
  };
  const service = new PersonalInvitationService(db, dep, outgoing);
  return { config, dep, db, outgoing, reads, writes, rules, invalidated, status, correction, service, source, automaticSends,
    changed: () => changed, wait: (callback: () => Promise<void>) => { wait = callback; } };
}

test('036 explicit invitation authorization survives only a scoped missing-input answer and can be cancelled', async () => {
  const live = fixture();
  live.dep.automatic = () => true;
  live.config.calendar = 'fail';
  const pending = await live.service.actionTurn(owner, 'pending', request);
  equal(pending?.status, 'needs_input');
  deepEqual(live.automaticSends, []);
  const complete = await live.service.actionTurn(owner, 'clarify', '周六下午一点半我有空');
  equal(complete?.summary, '飞书已接收。');
  deepEqual(live.automaticSends, [pending!.anchor]);
  live.db.close();

  const revoked = fixture();
  revoked.dep.automatic = () => true;
  revoked.config.calendar = 'fail';
  await revoked.service.actionTurn(owner, 'pending', request);
  revoked.service.cancelAutomaticSend(owner);
  equal((await revoked.service.actionTurn(owner, 'clarify', '周六下午一点半我有空'))?.status, 'review');
  deepEqual(revoked.automaticSends, []);
  revoked.db.close();
});

test('036 an invitation ending in a draft, hold, preview, or changed recipient cannot dispatch', async () => {
  for (const change of ['只拟不发', '暂时别发', '取消发送', '发之前给我看', '等我确认再发', '改发给小叶',
    '别急着发', '到明天再发', '我说好再发送', '只是草稿']) {
    const f = fixture();
    f.dep.automatic = () => true;
    await f.service.actionTurn(owner, 'ambiguous', `${request.slice(0, -1)}，${change}。`);
    deepEqual(f.automaticSends, [], change);
    f.db.close();
  }
});

test('a direct request reads only its bound sources and builds one linked draft from complete same-turn coverage', async () => {
  const f = fixture();
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  equal(record.status, 'review', record.summary);
  equal(record.meetingAt, local(13, 30));
  equal(record.location, '东馆南门');
  deepEqual(f.reads, [
    { kind: 'mail', calendar: undefined },
    { kind: 'calendar', calendar: { start: local(13, 30), end: local(14, 0) } },
  ]);
  equal(f.writes.size, 1);
  equal(f.rules.get(record.anchor)?.noEntryCode, true);
  equal(f.rules.get(record.anchor)?.requiresVerifiedRecipient, true);
  ok(!f.writes.get(record.anchor)?.body.includes('AX7P91'));
  equal(f.service.linkedCurrent(owner, record.anchor), true);
  equal(f.service.linkedCurrent('other-owner', record.anchor), false);
  const cold = new PersonalInvitationService(f.db, f.dep, f.outgoing);
  equal(cold.view(owner)[0].id, record.id);
  equal((await cold.actionTurn(owner, 'turn-1', request))?.id, record.id);
  equal(f.reads.length, 2);
  const text = await f.service.command(owner, { op: 'invitationEvidence', id: record.id, version: record.version, key: 'reservation' });
  equal(text.invitationSource?.key, 'reservation');
  equal(text.invitationSource?.text, reservation.text);
  const persisted = String(f.db.prepare('SELECT body FROM pi_personal_invitations WHERE id=?').get(record.id)?.body);
  ok(!persisted.includes('AX7P91'));
});

test('partial or failed calendar reads keep confirmed mail and require an explicit scoped answer or later retry', async () => {
  const f = fixture();
  f.config.calendar = 'partial';
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  equal(record.status, 'needs_input');
  equal(record.evidence.length, 1);
  equal(record.evidence[0].kind, 'mail');
  equal(record.issues.find(issue => issue.kind === 'missing_calendar')?.field, 'time');
  equal(f.writes.size, 0);
  const held = await f.service.setHeld(owner, record.id, record.version, true);
  equal(held.status, 'held');
  equal(held.evidence[0].key, 'reservation');
  equal(f.reads.length, 2);
  f.config.calendar = 'fail';
  const resumed = await f.service.setHeld(owner, held.id, held.version, false);
  equal(resumed.status, 'needs_input');
  const explicit = await f.service.actionTurn(owner, 'turn-2', '周六下午一点半我有空');
  ok(explicit);
  equal(explicit.status, 'review', explicit.summary);
  equal(explicit.id, record.id);
});

test('checking the missing calendar interval again does not reopen already authorized mail', async () => {
  const f = fixture();
  f.config.calendar = 'partial';
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  equal(record.status, 'needs_input');
  f.config.mail = [];
  f.config.calendar = 'covered';
  const result = await f.service.command(owner, { op: 'invitationCalendar', id: record.id, version: record.version });
  equal(result.invitation.status, 'review');
  deepEqual(f.reads.map(read => read.kind), ['mail', 'calendar', 'calendar']);
  ok(result.invitation.evidence.some(evidence => evidence.key === 'reservation'));
  await rejects(f.service.beforeLinkedConfirm(owner, record.anchor), /已变化/u);
  equal(f.service.get(owner, record.id)?.status, 'needs_input');
});

test('a scoped source refusal does not read either app and never restores the declined sources', async () => {
  for (const phrase of ['不要看我的预约邮件和日历', '别查预约邮件和日历', '改成下午一点，别再查日历']) {
    const f = fixture();
    const before = await f.service.actionTurn(owner, 'turn-1', request);
    ok(before);
    equal(f.reads.length, 2);
    const updated = await f.service.actionTurn(owner, 'turn-2', phrase);
    ok(updated);
    equal(updated.id, before.id);
    equal(f.reads.length, 2, phrase);
    ok(updated.evidence.every(row => row.kind !== 'calendar'));
    ok(!updated.issues.some(issue => issue.kind === 'missing_calendar'));
    if (phrase.startsWith('改成')) {
      equal(updated.meetingAt, local(13, 0));
      equal(updated.admissionAt, local(14, 0));
    } else {
      deepEqual(updated.evidence, []);
      equal(updated.admissionAt, undefined);
    }
  }
});

test('a standalone privacy instruction invalidates the prior draft without rereading sources, and never corrects an accepted message', async () => {
  const f = fixture();
  const plain = await f.service.actionTurn(owner, 'turn-1', request.replace('，别带入场码', ''));
  ok(plain);
  equal(f.rules.get(plain.anchor)?.noEntryCode, undefined);
  f.status.set(plain.anchor, 'accepted');
  const sent = await f.service.actionTurn(owner, 'turn-2', '别发入场码');
  match(sent?.summary ?? '', /已提交/u);
  equal(f.correction.length, 0);

  f.status.delete(plain.anchor);
  const revised = await f.service.actionTurn(owner, 'turn-3', '别带入场码');
  ok(revised);
  equal(f.rules.get(plain.anchor)?.noEntryCode, true);
  equal(revised.body, plain.body);
  equal(revised.meetingAt, plain.meetingAt);
  equal(f.reads.length, 2);
  ok(f.invalidated.includes(plain.anchor));
});

test('a live calendar conflict can be corrected in the same draft and an unrelated turn closes that dialogue context', async () => {
  const f = fixture();
  f.config.busy = [{ start: local(13, 20), end: local(13, 40) }];
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  equal(record.status, 'needs_input');
  equal(record.issues.find(issue => issue.kind === 'time_conflict')?.proposedAt, local(13, 45));
  const amended = await f.service.actionTurn(owner, 'turn-2', '在附近，一点四十五可以');
  ok(amended);
  equal(amended.id, record.id);
  equal(amended.status, 'review', amended.summary);
  equal(amended.meetingAt, local(13, 45));
  equal(amended.location, '东馆南门');
  ok(amended.changes?.some(change => change.field === 'time' && change.after === '13:45'));
  equal(await f.service.actionTurn(owner, 'turn-3', '把测试报告改成下午三点提交'), undefined);
  equal(await f.service.actionTurn(owner, 'turn-4', '改成下午一点五十'), undefined);
  equal(f.service.get(owner, record.id)?.meetingAt, local(13, 45));
  const card = await f.service.command(owner, { op: 'invitationReply', id: record.id, version: amended.version, text: '改成下午一点五十' });
  equal(card.invitation.meetingAt, local(13, 50));
});

test('model consent and source binding are required for reads, revoked materials disappear, and stale buttons fail', async () => {
  const f = fixture();
  f.config.stamp = '';
  const unconsented = await f.service.actionTurn(owner, 'turn-1', request);
  ok(unconsented);
  equal(f.reads.length, 0);
  equal(unconsented.evidence.length, 0);
  f.config.stamp = 'model-route';
  const consented = await f.service.actionTurn(owner, 'turn-2', request);
  ok(consented);
  equal(consented.evidence.length, 2);
  f.config.source.mail = undefined;
  equal(f.service.linkedCurrent(owner, consented.anchor), false);
  f.service.reconcile(owner);
  const clean = f.service.get(owner, consented.id);
  ok(clean);
  ok(clean.evidence.every(row => row.kind !== 'mail'));
  equal(clean.admissionAt, undefined);
  equal(f.writes.has(consented.anchor), false);
  await rejects(f.service.command(owner, { op: 'invitationEvidence', id: consented.id, version: consented.version, key: 'reservation' }), /已变化/u);
  f.config.source.mail = f.source('mail', 2);
  equal(f.service.get(owner, consented.id)?.admissionAt, undefined);
  f.config.live = false;
  deepEqual(f.service.view(owner), []);
});

test('a source binding changed during read cannot republish evidence from the old scope', async () => {
  const f = fixture();
  let release: () => void = () => {};
  f.wait(() => new Promise<void>(done => { release = done; }));
  const running = f.service.actionTurn(owner, 'turn-1', request);
  equal(f.reads[0]?.kind, 'mail');
  f.config.source.mail = f.source('mail', 2);
  release();
  await rejects(running, /已变化/u);
  deepEqual(f.service.view(owner), []);
  equal(f.writes.size, 0);
});

test('an in-flight invitation cannot regain correction context after a later unrelated message', async () => {
  const f = fixture();
  let release: () => void = () => {};
  let blocked = true;
  f.wait(() => {
    if (!blocked) return Promise.resolve();
    blocked = false;
    return new Promise<void>(done => { release = done; });
  });
  const pending = f.service.actionTurn(owner, 'turn-1', request);
  equal(await f.service.actionTurn(owner, 'turn-2', '帮我接着整理测试报告'), undefined);
  release();
  const ready = await pending;
  ok(ready);
  equal(await f.service.actionTurn(owner, 'turn-3', '改成下午一点四十五'), undefined);
  equal(f.service.get(owner, ready.id)?.meetingAt, local(13, 30));
});

test('a turn bound to one invitation cannot publish a new invitation or edit the latest different one', async () => {
  const f = fixture();
  const first = await f.service.actionTurn(owner, 'turn-1', request);
  const second = await f.service.actionTurn(owner, 'turn-2', request.replaceAll('小周', '小王'));
  ok(first);
  ok(second);
  const current = () => true;
  const newRequest = request.replaceAll('小周', '小林');
  await rejects(f.service.actionTurn(owner, 'turn-3', newRequest, current, first.id), /已变化/u);
  await rejects(f.service.actionTurn(owner, 'turn-2', '改成西门', current, first.id), /已变化/u);
  equal(f.service.view(owner).length, 2);
  equal(f.reads.length, 4);
  const changed = await f.service.actionTurn(owner, 'turn-4', '改成西门', current, first.id);
  equal(changed?.id, first.id);
  equal(changed?.location, '西门');
  equal(f.service.get(owner, second.id)?.location, second.location);
  equal(f.service.view(owner).length, 2);
});

test('send validation fails closed on new evidence and replaces the old local draft without sending', async () => {
  const f = fixture();
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  await f.service.beforeLinkedConfirm(owner, record.anchor);
  equal(f.reads.length, 4);
  f.config.mail = [reservation, { ...reservation, key: 'later', title: '展览入场须知', text: '1月2日 15:00 入场\n入口：西门' }];
  await rejects(f.service.beforeLinkedConfirm(owner, record.anchor), /已变化/u);
  ok(f.invalidated.includes(record.anchor));
  const after = f.service.get(owner, record.id);
  ok(after);
  equal(after.status, 'needs_input');
  ok(after.issues.some(issue => issue.kind === 'source_conflict'));
  equal(f.service.linkedCurrent(owner, record.anchor), false);
});

test('a newly canceled booking invalidates the outgoing draft before confirmation', async () => {
  const f = fixture();
  const booking = { ...reservation, text: reservation.text + '\n预约编号：A123456' };
  f.config.mail = [booking];
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  equal(record.status, 'review');
  f.config.mail = [booking, { ...booking, key: 'cancelled', at: now, title: '美术馆展览预约取消通知',
    text: '1月2日的预约已取消。\n预约编号：A123456' }];
  await rejects(f.service.beforeLinkedConfirm(owner, record.anchor), /已变化/u);
  const cancelled = f.service.get(owner, record.id);
  ok(cancelled);
  equal(cancelled.status, 'needs_input');
  equal(cancelled.admissionAt, undefined);
  ok(cancelled.evidence.some(row => row.key === 'cancelled'));
  equal(f.service.linkedCurrent(owner, record.anchor), false);
  f.config.mail = [];
  const attempted = await f.service.actionTurn(owner, 'turn-2', '周六13:45在东馆南门见面', () => true, record.id);
  ok(attempted);
  equal(attempted.status, 'needs_input');
  ok(attempted.evidence.some(row => row.key === 'cancelled'));
  equal(f.service.linkedCurrent(owner, record.anchor), false);
  f.config.source.mail = undefined;
  equal(f.service.get(owner, record.id)?.evidence.some(row => row.key === 'cancelled'), false);
});

test('queued or unknown submissions block an edit; only confirmed acceptance allows a separate correction draft', async () => {
  const f = fixture();
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  f.status.set(record.anchor, 'unknown');
  const busy = await f.service.actionTurn(owner, 'turn-2', '改成西门');
  match(busy?.summary ?? '', /先核对上一版/u);
  equal(f.service.get(owner, record.id)?.location, '东馆南门');
  const held = await f.service.setHeld(owner, record.id, record.version, true);
  const resumed = await f.service.setHeld(owner, record.id, held.version, false);
  equal(resumed.status, 'review');
  equal(f.correction.length, 0);
  f.status.set(record.anchor, 'accepted');
  const corrected = await f.service.actionTurn(owner, 'turn-3', '改成西门');
  ok(corrected);
  equal(corrected.anchor, record.anchor);
  ok(corrected.outgoingAnchor);
  equal(f.service.linkedCurrent(owner, corrected.outgoingAnchor), true);
  equal(f.service.linkedCurrent(owner, corrected.anchor), false);
  deepEqual(f.correction, [[record.anchor, corrected.outgoingAnchor]]);
  ok(f.writes.get(record.anchor)?.body.includes('东馆南门'));
  ok(f.writes.get(corrected.outgoingAnchor)?.body.includes('西门'));
});

test('an explicit mail address goes to the existing confirmation route and deleting the invitation removes its local draft', async () => {
  const f = fixture();
  const record = await f.service.actionTurn(owner, 'turn-1', request);
  ok(record);
  const byMail = await f.service.actionTurn(owner, 'turn-2', '邮件发给xiao@example.test');
  ok(byMail);
  const draft = f.writes.get(record.anchor);
  equal(draft?.kind, 'mail');
  equal(draft?.to, 'xiao@example.test');
  f.service.clear(owner, { since: now, until: now });
  equal(f.service.get(owner, record.id), undefined);
  equal(f.service.linkedCurrent(owner, record.anchor), false);
  equal(f.writes.size, 0);
});

const inviteTool = {
  op: 'create', day: '2027-01-02', activity: '看展', recipient: '小周', channel: 'lark',
  leadMinutes: 30, mail: true, calendar: true, omitCode: true, delivery: 'send',
};
const current = () => true;

for (const voice of [false, true]) test(`real outgoing store revalidates and confirms once, then uses its accepted receipt for a separate correction (${voice ? 'voice' : 'text'})`, async t => {
  const f = fixture();
  const sender = { identity: 'fixture-user', sender: 'ou_fixture_sender', label: '周小小' };
  const scope = 'oc_fixture_friend';
  const writes: CompanionOutgoingDraft[] = [];
  const lark: OutgoingTransport = {
    async actor(_, context) { context.checkActor(sender); return sender; },
    async recipient(to, context) {
      context.checkActor(sender);
      return to === scope ? { to, peer: 'ou_fixture_friend', label: '小周' } : undefined;
    },
    async send(draft, actor, _, context) {
      context.checkActor(actor);
      writes.push(draft);
      return { status: 'accepted', providerId: 'om_fixture_accepted' };
    },
    async verify() { return 'unavailable'; },
  };
  let service: PersonalInvitationService;
  const outgoing = new CompanionOutgoing(f.db, {
    now: () => now,
    transports: { lark },
    grant: (who, kind) => who === owner && kind === 'lark'
      ? { scope, binding: companionSourceBinding(owner, kind, scope, sender.identity), revision: 1 }
      : undefined,
    linkedCurrent: (who, anchor) => service.linkedCurrent(who, anchor),
    beforeLinkedConfirm: (who, anchor) => service.beforeLinkedConfirm(who, anchor),
    onDiscardLinkedCorrection: (who, anchor, original) => service.discardCorrection(who, anchor, original),
  });
  service = new PersonalInvitationService(f.db, f.dep, outgoing);

  t.after(() => f.db.close());
  const prepared = voice ? await service.voiceTurn(owner, 'turn-1', inviteTool, current)
    : await service.actionTurn(owner, 'turn-1', request);
  ok(prepared);
  const draft = outgoing.view(owner).drafts?.find(item => item.anchor === prepared.anchor);
  ok(draft);
  const location = { anchor: draft.anchor, version: draft.version };
  await outgoing.command(owner, { op: 'outgoingFindRecipients', location });
  const candidate = outgoing.view(owner).recipientChoices?.options[0];
  ok(candidate);
  await outgoing.command(owner, { op: 'outgoingChooseRecipient', location, id: candidate.id, draft: draft.draft });
  const checked = outgoing.view(owner).drafts?.find(item => item.anchor === prepared.anchor);
  ok(checked);
  await outgoing.command(owner, { op: 'outgoingPreview', location: { anchor: checked.anchor, version: checked.version }, draft: checked.draft });
  const preview = outgoing.view(owner).preview;
  ok(preview);
  equal(writes.length, 0);
  await outgoing.command(owner, { op: 'outgoingConfirm', id: preview.id });
  await outgoing.command(owner, { op: 'outgoingConfirm', id: preview.id });
  equal(writes.length, 1);
  equal(outgoing.linkedSubmission(owner, prepared.anchor), 'accepted');

  const move = { op: 'update', location: '西门' };
  const corrected = voice ? await service.voiceTurn(owner, 'turn-2', move, current)
    : await service.actionTurn(owner, 'turn-2', '改成西门');
  ok(corrected?.outgoingAnchor);
  const newer = outgoing.view(owner).drafts?.find(item => item.anchor === corrected.outgoingAnchor);
  ok(newer);
  equal(newer.correctionOf, prepared.anchor);
  equal(newer.draft.to, scope);
  match(newer.draft.body, /西门/u);
  equal(writes.length, 1);
  ok(outgoing.view(owner).receipts.some(item => item.status === 'accepted' && item.submission?.anchor === prepared.anchor));

  await outgoing.command(owner, { op: 'outgoingDiscardCorrection', location: { anchor: newer.anchor, version: newer.version } });
  const restored = service.get(owner, prepared.id);
  ok(restored);
  equal(restored.location, prepared.location);
  equal(restored.outgoingAnchor, undefined);
  equal(outgoing.linkedSubmission(owner, prepared.anchor), 'accepted');
  equal(writes.length, 1);
  equal(service.linkedCurrent(owner, newer.anchor), false);

  if (voice) await rejects(service.voiceTurn(owner, 'stale-discarded', move, current, corrected), /已变化/u);
  const retry = voice ? await service.voiceTurn(owner, 'turn-3', move, current)
    : await service.actionTurn(owner, 'turn-3', '改成西门');
  ok(retry?.outgoingAnchor);
  ok(retry.outgoingAnchor !== newer.anchor);
  const different = voice ? await service.voiceTurn(owner, 'turn-4', { op: 'update', recipient: '小王' }, current)
    : await service.actionTurn(owner, 'turn-4', '收件人改成小王');
  ok(different?.outgoingAnchor);
  const independent = outgoing.view(owner).drafts?.find(item => item.anchor === different.outgoingAnchor);
  ok(independent);
  equal(independent.correctionOf, undefined);
  equal(independent.draft.to, '');
  equal(independent.recipient, undefined);
  equal(outgoing.linkedSubmission(owner, prepared.anchor), 'accepted');
  equal(writes.length, 1);
});

test('037 structured invitation uses bound evidence and an explicit availability answer can complete the same send once', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.dep.automatic = () => true;
  f.config.calendar = 'fail';
  const pending = await f.service.voiceTurn(owner, 'start', inviteTool, current);
  ok(pending);
  equal(pending.status, 'needs_input');
  equal(pending.location, '东馆南门');
  equal(pending.meetingAt, local(13, 30));
  equal(pending.admissionAt, local(14, 0));
  equal(f.writes.size, 0);
  deepEqual(f.reads.map(read => read.kind), ['mail', 'calendar']);
  const answer = { op: 'update', available: true };
  const done = await f.service.voiceTurn(owner, 'answer', answer, current, pending);
  ok(done);
  equal(done.summary, '飞书已接收。');
  equal(done.id, pending.id);
  equal(f.rules.get(done.anchor)?.noEntryCode, true);
  equal(f.rules.get(done.anchor)?.requiresVerifiedRecipient, true);
  ok(!f.writes.get(done.anchor)?.body.includes('AX7P91'));
  await f.service.voiceTurn(owner, 'answer', answer, current, pending);
  deepEqual(f.automaticSends, [pending.anchor]);
  await rejects(f.service.voiceTurn(owner, 'older', answer, current, pending), /已变化/u);
  const correction = await f.service.voiceTurn(owner, 'new-slot', { op: 'update', time: '13:43', available: true }, current, done);
  ok(correction?.outgoingAnchor);
  deepEqual(f.correction, [[done.anchor, correction.outgoingAnchor]]);
  equal(correction.meetingAt, local(13, 43));
  deepEqual(f.automaticSends, [pending.anchor]);
});

for (const reference of ['none','task','open-report'] as const)
test('037 spoken discard withdraws only the pending send, preserving the invitation for a later answer / '+reference, async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.dep.automatic = () => true;
  f.config.calendar = 'fail';
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
  const model = voiceFixture({ kind: 'task', route: 'invitation', args: inviteTool }, { kind: 'discard' },
    { kind: 'task', route: 'invitation', args: { op: 'update', available: true } });
  let audio!: (event: ContinuousAudioEvent) => void;
  const voice = new PersonalVoiceService({
    interpret: model.interpret, allowed: current, startAllowed: current, messages: () => [], emit() {},
    send() { throw Error('unexpected agent dispatch'); },
    device(emit) {
      audio = emit;
      return { async start() {}, async finish() {}, close() {}, async resume() {}, mute() {}, stopSpeaking() {}, speak() {} };
    },
    captureInvitationWithdrawal: (...args) => f.service.captureVoiceWithdrawal(...args),
    actionTurn: async turn => {
      if (turn.intent.kind === 'query') return;
      const item = await f.service.voiceTurn(turn.ownerId, turn.requestId, turn.intent.args, turn.valid, turn.invitation, turn.callId);
      return item?.summary;
    },
  }, 5);
  t.after(() => voice.close());
  const token = randomUUID(), taskId = randomUUID();
  await voice.command({ op: 'start', ownerId: owner, token, reference: reference === 'task' ? {taskId} : undefined });
  const say = async (text: string) => {
    audio({ type: 'speech' });
    audio({ type: 'final', id: randomUUID(), text, approvalSafe: true });
    t.mock.timers.tick(5);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await say(request);
  const pending = f.service.view(owner)[0];
  equal(pending.status, 'needs_input');
  if (reference === 'open-report') await voice.command({op:'context',ownerId:owner,token,reference:{taskId}});
  await say('上一句就当我没提过吧');
  deepEqual(f.service.get(owner, pending.id), pending);
  await say('那天我有空');
  deepEqual(f.automaticSends, []);
  equal(f.service.get(owner, pending.id)?.status, 'review');
  equal(f.writes.size, 1);
  equal(model.inputs.length, 3);
});

test('037 a late spoken withdrawal cannot cancel another call, a new invitation version or a receipt', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.dep.automatic = () => true;
  f.config.calendar = 'fail';
  const call = randomUUID();
  const first = await f.service.voiceTurn(owner, 'start', inviteTool, current, undefined, call);
  ok(first);
  equal(f.service.captureVoiceWithdrawal(owner, randomUUID(), first), undefined);
  equal(f.service.captureVoiceWithdrawal('other', call, first), undefined);
  equal(f.service.captureVoiceWithdrawal(owner, call, { id: randomUUID(), version: first.version }), undefined);
  const stale = f.service.captureVoiceWithdrawal(owner, call, first);
  ok(stale);
  const updated = await f.service.voiceTurn(owner, 'change', { op: 'update', location: '西门', delivery: 'send',
    channel: 'lark', recipient: '小周' }, current, first, call);
  ok(updated && updated.version !== first.version);
  equal(f.service.captureVoiceWithdrawal(owner, call, first), undefined);
  const beforeAnswer = f.service.captureVoiceWithdrawal(owner, call, updated);
  ok(beforeAnswer);
  stale();
  const done = await f.service.voiceTurn(owner, 'answer', { op: 'update', available: true }, current, updated, call);
  equal(done?.summary, '飞书已接收。');
  beforeAnswer();
  equal(f.service.captureVoiceWithdrawal(owner, call), undefined);
  equal(f.status.get(first.anchor), 'accepted');
  deepEqual(f.automaticSends, [first.anchor]);
});

test('037 voice cannot provide a binding, fabricate evidence, combine actions or turn invalid values into defaults', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.dep.automatic = () => true;
  for (const payload of [undefined, request, {}, { op: 'update' }, { op: 'hold', delivery: 'send' },
    { ...inviteTool, text: request }, { ...inviteTool, version: 3 }, { ...inviteTool, id: 'forged' },
    { ...inviteTool, day: '2027-02-29' }, { ...inviteTool, day: '2026-01-01' }, { ...inviteTool, time: '13:42' },
    { ...inviteTool, location: '入口\n抄送' }, { ...inviteTool, leadMinutes: 0 }, { ...inviteTool, calendar: 'false' },
    { op: 'create', delivery: 'send' }, { op: 'create', time: '26:00' }, { op: 'create', time: '13:60' },
    { op: 'create', channel: 'mail', email: 'two@example.test,other@example.test' },
    { op: 'create', recipient: '两位、同事' }, { op: 'create', available: true },
    { op: 'create', recipient: '小周', channel: 'lark', email: 'other@example.test' }]) {
    await rejects(f.service.voiceTurn(owner, 'bad', payload, current));
  }
  equal(f.service.view(owner).length, 0);
  deepEqual(f.reads, []);
  const draft = await f.service.voiceTurn(owner, 'draft', { ...inviteTool, delivery: 'draft' }, current);
  ok(draft);
  await rejects(f.service.voiceTurn(owner, 'other', inviteTool, current, draft));
  await rejects(f.service.voiceTurn(owner, 'wrong', { op: 'update', admission: '11:30' }, current, draft));
  await rejects(f.service.voiceTurn(owner, 'suggestion', { op: 'update', acceptSuggestion: true }, current, draft));
  await rejects(f.service.voiceTurn('other', 'bad-owner', { op: 'hold' }, current, draft));
  await rejects(f.service.voiceTurn(owner, 'expired', { op: 'hold' }, () => false, draft));
  deepEqual(f.service.get(owner, draft.id), draft);
  deepEqual(f.automaticSends, []);
});

test('037 held drafts, source refusal, a new destination and draft-only never inherit a pending voice send', async t => {
  for (const update of [{ delivery: 'draft', available: true }, { recipient: '林桥', available: true },
    { calendar: false }, { time: '13:41', available: true }, { location: '东侧入口', available: true }, { op: 'hold' }, { email: 'user@EXAMPLE.TEST', available: true }]) {
    const f = fixture();
    t.after(() => f.db.close());
    f.dep.automatic = () => true;
    f.config.calendar = 'fail';
    const pending = await f.service.voiceTurn(owner, 'pending', inviteTool, current);
    ok(pending);
    const result = await f.service.voiceTurn(owner, 'answer', { op: 'update', ...update }, current, pending);
    ok(result);
    if (update.op === 'hold') {
      equal(result.status, 'held');
      await f.service.voiceTurn(owner, 'resume', { op: 'resume' }, current, result);
      await f.service.voiceTurn(owner, 'again', { op: 'update', available: true }, current);
    } else equal(result.status, 'review');
    if (update.calendar === false) {
      equal(f.reads.length, 2);
      ok(result.evidence.every(e => e.kind !== 'calendar'));
    }
    if (update.email) equal(f.writes.get(result.anchor)?.to, 'user@example.test');
    deepEqual(f.automaticSends, []);
  }
});

test('037 voice selects only the suggested interval and a conflicting calendar cannot be overridden by availability', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.config.busy = [{ start: local(13, 0), end: local(13, 40) }];
  const conflict = await f.service.voiceTurn(owner, 'start', inviteTool, current);
  ok(conflict);
  equal(conflict.issues.find(i => i.kind === 'time_conflict')?.proposedAt, local(13, 45));
  const answered = await f.service.voiceTurn(owner, 'answer', { op: 'update', available: true }, current, conflict);
  ok(answered);
  equal(answered.status, 'needs_input');
  equal(f.writes.size, 0);
  const fixed = await f.service.voiceTurn(owner, 'accept', { op: 'update', acceptSuggestion: true }, current, answered);
  ok(fixed);
  equal(fixed.status, 'review');
  equal(fixed.meetingAt, local(13, 45));
  equal(f.reads.at(-1)?.calendar?.start, fixed.meetingAt);
  equal(f.reads.at(-1)?.calendar?.end, fixed.admissionAt);
  deepEqual(f.automaticSends, []);
  const restored = await f.service.voiceTurn(owner, 'restore', { op: 'restore' }, current, fixed);
  equal(restored?.meetingAt, local(13, 30));
  equal(restored?.status, 'needs_input');
});

test('037 voice rechecks a changed source grant, stale target and invalidated turn before publishing', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  f.dep.automatic = () => true;
  const draft = await f.service.voiceTurn(owner, 'start', { ...inviteTool, delivery: 'draft' }, current);
  ok(draft);
  f.config.source.mail = undefined;
  await rejects(f.service.voiceTurn(owner, 'old-mail', { op: 'update', location: '大街' }, current, draft));
  const trimmed = f.service.get(owner, draft.id);
  ok(trimmed);
  equal(trimmed.admissionAt, undefined);
  equal(trimmed.status, 'needs_input');
  f.config.source.mail = f.source('mail', 2);
  let active = true;
  f.wait(async () => { active = false; });
  await rejects(f.service.voiceTurn(owner, 'interrupt', { op: 'update', time: '13:35' }, () => active, trimmed));
  deepEqual(f.service.get(owner, draft.id), trimmed);
  f.service.forgetCurrent(owner);
  await rejects(f.service.voiceTurn(owner, 'unbound', { op: 'update', time: '13:35' }, current));
  deepEqual(f.automaticSends, []);
});

test('037 voice cannot dismiss a verified cancellation or modify a submission with unknown status', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  const booking = { ...reservation, text: reservation.text + '\n预约编号：A123456' };
  f.config.mail = [booking, { ...booking, key: 'cancelled', at: now, title: '美术馆展览预约取消通知',
    text: '1月2日的预约已取消。\n预约编号：A123456' }];
  const cancelled = await f.service.voiceTurn(owner, 'start', inviteTool, current);
  ok(cancelled);
  equal(cancelled.issues[0].kind, 'reservation_cancelled');
  await rejects(f.service.voiceTurn(owner, 'override', { op: 'update', unrelatedCancellation: true }, current, cancelled));
  equal(f.writes.size, 0);
  f.config.mail = [booking];
  const next = await f.service.voiceTurn(owner, 'other', { ...inviteTool, delivery: 'draft' }, current);
  ok(next);
  f.status.set(next.anchor, 'unknown');
  const updated = await f.service.voiceTurn(owner, 'change', { op: 'update', time: '13:42' }, current, next);
  match(updated?.summary ?? '', /先核对上一版/u);
  equal(f.service.get(owner, next.id)?.meetingAt, local(13, 30));
  deepEqual(f.correction, []);
  deepEqual(f.automaticSends, []);
});

test('037 privacy-only voice edit preserves the prior slot for restore and never reopens the source', async t => {
  const f = fixture();
  t.after(() => f.db.close());
  const { omitCode: _omitted, ...original } = inviteTool;
  const start = await f.service.voiceTurn(owner, 'start', { ...original, delivery: 'draft' }, current);
  ok(start);
  const changed = await f.service.voiceTurn(owner, 'change', { op: 'update', time: '13:45' }, current, start);
  ok(changed);
  const count = f.reads.length;
  const privateDraft = await f.service.voiceTurn(owner, 'privacy', { op: 'update', omitCode: true }, current, changed);
  ok(privateDraft);
  equal(f.reads.length, count);
  equal(f.rules.get(start.anchor)?.noEntryCode, true);
  const restored = await f.service.voiceTurn(owner, 'restore', { op: 'restore' }, current, privateDraft);
  equal(restored?.meetingAt, start.meetingAt);
  deepEqual(restored?.privacy, ['omit_access_code']);
  deepEqual(f.automaticSends, []);
});

for (const next of ['new-call','dictation','keyboard']) test('037 a pending voice send cannot cross into '+next, async t=>{
  const f=fixture();
  t.after(()=>f.db.close());
  f.dep.automatic=()=>true;
  f.config.calendar='fail';
  const pending=await f.service.voiceTurn(owner,'start',inviteTool,current,undefined,'original-call');
  ok(pending);
  equal(pending.status,'needs_input');
  const answer=next==='keyboard'
    ? await f.service.actionTurn(owner,'answer','那天我有空',current,pending.id)
    : await f.service.voiceTurn(owner,'answer',{op:'update',available:true},current,pending,
      next==='new-call'?'different-call':undefined);
  equal(answer?.id,pending.id);
  deepEqual(f.automaticSends,[]);
});
