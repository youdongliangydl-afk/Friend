import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { CompanionEvents } from '../src/pi/companion-events';
import { createCompanionSourceReader } from '../src/pi/companion-sources';
import { conflictOpportunities } from '../src/pi/companion-conflicts';
import { opportunities } from '../src/pi/companion-opportunities';
import { personalCalendarSeparator } from '../src/pi/companion-calendar-scope';
import type { PiHost } from '../src/pi/host';

const owner = 'sample-owner';
const host = {catalog:{sessions:new Map([[owner, {kind:'assistant'}]])}} as unknown as PiHost;
const base = {host, owner, signal: new AbortController().signal, check() {}};
const scope = '评审' + personalCalendarSeparator + '个人';
const doc = 'https://test.feishu.cn/docx/Review1#Item1';
const chat = 'oc_review';

test('separate Lark pause survives a restart, scope reduction and toggling master watch', async () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db, () => 100);
  const input = {...base,kind:'lark' as const,scope:doc+'\n'+chat};
  assert.throws(() => policy.larkWatch(owner,'document',true));
  policy.source(owner,'lark',true,input.scope,true);
  const calls: string[] = [];
  let user = 'ou_fake01';
  const reader = createCompanionSourceReader({lark: async args => {
    if (args[0] === 'auth') return {appId:'test', identities:{user:{available:true,openId:user}}};
    calls.push(args[0]);
    const data = args[0] === 'im' ? {chat_id:chat, messages:[{msg_type:'text',content:'会话',create_time:Date.now()}]}
      : {document:{document_id:'Review1',content:'文档'}};
    return {ok:true,identity:'user',data};
  }});
  const binding = await reader.bindCompanionSource(input);
  const read = () => reader.readCompanionSource({...input,binding,
    pausedLark:new CompanionPolicy(db).get(owner).grants.lark.pausedLark});
  assert.deepEqual((await read()).map(x=>x.text),['文档','会话']);
  calls.length=0;
  policy.larkWatch(owner,'document',true);
  const rev = policy.revision(owner);
  policy.larkWatch(owner,'document',true);
  assert.equal(policy.revision(owner),rev);
  assert.deepEqual((await read()).map(x=>x.text),['会话']);
  assert.deepEqual(calls,['im']);
  policy.larkWatch(owner,'chat',true);
  assert.deepEqual(await read(),[]);
  assert.deepEqual(calls,['im']);
  policy.larkWatch(owner,'document',false);
  assert.deepEqual((await read()).map(x=>x.text),['文档']);
  assert.deepEqual(calls,['im','docs']);
  user='ou_another';
  await assert.rejects(read(),/身份/);
  assert.deepEqual(calls,['im','docs']);
  policy.source(owner,'lark',true,input.scope,false);
  policy.source(owner,'lark',true,input.scope,true);
  assert.deepEqual(policy.get(owner).grants.lark.pausedLark,['chat']);
  policy.source(owner,'lark',true,chat);
  assert.deepEqual(policy.get(owner).grants.lark.pausedLark,['chat']);
  assert.ok(!policy.get(owner).grants.lark.watch);
  policy.source(owner,'lark',false,'');
  assert.equal(policy.get(owner).grants.lark.pausedLark,undefined);
});

test('two bound calendars produce a single 15 minute conflict, no private event name and no stale alert', async () => {
  using db = new DatabaseSync(':memory:');
  const policy = new CompanionPolicy(db, () => 100);
  const events = new CompanionEvents(db);
  const now = Date.now();
  let person = 'life-A';
  const reader = createCompanionSourceReader({mac:async request=>{
    assert.equal(request.kind, 'calendar');
    const work = request.name==='评审';
    const start = now + (work ? 15 : 30)*60_000;
    return {ok:true,identity:work?'work-A':person,rows:[{id:'sameID',title:work?'内部评审':'私人预约',start,end:start+1_800_000}]};
  }});
  const args = {...base,kind:'calendar' as const,scope};
  const binding = await reader.bindCompanionSource(args);
  const samples = await reader.readCompanionSource({...args,binding});
  assert.deepEqual(samples.map(x=>x.scene),['work','life']);
  policy.source(owner,'calendar',true,scope,true);
  const prefs = {...policy.get(owner),proactive:true};
  const conflicts = conflictOpportunities(samples,prefs,now);
  assert.equal(conflicts.length,1);
  assert.match(conflicts[0].notice.text,/重叠 15 分钟/);
  const choices = opportunities(prefs,samples,[],now);
  assert.equal(choices.length,2);
  assert.doesNotMatch(JSON.stringify([conflicts,choices]),/内部评审|私人预约/);
  events.recordConflicts(owner,conflicts,prefs,now);
  assert.equal(events.list(owner,prefs).length,1);
  policy.source(owner,'calendar',true,'评审',true);
  assert.equal(events.list(owner,policy.get(owner)).length,0);
  person='life-B';
  await assert.rejects(reader.readCompanionSource({...args,binding}),/身份/);
  for(const bad of ['评审'+personalCalendarSeparator+'评审',scope+personalCalendarSeparator+'第三份','单份\n越界'])
    await assert.rejects(reader.bindCompanionSource({...args,scope:bad}),/日历读取范围/);
});

test('do not release a partial pair when one calendar becomes inaccessible or changes during the read',async()=>{
  let fail=false;
  let change=false;
  const args={...base,kind:'calendar' as const,scope};
  const reader=createCompanionSourceReader({mac:async request=>{
    assert.equal(request.kind,'calendar');
    if (request.name==='个人' && request.expected) {
      if (fail) return {ok:false,code:'permission'};
      change=true;
    }
    return {ok:true,identity:request.name+(change&&request.name==='评审'?'-new':''),rows:[]};
  }});
  const binding=await reader.bindCompanionSource(args);
  fail=true;
  await assert.rejects(reader.readCompanionSource({...args,binding}),/日历读取权限/);
  fail=false;
  await assert.rejects(reader.readCompanionSource({...args,binding}),/日历/);
});
