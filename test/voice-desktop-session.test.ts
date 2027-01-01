import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {SpeechEndpoint} from '../src/pi/continuous-audio-endpoint';
import {voiceDesktopPlan} from '../src/pi/freefall-voice';
import type {ContinuousAudioEvent} from '../src/pi/continuous-audio';
import {voicePrefix, type VoiceSignal} from '../src/pi/personal-voice-contract';
import {PersonalVoiceService, type VoiceOutgoing} from '../src/pi/personal-voice-service';
import type {VoiceDispatch} from '../src/pi/voice-intent';
import {voiceFixture} from './voice-model-fixture';

async function call(options:{finish?:()=>Promise<void>;outgoing?:VoiceOutgoing;allowSensitive?:()=>boolean}={}) {
  const model=voiceFixture();
  const keys={ownerId:randomUUID(),token:randomUUID()};
  const turns:{requestId:string;text:string;closing:boolean;intent:VoiceDispatch}[]=[];
  const seen:VoiceSignal[]=[], stops:string[]=[], ended:string[][]=[], spoken:string[]=[];
  let push!:(event:ContinuousAudioEvent)=>void;
  const voice=new PersonalVoiceService({
    interpret:model.interpret,actionTurn:async()=>undefined,
    device(emit){
      push=emit;
      return {async start(){},close(){},finish:options.finish??(async()=>{}),
        mute(){},async resume(){},stopSpeaking(){},speak(text){spoken.push(text)}};
    },
    messages:()=>[],allowed:id=>id===keys.ownerId,startAllowed:()=>true,
    send:turn=>turns.push(turn),emit:event=>seen.push(event),outgoing:options.outgoing,allowSensitive:options.allowSensitive,
    takeOver(owner){
      assert.equal(owner,keys.ownerId);
      stops.push(owner);
      return true;
    },
    endVoiceDesktop(owner,requests){
      assert.equal(owner,keys.ownerId);
      ended.push([...requests]);
    },
  },10);
  await voice.command({...keys,op:'start'});
  const say=(text:string,id:string=randomUUID())=>push({type:'final',id,text});
  return {model,voice,keys,turns,seen,stops,ended,spoken,push,say};
}
// Only simulate the model's parameters. The real host plan must bind operands
// to the original ASR text and calculate against the earlier verified display.
const split=(right:number):VoiceDispatch=>({kind:'task',route:'desktop',args:{
  operation:'calculate',followup:true,calculation:{left:'total',operator:'÷',right,share:'组'}}});
const click=(input:string,app?:string):VoiceDispatch=>({kind:'task',route:'desktop',args:{
  operation:'operate',...(app?{app}:{followup:true}),steps:[{kind:'click',input}]}});
function plan({text,intent}:{text:string;intent:VoiceDispatch}){
  return voiceDesktopPlan(text.slice(voicePrefix.length),intent,{bundle:'com.apple.calculator',previous:180,total:180});
}
const settle=()=>wait(35);
function gate<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

test('synthetic PCM and a controlled decoder preserve a correction across a pause, once per final id',async()=>{
  const f=await call();
  f.model.push(split(9),click('8','计算器'));
  // Synthetic 16 kHz mono PCM. Decoder and VAD are deterministic substitutes,
  // not an accuracy measurement of the microphone or the local ASR model.
  const endpoint=new SpeechEndpoint({
    speech:samples=>samples[0]!==0,
    decode:samples=>samples.some(n=>n>0.1)?'分七组……等等，九组。':'分七组',
  },f.push);
  function frames(peak:number,count:number){
    const pcm=Buffer.alloc(count*1024);
    for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(peak,i);
    endpoint.accept(pcm.subarray(0,17));
    endpoint.accept(pcm.subarray(17));
  }
  frames(2048,30);frames(0,35);await settle();
  assert.equal(f.turns.length,0);
  assert.equal(f.model.inputs.length,0);
  assert.ok(f.seen.some(e=>e.type==='state'&&e.subtitle==='分七组'));
  frames(4096,25);frames(0,50);endpoint.finish();await settle();
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),['分七组……等等，九组。']);
  assert.deepEqual(f.turns.map(t=>t.text),['【语音转写】分七组……等等，九组。']);
  assert.equal(plan(f.turns[0])?.calculation?.expected,20);
  f.say('在计算器点击数字 3','preliminary');
  f.push({type:'speech'});
  f.say('等一下，改成 8。','correction');
  f.say('等一下，改成 8。','correction');
  await settle();
  assert.equal(f.model.inputs.length,2);
  assert.deepEqual(f.model.inputs[1].segments,['在计算器点击数字 3','等一下，改成 8。']);
  assert.equal(f.turns.length,2);
  assert.deepEqual(plan(f.turns[1])?.steps.map(step=>step.input),['8']);
  assert.equal(f.turns[1].text,'【语音转写】在计算器点击数字 3，等一下，改成 8。');
  f.voice.close();
});

test('a correction split across recognition boundaries supersedes the original, replayed finals cannot add a second action',async()=>{
  const f=await call();
  f.model.push(split(5),click('8'),click('8'),{kind:'discard'});
  f.say('请分七组，等等。');
  f.push({type:'speech'});
  f.say('五组。');
  f.say('五组。');
  await settle();
  assert.deepEqual(f.model.inputs.map(i=>i.segments),[['请分七组，等等。','五组。']]);
  assert.deepEqual(f.turns.map(t=>plan(t)?.calculation?.expected),[36]);
  assert.equal(f.turns[0].text,'【语音转写】请分七组，等等。，五组。');
  f.say('点 8');
  f.say('点 8');
  await settle();
  assert.equal(f.turns.at(-1)?.text,'【语音转写】点 8');
  f.push({type:'speech'});
  f.say('点 8');
  await settle();
  assert.equal(f.turns.length,3);
  assert.notEqual(f.turns[1].requestId,f.turns[2].requestId);
  f.say('点 9，等一下。');
  await settle();
  assert.equal(f.turns.length,3);
  f.voice.close();
});

test('operand revisions, quotations and negation reach the model intact with no local rewriting',async()=>{
  const f=await call();
  f.model.push(split(4),click('4'),
    {kind:'clarify'},{kind:'query'},{kind:'discard'},{kind:'discard'});
  const originals=['分三组等等四组','点3，等一下，改成4','先点 3 再点 5，不对，6',
    '如果他说，等等，点击三个数字','不要点击 3，不对，改成 5','点击 5，等一下。'];
  for(const text of originals){f.say(text);await settle()}
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),originals);
  assert.deepEqual(f.turns.map(t=>t.text),[originals[0],originals[1],originals[3]].map(s=>'【语音转写】'+s));
  assert.equal(plan(f.turns[0])?.calculation?.expected,45);
  assert.deepEqual(plan(f.turns[1])?.steps.map(s=>s.input),['4']);
  assert.equal(plan(f.turns[2]),undefined);
  assert.equal(f.turns[2].intent.kind,'query');
  f.voice.close();
});

test('draft-only instructions do not send and manual review cannot submit on its own',async()=>{
  const f=await call();
  f.model.push({kind:'task',route:'agent'},{kind:'task',route:'agent'},{kind:'review'},{kind:'review'});
  const messages=['在备忘录记下费用，再拟消息，先别发送。','拟一封邮件，不要发出去。',
    '拟一封邮件，先别发送，然后发送给收件人。','允许本次访问'];
  for(const [index,text] of messages.entries()){
    f.say(text);await settle();
    if(index===2)assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,text);
  }
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),messages);
  assert.deepEqual(f.turns.map(t=>t.text),messages.slice(0,2).map(s=>'【语音转写】'+s));
  assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,messages[3]);
  f.voice.close();
});

test('a withdrawn instruction never dispatches a task with or without a recognized pause or punctuation',async()=>{
  const f=await call();
  for(const text of [
    '在计算器点击数字3取消。','在计算器点击数字3别点。','点击数字七，先别点了！',
    '按一下数字 ５，取消这次操作。','在清单里点击第二项……不要点击了。','打开日历。取消。','按数字 5 取消。',
  ]){
    f.model.push({kind:'discard'});
    f.say(text);
    await settle();
    assert.equal(f.model.inputs.at(-1)?.utterance,text);
    assert.equal(f.turns.length,0,text);
  }
  for(const tail of ['取消。','别点。','先取消吧！']){
    const calls=f.model.inputs.length;
    f.model.push({kind:'discard'});
    f.push({type:'speech'});
    f.say('在计算器点击数字3。');
    f.push({type:'speech'});
    f.push({type:'partial',text:tail});
    await settle();
    assert.equal(f.model.inputs.length,calls);
    f.say(tail);
    await settle();
    assert.equal(f.model.inputs.length,calls+1);
    assert.deepEqual(f.model.inputs.at(-1)?.segments,['在计算器点击数字3。',tail]);
    assert.equal(f.turns.length,0);
    assert.equal(f.seen.filter(e=>e.type==='accepted').length,0);
    assert.match(f.seen.filter(e=>e.type==='state').at(-1)?.subtitle??'',/已取消.*未提交/);
  }
  assert.deepEqual(f.stops,[]);
  assert.deepEqual(f.ended,[]);
  f.model.push({kind:'discard'},click('7'));
  f.say('这个报价是多少钱？');
  f.say('取消。');
  await settle();
  assert.equal(f.turns.length,0);
  f.say('再点击数字七。');
  await settle();
  assert.deepEqual(f.turns.map(t=>t.text),['【语音转写】再点击数字七。']);
  f.voice.close();
});

test('a cancel button, an order status, a discussion or a quoted withdrawal is not a local cancellation',async()=>{
  const f=await call();
  const originals=[
    '点击取消。','选择“取消”。','点击取消按钮。','请在窗口里点击一下取消。','点击按钮不要取消。',
    '之前的预约已经取消。','在这里点击后订单已取消。','这项服务如何取消？','取消访谈提纲。','别取消。',
    '他说明天点击按钮取消。','他说，在计算器点击数字三，取消。','请解释“点击数字三取消”。',
    '如果点击数字 3，取消会怎样？','我想知道能否点击取消。','选项有两个，确定，取消。',
  ];
  for(const text of originals){
    f.model.push({kind:'query'});
    f.say(text);await settle();
  }
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),originals);
  assert.deepEqual(f.turns.map(t=>t.text),originals.map(text=>'【语音转写】'+text));
  assert.deepEqual(f.stops,[]);
  assert.deepEqual(f.ended,[]);
  f.voice.close();
});

test('missing model results cannot fall back to local desktop, call or draft commands',async()=>{
  const outgoing:string[]=[];
  const f=await call({outgoing:{
    async review(owner){outgoing.push(owner);return 'review';},
    cancel(owner){outgoing.push(owner);},
  }});
  const originals=['在计算器点击数字 3','停止电脑操作。','取消。','别念了。','静音。','发吧','先别发送','打开原表','挂断。'];
  for(const text of originals){
    f.model.push(undefined);
    f.say(text);await settle();
    assert.equal(f.voice.active,true,text);
    assert.equal(f.seen.filter(e=>e.type==='state').at(-1)?.mode,'listening',text);
  }
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),originals);
  assert.equal(f.seen.some(e=>e.type==='navigate'||e.type==='accepted'||e.type==='manual'),false);
  assert.deepEqual([f.stops,f.ended,f.turns,outgoing],[[],[],[],[]]);
  f.voice.close();
});

test('muting and stopping playback preserve the desktop scope, a final takeover supersedes buffered speech and the manual prompt',async()=>{
  const f=await call();
  f.model.push({kind:'task',route:'desktop',args:{operation:'read',app:'计算器'}},
    {kind:'interrupt'},{kind:'takeover'},{kind:'takeover'});
  f.say('打开计算器');await settle();
  f.say('别念了。');await settle();
  await f.voice.command({...f.keys,op:'mute'});
  await f.voice.command({...f.keys,op:'resume'});
  f.push({type:'partial',text:'我来接手'});
  assert.deepEqual(f.stops,[]);assert.deepEqual(f.ended,[]);
  f.say('按一下数字 7');
  f.say('我来接手。');
  await settle();
  assert.deepEqual(f.stops,[f.keys.ownerId]);
  assert.deepEqual(f.model.inputs.at(-1)?.segments,['按一下数字 7','我来接手。']);
  assert.deepEqual(f.ended,[[f.turns[0].requestId]]);
  assert.equal(f.turns.length,1);
  f.say('把文件发给同事');f.say('停止电脑操作。');await settle();
  assert.equal(f.stops.length,2);assert.equal(f.turns.length,1);
  assert.equal(f.seen.filter(e=>e.type==='manual').at(-1)?.text,undefined);
  assert.ok(f.voice.active);
  f.voice.close();
});

test('hang-up invalidates every admitted request before the decoder drains and ignores later packets',async()=>{
  const pending=gate<void>();
  const f=await call({finish:()=>pending.promise});
  f.say('在计算器中计算合计');await settle();
  f.say('分六组');await settle();
  const ending=f.voice.command({...f.keys,op:'finish'});
  assert.equal(f.turns.length,2);
  assert.deepEqual(f.ended,[f.turns.map(t=>t.requestId)]);
  pending.resolve();await ending;
  f.say('再来一次');await settle();
  assert.equal(f.turns.length,2);
  assert.equal(f.ended.length,1);
});

test('spoken hang-up, lost device, offline, and private mode with explicit exit revoke submitted requests exactly once',async()=>{
  for(const cause of ['spoken','device','offline','private'] as const){
    const f=await call();
    f.say('读取当前报价');await settle();
    if(cause==='spoken'){f.model.push({kind:'finish'});f.say('挂断。');await settle()}
    if(cause==='device')f.push({type:'error',message:'设备已断开'});
    if(cause==='offline')await f.voice.command({...f.keys,op:'offline'});
    if(cause==='private'){
      assert.ok(f.voice.privateStep(f.keys.ownerId));
      assert.deepEqual(f.ended,[]);
      f.voice.close();
    }
    assert.deepEqual(f.ended,[[f.turns[0].requestId]],cause);
    f.voice.close();
    assert.equal(f.ended.length,1);
  }
});

test('voice review opens the local preview only, cancellation and privacy suppress a late completion',async()=>{
  for(const cause of ['done','cancel','private','closed'] as const){
    const pending=gate<string>();
    const checks:(()=>boolean)[]=[],cancelled:string[]=[];
    const f=await call({outgoing:{
      review(_owner,current,send){assert.equal(send,false);checks.push(current);return pending.promise;},
      cancel(owner){cancelled.push(owner);},
    }});
    f.model.push({kind:'outgoingReview',send:false},{kind:'outgoingCancel'});
    f.say('发吧','final');f.say('发吧','final');await settle();
    assert.deepEqual(f.model.inputs.map(i=>i.utterance),['发吧']);
    assert.equal(checks.length,1);
    if(cause==='cancel'){f.say('先别发送');await settle()}
    if(cause==='private')f.voice.privateStep(f.keys.ownerId);
    if(cause==='closed')f.voice.close();
    assert.equal(checks[0](),cause==='done');
    pending.resolve('请在主对话核对。');await settle();
    assert.deepEqual(f.turns,[]);
    assert.deepEqual(f.spoken,cause==='done'?['请在主对话核对。']:[]);
    assert.deepEqual(cancelled,cause==='cancel'?[f.keys.ownerId]:[]);
    f.voice.close();
  }
});

test('a host-approved scene label preserves an ordinary action but never authorizes credentials or a transfer',async()=>{
  let enabled=true;
  const f=await call({allowSensitive:()=>enabled});
  f.model.push({kind:'task',route:'desktop',args:{operation:'operate',steps:[{kind:'click',input:'帮助'}]}},
    {kind:'review'},{kind:'review'},{kind:'review'});
  f.say('在登录页面点击帮助。');await settle();
  assert.equal(f.turns[0]?.text,'【语音转写】在登录页面点击帮助。');
  f.say('在密码页面输入 135790。');await settle();
  assert.doesNotMatch(JSON.stringify(f.seen),/135790/u);
  f.say('在授权页面点击帮助。');
  enabled=false;await settle();
  assert.equal(f.turns.length,1);
  assert.ok(f.seen.some(event=>event.type==='manual'&&event.text?.includes('授权页面')));
  assert.doesNotMatch(JSON.stringify(f.model.inputs),/135790/u);
  assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,'在授权页面点击帮助。');
  enabled=true;
  f.say('在登录页面转账给同事');await settle();
  assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,'在登录页面转账给同事');
  enabled=false;
  f.say('在登录页面点击帮助');await settle();
  assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,'在登录页面点击帮助');
  assert.equal(f.turns.length,1);
  f.voice.close();
});

test('credentials do not enter captions, local voice drafts, playback or submitted turns',async()=>{
  const f=await call();
  f.push({type:'partial',text:'验证码是 826452'});
  f.say('验证码是 826452');await settle();
  assert.doesNotMatch(JSON.stringify(f.seen),/826452/u);
  assert.deepEqual(f.spoken,[]);assert.deepEqual(f.turns,[]);assert.deepEqual(f.model.inputs,[]);
  assert.equal((await f.voice.command({...f.keys,op:'manual'})).draft,undefined);
  f.voice.close();
});
