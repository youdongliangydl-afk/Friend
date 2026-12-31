import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { MeetingInput, WatchCommand, WatchTarget } from '../src/pi/companion-contract';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { meetingClock, meetingTime, previewMeeting } from '../src/pi/companion-meeting';
import { CompanionPolicy } from '../src/pi/companion-policy';
import { Preparations } from '../src/pi/companion-preparations';
import { CompanionScheduler } from '../src/pi/companion-scheduler';
import { companionLarkAccount, readCompanionLark, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { readCompanionMac } from '../src/pi/companion-sources-mac';
import { CompanionWatches } from '../src/pi/companion-watches';

const owner='owner',day='2027-01-02',start=new Date('2027-01-01T10:00:00').getTime();
const chat='oc_room',other='oc_host',mail='个人 / Inbox';
const room='ou_room',host='ou_host';
const parties=[
  {name:'林岚',role:'场地',quote:'14:00 至 16:00 有空'},
  {name:'周宁',role:'领读',quote:'14:30 至 16:30 可以'},
  {name:'陈禾',role:'签到',quote:'14:00 至 17:00 都在'},
];
const manual:MeetingInput={day,duration:120,parties};
const target=(object:string):WatchTarget=>({kind:object===mail?'mail':'lark',object,filter:'读书会'});
const create=(meeting:MeetingInput):Extract<WatchCommand,{op:'watchCreate'}>=>({
  op:'watchCreate',title:'周六读书会',anchor:'same_matter',deadline:start+86_400_000,meeting,
  targets:meeting.parties.flatMap(p=>p.target?[p.target]:[]),
});
const auto:MeetingInput={...manual,parties:[
  {...parties[0],quote:undefined,target:target(chat),sender:room},
  {...parties[1],quote:undefined,target:target(other),sender:host},
  parties[2],
]};

async function fixture(t:TestContext) {
  const db=new DatabaseSync(':memory:');
  const state={now:start,online:true,route:'model',actor:'account',failed:'',mode:'p2p',
    messages:[] as Record<string,unknown>[],mail:[] as Record<string,unknown>[],hook:()=>{}};
  const reads:string[]=[],now=()=>state.now;
  const profile={id:'model',identity:'b'.repeat(64),label:'controlled',active:true};
  const goals=new CompanionGoals(db,now),preparations=new Preparations(db,now);
  const policy=new CompanionPolicy(db,now),events=new CompanionEvents(db);
  const scope=chat+'\n'+other;
  const cli:CompanionLarkCli=async args=>{
    if (args[0]==='auth') return {identities:{user:{available:true,openId:'ou_self'}},appId:state.actor};
    assert.deepEqual(args.slice(0,2),['im','+chat-messages-list']);
    const id=args[args.indexOf('--chat-id')+1];
    state.hook();
    return {ok:id!==state.failed,identity:'user',data:{chat_id:id,chat_mode:state.mode,
      messages:state.messages.filter(m=>m.chat_id===id)}};
  };
  const account=await companionLarkAccount(cli,new AbortController().signal,()=>{});
  const enable=(kind:'lark'|'mail'='lark')=>{
    policy.update(owner,{proactive:true,monthlyLimit:500_000});
    policy.model(owner,profile.identity,['apps','chat']);
    policy.source(owner,kind,true,kind==='lark'?scope:mail,true);
    events.setBinding(owner,kind,kind==='lark'?account:'mail-test');
  };
  const message=(id:string,text:string,object=chat,sender=room,at=now())=>({
    chat_id:object,message_id:'om_'+id,msg_type:'text',sender:{open_id:sender,name:'任意展示名',sender_type:'user'},
    create_time:at,content:text,
  });
  const receive=()=>{
    state.now+=100;
    state.messages=[message('one','读书会，14:00 至 16:00 有空'),
      message('two','读书会：14:30 至 16:30 可以',other,host)];
  };
  const access={
    profile:()=>profile,route:()=>state.route,locked:()=>false,online:()=>state.online,
    prefs:(o:string)=>policy.get(o),binding:(o:string,k:WatchTarget['kind'])=>events.binding(o,k),
    valid:()=>true,available:()=>500_000,
  };
  const watches=new CompanionWatches(db,access,now);
  const scheduler=new CompanionScheduler({
    watches,policy,goals,events,preparations,now,profile:()=>profile,current:o=>o===owner,online:()=>state.online,
    atomic:fn=>fn(),changed(){},urgent(){assert.fail('no system notifications');},interests:()=>[],
    read:async(o,kind,guard,objects)=>{
      assert.equal(o,owner);
      assert.equal(objects?.length,1);reads.push(objects![0]);
      if (kind==='mail') return readCompanionMac('mail',mail,'mail-test',
        async()=>({ok:true,identity:'mail-test',rows:state.mail}),guard.signal,guard.check);
      assert.equal(kind,'lark');
      return readCompanionLark(scope,account,cli,guard.signal,guard.check,undefined,[],objects);
    },
    work:async()=>assert.fail('no model work for meeting data'),clean:()=>true,
  });
  const view=()=>watches.list(owner)[0];
  const anchor=()=>'meeting:'+view().id;
  const act=(action:Extract<WatchCommand,{op:'watchUpdate'}>['action'],party=0,quote?:string)=>{
    const item=view();
    const value=watches.act(owner,{op:'watchUpdate',id:item.id,version:item.version,action,
      partyId:item.meeting!.parties[party]?.id,quote});
    scheduler.watchChanged(owner,item.id,false);
    return value;
  };
  const scan=async()=>{scheduler.tick(owner,false,new Set([view().id]));await scheduler.settled();};
  const live=async()=>{
    enable();watches.act(owner,create(auto));receive();await scan();
    assert.equal(view().meeting?.status,'conflict');
  };
  t.after(async()=>{await scheduler.close();db.close();});
  return {watches,scheduler,state,policy,reads,enable,message,receive,view,act,anchor,scan,live,
    restored:()=>new CompanionWatches(db,access,now).list(owner)[0]};
}

test('手贴只读预览与落库使用相同的单日区间交集，唯一冲突只询问一人，不泄露他人私聊',async t=>{
  const f=await fixture(t);
  const once=previewMeeting(manual,start);
  assert.equal(once.status,'conflict');
  assert.deepEqual([once.start,once.end,once.gap],[870,990,30]);
  assert.equal(once.askId,once.parties[0].id);
  assert.equal(once.deliverable,undefined);
  assert.equal(meetingClock(once.end!),'16:30');
  assert.match(once.body!,/林岚.*14:30.*16:30.*吗/);
  assert.doesNotMatch(once.body!,/陈禾|周宁|领读|签到|都在|预订/);
  assert.throws(()=>previewMeeting(auto,start));
  assert.deepEqual(f.watches.list(owner),[]);
  const item=f.watches.act(owner,create(manual));
  assert.equal(f.watches.act(owner,create(manual)).id,item.id);
  assert.throws(()=>f.watches.act(owner,create({...manual,duration:110})));
  assert.deepEqual(f.watches.active(owner),[]);
  assert.deepEqual(f.watches.list('different'),[]);
  assert.equal(f.watches.inquiry('different',f.anchor()),undefined);
  assert.ok(f.watches.inquiry(owner,f.anchor())?.canAsk);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  f.state.now++;
  const next=f.act('reply',0,'周六 14:30 至 16:30 也有空，18:00 前告诉我就好。');
  assert.equal(next.id,item.id);assert.equal(next.meeting?.status,'aligned');
  assert.equal(next.meeting?.body,undefined);assert.equal(next.meeting?.askId,undefined);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.canAsk,false);
  assert.deepEqual(f.restored(),f.view());
  assert.equal(f.watches.list(owner).length,1);
  assert.throws(()=>f.watches.act(owner,{op:'watchUpdate',action:'reply',id:item.id,version:item.version,
    partyId:item.meeting!.parties[0].id,quote:'过时提交'}));
  assert.deepEqual(f.reads,[]);
});

test('问题、跨日、否定、无关日期、多个时段和多个冲突不推定可约',()=>{
  for (const quote of ['明天 14:00-16:00 可以吗？','14:00-16:00 不方便','14:00-16:00 待确认',
    '周五 14:00-16:00 有空','下周六 14:00-16:00 有空','2027-01-03 14:00-16:00 可以',
    '00:30-01:30 或者 16:00-18:00','23:00-01:00 有空','25:00-26:00 有空',
    '14:30-24:30 有空','14:30-16:00 已取消','今天14:30-18:30有空','只有18:00截止','有空，尚不确定时间',
    '开会14:00到16:00不行','上次14:00到16:00，改为17:00','上次14:00到16:00可以','上周14:00到16:00可以',
    '上次有空。14:00-16:00待安排','14:00-16:00 有空，18:00 前回复，否则不行','下午 2:00-4:00 有空',
    '14:00-16:00 可能有空','14:00-16:00有空，改为下周','15:14:00-16:00有空','14:00-16:00+0800 有空']) {
    assert.equal(meetingTime(quote,day,start),undefined,quote);
    const view=previewMeeting({...manual,parties:[{...parties[0],quote},parties[1]]},start);
    assert.equal(view.status,'pending',quote);assert.equal(view.body,undefined);
  }
  for (const quote of ['14:00-16:00','周六14:00到16:00有空','明天 14:00—16:00 可以','读书会：14:00 至 16:00 有空']) {
    assert.deepEqual(meetingTime(quote,day,start),{start:840,end:960},quote);
  }
  const more=previewMeeting({...manual,parties:[parties[0],parties[1],{...parties[2],quote:'14:00-16:15'}]},start);
  assert.equal(more.status,'conflict');assert.equal(more.askId,undefined);
  assert.throws(()=>previewMeeting({...manual,day:'2027-02-29'},start));
  assert.throws(()=>previewMeeting({...manual,duration:0},start));
  assert.throws(()=>previewMeeting({...manual,parties:[parties[0],parties[0]]},start));
});

test('自动跟进仅授权对象、特定作者和事项关键词，来源及时间不可由输入伪造',async t=>{
  const f=await fixture(t);
  const cmd=create(auto);
  assert.throws(()=>f.watches.act(owner,cmd));
  f.enable();
  assert.throws(()=>f.watches.act(owner,{...cmd,targets:[target(other)]}));
  for (const patch of [{sender:'林岚'},{target:{...target(chat),filter:''}},{target:target('oc_deny')},
    {target:target(chat),sender:undefined},{target:target(other),sender:host}]) {
    assert.throws(()=>f.watches.act(owner,create({...auto,parties:[{...auto.parties[0],...patch},...auto.parties.slice(1)]})));
  }
  f.watches.act(owner,cmd);
  f.state.now+=1000;
  f.state.messages=[f.message('old','读书会 14:00-16:00 有空',chat,room,start-1),
    f.message('future','读书会 14:00-16:00 有空',chat,room,f.state.now+100),
    f.message('other','唱歌 14:00-16:00 有空'),
    f.message('self','读书会 14:00-16:00 有空',chat,'ou_self'),
    f.message('wrong','读书会 14:00-16:00 有空',chat,host),
    f.message('untrusted','读书会欢迎你。聚餐 14:00-16:00 有空'),
    {...f.message('fake','14:00 至 16:00 有空'),sender:{open_id:room,name:'读书会'}},
    {...f.message('bot','读书会 14:00-16:00 有空'),sender:{sender_type:'app',open_id:room}}];
  await f.scan();
  assert.equal(f.view().version,1);
  assert.equal(f.view().meeting?.parties[0].reply,undefined);
  assert.deepEqual(f.reads,[chat,other]);
  f.receive();await f.scan();
  const item=f.view();
  assert.equal(item.meeting?.parties[0].reply?.source,'lark');
  assert.equal(item.meeting?.parties[0].reply?.quote,'读书会，14:00 至 16:00 有空');
  assert.ok(item.meeting?.deliverable);
  const prompt=f.watches.inquiry(owner,f.anchor())!;
  assert.equal(prompt.target?.to,chat);assert.equal(prompt.target?.direct,true);
  assert.ok(prompt.privateQuotes.some(q=>q.includes('14:30')));
  assert.ok(prompt.privateTerms.includes('陈禾'));
  assert.equal(prompt.at,item.created);assert.equal(prompt.revision,String(item.version));
  f.state.now++;
  f.state.messages.unshift(f.message('noise','读书会餐点已经备好。'));
  await f.scan();
  assert.equal(f.view().version,item.version);assert.equal(f.view().updated,item.updated);
  f.state.now++;
  f.state.messages.unshift(f.message('other-day','下周六读书会 14:00 至 17:00 有空。'));
  await f.scan();
  assert.equal(f.view().version,item.version);
  f.state.now++;
  f.state.messages.unshift(f.message('repeat','读书会，14:00 至 16:00 有空'));
  await f.scan();
  assert.equal(f.view().version,item.version);
  await f.scheduler.refreshMeeting(owner,f.anchor());
  assert.equal(f.view().version,item.version);
  f.state.now++;
  f.state.messages.unshift(f.message('new','读书会，14:30 至 16:30 也有空。'));
  await f.scheduler.refreshMeeting(owner,f.anchor());
  assert.equal(f.view().meeting?.status,'aligned');assert.equal(f.view().id,item.id);
  assert.equal(f.view().version,item.version+1);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.canAsk,false);
  await assert.rejects(f.scheduler.refreshMeeting(owner,f.anchor()));
  assert.equal(f.view().meeting?.body,undefined);
});

test('单聊证明、来源不可用与恢复、原确认失效，时钟刷新不制造新进展',async t=>{
  const f=await fixture(t);
  f.state.mode='group';await f.live();
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  f.state.mode='p2p';await f.scan();
  assert.ok(f.view().meeting?.deliverable);
  const item=f.view();
  f.state.failed=other;
  await assert.rejects(f.scheduler.refreshMeeting(owner,f.anchor()));
  assert.equal(f.view().meeting?.status,'pending');
  assert.equal(f.view().meeting?.parties[1].unavailable,true);
  assert.equal(f.view().meeting?.parties[0].reply?.key,item.meeting?.parties[0].reply?.key);
  f.state.failed='';await f.scan();
  assert.ok(f.view().meeting?.deliverable);
  assert.notEqual(f.view().version,item.version);
  f.state.actor='new-account';
  await assert.rejects(f.scheduler.refreshMeeting(owner,f.anchor()));
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
});

test('手贴和自动混用只给本轮有真实来源证据的冲突方发送资格，粘贴新原话不能沿用旧地址',async t=>{
  const f=await fixture(t);f.enable();
  f.watches.act(owner,create({...manual,parties:[
    {...parties[0],target:target(chat),sender:room},parties[1],parties[2],
  ]}));
  const first=f.view();
  assert.equal(first.meeting?.status,'conflict');
  assert.equal(first.meeting?.parties[0].reply?.source,'manual');
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  await assert.rejects(f.scheduler.refreshMeeting(owner,f.anchor()));
  f.receive();await f.scan();
  assert.deepEqual(f.reads,[chat]);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target?.to,chat);
  assert.equal(f.view().meeting?.parties[1].reply?.source,'manual');
  const live=f.view();
  f.state.now++;
  const pasted=f.act('reply',0,'读书会，14:00 至 16:00 有空');
  assert.equal(pasted.meeting?.parties[0].reply?.source,'manual');
  assert.notEqual(pasted.version,live.version);
  assert.equal(pasted.meeting?.deliverable,undefined);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  await f.scan();
  assert.equal(f.view().version,pasted.version);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  f.state.now++;
  f.state.messages.unshift(f.message('new','读书会 14:00 至 15:30 有空'));
  await f.scan();assert.equal(f.watches.inquiry(owner,f.anchor())?.target?.to,chat);
  f.state.now++;
  f.state.messages.unshift(f.message('cancel','读书会 14:00 至 16:00 不行了'));
  await f.scheduler.refreshMeeting(owner,f.anchor());
  assert.equal(f.view().meeting?.status,'pending');
  assert.equal(f.watches.inquiry(owner,f.anchor())?.canAsk,false);
});

test('撤回一个人的跟进只影响该路。恢复手贴不恢复来源，停止后不退回普通资料扫描',async t=>{
  const f=await fixture(t);await f.live();
  const before=f.view();
  f.act('revoke',0);
  assert.equal(f.view().meeting?.parties[0].revoked,true);
  assert.equal(f.view().meeting?.parties[0].reply,undefined);
  assert.deepEqual(f.view().meeting?.parties[1],before.meeting!.parties[1]);
  assert.equal(f.view().meeting?.status,'pending');
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target,undefined);
  f.reads.length=0;
  await f.scan();assert.deepEqual(f.reads,[other]);
  const manual=f.act('reply',0,'14:00-16:00 有空');
  assert.equal(manual.meeting?.status,'conflict');
  assert.equal(manual.meeting?.deliverable,undefined);
  assert.equal(manual.meeting?.parties[0].target,undefined);
  assert.throws(()=>f.act('change'));
  f.act('stop');f.reads.length=0;
  f.scheduler.tick(owner,true);await f.scheduler.settled();
  assert.deepEqual(f.reads,[]);
  assert.equal(f.view().state,'stopped');
  assert.throws(()=>f.act('reply',0,'14:30至17:00有空'));
});

test('设置收窄会话只撤回对应联系人，重开来源不恢复原授权',async t=>{
  const f=await fixture(t);await f.live();
  const scope=f.policy.get(owner).grants.lark.scope;
  f.policy.watchObjects(owner,'lark',scope,[other]);
  assert.equal(f.watches.inquiry(owner,f.anchor())?.canAsk,false);
  f.watches.reconcile(owner);
  assert.equal(f.view().meeting?.parties[0].revoked,true);
  assert.equal(f.view().meeting?.parties[1].reply?.source,'lark');
  f.reads.length=0;
  await f.scan();assert.deepEqual(f.reads,[other]);
  f.policy.source(owner,'lark',false,'');
  f.watches.reconcile(owner);
  f.policy.source(owner,'lark',true,scope,true);
  f.watches.reconcile(owner);
  assert.deepEqual(f.view().targets,[]);
  assert.equal(f.view().meeting?.status,'pending');
  assert.equal(f.view().meeting?.parties[2].reply?.source,'manual');
});

test('邮件按结构化发件人和主题分别核对，共享同一邮箱只读一次，排除正文伪造、转发链',async t=>{
  const f=await fixture(t);f.enable('mail');
  const inbox=target(mail);
  const address='lin@example.test';
  const cmd=create({...manual,parties:[
    {...parties[0],target:inbox,sender:address,quote:undefined},
    {...parties[1],target:inbox,sender:'zhou@example.test',quote:undefined},
    parties[2],
  ]});
  f.watches.act(owner,cmd);f.state.now+=500;
  const sample={id:'one',sender:'林岚 <lin@example.test>',title:'读书会',at:f.state.now,text:'14:00至16:00有空'};
  f.state.mail=[{...sample,id:'two',sender:'zhou@example.test',text:'14:30至16:30可以'},
    {...sample,id:'bad',sender:'lin@example.test <fake@example.test>'},
    {...sample,id:'ambiguous',sender:'lin@example.test,other@example.test'},
    {...sample,id:'wrong',sender:'fake@example.test',text:'发件人 · lin@example.test\n14:30至16:30可以'},
    {...sample,id:'body',title:'聚餐',text:'读书会 14:00-16:00有空'},
    {...sample,id:'other-day',title:'周日读书会',text:'14:00-16:00有空'},
    {...sample,id:'quoted',text:'收到\n> 14:00-16:00有空'},
    {...sample,id:'fwd',title:'Fwd: 读书会'}];
  await f.scan();
  assert.deepEqual(f.reads,[mail]);assert.equal(f.view().meeting?.parties[0].reply,undefined);
  f.state.mail.unshift(sample);await f.scan();
  assert.equal(f.view().meeting?.status,'conflict');
  assert.equal(f.watches.inquiry(owner,f.anchor())?.target?.to,address);
  f.state.now++;
  f.state.mail.unshift({...sample,id:'new',at:f.state.now,text:'14:30 至 16:30 可以\nOn Friday you wrote:\n> 14:00至16:00有空'});
  await f.scheduler.refreshMeeting(owner,f.anchor());
  assert.equal(f.view().meeting?.status,'aligned');
  assert.equal(f.view().meeting?.parties[0].reply?.quote,'14:30 至 16:30 可以');
});

for (const action of ['pause','handled','stop','expired','revoke'] as const) {
  test('确认前在途 '+action+' 不接纳迟到回信，旧询问无效',async t=>{
    const f=await fixture(t);await f.live();
    const version=f.view().version;
    f.state.now+=100;
    f.state.messages.unshift(f.message('late','读书会 14:30-16:30 有空'));
    f.state.hook=()=>{
      f.state.hook=()=>{};
      if (action==='expired') f.state.now=f.view().deadline;
      else f.act(action);
    };
    await assert.rejects(f.scheduler.refreshMeeting(owner,f.anchor()));
    f.watches.reconcile(owner);
    const item=f.view();
    assert.equal(item.version,version+1);
    assert.equal(item.state,action==='revoke'?'active':action==='pause'?'paused':action==='stop'?'stopped':action);
    assert.notEqual(item.meeting?.status,'aligned');
    assert.equal(f.watches.inquiry(owner,f.anchor())?.canAsk,false);
    if (action==='pause') {
      assert.throws(()=>f.act('reply',0,'14:00 至 17:00 有空'));
      f.act('resume');await f.scan();
      assert.equal(f.view().meeting?.status,'aligned');
    } else if (action!=='revoke') {
      assert.throws(()=>f.act('resume'));
      assert.throws(()=>f.act('reply',0,'14:00 至 17:00 有空'));
    }
  });
}
