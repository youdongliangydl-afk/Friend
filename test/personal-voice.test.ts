import { strict as assert } from 'node:assert';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { PersonalVoiceService,type VoiceDevice } from '../src/pi/personal-voice-service';
import { spokenTurn, voiceNavigation,voiceBrief,voiceStopsTask,voiceControlTarget,voiceSensitive,type VoiceSignal } from '../src/pi/personal-voice-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { Message } from '../src/pi/shared';
import { fixture } from './evolution-fixture';
const id=()=>randomUUID();
const pause=()=>wait(40);
const create=async()=>{
  const keys={ownerId:id(),token:id()};
  const msgs:Message[]=[],heard:string[]=[],sent:{text:string;requestId:string;closing:boolean}[]=[],signals:VoiceSignal[]=[];
  const devices:Array<{emit:(e:ContinuousAudioEvent)=>void;stop:number;closed:number;muted:boolean;tail?:string}>=[];
  const service=new PersonalVoiceService({
    device(emit):VoiceDevice{
      const dev:typeof devices[number]={emit,stop:0,closed:0,muted:false};devices.push(dev);
      return {start:async()=>{},resume:async()=>{dev.muted=false},mute:()=>{dev.muted=true},stopSpeaking:()=>{dev.stop++},
        close(){dev.closed++},finish:async()=>{if(dev.tail)emit({type:'final',id:'tail',text:dev.tail})},
        speak(s){heard.push(s);emit({type:'speaking',active:true})}};
    },emit:e=>signals.push(e),allowed:owner=>owner===keys.ownerId,startAllowed:()=>true,
    messages:()=>msgs,send(t){sent.push(t);msgs.push({role:'user',text:t.text,at:Date.now(),id:id(),personalTurn:{kind:'user',requestId:t.requestId}})},
  },20);
  await service.command({...keys,op:'start'});
  const push=(e:ContinuousAudioEvent)=>devices.at(-1)!.emit(e);
  const say=(text:string,key:string=id())=>push({type:'final',id:key,text});
  const respond=(text:string)=>{msgs.push({id:id(),role:'assistant',text,finalAnswer:true,at:Date.now()});service.changed()};
  return {keys,service,devices,signals,heard,sent,push,say,respond,msgs};
};
test('01 VAD bursts, explicit correction and duplicate final yield one completed utterance',async()=>{
  const t=await create();
  t.push({type:'speech'});t.push({type:'partial',text:'先看销售'});
  await pause();assert.equal(t.sent.length,0);
  t.say('先看销售……');t.push({type:'speech'});await pause();assert.equal(t.sent.length,0);
  t.say('等一下，只看退款后的数字。','two');t.say('等一下，只看退款后的数字。','two');
  await pause();assert.deepEqual(t.sent.map(r=>r.text),['【语音转写】只看退款后的数字。']);
  assert.equal(spokenTurn('先看销售……等一下，只看退款后的数字').text,'只看退款后的数字');
  assert.equal(spokenTurn('先看去年的材料，等一下改成只看今年的结果。').text,'改成只看今年的结果。');
  t.service.close();
});
test('04 05 spoken navigation stops playback without sending a task or interpreting a quote as authority',async()=>{
  const t=await create();
  for(const phrase of ['第二页打开，我看看。','打开第二页，让我看看。','翻到第2页。','请把第二页打开。'])
    assert.deepEqual(voiceNavigation(phrase),{kind:'page',page:2});
  assert.equal(voiceNavigation('第二页的意思是什么？'),undefined);
  t.say('打开第二页，让我看看。');
  assert.ok(t.signals.some(e=>e.type==='navigate'&&e.target.kind==='page'));
  assert.equal(t.sent.length,0);assert.ok(t.service.active);
  t.say('等一下。');assert.equal(t.devices[0].stop,1);assert.ok(t.service.active);
  t.service.close();
});
test('09 speech never authorizes external, overwriting, deletion or a second verbal yes',async()=>{
  const t=await create();
  for(const msg of ['发给同事','删除文档','批准这个权限','覆盖原件','转账给他'])assert.ok(voiceSensitive(msg));
  t.say('把文件发给同事。');t.say('好的，发吧。');await pause();assert.equal(t.sent.length,0);
  const latest=t.signals.filter(x=>x.type==='manual').at(-1);assert.equal(latest?.text,'把文件发给同事。');
  t.say('不用了，先别发。');await pause();
  assert.ok(!t.signals.filter(x=>x.type==='manual').at(-1)?.text);
  assert.equal(t.sent.length,0);
  t.service.close();
});
test('10 11 mute/offline abandon partial and pending transcripts, late events and reconnect cannot replay',async()=>{
  const t=await create();
  const old=t.devices[0];
  t.say('未确认');await t.service.command({...t.keys,op:'mute'});t.say('静音中');await pause();
  await t.service.command({...t.keys,op:'resume'});
  t.say('第二句');await t.service.command({...t.keys,op:'offline'});await pause();
  await t.service.command({...t.keys,op:'online'});assert.equal(t.devices.length,1);
  await t.service.command({...t.keys,op:'resume'});
  old.emit({type:'final',text:'残留',id:'old'});await pause();assert.equal(t.sent.length,0);
  t.say('新的留言');await pause();assert.equal(t.sent.length,1);t.service.close();
});
test('12 explicit hangup silences output and submits the valid tail once without stopping work',async()=>{
  const t=await create();t.devices[0].tail='把结论留在这里。';
  await Promise.all([t.service.command({...t.keys,op:'finish'}),t.service.command({...t.keys,op:'finish'})]);
  t.say('把结论留在这里。','tail');assert.equal(t.sent.length,1);
  assert.ok(t.sent[0].closing);assert.equal(t.devices[0].closed,1);
  t.respond('报告已送到');await wait(130);assert.equal(t.heard.length,0);
});
test('12 spoken hangup accepts typical polite prefixes while questions and conditional mentions stay in chat',async()=>{
  for(const text of ['今天先聊到这里，文件做好以后留在对话里。','那我们今天就聊到这吧。','先不聊了，报告做好留在这里'])assert.ok(spokenTurn(text).finish,text);
  for(const text of ['能否结束通话？','不要挂断','如果我说挂断，会怎样？','他说，先不聊了。'])assert.equal(spokenTurn(text).finish,false);
  const t=await create();t.say('先不聊了，报告做好留在这里。');
  assert.equal(t.service.active,false);assert.equal(t.sent.length,1);assert.ok(t.sent[0].text.includes('报告做好'));
  t.respond('保留成功');await wait(130);assert.equal(t.heard.length,0);
});
test('speech events for rejected echo resume listening and never commit an interim fragment',async()=>{
  const t=await create();
  t.push({type:'speech'});t.push({type:'partial',text:'残留'});t.push({type:'silence'});await pause();
  assert.equal(t.sent.length,0);assert.equal(t.signals.filter(e=>e.type==='state').at(-1)?.mode,'listening');
  t.say('完整的话');t.push({type:'speech'});t.push({type:'silence'});await pause();assert.equal(t.sent.length,1);
  t.respond('简短回复。');await wait(130);assert.deepEqual(t.heard,['简短回复。']);
  t.service.changed();await wait(130);assert.equal(t.heard.length,1);t.service.close();
});
test('switches and stale tokens cannot consume a fresh turn, provenance does not leak across sessions',async()=>{
  const t=await create();t.push({type:'speech'});t.say('这句属于原事项');
  await t.service.command({...t.keys,op:'context',reference:{matterId:'next'}});
  assert.equal(t.service.active,false);await pause();assert.equal(t.sent.length,0);
  await assert.rejects(t.service.command({...t.keys,op:'resume',token:id()}));
  assert.ok(!voiceBrief('验证码 123456，密钥如下。').includes('123456'));
});
test('real Manager takes a voice request through Personal only. Voice cannot authorize external tools or arbitrary task control',async t=>{
  const f=fixture(t);
  const requestId='voice-'+id();
  const action={ownerId:f.owner.id,requestId,text:'【语音转写】整理反馈，写一份新的说明。',reference:{},closing:false};
  f.manager.voiceInput(action);
  f.manager.voiceInput(action);
  const cmd=f.consume(f.owner.id);
  assert.equal(cmd.id,requestId);assert.equal(f.sent.length,1);assert.ok(f.manager.voiceRestricted(f.owner));
  await assert.rejects(f.call('mac_input',{}));await assert.rejects(f.call('task_schedule_new',{}));
  await f.call('task_create',{title:'反馈整理',goal:'归纳反馈，生成新说明。',topic:'产品反馈'});
  const [worker]=f.records.values();assert.ok(worker.noTerminal);
  assert.ok(!f.sent.at(-1)?.command.text.includes(action.text));
  const s=f.host.catalog.get(worker.sessionId);
  for(const risk of ['delete','external','execute','write'] as const)assert.equal(f.manager.authorize(s,
    {id:id(),kind:'approval',tool:risk==='write'?'edit':'mcp_call',risk,title:'请求',detail:'测试',target:'existing.md',before:'existing'}),false);
  await assert.rejects(f.call('task_control',{op:'stop',taskId:worker.id}));
  assert.notEqual(worker.status,'stopped');
});
test('a completed spoken question must not create a new assignment even when the model selects task_create',async t=>{
  const f=fixture(t);
  f.manager.voiceInput({ownerId:f.owner.id,requestId:'voice-'+id(),text:'【语音转写】目前到哪了？',reference:{},closing:false});
  f.consume(f.owner.id);await assert.rejects(f.call('task_create',{title:'无关工作',goal:'别重派'}));
  assert.equal(f.records.size,0);
});

test('04 06 07 08 contextual display requests and named cancellation distinguish negations',()=>{
  assert.deepEqual(voiceNavigation('我在收东西，帮我放大字幕。'),{kind:'focus'});
  assert.deepEqual(voiceNavigation('这八十单退款，打开原表看看。'),{kind:'source'});
  assert.deepEqual(voiceNavigation('展开核对依据。'),{kind:'source'});
  for(const s of ['如果我说，打开原表。','不要打开原表','不要听他说，放大字幕。'])
    assert.equal(voiceNavigation(s),undefined);
  assert.ok(voiceControlTarget('访谈提纲不用做了，复盘继续。'));
  for(const s of ['不用停掉访谈提纲','请不要取消访谈提纲','取消访谈提纲吗？','别停掉访谈提纲','等一下。'])
    assert.equal(voiceControlTarget(s),false,s);
});

test('11 reconnect reports only a matched received user entry and never retransmits it',async()=>{
  const t=await create();
  t.say('写一份本周备忘。');await pause();
  for(const entry of [true,false]){
    if(!entry)t.msgs.length=0;
    await t.service.command({...t.keys,op:'offline'});await t.service.command({...t.keys,op:'online'});
    const s=t.signals.filter(e=>e.type==='state').at(-1);
    assert.equal(s?.subtitle?.includes('已收到'),entry);
    await t.service.command({...t.keys,op:'resume'});
  }
  assert.equal(t.sent.length,1);t.service.close();
});
test('09 a spoken recipient is echoed for review without granting or transferring',async()=>{
  const t=await create();t.say('把新版发给市场组的林可。');
  assert.ok(t.heard[0].includes('新版发给市场组的林可'));assert.equal(t.sent.length,0);
  assert.equal((await t.service.command({...t.keys,op:'manual'})).draft,'把新版发给市场组的林可。');
  assert.equal(t.sent.length,0);t.service.close();
});

test('06 conditional edits require a successful open of the selected receipt and reject a late navigation ticket',async()=>{
  for(const result of ['opened','missing','ambiguous','late'] as const){
    const t=await create();
    await t.service.command({...t.keys,op:'context',reference:{taskId:'first'}});
    t.say('回到简报，首页先讲建议。原版留着。');await pause();
    const nav=t.signals.filter(e=>e.type==='navigate').at(-1);
    assert.ok(nav&&nav.target.kind==='report');assert.equal(t.sent.length,0);
    if(result==='late')t.push({type:'speech'});
    const reply={...t.keys,op:'navigated' as const,ticket:nav.ticket,result:result==='late'?'opened' as const:result};
    await t.service.command(reply);await t.service.command(reply);
    assert.equal(t.sent.length,result==='opened'?1:0);
    if(result==='opened')assert.ok(t.sent[0].text.includes('首页先讲建议'));
    t.service.close();
  }
});

test('07 only the named stop clause selects a target, including overlapping titles',()=>{
  const request='访谈提纲不用做了，复盘继续。';
  assert.ok(voiceStopsTask(request,'访谈提纲'));
  for(const other of ['提纲','复盘','访谈','访谈提纲不用做了'])assert.ok(!voiceStopsTask(request,other));
  assert.ok(voiceStopsTask('只停掉访谈提纲，别的继续。','访谈提纲'));
  assert.ok(!voiceStopsTask('不要取消访谈提纲，照常进行。','访谈提纲'));
});

test('06 changing context before the pane is visible invalidates any deferred edit',async()=>{
  const t=await create();
  await t.service.command({...t.keys,op:'context',reference:{taskId:'original'}});
  t.say('回到简报，修改第二页，原文件保留。');await pause();
  const nav=t.signals.filter(e=>e.type==='navigate').at(-1);
  assert.ok(nav?.ticket);
  assert.equal(t.sent.length,0);
  await t.service.command({...t.keys,op:'context',reference:{taskId:'different'}});
  await t.service.command({...t.keys,op:'navigated',ticket:nav.ticket,result:'opened'});
  assert.equal(t.sent.length,0);
  t.service.close();
});
