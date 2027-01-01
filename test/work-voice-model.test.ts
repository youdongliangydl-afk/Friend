import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceIntent, VoiceInterpretation } from '../src/pi/voice-intent';
import { WorkVoiceService } from '../src/pi/work-voice-service';
import type { WorkVoiceEvent } from '../src/pi/work-voice-contract';
import { approvalLifetime } from '../src/pi/execution-approval';

// Test doubles supply typed model replies in event order. They never examine
// a transcript or choose any file, user, session, action target or request id.
async function setup(t:TestContext) {
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1_800_000_000_000});
  const target={sessionId:randomUUID(),workspace:'/synthetic',callId:randomUUID()};
  const binding={identity:randomUUID(),run:randomUUID(),busy:true};
  const queued={id:'work-voice-'+randomUUID(),status:'queued' as const,mode:'steer' as const,
    attachments:[],text:'synthetic',revision:1};
  let feed!:(e:ContinuousAudioEvent)=>void;
  const events:WorkVoiceEvent[]=[];
  const submitted:{text:string;kind:string}[]=[];
  const playback:{text:string;approval:boolean}[]=[];
  const models:{input:VoiceInterpretation;answer:(intent?:VoiceIntent)=>void}[]=[];
  const service=new WorkVoiceService({
    current:()=>({...binding}),available:()=>true,queue:()=>queued,
    interpret:input=>new Promise(resolve=>models.push({input,answer:resolve})),
    emit:e=>events.push(e),send:(_owner,_id,text,kind)=>submitted.push({text,kind}),
    receipt:()=>({status:'queued'}),
    device:emit=>{
      feed=emit;
      return {async start(){},close(){},async finish(){},mute(){},async resume(){},stopSpeaking(){},
        speak(text,approval=false){playback.push({text,approval})}};
    },
  });
  await service.command({...target,op:'select',checkId:'live'});
  await service.command({...target,op:'start',scope:'conversation',checkId:'live'});
  t.after(()=>service.close());
  const settle=async()=>{
    t.mock.timers.tick(420);
    await flush();
    const request=models.at(-1);
    assert.ok(request);
    return request;
  };
  const say=(text:string,safe=true)=>{
    feed({type:'speech'});
    feed({type:'final',id:randomUUID(),text,approvalSafe:safe});
    return settle();
  };
  const hear=()=>{
    feed({type:'speaking',active:true});
    feed({type:'speaking',active:false,completed:true});
  };
  const draft=async(spoken=true)=>{
    const text='把右栏收窄一半';
    (await say(text)).answer({kind:'review'});
    await flush();
    const review=events.filter(e=>e.type==='review').at(-1);
    assert.ok(review);
    assert.equal(review.text,text);
    assert.ok(playback.at(-1)?.approval);
    assert.ok(playback.at(-1)?.text.includes(text));
    if(spoken)hear();
    return review;
  };
  return {target,binding,queued,feed,submitted,events,models,service,say,settle,hear,draft};
}

test('037 Work has no text fallback for a missing tool, and a model control works independent of known phrases',async t=>{
  const f=await setup(t);
  for(const text of ['结束通话','调整这行间距','允许','定位到出错行','删除旧标签','那个呢？']){
    const job=await f.say(text);
    assert.equal(job.input.utterance,text);
    assert.equal(job.input.ownerId,f.target.sessionId);
    assert.equal(job.input.callId,f.target.callId);
    assert.equal(job.input.scope,'conversation');
    assert.equal(job.input.checkId,'live');
    assert.equal(job.input.surface,'work');
    job.answer();
    await flush();
    assert.ok(f.service.active);
  }
  assert.deepEqual(f.submitted,[]);
  assert.equal(f.events.some(e=>e.type==='review'||e.type==='locate'),false);
  (await f.say('x'+randomUUID().slice(0,8))).answer({kind:'mute'});
  await flush();
  assert.equal(f.events.filter(e=>e.type==='state').at(-1)?.mode,'muted');
});

test('037 Work a fresh, final user answer can submit exactly the one read draft, never authorize tools',async t=>{
  const f=await setup(t);
  const draft=await f.draft();
  const job=await f.say('这个版本就这么交给它吧');
  assert.deepEqual(job.input.pending,{target:'当前语音调整',consequence:'发送调整',spokenComplete:true});
  assert.equal(job.input.manual,draft.text);
  await assert.rejects(f.service.command({...f.target,op:'submit',turnId:draft.turnId,text:draft.text}));
  job.answer({kind:'approve'});
  await flush();
  assert.deepEqual(f.submitted,[{text:draft.text,kind:'adjust'}]);
  assert.equal(f.events.filter(e=>e.type==='submitted' && e.turnId===draft.turnId).length,1);
  await assert.rejects(f.service.command({...f.target,op:'submit',turnId:draft.turnId,text:draft.text}));
  (await f.say('再来一次')).answer({kind:'approve'});
  await flush();
  assert.equal(f.submitted.length,1);
});

test('037 Work no assent before readback, on fallback audio, a changed partial, extra arguments or an expired draft',async t=>{
  const f=await setup(t);
  await f.draft(false);
  const earlier=await f.say('好');
  assert.equal(earlier.input.pending?.spokenComplete,false);
  earlier.answer({kind:'approve'});
  await flush();
  f.hear();
  const unsafe=await f.say('好',false);
  assert.equal(unsafe.input.pending?.spokenComplete,false);
  unsafe.answer({kind:'approve'});
  await flush();
  f.feed({type:'speech'});
  f.feed({type:'partial',text:'不同意'});
  f.feed({type:'final',id:randomUUID(),text:'同意',approvalSafe:true});
  const conflict=await f.settle();
  assert.equal(conflict.input.pending?.spokenComplete,false);
  conflict.answer({kind:'approve'});
  await flush();
  (await f.say('发送')).answer({kind:'approve',text:'expanded'} as VoiceIntent);
  await flush();
  t.mock.timers.tick(approvalLifetime);
  const expired=await f.say('好');
  assert.equal(expired.input.pending?.spokenComplete,false);
  expired.answer({kind:'approve'});
  await flush();
  assert.deepEqual(f.submitted,[]);
});

test('037 Work new onset and silence or a transcript replay cannot revive a buffered approval',async t=>{
  const f=await setup(t);
  await f.draft();
  const job=await f.say('发吧');
  f.feed({type:'speech'});
  assert.ok(job.input.signal.aborted);
  f.feed({type:'silence'});
  job.answer({kind:'approve'});
  f.feed({type:'final',text:'发吧',id:randomUUID(),approvalSafe:true});
  await f.settle();
  assert.equal(f.models.length,2);
  assert.deepEqual(f.submitted,[]);
  const retry=await f.say('别发');
  retry.answer({kind:'deny'});
  await flush();
  assert.ok(f.events.some(e=>e.type==='discarded'));
  assert.deepEqual(f.submitted,[]);
});

test('037 Work a spoken revision invalidates the old draft, requires a new read and can never submit both versions',async t=>{
  const f=await setup(t);
  const original=await f.draft();
  const pending=await f.say('行');
  const revision='调整左侧导航的内边距';
  const next=await f.say('等等，'+revision);
  assert.ok(pending.input.signal.aborted);
  assert.equal(next.input.pending?.spokenComplete,false);
  assert.deepEqual(next.input.segments,['行','等等，'+revision]);
  pending.answer({kind:'approve'});
  next.answer({kind:'review',replace:{from:original.text,to:revision}});
  await flush();
  const updated=f.events.filter(e=>e.type==='review').at(-1);
  assert.ok(updated);
  assert.notEqual(updated.turnId,original.turnId);
  assert.equal(updated.text,revision);
  const retirement=f.events.findIndex(e=>e.type==='discarded'&&e.turnId===original.turnId);
  assert.ok(retirement>=0 && retirement<f.events.indexOf(updated));
  await assert.rejects(f.service.command({...f.target,op:'submit',turnId:original.turnId,text:original.text}));
  f.feed({type:'final',id:randomUUID(),text:'允许',approvalSafe:true});
  await f.settle();
  assert.equal(f.models.length,3);
  assert.deepEqual(f.submitted,[]);
  f.hear();
  (await f.say('就送出这一条')).answer({kind:'approve'});
  await flush();
  assert.deepEqual(f.submitted,[{kind:'adjust',text:revision}]);
});

for(const interruption of ['discard','mute','offline','close','new-run','new-session','timeout'] as const)
  test('037 Work pending consent cannot survive '+interruption,async t=>{
    const f=await setup(t);
    const draft=await f.draft();
    const job=await f.say('这样没问题');
    switch(interruption) {
      case 'new-run':f.binding.run=randomUUID();break;
      case 'new-session':await f.service.command({op:'select'});break;
      case 'timeout':t.mock.timers.tick(30_100);break;
      case 'discard':await f.service.command({...f.target,op:'discard',turnId:draft.turnId});break;
      default:await f.service.command({...f.target,op:interruption});
    }
    job.answer({kind:'approve'});
    await flush();
    assert.deepEqual(f.submitted,[]);
  });

test('037 Work keyboard revision uses the model once, keeps exact text and blocks stale versions',async t=>{
  const f=await setup(t);
  const draft=await f.draft();
  const target={...f.target,turnId:draft.turnId};
  await f.service.command({...target,op:'editing'});
  const text='请按新版的间距排一下';
  const verifying=f.service.command({...target,op:'verify',text});
  assert.equal(f.models.at(-1)?.input.editing,true);
  f.models.at(-1)?.answer({kind:'review'});
  await verifying;
  await assert.rejects(f.service.command({...target,op:'submit',text:draft.text}));
  await f.service.command({...target,op:'submit',text});
  assert.equal(f.models.length,2);
  assert.deepEqual(f.submitted,[{text,kind:'adjust'}]);
});

test('037 Work a queued edit checks the original workspace, row and revision before and after inference',async t=>{
  const f=await setup(t);
  const input={op:'checkEdit' as const,sessionId:f.target.sessionId,workspace:f.target.workspace,
    text:'调一下选中条目的圆角',requestId:f.queued.id,revision:f.queued.revision};
  await assert.rejects(f.service.command({...input,revision:0}));
  await assert.rejects(f.service.command({...input,workspace:'/not-the-selection'}));
  await assert.rejects(f.service.command({...input,text:'验证码是 123456'}));
  assert.equal(f.models.length,0);
  const first=f.service.command(input);
  assert.equal(f.models.at(-1)?.input.editing,true);
  f.models.at(-1)?.answer({kind:'blocked'});
  await assert.rejects(first);
  const second=f.service.command(input);
  f.queued.revision++;
  f.models.at(-1)?.answer({kind:'review'});
  await assert.rejects(second);
  const third=f.service.command({...input,revision:f.queued.revision});
  f.models.at(-1)?.answer({kind:'review'});
  await third;
  assert.deepEqual(f.submitted,[]);
});

test('037 Work a second different final without a new speech onset invalidates consent, even after inference starts',async t=>{
  const f=await setup(t);
  await f.draft();
  const job=await f.say('发吧');
  f.feed({type:'final',id:randomUUID(),text:'等等',approvalSafe:true});
  assert.equal(job.input.signal.aborted,true);
  job.answer({kind:'approve'});
  await f.settle();
  assert.deepEqual(f.submitted,[]);
  assert.equal(f.models.length,2);
});

test('037 Work editing interrupted speech cannot leak late audio, and a changed job never gets the former query',async t=>{
  const f=await setup(t);
  const draft=await f.draft();
  f.feed({type:'speech'});
  await f.service.command({...f.target,op:'discard',turnId:draft.turnId});
  f.feed({type:'final',id:randomUUID(),text:'就这么做',approvalSafe:true});
  await f.settle();
  assert.equal(f.models.length,1);
  const job=await f.say('之前的结果呢？');
  f.binding.run=randomUUID();
  job.answer({kind:'query'});
  await flush();
  assert.deepEqual(f.submitted,[]);
});

for(const keepSuffix of [true,false]) for (const long of [false,true])test('037 Work a colour correction '+(keepSuffix?'with the original suffix ':'')+'preserves all other constraints '+(long?'in a long draft':'during readback'),async t=>{
  const f=await setup(t);
  const original='标题改成红色，副标题不要动'+(long?'，'+('保留其余各处的原始排版。'.repeat(60)):'');
  (await f.say(original)).answer({kind:'review'});
  await flush();
  const job=await f.say('颜色换蓝的');
  assert.equal(job.input.manual,original);
  job.answer({kind:'review',replace:keepSuffix ? {from:'红色',to:'蓝色'} : {from:'红',to:'蓝'}});
  await flush();
  const next=f.events.filter(e=>e.type==='review').at(-1);
  assert.ok(next);
  assert.equal(next.text,'标题改成蓝色，副标题不要动'+original.slice('标题改成红色，副标题不要动'.length));
  f.hear();
  const yes=await f.say('就交这一版');
  assert.equal(yes.input.pending?.spokenComplete,!long);
  yes.answer({kind:'approve'});
  await flush();
  if(long){
    assert.deepEqual(f.submitted,[]);
    await f.service.command({...f.target,op:'submit',turnId:next.turnId,text:next.text});
  }
  assert.deepEqual(f.submitted,[{kind:'adjust',text:next.text}]);
});

test('037 Work ambiguity keeps the last full draft visible but uncommittable pending clarification',async t=>{
  const f=await setup(t);
  const original='框是红色，线也是红色，标题不动';
  (await f.say(original)).answer({kind:'review'});
  await flush();
  f.hear();
  const answer=await f.say('颜色换蓝的');
  answer.answer({kind:'review',replace:{from:'红色',to:'蓝'}});
  await flush();
  const old=f.events.filter(e=>e.type==='review').at(-1);
  assert.equal(old?.text,original);
  assert.ok(old?.blocked);
  await assert.rejects(f.service.command({...f.target,op:'submit',turnId:old.turnId,text:original}));
  (await f.say('换成黄色')).answer({kind:'review',text:'换成黄色'});
  await flush();
  assert.equal(f.events.filter(e=>e.type==='review').at(-1)?.text,original);
  (await f.say('线也是蓝色')).answer({kind:'review',replace:{from:'线也是红色',to:'线也是蓝色'}});
  await flush();
  assert.equal(f.events.filter(e=>e.type==='review').at(-1)?.text,'框是红色，线也是蓝色，标题不动');
  assert.deepEqual(f.submitted,[]);
});
