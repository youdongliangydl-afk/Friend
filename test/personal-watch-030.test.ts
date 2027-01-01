import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { CompanionScheduler } from '../src/pi/companion-scheduler';
import { Preparations } from '../src/pi/companion-preparations';
import { readCompanionLark, companionLarkAccount, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { CompanionWatches } from '../src/pi/companion-watches';
import { readCompanionMac } from '../src/pi/companion-sources-mac';
import { watchFacts, watchResult, watchSnapshot } from '../src/pi/companion-watch-results';
import { countEvidence, firstCount, watchReplyDeadline } from '../src/pi/companion-watch-rules';
import type { CompanionView, ProfileOption, WatchCommand, WatchResult } from '../src/pi/companion-contract';
import { suggestedWatchTargets, watchRequest, watchSupplement } from '../src/pi/renderer/personal-watch';
import { WatchProposal } from '../src/pi/renderer/PersonalWatch';
import { ReplyDeadline } from '../src/pi/renderer/WatchResult';

const owner = 'owner-watch-030';
const profile: ProfileOption = { id: 'p', identity: 'd'.repeat(64), label: '合成模型', active: true };
const start = +new Date(2027, 0, 4, 10);
const doc = 'https://example.feishu.cn/docx/Fixture';
const chat = 'oc_fixtureReply';
const scope = doc + '\n' + chat;

test('P14 口述阈值与截止形成待授权预览，未知人数只补一次', () => {
  const request = watchRequest(owner, '【语音转写】接下来帮我留意一下吧，如果报名人数超过四十二人就提醒，跟到明天中午。', start)!;
  assert.equal(firstCount(request.condition!), 43);
  assert.equal(request.deadline, +new Date(2027, 0, 5, 12));
  assert.equal(watchRequest(owner, '不要继续留意，达到十人就提醒', start), undefined);
  assert.equal(watchRequest(owner, '帮我留意一下，假如他超过四人就提醒我', start), undefined);
  assert.equal(watchRequest(owner, '帮我留意一下报名表，只查这一次', start), undefined);
  const pending = watchRequest(owner, '帮我留意一下报名表，人多了提醒我', start)!;
  assert.equal(pending.askCondition, true);
  const reviewed = watchSupplement(pending, '四十五人', start)!;
  assert.equal(reviewed.anchor, pending.anchor);
  assert.equal(reviewed.askCondition, undefined);
  assert.equal(firstCount(reviewed.condition!), 45);
  assert.equal(watchSupplement(reviewed, '明天中午', start)?.deadline, request.deadline);
  assert.equal(watchSupplement(reviewed, '四十八人', start), undefined);
  assert.deepEqual(suggestedWatchTargets([{kind:'mail',object:'归档'}, {kind:'files',object:'/tmp/报名'}],
    '帮我盯着报名表，只看刚才授权的本地文件'), [{kind:'files',object:'/tmp/报名'}]);
});

test('P14 卡片核对动作与人数，预览阶段没有执行命令', () => {
  const db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  policy.source(owner, 'files', true, '/tmp/报名', true);
  policy.update(owner, { proactive: true });
  policy.model(owner, profile.identity, ['apps', 'chat']);
  const view: CompanionView = {
    owner, revision: 1, prefs: policy.get(owner), profiles: [profile], mainProfileId: profile.id,
    preparations: [], goals: [], alerts: [], used: 0, busy: false, resetAt: Date.now()+3600_000,
  };
  const forbidden = (): never => assert.fail('render must not run a watch command');
  const now = Date.now();
  const known = watchRequest(owner, '请帮我留意一下报名表，超过 27 人才提醒，跟到明天中午。', now)!;
  const unknown = watchRequest(owner, '请帮我留意一下报名表，人多了就提醒我，跟到明天中午。', now)!;
  const draw = (request: typeof known) => renderToStaticMarkup(createElement(WatchProposal,
    { view, request, run: forbidden, close: forbidden }));
  assert.match(draw(known), /报名满 28 人提醒一次.*来源.*本地文件 · 报名.*截止.*允许跟进.*修改条件/s);
  assert.doesNotMatch(draw(known), /\/tmp\/报名|待你允许|只关注含|仅核对资料和拟稿/);
  assert.match(draw(unknown), /到多少人再提醒你？/);
  assert.doesNotMatch(draw(unknown), /允许跟进/);
  db.close();
});

type Create = Extract<WatchCommand, { op: 'watchCreate' }>;

async function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const state = { now: start, count: 26, messages: [] as { id: string; text: string; at: number }[] };
  const now = () => state.now;
  const reads: string[] = [], work: string[] = [];
  const cli: CompanionLarkCli = async args => {
    if (args[0] === 'auth') return { identities: { user: { available: true, openId: 'ou_self' } }, appId: 'mock' };
    if (args[0] === 'docs') {
      reads.push('doc');
      return { ok: true, identity: 'user', data: { document: {
        document_id: 'Fixture', content: '已报名 ' + state.count + ' 人，A 厅只有 21 个座位', updated_at: now(),
      } } };
    }
    reads.push('chat');
    return { ok: true, identity: 'user', data: { chat_id: chat, messages: state.messages.map(m => ({
      chat_id: chat, message_id: 'om_' + m.id, msg_type: 'text', content: m.text, create_time: m.at,
      sender: { open_id: 'ou_person', name: '林岚' },
    })) } };
  };
  const signal = new AbortController().signal;
  const account = await companionLarkAccount(cli, signal, () => {});
  const events = new CompanionEvents(db), policy = new CompanionPolicy(db, now);
  const goals = new CompanionGoals(db, now), preparations = new Preparations(db, now);
  policy.update(owner, { proactive: true, important: true });
  policy.source(owner, 'lark', true, scope, true);
  policy.model(owner, profile.identity, ['apps', 'chat']);
  events.setBinding(owner, 'lark', account);
  const watches = new CompanionWatches(db, {
    profile: () => profile, route: () => 'mock', locked: () => false, online: () => true,
    prefs: o => policy.get(o), binding: (o,k) => events.binding(o,k), valid: () => true, available: () => Infinity,
  }, now);
  const scheduler = new CompanionScheduler({
    watches, policy, goals, events, preparations, now, profile: () => profile, current: o => o === owner,
    atomic: fn => fn(), changed() {}, urgent() { assert.fail('no system notifications'); }, interests: () => [],
    read: async (o, kind, guard, objects) => {
      assert.equal(o, owner); assert.equal(kind, 'lark');
      return readCompanionLark(scope, account, cli, guard.signal, guard.check, undefined, [], objects);
    },
    work: async input => {
      input.check();
      const quote = state.messages.at(-1)!.text;
      work.push(quote);
      return { title: '场地回信', reason: '场地回信', body: JSON.stringify({
        kind: 'reply', summary: '场地有空', drafts: [{ title: '回复草稿', body: '请问可以保留几小时？' }],
        evidence: [{ source: 1, quote }],
      }), usage: 1, usageMeasured: true };
    },
    clean: () => true,
  });
  const tick = async () => { scheduler.tick(owner, false, new Set([view().id])); await scheduler.settled(); };
  const view = () => watches.list(owner)[0];
  const update = (action: Extract<WatchCommand, { op: 'watchUpdate' }>['action']) => {
    const { id, version } = view();
    const item = watches.act(owner, { op: 'watchUpdate', id, version, action });
    scheduler.watchChanged(owner, id, false);
    return item;
  };
  t.after(async () => { await scheduler.close(); db.close(); });
  return { state, policy, watches, events, view, update, tick, work, reads };
}

test('P15 低于和等于阈值只更新最新报名，首次越过只在原事项出现一次', async t => {
  const f = await fixture(t);
  const command: Create = { op: 'watchCreate', anchor: 'condition', deadline: start+3600_000,
    title: '帮我留意一下，超过 27 人再提醒。拟给场地负责人的询问。', targets: [{ kind: 'lark', object: doc }] };
  f.watches.act(owner, command);
  await f.tick();
  assert.equal(f.view().progress?.count, 26);
  assert.equal(f.view().result, undefined);
  f.state.count = 27; f.state.now++;
  await f.tick();
  assert.equal(f.view().progress?.count, 27);
  assert.equal(f.view().result, undefined);
  f.state.count = 28; f.state.now++;
  await f.tick();
  const result = f.view().result!;
  assert.equal(f.view().progress?.count, 28);
  assert.match(result.summary, /28 人/);
  assert.match(result.drafts[0].body, /28 人/);
  f.update('dismiss');
  await f.tick();
  assert.equal(f.view().result?.id, result.id);
  assert.equal(f.view().result?.dismissed, true);
  f.state.count = 30; f.state.now++;
  await f.tick();
  assert.equal(f.view().progress?.count, 30);
  assert.equal(f.view().result, undefined);
  assert.deepEqual(f.work, []);
  assert.deepEqual(f.reads, ['doc','doc','doc','doc','doc']);
});

test('P17 以当前回信原话为依据。模糊日期、引文、多个条件不擅设时刻', () => {
  const explicit = watchReplyDeadline('B 厅有空，请在今天 18:00 前答复。', start)!;
  assert.equal(explicit.at, +new Date(2027, 0, 4, 18));
  assert.equal(explicit.quote, '今天 18:00 前');
  const unclear = watchReplyDeadline('B 厅有空，请在下午六点前答复。', start)!;
  assert.equal(unclear.quote, '下午六点前');
  assert.equal(unclear.at, undefined);
  assert.equal(watchReplyDeadline('请在今天18:00或明天19:00前答复。', start)?.at, undefined);
  assert.equal(watchReplyDeadline('请等等。\n> 请在今天18:00前答复', start), undefined);
  const result: WatchResult = { id: 'r', summary: '场地有空', kind: 'reply', at: start, evidence: [], drafts: [], replyDeadline: unclear };
  assert.match(renderToStaticMarkup(createElement(ReplyDeadline, { result, now: start, active: true })), /下午六点前.*日期待核对/);
  assert.equal(countEvidence('预计有40人报名，A厅只有21个座位'), undefined);
  assert.equal(countEvidence('已有40人报名。已报名41人。'), undefined);
});

test('P17 邮件使用绑定邮箱的原文，忽略转发标题和引用中的旧期限', async () => {
  const db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db);
  const scope = '合成账户 / 收件箱';
  const target = { kind: 'mail' as const, object: scope };
  const body = '请在下午六点前回复。\n> 上轮请在今天 19:00 前回复。';
  const read = async () => ({ ok: true, identity: 'mailbox', rows: [
    { id: 'a', sender: '林岚 <fixture@example.invalid>', title: 'Re: 场地', at: start, text: body },
    { id: 'b', sender: '林岚 <fixture@example.invalid>', title: 'Fwd: 场地', at: start, text: '请在今天19:00前回复。' },
  ] });
  const samples = await readCompanionMac('mail', scope, 'mailbox', read, new AbortController().signal, () => {});
  const facts = watchFacts(samples, target, start-1, start+1, policy.get(owner));
  assert.deepEqual(facts.map(fact => fact.reply), [true, false]);
  const watch = { id: 'mail-watch', version: 1, anchor: 'mail-anchor', title: '等待场地回复', created: start,
    updated: start, deadline: start+7200_000, targets: [target], state: 'active' as const };
  const model = JSON.stringify({kind:'reply',summary:'场地待回复',evidence:[{source:1,quote:'下午六点前回复'}],
    drafts:[{title:'回复草稿',body:'请问具体是哪天回覆？'}]});
  const { result } = watchResult(watch, model, facts, [], watchSnapshot(facts), start+1, 'synthetic-session');
  assert.deepEqual(result.replyDeadline, { quote: '下午六点前', uncertain: 'date' });
  db.close();
});

test('P30 临期提醒遵守免打扰，只落一次。暂时不用保留原事项，过期后不补发', async t => {
  const f = await fixture(t);
  f.policy.update(owner, { quietStart: 600, quietEnd: 645 });
  f.watches.act(owner, { op: 'watchCreate', title: '帮我持续关注场地回信', anchor: 'reply', deadline: start+7200_000,
    targets: [{ kind: 'lark', object: chat, filter: 'B 厅' }] });
  f.state.now += 60_000;
  f.state.messages = [{ id: 'reply', text: 'B 厅有空，请在今天 11:00 前回复。', at: f.state.now }];
  await f.tick();
  assert.equal(f.view().result?.replyDeadline?.at, start+3600_000);
  assert.equal(f.view().result?.replyReminderAt, undefined);
  f.state.now = start+30*60_000;
  await f.tick();
  assert.equal(f.view().result?.replyReminderAt, undefined);
  f.state.now = start+45*60_000;
  await f.tick();
  assert.equal(f.view().result?.replyReminderAt, f.state.now);
  assert.equal(f.work.length, 1);
  const result = f.view().result!;
  f.update('snoozeReply');
  f.state.now++;
  await f.tick();
  assert.equal(f.view().result?.id, result.id);
  assert.equal(f.view().result?.replyReminderAt, undefined);
  assert.equal(f.view().state, 'active');
  f.state.now = start+3600_000;
  await f.tick();
  assert.equal(f.view().result?.replyReminderAt, undefined);
  assert.deepEqual(f.events.list(owner), []);
});
