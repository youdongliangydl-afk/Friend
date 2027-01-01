import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CompanionService } from '../src/pi/companion-service';
import { modelIdentity } from '../src/pi/companion-policy';
import { voiceReplyScope, voiceWatch } from '../src/pi/companion-voice-watch';
import { outgoingDraftTurn } from '../src/pi/companion-outgoing-dialogue';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import { delegatedMeetingScope, meetingDraft } from '../src/pi/renderer/personal-meeting-draft';
import { suggestedWatchTargets } from '../src/pi/renderer/personal-watch';
import type { Settings } from '../src/pi/shared';
import type { VoiceDispatch } from '../src/pi/voice-intent';

const now = +new Date(2028,0,4,11);
const next = '2028-01-05T18:30';
const id = ()=>'voice-'+randomUUID();

// Simulated tool results at the trusted host boundary. No phrase recognizer,
// microphone, external account or live model participates in these tests.
function fixture(t:TestContext) {
  t.mock.method(Date,'now',()=>now);
  const root=mkdtempSync(join(tmpdir(),'friend-voice-companion-'));
  const profile={id:'test',baseUrl:'https://example.invalid/v1',model:'synthetic',active:true,locked:false};
  const settings:Settings={profiles:[profile],defaultMode:'followUp',permission:'ask',webProvider:'none',webConfigured:false};
  const host=new PiHost(root,'',{get:()=>settings,model:()=>({...profile,modelProfileId:profile.id,apiKey:'fixture'}),
    web:()=>({provider:'duckduckgo'})},()=>{});
  const owner=host.create({kind:'assistant',profileId:profile.id}).id;
  const manager=new Manager(host,new PiSchedule(host.catalog.db));
  let locked=false;
  const service=new CompanionService(host,manager,{
    owner:()=>owner,available:()=>true,locked:()=>locked,busy:()=>false,openOverlay:async()=>{},
    shortcut(){},login:()=>false,tray:()=>false,afterClear(){},changed(){},urgent(){},pickScope:async()=>undefined,
    currentPersonalCall:()=>locked?undefined:'test-call',
  });
  t.after(async()=>{
    await service.close();manager.close();await host.close();
    rmSync(root,{recursive:true,force:true});
  });
  const identity=modelIdentity(host,profile.id);
  service.policy.model(owner,identity,['chat','apps']);
  const turn=(text:string,intent?:VoiceDispatch,valid=()=>true)=>service.actionTurn(owner,text,id(),valid,undefined,true,undefined,intent);
  return {service,owner,identity,turn,lock:()=>{locked=true;},view:()=>service.command({owner,command:{op:'view'}})};
}

test('037 active speech never dispatches a keyboard shortcut, even with the original literal trigger',async t=>{
  const {service,owner,turn,view,lock}=fixture(t);
  const text='帮我盯着青禾报名表，超过 10 人就提醒我，跟进到明天下午五点。';
  await assert.rejects(turn(text));
  assert.equal(await turn(text,{kind:'query'}),undefined);
  assert.equal(await turn(text,{kind:'task',route:'agent'}),undefined);
  assert.equal((await view()).pendingWatch,undefined);
  const matter={kind:'task',route:'matter',args:{action:'pause'}} as const;
  assert.match(await turn('这整桩先搁一搁',matter)??'',/选中/);
  await assert.rejects(turn(text,{...matter,args:{action:'pause',target:'any-id'}}));
  await assert.rejects(turn(text,matter,()=>false));
  assert.match(await service.actionTurn(owner,text,id(),()=>true)??'',/超过/);
  assert.equal((await view()).pendingWatch?.condition?.threshold,10);
  lock();
  await assert.rejects(turn(text,matter));
  assert.deepEqual(service.voiceContext(owner),[]);
});

test('037 spoken send cannot cancel an existing draft or set a preference by matching the transcript',t=>{
  const {service,owner}=fixture(t);
  const cancel=t.mock.method(service,'cancelOutgoingReview');
  const drafted=t.mock.method(service.outgoing,'noteDialogueTurn');
  const legacy='帮我写一封邮件给小林。';
  assert.ok(outgoingDraftTurn(legacy));
  const seen:string[]=[];
  for(const text of [legacy,'取消发送','以后叫我林一']) {
    service.send(owner,id(),text,()=>seen.push(text),{voice:true,allowPreference:true});
  }
  assert.deepEqual(seen,[legacy,'取消发送','以后叫我林一']);
  assert.equal(cancel.mock.callCount(),0);
  assert.equal(drafted.mock.callCount(),0);
  service.send(owner,id(),legacy,()=>{});
  assert.equal(cancel.mock.callCount(),1);
});

test('037 interpreting a compound note never promotes a nested draft to a direct delivery',async t=>{
  const {service,turn}=fixture(t);
  const run=t.mock.method(service.outgoing,'voiceTurn');
  const text='记下来之后，给林一留一条飞书草稿。';
  const draft={op:'draft',channel:'lark',recipient:'林一'};
  await assert.rejects(turn(text,{kind:'task',route:'desktop',args:{operation:'note',draft:{...draft,op:'direct'}}}));
  assert.equal(run.mock.callCount(),0);
  assert.equal(await turn(text,{kind:'task',route:'desktop',args:{operation:'note',draft}}),undefined);
  assert.equal(run.mock.callCount(),1);
  assert.equal(run.mock.calls[0].arguments[4],draft);
});

test('037 structured proposal, same-anchor correction, explicit source and privacy boundaries',async t=>{
  const {service,owner,turn,view,identity}=fixture(t);
  const text='我只要看邮件那句是别人的话，眼下有进展再叫我。';
  await turn(text,{kind:'task',route:'watch',args:{action:'track',source:'files',topic:'北区',askCondition:true}});
  const first=(await view()).pendingWatch!;
  assert.ok(first.askCondition);
  assert.deepEqual(suggestedWatchTargets([{kind:'files',object:'a'},{kind:'mail',object:'b'}],text,first.voice),
    [{kind:'files',object:'a',filter:'北区'}]);
  await turn('第二天傍晚六点半收工，三十个起。',{kind:'task',route:'watch',
    args:{action:'supplement',deadline:next,operator:'atLeast',threshold:30}});
  const follow=(await view()).pendingWatch!;
  assert.equal(follow.anchor,first.anchor);
  assert.equal(follow.deadline,Date.parse(next));
  assert.deepEqual(follow.condition,{kind:'attendeeCount',operator:'atLeast',threshold:30});
  assert.equal(follow.askCondition,undefined);
  assert.deepEqual((await view()).watches,[]);
  const context=service.voiceContext(owner);
  assert.match(context.join(''),/北区/);
  assert.ok(!context.join('').includes(first.anchor));
  assert.ok(!context.join('').includes(owner));
  service.policy.model(owner,identity,['chat']);
  assert.deepEqual(service.voiceContext(owner),[]);
  await assert.rejects(turn('按原来办',{kind:'task',route:'watch',args:{action:'supplement',targets:['arbitrary']}}));
  assert.equal((await view()).pendingWatch?.anchor,first.anchor);
});

test('037 spoken meeting uses complete structured people and timing, never reparses a title or guessed grant',()=>{
  const parties=[{name:'林一',role:'主持'},{name:'白禾',role:'记录'}];
  const contacts=parties.map(({name},i)=>({name,label:name,direct:true,sender:'ou_'+i,
    target:{kind:'lark' as const,object:'oc_'+i}}));
  const objects=contacts.map(c=>c.target);
  const ask=voiceWatch('owner','两个人林一、白禾，时间凑一下。',{action:'meeting',parties,day:'2028-01-06',subject:'冬游'},undefined,now);
  const ready=voiceWatch('owner','一个半钟头，明晚收齐。',{action:'supplement',duration:90,deadline:next},ask,now);
  assert.deepEqual(meetingDraft(ready),{day:'2028-01-06',duration:90,deadline:Date.parse(next),subject:'冬游',count:2,parties});
  assert.equal(delegatedMeetingScope(ready,contacts,objects,now),undefined);
  const delegated=voiceWatch('owner','用飞书单聊',{action:'supplement',useLark:true},ready,now);
  assert.equal(delegatedMeetingScope(delegated,contacts,objects,now)?.targets.length,2);
  assert.equal(delegatedMeetingScope(delegated,contacts.slice(1),objects,now),undefined);
  assert.equal(delegatedMeetingScope(delegated,[...contacts,contacts[0]],objects,now),undefined);
  assert.equal(delegatedMeetingScope(delegated,contacts.map(c=>({...c,direct:false})),objects,now),undefined);
  const replacement={action:'supplement',parties:[parties[0],{name:'小陶',role:'记录'}]};
  assert.throws(()=>voiceWatch('owner','还是那两个人。',replacement,delegated,now));
  assert.equal(voiceWatch('owner','白禾换作小陶。',replacement,delegated,now).voice?.useLark,undefined);
  const amended=voiceWatch('owner','白禾换作小陶，不用飞书。',{action:'supplement',useLark:false,
    parties:[parties[0],{name:'小陶',role:'记录'}]},delegated,now);
  assert.deepEqual(meetingDraft(amended).parties.map(p=>p.name),['林一','小陶']);
  assert.equal(amended.voice?.useLark,false);
  assert.equal(amended.anchor,ask.anchor);
});

test('037 invalid source, people, dates or guessed IDs cannot change a watch',()=>{
  for (const args of [
    {action:'track',source:'work'},{action:'meeting',day:'2028-02-31'},{action:'meeting',duration:-1},
    {action:'meeting',day:'2028-01-04',deadline:next},{action:'meeting',parties:[{name:'小林',sender:'ou_bad'}]},
    {action:'track',threshold:20},{action:'track',threshold:-1,operator:'above'},{action:'track',source:'lark',object:'fake'},
    {action:'supplement',duration:55},{action:'track',deadline:'2028-01-01T12:30'},
  ])assert.throws(()=>voiceWatch('owner','留意这件事',args,undefined,now));
  assert.throws(()=>voiceReplyScope({action:'reply',deadline:next},now));
  assert.throws(()=>voiceReplyScope({action:'reply',reference:null,receiptId:'forged'},now));
  assert.deepEqual(voiceReplyScope({action:'reply',reference:null,deadline:next},now),{reference:null,deadline:Date.parse(next)});
});

test('037 waiting for a model cannot transfer a decision to a new proposal, card, permission or account',async t=>{
  const {service,owner,turn,view,identity,lock}=fixture(t);
  await view();
  const current=()=>service.voiceContextCurrent(owner);
  const first=current();
  assert.ok(first());
  await turn('人数到了叫我',{kind:'task',route:'watch',args:{action:'track',askCondition:true}});
  assert.equal(first(),false);
  const pending=current();
  assert.ok(pending());
  await turn('三十二以上',{kind:'task',route:'watch',args:{action:'supplement',threshold:32,operator:'atLeast'}});
  assert.equal(pending(),false);
  let card='a';
  t.mock.method(service.outgoing,'voiceScope',()=>card);
  const bound=current();
  assert.ok(bound());
  card='b';
  assert.equal(bound(),false);
  const beforeRevoke=current();
  service.policy.model(owner,identity,['chat']);
  assert.equal(beforeRevoke(),false);
  assert.equal(service.voiceContextCurrent('other')(),false);
  const beforeLock=current();
  lock();
  assert.equal(beforeLock(),false);
});

test('037 a pinned invitation contributes only its own schedule, never another card or a stale revision',async t=>{
  const {service,owner,turn,view}=fixture(t);
  const create=(recipient:string)=>turn('替我和'+recipient+'定好约见时间',{kind:'task',route:'invitation',
    args:{op:'create',day:'2028-01-07',recipient,activity:'看展',mail:true,calendar:true,leadMinutes:30,omitCode:true}});
  await create('林一');
  const first=(await view()).invitations![0];
  const before=service.voiceContextCurrent(owner);
  const beforeInvite=service.invitations.voiceScope(owner);
  assert.ok(beforeInvite && before());
  await create('陶安');
  assert.equal(before(),false);
  assert.notEqual(beforeInvite,service.invitations.voiceScope(owner));
  const pinned={id:first.id,version:first.version};
  const context=service.voiceContext(owner,pinned);
  assert.equal(context.length,1);
  assert.match(context[0],/2028-01-07/);
  assert.ok(!context[0].includes(first.id));
  assert.doesNotMatch(context[0],/陶安|林一|ou_|oc_/);
  const invalid={...pinned,version:first.version+1};
  assert.deepEqual(service.voiceContext(owner,invalid),[]);
  assert.equal(service.voiceContextCurrent(owner,invalid)(),false);
  const active=service.voiceContextCurrent(owner,pinned);
  assert.ok(active());
  await service.actionTurn(owner,'南门见',id(),()=>true,undefined,true,pinned,
    {kind:'task',route:'invitation',args:{op:'update',location:'南门'}});
  assert.equal(active(),false);
});

test('037 an old view cannot confirm a previous spoken time or recreate a dismissed proposal',async t=>{
  const {service,owner,turn,view}=fixture(t);
  const parties=[{name:'林一',role:'主持',quote:'14:00 到 16:00 有空'},{name:'李凡',role:'财务',quote:'15:00 到 17:00 有空'}];
  const day='2028-01-06';
  await turn('林一、李凡的时间核对一下',{kind:'task',route:'watch',args:{action:'meeting',
    subject:'资料整理',day,duration:30,useLark:false,deadline:next,parties:parties.map(({name,role})=>({name,role}))}});
  const before=(await view()).pendingWatch!;
  const create=(proposalVersion:number|undefined,duration:number)=>service.command({owner,command:{
    op:'watchCreate',anchor:before.anchor,title:'资料整理',proposalVersion,meeting:{day,duration,parties},targets:[],deadline:Date.parse(next),
  }});
  await turn('改成一刻钟。',{kind:'task',route:'watch',args:{action:'supplement',duration:15}});
  const after=(await view()).pendingWatch!;
  assert.ok(after.voice?.version);
  assert.notEqual(before.voice?.version,after.voice.version);
  assert.equal(before.anchor,after.anchor);
  await assert.rejects(create(before.voice?.version,30),/已变化/);
  assert.deepEqual((await view()).watches,[]);
  await service.command({owner,command:{op:'dismissWatchProposal',anchor:after.anchor}});
  await assert.rejects(create(after.voice.version,15),/已变化/);
  assert.deepEqual((await view()).watches,[]);
});
