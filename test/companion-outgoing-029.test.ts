import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CompanionService } from '../src/pi/companion-service';
import type { Manager } from '../src/pi/manager';
import type { PiHost } from '../src/pi/host';
import type { CompanionView } from '../src/pi/companion-contract';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { outgoingSentScope } from '../src/pi/companion-outgoing-contract';
import { outgoingStatusIntent } from '../src/pi/companion-outgoing-dialogue';
import { companionOutgoingMail, companionOutgoingMailScript, type OutgoingMailProcess } from '../src/pi/companion-outgoing-mail';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { OutgoingContext, OutgoingReply } from '../src/pi/renderer/CompanionOutgoing';
import { outgoingCards } from '../src/pi/renderer/outgoing-drafts';
import { RecoveredQuestion, RecoveredQuestionContext } from '../src/pi/renderer/RecoveredQuestion';
import type { Message } from '../src/pi/shared';

const owner = 'synthetic-only';
const draft = { kind: 'mail' as const, subject: '场地安排', to: 'to@example.invalid', body: '请问周六有空吗？\n<只发这句话>' };
const messages: Message[] = [
  { id: 'question', at: 1, role: 'user', text: '起草一封给场地负责人的邮件' },
  { id: 'letter', at: 2, role: 'assistant', finalAnswer: true, text: '邮件草稿\n主题：场地安排\n正文：请问周六有空吗？' },
];

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const calls: Parameters<OutgoingMailProcess>[0][] = [];
  let barrier: Promise<void> | undefined;
  let actor = 'account-one';
  const scope = '个人邮箱 / 已发送';
  const sender = 'me@example.invalid';
  const mail = companionOutgoingMail(async req => {
    calls.push(req);
    if (req.action === 'identity') return { ok: true, identity: actor };
    if (req.action === 'actor') {
      await barrier;
      return { ok: true, identity: actor, sender };
    }
    if (req.action === 'send') throw Error('simulated lost receipt');
    return { ok: true, identity: actor, rows: [] };
  });
  const open = () => new CompanionOutgoing(db, {
    sources: who => who === owner ? new Map([['letter', 2], ['other', 4]]) : new Map(),
    grant: (who, kind) => who === owner && kind === 'mail'
      ? { scope, revision: 1, binding: companionSourceBinding(owner, kind, scope, 'account-one') } : undefined,
    transports: { mail },
  });
  let service = open();
  const view = () => service.view(owner);
  const saved = () => view().drafts?.find(d => d.anchor === 'letter');
  const location = () => ({ anchor: 'letter', version: saved()?.version ?? 0 });
  return {
    calls, sender, view, saved, location, get service() { return service; },
    restart() { service = open(); }, changeActor(value: string) { actor = value; },
    hold() { let release!: () => void; barrier = new Promise<void>(r => { release = r; }); return release; },
    preview: async (value = draft) => {
      await service.command(owner, { op: 'outgoingPreview', draft: value, location: location() });
      return view().preview!.id;
    },
    confirm: (id: string) => service.command(owner, { op: 'outgoingConfirm', id }),
    render(outgoing = view()) {
      const current = { owner, alerts: [], outgoing } as unknown as CompanionView;
      return renderToStaticMarkup(createElement(OutgoingContext.Provider, {
        value: { view: current, run: async () => { throw Error('unexpected command'); }, cards: outgoingCards(messages,current) },
      }, createElement(OutgoingReply, { id:'letter' })));
    },
  };
}

test('P12 only the anchored recipient, actual sender, channel and full text appear in a live single-use review', async t => {
  const h = fixture(t);
  const id = await h.preview();
  const html = h.render();
  for (const label of ['个人邮箱','Apple Mail',h.sender,draft.to,draft.subject,'待确认','&lt;只发这句话&gt;',
    '确认发送这一次','返回修改','取消','仅文字，无附件','截止']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /更改内容、收件人|仅授权这一次|只发以上文字/);
  assert.equal(html.split(draft.to).length,2);
  const expired = h.render({ ...h.view(), preview: { ...h.view().preview!, expires: Date.now() - 1 } });
  assert.match(expired, /预览已过期.*返回修改.*<button[^>]+disabled=""[^>]*>确认发送这一次/s);
  assert.doesNotMatch(expired, /截止|待确认/);
  await h.service.command(owner,{op:'outgoingCancel',id});
  assert.deepEqual(h.saved()?.draft,draft);
  await assert.rejects(h.confirm(id),/失效/);
  const next = await h.preview();
  await assert.rejects(h.preview({...draft,to:'two@example.invalid,three@example.invalid'}));
  await assert.rejects(h.confirm(next),/失效/);
  await assert.rejects(h.service.command(owner,{op:'outgoingPreview', draft}), /无效/);
  const changed = await h.preview();
  h.changeActor('account-two');
  await assert.rejects(h.confirm(changed),/身份/);
  h.changeActor('account-one');
  await assert.rejects(h.confirm(changed),/失效/);
  assert.equal(h.calls.filter(c => c.action === 'send').length,0);
});

test('P07 lost receipt stays on its own draft, verification is scoped, missing and manual follow-up never replay', async t => {
  const h = fixture(t);
  const id = await h.preview();
  await h.confirm(id);
  h.restart();
  const html = h.render();
  for (const label of ['允许核对一次','我自己查看','结果待核实','仅核对原账号','个人邮箱 / 已发送',h.sender,draft.to,'查看提交原文','&lt;只发这句话&gt;'])
    assert.ok(html.includes(label),label);
  assert.doesNotMatch(html,/确认发送|<textarea|Work|查看会话|暂时不会再发|草稿保留在这里/);
  assert.equal(html.split(draft.subject).length,2);
  assert.equal(html.split('结果待核实').length,2);
  assert.equal(h.service.invalidateDraft(owner,'letter'),'submitted');
  const count = h.calls.length;
  assert.match(h.service.showStatus(owner,messages,'mail'), /暂时不会再发/);
  assert.equal(h.view().reviewNotice?.anchor,'letter');
  assert.equal(h.calls.length,count);
  await h.service.command(owner,{ op:'outgoingVerify',id });
  const reads = h.calls.filter(c => c.action === 'verify');
  assert.equal(reads.length,1);
  assert.deepEqual(reads[0].match,{from:h.sender,to:draft.to,subject:draft.subject});
  assert.equal(h.view().receipts[0].verification,'missing');
  assert.match(h.render(),/未找到记录，发送结果未知/);
  assert.doesNotMatch(h.render(),/允许核对一次|确认发送/);
  await h.service.command(owner,{ op:'outgoingStop', id });
  h.restart();
  await h.service.command(owner,{ op:'outgoingVerify',id });
  await h.confirm(id);
  await assert.rejects(h.preview(),/变化/);
  assert.equal(h.view().receipts[0].status,'unknown');
  assert.deepEqual(h.saved()?.draft,draft);
  assert.equal(h.calls.filter(c => c.action === 'verify').length,1);
  assert.equal(h.calls.filter(c => c.action === 'send').length,1);
  assert.match(h.render(),/已停止跟进/);
  assert.doesNotMatch(h.render(),/允许核对一次|确认发送|仅核对原账号/);
});

test('B02 an explicit linked change invalidates only its source during identity checks and survives reopening', async t => {
  const h = fixture(t);
  const id = await h.preview();
  const previous = h.location();
  h.service.invalidateDraft(owner,'other');
  assert.equal(h.view().preview?.id,id);
  const release = h.hold();
  const pending = h.confirm(id);
  assert.equal(h.service.invalidateDraft(owner,'letter'),'invalidated');
  release();
  await assert.rejects(pending,/失效/);
  assert.equal(h.calls.filter(c => c.action === 'send').length,0);
  h.restart();
  assert.match(h.render(),/旧确认已失效/);
  await assert.rejects(h.service.command(owner,{op:'outgoingSave',draft,location:previous}), /变化/);
  await assert.rejects(h.preview(),/要求已变/);
  const updated = { ...draft, body:'请问周日有空吗？' };
  const replacement = await h.preview(updated);
  await h.confirm(replacement);
  assert.deepEqual(h.calls.filter(c => c.action === 'send').map(c => c.body),[updated.body]);
});

test('B02 invalidating an unsaved reply while opening review never creates a stale preview', async t => {
  const h = fixture(t);
  const release = h.hold();
  const pending = h.preview();
  h.service.invalidateDraft(owner,'letter',draft);
  release();
  await assert.rejects(pending,/失效/);
  assert.ok(h.saved()?.needsUpdate);
  assert.equal(h.view().preview,undefined);
  assert.equal(h.calls.filter(c => c.action === 'send').length,0);
});

test('P07 local status questions never authorize a provider read or a send', () => {
  assert.equal(outgoingStatusIntent('刚才那封询问信发出去了吗？'),'mail');
  assert.equal(outgoingStatusIntent('这条飞书消息发出了吗？'),'lark');
  for (const input of ['发吧','发吗？','比如「发了吗？」','发了吗？帮我重发','她说发了吗']) assert.equal(outgoingStatusIntent(input),undefined);
  for (const scope of ['个人邮箱 / 收件箱', '个人邮箱 / 已发送 / 子文件夹', '个人邮箱 / 草稿 / Sent']) assert.equal(outgoingSentScope(scope),false);
  for (const scope of ['个人邮箱 / Sent', '个人邮箱 / 已发送', '个人邮箱 / [Gmail] / Sent Mail']) assert.equal(outgoingSentScope(scope),true);
});

test('P07 Apple Mail checks sender, recipient and subject before fetching any candidate body', () => {
  const request = { action:'verify', account:'个人邮箱', mailboxes:['Sent'], identity:'acct', at:130000,
    match:{from:'me@example.invalid',to:draft.to,subject:draft.subject} };
  const read: string[] = [];
  const row = (key:string, from=request.match.from, to=request.match.to, subject=draft.subject) => ({
    dateSent:()=>new Date(request.at), toRecipients:[{address:()=>to}], ccRecipients:[], bccRecipients:[],
    sender:()=>from, subject:()=>subject, content:()=>{read.push(key);return draft.body;},
  });
  const messages = [row('wrong sender','other@example.invalid'),row('wrong target',undefined,'other@example.invalid'),
    row('other letter',undefined,undefined,'别的邮件'),row('correct')];
  const app = { running:()=>true, accounts:[{name:()=>request.account,id:()=>request.identity,enabled:()=>true,
    mailboxes:[{name:()=>'Sent',messages}]}]};
  const result = JSON.parse(runInNewContext(companionOutgoingMailScript,{
    Application:()=>app,ObjC:{import(){},bindFunction(){},unwrap:(v:string)=>v},
    $:{ NSFileHandle:{fileHandleWithStandardInput:{readDataToEndOfFile:JSON.stringify(request)}},
      NSString:{alloc:{initWithDataEncoding:(v:string)=>v}},NSAppleEventDescriptor:{descriptorWithBundleIdentifier:()=>({aeDesc:{}})},
      AEDeterminePermissionToAutomateTarget:()=>0 },
  },{timeout:1000}));
  assert.equal(result.rows.length,1);
  assert.deepEqual(read,['correct']);
});

test('P07 the original message alone can display its live restored question', () => {
  const render = (entryId:string) => renderToStaticMarkup(createElement(RecoveredQuestionContext.Provider,{
    value:{status:'ready',count:1,reload(){},decisions:[{id:'decision',token:'token',recoveryEntryId:'question',
      title:'需要多少座位？',detail:'继续原交办',state:'pending',canCheck:false,
      choices:[{id:'20',label:'二十人'}],allowSupplement:true}]},
  },createElement(RecoveredQuestion,{entryId,ownerId:owner})));
  assert.equal(render('other'),'');
  assert.match(render('question'),/需要多少座位.*二十人.*补充要求/s);
});

test('P07 typing a status question focuses the original local draft, without a model or a new approval', async t => {
  const db = new DatabaseSync(':memory:');
  const session = { id: owner, kind: 'assistant' };
  let locked = false;
  let refreshes = 0;
  const host = {
    catalog:{db, sessions:new Map([[owner,session]]), get:()=>session, has:()=>false},
    view:()=>({messages}),
  } as unknown as PiHost;
  const service = new CompanionService(host,{} as Manager,{
    owner:()=>owner, available:()=>true, locked:()=>locked, busy:()=>false,
    openOverlay:async()=>{}, shortcut(){}, login:()=>false, tray:()=>false,
    afterClear(){}, changed(){ refreshes++; }, urgent(){}, pickScope:async()=>undefined,
  });
  t.after(async()=>{await service.close(); db.close();});
  const ask=()=>service.send(owner,'request','刚才那封询问信发出去了吗？',()=>assert.fail('model dispatch'),{allowPreference:true});
  ask();
  const view=service.outgoing.view(owner);
  assert.equal(view.reviewNotice?.anchor,'letter');
  assert.match(view.reviewNotice!.text,/还未发送/);
  assert.equal(view.preview,undefined);
  assert.equal(refreshes,1);
  locked=true;
  assert.throws(ask,/变化/);
  assert.equal(refreshes,1);
});
