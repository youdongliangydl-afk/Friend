import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BotsService, type BotRuntime } from '../src/pi/bots-service';
import type { BotAction, BotGroup } from '../src/pi/bots-contract';

type Answer = {text:string;usage?:number};
type Request = {phase:string;prompt:string;signal:AbortSignal;directory:string};
function setup(t:TestContext) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'friend-bots-')));
  const db=new DatabaseSync(join(root,'test.sqlite'));
  const requests: Request[]=[];
  const responses: Array<Answer | (()=>Promise<Answer>)>=[];
  let references=[{name:'参考.txt',text:'A_ONLY_参考材料'}];
  let exported:Buffer|undefined;
  const env: BotRuntime={
    db,root,available:()=>true,changed:()=>{},
    pick:async()=>references,
    exportFile:async(_,read)=>{exported=read();return true;},
    worker:{bind(profileId='work'){
      return {profileId,run:async({prompt,signal,directory})=>{
        const phase=prompt.split('\n')[0].split('：')[1];
        requests.push({phase,prompt,directory,signal});
        const answer=responses.shift();
        if(!answer)throw Error('不应再次执行');
        return typeof answer==='function'?answer():answer;
      }};
    }},
  };
  let service=new BotsService(env);
  t.after(async()=>{await service.close();db.close();rmSync(root,{recursive:true,force:true});});
  const act=(a:BotAction)=>service.act(a);
  async function bot(name:string,ref=false) {
    const refs=ref?(await act({type:'pickReferences'})).references:[];
    return (await act({type:'createBot',name,color:'#123456',duty:'核对信息',references:refs})).id!;
  }
  const group=async(name:string,members:string[],referenceBotIds:string[]=[]) =>
    (await act({type:'createGroup',name,members,referenceBotIds,profileId:'work'})).id!;
  const get=(id:string)=>service.snapshot().groups.find(g=>g.id===id)!;
  const until=async(id:string,status:BotGroup['status'])=>{
    for(let i=0;i<200;i++){
      const g=get(id);
      if(g.status===status)return g;
      if(g.status==='failed')throw Error(g.error);
      await wait(5);
    }
    throw Error('未到达 '+status);
  };
  const add=(value:unknown,usage?:number)=>responses.push({text:JSON.stringify(value),usage});
  function defer(){
    let resolve!:(answer:Answer)=>void;
    const pending=new Promise<Answer>(accept=>{resolve=accept;});
    responses.push(()=>pending);
    return (text:string)=>resolve({text:JSON.stringify({text})});
  }
  return {act,bot,group,until,get,requests,add,defer,root,env,
    export:()=>exported, pick:(refs:typeof references)=>{references=refs;},
    reopen:async()=>{await service.close();service=new BotsService(env);},
    memory:()=>service.snapshot().memories,
  };
}

test('真实版本交接、拍板单次执行、续改、重启和旧版回读',async t=>{
  const f=setup(t);
  const a=await f.bot('阿衡'),b=await f.bot('小禾'),room=await f.group('春日读书会',[a,b]);
  const plan={text:'选多少人？',decision:{question:'人数',options:[
    {title:'20 人',detail:'差 60 元'},{title:'24 人',detail:'刚好持平'}],jobs:[
      {botId:a,task:'生成费用表',format:'xlsx'},{botId:b,task:'按表生成页面',format:'html'}]}};
  f.add({text:'我的意见是 24 人。'},0);f.add(plan,3);
  await f.act({type:'message',groupId:room,text:'先核对人数，再做两份文件。'});
  const first=await f.until(room,'deciding');
  assert.equal(first.usage,3);
  assert.equal(first.files.length,0);
  assert.match(f.requests[1].prompt,/我的意见/);
  f.add({text:'第二个方案刚好够用。'});f.add(plan);
  await f.act({type:'message',groupId:room,text:'@阿衡 第二个方案够吗？',revision:first.revision});
  const second=await f.until(room,'deciding');
  assert.notEqual(second.decision!.id,first.decision!.id);
  assert.equal(f.requests[2].phase,'question');
  assert.match(f.requests[2].prompt,/刚好持平/);
  await assert.rejects(f.act({type:'decide',groupId:room,decisionId:first.decision!.id,option:1}));
  f.add({text:'费用已算好',files:[{name:'费用表.xlsx',format:'xlsx',rows:[['支出',600],['人数',24]]}]});
  f.add({text:'完成报名页',files:[{name:'报名页.html',format:'html',text:'<h1>春日</h1><p>24 人</p>'}]});
  const approve={type:'decide' as const,groupId:room,decisionId:second.decision!.id,option:1};
  await f.act(approve);
  await assert.rejects(f.act(approve));
  const done=await f.until(room,'idle');
  assert.equal(done.files.length,2);
  assert.deepEqual(done.jobs?.map(j=>j.state),['done','done']);
  assert.ok(f.memory().items.some(m=>m.owner===room && m.value.includes('24 人')));
  assert.match(f.requests[5].prompt,/600/);
  assert.match(f.requests[5].prompt,new RegExp(done.files[0].id));
  assert.equal(new Set(f.requests.map(x=>x.directory)).size,6);
  const [book,html]=done.files;
  await f.act({type:'export',groupId:room,fileId:book.id});
  assert.equal(f.export()?.subarray(0,2).toString(),'PK');
  f.add({text:'改好',files:[{name:html.name,format:'html',text:'<h1>春日读书会</h1>'}]});
  const change={type:'message' as const,groupId:room,fileId:html.id,text:'@小禾 改标题'};
  await f.act(change);
  const revised=await f.until(room,'idle');
  assert.equal(revised.files[2].basedOn,html.id);
  assert.match(f.requests[6].prompt,/<h1>春日<\/h1>/);
  assert.doesNotMatch(f.requests[6].prompt,/<!doctype/i);
  await assert.rejects(f.act(change),/最新/);
  await f.reopen();
  assert.equal(f.get(room).files.length,3);
  const preview=async(fileId:string)=>(await f.act({type:'preview',groupId:room,fileId})).preview!.text!;
  assert.match(await preview(html.id),/24 人/);
  assert.match(await preview(revised.files[2].id),/春日读书会/);
  const other=await f.group('第二场',[b]);
  await assert.rejects(f.act({type:'preview',groupId:other,fileId:html.id}));
  await assert.rejects(f.act({...change,groupId:other}));
  assert.equal(f.requests.length,7);
});

test('同一 Bot 跨组只带明确授权和当前组上下文，暂停与撤权拒收晚到结果',async t=>{
  const f=setup(t);
  const a=await f.bot('小禾',true), b=await f.bot('阿衡');
  const first=await f.group('甲',[a],[a]),second=await f.group('乙',[a]);
  await f.act({type:'remember',scope:'group',owner:first,title:'场地',value:'A_ONLY_场地'});
  await f.act({type:'remember',scope:'bot',owner:a,title:'习惯',value:'REUSABLE_RULE'});
  await f.act({type:'remember',scope:'user',owner:'self',title:'本人',value:'MY_PREFERENCE'});
  await f.act({type:'message',groupId:second,text:'@阿衡 其他组'}).then(()=>assert.fail(),()=>{});
  await assert.rejects(f.act({type:'createGroup',name:'坏组',members:[a],referenceBotIds:[b]}));
  f.add({text:'A_ONLY_答复'});
  await f.act({type:'message',groupId:first,text:'A_ONLY_用户'});
  const g=await f.until(first,'idle');
  assert.match(f.requests[0].prompt,/A_ONLY_场地/);
  assert.match(f.requests[0].prompt,/A_ONLY_参考/);
  assert.doesNotMatch(f.requests[0].prompt,/MY_PREFERENCE/);
  await assert.rejects(f.act({type:'message',groupId:second,text:'引用',replyTo:g.messages[0].id}));
  await f.act({type:'grantMemory',entry:'bots',allowed:true});
  const finish=f.defer();
  await f.act({type:'message',groupId:second,text:'@小禾 乙组'});
  assert.match(f.requests[1].prompt,/MY_PREFERENCE/);
  assert.match(f.requests[1].prompt,/REUSABLE_RULE/);
  assert.doesNotMatch(f.requests[1].prompt,/A_ONLY/);
  await f.act({type:'draft',groupId:second,text:'后来打的草稿'});
  await f.act({type:'grantMemory',entry:'bots',allowed:false});
  assert.ok(f.requests[1].signal.aborted);
  assert.equal(f.get(second).status,'paused');
  f.add({text:'新答复'});
  await f.act({type:'resume',groupId:second});
  finish('过时的答复');
  const newer=await f.until(second,'idle');
  assert.doesNotMatch(f.requests[2].prompt,/MY_PREFERENCE|后来打的草稿/);
  assert.equal(newer.draft,'后来打的草稿');
  assert.equal(newer.messages.length,2);
  assert.equal(newer.messages.at(-1)?.text,'新答复');
  assert.equal(f.get(first).draft,'');
});

test('恢复只续未完成的成员；停止并重启不补跑',async t=>{
  const f=setup(t),a=await f.bot('小禾'),b=await f.bot('一文');
  const room=await f.group('二人',[a,b]);
  f.add({text:'第一步完成'});
  const late=f.defer();
  await f.act({type:'message',groupId:room,text:'讨论'});
  await wait(5);
  assert.equal(f.requests.length,2);
  await f.act({type:'pause',groupId:room});
  late('不能收到的旧答复');
  await f.reopen();
  assert.equal(f.requests.length,2);
  assert.equal(f.get(room).status,'paused');
  f.add({text:'接着办'});
  await f.act({type:'resume',groupId:room});
  await f.until(room,'idle');
  assert.deepEqual(f.get(room).messages.map(m=>m.text),['讨论','第一步完成','接着办']);
  assert.equal(f.requests[2].phase,'planning');
  const abandon=f.defer();
  await f.act({type:'message',groupId:room,text:'取消这轮'});
  await f.act({type:'stop',groupId:room});abandon('不应出现');
  await f.reopen();
  assert.equal(f.get(room).messages.at(-1)?.text,'取消这轮');
  await assert.rejects(f.act({type:'resume',groupId:room}));
  assert.equal(f.requests.length,4);
});

test('点名可交办文件，仅限被点名者，用户确认前不写入',async t=>{
  const f=setup(t),a=await f.bot('阿衡'),b=await f.bot('小禾'),room=await f.group('春日',[a,b]);
  const plan=(botId:string)=>({text:'准备制作',decision:{question:'确定人数',options:[
    {title:'24 人',detail:'收支平衡'}],jobs:[{botId,task:'做表',format:'xlsx'}]}});
  f.add(plan(b));
  await f.act({type:'message',groupId:room,text:'@阿衡 帮我做张费用表'});
  const rejected=await f.until(room,'failed');
  assert.match(rejected.error!,/分工成员/);
  assert.equal(rejected.decision,undefined);
  assert.equal(rejected.files.length,0);
  f.add(plan(a));
  await f.act({type:'resume',groupId:room});
  const next=await f.until(room,'deciding');
  assert.equal(next.files.length,0);
  assert.equal(next.decision?.jobs[0].botId,a);
  assert.match(f.requests[1].prompt,new RegExp('"assignees":\\["'+a+'"\\]'));
  f.add({text:'完成',files:[{name:'费用表.xlsx',format:'xlsx',rows:[['报名',24]]}]});
  await f.act({type:'decide',groupId:room,decisionId:next.decision!.id,option:0});
  assert.equal((await f.until(room,'idle')).files[0].botId,a);
  assert.equal(f.requests.length,3);
});

test('参考资料可多次选取，撤权停止本轮，更换模型连接不得继承许可',async t=>{
  const f=setup(t);
  const first=await f.act({type:'pickReferences'});
  f.pick([{name:'备注.md',text:'extra2'}]);
  const second=await f.act({type:'pickReferences'});
  const botId=(await f.act({type:'createBot',name:'小禾',duty:'设计',color:'#123abc',
    references:[...first.references!,...second.references!]})).id!;
  const groupId=await f.group('春日',[botId]);
  let current='model-1';
  f.env.profileKey=()=>current;
  const permit=(allowed:boolean)=>f.act({type:'referenceAccess',groupId,botId,profileId:'work',
    revision:f.get(groupId).revision,allowed});
  await permit(true);
  const late=f.defer();
  await f.act({type:'message',groupId,text:'能做出来吗'});
  assert.match(f.requests[0].prompt,/A_ONLY_参考/);
  assert.match(f.requests[0].prompt,/extra2/);
  await permit(false);
  assert.equal(f.get(groupId).status,'paused');
  assert.ok(f.requests[0].signal.aborted);
  late('过期答复');
  f.add({text:'新答复'});
  await f.act({type:'resume',groupId});
  assert.equal((await f.until(groupId,'idle')).messages.length,2);
  assert.doesNotMatch(f.requests[1].prompt,/A_ONLY|extra2/);
  await permit(true);
  current='model-2';
  await assert.rejects(f.act({type:'message',groupId,text:'旧许可'}),/重新确认/);
  assert.equal(f.requests.length,2);
  await f.act({type:'model',groupId,profileId:'other'});
  assert.deepEqual(f.get(groupId).referenceBotIds,[]);
  f.add({text:'无参考'});
  await f.act({type:'message',groupId,text:'新模型'});
  await f.until(groupId,'idle');
  assert.doesNotMatch(f.requests[2].prompt,/A_ONLY|extra2/);
});

test('修改讨论组记忆会取消旧方案，不伪造用户发言',async t=>{
  const f=setup(t),a=await f.bot('小禾'),groupId=await f.group('春日',[a]);
  f.add({text:'建议 24 人',decision:{question:'确定人数',options:[
    {title:'24 人',detail:'收支平衡'}],jobs:[]}});
  await f.act({type:'message',groupId,text:'准备多少名额？'});
  const before=await f.until(groupId,'deciding');
  await f.act({type:'remember',scope:'group',owner:groupId,title:'人数',value:'最多 20 人'});
  assert.equal(f.get(groupId).status,'idle');
  assert.match(f.get(groupId).error!,/重新讨论/);
  assert.deepEqual(f.get(groupId).messages,before.messages);
  await assert.rejects(f.act({type:'decide',groupId,decisionId:before.decision!.id,option:0}));
});

test('追问中途撤权、更正或切换连接，恢复时不向模型再发未拍板的旧选项', async t => {
  for (const mode of ['memory','paused','failed','references','profile'] as const) {
    const f=setup(t);
    const ref=mode==='references', who=await f.bot('小禾',ref);
    const groupId=await f.group('春日',[who],ref?[who]:[]);
    await f.act({type:'remember',scope:'user',owner:'self',title:'偏好',value:'偏好甲'});
    await f.act({type:'grantMemory',entry:'bots',allowed:true});
    f.add({text:'请看看这两种选择',decision:{question:'选择哪项？',options:[
      {title:'甲',detail:'尚未拍板_甲'}, {title:'乙',detail:'尚未拍板_乙'}],jobs:[]}});
    await f.act({type:'message',groupId,text:'做个活动方案'});
    const offer=await f.until(groupId,'deciding');
    const finish=mode==='failed'?undefined:f.defer();
    if (!finish) f.add({text:'',bad:true});
    await f.act({type:'message',groupId,text:'@小禾 第二种好吗？'});
    assert.match(f.requests[1].prompt,/尚未拍板_乙/);
    if (mode==='failed') await f.until(groupId,'failed');
    if (mode==='paused'||mode==='profile') await f.act({type:'pause',groupId});
    if (ref) await f.act({type:'referenceAccess',groupId,botId:who,allowed:false,profileId:'work',revision:f.get(groupId).revision});
    else if (mode==='profile') await f.act({type:'model',groupId,profileId:'other'});
    else if (mode==='paused') {
      const [memory]=f.memory().items;
      await f.act({type:'editMemory',id:memory.id,version:memory.version,value:'偏好乙'});
    } else await f.act({type:'grantMemory',entry:'bots',allowed:false});
    finish?.('过期回复');
    await assert.rejects(f.act({type:'decide',groupId,decisionId:offer.decision!.id,option:1}));
    f.add({text:'请重新选择'}); f.add({text:'已重新讨论'});
    await f.act({type:'resume',groupId});
    const done=await f.until(groupId,'idle');
    assert.equal(done.messages.at(-1)?.text,'已重新讨论');
    assert.equal(f.requests.length,4);
    for (const req of f.requests.slice(2)) {
      assert.doesNotMatch(req.prompt,/previousProposal|尚未拍板|过期回复/,mode);
      if(mode==='memory'||mode==='paused'||mode==='failed')assert.doesNotMatch(req.prompt,/偏好甲/);
      if(ref)assert.doesNotMatch(req.prompt,/A_ONLY/);
    }
  }
});
