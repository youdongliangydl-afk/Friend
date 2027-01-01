import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { remainingTokens } from '../src/pi/companion-budget';
import type { CompanionCommand, MatterWatch, ProfileOption, WatchCommand } from '../src/pi/companion-contract';
import { CompanionEvents } from '../src/pi/companion-events';
import { CompanionGoals } from '../src/pi/companion-goals';
import { CompanionPolicy, modelIdentity } from '../src/pi/companion-policy';
import { Preparations } from '../src/pi/companion-preparations';
import { CompanionScheduler } from '../src/pi/companion-scheduler';
import { CompanionService } from '../src/pi/companion-service';
import { companionLarkAccount, readCompanionLark, type CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { CompanionWatches } from '../src/pi/companion-watches';
import type { PrivateWorkInput, PrivateWorkResult } from '../src/pi/companion-work';
import { PiHost } from '../src/pi/host';
import { Manager } from '../src/pi/manager';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

const owner='fixture-watch';
const start=new Date(2027,0,4,11).getTime();
const url='https://example.feishu.cn/docx/DocExample';
const chat='oc_client';
const scope=url+'\n'+chat;
const profile:ProfileOption={id:'model',identity:'c'.repeat(64),label:'synthetic',active:true};
const create:Extract<WatchCommand,{op:'watchCreate'}>={
  op:'watchCreate',anchor:'fixture-id',title:'持续跟进送货量和承运商对车次的回信',deadline:start+3_600_000,
  targets:[{kind:'lark',object:url},{kind:'lark',object:chat,filter:'车次'}],
};
const receipt=(body:unknown):PrivateWorkResult=>({
  title:'运力调整',reason:'已核对送货量',body:JSON.stringify(body),usage:50,usageMeasured:true,
});
const change=(total:number)=>({
  kind:'change',summary:'需要调整配送计划',
  comparison:{current:total,limit:13,label:'周三送货',unit:'箱',details:'额外临时运力尚待答复。',kind:'count'},
  evidence:[{source:1,quote:'已装 '+total+' 箱，车次上限 13 箱'}],
  drafts:[{title:'加车询问',body:'请问当天能否另派一辆货车？'},{title:'分批安排',body:'剩余部分下一批装运。'}],
});
type Input=Omit<PrivateWorkInput,'host'>;
async function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'friend-matter-watches-'));
  const catalog=new PiCatalog(root);
  const db=catalog.db;
  const state={now:start,online:true,route:'account',body:'已装 17 箱，车次上限 13 箱',failed:false,
    messages:[] as Record<string,unknown>[],work:async (_input:Input)=>receipt(change(17))};
  const now=()=>state.now;
  const goals=new CompanionGoals(db,now),preparations=new Preparations(db,now),policy=new CompanionPolicy(db,now);
  const events=new CompanionEvents(db),reads:string[]=[],calls:Input[]=[],cleaned:string[]=[];
  const cli:CompanionLarkCli=async args=>{
    if (args[0]==='auth') return {identities:{user:{available:true,openId:'ou_userSelf'}},appId:'fixture'};
    if (args[0]==='docs') {
      reads.push(String(args[args.indexOf('--doc')+1]));
      return {ok:true,identity:'user',data:{document:{document_id:'DocExample',content:state.body,updated_at:state.now}}};
    }
    reads.push(String(args[args.indexOf('--chat-id')+1]));
    return {ok:!state.failed,identity:'user',data:{chat_id:chat,messages:state.messages}};
  };
  const account=await companionLarkAccount(cli,new AbortController().signal,()=>{});
  policy.update(owner,{proactive:true,monthlyLimit:1_000_000});
  policy.source(owner,'lark',true,scope,true);
  policy.model(owner,profile.identity,['apps','chat']);
  events.setBinding(owner,'lark',account);
  const watches=new CompanionWatches(db,{
    profile:()=>profile,route:()=>state.route,locked:()=>false,online:()=>state.online,
    prefs:o=>policy.get(o),binding:(o,kind)=>events.binding(o,kind),valid:()=>true,
    available:(o,p)=>remainingTokens(p.monthlyLimit,preparations.monthlyUsage(o)),
  },now);
  const scheduler=new CompanionScheduler({
    watches,policy,goals,events,preparations,now,profile:()=>profile,current:o=>o===owner,online:()=>state.online,
    atomic:fn=>catalog.atomic(fn),changed(){},urgent(){assert.fail('no system notifications');},interests:()=>[],
    read:async(o,kind,guard,objects)=>{
      assert.equal(o,owner);assert.equal(kind,'lark');
      return readCompanionLark(scope,account,cli,guard.signal,guard.check,undefined,[],objects);
    },
    work:async input=>{input.check();calls.push(input);return state.work(input);},
    clean:(_owner,id)=>{cleaned.push(id);return true;},
  });
  const view=()=>watches.list(owner)[0];
  const act=(action:Extract<WatchCommand,{op:'watchUpdate'}>['action'],item:MatterWatch=view())=>{
    const result=watches.act(owner,{op:'watchUpdate',version:item.version,id:item.id,action});
    scheduler.watchChanged(owner,item.id,false);
    return result;
  };
  const tick=async()=>{scheduler.tick(owner,true);await scheduler.settled();};
  t.after(async()=>{await scheduler.close();catalog.db.close();rmSync(root,{recursive:true,force:true});});
  return {state,goals,preparations,events,watches,policy,scheduler,view,act,tick,reads,calls,cleaned};
}

test('P09 精确范围、目的、权限与期限必须先核对。重复确认不重建，不能跨所有者操作',async t=>{
  const f=await fixture(t);
  const apply=(input:Partial<typeof create>)=>f.watches.act(owner,{...create,...input});
  assert.throws(()=>apply({deadline:start}));
  assert.throws(()=>apply({targets:[]}));
  assert.throws(()=>apply({targets:[create.targets[0],create.targets[0]]}));
  assert.throws(()=>apply({targets:[{kind:'lark',object:'oc_other'}]}));
  assert.throws(()=>apply({targets:[{kind:'work',object:'/tmp'}]}));
  f.policy.update(owner,{proactive:false});
  assert.throws(()=>apply({}),/主动工作/);
  assert.equal(f.policy.get(owner).proactive,false);
  f.policy.update(owner,{proactive:true});
  f.policy.model(owner,profile.identity,['apps']);
  assert.throws(()=>apply({}),/模型/);
  f.policy.model(owner,profile.identity,['apps','chat']);
  f.policy.watchObjects(owner,'lark',scope,[url]);
  assert.throws(()=>apply({}),/范围/);
  f.policy.watchObjects(owner,'lark',scope,[url,chat]);
  const first=apply({});
  assert.equal(apply({}).id,first.id);
  assert.throws(()=>apply({title:'其他事情'}));
  assert.equal(f.watches.list(owner).length,1);
  assert.deepEqual(f.watches.list('elsewhere'),[]);
  assert.throws(()=>f.watches.act('elsewhere',{op:'watchUpdate',id:first.id,version:1,action:'resume'}));
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.calls,[]);
});

test('P10 合并同一事项的变化，忽略后相同证据不重提，未变化的时间戳不花额度',async t=>{
  const f=await fixture(t);
  const first=f.watches.act(owner,create);
  await f.tick();
  assert.deepEqual(f.reads,[url,chat]);
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].materials.length,1);
  const w=f.view(),r=w.result!;
  assert.equal(w.id,first.id);assert.equal(r.comparison?.current,17);
  assert.equal(r.drafts.length,2);assert.equal(r.evidence[0].url,url);
  assert.equal(f.preparations.list(owner).length,0);
  assert.equal(f.events.list(owner).length,0);
  assert.equal(f.preparations.monthlyUsage(owner).used,50);
  assert.equal(f.cleaned.length,1);
  f.act('dismiss');
  f.state.now++;
  await f.tick();
  assert.equal(f.calls.length,1);
  f.state.body+='\n更新了无关备注';
  await f.tick();
  assert.equal(f.view().result?.dismissed,true);
  assert.equal(f.view().result?.at,r.at);
  f.state.body='已装 19 箱，车次上限 13 箱';
  f.state.work=async()=>receipt(change(19));
  await f.tick();
  const latest=f.view().result!;
  assert.equal(latest.id,r.id);assert.equal(latest.drafts.length,2);
  assert.equal(latest.comparison?.current,19);assert.ok(!latest.dismissed);
  assert.throws(()=>f.act('pause',w));
  assert.throws(()=>f.watches.edit(owner,r.drafts[0].id,1,'adopt'));
});

test('P11 只修改选定版本。保留旧版、已采用成果，忽略不覆盖已采用内容',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);await f.tick();
  const [a,b]=f.view().result!.drafts;
  assert.equal(a.state,'ready');
  f.state.work=async input=>{
    assert.ok(input.task.includes(a.body));assert.ok(!input.task.includes(b.body));
    assert.deepEqual(input.materials,[]);
    return {...receipt({}),body:'改好的加车询问。'};
  };
  await f.scheduler.revise(owner,a.id,a.version,'改得简短一些');
  const revised=f.view().result!.drafts[0];
  assert.equal(revised.state,'ready');assert.equal(revised.version,2);
  assert.equal(f.view().archived?.[0].body,a.body);
  await assert.rejects(f.scheduler.revise(owner,a.id,a.version,'改错版本'));
  f.watches.edit(owner,a.id,revised.version,'adopt');
  f.watches.edit(owner,b.id,b.version,'ignore');
  assert.throws(()=>f.watches.edit(owner,a.id,3,'ignore'));
  assert.equal(f.view().result?.drafts.length,1);
  f.act('stop');
  assert.equal(f.view().archived?.[0].body,revised.body);
  assert.equal(f.view().state,'stopped');
  await f.tick();assert.equal(f.reads.length,2);
});

test('P15 只提交授权后的相关回信。排除本人、旧信、缺身份、无关消息。处理后不再读',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);
  await f.tick();
  f.state.now+=100;
  const message=(id:string,content:string,author?:string,at=f.state.now)=>({
    chat_id:chat,message_id:'om_'+id,msg_type:'text',content,sender:{open_id:author,name:'物流'},create_time:at,
  });
  f.state.messages=[message('self','车次本人回复','ou_userSelf'),message('missing','车次匿名'),
    message('old','车次旧消息','ou_supplier',start-1),message('unrelated','午饭订好了','ou_supplier')];
  await f.tick();assert.equal(f.calls.length,1);
  const quote='车次可以调整，但还没确认，请尽快回复。';
  f.state.messages.unshift(message('incoming',quote,'ou_supplier'));
  f.state.work=async()=>receipt({kind:'reply',summary:'车次可以调整，尚未确认。',
    evidence:[{source:1,quote:'车次上限 13 箱'},{source:2,quote}],drafts:[{title:'回复草稿',body:'请问何时需要确认？'}]});
  await f.tick();
  const inputs=f.calls[1].materials;
  assert.equal(inputs.length,2);
  assert.ok(!JSON.stringify(inputs).match(/本人回复|旧消息|匿名|午饭/));
  assert.equal(f.view().result?.kind,'reply');
  assert.equal(f.view().result?.evidence[0].quote,quote);
  assert.equal(f.view().result?.evidence[0].at,f.state.now);
  assert.equal(f.view().result?.evidence[0].original,'物流 · '+quote);
  f.state.body+='\n修订了标题';
  f.state.work=async()=>({...receipt({}),skipped:true});
  await f.tick();
  assert.equal(f.calls.length,3);assert.equal(f.calls[2].materials.length,1);
  assert.ok(!JSON.stringify(f.calls[2]).includes(quote));
  assert.equal(f.view().result?.kind,'reply');
  f.act('handled');const reads=f.reads.length;
  await f.tick();assert.equal(f.reads.length,reads);
  assert.equal(f.view().state,'handled');assert.throws(()=>f.act('resume'));
});

test('修改范围后停止读取移除对象，重新限定的关键词不重读授权前的回信',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);await f.tick();
  const original=f.view();f.state.now+=10_000;
  f.state.messages=[{chat_id:chat,msg_type:'text',message_id:'om_earlier',sender:{open_id:'ou_supplier'},
    content:'新线路和车次',create_time:f.state.now-1}];
  const revised=f.watches.act(owner,{op:'watchUpdate',action:'change',id:original.id,version:original.version,
    deadline:original.deadline,targets:[{kind:'lark',object:chat,filter:'新线路'}]});
  assert.equal(revised.id,original.id);assert.equal(revised.result,undefined);
  assert.throws(()=>f.act('stop',original));
  await f.tick();assert.equal(f.calls.length,1);
  assert.deepEqual(f.reads,[url,chat,chat]);
  assert.equal(f.view().lastChecked,f.state.now);
});

test('启动或恢复一件事不额外读取另一件事，协调器后续时钟不重复刚核对过的资料',async t=>{
  const f=await fixture(t);
  const doc=f.watches.act(owner,{...create,anchor:'doc',targets:[create.targets[0]]});
  const follow=f.watches.act(owner,{...create,anchor:'chat',targets:[create.targets[1]]});
  f.scheduler.watchChanged(owner,follow.id,true);
  await f.scheduler.settled();
  assert.deepEqual(f.reads,[chat]);
  f.scheduler.watchChanged(owner,doc.id,true);
  await f.scheduler.settled();
  assert.deepEqual(f.reads,[chat,url]);
  f.scheduler.tick(owner);await f.scheduler.settled();
  assert.deepEqual(f.reads,[chat,url]);
  const paused=f.act('pause',f.watches.list(owner).find(w=>w.id===follow.id)!);
  f.act('resume',paused);
  f.scheduler.watchChanged(owner,follow.id,true);
  await f.scheduler.settled();
  assert.deepEqual(f.reads,[chat,url,chat]);assert.equal(f.calls.length,1);
});

test('过量条件解除时撤下旧建议，保留已采用的版本，恢复冲突后可以重新准备',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);await f.tick();
  const chosen=f.view().result!.drafts[0];
  f.watches.edit(owner,chosen.id,chosen.version,'adopt');
  f.state.body='已装 10 箱，车次上限 13 箱';f.state.work=async()=>({...receipt({}),skipped:true});
  await f.tick();
  assert.equal(f.view().result,undefined);assert.equal(f.view().archived?.[0].state,'adopted');
  f.state.body='已装 17 箱，车次上限 13 箱';f.state.work=async()=>receipt(change(17));
  await f.tick();
  assert.equal(f.view().result?.comparison?.current,17);assert.equal(f.calls.length,3);
});

test('P16 暂停与恢复合并错过的检查，离线后到期不补做，不影响其他目标',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);await f.tick();
  const last=f.view().lastChecked;
  f.act('pause');await f.tick();
  assert.equal(f.policy.get(owner).proactive,true);
  assert.equal(f.reads.length,2);
  f.state.now+=200_000;
  f.state.body='已装 24 箱，车次上限 13 箱';f.state.work=async()=>receipt(change(24));
  f.act('resume');await f.tick();
  assert.equal(f.calls.length,2);assert.equal(f.view().result?.comparison?.current,24);
  assert.notEqual(f.view().lastChecked,last);
  f.state.online=false;await f.tick();
  assert.match(f.view().reason!,/离线/);
  assert.throws(()=>f.act('resume'));
  f.state.online=true;f.state.now=create.deadline;await f.tick();
  assert.equal(f.view().state,'expired');assert.throws(()=>f.act('resume'));
  assert.equal(f.reads.length,4);
  f.policy.update(owner,{monthlyLimit:0});
  f.goals.act(owner,{op:'goalCreate',title:'另行交办',cadenceDays:7},'goal-confirmation');
  f.state.work=async()=>receipt({body:'目标的独立结果',next:'继续核对'});
  await f.tick();assert.equal(f.calls[2].goalReview,true);
});

test('P16 预算不足、模型换账号、资料撤权、部分读取失败均不能报告已核对',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);
  f.policy.update(owner,{monthlyLimit:0});
  await f.tick();assert.match(f.view().reason!,/额度/);
  f.policy.update(owner,{monthlyLimit:200_000});
  f.act('resume');f.state.route='other';
  await f.tick();assert.match(f.view().reason!,/模型/);
  assert.throws(()=>f.act('resume'));
  f.state.route='account';f.act('resume');f.state.failed=true;
  await f.tick();
  assert.equal(f.calls.length,0);assert.equal(f.view().lastChecked,undefined);
  assert.equal(f.view().state,'paused');
  f.state.failed=false;f.act('resume');
  f.policy.source(owner,'lark',false,'');
  await f.tick();assert.match(f.view().reason!,/授权/);
  assert.equal(f.calls.length,0);assert.equal(f.reads.length,2);
  f.policy.source(owner,'lark',true,scope,true);
  assert.throws(()=>f.act('resume'));
});

for (const action of ['pause','stop','revoke','expire'] as const) {
  test('在途 '+action+' 阻止迟到结果写入，仍核对实际用量',async t=>{
    const f=await fixture(t);
    f.watches.act(owner,create);
    f.state.work=async input=>{
      if (action==='expire') f.state.now=create.deadline;
      else if (action==='revoke') f.policy.model(owner,profile.identity,['chat']);
      else f.act(action);
      assert.throws(input.check);
      return receipt(change(17));
    };
    await f.tick();await f.tick();
    assert.equal(f.preparations.monthlyUsage(owner).used,50);
    assert.equal(f.view().result,undefined);
    assert.equal(f.calls.length,1);assert.equal(f.cleaned.length,1);
    assert.equal(f.reads.length,2);
  });
}

test('引用、数值、回信证据必须来自本轮原文，伪造结果不能入库',async t=>{
  const f=await fixture(t);
  f.watches.act(owner,create);
  f.state.work=async()=>receipt({...change(17),evidence:[{source:1,quote:'未授权内容'}]});
  await f.tick();
  assert.equal(f.view().state,'paused');assert.equal(f.view().result,undefined);
  f.act('resume');
  f.state.work=async()=>receipt({...change(17),comparison:{...change(17).comparison,current:777}});
  await f.tick();assert.equal(f.view().state,'paused');assert.equal(f.view().result,undefined);
  f.act('resume');
  f.state.work=async()=>receipt({...change(17),kind:'reply',drafts:[change(17).drafts[0]]});
  await f.tick();assert.equal(f.view().state,'paused');assert.equal(f.view().result,undefined);
  assert.equal(f.preparations.monthlyUsage(owner).used,150);
});

test('P09 服务入口仅查这次不建立持续访问，资料范围持久化、按事项预览与删除',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'friend-local-follow-')));
  const folder=join(root,'docs');mkdirSync(folder);
  writeFileSync(join(folder,'a.md'),'按本次条件预览');writeFileSync(join(folder,'b.md'),'无关材料');
  const model={id:'local',baseUrl:'https://example.invalid/v1',model:'fixture',active:true,locked:false};
  const settings:Settings={profiles:[model],defaultMode:'followUp',permission:'ask',webProvider:'duckduckgo',webConfigured:false};
  const host=new PiHost(join(root,'profile'),'',{
    get:()=>settings,model:()=>({...model,modelProfileId:model.id,apiKey:'synthetic'}),web:()=>({provider:'duckduckgo'}),
  },()=>{});
  const session=host.create({kind:'assistant',profileId:model.id});
  const manager=new Manager(host,new PiSchedule(host.catalog.db));
  const service=new CompanionService(host,manager,{
    owner:()=>session.id,available:()=>true,locked:()=>false,busy:()=>false,online:()=>true,
    openOverlay:async()=>{},shortcut(){},login:()=>false,tray:()=>false,
    afterClear(){},changed(){},urgent(){assert.fail('no notification');},pickScope:async()=>folder,
  });
  t.after(async()=>{await service.close();manager.close();await host.close();rmSync(root,{recursive:true,force:true});});
  const run=(command:CompanionCommand)=>service.command({owner:session.id,command,revision:service.policy.revision(session.id)});
  await run({op:'model',identity:modelIdentity(host,model.id),allow:['chat','apps']});
  await run({op:'pickSourceScope',kind:'files'});
  await run({op:'source',kind:'files',scope:folder,enabled:true,watch:false});
  const selected={kind:'files' as const,object:folder,filter:'本次条件'};
  const one=await run({op:'materialPreview',kinds:['files'],busyOnly:false,targets:[selected]});
  assert.equal(one.materials?.items.length,1);
  assert.equal(one.materials?.items[0].title,'a.md');
  assert.deepEqual(one.watches,[]);assert.ok(!one.prefs.grants.files.watch);
  await assert.rejects(run({op:'materialPreview',kinds:['files'],busyOnly:false,targets:[]}));
  const cmd={...create,anchor:randomUUID(),deadline:Date.now()+3600000,targets:[{...selected,filter:'没有匹配的资料'}]};
  await assert.rejects(run(cmd));
  service.policy.update(session.id,{proactive:true});
  await run({op:'source',kind:'files',scope:folder,enabled:true,watch:true});
  await run(cmd);await service.scheduler.settled();
  const watch=(await run({op:'view'})).watches![0];
  assert.equal(watch.anchor,cmd.anchor);assert.ok(watch.lastChecked);
  const preview=await run({op:'data',action:'preview',kinds:['matters']});
  assert.equal(preview.dataPreview?.counts.matters,1);
  await run({op:'data',action:'delete',kinds:['matters'],ticket:preview.dataPreview!.ticket});
  assert.deepEqual((await run({op:'view'})).watches,[]);
});

test('037 spoken watches never infer thresholds or venue drafting again from titles after saving', async t=>{
  const f=await fixture(t);
  const title='帮我盯着报名人数，超过15人提醒我，起草场地询问。';
  const first=f.watches.act(owner,{...create,title},{});
  assert.equal(first.condition,undefined);
  assert.deepEqual(f.view().voice,{});
  assert.equal(f.watches.act(owner,{...create,title}).id,first.id);
  const typed=f.watches.act(owner,{...create,anchor:'typed',title});
  assert.equal(typed.condition?.threshold,15);
  const condition={kind:'attendeeCount' as const,operator:'atLeast' as const,threshold:12};
  const spoken=f.watches.act(owner,{...create,anchor:'corrected',title,condition},{});
  f.watches.record(owner,spoken,[{sample:{kind:'lark',title:'报名表',key:'example',text:'已报名 13 人',at:start},reply:false}],[]);
  assert.equal(f.view().result?.drafts.length,0);
  const prepare=f.watches.act(owner,{...create,anchor:'by-instruction',title:'这事也帮我问问',condition},{venueDraft:true});
  f.watches.record(owner,prepare,[{sample:{kind:'lark',title:'报名表',key:'example',text:'已报名 13 人',at:start},reply:false}],[]);
  assert.equal(f.view().result?.drafts.length,1);
});
