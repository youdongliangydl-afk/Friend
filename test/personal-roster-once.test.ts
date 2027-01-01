import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionCommand, CompanionView, SourceSample } from '../src/pi/companion-contract';
import { CompanionMaterials } from '../src/pi/companion-materials';
import { CompanionPolicy, modelIdentity } from '../src/pi/companion-policy';
import { CompanionService } from '../src/pi/companion-service';
import { companionLarkUser, readCompanionLark, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PersonalRosterOnce } from '../src/pi/personal-roster-once';
import { PersonalRosterOnceCard } from '../src/pi/renderer/PersonalRosterOnceCard';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

const owner = 'fixture-personal-roster';
const request = '帮我先整理春季茶会的报名名单。';
const pasted = [request, '春季茶会报名表', '姓名', '林一', '王宁', '陈源', '沈如', '场地：2个座位',
  '群回复', '林一：春季茶会，我不参加了。', '王宁：春季茶会，我取消报名。'].join('\n');
const direct = { current: () => true };

test('an explicit one-off request with pasted evidence stays local and preserves the original on all decisions', () => {
  const at = Date.now();
  const service = new PersonalRosterOnce(() => at);
  assert.equal(service.turn(owner, 'not-trusted', pasted, { current: () => false }), undefined);
  assert.equal(service.turn(owner, 'ongoing', pasted.replace('先整理', '持续整理'), direct), undefined);
  assert.equal(service.turn(owner, 'send', pasted.replace('名单。', '名单并发给大家。'), direct), undefined);
  assert.equal(service.turn(owner, 'unrelated', pasted.replace('王宁：春季茶会', '王宁：周末讲座'), direct), undefined);
  assert.ok(service.turn(owner, 'direct', pasted.replace(request, '把春季茶会报名表整理一下。')
    .replace('场地：2个座位', '场地：最多2人'), direct));
  assert.equal(service.turn(owner, 'only-counts', pasted.replace('王宁：春季茶会，我取消报名。', '群里有两人退出'), direct), undefined);
  const plan = service.turn(owner, 'ok', pasted, direct);
  assert.ok(plan);
  assert.equal(plan.roster.original.length, 4);
  assert.deepEqual(plan.roster.withdrawals.map(reply => reply.name), ['林一', '王宁']);
  assert.equal(service.turn(owner, 'ok', pasted, direct)?.id, plan.id);
  assert.throws(() => service.turn(owner, 'ok', pasted.replace('不参加了', '退出'), direct), /重新预览/);
  assert.throws(() => service.decide('other', plan.id, plan.version, 'tentative'), /重新预览/);
  const saved = service.decide(owner, plan.id, 1, 'tentative');
  assert.equal(saved.roster.decision, 'tentative');
  assert.throws(() => service.decide(owner, plan.id, 1, 'original'), /重新预览/);
  const undone = service.decide(owner, plan.id, saved.version, 'undo');
  assert.equal(undone.roster.decision, undefined);
  const original = service.decide(owner, plan.id, undone.version, 'original');
  assert.deepEqual(original.roster.original, ['林一', '王宁', '陈源', '沈如']);
  service.clear(owner);
  assert.deepEqual(service.list(owner), []);
});

test('selected authorized materials alone may supply evidence; expired, truncated and unselected samples stay out', async () => {
  let now = Date.now();
  const materials = new CompanionMaterials();
  const group = 'oc_scoped_roster';
  const cli: CompanionLarkCli = async args => args[0] === 'auth' ? { ok: true, appId: 'local-fixture',
    identities: { user: { available: true, openId: 'ou_self', userName: '本人' } } } : { ok: true, identity: 'user',
    data: { chat_id: group, chat_name: '春季茶会群', messages: [
      ['林一', 'ou_linyi', '春季茶会，我不参加了。'], ['王宁', 'ou_wangning', '春季茶会，我取消报名。'],
    ].map(([name, sender, content], i) => ({ chat_id: group, msg_type: 'text', content, message_id: 'om_mock' + i,
      create_time: String(now - i - 500), sender: { sender_type: 'user', name, id: sender } })) } };
  const signal = new AbortController().signal;
  const { identity } = await companionLarkUser(cli, signal, () => {});
  const chats = await readCompanionLark(group, identity, cli, signal, () => {});
  const files: SourceSample[] = [
    { key: 'roster', kind: 'files', title: '春季茶会报名表.csv', text: '姓名\n林一\n王宁\n陈源\n沈如', at: now },
    { key: 'venue', kind: 'files', title: '春季茶会场地', text: '场地有2个座位。', at: now },
    { key: 'private-other', kind: 'files', title: '其他业务资料', text: '本次没有选择', at: now },
    { key: 'partial', kind: 'files', title: '另一个报名表', text: '隐去'.repeat(401), at: now },
  ];
  let granted = true;
  const listing = await materials.list(owner, 3, 'model', ['files', 'lark'], false, () => granted,
    async kind => kind === 'files' ? files : chats);
  const selected = materials.select(owner, listing.token,
    listing.items.filter(item => item.title !== '其他业务资料').map(item => item.id), () => true);
  const evidence = materials.rosterEvidence(owner, selected.token);
  assert.deepEqual(evidence.samples.map(sample => sample.title), ['春季茶会报名表.csv', '春季茶会场地', '春季茶会群']);
  assert.throws(() => materials.rosterEvidence('other-owner', selected.token), /失效/);
  assert.doesNotMatch(JSON.stringify(selected), /ou_linyi|oc_scoped_roster/);
  const service = new PersonalRosterOnce(() => now);
  const options = { current: evidence.current, evidenceCurrent: evidence.current, usableUntil: evidence.expires };
  assert.equal(service.turn(owner, 'no-group', request, { ...options, samples: evidence.samples.slice(0, 2) }), undefined);
  const plan = service.turn(owner, 'with-group', request, { ...options, samples: evidence.samples });
  const expiring = new PersonalRosterOnce(() => now);
  const expiringPlan = expiring.turn(owner, 'expiring', request, { ...options, samples: evidence.samples });
  assert.ok(plan);
  assert.ok(expiringPlan);
  assert.equal(plan.expires, selected.expires);
  assert.doesNotMatch(JSON.stringify(plan), /ou_linyi|oc_scoped_roster|private-other/);
  materials.discard(owner, selected.token);
  using db = new DatabaseSync(':memory:');
  const prefs = new CompanionPolicy(db).get(owner);
  const view: CompanionView = { owner, revision: 3, prefs, profiles: [], preparations: [], goals: [], alerts: [], used: 0, busy: false };
  const card = renderToStaticMarkup(createElement(PersonalRosterOnceCard,
    { view, run: () => assert.fail('Only actual button actions may send commands'), item: plan }));
  assert.match(card, /名单草稿.*群.*预览 2 人版.*沿用 4 人版/s);
  assert.doesNotMatch(card, /持续跟进|ou_linyi|oc_scoped_roster/);
  granted = false;
  assert.throws(() => service.decide(owner, plan.id, plan.version, 'tentative'), /重新预览/);
  assert.deepEqual(service.list(owner), []);
  granted = true;
  now = plan.expires + 1;
  assert.throws(() => expiring.decide(owner, expiringPlan.id, expiringPlan.version, 'tentative'), /重新预览/);
  assert.deepEqual(expiring.list(owner), []);
});

test('foreground CompanionService handles a one-off roster from exact selected files and pasted replies without a model call or watcher', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-one-roster-')));
  const folder = join(root, 'materials');
  mkdirSync(folder);
  const file = join(folder, '春季茶会报名表.csv');
  const original = '姓名\n林一\n王宁\n陈源\n沈如';
  writeFileSync(file, original);
  writeFileSync(join(folder, '春季茶会场地.txt'), '场地有2个座位。');
  writeFileSync(join(folder, '另一份春季茶会报名表.txt'), '活动：春季茶会\n姓名\n不在本次范围\n勿显示');
  const profile = { id: 'local', baseUrl: 'https://example.invalid/v1', model: 'fixture', active: true, locked: false };
  const settings: Settings = { profiles: [profile], defaultMode: 'followUp', permission: 'ask',
    webProvider: 'duckduckgo', webConfigured: false };
  const host = new PiHost(join(root, 'profile'), '', { get: () => settings,
    model: () => ({ ...profile, modelProfileId: profile.id, apiKey: 'fixture' }), web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const session = host.create({ kind: 'assistant', profileId: profile.id });
  const manager = new Manager(host, new PiSchedule(host.catalog.db));
  const companion = new CompanionService(host, manager, {
    owner: () => session.id, available: () => true, locked: () => false, busy: () => false, openOverlay: async () => {},
    shortcut() {}, login: () => false, tray: () => false, afterClear() {}, changed() {}, urgent() {}, pickScope: async () => folder,
  });
  t.after(async () => {
    await companion.close();
    manager.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const command = (command: CompanionCommand) => companion.command({ owner: session.id, command });
  const spoke = await companion.actionTurn(session.id, pasted, 'trusted-direct', () => true);
  assert.match(spoke ?? '', /2人版名单/);
  assert.equal((await command({ op: 'view' })).rosterOnce?.length, 1);
  await command({ op: 'model', identity: modelIdentity(host, profile.id), allow: ['chat', 'apps'] });
  await command({ op: 'pickSourceScope', kind: 'files' });
  await command({ op: 'source', kind: 'files', scope: folder, enabled: true, watch: false });
  const { materials } = await command({ op: 'materialPreview', kinds: ['files'], busyOnly: false });
  assert.ok(materials);
  const ids = materials.items.filter(item => ['春季茶会报名表.csv', '春季茶会场地.txt'].includes(item.title)).map(item => item.id);
  const { selection } = await command({ op: 'materialSelect', token: materials.token, ids });
  assert.ok(selection);
  const withMaterials = [request, '群回复', '林一：春季茶会，我不参加了。', '王宁：春季茶会，我取消报名。'].join('\n');
  companion.send(session.id, 'trusted-selected', withMaterials, () => assert.fail('P04 should never dispatch a model'),
    { materialToken: selection.token, allowPreference: true });
  const next = await command({ op: 'view' });
  const draft = next.rosterOnce?.at(-1);
  assert.ok(draft);
  assert.equal(next.rosterOnce?.length, 2);
  assert.deepEqual(draft.roster.original, ['林一', '王宁', '陈源', '沈如']);
  assert.deepEqual(next.watches, []);
  assert.ok(!next.prefs.grants.files.watch);
  const revised = await command({ op: 'rosterOnce', id: draft.id, version: draft.version, decision: 'tentative' });
  assert.equal(revised.rosterOnce?.at(-1)?.roster.decision, 'tentative');
  assert.equal(readFileSync(file, 'utf8'), original);
  await command({ op: 'source', kind: 'files', scope: '', enabled: false });
  assert.ok(!(await command({ op: 'view' })).rosterOnce?.some(item => item.id === draft.id));
});

test('037 one-off spoken roster consumes only the selected topic and original evidence, never a model-authored list',()=>{
  const roster=new PersonalRosterOnce();
  const evidence=pasted.replace(request,'茶会那天到底留哪几位合适，列一下。');
  assert.equal(roster.turn(owner,'keyboard',evidence,direct),undefined);
  assert.equal(roster.voiceTurn(owner,'wrong','其他茶会',evidence,direct),undefined);
  assert.equal(roster.voiceTurn(owner,'wrong','春季茶会二部',evidence,direct),undefined);
  assert.equal(roster.voiceTurn(owner,'empty','春季茶会',request,direct),undefined);
  const selected=roster.voiceTurn(owner,'first','春季茶会',evidence,direct);
  assert.deepEqual(selected?.roster.withdrawals.map(r=>r.name),['林一','王宁']);
  assert.equal(roster.voiceTurn(owner,'first','春季茶会',evidence,direct)?.id,selected?.id);
  assert.throws(()=>roster.voiceTurn(owner,'first','其他茶会',evidence,direct));
  assert.equal(roster.list(owner).length,1);
});
