import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { reportMessage } from '../src/pi/personal-delivery';
import type { Message } from '../src/pi/shared';
import { PersonalCallViews } from '../src/pi/personal-call-views';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceApproval } from '../src/pi/execution-approval';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';

type Surface='main'|'overlay';
type Control='mute'|'resume'|'finish'|'close';

function fixture(t:TestContext, approval=false) {
  let pending:VoiceApproval|undefined;
  const decisions:boolean[]=[],prompts:string[]=[],applied:number[]=[];
  let owner:string=randomUUID();
  let locked=false,work=false;
  let audio!:(event:ContinuousAudioEvent)=>void;
  const count={created:0,muted:0,resumed:0,closed:0,ended:0};
  const sent:string[]=[],spoken:string[]=[],messages:Message[]=[];
  const model=voiceFixture();
  const calls=new PersonalCallViews({
    interpret:model.interpret,
    allowed:id=>!locked&&id===owner,
    blocked:()=>work,
    ended:()=>count.ended++,
    messages:()=>messages,
    send:turn=>{
      sent.push(turn.text);
      if(approval)pending={pendingId:'one-review',actionId:'one-action',requestId:turn.requestId,
        version:'v36',expiresAt:Date.now()+5000,target:'旧版导出',consequence:'永久删除',count:36,unit:'份文件'};
    },
    actionTurn:approval?async()=>undefined:undefined,
    approval:approval?{
      pending:scope=>pending&&scope.requestIds.has(pending.requestId)?pending:undefined,
      decide(_scope,item,allow){
        if(item!==pending)return 'expired';
        pending=undefined;
        decisions.push(allow);applied.push(item.count!);
        return allow?'accepted':'rejected';
      },
      revoke(){pending=undefined;},
    }:undefined,
    device:emit=>{
      audio=emit;count.created++;
      return {async start(){},async finish(){},async resume(){count.resumed++;},
        mute(){count.muted++;},close(){count.closed++;},stopSpeaking(){},speak(text,review){
          if(review)prompts.push(text);else spoken.push(text);
        }};
    },
  },approval?undefined:4);
  t.after(()=>calls.service.close());
  function view(surface:Surface,user=owner) {
    const observer=randomUUID(), signals:VoiceSignal[]=[];
    let visible=true,focused=true;
    const endpoint={visible:()=>visible,focused:()=>focused,emit:(event:VoiceSignal)=>signals.push(event)};
    const joined=()=>signals.findLast(event=>event.type==='joined');
    return {observer,signals,endpoint,joined,
      observe:()=>calls.command(surface,{ownerId:user,token:observer,op:'observe'},endpoint),
      start:()=>calls.command(surface,{ownerId:user,token:randomUUID(),observer,op:'start'},endpoint),
      decide:(approvalId:string,decision:'allow'|'deny'='allow')=>calls.command(surface,{ownerId:user,token:joined()!.token,observer,op:'approval',approvalId,decision},endpoint),
      control:(op:Control,token?:string)=>calls.command(surface,{ownerId:user,token:token??joined()!.token,observer,op},endpoint),
      detach:()=>calls.command(surface,{ownerId:user,token:observer,op:'detach'},endpoint),
      focus:(value:boolean)=>{focused=value;},
      hide:()=>{visible=false;},
      state:()=>signals.findLast(event=>event.type==='state'),
    };
  }
  return {calls,model,count,sent,view,decisions,prompts,applied,spoken,messages,revise:(replace=false)=>{
      pending={...pending!,version:'v12',count:12,...(replace&&{pendingId:'second-review',actionId:'second-action'})};
    },input:(event:ContinuousAudioEvent)=>audio(event),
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

function delivery(delegationId:string,summary:string) {
  return reportMessage({id:randomUUID(),delegationId,at:Date.now(),items:[{
    title:'旧版导出',sessionId:'work',runId:'report',taskId:'export',matterId:'files',summary,status:'done',files:[],readSources:[],
  }]});
}

for(const first of ['main','overlay'] as const){
  test('036-V a short delivery stays visible after playback from '+first+' without a second read',async t=>{
    const f=fixture(t), main=f.view('main'), overlay=f.view('overlay');
    await main.observe();await overlay.observe();
    await (first==='main'?main:overlay).start();
    const result='已永久删除 12 份旧版导出。';
    f.input({type:'speech'});
    f.input({type:'final',id:'revised',text:'请核对上月的处理结果。'});
    await wait(25);
    const id=main.signals.findLast(e=>e.type==='accepted')!.requestId;
    f.messages.push(delivery(id,result),delivery('unrelated','另一个任务'));
    f.calls.service.changed();
    await wait(140);
    assert.deepEqual(f.spoken,[result]);
    f.input({type:'speaking',active:true});
    for(const v of [main,overlay])assert.equal(v.state()?.mode,'speaking');
    f.input({type:'speaking',active:false,completed:true});
    for(const v of [main,overlay]){
      assert.equal(v.state()?.mode,'listening');
      assert.equal(v.state()?.subtitle,result);
    }
    await overlay.detach();
    const reopened=f.view('overlay');
    await reopened.observe();
    f.calls.service.changed();
    await wait(130);
    assert.equal(reopened.joined()?.token,main.joined()?.token);
    assert.equal(reopened.state()?.subtitle,result);
    assert.equal(main.state()?.subtitle,result);
    assert.deepEqual(f.spoken,[result]);
    assert.equal(f.count.created,1);
    assert.equal(f.sent.length,1);
    if(first==='main')f.input({type:'speech'});
    else await reopened.control('mute');
    for(const v of [main,reopened])assert.notEqual(v.state()?.subtitle,result);
  });
}

test('036-V an ordinary answer arriving with an earlier delivery clears after playback',async t=>{
  const f=fixture(t), main=f.view('main');
  await main.observe();await main.start();
  for(const id of ['first','second']){
    f.input({type:'speech'});
    f.input({type:'final',id,text:'请查上个月的库存。'});
    await wait(25);
  }
  const turns=main.signals.filter(e=>e.type==='accepted');
  assert.equal(turns.length,2);
  f.messages.push(delivery(turns[0].requestId,'上次已处理。'),
    {id:'second',role:'user',at:Date.now(),text:'库存',personalTurn:{kind:'user',requestId:turns[1].requestId}},
    {id:'reply',role:'assistant',at:Date.now(),text:'还有 504 件。',finalAnswer:true});
  f.calls.service.changed();
  await wait(140);
  assert.deepEqual(f.spoken,['还有 504 件。']);
  f.input({type:'speaking',active:true});
  f.input({type:'speaking',active:false,completed:true});
  assert.equal(main.state()?.mode,'listening');
  assert.equal(main.state()?.subtitle,undefined);
});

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
  f.model.push({kind:'navigate',target:{kind:'page',page:2}},{kind:'navigate',target:{kind:'page',page:3}});
  f.input({type:'final',id:'page-main',text:'打开第二页。'});await wait(25);
  assert.equal(main.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(overlay.signals.filter(e=>e.type==='navigate').length,0);
  main.hide();
  await main.detach();
  f.input({type:'final',id:'page-overlay',text:'打开第三页。'});await wait(25);
  assert.equal(main.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(overlay.signals.filter(e=>e.type==='navigate').length,1);
  assert.equal(f.count.created,1);
});


async function pendingDecision(t:TestContext,first:Surface){
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const f=fixture(t,true), origin=f.view(first), other=f.view(first==='main'?'overlay':'main');
  await origin.observe();await origin.start();await other.observe();
  const advance=async(ms:number)=>{
    t.mock.timers.tick(ms);
    await new Promise<void>(r=>setImmediate(r));
  };
  const final=(text:string)=>f.input({type:'final',id:randomUUID(),text,approvalSafe:true});
  const played=()=>{
    f.input({type:'speaking',active:true});
    f.input({type:'speaking',active:false,completed:true});
  };
  final('永久删除旧版导出里的36份文件。');
  await advance(720);
  await advance(110);
  const latest=(view:typeof origin)=>view.signals.findLast(e=>e.type==='approval')?.approval;
  const original=latest(origin);
  assert.ok(original);
  assert.match(original.label,/36/);
  assert.equal(original.id,latest(other)?.id);
  played();
  f.input({type:'speech'});
  return {f,origin,other,advance,final,played,latest,original};
}

for(const first of ['overlay','main'] as const){
  for(const tail of ['允许','不同意','只删上个月的','旧按钮','静音段','再次开口'] as const){
    test('036-V '+first+' a new decision waits for its own answer · '+tail,async t=>{
      const {f,origin,other,advance,final,played,latest,original}=await pendingDecision(t,first);
      const words=tail==='允许'?'允许':tail==='只删上个月的'?tail:'不同意';
      if(tail==='再次开口')final('允许。');
      else f.input({type:'partial',text:words});
      f.revise(true);
      if(tail==='旧按钮')await assert.rejects(other.decide(original.id),/操作已变化/);
      if(tail==='静音段'||tail==='再次开口'){
        if(tail==='再次开口')f.input({type:'speech'});
        f.input({type:'silence'});
      }else{
        await advance(320);
        assert.equal(latest(origin)?.pendingId,'second-review');
        assert.equal(f.prompts.length,1,'must wait for the decoder to finish before playing 12');
        f.input({type:'partial',text:words});
        f.input({type:'final',text:words+'。',id:randomUUID(),approvalSafe:tail!=='不同意'});
      }
      await advance(1000);
      assert.equal(f.prompts.length,2);
      assert.match(f.prompts[1],/12/);
      assert.equal(latest(origin)?.pendingId,'second-review');
      assert.equal(latest(origin)?.id,latest(other)?.id);
      assert.equal(f.sent.length,1);
      assert.deepEqual(f.decisions,[]);
      played();
      const approve=tail==='允许'||tail==='旧按钮';
      f.input({type:'speech'});
      f.model.push(approve?{kind:'approve'}:tail==='只删上个月的'?{kind:'revise',route:'agent'}:{kind:'deny'});
      final(approve?'允许。':tail==='只删上个月的'?'只删上个月的。':'不同意。');
      await advance(720);
      assert.deepEqual(f.decisions,[approve]);
      assert.deepEqual(f.applied,[12]);
      assert.equal(f.sent.length,tail==='只删上个月的'?2:1);
      for(const view of [origin,other])assert.equal(view.signals.filter(e=>e.type==='approval'&&e.settledId==='second-review').length,1);
    });
  }
  for(const trigger of ['旧按钮','轮询','定稿结算','另一笔'] as const){
    test('036-V '+first+' stale spoken refusal cannot revoke a replacement · '+trigger,async t=>{
      const {f,origin,other,advance,final,latest,original:old}=await pendingDecision(t,first);
      f.model.push({kind:'deny'});
      final('不同意。');
      await advance(trigger==='轮询'?10:719);
      f.revise(trigger==='另一笔');
      if(trigger==='旧按钮'||trigger==='另一笔')await assert.rejects(other.decide(old.id),/操作已变化/);
      await advance(1000);
      const fresh=latest(origin);
      assert.ok(fresh);
      assert.match(fresh.label,/12/);
      assert.notEqual(fresh.id,old.id);
      assert.equal(fresh.pendingId,trigger==='另一笔'?'second-review':old.pendingId);
      assert.equal(fresh.id,latest(other)?.id);
      await assert.rejects(other.decide(old.id,'deny'),/操作已变化/);
      assert.equal(latest(other)?.id,fresh.id);
      assert.deepEqual(f.decisions,[]);
      await origin.decide(fresh.id,'deny');
      assert.deepEqual(f.decisions,[false]);
      assert.equal(f.sent.length,1);
    });
  }
  for(const outcome of ['允许','不允许','改口','点击取消','已执行再取消','版本变更','变更后取消'] as const){
    test('036-V '+first+' speech and a competing click · '+outcome,async t=>{
      const {f,origin,other,advance,final,original}=await pendingDecision(t,first);
      const changed=outcome==='版本变更'||outcome==='变更后取消';
      const cancel=outcome==='点击取消'||outcome==='变更后取消';
      const spoken=outcome==='不允许'?'不允许':outcome==='改口'?'只删上个月的':'允许';
      f.input({type:'partial',text:spoken});
      if(!cancel)assert.deepEqual(await other.decide(original.id),{approvalBusy:true});
      assert.equal(other.state()?.mode,'transcribing');
      assert.deepEqual(f.decisions,[]);
      f.model.push(outcome==='不允许'?{kind:'deny'}:outcome==='改口'?{kind:'revise',route:'agent'}:{kind:'approve'});
      final(spoken+'。');
      await advance(719);
      assert.deepEqual(f.decisions,[]);
      if(changed){
        f.revise();
        await assert.rejects(other.decide(original.id,cancel?'deny':'allow'),/操作已变化/);
        assert.equal(other.state()?.subtitle,'操作已变化');
        assert.equal(origin.state()?.subtitle,'操作已变化');
      }else if(cancel){
        assert.deepEqual(await other.decide(original.id,'deny'),{});
        assert.equal(other.state()?.subtitle,'已取消');
        assert.equal(origin.state()?.subtitle,'已取消');
        assert.deepEqual(f.decisions,[false]);
      }else if(outcome!=='已执行再取消'){
        assert.deepEqual(await other.decide(original.id),{approvalBusy:true});
      }
      await advance(1);
      const expected=changed?[]:[outcome==='允许'||outcome==='已执行再取消'];
      assert.deepEqual(f.decisions,expected);
      await assert.rejects(other.decide(original.id,'deny'),/操作已变化/);
      await assert.rejects(other.decide(original.id),/操作已变化/);
      await advance(900);
      assert.deepEqual(f.decisions,expected);
      if(cancel&&!changed)assert.equal(other.state()?.subtitle,'已取消');
      if(outcome==='已执行再取消')assert.equal(other.state()?.label,'执行中');
      assert.equal(f.sent.length,outcome==='改口'?2:1);
      assert.equal(f.count.created,1);
      for(const v of [origin,other]){
        const done=v.signals.filter(e=>e.type==='approval'&&e.settledId==='one-review');
        assert.equal(done.length,changed?0:1);
      }
    });
  }
}

test('036-V the owner refresh presents the voice decision before the shared composer can draw its fallback',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const f=fixture(t,true), main=f.view('main'), overlay=f.view('overlay');
  await main.observe();await overlay.observe();await overlay.start();
  const owner=main.joined()!.ownerId;
  f.input({type:'final',id:randomUUID(),text:'永久删除旧版导出里的36份文件。',approvalSafe:true});
  t.mock.timers.tick(720);
  await new Promise<void>(resolve=>setImmediate(resolve));
  const approvals=()=>main.signals.filter(e=>e.type==='approval'&&e.approval);
  assert.equal(f.sent.length,1);
  f.calls.service.changed('other-owner');
  assert.equal(approvals().length,0);
  // Host.changed(ticket.owner) is delivered before the 100ms history poll.
  t.mock.timers.tick(30);
  f.calls.service.changed(owner);
  assert.equal(approvals().length,1);
  const event=main.signals.findLast(e=>e.type==='approval');
  assert.equal(event?.approval?.pendingId,'one-review');
  assert.equal(overlay.signals.findLast(e=>e.type==='approval')?.approval?.id,event.approval.id);
  f.calls.service.changed(owner);
  t.mock.timers.tick(500);
  assert.equal(approvals().length,1);
  assert.equal(f.prompts.length,1);
  assert.deepEqual(f.decisions,[]);
});

for(const first of ['overlay','main'] as const)for(const finishFrom of ['main','overlay'] as const){
  test('036-V main restores twice on the same '+first+' call, then '+finishFrom+' finishes once',async t=>{
    const f=fixture(t),overlay=f.view('overlay');
    let main=f.view('main');
    await main.observe();await overlay.observe();
    await (first==='main'?main:overlay).start();
    const original=main.joined()!;
    await main.control('mute');
    await overlay.control('resume');
    let shown=true;
    const notifications:boolean[]=[];
    const sync=f.calls.mainWindowVisibility(()=>shown,v=>notifications.push(v));
    const observers=new Set([main.observer]);
    for(let i=0;i<2;i++){
      const old=main;
      shown=false;
      sync();sync(); // hide + minimize
      assert.equal(f.calls.visible('main',original.ownerId),false);
      assert.equal(f.count.muted,1);
      await assert.rejects(old.control('finish'),/通话已变化/);
      const partial='半句话'+i;
      f.input({type:'partial',text:partial});
      shown=true;
      sync();sync(); // show + restore
      main=f.view('main');
      main.focus(false);
      await main.observe();
      assert.equal(main.joined()?.token,original.token);
      assert.equal(main.joined()?.startedAt,original.startedAt);
      assert.equal(main.state()?.subtitle,partial);
      assert.equal(main.joined()?.observer,main.observer);
      assert(!observers.has(main.observer));
      observers.add(main.observer);
      await old.detach();
      await assert.rejects(old.control('close'),/通话已变化/);
      assert.equal(f.calls.visible('main',original.ownerId),true);
    }
    assert.deepEqual(notifications,[false,true,false,true]);
    assert.equal(f.count.created,1);
    assert.equal(f.count.resumed,1);
    assert.equal(f.count.muted,1);
    assert.equal(f.count.closed,0);
    await (finishFrom==='main'?main:overlay).control('finish');
    assert.equal(f.count.closed,1);
    assert.equal(f.count.ended,1);
    assert.equal(main.state()?.mode,'ended');
    assert.equal(overlay.state()?.mode,'ended');
  });
}

test('036-V native main hiding alone mutes once, restore cannot resume or reuse the old ticket',async t=>{
  const f=fixture(t),old=f.view('main'),current=f.view('main');
  let shown=true;
  const sync=f.calls.mainWindowVisibility(()=>shown,()=>{});
  await old.observe();await old.start();
  shown=false;sync();sync();
  assert.equal(f.count.muted,1);
  shown=true;sync();sync();
  await current.observe();
  assert.equal(current.state()?.mode,'muted');
  assert.equal(f.count.resumed,0);
  await old.detach();
  await assert.rejects(old.control('resume'),/通话已变化/);
  await current.control('resume');
  assert.equal(f.count.resumed,1);
  await current.control('finish');
  assert.equal(f.count.closed,1);
});

for(const reason of ['overlay ended','locked','changed account'] as const){
  test('036-V hidden main cannot restore a stale call or approval after '+reason,async t=>{
    const {f,original,origin,other}=await pendingDecision(t,'main');
    let shown=true;
    const sync=f.calls.mainWindowVisibility(()=>shown,()=>{});
    shown=false;sync();
    if(reason==='overlay ended')await other.control('finish');
    if(reason==='locked')f.lock();
    if(reason==='changed account')f.switchAccount();
    shown=true;sync();
    const restored=f.view('main');
    if(reason==='locked')await assert.rejects(restored.observe(),/通话已变化/);
    else await restored.observe();
    assert.deepEqual(restored.signals,[]);
    assert.equal(f.count.closed,1);
    assert.equal(f.count.resumed,0);
    await assert.rejects(origin.decide(original.id),/通话已变化/);
    assert.deepEqual(f.decisions,[]);
  });
}

test('036-V the last visible observer can register before native show is delivered',async t=>{
  const f=fixture(t),overlay=f.view('overlay'),early=f.view('main');
  let shown=false;
  const notifications:boolean[]=[];
  const sync=f.calls.mainWindowVisibility(()=>shown,v=>notifications.push(v));
  await overlay.observe();await overlay.start();
  shown=true;
  await early.observe(); // The page mounted while the native show is in flight.
  assert.equal(early.joined()?.token,overlay.joined()?.token);
  overlay.hide();await overlay.detach();
  assert.equal(f.count.muted,0);
  early.hide();shown=false;
  sync();sync();sync(); // show, hide and minimize now all observe hidden.
  assert.equal(f.count.muted,1);
  assert.deepEqual(notifications,[false]);
  shown=true;sync();sync();
  const restored=f.view('main');
  await restored.observe();
  assert.deepEqual(notifications,[false,true]);
  assert.equal(restored.state()?.mode,'muted');
  assert.equal(f.count.resumed,0);
  await early.detach();
  await assert.rejects(early.control('finish'),/通话已变化/);
  assert.equal(f.count.closed,0);
  await restored.control('finish');
  assert.equal(f.count.closed,1);
});
