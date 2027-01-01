import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView, SourceSample } from '../src/pi/companion-contract';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { Preparations } from '../src/pi/companion-preparations';
import { recommendationFingerprint, seatCount } from '../src/pi/companion-preparation-changes';
import { buildRosterDraft, selectRosterDraft } from '../src/pi/companion-roster-draft';
import { companionLarkUser, incomingLarkMessages, readCompanionLark, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { watchSnapshot } from '../src/pi/companion-watch-results';
import { CompanionWatches } from '../src/pi/companion-watches';
import { CompanionPrepared } from '../src/pi/renderer/CompanionPages';
import { PersonalRosterDraft } from '../src/pi/renderer/PersonalRosterDraft';

const at = Date.UTC(2026, 11, 31, 11, 42, 29);
const legacy = '青禾读书会，明天 14:00，A 厅有 23 个座位。目前 17 人报名，均参加线下活动。B 厅有 40 个座位，档期还没有问。';
const changed = legacy.replace('17 人', '31 人');
const local = (title: string, text: string, key = title): SourceSample => ({ kind: 'files', title, text, key, at });
const source = local('报名进展.txt', legacy);
const latest = local('报名进展.txt', changed);

function prepare(store: Preparations, sample: SourceSample, body: string, tracked = false) {
  const binding = { grant: 'file grant', trigger: 'snapshot' };
  const lease = store.claim('owner', { ...binding, id: randomUUID(), sessionId: randomUUID(),
    kind: sample.kind, key: sample.key, fingerprint: recommendationFingerprint(sample), estimate: 100 });
  assert.ok(lease);
  const prepared = store.finish(lease, { binding, used: 2, material: tracked ? sample : undefined,
    result: { title: '场地容量核对', reason: '核对报名人数和容量', body,
      source: '本地文件 · ' + sample.title, priority: 'normal' } });
  assert.ok(prepared);
  return prepared;
}

test('029 signed-client regression: same-source update keeps the 17-person recommendation readable and rejects adoption', () => {
  using db = new DatabaseSync(':memory:');
  const store = new Preparations(db, () => at);
  const old = prepare(store, source, '已有17人报名，A厅有23个座位，还剩6座。优先安排A厅。');
  const next = prepare(store, local('另一份/报名进展.txt', legacy), '已有17人报名，A厅有23个座位。');
  assert.equal(store.reconcileRecommendationSources('someone else', [latest], 'watch'), false);
  assert.equal(store.reconcileRecommendationSources('owner', [source], 'watch'), false);
  assert.equal(store.reconcileRecommendationSources('owner', [latest], 'watch'), true);
  assert.equal(store.get('owner', next.id)?.invalidated, undefined);
  assert.equal(store.adopt('owner', old.id, old.version), undefined);
  const saved = store.get('owner', old.id);
  assert.equal(saved?.body, old.body);
  assert.deepEqual(saved.invalidated, { source: source.title, watchId: 'watch',
    before: { people: 17, seats: 23, room: 'A厅' }, after: { people: 31, seats: 23, room: 'A厅' } });
  const fresh = prepare(store, latest, '改用其他场地前先核对档期。', true);
  assert.notEqual(fresh.id, old.id);
  assert.equal(store.get('owner', old.id)?.invalidated?.latestId, fresh.id);
  assert.equal(store.adopt('owner', fresh.id, fresh.version)?.state, 'adopted');
  assert.equal(store.reconcileRecommendationSources('owner', [source], 'watch'), true);
  const returned = prepare(store, source, '按本次核对重新评估原场地。', true);
  assert.notEqual(returned.id, old.id);
  assert.equal(store.get('owner', old.id)?.invalidated?.latestId, returned.id);
  assert.equal(store.adopt('owner', fresh.id, fresh.version), undefined);
});

test('the final check rereads the bound source, fails closed on missing or conflicting reads, and detects a change without the scheduler', async () => {
  using db = new DatabaseSync(':memory:');
  const store = new Preparations(db, () => at);
  const old = prepare(store, source, '优先安排原场地。', true);
  await assert.rejects(store.verifyRecommendationSources('owner', old.id, old.version, async () => []), /无法核对/);
  await assert.rejects(store.verifyRecommendationSources('owner', old.id, old.version,
    async () => [source, latest]), /无法核对/);
  await store.verifyRecommendationSources('owner', old.id, old.version, async kind => {
    assert.equal(kind, 'files');
    return [{ ...source, text: legacy.replace('。B 厅', '。\nB 厅') }];
  });
  assert.equal(store.get('owner', old.id)?.invalidated, undefined);
  await assert.rejects(store.verifyRecommendationSources('owner', old.id, old.version, async () => [latest]), /资料已变化/);
  const reopened = new Preparations(db, () => at);
  assert.equal(reopened.get('owner', old.id)?.invalidated?.after?.people, 31);
  assert.equal(reopened.adopt('owner', old.id, old.version), undefined);
  assert.deepEqual(seatCount('已有17人报名，A 厅有23座，B厅可容纳40人。'), { people: 17, seats: 23, room: 'A厅' });
  assert.equal(seatCount('已有17人报名，余6座。'), undefined);
  assert.equal(seatCount('预计31人报名，A厅有23座。'), undefined);
});

test('P16 gallery shows the old draft and both counts with the obsolete adoption action removed', () => {
  using db = new DatabaseSync(':memory:');
  const now = Date.now();
  const store = new Preparations(db, () => now);
  const policy = new CompanionPolicy(db, () => now);
  const old = prepare(store, source, '按旧报名人数安排A厅。', true);
  store.reconcileRecommendationSources('owner', [latest]);
  const ready = prepare(store, latest, '优先核对备选场地。', true);
  const view: CompanionView = { owner: 'owner', revision: 1, prefs: policy.get('owner'), profiles: [], busy: false,
    used: 0, preparations: store.list('owner'), goals: [], alerts: [] };
  const noAction = () => assert.fail('Rendering the review must never act');
  const render = (id: string) => renderToStaticMarkup(createElement(CompanionPrepared,
    { view, focusedId: id, onChat: noAction, run: noAction }));
  assert.match(render(old.id), /建议已失效.*17 人，余 6 座.*31 人，少 8 座.*看最新方案.*查看旧稿.*按旧报名人数安排A厅/s);
  assert.doesNotMatch(render(old.id), /采用并回到主对话/);
  assert.match(render(ready.id), /采用并回到主对话/);
});

type Reply = { name: string; id: string; text: string; time?: number };
async function scopedReplies(replies: Reply[]) {
  const chat = 'oc_roster_example';
  const cli: CompanionLarkCli = async args => args[0] === 'auth' ? {
    ok: true, appId: 'cli_fixture', identities: { user: { available: true, openId: 'ou_current', userName: '本人' } },
  } : { ok: true, identity: 'user', data: { chat_id: chat, chat_name: '活动群', messages: replies.map((item, index) => ({
    chat_id: chat, msg_type: 'text', create_time: String(item.time ?? at - 5_000),
    content: item.text, message_id: 'om_sample' + index, sender: { sender_type: 'user', name: item.name, id: item.id },
  })) } };
  const signal = new AbortController().signal;
  const { identity } = await companionLarkUser(cli, signal, () => {});
  const [sample] = await readCompanionLark(chat, identity, cli, signal, () => {});
  return incomingLarkMessages(sample).map(sample => ({ sample, reply: true }));
}

test('P04 only prepares a private alternate with named, topic-matched withdrawal evidence; choosing original and undo retain every row', async () => {
  const roster = local('春季茶会报名表.csv', '姓名,飞书 open id\n林一,ou_linyi\n王宁,ou_wangning\n陈源,ou_chenyuan\n沈如,ou_shenru');
  const venue = local('春季茶会场地.txt', '春季茶会场地有 2 个座位。');
  const input = [roster, venue].map(sample => ({ sample, reply: false }));
  const request = '持续跟进春季茶会报名人数和场地容量，准备候补名单';
  const messages = [
    { name: '林一', id: 'ou_linyi', text: '春季茶会，我不参加了。' },
    { name: '王宁', id: 'ou_wangning', text: '春季茶会，我取消报名。' },
    { name: '陈源', id: 'ou_chenyuan', text: '其他活动，我退出报名。' },
    { name: '沈如', id: 'ou_different', text: '春季茶会，我退出。' },
  ];
  const replies = await scopedReplies(messages);
  assert.equal(buildRosterDraft(request, input, at), undefined);
  const draft = buildRosterDraft(request, [...input, ...replies], at);
  assert.ok(draft);
  assert.deepEqual(draft.original, ['林一', '王宁', '陈源', '沈如']);
  assert.deepEqual(draft.withdrawals.map(w => w.name), ['林一', '王宁']);
  assert.equal(selectRosterDraft(draft, 'tentative').decision, 'tentative');
  assert.deepEqual(selectRosterDraft(draft, 'original').original, draft.original);
  assert.deepEqual(selectRosterDraft(selectRosterDraft(draft, 'tentative'), 'undo'), draft);
  assert.equal(draft.decision, undefined);
  assert.ok(roster.text.includes('林一,ou_linyi'));
  const corrected = await scopedReplies([...messages, { name: '王宁', id: 'ou_wangning',
    text: '春季茶会，我还是会去。', time: at - 100 }]);
  assert.equal(buildRosterDraft(request, [...input, ...corrected], at), undefined);
  assert.equal(buildRosterDraft(request.replace('准备候补名单', '不要整理名单'), [...input, ...replies], at), undefined);

  using db = new DatabaseSync(':memory:');
  const owner = 'roster-owner';
  const policy = new CompanionPolicy(db, () => at);
  const profile = { id: 'model', label: 'mock', identity: 'c'.repeat(64), active: true };
  const scope = '/synthetic/roster';
  policy.update(owner, { proactive: true });
  policy.source(owner, 'files', true, scope, true);
  policy.source(owner, 'lark', true, 'oc_roster_example', true);
  policy.model(owner, profile.identity, ['apps', 'chat']);
  const watches = new CompanionWatches(db, { profile: () => profile, route: () => 'mock model route',
    binding: (_o, kind) => 'bound ' + kind, valid: () => true, prefs: o => policy.get(o),
    online: () => true, locked: () => false, available: () => 100_000 }, () => at);
  const watch = watches.act(owner, { op: 'watchCreate', anchor: 'roster', title: request, deadline: at + 60_000,
    targets: [{ kind: 'files', object: scope }, { kind: 'lark', object: 'oc_roster_example' }] });
  const facts = [...input, ...replies];
  watches.record(owner, watch, facts, watchSnapshot(facts));
  const armed = watches.list(owner)[0];
  assert.equal(armed.roster?.fingerprint, draft.fingerprint);
  const view: CompanionView = { owner, revision: 1, prefs: policy.get(owner), profiles: [], busy: false,
    used: 0, preparations: [], goals: [], alerts: [] };
  const draw = (state: typeof armed.state) => renderToStaticMarkup(createElement(PersonalRosterDraft, {
    view, run: () => assert.fail('Preview must never submit'), watch: { ...armed, state, deadline: Date.now() + 60_000 }, roster: draft,
  }));
  assert.match(draw('active'), /名单草稿.*退出待核 · 2 人.*预览 2 人版.*沿用 4 人版/s);
  assert.doesNotMatch(draw('active'), /人暂列出席|人说要退出/);
  assert.doesNotMatch(draw('paused'), /预览 2 人版|沿用 4 人版/);
  const action = { op: 'watchUpdate', action: 'roster', id: armed.id, version: armed.version, decision: 'tentative' } as const;
  assert.throws(() => watches.act('another-owner', action));
  assert.throws(() => watches.act(owner, { ...action, version: watch.version }));
  const selected = watches.act(owner, action);
  assert.equal(watches.list(owner)[0].roster?.decision, 'tentative');
  const restored = watches.act(owner, { ...action, version: selected.version, decision: 'undo' });
  assert.equal(restored.roster?.decision, undefined);
  const unchanged = watches.act(owner, { ...action, version: restored.version, decision: 'original' });
  assert.deepEqual(unchanged.roster?.original, draft.original);
  const paused = watches.act(owner, { op: 'watchUpdate', action: 'pause', id: watch.id, version: unchanged.version });
  assert.throws(() => watches.act(owner, { ...action, version: paused.version }));
  policy.source(owner, 'files', false, '', false);
  watches.reconcile(owner);
  assert.equal(watches.list(owner)[0].roster, undefined);
});
