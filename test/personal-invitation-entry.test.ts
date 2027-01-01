import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CompanionCommand, CompanionView } from '../src/pi/companion-contract';
import { CompanionService } from '../src/pi/companion-service';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { PersonalInvitation } from '../src/pi/personal-invitation-contract';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import type { VoiceInvitation } from '../src/pi/personal-invitation-voice';
import type { Settings } from '../src/pi/shared';

const reviewedInvitation = '周六和小林去看展。对一下预约邮件和日历，约他提前半小时在入口见，别发入场码。';
const groupCoordination = '帮我协调一下周六青禾读书会三个人的时间，场地林岚、领读周宁、签到陈禾，一个半小时，跟进到周五下午六点。';
const saturday = new Date(2027, 0, 2, 13, 30).getTime();
const correctedTime = new Date(2027, 0, 2, 13, 45).getTime();

// Synthetic tool payloads exercise the service boundary, independent of the transcript.
// These tests do not stand in for a live model deciding what to call.
const invite = (args: VoiceInvitation): VoiceDispatch => ({ kind: 'task', route: 'invitation', args });
const start = invite({ op: 'create', day: '2027-01-02', recipient: '小林', activity: '看展',
  mail: true, calendar: true, leadMinutes: 30, omitCode: true });
const slot = invite({ op: 'update', time: '13:30', location: '东馆南门' });
const available = invite({ op: 'update', available: true });
const address = invite({ op: 'update', channel: 'mail', email: 'lin@example.test', delivery: 'send' });
const pauseMatter: VoiceDispatch = { kind: 'task', route: 'matter', args: { action: 'pause' } };
const resume: VoiceDispatch = { kind: 'task', route: 'matter', args: { action: 'continue' } };
const meeting: VoiceDispatch = { kind: 'task', route: 'watch', args: { action: 'meeting',
  subject: '青禾读书会', day: '2027-01-02', count: 3, duration: 90, deadline: '2027-01-01T18:00',
  parties: [{ name: '林岚', role: '场地' }, { name: '周宁', role: '领读' }, { name: '陈禾', role: '签到' }] } };
const reply: VoiceDispatch = { kind: 'task', route: 'watch',
  args: { action: 'reply', reference: '小林', deadline: '2027-01-01T18:00' } };

function setup(t: TestContext) {
  t.mock.method(Date, 'now', () => new Date(2027, 0, 1, 10).getTime());
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-invitation-entry-')));
  const settings: Settings = {
    profiles: [], defaultMode: 'followUp', permission: 'ask', webProvider: 'none', webConfigured: false,
  };
  let modelCalls = 0;
  const host = new PiHost(root, '', {
    get: () => settings,
    model: () => { modelCalls++; throw Error('No model is configured for this test'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const first = host.create({ kind: 'assistant' }).id;
  const second = host.create({ kind: 'assistant' }).id;
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  let owner = first;
  let locked = false;
  let valid = true;
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => locked, busy: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => undefined,
    currentPersonalCall: who => who === owner && !locked ? 'fixture-call' : undefined,
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { force: true, recursive: true });
  });
  const run = (command: CompanionCommand, who = owner) => service.command({
    owner: who, command, revision: service.policy.revision(who),
  });
  const turn = (text: string, voice?: VoiceDispatch, who = owner, requestId = randomUUID()) =>
    service.actionTurn(who, text, requestId, () => valid, undefined, !!voice, undefined, voice);
  const view = () => run({ op: 'view' });
  const noExternalEffect = () => {
    assert.equal(modelCalls, 0);
    assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM pi_companion_outgoing').get()?.n, 0);
  };
  return {
    first, second, run, turn, view, service, noExternalEffect,
    switchOwner: (next: string) => { owner = next; },
    lock: (next: boolean) => { locked = next; },
    valid: (next: boolean) => { valid = next; },
  };
}

function onlyInvitation(view: CompanionView): PersonalInvitation {
  assert.equal(view.invitations?.length, 1);
  return view.invitations[0];
}

for (const voice of [false, true]) {
  test(`the exact P01 review sentence enters the invitation route for ${voice ? 'voice' : 'text'}`, async t => {
    const f = setup(t);
    const id = randomUUID();
    const first = await f.turn(reviewedInvitation, voice ? start : undefined, f.first, id);
    assert.match(first ?? '', /几点见|几点碰面/u);
    const open = await f.view();
    const draft = onlyInvitation(open);
    assert.equal(draft.recipient, '小林');
    assert.equal(draft.day, '2027-01-02');
    assert.equal(draft.status, 'needs_input');
    assert.deepEqual(draft.privacy, ['omit_access_code']);
    assert.deepEqual(draft.evidence, []);
    assert.equal(draft.admissionAt, undefined);
    assert.ok(draft.issues.some(issue => issue.kind === 'missing_time'));
    assert.ok(draft.issues.some(issue => issue.kind === 'missing_location'));
    assert.equal(open.pendingWatch, undefined);
    assert.deepEqual(open.watches, []);
    assert.equal(open.outgoing?.preview, undefined);
    assert.deepEqual(open.outgoing?.available, []);
    assert.equal(open.invitationSource, undefined);
    assert.equal(await f.turn(reviewedInvitation, voice ? start : undefined, f.first, id), first);
    assert.deepEqual(onlyInvitation(await f.view()), draft);
    f.noExternalEffect();
  });
}

test('voice supplements the open draft, accepts the reviewed correction and can restore the earlier wording', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  const first = onlyInvitation(await f.view());
  const supplement = await f.turn('周六 13:30 在东馆南门见面。', slot);
  assert.match(supplement ?? '', /13:30.*有空/u);
  const partial = onlyInvitation(await f.view());
  assert.equal(partial.id, first.id);
  assert.equal(partial.meetingAt, saturday);
  assert.equal(partial.location, '东馆南门');
  assert.equal(partial.status, 'needs_input');
  assert.ok(partial.issues.some(issue => issue.kind === 'missing_calendar'));
  assert.match(await f.turn('周六下午一点半我有空。', available) ?? '', /待核对/u);
  const prepared = onlyInvitation(await f.view());
  assert.equal(prepared.status, 'review');

  assert.match(await f.turn('就在附近，改成一点四十五', invite({ op: 'update', time: '13:45', available: true })) ?? '', /13:45/u);
  const amended = onlyInvitation(await f.view());
  assert.equal(amended.id, first.id);
  assert.equal(amended.status, 'review');
  assert.equal(amended.meetingAt, correctedTime);
  assert.equal(amended.location, '东馆南门');
  assert.deepEqual(amended.changes, [{ field: 'time', before: '13:30', after: '13:45' }]);
  assert.equal(amended.previousBody, prepared.body);
  await assert.rejects(f.run({ op: 'invitationRestore', id: prepared.id, version: prepared.version }));
  await f.turn('取消修改', invite({ op: 'restore' }));
  const restored = onlyInvitation(await f.view());
  assert.equal(restored.status, 'review');
  assert.equal(restored.id, prepared.id);
  assert.equal(restored.body, prepared.body);
  assert.equal((await f.view()).outgoing?.preview, undefined);
  f.noExternalEffect();
});

test('a time immediately after the written weekday still answers the invitation', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  await f.turn('周六13:30在东馆南门见面。', slot);
  const partial = onlyInvitation(await f.view());
  assert.equal(partial.meetingAt, saturday);
  assert.ok(partial.issues.some(issue => issue.kind === 'missing_calendar'));
});

test('location-first corrections ask only for unknown facts and keep the same invitation', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  const original = onlyInvitation(await f.view());
  assert.match(await f.turn('南门，一点四十五', invite({ op: 'update', location: '南门' })) ?? '', /几点见|几点碰面/u);
  const unresolved = onlyInvitation(await f.view());
  assert.equal(unresolved.id, original.id);
  assert.equal(unresolved.admissionAt, undefined);
  assert.match(await f.turn('南门，下午一点四十五见。', invite({ op: 'update', location: '南门', time: '13:45' })) ?? '', /13:45.*有空/u);
  const amended = onlyInvitation(await f.view());
  assert.equal(amended.id, original.id);
  assert.equal(amended.meetingAt, correctedTime);
  assert.equal(amended.location, '南门');
  assert.equal(amended.admissionAt, undefined);
  assert.deepEqual(amended.evidence, []);
  assert.match(await f.turn('我有空', available) ?? '', /待核对/u);
  assert.equal(onlyInvitation(await f.view()).status, 'review');
  assert.equal(await f.turn('有空', { kind: 'query' }), undefined);
  f.noExternalEffect();
});

test('a declined calendar read keeps the draft and whole-matter pause needs a separate reviewed resume', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  await f.turn('周六 13:30 在东馆南门见面。', slot);
  const pending = onlyInvitation(await f.view());
  await assert.rejects(f.run({ op: 'invitationCalendar', id: pending.id, version: pending.version }));
  await assert.rejects(f.run({ op: 'invitationEvidence', id: pending.id, version: pending.version, key: 'forged-mail' }));
  assert.match(await f.turn('先不查', invite({ op: 'hold' })) ?? '', /草稿已保留/u);
  const saved = onlyInvitation(await f.view());
  assert.equal(saved.status, 'held');
  assert.equal(saved.id, pending.id);
  assert.equal(saved.body, pending.body);
  await assert.rejects(f.run({ op: 'invitationReply', id: saved.id, version: saved.version, text: '改成西门' }));

  const open = await f.run({ op: 'invitationResume', id: saved.id, version: saved.version });
  assert.equal(onlyInvitation(open).status, 'needs_input');
  assert.match(await f.turn('这件事先暂停', pauseMatter) ?? '', /已暂停/u);
  const paused = await f.view();
  const draft = onlyInvitation(paused);
  const target = { kind: 'invitation' as const, id: draft.id };
  assert.equal(draft.status, 'held');
  assert.equal(paused.matterPauses?.find(item => item.target.id === draft.id)?.phase, 'paused');
  await assert.rejects(f.run({ op: 'invitationResume', id: draft.id, version: draft.version }), /先核对/u);
  await assert.rejects(f.run({ op: 'invitationReply', id: draft.id, version: draft.version, text: '改成西门' }), /先核对/u);
  assert.match(await f.turn('继续核对', invite({ op: 'resume' })) ?? '', /先核对/u);
  assert.match(await f.turn('等等，改成一点四十五') ?? '', /先核对/u);
  assert.equal(onlyInvitation(await f.view()).version, draft.version);
  assert.match(await f.turn('继续这件事', resume) ?? '', /步骤待核对/u);
  const review = await f.view();
  const pause = review.matterPauses?.find(item => item.target.id === draft.id);
  assert.ok(pause?.review);
  assert.ok(pause.steps.some(step => step.state === 'ready'));
  await assert.rejects(f.run({ op: 'matterPause', action: 'resume', target, ticket: 'forged', steps: [] }));
  const result = await f.run({ op: 'matterPause', action: 'resume', target, ticket: pause.review.ticket,
    steps: pause.steps.filter(step => step.state === 'ready').map(step => step.id) });
  assert.equal(onlyInvitation(result).status, 'needs_input');
  assert.equal(result.matterPauses?.find(item => item.target.id === draft.id)?.phase, 'resumed');
  f.noExternalEffect();
});

test('direct send words and forged confirmation cannot dispatch, and owner changes hide the previous card', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  await f.turn('周六 13:30 在东馆南门见面。', slot);
  await f.turn('周六下午一点半我有空。', available);
  await f.turn('邮件发给lin@example.test', address);
  const first = await f.view();
  const invite = onlyInvitation(first);
  const outgoing = first.outgoing?.drafts?.find(draft => draft.anchor === invite.anchor);
  assert.ok(outgoing);
  assert.equal(outgoing.draft.to, 'lin@example.test');
  assert.equal(await f.turn('发吧', { kind: 'task', route: 'agent' }), undefined);
  await assert.rejects(f.run({ op: 'outgoingConfirm', id: randomUUID() }));
  await assert.rejects(f.run({ op: 'outgoingPreview', location: { anchor: outgoing.anchor, version: outgoing.version }, draft: outgoing.draft }));
  assert.equal((await f.view()).outgoing?.preview, undefined);

  f.lock(true);
  assert.equal((await f.view()).invitations, undefined);
  await assert.rejects(f.turn(reviewedInvitation, start));
  await assert.rejects(f.run({ op: 'invitationHold', id: invite.id, version: invite.version }));
  f.lock(false);
  f.switchOwner(f.second);
  assert.deepEqual((await f.view()).invitations, []);
  await assert.rejects(f.turn(reviewedInvitation, start, f.first));
  await assert.rejects(f.run({ op: 'invitationHold', id: invite.id, version: invite.version }));
  f.valid(false);
  await assert.rejects(f.turn(reviewedInvitation, start));
  f.valid(true);
  f.switchOwner(f.first);
  assert.equal(onlyInvitation(await f.view()).id, invite.id);
  f.noExternalEffect();
});

test('reviewed matter resume restores a ready local draft and leaves sending controls unconfirmed', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  await f.turn('周六 13:30 在东馆南门见面。', slot);
  await f.turn('没安排', available);
  await f.turn('邮件发给lin@example.test', address);
  const before = await f.view();
  const invite = onlyInvitation(before);
  assert.ok(before.outgoing?.drafts?.some(draft => draft.anchor === invite.anchor));
  await f.turn('这件事先暂停', pauseMatter);
  assert.ok(!(await f.view()).outgoing?.drafts?.some(draft => draft.anchor === invite.anchor));
  await f.turn('继续这件事', resume);
  const pause = (await f.view()).matterPauses?.find(item => item.target.id === invite.id);
  assert.ok(pause?.review);
  const resumed = await f.run({ op: 'matterPause', action: 'resume', target: pause.target, ticket: pause.review.ticket,
    steps: pause.steps.filter(step => step.state === 'ready').map(step => step.id) });
  assert.equal(onlyInvitation(resumed).status, 'review');
  assert.ok(resumed.outgoing?.drafts?.some(draft => draft.anchor === invite.anchor && draft.draft.to === 'lin@example.test'));
  assert.equal(resumed.outgoing?.preview, undefined);
  f.noExternalEffect();
});

test('an active F06 draft and a new, explicitly separate P01 invitation remain independent', async t => {
  const f = setup(t);
  assert.match(await f.turn(groupCoordination, meeting) ?? '', /青禾读书会|90分钟/u);
  const starting = await f.view();
  assert.ok(starting.pendingWatch?.meeting);
  assert.deepEqual(starting.invitations, []);
  assert.match(await f.turn(reviewedInvitation, start) ?? '', /几点见|几点碰面/u);
  const combined = await f.view();
  assert.equal(onlyInvitation(combined).recipient, '小林');
  assert.deepEqual(combined.pendingWatch, starting.pendingWatch);
  assert.deepEqual(combined.watches, []);
  assert.match(await f.turn('南门，下午一点四十五见。', invite({ op: 'update', location: '南门', time: '13:45' })) ?? '', /13:45.*有空/u);
  const supplemented = await f.view();
  assert.equal(onlyInvitation(supplemented).meetingAt, correctedTime);
  assert.deepEqual(supplemented.pendingWatch, starting.pendingWatch);
  f.noExternalEffect();
});

test('a reply request for an unsent invitation cannot start a generic watch', async t => {
  const f = setup(t);
  const answer = await f.turn(reviewedInvitation, start);
  assert.doesNotMatch(answer ?? '', /[！？。]。/u);
  for (const voice of [true, false]) {
    assert.match(await f.turn('帮我盯着小林的回复，到周五下午六点。', voice ? reply : undefined) ?? '', /尚未发送/u);
    const view = await f.view();
    assert.equal(view.pendingWatch, undefined);
    assert.deepEqual(view.watches, []);
    assert.deepEqual(view.replyWatches, []);
  }
  f.noExternalEffect();
});

test('037 the same transcript is inert when the current tool is a query, and a correction cannot be reparsed as a new invitation', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, { kind: 'query' });
  assert.deepEqual((await f.view()).invitations, []);
  await assert.rejects(f.turn(reviewedInvitation, { kind: 'task', route: 'invitation' }));
  assert.deepEqual((await f.view()).invitations, []);
  await f.turn('周六展览那封预约信和日程都查一下，约小林提前半小时见，票码留给我自己。', start);
  const original = onlyInvitation(await f.view());
  await f.turn('帮我约小李周六下午 4 点在北门见……那是小王刚说的，我们还是周六下午一点四十五见。', {
    kind: 'revise', route: 'invitation', args: { op: 'update', time: '13:45' },
  });
  const changed = onlyInvitation(await f.view());
  assert.equal(changed.id, original.id);
  assert.equal(changed.recipient, original.recipient);
  assert.equal(changed.location, undefined);
  assert.equal(changed.meetingAt, correctedTime);
  f.noExternalEffect();
});

test('037 an answer from an older open card stays bound to that exact version even when a newer draft exists', async t => {
  const f = setup(t);
  await f.turn(reviewedInvitation, start);
  const first = onlyInvitation(await f.view());
  await f.turn('另外帮我约一下方礼，周日上午十点见。', invite({ op: 'create', recipient: '方礼', day: '2027-01-03', time: '10:00' }));
  const other = (await f.view()).invitations?.find(item => item.id !== first.id);
  assert.ok(other);
  const answer = () => f.service.actionTurn(f.first, '周六 13:30 在东馆南门见面。', randomUUID(),
    () => true, undefined, true, { id: first.id, version: first.version }, slot);
  assert.match(await answer() ?? '', /13:30.*有空/u);
  const drafts = (await f.view()).invitations;
  assert.equal(drafts?.length, 2);
  assert.deepEqual(drafts?.find(row => row.id === other.id), other);
  assert.equal(drafts?.find(row => row.id === first.id)?.meetingAt, saturday);
  await assert.rejects(answer());
  assert.deepEqual((await f.view()).invitations, drafts);
  f.noExternalEffect();
});

test('037 an ungrounded recipient cannot create a sendable invitation or update an existing draft',async t=>{
  const f=setup(t);
  const original='明天三点在南门看展，发邮件给 ann@example.test。';
  for (const op of ['create','update'] as const) {
    if (op==='update') await f.turn(reviewedInvitation,start);
    const before=(await f.view()).invitations;
    for (const email of ['nn@example.test','ann@example.te','other@example.test']) {
      for (const delivery of ['send','draft'] as const)
        await assert.rejects(f.turn(original,invite({op,delivery,email,channel:'mail'})));
    }
    assert.deepEqual((await f.view()).invitations,before);
    f.noExternalEffect();
  }
});
