import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { voiceFixture } from './voice-model-fixture';
import { WorkVoiceService, type WorkBinding, type WorkReceipt } from '../src/pi/work-voice-service';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import type { WorkVoiceScope, WorkVoiceEvent } from '../src/pi/work-voice-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';

function devices() {
  const instances:{emit:(e:ContinuousAudioEvent)=>void;closed:number;stops:number;spoken:string[];tail?:string}[]=[];
  return {instances, open(emit:(e:ContinuousAudioEvent)=>void){
    const item:typeof instances[number]={emit,closed:0,stops:0,spoken:[]};
    instances.push(item);
    return {async start(){},close(){item.closed++},mute(){},async resume(){},
      speak(text:string){item.spoken.push(text);emit({type:'speaking',active:true})},
      stopSpeaking(){item.stops++},
      async finish(){if(item.tail)emit({type:'final',text:item.tail,id:randomUUID()})}};
  }};
}

function fixture(busy=true){
  const d=devices();
  const target={sessionId:randomUUID(),workspace:'/temporary/fixture',callId:randomUUID()};
  const checkId=randomUUID();
  const events:WorkVoiceEvent[]=[],sent:{id:string;request:string;text:string;kind:string}[]=[];
  const actual:{binding?:WorkBinding;available:boolean;receipt:WorkReceipt}={
    binding:{identity:'project-v1',busy,run:busy?'original':undefined},available:true,receipt:{status:'queued'},
  };
  const model=voiceFixture();
  const voice=new WorkVoiceService({
    interpret:model.interpret,device:d.open,emit:e=>events.push(e),available:()=>actual.available,
    current:(id,workspace)=>id===target.sessionId&&workspace===target.workspace?actual.binding:undefined,
    send:(id,request,text,kind)=>sent.push({id,request,text,kind}),receipt:()=>actual.receipt,
  },12);
  const start=async(scope:WorkVoiceScope='conversation')=>{
    await voice.command({op:'select',sessionId:target.sessionId,workspace:target.workspace,checkId});
    assert.equal(d.instances.length,0);
    await voice.command({op:'start',...target,scope,checkId});
  };
  const say=(text:string,id:string=randomUUID())=>d.instances.at(-1)!.emit({type:'final',id,text});
  const review=()=>events.filter(e=>e.type==='review').at(-1);
  return {voice,actual,start,say,review,target,checkId,events,sent,devices:d.instances,model};
}
const pause=()=>wait(30);

test('W01 selection, workspace, active window, original grant and late events are separate gates',async()=>{
  const f=fixture(false);
  await assert.rejects(f.voice.command({...f.target,op:'start',scope:'conversation'}));
  await f.voice.command({...f.target,op:'select'});
  await assert.rejects(f.voice.command({...f.target,workspace:'/wrong',op:'start',scope:'conversation'}));
  f.actual.available=false;
  await assert.rejects(f.voice.command({...f.target,op:'start',scope:'conversation'}));
  f.actual.available=true;
  await f.start();
  f.say('项目状态如何？');
  f.actual.binding={busy:false,identity:'project-v2'};
  await pause();
  assert.equal(f.voice.active,false);
  assert.equal(f.devices[0].closed,1);
  f.say('后来一句');
  assert.deepEqual(f.sent,[]);
});

test('W01 only a bound reply is read once. Stop, mute and resume cannot submit a previously heard fragment',async()=>{
  const f=fixture(false);await f.start();
  const a=f.devices[0];
  f.model.push({kind:'query'});
  f.say('脚本里为什么有这个条件？');
  await pause();
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].kind,'query');
  assert.equal(f.sent[0].id,f.target.sessionId);
  const first=f.events.find(e=>e.type==='receipt');
  assert.equal(first?.status,'queued');
  f.actual.receipt={status:'received',reply:'用于控制表格的可选分组。'};
  f.voice.changed('different');await wait(104);
  assert.deepEqual(a.spoken,[]);
  f.voice.changed(f.target.sessionId);await wait(110);
  assert.deepEqual(a.spoken,['用于控制表格的可选分组。']);
  f.voice.changed();await wait(106);
  assert.deepEqual(f.events.filter(e=>e.type==='receipt').map(e=>e.status),['queued','received']);
  assert.equal(a.spoken.length,1);
  a.emit({type:'speech'});assert.equal(a.stops,1);
  a.emit({type:'partial',text:'下一句'});await f.voice.command({...f.target,op:'mute'});
  await f.voice.command({...f.target,op:'resume'});
  a.emit({type:'final',text:'调整颜色',id:randomUUID()});
  await pause();assert.equal(f.review(),undefined);
  assert.equal(f.devices.length,2);
  await f.voice.command({...f.target,op:'finish'});
  assert.equal(f.voice.active,false);assert.equal(f.sent.length,1);
});

test('W01 managed selection or connection loss drops both interim and delayed final; no automatic reconnect',async()=>{
  const f=fixture();await f.start();
  const previous=f.devices[0];
  previous.emit({type:'partial',text:'修改布局'});
  await f.voice.command({...f.target,op:'offline'});
  await f.voice.command({...f.target,op:'online'});
  assert.equal(previous.closed,1);assert.equal(f.devices.length,1);
  await f.voice.command({...f.target,op:'resume'});
  previous.emit({type:'final',id:'later',text:'调整布局'});
  f.say('以后再说');
  await f.voice.command({op:'select'});
  f.say('旧会话');
  await pause();
  assert.equal(f.devices[1].closed,1);
  assert.equal(f.sent.length,0);
  assert.equal(f.review(),undefined);
});

test('W02 requires an editable confirmation, preserves order and rejects replay and a mismatched turn',async()=>{
  const f=fixture();await f.start();
  f.devices[0].emit({type:'partial',text:'调整整个页面'});
  await pause();assert.equal(f.sent.length,0);assert.equal(f.review(),undefined);
  f.model.push({kind:'review',text:'只调整底部间距。'},{kind:'query'},{kind:'blocked'},{kind:'review'});
  f.say('调整整个页面','segment');f.say('调整整个页面','segment');
  f.say('等一下，只调整底部间距。');
  await pause();
  const proposal=f.review();assert.ok(proposal);
  assert.doesNotMatch(proposal.text,/整个页面/);
  assert.equal(f.model.inputs.length,1);
  assert.deepEqual(f.model.inputs[0].segments,['调整整个页面','等一下，只调整底部间距。']);
  assert.equal(f.sent.length,0);
  const submit={...f.target,turnId:proposal.turnId,op:'submit',text:'只调整底部间距并保持其它区域不变。'} as const;
  await assert.rejects(f.voice.command({...submit,turnId:'old'}));
  await assert.rejects(f.voice.command({...submit,text:'是不是要调整间距？'}));
  await assert.rejects(f.voice.command({...submit,text:'把文档发给同事'}));
  await f.voice.command(submit);
  await assert.rejects(f.voice.command(submit));
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].text,submit.text);
  assert.equal(f.sent[0].kind,'adjust');
  assert.match(f.sent[0].request,/^work-voice-[a-f0-9-]{36}$/);
  assert.equal(f.voice.active,true);f.voice.close();
});

test('W02 one-shot releases the microphone at review and cannot cross into a newer job',async()=>{
  const f=fixture();await f.start('steer');
  f.model.push({kind:'review'});
  f.say('请把副标题往右移动。');await pause();
  const r=f.review();assert.ok(r);assert.equal(f.devices[0].closed,1);
  f.actual.binding!.run='next-run';
  await assert.rejects(f.voice.command({...f.target,op:'submit',turnId:r.turnId,text:r.text}));
  await f.voice.command({...f.target,op:'discard',turnId:r.turnId});
  assert.equal(f.sent.length,0);assert.equal(f.voice.active,false);
  const q=fixture();await q.start('steer');q.model.push({kind:'query'});q.say('桌面布局会改动吗？');await pause();
  assert.equal(q.sent.length,0);assert.equal(q.review(),undefined);assert.equal(q.voice.active,false);
});

test('W03 a read-only cue is pinned to the visible check; unknown and replaced checks never dispatch',async()=>{
  for(const scope of ['conversation','locate'] as const){
    const f=fixture(false);await f.start(scope);
    f.model.push({kind:'locate',ambiguous:false,location:{view:'code'}});
    f.say('请定位到出错行。','cmd');f.say('请定位到出错行。','cmd');
    await pause();
    const events=f.events.filter(e=>e.type==='locate');assert.equal(events.length,1);
    assert.equal(events[0].checkId,f.checkId);assert.equal(events[0].target.view,'code');
    assert.equal(f.voice.active,scope==='conversation');assert.equal(f.sent.length,0);f.voice.close();
  }
  const g=fixture(false);await g.start('locate');g.model.push({kind:'review'});g.say('重做这个页面');await pause();
  assert.equal(g.sent.length,0);assert.equal(g.events.some(e=>e.type==='locate'),false);
  const h=fixture(false);await h.start('locate');h.devices[0].emit({type:'partial',text:'定位到'});
  await h.voice.command({...h.target,op:'select',checkId:'replaced'});
  h.say('查看报错行');
  assert.equal(h.voice.active,false);assert.deepEqual(h.sent,[]);
  assert.equal(h.events.some(e=>e.type==='locate'),false);
});

test('W02 no credential values in submissions, drafts, speech events or UI captions',async()=>{
  const f=fixture();await f.start();
  f.devices[0].emit({type:'partial',text:'验证码是 913821'});
  f.say('验证码是 913821');await pause();
  assert.equal(f.model.inputs.length,0);
  assert.equal(f.sent.length,0);assert.doesNotMatch(JSON.stringify(f.events),/913821/);
  assert.equal(f.review(),undefined);f.voice.close();
});

async function personal(...intents:Parameters<typeof voiceFixture>){
  const model=voiceFixture(...intents);
  const d=devices(),events:VoiceSignal[]=[],sent:string[]=[],takeovers:string[]=[];
  const target={ownerId:randomUUID(),token:randomUUID()};
  const service=new PersonalVoiceService({interpret:model.interpret,allowed:id=>id===target.ownerId,startAllowed:()=>true,device:d.open,
    messages:()=>[],emit:e=>events.push(e),send:turn=>sent.push(turn.text),
    takeOver:owner=>{takeovers.push(owner);return true},
  },12);
  await service.command({...target,op:'start'});
  const say=(text:string)=>d.instances[0].emit({type:'final',id:randomUUID(),text});
  return {service,target,say,events,sent,takeovers,devices:d.instances,model};
}

test('P02 partial, unrelated interruption and quoted speech cannot assert a takeover. Complete takeover stays in the call',async()=>{
  const f=await personal({kind:'interrupt'},{kind:'query'},{kind:'takeover'});const old=f.devices[0];
  old.emit({type:'partial',text:'我来接手'});
  assert.equal(f.takeovers.length,0);assert.equal(f.model.inputs.length,0);
  f.say('等一下');await pause();
  f.say('他说“我来接手”是什么意思？');await pause();
  assert.equal(f.takeovers.length,0);
  const count=f.sent.length;
  f.say('我来接手。');await pause();
  assert.deepEqual(f.takeovers,[f.target.ownerId]);assert.equal(f.sent.length,count);
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),['等一下','他说“我来接手”是什么意思？','我来接手。']);
  assert.deepEqual(f.sent,['【语音转写】他说“我来接手”是什么意思？']);
  assert.equal(old.closed,0);assert.equal(f.service.active,true);
  assert.doesNotMatch(JSON.stringify(f.events),/操作已停止/);
  f.service.close();
});

test('P03 trusted private handoff invalidates pending text, manual draft and late callbacks before explicit resume',async()=>{
  const f=await personal({kind:'review'},{kind:'query'});const old=f.devices[0];
  f.say('发给我的同事。');await pause();
  assert.ok(f.events.some(e=>e.type==='manual'&&e.text));
  old.emit({type:'partial',text:'还没说完的内容'});
  assert.equal(f.service.privateStep('another-owner'),false);
  assert.equal(f.service.privateStep(f.target.ownerId),true);
  assert.equal(old.closed,1);
  assert.equal(f.events.filter(e=>e.type==='manual').at(-1)?.text,undefined);
  assert.equal(f.events.filter(e=>e.type==='state').at(-1)?.mode,'muted');
  const count=f.events.length;
  f.say('不应进入的后续句。');f.service.changed();await pause();
  assert.equal(f.devices.length,1);assert.equal(f.events.length,count);
  assert.deepEqual(f.model.inputs.map(i=>i.utterance),['发给我的同事。']);
  assert.deepEqual(f.sent,[]);
  await f.service.command({...f.target,op:'resume'});
  assert.equal(f.devices.length,2);f.say('新设备启动后的旧回包');
  f.devices[1].emit({type:'final',text:'说明当前情况。',id:randomUUID()});
  await pause();assert.equal(f.sent.length,1);assert.match(f.sent[0],/说明当前情况/);
  f.service.close();
});

test('P03 a delayed pending sentence and an in-progress hang-up are never flushed after the privacy signal',async()=>{
  const f=await personal();f.say('我还想说一句。');
  assert.equal(f.service.privateStep(f.target.ownerId),true);
  await pause();assert.equal(f.sent.length,0);assert.equal(f.devices[0].closed,1);
  const g=await personal();g.devices[0].tail='未提交的尾句';
  const pending=g.service.command({...g.target,op:'finish'});
  assert.equal(g.service.privateStep(g.target.ownerId),true);
  await pending;await pause();
  assert.equal(g.sent.length,0);assert.equal(g.events.filter(e=>e.type==='state').at(-1)?.mode,'muted');
  g.service.close();f.service.close();
});

test('a first native transcript may be created lazily, but a new branch invalidates the old call',async()=>{
  const f=fixture(false);await f.start();
  f.actual.binding!.transcript='entry-one';
  f.devices[0].emit({type:'speech'});
  assert.ok(f.voice.active);
  f.actual.binding!.transcript='other-branch';
  f.say('调整页面布局');
  assert.equal(f.voice.active,false);
  assert.equal(f.devices[0].closed,1);assert.equal(f.sent.length,0);
  assert.equal(f.review(),undefined);
});

test('P03 even a privacy transition during admission wins over synchronous speech-completion callbacks',async()=>{
  const target={ownerId:randomUUID(),token:randomUUID()};
  const d=devices(),events:VoiceSignal[]=[];
  const service=new PersonalVoiceService({interpret:voiceFixture({kind:'query'}).interpret,allowed:()=>true,startAllowed:()=>true,device:d.open,
    messages:()=>[],emit:e=>events.push(e),send:()=>{assert.equal(service.privateStep(target.ownerId),true)}},5);
  await service.command({...target,op:'start'});
  d.instances[0].emit({type:'final',id:randomUUID(),text:'请说明刚才的结果。'});
  await pause();
  assert.equal(events.filter(e=>e.type==='state').at(-1)?.mode,'muted');
  assert.equal(d.instances[0].closed,1);
  assert.equal(d.instances[0].spoken.length,0);
  service.close();
});

test('W02 a final adjustment flushed by hang-up stays editable and discard cannot leave a phantom call',async()=>{
  const f=fixture();await f.start();
  f.model.push({kind:'review'});
  f.devices[0].tail='只修改页面边距。';
  await f.voice.command({...f.target,op:'finish'});
  const r=f.review();assert.ok(r);
  assert.equal(f.sent.length,0);assert.equal(f.devices[0].closed,1);
  await f.voice.command({...f.target,op:'discard',turnId:r.turnId});
  assert.equal(f.voice.active,false);
  assert.equal(f.sent.length,0);
  assert.equal(f.devices.length,1);
});
