import assert from 'node:assert/strict';
import test from 'node:test';
import { delegatedMeetingScope, meetingDraft, meetingSupplement, parseMeetingRequest } from '../src/pi/renderer/personal-meeting-draft';

const now = +new Date(2026, 11, 30, 10);
const people = [
  { name: '林岚', role: '场地' }, { name: '周宁', role: '领读' }, { name: '陈禾', role: '签到' },
];

test('speaking or typing a group request fills only the explicit agenda, people and times', () => {
  for (const title of [
    '【语音转写】帮我协调一下周六青禾读书会三个人的时间，场地林岚、领读周宁、签到陈禾，一个半小时，跟进到周五下午六点。',
    '周六青禾读书会要一个半小时，帮我协调三个人的时间，林岚负责场地，周宁负责领读，陈禾负责签到，周五18:00前收齐。',
    '帮我协调场地林岚、领读周宁和签到陈禾的时间，安排周六青禾读书会，九十分钟，周五18:00之前给我结果。',
  ]) assert.deepEqual(parseMeetingRequest(title, now), {
    day: '2027-01-02', deadline: +new Date(2027, 0, 1, 18), subject: '青禾读书会', duration: 90, count: 3, parties: people,
  }, title);
  const draft = parseMeetingRequest('帮我对一下林岚、周宁和陈禾的时间，争取把周六读书会定下来。', now)!;
  assert.deepEqual(draft.parties, people.map(({ name }) => ({ name, role: '' })));
  assert.equal(draft.duration, undefined);
  assert.equal(draft.deadline, undefined);
  assert.equal(draft.day, '2027-01-02');
});

test('036 a complete F06 delegation starts with exact existing sources and leaves missing or ambiguous scope open', () => {
  const request = { created: now, title: '帮我协调一下周六青禾读书会三个人的时间，场地林岚、领读周宁、签到陈禾，一个半小时，跟进到周五下午六点。' };
  const contacts = people.map(({ name }, index) => ({ name, label: name, sender: `ou_person${index}`, direct: true,
    target: { kind: 'lark' as const, object: `oc_room${index}` } }));
  const eligible = contacts.map(item => item.target);
  const result = delegatedMeetingScope(request, contacts, eligible, now);
  assert.equal(result?.meeting.day, '2027-01-02');
  assert.equal(result?.meeting.duration, 90);
  assert.equal(result?.deadline, +new Date(2027, 0, 1, 18));
  assert.deepEqual(result?.meeting.parties.map(item => [item.name, item.role, item.sender]),
    people.map(({ name, role }, index) => [name, role, `ou_person${index}`]));
  assert.deepEqual(result?.targets, eligible.map(target => ({ ...target, filter: '青禾读书会' })));
  assert.equal(delegatedMeetingScope(request, contacts, eligible.slice(1), now), undefined);
  assert.equal(delegatedMeetingScope(request, [...contacts, { ...contacts[0], sender: 'ou_other' }], eligible, now), undefined);
  assert.equal(delegatedMeetingScope({ ...request, title: request.title.replace('，跟进到周五下午六点', '') }, contacts, eligible, now), undefined);
});

test('competing dates and durations or an unspecified morning/evening leave decisions open', () => {
  const draft = parseMeetingRequest('帮我协调三人时间，周六或周日复盘，两小时或三小时，周五六点截止。', now)!;
  assert.equal(draft.count, 3);
  assert.equal(draft.day, undefined);
  assert.equal(draft.duration, undefined);
  assert.equal(draft.deadline, undefined);
  const numeric = parseMeetingRequest('请帮我协调大家的时间，2027年1月4日复盘，时长60分钟，截止2027年1月3日15:00。', now)!;
  assert.equal(numeric.day, '2027-01-04');
  assert.equal(numeric.deadline, +new Date(2027, 0, 3, 15));
  assert.equal(numeric.duration, 60);
  assert.equal(parseMeetingRequest('帮我协调各方时间，2027年2月30日复盘，周四18:00截止。', now)?.day, undefined);
  assert.equal(parseMeetingRequest('帮我协调各方时间，周五复盘，周六18:00截止。', now)?.deadline, undefined);
});

test('ordinary chat and requests that are conditional, quoted or ask for only one person stay outside the draft', () => {
  for (const title of ['下周调研安排怎么样？', '不要协调大家的时间', '请不要协调大家的时间', '请安排林岚的时间',
    '“帮我协调大家的时间”', '帮我协调大家的时间，只看一次。', '帮我协调大家的时间，如果周宁能来']) {
    assert.equal(parseMeetingRequest(title, now), undefined, title);
  }
});

test('a supplemental answer updates the original draft and preserves unrelated fields', () => {
  const request = { created: now, title: '帮我协调三人的时间，周六青禾读书会，场地林岚、领读周宁、签到陈禾。', supplemented: [] as string[] };
  for (const input of ['半小时', '跟进到周五下午六点。', '等等，改成90分钟。']) {
    const text = meetingSupplement(request, '【语音转写】' + input, now);
    assert.ok(text, input);
    request.supplemented.push(text);
  }
  assert.deepEqual(meetingDraft(request), {
    day: '2027-01-02', deadline: +new Date(2027, 0, 1, 18), subject: '青禾读书会', duration: 90, count: 3, parties: people,
  });
  for (const input of ['改一下后面还有别的事', '90分钟方便吗？', '马上发送', '帮我安排下周三其他人的时间', '90分钟']) {
    assert.equal(meetingSupplement(request, input, now), undefined, input);
  }
  const later = +new Date(2027, 0, 1, 13);
  const day = meetingSupplement({ created: now, title: '帮我协调大家的时间' }, '明天', later);
  assert.equal(day, '2027-01-02');
});


test('one reply can answer all missing dates and duration', () => {
  const request = { created: now, title: '帮我协调三人的时间，青禾读书会，场地林岚、领读周宁、签到陈禾。' };
  const answer = meetingSupplement(request, '周六、两个小时、周五下午六点。', now);
  assert.ok(answer);
  assert.deepEqual(meetingDraft({ ...request, supplemented: [answer] }), {
    day: '2027-01-02', deadline: +new Date(2027, 0, 1, 18), subject: '青禾读书会', duration: 120, count: 3, parties: people,
  });
  assert.equal(meetingSupplement(request, '下午六点，另外麻烦看看下个项目', now), undefined);
  const unnamed = { created: now, title: '帮我协调三人的时间，青禾读书会。' };
  const names = meetingSupplement(unnamed, '参会人是林岚、陈禾和周宁。', now);
  assert.ok(names);
  assert.deepEqual(meetingDraft({ ...unnamed, supplemented: [names] }).parties.map(p => p.name), ['林岚', '陈禾', '周宁']);
});


test('RC1: a spoken duration and tomorrow at noon fill both fields in the existing draft', () => {
  const turnAt = +new Date(2026, 11, 31, 10);
  const request = { created: turnAt, title: '帮我协调三人的时间，周六青禾读书会，场地林岚、领读周宁、签到陈禾。' };
  for (const text of ['两个小时，跟进到明天中午。', '两个小时，明天正午。', '两个小时，跟进到明天中午前。']) {
    const answer = meetingSupplement(request, text, turnAt);
    assert.ok(answer, text);
    assert.deepEqual(meetingDraft({ ...request, supplemented: [answer] }), {
      day: '2027-01-02', deadline: +new Date(2027, 0, 1, 12), subject: '青禾读书会', duration: 120, count: 3, parties: people,
    }, text);
  }
  const initial = parseMeetingRequest(request.title + '两个小时，跟进到明天中午。', turnAt);
  assert.equal(initial?.deadline, +new Date(2027, 0, 1, 12));
  assert.equal(meetingSupplement(request, '跟进到明天下午。', turnAt), undefined);
  assert.equal(meetingSupplement(request, '跟进到明天中午左右。', turnAt), undefined);
});
