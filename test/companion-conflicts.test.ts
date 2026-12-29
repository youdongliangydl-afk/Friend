import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CompanionEvents } from '../src/pi/companion-events';
import type { CompanionPrefs, SourceKind, SourceSample } from '../src/pi/companion-contract';
import { classifySamples, conflictOpportunities } from '../src/pi/companion-conflicts';

const minute = 60_000;
const day = 24 * 60 * minute;
const now = Date.parse('2026-12-28T10:00:00Z');

function prefs(patch: Partial<CompanionPrefs> = {}) {
  const grants = {} as CompanionPrefs['grants'];
  for (const kind of ['calendar', 'lark', 'mail', 'work', 'browser', 'files'] as const)
    grants[kind] = { enabled: true, watch: true, scope: kind, updatedAt: 1 };
  return { proactive: true, exclude: [], grants, ...patch } as CompanionPrefs;
}

function event(key: string, title: string, start: number, end: number, scene?: SourceSample['scene']): SourceSample {
  return { kind: 'calendar', key, title, text: '合成日历时间', at: now + start * minute, validUntil: now + end * minute,
    ...(scene && { scene }), categories: ['apps'] };
}

function message(kind: Extract<SourceKind, 'lark' | 'mail'>, key: string, text: string, title = '消息'): SourceSample {
  return { kind, key, text, title, at: now - minute, scene: 'work', categories: ['apps'] };
}

test('trusted overlapping events retain both references and use the real overlap for severity', () => {
  const a = event('sync', '仅用户可见的家庭事项', 15, 45, 'life');
  const b = event('review', '有内部标题的评审', 30, 60, 'work');
  const [result] = conflictOpportunities([b, a], prefs({ important: false, sceneReminders: { life: 'none' } }), now);
  assert.equal(result.priority, 'urgent');
  assert.equal(result.validUntil, now + 45 * minute);
  assert.match(result.notice.text, /重叠 15 分钟.*10:30:00 UTC/);
  assert.deepEqual(result.notice.scenes, ['life', 'work']);
  assert.equal(result.scene, undefined);
  assert.deepEqual(result.materials.map((s) => s.key), ['sync', 'review']);
  assert.deepEqual(result.materials.map((s) => s.kind), ['calendar', 'calendar']);
  assert.deepEqual(result.categories, ['apps']);
  assert.doesNotMatch(JSON.stringify(result), /家庭事项|内部标题|合成日历时间/);
  assert.equal(conflictOpportunities([a, b], prefs(), now)[0].fingerprint, result.fingerprint);
});

test('an overlap well in advance is important and an unknown scene must respect both mutes', () => {
  const a = event('sync', '一个日历安排', 100, 130);
  const b = event('review', '另一个日历安排', 120, 150, 'work');
  const [result] = conflictOpportunities([a, b], prefs(), now);
  assert.equal(result.priority, 'important');
  assert.deepEqual([...result.notice.scenes].sort(), ['life', 'work']);
});

test('adjacent, expired, duplicate, all-day and disabled records do not create conflict notices', () => {
  const a = event('a', '评审', 10, 30);
  const b = event('b', '同步', 30, 45);
  const expired = event('old', '已结束', -60, -30);
  const copy = event('same', '评审', 10, 30);
  const allDay = { ...event('all', '全天占位', 0, 40), text: '全天事项。合成日历数据' };
  assert.deepEqual(conflictOpportunities([a, b, expired, copy, allDay], prefs(), now), []);
  const settings = prefs();
  settings.grants.calendar.watch = false;
  assert.deepEqual(conflictOpportunities([a, event('overlap', '聚会', 20, 40)], settings, now), []);
  assert.deepEqual(conflictOpportunities([a, event('overlap', '聚会', 20, 40)], prefs({ exclude: ['评审'] }), now), []);
});

test('absolute dated Lark or mail time can raise a single tentative notice against an authorized calendar event', () => {
  const booked = event('event', '私人安排', 15, 47, 'life');
  const lark = message('lark', 'lark-1', '合成发送方 · 产品评审时间：2026年12月28日 18:30–19:00 北京时间');
  const mail = message('mail', 'mail-1', '发件人 · 合成发送方\n会议时间：2026-12-28T10:35Z 至 2026-12-28T10:52Z');
  assert.deepEqual(conflictOpportunities([lark, mail], prefs(), now), []);
  const [candidate] = conflictOpportunities([booked, lark, mail], prefs(), now);
  assert.equal(conflictOpportunities([booked, lark, mail], prefs(), now).length, 1);
  assert.equal(candidate.priority, 'important');
  assert.equal(candidate.notice.suggestion, undefined);
  assert.match(candidate.notice.text, /重叠 17 分钟/);
  assert.deepEqual(candidate.materials.map((s) => s.key), ['event', 'lark-1']);
  assert.doesNotMatch(JSON.stringify(candidate), /产品评审|私人安排|合成发送方/);
  const [rephrased] = conflictOpportunities([booked, mail], prefs(), now);
  assert.match(rephrased.notice.text, /重叠 12 分钟/);
  assert.equal(rephrased.key, candidate.key);
  assert.equal(rephrased.fingerprint, candidate.fingerprint);
  const settings = prefs();
  settings.grants.lark.enabled = false;
  assert.deepEqual(conflictOpportunities([booked, lark], settings, now), []);
});

test('ambiguous, stale, quoted, canceled and example times cannot create a notice', () => {
  const booked = event('event', '已预约', 5, 55, 'life');
  const valid = '会议时间：2026-12-28 10:15–10:40 Z';
  const samples = [
    message('mail', 'relative', '会议时间：今晚 10:10–10:25'),
    message('mail', 'typo', '会议时间：2026-12-32 10:10–10:25 Z'),
    message('mail', 'bad-offset', '会议时间：2026-12-28 10:10–10:25 +14:20'),
    message('mail', 'canceled', valid, '评审已取消'),
    message('mail', 'maybe', '会议时间暂定：2026-12-28 10:15–10:40 Z'),
    message('mail', 'quote', '请查看。\n----- Original Message -----\n' + valid),
    message('mail', 'fence', '```\n' + valid + '\n```'),
    message('mail', 'possible', valid + '\n会议时间：2026-12-28 10:18–10:44 Z'),
    message('mail', 'offset-needs-an-end', '会议时间：2026-12-28T10:15-10:40'),
    { ...message('lark', 'stale', valid), at: now - 4 * day },
  ];
  for (const sample of samples)
    assert.deepEqual(conflictOpportunities([booked, sample], prefs(), now), [], sample.key);
});

test('work and life can share notice settings without revealing whether a private deadline is being discussed', () => {
  const calendar = event('busy', '私人聚餐', 15, 35, 'life');
  const due = message('mail', 'deadline', '交付截止时间：2026-12-28 10:25 UTC', '未公开事项名称');
  const [result] = conflictOpportunities([due, calendar], prefs(), now);
  assert.match(result.notice.title, /截止时间可能/);
  assert.equal(result.priority, 'important');
  assert.equal(result.validUntil, now + 25 * minute);
  assert.equal(result.notice.suggestion, undefined);
  assert.deepEqual(result.notice.scenes, ['life', 'work']);
  assert.doesNotMatch(JSON.stringify(result), /私人聚餐|未公开事项/);
  assert.deepEqual(conflictOpportunities([due], prefs(), now), []);
  const atEnd = message('mail', 'deadline', '交付截止时间：2026-12-28 10:35 UTC');
  assert.deepEqual(conflictOpportunities([atEnd, calendar], prefs(), now), []);
});

test('an explicitly marked calendar deadline can be urgent within 45 minutes and expires at the deadline', () => {
  const deadline = event('deadline', '项目交付截止', 40, 70, 'work');
  const messageTime = message('lark', 'other', '会议时间：2026-12-28 18:55–19:15 UTC+08:00');
  const results = conflictOpportunities([deadline, messageTime], prefs(), now);
  assert.equal(results.length, 1);
  const [imminent] = results;
  assert.equal(imminent.priority, 'urgent');
  assert.equal(imminent.validUntil, now + 40 * minute);
  assert.equal(imminent.scene, 'work');
  assert.deepEqual(imminent.notice.scenes, ['work']);
  assert.deepEqual(conflictOpportunities([deadline], prefs(), now + 40 * minute), []);
  assert.equal(conflictOpportunities([event('tomorrow', '报名截止', 480, 500, 'life')], prefs(), now)[0].priority, 'important');
  assert.deepEqual(conflictOpportunities([event('ordinary', '工作会议', 10, 40, 'work')], prefs(), now), []);
});

test('one verified calendar pair suppresses message-based reminders for either of its slots', () => {
  const pair = [event('first', '日历安排 A', 10, 40, 'life'), event('second', '日历安排 B', 20, 50, 'work')];
  const said = message('lark', 'mention', '会议时间：2026-12-28 10:15–10:40 UTC');
  const results = conflictOpportunities([...pair, said], prefs(), now);
  assert.equal(results.length, 1);
  assert.equal(results[0].priority, 'urgent');
  assert.ok(results[0].materials.every((s) => s.kind === 'calendar'));
});

test('only the recent adapter-marked Work receipt gets priority', () => {
  const marked: SourceSample = { kind: 'work', key: 'project', scene: 'work', priority: 'important', title: '项目',
    text: '已有明确记录的构建错误，等待复核。', at: now - minute, validUntil: now + day };
  const fake: SourceSample = { ...message('mail', 'fake', marked.text), priority: 'urgent' };
  const stale = { ...marked, at: now - day };
  const unmarked = { ...marked, priority: undefined };
  const [receipt, text, old, plain] = classifySamples([marked, fake, stale, unmarked], now);
  assert.equal(receipt.priority, 'important');
  assert.equal(text.priority, undefined);
  assert.equal(old.priority, undefined);
  assert.equal(plain.priority, undefined);
  assert.equal(fake.priority, 'urgent');
});

const afternoon = new Date(2026, 11, 28, 14).getTime();
function slot(key: string, start: number, end: number, scene: SourceSample['scene'] = 'work'): SourceSample {
  return { ...event(key, '保密安排' + key, start, end, scene),
    at: afternoon + start * minute, validUntil: afternoon + end * minute };
}
const pair = [slot('A', 0, 30), slot('B', 15, 45)];
const candidate = (minutes: number) => ({ start: afternoon + minutes * minute, end: afternoon + (minutes + 30) * minute });

test('a calendar-only half-hour suggestion skips other busy slots and never adds them to the model input', () => {
  const other = slot('other', 61, 92, 'life');
  const [first] = conflictOpportunities(pair, prefs(), afternoon);
  assert.deepEqual(first.notice.suggestion, candidate(60));
  const [later] = conflictOpportunities([other, ...pair, slot('adjacent', 150, 180)], prefs(), afternoon);
  assert.deepEqual(later.notice.suggestion, candidate(120));
  assert.equal(later.fingerprint, first.fingerprint);
  assert.deepEqual(later.materials, first.materials);
  assert.equal(later.task, first.task);
  assert.doesNotMatch(JSON.stringify(later), /保密安排|other|adjacent/);
});

test('no proposed time when a calendar is truncated, unreliable, excluded or busy until midnight', () => {
  const uncertain = slot('hidden', 60, 90);
  const full = Array.from({ length: 10 }, (_, i) => slot('brief-' + i, 45 + i, 46 + i));
  for (const extra of [
    [{ ...uncertain, text: '全天事项。合成样本' }],
    [{ ...uncertain, title: '暂定' }],
    [{ ...uncertain, validUntil: undefined }],
    [uncertain],
    [slot('late', 60, 600)],
  ]) {
    const [choice] = conflictOpportunities([...pair, ...extra], prefs({exclude:['hidden']}), afternoon);
    assert.equal(choice.notice.suggestion, undefined);
  }
  const capped = [...pair, ...full];
  const [choice] = conflictOpportunities(capped, prefs(), afternoon);
  assert.equal(choice.notice.suggestion, undefined);
});

test('re-scanning refreshes or withdraws a suggestion silently and invalidates a stale choice', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const events = new CompanionEvents(db);
  const owner = 'personal';
  const settings = prefs({urgent: true});
  const scan = (extra: SourceSample[], at: number) =>
    events.recordConflicts(owner, conflictOpportunities([...pair, ...extra], settings, at), settings, at);
  const [first] = scan([], afternoon);
  assert.deepEqual(first.conflict?.suggestion, candidate(60));
  events.mark(owner, first.id);
  assert.deepEqual(scan([slot('busy', 60, 90)], afternoon + minute), []);
  const [updated] = events.list(owner, settings);
  assert.equal(updated.id, first.id);
  assert.equal(updated.read, true);
  assert.deepEqual(updated.conflict?.suggestion, candidate(90));
  assert.throws(() => events.decide(owner, updated.id, first.conflict!.version, 'draft', settings, afternoon + minute));
  assert.deepEqual(scan([slot('busy', 60, 600)], afternoon + 2 * minute), []);
  assert.equal(events.list(owner, settings)[0].conflict?.suggestion, undefined);
  settings.grants.calendar.watch = false;
  assert.deepEqual(events.list(owner, settings), []);
});
