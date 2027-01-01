import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceSample } from '../src/pi/companion-contract';
import {
  buildInvitation, holdInvitation, invitationCalendarRange, invitationPrivacyOnly, purgeInvitationSources, recognizeInvitation,
  refreshInvitation, restoreInvitation, resumeInvitation, reviseInvitation,
} from '../src/pi/personal-invitation';

const now = new Date(2026, 11, 31, 12).getTime();
const at = (hour: number, minute = 0) => new Date(2027, 0, 2, hour, minute).getTime();
const request = '周六和小林去看展。对一下预约邮件和日历，约他提前半小时在入口见，别发入场码。';
const mail: SourceSample = {
  kind: 'mail', key: 'mail-1', title: '东馆特展 · 预约确认', at: new Date(2026, 11, 30, 15).getTime(),
  text: '发件人 · 票务 <booking@example.test>\n预约日期：周六，14:00 入场，从东馆南门检票。入场码 448522。',
};
const event: SourceSample = {
  kind: 'calendar', key: 'calendar-1', title: '私人会诊', text: '不得出现在邀约中', at: at(13), validUntil: at(13, 40),
};
const coverage = [{ from: at(13), until: at(14) }];

function start(samples: readonly SourceSample[], calendarCoverage = coverage) {
  const intent = recognizeInvitation(request, now);
  assert(intent);
  assert.equal(intent.recipient, '小林');
  return buildInvitation(intent, { id: 'test-invite', samples, calendarCoverage, now });
}

test('P01 prepares grounded appointment facts and omits source text and codes', () => {
  const state = start([mail]);
  assert.equal(state.view.status, 'review');
  assert.equal(state.view.anchor, 'invitation:test-invite');
  assert.equal(state.view.at, now);
  assert.equal(state.view.day, '2027-01-02');
  assert.equal(state.view.meetingAt, at(13, 30));
  assert.equal(state.view.admissionAt, at(14));
  assert.equal(state.view.location, '东馆南门');
  assert.match(state.view.body ?? '', /^小林，.*13:30 在东馆南门见面。14:00 入场。$/u);
  assert.deepEqual(state.view.evidence.map(evidence => evidence.kind), ['mail', 'calendar']);
  assert.deepEqual(state.view.privacy, ['omit_access_code']);
  assert.doesNotMatch(JSON.stringify(state), /448522|booking@example.test/u);
  assert.equal(reviseInvitation(state, '发吧', now), undefined);
  const labeled = start([{ ...mail, text: '1月2日 入场时间：14:00\n入口：东馆南门' }]);
  assert.equal(labeled.view.admissionAt, at(14));
  assert.equal(labeled.view.location, '东馆南门');
});

test('P01 understands a different invitation with a named activity and direct email', () => {
  const intent = recognizeInvitation('帮我约陈禾周二一起看演出，核对确认邮件和日历，提前一刻钟在入口见面，用邮件发给 chen@example.test。', now);
  assert.equal(intent?.recipient, '陈禾');
  assert.equal(intent?.email, 'chen@example.test');
  assert.equal(intent?.channel, 'mail');
  assert.equal(intent?.leadMinutes, 15);
  assert.equal(intent?.day, '2027-01-05');
  assert.equal(recognizeInvitation('测试一下：周六和小林去看展。对一下预约邮件和日历，约他提前半小时在入口见。', now), undefined);
  assert.equal(recognizeInvitation('帮我约小林去看展。对一下预约邮件和日历，再约小王碰面。', now), undefined);
  assert.equal(recognizeInvitation('帮我约林岚、周宁和陈禾周六一起去，提前半小时在入口见面。', now), undefined);
});

test('P02 never interprets an empty, out-of-range or partial calendar as available', () => {
  const initial = start([mail], []);
  for (const supplied of [[], [{ from: at(12), until: at(13, 30) }], [{ from: at(13, 30), until: at(13, 59) }]]) {
    const state = refreshInvitation(initial, { samples: [mail], calendarCoverage: supplied, now });
    assert.equal(state.view.status, 'needs_input');
    assert.equal(state.view.issues[0]?.kind, 'missing_calendar');
    assert.equal(state.view.location, '东馆南门');
    assert.match(state.view.body ?? '', /13:30/u);
  }
  assert.deepEqual(invitationCalendarRange(initial), { from: at(13, 30), until: at(14) });
  assert.equal(reviseInvitation(initial, '小林说有空', now), undefined);
  assert.equal(reviseInvitation(initial, '小林说周日有空', now), undefined);
  assert.equal(reviseInvitation(initial, '周六 13:45 有空', now), undefined);
  const answered = reviseInvitation(initial, '周六这个时间我有空', now);
  assert.equal(answered?.view.status, 'review');
  assert.deepEqual(answered?.view.evidence.map(evidence => evidence.kind), ['mail']);
  const deferred = reviseInvitation(initial, '先不查', now);
  assert.equal(deferred?.view.status, 'held');
  assert(deferred);
  assert.equal(deferred.view.body, initial.view.body);
  assert.equal(invitationCalendarRange(deferred), undefined);
  assert.equal(resumeInvitation(deferred, now).view.status, 'needs_input');
  const narrowRead = refreshInvitation(initial, { samples: [], calendarCoverage: coverage, reuseMail: true, now });
  assert.equal(narrowRead.view.status, 'review');
  assert.equal(narrowRead.view.location, '东馆南门');
  const fullRead = refreshInvitation(initial, { samples: [], calendarCoverage: coverage, now });
  assert.equal(fullRead.view.location, undefined);
  const revoked = purgeInvitationSources(initial, ['mail'], now);
  assert.equal(refreshInvitation(revoked, { samples: [], calendarCoverage: coverage, reuseMail: true, now }).view.location, undefined);
});

test('P03 requires one combined answer for inconsistent source and calendar facts', () => {
  const other: SourceSample = {
    ...mail, key: 'mail-2', title: '东馆特展 · 入场须知', at: now,
    text: '周六 14:00 入场。入口：东馆北门。二维码 991723。',
  };
  const state = start([mail, other, event]);
  assert.equal(state.view.status, 'needs_input');
  assert.deepEqual(state.view.issues.map(issue => issue.kind), ['source_conflict', 'time_conflict']);
  assert.deepEqual(state.view.issues[0]?.options?.map(option => option.label), ['东馆南门', '东馆北门']);
  assert.match(state.view.summary, /从哪个入口进、几点见/u);
  const pending = reviseInvitation(state, '南门', now);
  assert.equal(pending?.view.status, 'needs_input');
  const selected = reviseInvitation(state, '南门，一点四十五', now);
  assert.equal(selected?.view.status, 'review');
  assert.equal(selected?.view.location, '东馆南门');
  assert.equal(selected?.view.meetingAt, at(13, 45));
  assert.doesNotMatch(JSON.stringify(state), /991723|448522|私人会诊|不得出现在邀约中/u);
});

test('P03 ignores different days and unrelated activity; only explicit matching corrections override', () => {
  const wrongDate = { ...mail, key: 'wrong-date', text: '周日 15:00 入场，入口：东馆北门。' };
  const wrongActivity = { ...mail, key: 'wrong-activity', title: '电影购票确认', text: '周六 15:00 入场，入口：东馆北门。' };
  const correction = { ...mail, key: 'mail-correction', title: '东馆特展 · 入场须知更正', at: now, text: '周六 14:00 入场，入口：东馆北门。以本通知为准。' };
  const state = start([mail, wrongDate, wrongActivity, correction]);
  assert.equal(state.view.status, 'review');
  assert.equal(state.view.location, '东馆北门');
  assert.deepEqual(state.view.evidence.filter(evidence => evidence.kind === 'mail').map(evidence => evidence.key), ['mail-correction']);
  assert.doesNotMatch(JSON.stringify(state), /东馆特展/u);
});

test('P05 asks once with a 10-minute delay and updates the draft from the voice answer', () => {
  const state = start([mail, event]);
  const conflict = state.view.issues[0];
  assert.equal(conflict?.proposedAt, at(13, 45));
  assert.equal(conflict?.delayMinutes, 10);
  assert.equal(conflict?.gapMinutes, 5);
  assert.match(state.view.summary, /13:40.*13:45/u);
  for (const reply of ['在附近，一点四十五可以', '一点四十五能到', '就在附近，改成一点四十五', '赶得及']) {
    const answer = reviseInvitation(state, reply, now);
    assert.equal(answer?.view.status, 'review', reply);
    assert.equal(answer?.view.meetingAt, at(13, 45), reply);
    assert.deepEqual(answer?.view.changes, [{ field: 'time', before: '13:30', after: '13:45' }]);
  }
  assert.equal(reviseInvitation(state, '应该赶得及吧', now), undefined);
  assert.equal(reviseInvitation(state, '改成113:45', now), undefined);
  const open = start([], []);
  const supplied = reviseInvitation(open, '周六13:30在东馆南门见面。', now);
  assert.equal(supplied?.view.meetingAt, at(13, 30));
  assert.match(supplied?.view.summary ?? '', /13:30.*有空/u);
  const confirmed = supplied && reviseInvitation(supplied, '周六下午一点半我有空。', now);
  assert.equal(confirmed?.view.status, 'review');
  const corrected = confirmed && reviseInvitation(confirmed, '就在附近，改成一点四十五', now);
  assert.deepEqual(corrected?.view.changes, [{ field: 'time', before: '13:30', after: '13:45' }]);
});

test('P06 revises the same anchor, survives calendar narrowing and restores text at a fresh version', () => {
  const initial = start([mail]);
  let edited = reviseInvitation(initial, '等等，不对，改成一点四十五', now);
  assert(edited);
  assert.equal(edited.view.anchor, initial.view.anchor);
  assert.equal(edited.view.version, 2);
  assert.equal(edited.view.location, initial.view.location);
  assert.equal(edited.view.previousBody, initial.view.body);
  edited = refreshInvitation(edited, { samples: [mail], calendarCoverage: [{ from: at(13, 45), until: at(14) }], now });
  assert.equal(edited.view.previousBody, initial.view.body);
  const restored = restoreInvitation(edited, now);
  assert.equal(restored.view.body, initial.view.body);
  assert.equal(restored.view.version, 3);
  assert.equal(restored.view.status, 'needs_input');
  assert.equal(reviseInvitation(edited, '取消修改', now)?.view.body, initial.view.body);
  assert.equal(reviseInvitation(holdInvitation(edited), '改成13:50', now), undefined);
  const changedGate = reviseInvitation(edited, '改成西门', now);
  assert.equal(changedGate?.view.location, '西门');
  assert.deepEqual(changedGate?.view.changes, [{ field: 'location', before: '东馆南门', after: '西门' }]);
  const lark = reviseInvitation(edited, '用飞书发给小周', now);
  assert.equal(lark?.intent.channel, 'lark');
  assert.equal(lark?.view.recipient, '小周');
  const direct = reviseInvitation(edited, '邮件发给foo@example.test', now);
  assert.equal(direct?.intent.email, 'foo@example.test');
  assert.equal(direct?.view.recipient, 'foo@example.test');
  assert.doesNotMatch(direct?.view.body ?? '', /foo@example.test/u);
  const mailIntent = recognizeInvitation('帮我约陈禾周二一起看演出，核对确认邮件和日历，提前一刻钟在入口见面，用邮件发给 chen@example.test。', now);
  assert(mailIntent);
  assert.equal(mailIntent.email, 'chen@example.test');
  const mailDraft = buildInvitation(mailIntent, { id: 'mail-invite', samples: [], now });
  const renamed = reviseInvitation(mailDraft, '收件人改成小周', now);
  assert.equal(renamed?.intent.email, undefined);
  assert.equal(renamed?.view.recipient, '小周');
});

test('source revocation purges derived material and old draft while retaining authored changes', () => {
  const initial = start([mail]);
  const edited = reviseInvitation(initial, '改成下午一点四十五', now);
  assert(edited);
  const removed = purgeInvitationSources(edited, ['mail'], now);
  assert.equal(removed.view.status, 'needs_input');
  assert.equal(removed.view.meetingAt, at(13, 45));
  assert.equal(removed.view.location, undefined);
  assert.equal(removed.view.previousBody, undefined);
  assert.equal(removed.view.evidence.some(item => item.kind === 'mail'), false);
  assert.doesNotMatch(JSON.stringify(removed), /东馆南门|14:00 入场/u);
});

test('P08 accepts standalone privacy revisions without changing the arrangement or reverting the rule with older text', () => {
  const intent = recognizeInvitation(request.replace('，别发入场码', ''), now);
  assert(intent);
  const initial = buildInvitation(intent, { id: 'privacy', samples: [mail], calendarCoverage: coverage, now });
  const revised = reviseInvitation(initial, '改成13:45', now);
  assert(revised);
  for (const words of ['别带入场码', '别发入场码', '这封邮件别附票码']) {
    assert(invitationPrivacyOnly(words));
    const privacy = reviseInvitation(revised, words, now);
    assert(privacy);
    assert.equal(privacy.view.version, revised.view.version + 1);
    assert.equal(privacy.view.anchor, revised.view.anchor);
    assert.equal(privacy.view.body, revised.view.body);
    assert.equal(privacy.facts, revised.facts);
    assert.deepEqual(privacy.view.privacy, ['omit_access_code']);
    assert.equal(reviseInvitation(privacy, words, now), privacy);
    assert.equal(restoreInvitation(privacy, now).view.body, initial.view.body);
    assert.deepEqual(restoreInvitation(privacy, now).view.privacy, ['omit_access_code']);
  }
  assert.equal(invitationPrivacyOnly('其他项目的邮件别带入场码'), false);
  assert.equal(reviseInvitation(revised, '发入场码', now), undefined);
});

test('authored refusal restricts every named source and survives changes to an open invitation', () => {
  for (const refusal of ['不要看我的预约邮件和日历', '别查预约邮件和日历', '不希望你读取我的预约邮件，和系统行程、忙闲']) {
    const intent = recognizeInvitation(`周六和小林去看展。${refusal}，约他下午一点半在入口见，别发入场码。`, now);
    assert(intent, refusal);
    assert.equal(intent.wantsMail, false, refusal);
    assert.equal(intent.wantsCalendar, false, refusal);
    const untouched = buildInvitation(intent, { id: 'refused', samples: [mail, event], calendarCoverage: coverage, now });
    assert.deepEqual(untouched.view.evidence, []);
  }
  const existing = start([mail]);
  const restricted = reviseInvitation(existing, '改成下午一点，别再查日历', now);
  assert(restricted);
  assert.equal(restricted.intent.wantsCalendar, false);
  assert.equal(restricted.intent.wantsMail, true);
  assert.equal(restricted.view.meetingAt, at(13));
  assert.equal(restricted.view.location, '东馆南门');
  assert.equal(invitationCalendarRange(restricted), undefined);
  assert.equal(restoreInvitation(restricted, now).intent.wantsCalendar, false);
  const bare = reviseInvitation(existing, '别查预约邮件和日历', now);
  assert.equal(bare?.intent.wantsMail, false);
  assert.equal(bare?.intent.wantsCalendar, false);
  assert.deepEqual(bare?.view.evidence, []);
});

test('a newer cancellation blocks the old booking; unclear identity asks before using it again', () => {
  const booking = { ...mail, text: `${mail.text}\n预约编号：A28471` };
  const initial = start([booking]);
  const cancelled: SourceSample = {
    ...mail, key: 'cancelled', at: now, title: '东馆特展：预约取消',
    text: '周六14:00 入场的预约已取消。\n预约编号：A28471。',
  };
  const blocked = refreshInvitation(initial, { samples: [booking, cancelled], calendarCoverage: coverage, now });
  assert.equal(blocked.view.issues[0]?.kind, 'reservation_cancelled');
  assert.match(blocked.view.summary, /原预约已取消/u);
  assert.equal(blocked.view.body, undefined);
  assert.equal(blocked.view.previousBody, undefined);
  assert.equal(blocked.view.admissionAt, undefined);
  assert.deepEqual(blocked.view.evidence.map(item => item.key), ['cancelled']);
  assert.equal(invitationCalendarRange(blocked), undefined);
  assert.equal(reviseInvitation(blocked, '取消的是另一张票，原预约有效', now), undefined);
  assert.doesNotMatch(JSON.stringify(blocked), /A28471/u);
  const mailUnavailable = refreshInvitation(blocked, { samples: [], keepCancellation: true, now });
  assert.equal(mailUnavailable.view.issues[0]?.kind, 'reservation_cancelled');
  assert.equal(mailUnavailable.view.body, undefined);
  const revoked = purgeInvitationSources(mailUnavailable, ['mail'], now);
  assert.equal(refreshInvitation(revoked, { samples: [], keepCancellation: true, now }).view.issues.some(issue => issue.kind === 'reservation_cancelled'), false);
  const unclear = { ...cancelled, text: '一项预约已取消。' };
  const questioned = refreshInvitation(initial, { samples: [booking, unclear], calendarCoverage: coverage, now });
  assert.match(questioned.view.summary, /取消的是这次预约吗/u);
  assert.equal(questioned.view.body, undefined);
  assert.equal(reviseInvitation(questioned, '取消的是另一张票，原预约有效', now)?.view.status, 'review');
  const other = { ...cancelled, text: cancelled.text.replace('A28471', 'D99132') };
  assert.equal(refreshInvitation(initial, { samples: [booking, other], calendarCoverage: coverage, now }).view.status, 'review');
  const previous = { ...cancelled, at: booking.at - 1000 };
  assert.equal(refreshInvitation(initial, { samples: [booking, previous], calendarCoverage: coverage, now }).view.status, 'review');
});
