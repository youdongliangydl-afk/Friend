import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ContinuousAudio, type ContinuousAudioEvent } from '../src/pi/continuous-audio';

class Pipe extends EventEmitter {
  stdin=new PassThrough();
  stdout=new PassThrough();
  stderr=new PassThrough();
  exitCode:number|null=null;
  signalCode:string|null=null;
  commands:string[]=[];
  constructor(){
    super();
    this.stdin.on('data',data=>this.commands.push(data.toString('utf8')));
  }
  get child(){return this as unknown as ChildProcessWithoutNullStreams;}
  kill(signal:string){this.signalCode=signal;return true;}
  end(code:number){this.exitCode=code;this.emit('close',code);}
  event(object:object){this.stdout.write(JSON.stringify(object)+'\n');}
}

function fixture() {
  const devices:Pipe[]=[], decoders:Pipe[]=[],events:ContinuousAudioEvent[]=[];
  const result=new ContinuousAudio(e=>events.push(e),{
    openDecoder(){const child=new Pipe();decoders.push(child);return child.child;},
    openDevice(){const child=new Pipe();devices.push(child);return child.child;},
  });
  async function start(resume=false,captions=false) {
    const starting=resume?result.resume():result.start();
    const decoder=decoders.at(-1)!;
    assert.equal(devices.length,decoders.length-1);
    decoder.event({type:'ready'});
    const mic=devices.at(-1)!;
    mic.stderr.write(captions?'friend:ready:captions\n':'friend:ready\n');
    await starting;
    return {mic,decoder};
  }
  return {result,start,events,devices,decoders,finals:()=>events.filter(e=>e.type==='final')};
}

test('model checks precede microphone activation. Permission denial remains distinguishable',async()=>{
  const f=fixture();
  const opening=f.result.start();
  f.decoders[0].event({type:'error',code:'assets'});
  await assert.rejects(opening,{code:'assets'});
  assert.equal(f.devices.length,0);
  assert.equal(f.decoders[0].signalCode,'SIGKILL');
  const next=f.result.start();
  f.decoders[1].event({type:'ready'});
  f.devices[0].stderr.write('未获得麦克风权限\n');
  f.devices[0].end(1);
  await assert.rejects(next,{code:'permission'});
  assert.equal(f.decoders[1].signalCode,'SIGKILL');
  assert.deepEqual(f.events,[]);
});

test('barge-in stops playback at voice onset, before recognition. It never signals task cancellation',async()=>{
  const f=fixture(), {mic,decoder}=await f.start();
  f.result.speak('正在说明本周数据。');
  assert.match(mic.commands[0],/^speak 1 /);
  mic.stderr.write('friend:speaking:1\n');
  decoder.event({type:'speech'});
  assert.equal(mic.commands[1],'silence\n');
  assert.deepEqual(f.events,[{type:'speaking',active:true},{type:'speaking',active:false,completed:false},{type:'speech'}]);
  decoder.event({type:'partial',text:'下一页'});
  assert.equal(f.finals().length,0);
  decoder.event({type:'final',id:'user',text:'下一页'});
  mic.stderr.write('friend:spoken:1\n');
  assert.deepEqual(f.finals().map(e=>e.text),['下一页']);
  assert.equal(mic.signalCode,null);
  f.result.close();
});

test('residual playback cannot become a user turn or a caption. A different interruption still works',async()=>{
  const f=fixture(), {mic,decoder}=await f.start();
  f.result.speak('周一核对市场数据，周二整理附件。');
  mic.stderr.write('friend:speaking:1\n');
  decoder.event({type:'speech'});
  decoder.event({type:'partial',text:'周一核对'});
  decoder.event({type:'final',id:'echo',text:'周一核对市场数据。周二整理附件'});
  assert.equal(f.finals().length,0);
  assert.equal(f.events.filter(e=>e.type==='partial').length,0);
  assert.equal(f.events.at(-1)?.type,'silence');
  decoder.event({type:'speech'});
  decoder.event({type:'final',id:'asr-noise',text:'周一核对市厂数剧，周二整理附件。'});
  decoder.event({type:'speech'});
  decoder.event({type:'final',id:'dropped',text:'周一核对数据，周二整理附件。'});
  assert.equal(f.finals().length,0);
  decoder.event({type:'speech'});
  decoder.event({type:'final',id:'user',text:'暂停朗读'});
  assert.deepEqual(f.finals().map(e=>e.text),['暂停朗读']);
  f.result.close();
});

test('mute kills capture, playback and pending ASR. Resume opens an empty new generation',async()=>{
  const f=fixture(), first=await f.start();
  f.result.speak('核对结果');first.mic.stderr.write('friend:speaking:1\n');
  f.result.mute();
  assert.equal(first.mic.signalCode,'SIGKILL');
  assert.equal(first.decoder.signalCode,'SIGKILL');
  const size=f.events.length;
  first.decoder.stdout.emit('data','{"type":"speech"}\n{"type":"final","id":"late","text":"迟到"}\n');
  first.mic.end(0);first.decoder.end(1);
  assert.equal(f.events.length,size);
  const {mic,decoder}=await f.start(true);
  assert.deepEqual(mic.commands,[]);
  decoder.event({type:'speech'});decoder.event({type:'final',id:'new',text:'恢复以后'});
  assert.deepEqual(f.finals().map(e=>e.text),['恢复以后']);
  f.result.close();f.result.close();
  assert.equal(mic.signalCode,'SIGKILL');
  await assert.rejects(f.result.resume());
});

test('hang-up stops first, drains the tail before resolving and never double-submits on repeated finish',async()=>{
  const f=fixture(), {mic,decoder}=await f.start();
  decoder.event({type:'speech'});decoder.event({type:'partial',text:'这是一句'});
  const stop=f.result.finish();
  assert.equal(f.result.finish(),stop);
  assert.deepEqual(mic.commands,['stop\n']);
  assert.equal(decoder.stdin.writableEnded,false);
  mic.end(0);
  assert.equal(decoder.stdin.writableEnded,true);
  decoder.event({type:'partial',text:'不会追加'});
  decoder.event({type:'final',id:'a',text:'这是一句完整的话'});
  decoder.event({type:'final',id:'a',text:'重复'});
  decoder.event({type:'end'});
  await stop;
  assert.deepEqual(f.finals().map(e=>e.text),['这是一句完整的话']);
  assert.equal(f.events.filter(e=>e.type==='partial').length,1);
  await f.result.finish();
  assert.equal(f.finals().length,1);
});

test('microphone loss does not flush an incomplete utterance into a command',async()=>{
  const f=fixture(), {mic,decoder}=await f.start();
  decoder.event({type:'speech'});decoder.event({type:'partial',text:'未完成'});
  mic.end(1);
  assert.equal(f.events.at(-1)?.type,'error');
  assert.equal(decoder.signalCode,'SIGKILL');
  assert.equal(f.finals().length,0);
});

test('no acoustic echo reference means captions only, never open-loop TTS',async()=>{
  const f=fixture(), {mic}=await f.start(false,true);
  f.result.speak('不会播出');
  assert.equal(mic.commands.length,0);
  assert.deepEqual(f.events,[{type:'speaking',active:false,completed:false}]);
  f.result.close();
});

test('closing during model load or a permission wait discards late success and any capture',async()=>{
  const f=fixture();
  const start=f.result.start();
  f.result.close();
  f.decoders[0].stdout.emit('data','{"type":"ready"}\n');
  await assert.rejects(start);
  assert.equal(f.devices.length,0);
  const g=fixture();
  const open=g.result.start();
  g.decoders[0].event({type:'ready'});
  g.result.close();
  g.devices[0].stderr.emit('data','friend:ready\n');
  await assert.rejects(open);
  assert.equal(g.devices[0].signalCode,'SIGKILL');
  assert.equal(g.decoders[0].signalCode,'SIGKILL');
  assert.deepEqual(g.events,[]);
});

test('stalled microphone, stalled decoder and a blocked hardware stop have bounded lifetimes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(), open=f.result.start();
  t.mock.timers.tick(45_001);
  await assert.rejects(open,{code:'assets'});
  assert.equal(f.devices.length,0);
  const g=fixture(), {mic,decoder}=await g.start();
  t.mock.timers.tick(8_001);
  assert.equal(mic.signalCode,'SIGKILL');
  assert.equal(decoder.signalCode,'SIGKILL');
  assert.equal(g.events.at(-1)?.type,'error');
  const h=fixture(), late=await h.start();
  late.decoder.event({type:'speech'});late.decoder.event({type:'partial',text:'未说完'});
  const finish=h.result.finish();
  t.mock.timers.tick(1_201);
  await finish;
  assert.equal(late.mic.signalCode,'SIGKILL');
  assert.equal(h.finals().length,0);
  const j=fixture(), stalled=await j.start();
  const stop=j.result.finish();
  stalled.mic.end(0);
  t.mock.timers.tick(8_001);
  await stop;
  assert.equal(stalled.decoder.signalCode,'SIGKILL');
});

test('late playback callbacks never stop a replacement, and speech while preparing TTS cancels it',async()=>{
  const f=fixture(),{mic,decoder}=await f.start();
  f.result.speak('第一段');
  f.result.speak('第二段');
  mic.stderr.write('friend:speaking:1\nfriend:spoken:1\n');
  assert.equal(f.events.some(e=>e.type==='speaking'&&e.active),false);
  decoder.event({type:'speech'});
  assert.deepEqual(mic.commands.map(c=>c.split(/[ \n]/u)[0]),['speak','silence','speak','silence']);
  mic.stderr.write('friend:speaking:2\n');
  assert.equal(f.events.at(-1)?.type,'speech');
  f.result.close();
});

test('only started playback reports natural completion and only the decision readout arms approval',async()=>{
  const f=fixture(),{mic,decoder}=await f.start();
  const marker=(kind:string,id:number)=>mic.stderr.write(`friend:${kind}:${id}\n`);
  const speak=(approval:boolean)=>f.result.speak('永久删除上月的十二条记录。',approval);
  function utterance(id:string,playbackId?:number,endMs=Date.now(),text='允许') {
    decoder.event({type:'speech'});
    decoder.event({type:'final',id,text,capture:playbackId ? {playbackId,endMs} : undefined});
  }
  speak(true);
  assert.match(mic.commands[0],/^speak 1 [^ ]+ approval\n$/u);
  marker('spoken',1);
  assert.deepEqual(f.events.at(-1),{type:'speaking',active:false,completed:false});
  utterance('no-audio',1);
  speak(false);
  marker('speaking',2);
  marker('spoken',2);
  assert.deepEqual(f.events.at(-1),{type:'speaking',active:false,completed:true});
  utterance('ordinary-readback',2);
  speak(true);
  marker('speaking',3);
  marker('playback-failed',3);
  assert.deepEqual(f.events.at(-1),{type:'speaking',active:false,completed:false});
  utterance('playback-error',3);
  speak(true);
  marker('speaking',4);
  marker('spoken',4);
  assert.deepEqual(f.events.at(-1),{type:'speaking',active:false,completed:true});
  // The original audio path still filters the 650 ms TTS decay. Wait out
  // that local echo guard, in addition to the native per-packet guard.
  await new Promise(resolve=>setTimeout(resolve,670));
  utterance('previous-generation',3);
  utterance('stale',4,Date.now()-10_000);
  utterance('future',4,Date.now()+10_000);
  utterance('unverified-input');
  utterance('delayed-echo',4,Date.now(),'永久删除');
  utterance('fresh',4);
  utterance('consent-with-action',4,Date.now(),'允许，删吧');
  f.result.stopSpeaking();
  utterance('after-interruption',4);
  assert.deepEqual(f.finals().filter(event=>event.approvalSafe).map(event=>event.id),['fresh','consent-with-action']);
  f.result.close();
});

test('readout watchdog never reports completion even if the playback callback arrives later',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(),{mic,decoder}=await f.start();
  f.result.speak('甲',true);
  mic.stderr.write('friend:speaking:1\n');
  t.mock.timers.tick(7_000);
  decoder.event({type:'level',level:0});
  t.mock.timers.tick(3_601);
  mic.stderr.write('friend:spoken:1\n');
  assert.deepEqual(f.events.filter(e=>e.type==='speaking'),[
    {type:'speaking',active:true},{type:'speaking',active:false,completed:false},
  ]);
  assert.equal(mic.commands.at(-1),'silence\n');
  f.result.close();
});
