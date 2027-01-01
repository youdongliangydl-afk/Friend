import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { PersonalVoiceService,type VoiceDevice } from '../src/pi/personal-voice-service';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { voiceBrief,type VoiceSignal } from '../src/pi/personal-voice-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { Message } from '../src/pi/shared';
import { fixture } from './evolution-fixture';
const id=()=>randomUUID();
const pause=()=>wait(40);
const create=async(withRoute=false)=>{
  const keys={ownerId:id(),token:id()};
  const msgs:Message[]=[],heard:string[]=[],sent:{text:string;requestId:string;closing:boolean;intent:VoiceDispatch}[]=[],signals:VoiceSignal[]=[];
  const devices:Array<{emit:(e:ContinuousAudioEvent)=>void;stop:number;closed:number;muted:boolean;tail?:string}>=[];
  const model=voiceFixture();
  const service=new PersonalVoiceService({
    interpret:model.interpret,actionTurn:withRoute?async()=>undefined:undefined,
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
  return {keys,service,model,devices,signals,heard,sent,push,say,respond,msgs};
};
test('01 VAD bursts, explicit correction and duplicate final yield one completed utterance',async()=>{
  const t=await create();
  t.model.push({kind:'task',route:'agent',text:'只看退款后的数字。'});
  t.push({type:'speech'});t.push({type:'partial',text:'先看销售'});
  await pause();assert.equal(t.sent.length,0);
  t.say('先看销售……');t.push({type:'speech'});await pause();assert.equal(t.sent.length,0);
  t.say('等一下，只看退款后的数字。','two');t.say('等一下，只看退款后的数字。','two');
  await pause();
  assert.equal(t.model.inputs.length,1);
  assert.deepEqual(t.model.inputs[0].segments,['先看销售……','等一下，只看退款后的数字。']);
  assert.deepEqual(t.sent.map(r=>r.text),['【语音转写】先看销售……，等一下，只看退款后的数字。']);
  assert.equal(t.sent[0].intent.text,'只看退款后的数字。');
  t.service.close();
});
test('04 05 spoken navigation stops playback without sending a task or interpreting a quote as authority',async()=>{
  const t=await create();
  for(const phrase of ['第二页打开，我看看。','打开第二页，让我看看。','翻到第2页。','请把第二页打开。']){
    t.model.push({kind:'navigate',target:{kind:'page',page:2}});
    t.say(phrase);await pause();
    assert.equal(t.model.inputs.at(-1)?.utterance,phrase);
    assert.deepEqual(t.signals.findLast(e=>e.type==='navigate')?.target,{kind:'page',page:2});
  }
  assert.equal(t.sent.length,0);assert.ok(t.service.active);
  t.model.push({kind:'interrupt'},{kind:'query'});
  t.say('等一下。');await pause();assert.equal(t.devices[0].stop,1);assert.ok(t.service.active);
  t.say('第二页的意思是什么？');await pause();
  assert.equal(t.signals.filter(e=>e.type==='navigate').length,4);
  assert.equal(t.sent[0].intent.kind,'query');
  t.service.close();
});
test('09 speech never authorizes external, overwriting, deletion or a second verbal yes',async()=>{
  const t=await create();
  t.model.push({kind:'review'},{kind:'approve'},{kind:'discard'});
  t.say('把文件发给同事。');await pause();t.say('好的，发吧。');await pause();assert.equal(t.sent.length,0);
  assert.equal(t.model.inputs.at(-1)?.manual,'把文件发给同事。');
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
  const t=await create();
  for(const text of ['能否结束通话？','不要挂断','如果我说挂断，会怎样？','他说，先不聊了。']){
    t.model.push({kind:'clarify'});
    t.say(text);await pause();
    assert.ok(t.service.active);
    assert.equal(t.model.inputs.at(-1)?.utterance,text);
  }
  t.model.push({kind:'task',route:'agent',finish:true,text:'报告做好留在这里。'});
  t.say('先不聊了，报告做好留在这里。');await pause();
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
  const action={ownerId:f.owner.id,requestId,intent:{kind:'task',route:'agent'} as const,text:'【语音转写】整理反馈，写一份新的说明。',reference:{},closing:false};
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
  f.manager.voiceInput({ownerId:f.owner.id,requestId:'voice-'+id(),intent:{kind:'query'},text:'【语音转写】目前到哪了？',reference:{},closing:false});
  f.consume(f.owner.id);await assert.rejects(f.call('task_create',{title:'无关工作',goal:'别重派'}));
  assert.equal(f.records.size,0);
});

test('04 06 07 08 navigation is driven only by the selected model tool',async()=>{
  const t=await create();
  t.model.push({kind:'navigate',target:{kind:'focus'}},{kind:'navigate',target:{kind:'source'}});
  t.say('我在收东西，帮我放大字幕。');await pause();
  t.say('这八十单退款，打开原表看看。');await pause();
  for(const phrase of ['如果我说，打开原表。','不要打开原表','不要听他说，放大字幕。']){
    t.model.push({kind:'clarify'});
    t.say(phrase);await pause();
    assert.equal(t.model.inputs.at(-1)?.utterance,phrase);
  }
  assert.deepEqual(t.signals.filter(e=>e.type==='navigate').map(e=>e.target),[{kind:'focus'},{kind:'source'}]);
  assert.equal(t.sent.length,0);
  t.service.close();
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
  const t=await create();t.model.push({kind:'review',highlights:['新版','市场组的林可']});t.say('把新版发给市场组的林可。');await pause();
  assert.ok(t.heard[0].includes('新版发给市场组的林可'));assert.equal(t.sent.length,0);
  assert.equal((await t.service.command({...t.keys,op:'manual'})).draft,'把新版发给市场组的林可。');
  assert.equal(t.sent.length,0);t.service.close();
});

test('037 manual readback never speaks draft contents, guessed recipients or private spans',async()=>{
  const t=await create();
  for(const [original,highlights] of [
    ['把新版发给林可。',['新版','别的收件人']],
    ['保密报价给林可。',['保密报价','林可']],
    ['我自己再核对一次这段内容。',undefined],
  ] as const){
    t.model.push({kind:'review',highlights:highlights&&[...highlights]});
    t.say(original);await pause();
    assert.equal(t.heard.at(-1),'需要本人核对。');
    assert.equal((await t.service.command({...t.keys,op:'manual'})).draft,original);
  }
  assert.deepEqual(t.sent,[]);
  t.service.close();
});

test('06 conditional edits require a successful open of the selected receipt and reject a late navigation ticket',async()=>{
  for(const result of ['opened','missing','ambiguous','late'] as const){
    const t=await create();
    await t.service.command({...t.keys,op:'context',reference:{taskId:'first'}});
    t.model.push({kind:'navigate',target:{kind:'report'},after:'首页先讲建议。原版留着。',revision:'rework'});
    t.say('回到简报，首页先讲建议。原版留着。');await pause();
    const nav=t.signals.filter(e=>e.type==='navigate').at(-1);
    assert.ok(nav&&nav.target.kind==='report');assert.equal(t.sent.length,0);
    if(result==='late')t.push({type:'speech'});
    const reply={...t.keys,op:'navigated' as const,ticket:nav.ticket,result:result==='late'?'opened' as const:result};
    await t.service.command(reply);await t.service.command(reply);
    assert.equal(t.sent.length,result==='opened'?1:0);
    if(result==='opened'){
      assert.ok(t.sent[0].text.includes('首页先讲建议'));
      assert.deepEqual(t.sent[0].intent,{kind:'task',route:'agent',text:'首页先讲建议。原版留着。',args:{project:{revision:'rework'}}});
      assert.equal(t.model.inputs.length,1);
    }
    t.service.close();
  }
});

test('037 report navigation accepts only literal follow-ups and never infers a revision from the snippet',async()=>{
  for(const revision of ['scope','priority',undefined] as const){
    const t=await create();
    await t.service.command({...t.keys,op:'context',reference:{taskId:'report'}});
    const after='看看上次改稿的结论。';
    t.model.push({kind:'navigate',target:{kind:'report'},after,revision});
    t.say('找到这个报告，'+after);await pause();
    const nav=t.signals.findLast(e=>e.type==='navigate');
    assert.ok(nav);
    await t.service.command({...t.keys,op:'navigated',ticket:nav.ticket,result:'opened'});
    assert.deepEqual(t.sent[0].intent,revision
      ? {kind:'task',route:'agent',text:after,args:{project:{revision}}}
      : {kind:'query',text:after});
    t.service.close();
  }
  const t=await create();
  await t.service.command({...t.keys,op:'context',reference:{taskId:'report'}});
  t.model.push({kind:'navigate',target:{kind:'report'},after:'改写整份报告。',revision:'rework'});
  t.say('请找到原报告。');await pause();
  assert.equal(t.signals.some(e=>e.type==='navigate'),false);
  assert.equal(t.sent.length,0);
  t.service.close();
});

test('07 model-selected task control retains the one target separately from negations and overlapping names',async()=>{
  const t=await create(true);
  const request='访谈提纲不用做了，复盘继续。';
  t.model.push({kind:'task',route:'stopTask',args:{title:'访谈提纲'}});
  t.say(request);await pause();
  for(const text of ['不用停掉访谈提纲','请不要取消访谈提纲','取消访谈提纲吗？','别停掉访谈提纲']){
    t.model.push({kind:'clarify'});
    t.say(text);await pause();
    assert.equal(t.model.inputs.at(-1)?.utterance,text);
  }
  assert.equal(t.sent.length,1);
  assert.deepEqual(t.sent[0].intent,{kind:'task',route:'stopTask',args:{title:'访谈提纲'}});
  assert.equal(t.sent[0].text,'【语音转写】'+request);
  t.service.close();
});

test('06 changing context before the pane is visible invalidates any deferred edit',async()=>{
  const t=await create();
  await t.service.command({...t.keys,op:'context',reference:{taskId:'original'}});
  t.model.push({kind:'navigate',target:{kind:'report'},after:'修改第二页，原文件保留。'});
  t.say('回到简报，修改第二页，原文件保留。');await pause();
  const nav=t.signals.filter(e=>e.type==='navigate').at(-1);
  assert.ok(nav?.ticket);
  assert.equal(t.sent.length,0);
  await t.service.command({...t.keys,op:'context',reference:{taskId:'different'}});
  await t.service.command({...t.keys,op:'navigated',ticket:nav.ticket,result:'opened'});
  assert.equal(t.sent.length,0);
  t.service.close();
});
