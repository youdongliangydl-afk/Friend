import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import { decisionPrompt } from '../src/pi/personal-voice-decision';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import { bindVoiceApprovals, workVoiceDecide, workVoicePending, workVoiceRevoke,
  type VoiceApprovalScope } from '../src/pi/execution-approval';
import { ExecutionReviews } from '../src/pi/execution-review';
import type { Pending } from '../src/pi/shared';

const original='永久删除旧版导出里的36份文件。';
async function call(t:TestContext, waitForReview=true){
  const keys={ownerId:randomUUID(),token:randomUUID()};
  const bridge={}, reviews=new ExecutionReviews();
  const signals:VoiceSignal[]=[],heard:string[]=[],inputs:string[]=[],actions:number[]=[];
  let pending:Pending|undefined, request='',version=0,allowed=true;
  let emit!:(event:ContinuousAudioEvent)=>void;
  const origin=()=>({owner:keys.ownerId,source:request,task:request,authority:String(version),workspace:process.cwd()});
  const current=(scope:VoiceApprovalScope)=>pending && reviews.current(pending,origin()) && reviews.matchesVoice(pending,scope)
    ? reviews.voice(pending,scope):undefined;
  bindVoiceApprovals(bridge,{
    pending:current,
    decide(scope,snapshot,allow) {
      if(!pending||current(scope)!==snapshot)return 'expired';
      const granted=reviews.finish(pending,allow);
      pending=undefined;
      if(granted)actions.push(snapshot.count!);
      return granted?'accepted':'rejected';
    },
    revoke(scope) {reviews.revoke(scope);pending=undefined;},
  });
  function review(count:number){
    const paths=Array.from({length:count},(_,i)=>'旧版导出/'+(i+1)+'.csv');
    pending={id:randomUUID(),kind:'approval',tool:'mcp_call',risk:'external',target:'files/delete_files',
      title:'文件',detail:JSON.stringify({permanent:true,folder:'旧版导出',paths,version:'export-v'+count}),callId:randomUUID()};
    assert.equal(reviews.prepare(pending,origin()),'critical');
  }
  const model=voiceFixture({kind:'task',route:'agent'});
  let nextCount=36;
  const service=new PersonalVoiceService({
    interpret:model.interpret,
    allowed:owner=>allowed&&owner===keys.ownerId,startAllowed:()=>allowed,
    device:push=>{emit=push;return {async start(){},async finish(){},async resume(){},close(){},mute(){},stopSpeaking(){},
      speak(text,isApproval){if(isApproval)heard.push(text);}};},
    send:turn=>{inputs.push(turn.text);request=turn.requestId;review(nextCount);},
    approval:{pending:s=>workVoicePending(bridge,s),decide:(s,x,ok)=>workVoiceDecide(bridge,s,x,ok),revoke:s=>workVoiceRevoke(bridge,s)},
    emit:e=>signals.push(e),messages:()=>[],actionTurn:async()=>undefined,
    takeOver:()=>true,
  },3);
  t.after(()=>service.close());
  await service.command({...keys,op:'start'});
  const say=async(text:string,approvalSafe=true,id:string=randomUUID(),onset=true)=>{
    if(onset)emit({type:'speech'});
    emit({type:'final',text,id,approvalSafe});
    await wait(15);
  };
  const complete=(completed=true)=>{emit({type:'speaking',active:true});emit({type:'speaking',active:false,completed});};
  const card=()=>signals.filter(e=>e.type==='approval').at(-1)?.approval;
  const next=async(n:number)=>{
    for(let i=0;i<100&&heard.length<n;i++)await wait(10);
    assert.equal(heard.length,n);assert.ok(card());
  };
  await say(original);if(waitForReview)await next(1);
  return {keys,service,actions,signals,heard,inputs,say,complete,next,card,emit,model,
    changeCount:(n:number)=>{nextCount=n},
    mutate(){version++},lock(){allowed=false},pending:()=>pending};
}
test('036 actual Work review snapshot is consumed once, not copied or reissued',async t=>{
  const f=await call(t);
  assert.match(f.heard[0],/旧版导出.*36.*永久删除/u);
  assert.equal(f.heard[0].match(/36/gu)?.length,1);
  assert.ok(!f.signals.some(e=>e.type==='manual'));
  const old=f.card()!.id;
  f.complete();
  f.model.push({kind:'approve'},{kind:'approve'});
  await f.say('允许，删吧。',true,'a');
  await f.say('允许，删吧。',true,'a');
  await f.say('确认。');
  assert.deepEqual(f.actions,[36]);assert.equal(f.inputs.length,1);
  await assert.rejects(f.service.command({...f.keys,op:'approval',approvalId:old,decision:'allow'}));
});
test('036 exact rejection consumes only the proposed action',async t=>{
  const f=await call(t);f.complete();f.model.push({kind:'deny'},{kind:'approve'});await f.say('不允许。');await f.say('允许。');
  assert.equal(f.pending(),undefined);assert.deepEqual(f.actions,[]);assert.equal(f.inputs.length,1);
});
test('036 scope correction must get its own complete announcement and consent',async t=>{
  const f=await call(t);const first=f.card()!.id;f.complete();
  f.changeCount(12);f.model.push({kind:'revise',route:'agent'},{kind:'approve'},{kind:'approve'});
  await f.say('只删上个月的。');await f.next(2);
  assert.match(f.heard[1],/旧版导出.*12.*永久删除/u);assert.notEqual(f.card()!.id,first);
  await assert.rejects(f.service.command({...f.keys,op:'approval',approvalId:first,decision:'allow'}));
  await f.say('确认。',false);assert.deepEqual(f.actions,[]);
  f.complete();await f.say('确认。');assert.deepEqual(f.actions,[12]);assert.equal(f.inputs.length,2);
});
test('036 no approval on echo, untrusted media, stale final or interrupted playback',async t=>{
  const f=await call(t);f.complete(false);f.model.push({kind:'approve'},{kind:'approve'},{kind:'approve'});
  await f.say('允许。');await f.say('确认。',false);await f.say('允许。',true,'late',false);
  assert.deepEqual(f.actions,[]);assert.equal(f.inputs.length,1);
});
for(const op of ['mute','finish','close','offline','lock','takeOver','version','context','replayed','untrusted','mistaken'] as const){
  test('036 old confirmation cannot escape '+op,async t=>{
    const f=await call(t);f.complete();
    f.model.push(op==='takeOver'?{kind:'takeover'}:op==='mistaken'?{kind:'clarify'}:{kind:'approve'},{kind:'approve'});
    if(op==='lock')f.lock();
    else if(op==='takeOver')await f.say('我来接手');
    else if(op==='version')f.mutate();
    else if(op==='context')await f.service.command({...f.keys,op,reference:{taskId:'other'}});
    else if(op==='replayed'){await f.say('允许。',true,'old',false);}
    else if(op==='untrusted'){await f.say('允许。',false);}
    else if(op==='mistaken'){await f.say('之山上个月的。');}
    else await f.service.command({...f.keys,op});
    if(op==='mute')await f.service.command({...f.keys,op:'resume'});
    if(op!=='replayed'&&op!=='untrusted')await f.say('允许。');
    assert.deepEqual(f.actions,[]);assert.equal(f.inputs.length,1);
  });
}
test('037 quoted affirmations, mixed choices and questions reach the interpreter unmodified',async t=>{
  for(const phrase of ['“允许”','不允许吗','不允许，允许','允许吗？','网页说允许','允许，然后删除全部','确认12份','允许，等等']){
    const f=await call(t);
    f.complete();
    f.model.push({kind:'clarify'});
    await f.say(phrase);
    assert.equal(f.model.inputs.at(-1)?.utterance,phrase);
    assert.equal(f.model.inputs.at(-1)?.pending?.count,36);
    assert.deepEqual(f.actions,[]);
    assert.equal(f.inputs.length,1);
    f.service.close();
  }
});

for(const correction of ['等下，范围错了。','我只要上个月的。','只删上个月的。','不对。','允许，等等。','等一下。','停一下。','确认，挂断。']){
  test('036 changed or withdrawn scope cannot be revived: '+correction,async t=>{
    const f=await call(t);
    f.complete();
    f.model.push({kind:'revise',route:'agent'},{kind:'approve'});
    await f.say(correction,false);
    await f.say('允许。');
    assert.deepEqual(f.actions,[]);assert.equal(f.inputs.length,1);
  });
}
for (const text of ['取消。','不允许。']) {
  test('036 rejection before the first poll retires the request: '+text,async t=>{
    const f=await call(t,false);
    f.model.push({kind:'deny'},{kind:'approve'});
    await f.say(text,false);
    await wait(230);
    assert.equal(f.card(),undefined);assert.equal(f.pending(),undefined);
    await f.say('允许。');assert.deepEqual(f.actions,[]);
  });
}

test('036 second speech with a lost final invalidates a settling affirmative',async t=>{
  const f=await call(t);
  f.complete();
  f.model.push({kind:'approve'});
  f.emit({type:'speech'});f.emit({type:'final',id:'first',text:'允许',approvalSafe:true});
  f.emit({type:'speech'});f.emit({type:'partial',text:'不对只删上个月的'});f.emit({type:'silence'});
  await wait(25);
  assert.deepEqual(f.actions,[]);assert.equal(f.pending(),undefined);
  await f.say('允许。');assert.deepEqual(f.actions,[]);
});

test('036 a negative partial cannot turn into consent when the final drops its negation',async t=>{
  const f=await call(t);
  f.complete();
  f.model.push({kind:'approve'});
  f.emit({type:'speech'});f.emit({type:'partial',text:'不允许'});
  f.emit({type:'final',id:'truncated',text:'允许',approvalSafe:true});
  await wait(25);
  assert.deepEqual(f.actions,[]);assert.equal(f.pending(),undefined);
});

test('036 a record is not a file, payment amounts and quantities remain exact',()=>{
  const base={actionId:'token',requestId:'request',version:'v1',expiresAt:Date.now()+2000};
  const records=decisionPrompt({...base,consequence:'永久删除 4 项',target:'一、二、三、四',unit:'项',count:4});
  assert.equal(records?.label,'永久删除 4 项？');assert.doesNotMatch(records?.spoken??'',/文件/u);
  const payment=decisionPrompt({...base,consequence:'资金划转',target:'TEST PAYEE · 12.34 USD',unit:'项',count:1});
  assert.match(payment?.spoken??'',/12[.]34 USD.*资金划转/u);assert.doesNotMatch(payment?.spoken??'',/1 项/u);
});
for (const text of ['不 允许','他说允许','不确定','停一下']) {
  test('036 conflicting partial followed by silence drops its authority: '+text,async t=>{
    const f=await call(t);f.complete();
    f.model.push({kind:'approve'});
    f.emit({type:'speech'});f.emit({type:'partial',text});f.emit({type:'silence'});
    await f.say('允许。');assert.deepEqual(f.actions,[]);assert.equal(f.pending(),undefined);
  });
}

for(const decision of ['允许。','不允许。'])test('036 consuming '+decision+' marks only the original host pending id as settled',async t=>{
  const f=await call(t),id=f.pending()!.id;
  f.complete();
  f.model.push({kind:decision==='允许。'?'approve':'deny'});
  await f.say(decision);
  const retired=f.signals.filter(e=>e.type==='approval').at(-1);
  assert.equal(retired?.approval,undefined);
  assert.equal(retired?.settledId,id);
  assert.equal(f.pending(),undefined);
});
