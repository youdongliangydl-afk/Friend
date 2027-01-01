import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceApproval } from '../src/pi/execution-approval';
import { PersonalCallViews } from '../src/pi/personal-call-views';
import type { VoiceActionTurn } from '../src/pi/personal-voice-service';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';
import type { VoiceIntent, VoiceInterpretation, VoiceDispatch } from '../src/pi/voice-intent';

// Controllable model latency, not an ASR or model-accuracy test. Tool replies
// are chosen by the test, never by inspecting the user's text.
async function loop(t:TestContext,origin:'main'|'overlay'='main',route?:VoiceActionTurn) {
  t.mock.timers.enable({apis:['setTimeout','setInterval','Date'],now:Date.now()});
  const advance=async(ms=0)=>{
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve=>setImmediate(resolve));
  };
  const ownerId=randomUUID();
  const handles:Array<{input:VoiceInterpretation;resolve:(x:VoiceIntent|undefined)=>void}>=[];
  const turns:Array<{requestId:string;text:string;intent:VoiceDispatch}>=[];
  const answers:Array<{snapshot:VoiceApproval;allow:boolean}>=[];
  const effects:string[]=[];
  const prompts:string[]=[];
  const device={opened:0,closed:0};
  let locked=false,work=false,pending:VoiceApproval|undefined;
  let input!:(event:ContinuousAudioEvent)=>void;
  const calls=new PersonalCallViews({
    allowed:owner=>!locked&&owner===ownerId,blocked:()=>work,
    device:emit=>{
      input=emit;
      return {
        async start(){device.opened++},async finish(){},async resume(){},mute(){},close(){device.closed++},
        stopSpeaking(){},speak(text,isApproval){if(isApproval)prompts.push(text)},
      };
    },
    messages:()=>[],
    interpret:async input=>new Promise(resolve=>handles.push({input,resolve})),
    actionTurn:route??(async()=>undefined),
    send(turn){turns.push(turn);effects.push('send')},
    approval:{
      pending:scope=>pending&&scope.requestIds.has(pending.requestId)?pending:undefined,
      decide(_scope,snapshot,allow){
        if(snapshot!==pending)return 'expired';
        pending=undefined;
        answers.push({snapshot,allow});effects.push(allow?'allow':'deny');
        return allow?'accepted':'rejected';
      },
      revoke(scope){if(pending&&scope.requestIds.has(pending.requestId))pending=undefined},
    },
  },5);
  t.after(()=>calls.service.close());
  async function observe(surface:'main'|'overlay') {
    const observer=randomUUID();
    const signals:VoiceSignal[]=[];
    const endpoint={visible:()=>true,focused:()=>true,emit:(e:VoiceSignal)=>signals.push(e)};
    await calls.command(surface,{ownerId,token:observer,op:'observe'},endpoint);
    const token=()=>signals.findLast(e=>e.type==='joined')!.token;
    const approval=()=>signals.findLast(e=>e.type==='approval')?.approval;
    return {
      signals,token,approval,
      start:()=>calls.command(surface,{ownerId,token:randomUUID(),observer,op:'start'},endpoint),
      choose:(approvalId:string,decision:'allow'|'deny')=>
        calls.command(surface,{ownerId,token:token(),observer,op:'approval',approvalId,decision},endpoint),
      control:(op:'mute'|'close'|'finish'|'offline')=>calls.command(surface,{ownerId,token:token(),observer,op},endpoint),
    };
  }
  const a=await observe(origin);await a.start();
  const b=await observe(origin==='main'?'overlay':'main');
  assert.equal(a.token(),b.token());
  const say=async(text:string,safe=true,id:string=randomUUID())=>{
    input({type:'speech'});
    input({type:'final',id,text,approvalSafe:safe});
    await advance(5);
    return handles.at(-1)!;
  };
  const play=()=>{
    input({type:'speaking',active:true});
    input({type:'speaking',active:false,completed:true});
  };
  const offer=async(count:number,lifetime=90_000)=>{
    pending={actionId:randomUUID(),pendingId:randomUUID(),version:randomUUID(),requestId:turns.at(-1)!.requestId,
      target:'合成清单',consequence:'永久删除',count,unit:'项',expiresAt:Date.now()+lifetime};
    await advance(210);
    assert.ok(a.approval());
    assert.equal(a.approval()!.id,b.approval()!.id);
    return pending;
  };
  const prepare=async(lifetime?:number)=>{
    const first=await say('把旧清单里的过期条目清一清。');
    first.resolve({kind:'task',route:'agent'});await advance();
    assert.equal(turns.length,1);
    const snapshot=await offer(36,lifetime);
    play();
    return snapshot;
  };
  return {calls,handles,effects,prompts,device,input,say,a,b,offer,play,prepare,advance,turns,answers,
    lock(){locked=true},block(){work=true}};
}

for(const origin of ['main','overlay'] as const){
  for(const click of ['allow','deny'] as const){
    test('037 '+origin+' unresolved approval vs another view '+click,async t=>{
      const f=await loop(t,origin), snapshot=await f.prepare();
      const id=f.a.approval()!.id;
      const original='就照你读的这批办，没别的。';
      const reply=await f.say(original);
      assert.equal(reply.input.utterance,original);
      assert.equal(reply.input.callId,f.handles[0].input.callId);
      assert.deepEqual(reply.input.pending,{target:snapshot.target,count:36,unit:'项',consequence:'永久删除',spokenComplete:true});
      for(const secret of [snapshot.version,snapshot.actionId,snapshot.requestId,snapshot.pendingId])
        assert.ok(!JSON.stringify(reply.input).includes(secret!));
      assert.equal(f.answers.length,0);
      assert.deepEqual(await f.b.choose(id,click),click==='deny'?{}:{approvalBusy:true});
      assert.equal(reply.input.signal.aborted,click==='deny');
      reply.resolve({kind:'approve'});await f.advance();
      assert.deepEqual(f.answers,[{snapshot,allow:click==='allow'}]);
      assert.equal(f.device.opened,1);
      assert.equal(f.a.approval(),undefined);
      assert.equal(f.b.approval(),undefined);
      await assert.rejects(f.a.choose(id,'allow'));
      assert.equal(f.turns.length,1);
    });
  }
  test('037 '+origin+' new speech aborts model, correction retires the old scope before replacement',async t=>{
    const f=await loop(t,origin), old=await f.prepare();
    const first=await f.say('照这个来。');
    const replacement=await f.say('等一等，只有上个月那批。');
    assert.ok(first.input.signal.aborted);
    assert.deepEqual(replacement.input.segments,['照这个来。','等一等，只有上个月那批。']);
    first.resolve({kind:'approve'});await f.advance();
    assert.deepEqual(f.answers,[]);
    replacement.resolve({kind:'revise',route:'agent'});await f.advance();
    assert.deepEqual(f.effects,['send','deny','send']);
    assert.deepEqual(f.answers,[{snapshot:old,allow:false}]);
    assert.equal(f.turns[1].intent.kind,'revise');
    const updated=await f.offer(12);
    const early=await f.say('就这么定。',false);early.resolve({kind:'approve'});await f.advance();
    assert.equal(f.answers.length,1);
    f.play();
    const final=await f.say('照刚才那份清单办，就这十二笔。');
    final.resolve({kind:'approve'});await f.advance();
    assert.deepEqual(f.answers.at(-1),{snapshot:updated,allow:true});
    assert.equal(f.device.opened,1);
  });
}

for(const kind of ['approve','deny','revise'] as const){
  test('037 late '+kind+' never affects a new version or its readback',async t=>{
    const f=await loop(t);await f.prepare();
    const delayed=await f.say('刚才这一笔。');
    const next=await f.offer(12);
    assert.ok(delayed.input.signal.aborted);
    delayed.resolve(kind==='revise'?{kind,route:'agent'}:{kind});await f.advance();
    assert.deepEqual(f.effects,['send']);
    assert.equal(f.prompts.length,2);
    assert.equal(f.a.approval()?.pendingId,next.pendingId);
    f.play();
    const fresh=await f.say('这一版也不需要。');
    fresh.resolve({kind:'deny'});await f.advance();
    assert.deepEqual(f.answers,[{snapshot:next,allow:false}]);
  });
}
for(const cause of ['locked','work','expired','timeout','offline','close','finish','mute','lostFinal','invalid','failed','mixed'] as const){
  test('037 outstanding model decision fails closed on '+cause,async t=>{
    const f=await loop(t);
    await f.prepare(cause==='expired'?900:undefined);
    const answer=await f.say('照刚才那样执行。');
    switch(cause){
      case 'locked':f.lock();break;
      case 'work':f.block();break;
      case 'expired':await f.advance(1000);break;
      case 'timeout':await f.advance(30_001);assert.ok(answer.input.signal.aborted);break;
      case 'lostFinal':f.input({type:'speech'});f.input({type:'silence'});break;
      case 'invalid':answer.resolve({kind:'approve',route:'agent'} as unknown as VoiceIntent);break;
      case 'failed':answer.resolve(undefined);break;
      case 'mixed':answer.resolve({kind:'task',route:'agent'});break;
      default:await f.b.control(cause);
    }
    answer.resolve({kind:'approve'});await f.advance();
    assert.equal(f.answers.filter(x=>x.allow).length,0);
    assert.equal(f.turns.length,1);
    if(cause==='finish'||cause==='close')assert.equal(f.device.closed,1);
  });
}

test('037 a cloud failure or absent interpretation cannot route tasks, system commands or consent',async t=>{
  const f=await loop(t);
  for(const utterance of ['允许。','打开第二页。','挂断通话。','把资料发过去。','静音。']){
    const h=await f.say(utterance);
    h.resolve(undefined);await f.advance();
    assert.ok(f.calls.service.active);
    assert.equal(f.a.signals.filter(e=>e.type==='navigate'||e.type==='manual'||e.type==='accepted').length,0);
    assert.equal(f.a.signals.findLast(e=>e.type==='state')?.mode,'listening');
  }
  assert.deepEqual(f.effects,[]);
  assert.equal(f.handles.length,5);
});

for(const kind of ['query','clarify'] as const){
  test('037 '+kind+' re-reads only the same proposal and awaits a fresh, complete answer',async t=>{
    const f=await loop(t), item=await f.prepare();
    const original=f.a.approval()!.id;
    const turn=await f.say('你说有多少项来着？');
    turn.resolve({kind});await f.advance();
    assert.deepEqual(f.effects,['send']);
    assert.deepEqual(f.prompts,[f.prompts[0],f.prompts[0]]);
    assert.equal(f.b.approval()?.id,original);
    const early=await f.say('好吧。');
    assert.equal(early.input.pending?.spokenComplete,false);
    f.play();
    early.resolve({kind:'approve'});await f.advance();
    assert.deepEqual(f.effects,['send']);
    const fresh=await f.say('是这批没错，请处理。');
    fresh.resolve({kind:'approve'});await f.advance();
    assert.deepEqual(f.answers,[{snapshot:item,allow:true}]);
  });
}

for(const cause of ['timeout','failure','invalid','unrelated'] as const){
  test('037 '+cause+' leaves the same pending decision intact without inventing a refusal',async t=>{
    const f=await loop(t),item=await f.prepare();
    const h=await f.say('这批吗？');
    if(cause==='timeout')await f.advance(30_001);
    if(cause==='failure')h.resolve(undefined);
    if(cause==='invalid')h.resolve({kind:'approve',args:{scope:'all'}} as unknown as VoiceIntent);
    if(cause==='unrelated')h.resolve({kind:'task',route:'agent'});
    await f.advance();
    for(const view of [f.a,f.b]){
      assert.equal(view.approval()?.pendingId,item.pendingId);
      assert.notEqual(view.signals.findLast(e=>e.type==='state')?.subtitle,'已取消');
    }
    assert.deepEqual(f.effects,['send']);
    const deny=await f.say('这一批还是留下吧。');
    deny.resolve({kind:'deny'});await f.advance();
    assert.deepEqual(f.answers,[{snapshot:item,allow:false}]);
  });
}

test('037 only approved dispatch routes reach the Agent after an empty local response',async t=>{
  const f=await loop(t);
  for(const route of ['agent','desktop','workDesk','stopTask','fileCopies','localDelivery'] as const){
    const turn=await f.say('这是交办原话。');
    turn.resolve({kind:'task',route});await f.advance();
    assert.deepEqual(f.turns.at(-1)?.intent,{kind:'task',route});
  }
  for(const op of ['draft','revise','direct']){
    const turn=await f.say('这是外发草稿原话。');
    turn.resolve({kind:'task',route:'outgoing',args:{op}});await f.advance();
    assert.deepEqual(f.turns.at(-1)?.intent,{kind:'task',route:'outgoing',args:{op}});
  }
  const before=f.turns.length;
  for(const route of ['ticket','watch','roster','invitation','matter','outgoing'] as const){
    const turn=await f.say('这是仅限专用工具的原话。');
    turn.resolve({kind:'task',route,args:{op:'status'}});await f.advance();
    assert.equal(f.turns.length,before);
  }
});

for(const trigger of ['speech','partial','final'] as const){
  for(const plan of [
    {kind:'task',route:'outgoing',args:{op:'direct'}},
    {kind:'task',route:'invitation',args:{op:'update',delivery:'send'}},
    {kind:'task',route:'desktop',args:{operation:'note',draft:{op:'draft'}}},
  ] as const){
    test('037 '+trigger+' freezes '+plan.route+' before a delayed recipient lookup resumes',async t=>{
      let prior!:Parameters<VoiceActionTurn>[0];
      let release!:()=>void, delivered=0;
      const lookup=new Promise<void>(resolve=>{release=resolve});
      const f=await loop(t,'main',async turn=>{
        prior=turn;
        await lookup;
        if(turn.valid())delivered++;
        return undefined;
      });
      const task=await f.say('请按刚才那封邮件的内容通知对方。');
      task.resolve(plan);
      await f.advance();
      assert.equal(prior.valid(),true);
      if(trigger==='speech')f.input({type:'speech'});
      if(trigger==='partial')f.input({type:'partial',text:'再等'});
      if(trigger==='final')f.input({type:'final',id:randomUUID(),text:'再等等。'});
      const frozen=!prior.valid();
      if(trigger!=='final')f.input({type:'final',id:randomUUID(),text:'再等等。'});
      await f.advance(5);
      const decision=f.handles.at(-1)!;
      assert.equal(decision.input.utterance,'再等等。');
      release();
      await f.advance(1_000);
      assert.equal(delivered,0);
      assert.ok(frozen);
      decision.resolve({kind:'discard'});await f.advance();
      assert.equal(prior.valid(),false);
      assert.equal(f.turns.length,0);
    });
  }
}
test('037 a submitted delivery receipt survives a subsequent spoken interruption without a false cancellation',async t=>{
  let request!:Parameters<VoiceActionTurn>[0],release!:()=>void;
  const sending=new Promise<void>(resolve=>{release=resolve});
  const f=await loop(t,'overlay',async turn=>{
    request=turn;
    await sending;
    return '对方邮箱已接收。';
  });
  const task=await f.say('按刚才的内容发出去。');
  task.resolve({kind:'task',route:'outgoing',args:{op:'direct'}});await f.advance();
  const second=await f.say('算了，先等一等。');
  assert.ok(f.calls.service.announce(request.ownerId,request.callId,'receipt','对方邮箱已接收。'));
  release();await f.advance();
  second.resolve({kind:'discard'});await f.advance();
  assert.equal(f.turns.length,0);
  for(const view of [f.a,f.b]){
    const captions=view.signals.filter(x=>x.type==='state').map(x=>x.subtitle);
    assert.ok(!captions.some(text=>text?.includes('已取消')));
    assert.equal(captions.filter(text=>text==='对方邮箱已接收。').length,1);
  }
});
