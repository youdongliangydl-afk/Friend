import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { nativeWindow } from '../src/pi/doro-native';
import { freefallRevision } from '../src/pi/freefall';
import { FreefallTicket } from '../src/pi/freefall-ticket';
import { type VoiceActionRequest,type VoiceInvitationTarget,type VoiceSignal } from '../src/pi/personal-voice-contract';
import { PersonalVoiceService, type VoiceActionTurn } from '../src/pi/personal-voice-service';

type Action = Parameters<VoiceActionTurn>[0];

async function fixture(route:(turn:Action)=>Promise<string|undefined>, options:{
  takeOver?:(owner:string)=>boolean; end?:(owner:string,callId:string,stopOnly?:boolean)=>void;
  invitation?:VoiceInvitationTarget;
}={}) {
  const ownerId=randomUUID();
  const started:Action[]=[], forwarded:string[]=[], speech:string[]=[], events:VoiceSignal[]=[];
  const ended:{callId:string;stopOnly?:boolean}[]=[];
  let microphone:(event:ContinuousAudioEvent)=>void=()=>{};
  let keys={ownerId,token:randomUUID()};
  const model=voiceFixture();
  const voice=new PersonalVoiceService({
    interpret:model.interpret,
    device:emit=>{
      microphone=emit;
      return {start:async()=>{},resume:async()=>{},mute(){},stopSpeaking(){emit({type:'speaking',active:false})},
        close(){},finish:async()=>{},speak(text){speech.push(text);emit({type:'speaking',active:true})}};
    },
    allowed:id=>id===ownerId,startAllowed:()=>true,messages:()=>[],emit:event=>events.push(event),
    send:turn=>forwarded.push(turn.text), takeOver:options.takeOver,
    verifyInvitation:(owner,target)=>owner===ownerId&&options.invitation?.id===target.id&&options.invitation.version===target.version,
    actionTurn:turn=>{started.push(turn);return route(turn)},
    endVoiceDesktop:(owner,_requests,callId,stopOnly)=>{ended.push({callId,stopOnly});options.end?.(owner,callId,stopOnly)},
  },15);
  const initial=options.invitation?{invitation:options.invitation}:{reference:{matterId:'invitation'}};
  await voice.command({...keys,op:'start',...initial});
  return {
    voice,model,ownerId,started,forwarded,speech,events,ended,
    say:(text:string)=>microphone({type:'final',id:randomUUID(),text}),
    audio:(event:ContinuousAudioEvent)=>microphone(event),
    command:(op:'finish'|'mute'|'offline'|'online'|'resume')=>voice.command({...keys,op}),
    context:(reference:Extract<VoiceActionRequest,{op:'context'}>['reference'])=>voice.command({...keys,op:'context',reference}),
    reopen:(args:Partial<Extract<VoiceActionRequest,{op:'start'}>>={})=>{
      keys={ownerId,token:randomUUID()};return voice.command({...args,...keys,op:'start'});
    },
  };
}

test('P05 one settled correction prepares the updated draft, with the same readback after playback',async()=>{
  const t=await fixture(async turn=>{
    assert.ok(turn.valid());
    assert.equal(turn.reference.matterId,'invitation');
    return '改成 13:45，草稿已更新。';
  });
  t.model.push({kind:'task',route:'invitation',args:{op:'create',recipient:'林可',time:'13:45'}});
  t.say('帮我邀林可周六13:30碰面。');
  t.audio({type:'speech'});
  t.say('等一下，改成13:45。');
  await wait(45);
  assert.equal(t.started.length,1);
  assert.equal(t.started[0].text,'帮我邀林可周六13:30碰面。，等一下，改成13:45。');
  assert.deepEqual(t.model.inputs[0].segments,['帮我邀林可周六13:30碰面。','等一下，改成13:45。']);
  assert.deepEqual(t.started[0].intent,{kind:'task',route:'invitation',args:{op:'create',recipient:'林可',time:'13:45'}});
  assert.deepEqual(t.forwarded,[]);
  assert.deepEqual(t.speech,['改成 13:45，草稿已更新。']);
  assert.equal(t.voice.currentCall(t.ownerId,t.started[0].requestId),t.started[0].callId);
  t.audio({type:'speaking',active:false});
  assert.equal(t.events.filter(e=>e.type==='state').at(-1)?.subtitle,'改成 13:45，草稿已更新。');
  t.voice.close();
});

test('new speech and mute prevent a stale shortcut commit or fallback',async()=>{
  const resolvers:((text:string|undefined)=>void)[]=[];
  const t=await fixture(turn=>new Promise(resolve=>{
    assert.ok(turn.valid());resolvers.push(resolve);
  }));
  t.say('帮我约林可。');await wait(45);
  t.audio({type:'speech'});
  resolvers[0](undefined);
  await wait(20);
  assert.deepEqual(t.forwarded,[]);
  t.say('改成周六下午一点四十五。');await wait(45);
  assert.ok(t.started[0].signal.aborted);
  await t.command('mute');
  assert.ok(t.started[1].signal.aborted);
  resolvers[1]('草稿已更新。');await wait(20);
  assert.deepEqual(t.forwarded,[]);
  assert.deepEqual(t.speech,[]);
  t.voice.close();
});

test('P09 the verified receipt is spoken once in its originating call only',async()=>{
  const t=await fixture(async()=> '邀约草稿已准备。');
  t.say('帮我约林可。');await wait(45);
  const {callId,requestId}=t.started[0];
  assert.equal(t.voice.currentCall(t.ownerId,requestId),callId);
  assert.equal(t.voice.currentCall(t.ownerId,randomUUID()),undefined);
  assert.equal(t.voice.announce(randomUUID(),callId,'receipt','错误的对象。'),false);
  assert.equal(t.voice.announce(t.ownerId,randomUUID(),'receipt','其他通话。'),false);
  assert.equal(t.voice.announce(t.ownerId,callId,'receipt','林可的邮件已提交，约周六 13:45。'),true);
  assert.equal(t.voice.announce(t.ownerId,callId,'receipt','重复播报。'),false);
  assert.equal(t.speech.length,1);
  t.audio({type:'speaking',active:false});await wait(20);
  assert.deepEqual(t.speech,['邀约草稿已准备。','林可的邮件已提交，约周六 13:45。']);
  await t.command('finish');
  await t.reopen();
  assert.equal(t.voice.announce(t.ownerId,callId,'late','迟到的回执。'),false);
  assert.deepEqual(t.ended,[{callId,stopOnly:false}]);
  t.voice.close();
});

test('unmatched external speech falls back to manual review while the whole-matter pause reaches the shortcut',async()=>{
  const t=await fixture(async turn=>turn.text.includes('暂停这个邀约')?'邀约已暂停。':undefined);
  t.say('暂停这个邀约。');await wait(45);
  assert.ok(t.speech.includes('邀约已暂停。'));
  t.model.push({kind:'interrupt'});
  t.say('别念了。');await wait(45);
  assert.equal(t.started.length,1);
  t.model.push({kind:'review'},{kind:'approve'});
  t.say('把新版发送给林可。');await wait(45);
  t.say('好，发送。');await wait(45);
  assert.deepEqual(t.forwarded,[]);
  assert.equal(t.events.filter(e=>e.type==='manual').at(-1)?.text,'把新版发送给林可。');
  t.voice.close();
});

test('ticket codes stay out of captions, shortcuts and model turns',async()=>{
  const t=await fixture(async()=>undefined);
  t.audio({type:'partial',text:'取票码是 458611'});
  t.say('取票码是 458611。');await wait(45);
  assert.ok(!JSON.stringify(t.events).includes('458611'));
  assert.deepEqual(t.started,[]);
  assert.deepEqual(t.forwarded,[]);
  t.voice.close();
});

test('P22 calling for silence leaves the active action running and shows its result without speech',async()=>{
  let complete:(text:string)=>void=()=>{};
  const t=await fixture(()=>new Promise(resolve=>{complete=resolve}));
  t.say('看看这张票从哪里进场。');await wait(45);
  t.audio({type:'speech'});
  t.model.push({kind:'interrupt'});
  t.say('别念了。');
  assert.equal(t.started[0].signal.aborted,false);
  complete('从东门进。');await wait(20);
  assert.deepEqual(t.speech,[]);
  assert.equal(t.events.filter(e=>e.type==='state').at(-1)?.subtitle,'从东门进。');
  t.voice.close();
});

test('P28 taking over aborts the current request, keeps recovery in the same call, and hangup invalidates both',async()=>{
  const t=await fixture(({signal})=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>resolve('旧查询已取消。'),{once:true});
  }),{takeOver:()=>true});
  t.say('看看这张票从哪里进场。');await wait(45);
  const {callId,recheckValid,signal}=t.started[0];
  assert.equal(recheckValid(),false);
  t.model.push({kind:'takeover'});
  t.say('我来接手。');await wait(20);
  assert.ok(signal.aborted);
  assert.equal(recheckValid(),true);
  assert.deepEqual(t.ended,[{callId,stopOnly:true}]);
  assert.deepEqual(t.speech,[]);
  await t.command('finish');
  assert.equal(recheckValid(),false);
  assert.deepEqual(t.forwarded,[]);
  assert.ok(t.ended.some(item=>item.callId===callId&&!item.stopOnly));
});

test('P28 explicit takeover stays local even when no native action is running',async()=>{
  const t=await fixture(async()=>undefined,{takeOver:()=>false});
  t.model.push({kind:'takeover'});
  t.say('我来接手。');await wait(45);
  assert.deepEqual(t.started,[]);
  assert.deepEqual(t.forwarded,[]);
  assert.equal(t.events.filter(e=>e.type==='state').at(-1)?.subtitle,'没有正在操作的窗口');
  t.voice.close();
});

test('P24–P27 the VoiceService keeps a real ticket subturn in the same simulated call through approval and readback',async()=>{
  const provider={bundleId:'org.example.ticket-demo',teamId:'EXAMPLE999'};
  const row={key:'a'.repeat(64),title:'东馆周六特展',session:'周六 14:00 入场'};
  let opens=0;
  const native:typeof nativeWindow=async(action,args,signal,ready)=>{
    if(action==='status')return {freefall:{ready:true,revision:freefallRevision,native:true},
      accessibility:true,inputMonitoring:true,inputPosting:true};
    if(action==='ticketProbe')return {...provider,pid:2,window:'window-demo1',app:'票夹',title:'我的预约',
      tickets:[{...row,canOpen:!opens}],...(opens&&args.ticketKey===row.key&&{entry:'东馆南门'})};
    if(action==='watchInput')return new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>reject(Error('Stopped')),{once:true});ready?.();
    });
    assert.equal(action,'ticketOpen');
    assert.equal(args.ticketKey,row.key);
    opens++;
    return {ok:true,events:3,route:'freefall',freefall:freefallRevision,dryRun:false};
  };
  const ticket=new FreefallTicket(Date.now,native,()=>true,()=>{},[provider]);
  const t=await fixture(async turn=>(await ticket.voice({...turn,local:true}))?.text,{
    takeOver:owner=>ticket.takeOver(owner),
    end:(owner,callId,stopOnly)=>ticket.endVoice(owner,callId,stopOnly),
  });
  t.model.push({kind:'task',route:'ticket',args:{day:'周六'}},{kind:'task',route:'ticket',args:{thisTicket:true}});
  t.say('周六去看展，从哪个门进？');await wait(45);
  const operation=ticket.activity(t.ownerId);
  assert.equal(operation?.ticket?.stage,'review');
  assert.equal(opens,0);
  ticket.settings({ownerId:t.ownerId,action:'freefallAllow',token:operation!.token,rememberTicket:true});
  await wait(20);
  assert.equal(opens,1);
  assert.deepEqual(t.speech,['周六 14:00 入场，从东馆南门进。']);
  assert.equal(ticket.permission(t.ownerId)?.status,'active');
  t.audio({type:'speaking',active:false});
  t.say('再查一下这张票，从哪里进场？');await wait(45);
  assert.equal(t.started[0].callId,t.started[1].callId);
  assert.equal(opens,1);
  assert.equal(t.speech.length,2);
  assert.deepEqual(t.forwarded,[]);
  await t.command('finish');
  assert.notEqual(ticket.permission(t.ownerId)?.status,'active');
});

test('P05 a card-scoped call supplies only the selected invitation ID and version with the first successful answer',async()=>{
  const invitation={id:'invitation-A',version:4};
  const rows=new Map([['invitation-A','13:30'],['invitation-B','16:00']]);
  const t=await fixture(async turn=>{
    if(!turn.invitation)return;
    rows.set(turn.invitation.id,'13:45');
    return '改成 13:45，草稿已更新。';
  },{invitation});
  await t.context({matterId:'invitation-B'});
  t.model.push({kind:'task',route:'invitation',args:{op:'update',time:'13:45'}});
  t.say('就在附近，改成一点四十五。');await wait(45);
  assert.deepEqual(t.started[0].invitation,invitation);
  assert.deepEqual(t.model.inputs[0].boundInvitation,invitation);
  assert.deepEqual(t.started[0].reference,{});
  assert.deepEqual([...rows.values()],['13:45','16:00']);
  assert.deepEqual(t.forwarded,[]);
  t.say('帮我看下一份报告。');await wait(45);
  assert.equal(t.started[1].invitation,undefined);
  assert.equal(t.model.inputs[1].boundInvitation,undefined);
  assert.equal(t.forwarded.length,1);
  t.voice.close();
});

test('P05 a missed scoped answer stays scoped, and hanging up cannot send its transcript to another route',async()=>{
  const invitation={id:'invitation-A',version:4};
  const t=await fixture(async()=>undefined,{invitation});
  t.model.push({kind:'task',route:'invitation'},{kind:'task',route:'invitation'},{kind:'finish'});
  t.say('当前这句话不是补充。');await wait(45);
  t.say('还有这句。');await wait(45);
  assert.deepEqual(t.started.map(turn=>turn.invitation),[invitation,invitation]);
  assert.deepEqual(t.forwarded,[]);
  t.say('改成一点四十五，挂断通话。');await wait(45);
  assert.equal(t.voice.active,false);
  assert.deepEqual(t.forwarded,[]);
  await assert.rejects(t.reopen({invitation:{...invitation,version:3}}),/邀约已变化/u);
  await assert.rejects(t.reopen({invitation,reference:{matterId:'invitation-B'}}),/邀约已变化/u);
  await t.reopen();
  t.say('现在帮我写一份报告。');await wait(45);
  assert.equal(t.started[2].invitation,undefined);
  t.voice.close();
});
