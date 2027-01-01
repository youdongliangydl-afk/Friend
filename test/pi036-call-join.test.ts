import { voiceFixture } from './voice-model-fixture';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import type { VoiceSignal } from '../src/pi/personal-voice-contract';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import type { VoiceApproval } from '../src/pi/execution-approval';

async function fixture(t:TestContext,withApproval=false) {
  const keys={ownerId:randomUUID(),token:randomUUID()};
  const counts={devices:0,closed:0,spoken:0,actions:0,muted:0,resumed:0};
  const sent:string[]=[],broadcast:VoiceSignal[]=[];
  let input!:(event:ContinuousAudioEvent)=>void;
  let pending:VoiceApproval|undefined;
  let authorized=true;
  const model=voiceFixture();
  const service=new PersonalVoiceService({
    interpret:model.interpret,
    allowed:owner=>authorized&&owner===keys.ownerId,
    startAllowed:()=>true,
    messages:()=>[],
    device:push=>{
      input=push;counts.devices++;
      return {async start(){},async finish(){},async resume(){counts.resumed++;},mute(){counts.muted++;},stopSpeaking(){},
        close(){counts.closed++},speak(){counts.spoken++}};
    },
    send:turn=>{
      sent.push(turn.text);
      if(!withApproval)return;
      pending={pendingId:'visible-review',actionId:'private-action',requestId:turn.requestId,
        version:'v36',expiresAt:Date.now()+5000,target:'旧版导出',consequence:'永久删除',count:36,unit:'份文件'};
    },
    actionTurn:withApproval?async()=>undefined:undefined,
    approval:withApproval?{
      pending:scope=>pending&&scope.requestIds.has(pending.requestId)?pending:undefined,
      decide(_scope,item,allow){
        if(item!==pending)return 'expired';
        pending=undefined;
        if(allow)counts.actions++;
        return allow?'accepted':'rejected';
      },
      revoke(){pending=undefined;},
    }:undefined,
    emit:e=>broadcast.push(e),
  },4);
  t.after(()=>service.close());
  await service.command({...keys,op:'start',reference:{matterId:'matter'}});
  const replay=(observer:string,owner:string=keys.ownerId)=>{
    const events:VoiceSignal[]=[];
    const result=service.replay(owner,observer,e=>events.push(e));
    assert.equal(result,events.length>0);
    return events;
  };
  return {keys,counts,broadcast,sent,service,replay,input,model,
    say:(text:string)=>input({type:'final',text,id:randomUUID(),approvalSafe:true}),
    expire(){pending=undefined;},
    revokeOwner(){authorized=false;},
  };
}

test('036-V snapshot preserves time, reference, recognition, mute, and a single device',async t=>{
  const f=await fixture(t);
  const first=f.replay('main');
  assert.ok(first[0]?.type==='joined');
  assert.equal(first[0].observer,'main');
  assert.deepEqual(first[0].reference,{matterId:'matter'});
  assert.equal(first[0].invitation,false);
  assert.ok(f.service.owns(f.keys.ownerId));
  assert.deepEqual(f.replay('unknown','other-user'),[]);
  const {length} = f.broadcast;
  f.input({type:'speech'});
  f.input({type:'partial',text:'请看销售'});
  const second=f.replay('overlay');
  assert.deepEqual(second,[{...first[0],observer:'overlay'},
    {...f.keys,type:'state',mode:'transcribing',label:'正在听你说',subtitle:'请看销售',issue:undefined}]);
  assert.equal(f.broadcast.length,length+2);
  f.say('请看销售日报。');
  await wait(25);
  assert.deepEqual(f.sent,['【语音转写】请看销售日报。']);
  await f.service.command({...f.keys,op:'mute'});
  assert.equal(f.replay('main')[1]?.type,'state');
  assert.ok(f.replay('main').some(e=>e.type==='state'&&e.mode==='muted'));
  await f.service.command({...f.keys,op:'resume'});
  assert.equal(f.counts.devices,1);
  await f.service.command({...f.keys,op:'finish'});
  assert.equal(f.counts.closed,1);
  assert.equal(f.service.owns(f.keys.ownerId),false);
  f.say('晚到的声音');
  assert.deepEqual(f.replay('overlay'),[]);
  assert.equal(f.sent.length,1);
});

test('036-V replay restores one pending approval without repeating the prompt or granting twice',async t=>{
  const f=await fixture(t,true);
  f.say('永久删除旧版导出里的36份文件。');
  let review:Extract<VoiceSignal,{type:'approval'}>|undefined;
  for(let i=0;i<100&&!review;i++){
    await wait(10);
    review=f.broadcast.find((e):e is Extract<VoiceSignal,{type:'approval'}>=>e.type==='approval'&&!!e.approval);
  }
  assert.ok(review?.approval);
  const replay=f.replay('overlay');
  assert.deepEqual(replay.at(-1),review);
  assert.equal(replay.some(e=>e.type==='navigate'||e.type==='accepted'),false);
  assert.equal(JSON.stringify(replay).includes('private-action'),false);
  assert.equal(f.counts.spoken,1);
  f.input({type:'speaking',active:true});
  f.input({type:'speaking',active:false,completed:true});
  f.input({type:'speech'});
  f.model.push({kind:'approve'});
  f.say('允许。');
  await wait(25);
  assert.equal(f.counts.actions,1);
  assert.equal(f.replay('main').some(e=>e.type==='approval'),false);
  await assert.rejects(f.service.command({...f.keys,op:'approval',approvalId:review.approval!.id,decision:'allow'}));
  assert.equal(f.counts.actions,1);
});

test('036-V replay omits invalid approval and blocks unauthorized snapshots',async t=>{
  const f=await fixture(t,true);
  f.say('永久删除旧版导出里的36份文件。');
  for(let i=0;i<100&&!f.counts.spoken;i++)await wait(10);
  assert.equal(f.counts.spoken,1);
  f.expire();
  assert.equal(f.replay('overlay').some(e=>e.type==='approval'),false);
  f.revokeOwner();
  assert.deepEqual(f.replay('overlay'),[]);
  f.model.push({kind:'approve'});
  f.say('允许。');
  assert.equal(f.counts.actions,0);
  assert.equal(f.counts.closed,1);
});

test('036-V replay restores manual draft without reopening navigation',async t=>{
  const f=await fixture(t);
  f.model.push({kind:'review'});
  f.say('把文件发给同事。');
  await wait(25);
  const replay=f.replay('overlay');
  assert.deepEqual(replay.at(-1),{...f.keys,type:'manual',text:'把文件发给同事。'});
  assert.equal(f.replay('main').some(e=>e.type==='navigate'),false);
  assert.equal(f.counts.spoken,1);
  assert.deepEqual(f.sent,[]);
  assert.deepEqual(await f.service.command({...f.keys,op:'manual'}),{draft:'把文件发给同事。'});
  assert.equal(f.replay('overlay').some(e=>e.type==='manual'),false);
});

test('036-V concurrent views can repeat device controls without a second transition',async t=>{
  const f=await fixture(t);
  assert.equal(f.replay('main')[0]?.token,f.replay('overlay')[0]?.token);
  for(const op of ['mute','resume','offline','online','finish'] as const){
    const length=f.broadcast.length;
    await Promise.all([f.service.command({...f.keys,op}),f.service.command({...f.keys,op})]);
    const states=f.broadcast.slice(length).filter(e=>e.type==='state');
    assert.equal(states.length,op==='resume'?2:1,op);
  }
  assert.deepEqual(f.counts,{devices:1,closed:1,spoken:0,actions:0,muted:1,resumed:1});
});

test('036-V concurrent clicks and a settling spoken confirmation consume one approval',async t=>{
  const f=await fixture(t,true);
  f.say('永久删除旧版导出里的36份文件。');
  for(let i=0;i<100&&!f.counts.spoken;i++)await wait(10);
  const review=f.replay('main').find(e=>e.type==='approval')?.approval;
  const overlay=f.replay('overlay').find(e=>e.type==='approval')?.approval;
  assert.ok(review&&overlay);
  assert.equal(overlay.id,review.id);
  f.input({type:'speaking',active:true});
  f.input({type:'speaking',active:false,completed:true});
  f.input({type:'speech'});
  f.model.push({kind:'approve'});
  f.say('允许。');
  const click=(approvalId:string)=>f.service.command({...f.keys,op:'approval',approvalId,decision:'allow'});
  // A recognized decision owns its short settle window. Clicks arriving during it
  // must not bypass a trailing correction or execute a second action.
  const results=await Promise.allSettled([click(review.id),click(overlay.id)]);
  assert.deepEqual(results.map(result=>result.status),['rejected','rejected']);
  await wait(25);
  assert.equal(f.counts.actions,1);
});

test('036-V hiding the last observer mutes once and invalidates approval until explicit resume',async t=>{
  const f=await fixture(t,true);
  f.say('永久删除旧版导出里的36份文件。');
  for(let i=0;i<100&&!f.counts.spoken;i++)await wait(10);
  assert.ok(f.replay('main').some(e=>e.type==='approval'));
  f.service.unobserved();
  f.service.unobserved();
  assert.equal(f.counts.muted,1);
  f.model.push({kind:'approve'});
  f.say('允许。');
  const snapshot=f.replay('overlay');
  assert.ok(snapshot.some(e=>e.type==='state'&&e.mode==='muted'));
  assert.ok(!snapshot.some(e=>e.type==='approval'));
  assert.equal(f.counts.actions,0);
  assert.equal(f.counts.resumed,0);
  await f.service.command({...f.keys,op:'resume'});
  assert.equal(f.counts.resumed,1);
  assert.equal(f.counts.devices,1);
  await f.service.command({...f.keys,op:'offline'});
  const length=f.broadcast.length;
  f.service.unobserved();
  assert.equal(f.broadcast.length,length);
});

test('036-V hiding the last observer while starting discards pending device startup',async()=>{
  const keys={ownerId:randomUUID(),token:randomUUID()};
  const events:VoiceSignal[]=[];
  let close=0,created=0;
  const model=voiceFixture();
  const service=new PersonalVoiceService({
    interpret:model.interpret,
    allowed:owner=>owner===keys.ownerId,startAllowed:()=>true,messages:()=>[],send(){},
    emit:event=>{
      events.push(event);
      if(event.type==='state'&&event.mode==='starting')service.unobserved();
    },
    device:()=>{
      created++;
      return {async start(){},async finish(){},async resume(){},mute(){},speak(){},stopSpeaking(){},close(){close++;}};
    },
  });
  await service.command({...keys,op:'start'});
  assert.equal(service.owns(keys.ownerId),false);
  assert.ok(!events.some(e=>e.type==='state'&&e.mode==='listening'));
  assert.equal(created,0);
  assert.equal(close,0);
});

test('036-V late startup completion does not relight a closed device',async()=>{
  const keys={ownerId:randomUUID(),token:randomUUID()};
  let markReady!:()=>void;
  const ready=new Promise<void>(resolve=>{markReady=resolve;});
  const events:VoiceSignal[]=[];
  let closed=0;
  const model=voiceFixture();
  const service=new PersonalVoiceService({
    interpret:model.interpret,
    allowed:owner=>owner===keys.ownerId,startAllowed:()=>true,messages:()=>[],send(){},
    emit:event=>events.push(event),
    device:()=>({start:()=>ready,async finish(){},async resume(){},mute(){},speak(){},
      stopSpeaking(){},close(){closed++;}}),
  });
  const starting=service.command({...keys,op:'start'});
  service.unobserved();
  assert.equal(closed,1);
  markReady();
  await starting;
  assert.equal(closed,1);
  assert.equal(service.owns(keys.ownerId),false);
  assert.ok(!events.some(e=>e.type==='state'&&e.mode==='listening'));
});
