import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CompanionWatches } from '../src/pi/companion-watches';
import type { CompanionPrefs, CompanionView } from '../src/pi/companion-contract';
import { CompanionOutgoing, type CompanionOutgoingOptions } from '../src/pi/companion-outgoing';
import type { CompanionOutgoingCommand, CompanionOutgoingDraft, OutgoingInquiry } from '../src/pi/companion-outgoing-contract';
import type { OutgoingTransport } from '../src/pi/companion-outgoing-transport';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { CompanionInquiryOutgoing } from '../src/pi/renderer/CompanionOutgoing';

const owner = 'synthetic-only';
const anchor = 'meeting:synthetic-event';
const body = '林岚你好，请问 2027-01-02 的 14:30 至 16:30 可以安排吗？';
const edited = '林岚你好，请问 B 厅能延到 16:30 吗？谢谢！';
const at = Date.UTC(2027, 0, 1, 12);

function fixture(t: TestContext, kind: 'lark' | 'mail' = 'lark') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = at;
  const scope = kind === 'mail' ? '合成邮箱 / 收件箱' : 'oc_synthetic_room\noc_other_room';
  const actor = { identity: 'fixture-only', sender: 'me@example.invalid', label: '合成账户' };
  const to = kind === 'mail' ? 'venue@example.invalid' : 'oc_synthetic_room';
  const grant = { scope, revision: 12, binding: companionSourceBinding(owner, kind, scope, actor.identity) };
  const item: OutgoingInquiry = {
    at, revision: '3', expires: at + 120000, canAsk: true, addressee: '林岚',
    target: { kind, to, direct: true, revision: grant.revision, binding: grant.binding },
    privateTerms: ['周宁', '陈禾', 'ou_reader', 'other@example.invalid'],
    privateQuotes: ['14:30 至 16:30 可以，家里要去复诊。', '签到时间 14:00 至 17:00 都在。'],
  };
  const calls: string[] = [];
  const sent: CompanionOutgoingDraft[] = [];
  const checks = {
    async refresh() {}, async account() {},
    status: (kind === 'mail' ? 'queued' : 'accepted') as 'queued' | 'accepted' | 'unknown' | 'rejected',
  };
  const mock: OutgoingTransport = {
    async actor() { calls.push('actor'); await checks.account(); return actor; },
    async send(draft, _sender, _id, context) {
      context.check();
      calls.push('send'); sent.push({ ...draft });
      if (checks.status === 'unknown') throw Error('synthetic lost receipt');
      return { status: checks.status };
    },
    async verify() { calls.push('verify'); return 'missing'; },
  };
  const options: CompanionOutgoingOptions = {
    sources: () => new Map([['normal', at]]),
    grant: (who, channel) => who === owner && channel === kind ? grant : undefined,
    now: () => now,
    inquiry: (who, id) => who === owner && id === anchor ? item : undefined,
    async beforeInquiryConfirm(who, id) {
      assert.equal(who, owner); assert.equal(id, anchor);
      calls.push('refresh'); await checks.refresh();
    },
    async revise() { calls.push('revise'); throw Error('no real model'); },
    transports: { lark: mock, mail: mock },
  };
  let service = new CompanionOutgoing(db, options);
  const view = () => service.view(owner);
  const saved = () => view().drafts?.find(d => d.anchor === anchor);
  const location = () => ({ anchor, version: saved()?.version ?? 0 });
  const command = (value: CompanionOutgoingCommand) => service.command(owner, value);
  const prepare = (text = edited, review = true, revision = item.revision) =>
    command({ op:'outgoingInquiry', location:location(), body:text, review, revision });
  const confirm = (id: string) => command({ op: 'outgoingConfirm', id });
  return {
    db, item, grant, actor, options, checks, view, saved, prepare, location, command, confirm, calls, sent,
    get service() { return service; },
    advance(delta: number) { now += delta; }, restart() { service = new CompanionOutgoing(db, options); },
    render() {
      return renderToStaticMarkup(createElement(CompanionInquiryOutgoing, {
        view: { owner, outgoing: view() } as CompanionView, anchor, run: async () => { throw Error('unexpected command'); },
      }));
    },
  };
}

test('F06/P12 single host-bound recipient and full text, cancel, edit, confirm once and keep a durable receipt', async t => {
  const h = fixture(t);
  await h.prepare(body);
  const first = h.view().preview!;
  assert.equal(first.expires, h.item.expires);
  for (const field of ['林岚',body,'合成账户','确认发送这一次','取消','返回修改']) assert.ok(h.render().includes(field), field);
  assert.doesNotMatch(h.render(), /<textarea|改写|周宁|复诊|陈禾|oc_synthetic_room|oc_other_room/u);
  assert.deepEqual(h.calls, ['actor']);
  await h.command({ op:'outgoingCancel', id:first.id });
  await assert.rejects(h.confirm(first.id), /失效/);
  await h.prepare();
  const id = h.view().preview!.id;
  const pending = h.confirm(id);
  await assert.rejects(h.confirm(id), /正在处理/);
  await pending;
  assert.deepEqual(h.calls, ['actor','actor','refresh','actor','send']);
  assert.deepEqual(h.sent, [{kind:'lark',to:'oc_synthetic_room',body:edited}]);
  h.restart();
  assert.equal(h.saved()?.receipt, id);
  assert.equal(h.render().split('飞书已接收').length,2);
  assert.match(h.render(), /合成账户.*me@example.invalid.*oc_synthetic_room/s);
  assert.doesNotMatch(h.render(),/确认发送|已预订|已读了/u);
  await h.confirm(id);
  h.item.revision = '4';
  await assert.rejects(h.prepare('改一行再试'),/变化|提交/);
  assert.equal(h.sent.length,1);
});

test('F06/P12 verified exact mailbox is a single recipient, queued is distinct from acceptance and booking', async t => {
  const h = fixture(t, 'mail');
  await h.prepare();
  await h.confirm(h.view().preview!.id);
  assert.deepEqual(h.sent, [{kind:'mail',to:'venue@example.invalid',subject:'核对活动时间',body:edited}]);
  assert.match(h.render(),/Apple Mail 已接手/);
  assert.doesNotMatch(h.render(),/已预订|确认发送这一次/);
  await assert.rejects(h.prepare(), /变化|提交/);
});

test('F06 manual source, group, unknown account, invalid recipient and absent refresh connector keep edits without any provider call', async t => {
  for (const variant of ['manual','group','no grant','other grant','other chat','invalid mail','no refresh']) {
    const h = fixture(t, variant === 'invalid mail' ? 'mail' : 'lark');
    if (variant === 'manual') delete h.item.target;
    if (variant === 'group') delete h.item.target!.direct;
    if (variant === 'no grant') h.options.grant = () => undefined;
    if (variant === 'other grant') h.grant.revision++;
    if (variant === 'other chat') h.item.target!.to = 'oc_unapproved';
    if (variant === 'invalid mail') h.item.target!.to = 'one@example.invalid,two@example.invalid';
    if (variant === 'no refresh') delete h.options.beforeInquiryConfirm;
    await h.prepare(edited, false);
    await assert.rejects(h.prepare(), /单人发送渠道/, variant);
    h.restart();
    assert.equal(h.saved()?.draft.body, edited);
    assert.equal(h.view().preview,undefined);
    assert.deepEqual(h.calls, []);
  }
});

test('F06 renderer cannot select a recipient, quote private chats, use generic P12 actions or move an inquiry to another owner', async t => {
  const h = fixture(t);
  const command = {op:'outgoingInquiry' as const,location:h.location(),review:true,body:edited,revision:'3'};
  await assert.rejects(h.service.command('other', command));
  await assert.rejects(h.command({...command, to:'oc_other_room'} as CompanionOutgoingCommand));
  await assert.rejects(h.command({...command, location:{anchor:'normal',version:0}}));
  for (const text of ['周 宁也参加吗？','ＣＨＥＮ：陈禾','家里要去复诊。','ou_reader','other@example.invalid','请看 https://example.invalid']) {
    await assert.rejects(h.prepare(text), /他人/);
  }
  const location = h.location();
  const draft = {kind:'lark' as const,to:'oc_other_room',body:edited};
  await assert.rejects(h.command({op:'outgoingPreview', location, draft}));
  await assert.rejects(h.command({op:'outgoingSave', location, draft}));
  await assert.rejects(h.command({op:'outgoingRevise', location, body:edited, instruction:'改写'}));
  assert.deepEqual(h.calls, []);
  assert.equal(h.view().preview,undefined);
});

test('F06 new replies, expiration, revocation, stopping, resolution and reassignment all retire confirmation without losing edits', async t => {
  for (const variant of ['new reply','deadline','grant','stopped','resolved','changed recipient','changed label','switch owner']) {
    const h = fixture(t);
    await h.prepare();
    const id = h.view().preview!.id;
    if (variant === 'new reply') h.item.revision = '4';
    if (variant === 'deadline') h.advance(120000);
    if (variant === 'grant') h.grant.revision++;
    if (variant === 'stopped' || variant === 'resolved') h.item.canAsk = false;
    if (variant === 'changed recipient') h.item.target!.to = 'oc_other_room';
    if (variant === 'changed label') h.item.addressee = '他人';
    if (variant === 'switch owner') delete h.options.inquiry;
    assert.equal(h.view().preview,undefined,variant);
    await assert.rejects(h.confirm(id), /失效/);
    h.restart();
    if (variant === 'switch owner') assert.equal(h.saved(), undefined);
    else {
      assert.equal(h.saved()?.draft.body, edited);
      assert.equal(h.saved()?.inquiryRevision, '3');
    }
    assert.deepEqual(h.calls, ['actor']);
  }
});

test('F06 recheck race, failed recheck, sender lookup race and cancellation cannot submit after a change', async t => {
  for (const variant of ['resolved','failed','cancelled','sender','actor changed','private']) {
    const h = fixture(t);
    await h.prepare();
    const id = h.view().preview!.id;
    h.checks.refresh = async () => {
      if (variant === 'resolved') h.item.revision = '4';
      if (variant === 'failed') throw Error('read failed');
      if (variant === 'cancelled') await h.command({op:'outgoingCancel',id});
      if (variant === 'private') h.item.privateTerms = ['林岚'];
    };
    h.checks.account = async () => {
      if (variant === 'sender') h.item.canAsk = false;
      if (variant === 'actor changed') h.actor.identity = 'other';
    };
    await assert.rejects(h.confirm(id));
    assert.equal(h.view().preview,undefined);
    await assert.rejects(h.confirm(id), /失效/);
    assert.equal(h.saved()?.draft.body, edited);
    assert.deepEqual(h.sent, []);
  }
});

test('F06 unknown result survives restart, stopped or expired inquiry cannot verify or submit again', async t => {
  const h = fixture(t);
  h.checks.status = 'unknown';
  await h.prepare();
  const id = h.view().preview!.id;
  await h.confirm(id);
  h.restart();
  assert.equal(h.view().receipts[0].status,'unknown');
  assert.match(h.render(), /原会话 · 提交后 2 分钟/);
  await h.command({op:'outgoingVerify',id});
  h.item.canAsk = false;
  await assert.rejects(h.command({op:'outgoingVerify',id}));
  assert.equal(h.view().receipts[0].verificationBlocked,true);
  assert.match(h.render(), /核对权限已变更/);
  assert.match(h.render(), /<button[^>]+disabled=""[^>]*>允许核对一次/);
  assert.doesNotMatch(h.render(), /提交后 2 分钟|确认发送|<textarea/);
  assert.equal(h.calls.filter(c => c === 'verify').length,1);
  await h.command({op:'outgoingStop',id});
  await h.confirm(id);
  h.item.canAsk = true;
  await assert.rejects(h.prepare('不同的字也不重试。'));
  assert.equal(h.sent.length,1);
});

test('F06 late preview, stale version and app restart consume no confirmation', async t => {
  const h = fixture(t);
  h.checks.account = async () => { h.item.revision = '4'; };
  await assert.rejects(h.prepare(), /失效/);
  assert.equal(h.saved()?.draft.body,edited);
  await assert.rejects(h.prepare(body,true,'3'), /失效/);
  h.checks.account = async () => {};
  await h.prepare();
  const id = h.view().preview!.id;
  h.restart();
  await assert.rejects(h.confirm(id),/失效/);
  assert.equal(h.saved()?.draft.body,edited);
  assert.deepEqual(h.sent,[]);
});

test('F06 a retained matter cannot reauthorize an inquiry after chat erasure, even after restart and another update', async t => {
  const h = fixture(t);
  const access = {
    prefs: () => ({} as CompanionPrefs), profile: () => undefined, route: () => '', binding: () => '',
    valid: () => false, available: () => 0, online: () => false, locked: () => false,
  };
  const watches = new CompanionWatches(h.db, access, () => at);
  const record = watches.act(owner, { op:'watchCreate',anchor:'synthetic',title:'读书会',targets:[],deadline:at+60000,
    meeting:{day:'2027-01-02',duration:120,parties:[
      {name:'林岚',role:'场地',quote:'14:00 至 16:00 有空'},
      {name:'周宁',role:'领读',quote:'14:30 至 16:30 可以'},
    ]} });
  const id = 'meeting:' + record.id;
  // The external connector remains a mock. The watch, SQLite data and P12 path are real.
  h.options.beforeInquiryConfirm = async (who, key) => {
    assert.equal(who, owner);
    assert.equal(key, id);
    assert.ok(watches.inquiry(who, key)?.canAsk);
  };
  h.options.inquiry = (who, key) => {
    const item = watches.inquiry(who,key);
    return item && { ...item, target:h.item.target };
  };
  const prepare = () => h.command({op:'outgoingInquiry',location:{anchor:id,version:0},body:edited,
    review:true,revision:String(watches.list(owner)[0].version)});
  await prepare();
  const receipt = h.view().preview!.id;
  await h.confirm(receipt);
  assert.equal(h.sent.length,1);
  h.service.beforeClear(owner, {since:at,until:at}, key => watches.rememberInquiry(owner,key));
  h.restart();
  assert.deepEqual(h.view().drafts, []);
  assert.deepEqual(h.view().receipts, []);
  await assert.rejects(h.confirm(receipt), /失效/);
  await assert.rejects(prepare(), /失效/);
  const restored = new CompanionWatches(h.db,access,() => at);
  assert.equal(restored.inquiry(owner,id)?.canAsk,false);
  const current = restored.list(owner)[0];
  assert.equal(current.meeting?.body,undefined);
  const renewed = restored.act(owner, {op:'watchUpdate',id:record.id,version:current.version,
    action:'reply',partyId:current.meeting!.parties[0].id,quote:'14:00 至 16:15 有空'});
  assert.equal(renewed.meeting?.status,'conflict');
  assert.equal(renewed.meeting?.body,undefined);
  await assert.rejects(prepare(), /失效/);
  assert.equal(h.sent.length,1);
  assert.equal(restored.remove(owner,record.id),true);
  assert.equal(restored.inquiry(owner,id),undefined);
  for (const table of ['pi_companion_watches','pi_companion_outgoing','pi_companion_outgoing_drafts'])
    assert.equal(h.db.prepare('SELECT count(*) n FROM '+table).get()?.n,0);
});
