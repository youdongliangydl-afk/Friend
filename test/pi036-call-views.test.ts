import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { PersonalCallViews } from '../src/pi/personal-call-views';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';

type Surface='main'|'overlay';
type Control='mute'|'resume'|'finish'|'close';

function fixture(t:TestContext) {
  let owner:string=randomUUID();
  let locked=false,work=false;
  let audio!:(event:ContinuousAudioEvent)=>void;
  const count={created:0,muted:0,resumed:0,closed:0,ended:0};
  const sent:string[]=[];
  const calls=new PersonalCallViews({
    allowed:id=>!locked&&id===owner,
    blocked:()=>work,
    ended:()=>count.ended++,
    messages:()=>[],
    send:turn=>sent.push(turn.text),
    device:emit=>{
      audio=emit;count.created++;
      return {async start(){},async finish(){},async resume(){count.resumed++;},
        mute(){count.muted++;},close(){count.closed++;},stopSpeaking(){},speak(){}};
    },
  },4);
  t.after(()=>calls.service.close());
  function view(surface:Surface,user=owner) {
    const observer=randomUUID(), signals:VoiceSignal[]=[];
    let visible=true,focused=true;
    const endpoint={visible:()=>visible,focused:()=>focused,emit:(event:VoiceSignal)=>signals.push(event)};
    const joined=()=>signals.findLast(event=>event.type==='joined');
    return {observer,signals,endpoint,joined,
      observe:()=>calls.command(surface,{ownerId:user,token:observer,op:'observe'},endpoint),
      start:()=>calls.command(surface,{ownerId:user,token:randomUUID(),observer,op:'start'},endpoint),
      control:(op:Control,token?:string)=>calls.command(surface,{ownerId:user,token:token??joined()!.token,observer,op},endpoint),
      detach:()=>calls.command(surface,{ownerId:user,token:observer,op:'detach'},endpoint),
      focus:(value:boolean)=>{focused=value;},
      hide:()=>{visible=false;},
      state:()=>signals.findLast(event=>event.type==='state'),
    };
  }
  return {calls,count,sent,view,input:(event:ContinuousAudioEvent)=>audio(event),
    work:(value:boolean)=>{work=value;},
    lock(){locked=true;calls.service.close();},
    switchAccount(){calls.service.close();owner=randomUUID();locked=false;},
  };
}

for(const first of ['main','overlay'] as const){
  test('036-V starts in '+first+' and shares a single stream and controls with both views',async t=>{
    const f=fixture(t), a=f.view(first), b=f.view(first==='main'?'overlay':'main');
    await Promise.all([a.observe(),b.observe()]);
    await Promise.all([a.start(),b.start()]);
    const joined=a.joined();
    assert.ok(joined);
    assert.equal(f.count.created,1);
    assert.equal(b.joined()?.token,joined.token);
    assert.equal(b.joined()?.startedAt,joined.startedAt);
    await Promise.all([a.control('mute'),b.control('mute')]);
    assert.equal(f.count.muted,1);
    assert.equal(a.state()?.mode,'muted');
    assert.equal(b.state()?.mode,'muted');
    await Promise.all([b.control('resume'),a.control('resume')]);
    assert.equal(f.count.resumed,1);
    assert.equal(a.state()?.mode,'listening');
    assert.equal(b.state()?.mode,'listening');
    await b.control('finish');
    assert.equal(a.state()?.mode,'ended');
    assert.equal(b.state()?.mode,'ended');
    assert.deepEqual(f.count,{created:1,muted:1,resumed:1,closed:1,ended:1});
  });
}

test('036-V a view mounted mid-utterance gets the partial and leaves one final request',async t=>{
  const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();
  await main.start();
  f.input({type:'speech'});
  f.input({type:'partial',text:'请查看本月'});
  await overlay.observe();
  assert.equal(overlay.state()?.subtitle,'请查看本月');
  assert.equal(overlay.joined()?.token,main.joined()?.token);
  f.input({type:'partial',text:'请查看本月进度'});
  assert.equal(main.state()?.subtitle,'请查看本月进度');
  assert.equal(overlay.state()?.subtitle,'请查看本月进度');
  f.input({type:'final',id:'first-turn',text:'请查看本月进度。'});
  await wait(25);
  assert.deepEqual(f.sent,['【语音转写】请查看本月进度。']);
  assert.equal(f.count.created,1);
});

test('036-V a replaced renderer or ended call cannot send stale commands or remove the fresh view',async t=>{
  const f=fixture(t), old=f.view('main'), fresh=f.view('main');
  await old.observe();
  await old.start();
  const first=old.joined()!.token;
  await fresh.observe();
  await assert.rejects(old.control('close'),/通话已变化/u);
  await old.detach();
  assert.equal(f.count.muted,0);
  await fresh.control('finish');
  await fresh.start();
  assert.notEqual(fresh.joined()?.token,first);
  await assert.rejects(fresh.control('mute',first),/通话已变化/u);
  assert.equal(f.count.muted,0);
});

test('036-V Work blocks a new Personal start and resume; focus alone never ends the current call',async t=>{
  const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();
  await overlay.observe();
  f.work(true);
  await assert.rejects(main.start(),/语音输入/u);
  assert.equal(f.count.created,0);
  f.work(false);
  await overlay.start();
  main.focus(false);
  await main.control('mute');
  f.work(true);
  await assert.rejects(overlay.control('resume'),/语音输入/u);
  assert.equal(f.count.resumed,0);
  f.work(false);
  await overlay.control('resume');
  assert.equal(main.state()?.mode,'listening');
  assert.equal(f.count.created,1);
});

test('036-V only the last visible view disappearing mutes and a remount preserves the call',async t=>{
  const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();
  await overlay.observe();
  await overlay.start();
  const old=overlay.joined();
  main.hide();
  await main.detach();
  assert.equal(f.count.muted,0);
  overlay.hide();
  await overlay.detach();
  assert.equal(f.count.muted,1);
  const restored=f.view('main');
  await restored.observe();
  assert.equal(restored.joined()?.token,old?.token);
  assert.equal(restored.joined()?.startedAt,old?.startedAt);
  assert.equal(restored.state()?.mode,'muted');
  assert.equal(f.count.resumed,0);
  await restored.control('resume');
  assert.equal(f.count.resumed,1);
  assert.equal(f.count.created,1);
});

test('036-V lock and account invalidation close the stream and reject old subscriptions',async t=>{
  const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();
  await overlay.observe();
  await main.start();
  f.lock();
  assert.equal(main.state()?.mode,'ended');
  assert.equal(overlay.state()?.mode,'ended');
  await assert.rejects(main.start(),/通话已变化/u);
  await assert.rejects(overlay.observe(),/通话已变化/u);
  f.switchAccount();
  await assert.rejects(main.control('resume'),/通话已变化/u);
  const newUser=f.view('overlay');
  await newUser.observe();
  await newUser.start();
  assert.notEqual(newUser.joined()?.token,overlay.joined()?.token);
  assert.notEqual(newUser.joined()?.ownerId,overlay.joined()?.ownerId);
  assert.equal(main.state()?.mode,'ended');
  assert.equal(f.count.created,2);
});

test('036-V a delayed activation cannot start a call for a replaced observer',async t=>{
  const f=fixture(t), old=f.view('main'), fresh=f.view('main');
  await old.observe();
  old.focus(false);
  const starting=old.start();
  await fresh.observe();
  old.focus(true);
  await assert.rejects(starting,/当前窗口重试/u);
  assert.equal(f.count.created,0);
  await fresh.start();
  assert.equal(f.count.created,1);
  assert.equal(old.joined(),undefined);
});

test('036-V a spoken navigation is delivered to one visible view',async t=>{
  const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();
  await overlay.observe();
  await overlay.start();
  f.input({type:'final',id:'page-main',text:'打开第二页。'});
  assert.equal(main.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(overlay.signals.filter(e=>e.type==='navigate').length,0);
  main.hide();
  await main.detach();
  f.input({type:'final',id:'page-overlay',text:'打开第三页。'});
  assert.equal(main.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(overlay.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(f.count.created,1);
});
