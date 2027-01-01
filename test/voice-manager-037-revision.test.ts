import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import { voicePrefix, type VoiceSignal } from '../src/pi/personal-voice-contract';
import { voiceRequest } from '../src/pi/voice-model-tools';
import { voiceProject } from '../src/pi/voice-project';
import { fixture } from './evolution-fixture';

const reply = (tool:string,args:object) => ({stopReason:'toolUse',content:[
  {type:'toolCall',id:randomUUID(),name:'voice_'+tool,arguments:args},
]} as AssistantMessage);

async function completed(t:TestContext) {
  const f=fixture(t);
  f.user('核对一次进度，简报直接回复。');
  await f.call('task_create',{title:'进度简报',goal:'只读核对进度并回答。'});
  const [task]=f.records.values();
  f.finish();
  f.consume(task.sessionId);
  f.finish(task.sessionId,'已核对进度。');
  Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const inspect=()=>f.call('task_inspect',{taskId:task.id});
  await inspect();
  await f.call('task_review',{taskId:task.id,runId:task.current,verdict:'done',summary:'已核对进度。'});
  f.finish();
  f.manager.reconcileDeliveries();
  const original=task.current;
  const reference={taskId:task.id};
  const change=()=>f.call('personal_revise',{kind:'rework',taskIds:[task.id],instruction:'首页结论提前，原版保留。'});
  const check=async()=>{
    await assert.rejects(change());
    await inspect();
    await assert.rejects(f.call('personal_revise',{kind:'scope',taskIds:[task.id]}));
    assert.equal(task.current,original);
    await change();
    assert.notEqual(task.current,original);
    assert.equal(f.manager.continuityViews(f.owner.id)?.personalRevisions[0]?.revision,1);
    assert.equal(task.runs.length,2);
    assert.equal(f.records.size,1);
    await assert.rejects(change());
    assert.equal(task.runs.length,2);
  };
  return {...f,reference,task,change,check,inspect};
}

for (const pending of [false,true]) {
  test('037 '+(pending?'replacement after cancellation':'ordinary delivery edit')+' reaches the original personal_revise ledger',async t=>{
    const f=await completed(t);
    const utterance='我想把结论提到首页，老版本留下。';
    const input={surface:'personal' as const,utterance,reference:f.reference,
      ...(pending && {pending:{target:'原简报',consequence:'覆盖',spokenComplete:true}})};
    const intent=voiceRequest(input)?.read(pending ? reply('revise',{revision:'rework'}) :
      reply('agent',{project:{revision:'rework'}}));
    assert.ok(intent && (intent.kind==='task'||intent.kind==='revise'));
    f.manager.currentVoiceCall=()=> 'fixture-call';
    f.manager.voiceInput({ownerId:f.owner.id,requestId:'voice-'+randomUUID(),text:voicePrefix+utterance,
      reference:f.reference,closing:false,intent});
    f.consume(f.owner.id);
    await f.check();
  });
}

test('037 opening the selected report passes the exact follow-up and structured revision through the real voice service',async t=>{
  const f=await completed(t);
  const after='首页先讲建议。原版留着。';
  const original='打开简报，'+after;
  const signals:VoiceSignal[]=[];
  const keys={ownerId:f.owner.id,token:randomUUID()};
  let push!:(event:ContinuousAudioEvent)=>void;
  const service=new PersonalVoiceService({
    allowed:owner=>owner===f.owner.id,startAllowed:()=>true,
    device(emit){push=emit;return {async start(){},async finish(){},async resume(){},mute(){},close(){},stopSpeaking(){},speak(){}}},
    messages:()=>[], emit:event=>signals.push(event),
    interpret:async input=>voiceRequest(input)?.read(reply('navigate',{kind:'report',after,revision:'rework'})),
    actionTurn:async()=>undefined,
    send:turn=>f.manager.voiceInput(turn),
  },5);
  t.after(()=>service.close());
  f.manager.currentVoiceCall=(owner,id)=>service.currentCall(owner,id);
  await service.command({...keys,op:'start',reference:f.reference});
  const count=f.sent.length;
  push({type:'speech'});push({type:'final',id:randomUUID(),text:original});
  await wait(30);
  const nav=signals.findLast(e=>e.type==='navigate');
  assert.ok(nav);
  assert.equal(f.sent.length,count);
  const opened={...keys,op:'navigated' as const,ticket:nav.ticket,result:'opened' as const};
  await service.command(opened);
  await service.command(opened);
  assert.equal(f.sent.length,count+1);
  const command=f.consume(f.owner.id);
  assert.equal(command.text,voicePrefix+original);
  const intent=Reflect.get(f.manager,'voiceDispatch').call(f.manager,command.id,command.text);
  assert.equal(intent.text,after);
  assert.equal(voiceProject(intent,command.text).revision,'rework');
  await f.check();
});

test('037 changing one pending operation never grants edits to an existing delivery',async t=>{
  const f=await completed(t);
  const utterance='原来的别碰，只处理新一批。';
  const request=voiceRequest({surface:'personal',reference:f.reference,utterance,
    pending:{target:'合成文件',consequence:'删除',spokenComplete:true}});
  const intent=request?.read(reply('revise',{}));
  assert.ok(intent?.kind==='revise');
  f.manager.currentVoiceCall=()=> 'fixture-call';
  f.manager.voiceInput({ownerId:f.owner.id,requestId:'voice-'+randomUUID(),text:voicePrefix+utterance,
    reference:f.reference,closing:false,intent});
  f.consume(f.owner.id);
  await f.inspect();
  await assert.rejects(f.change(),/没有明确要求更改/);
  assert.equal(f.task.runs.length,1);
  assert.throws(()=>voiceProject({...intent,text:'模型自造改稿'},utterance));
  assert.throws(()=>voiceProject({...intent,args:{project:{revision:'scope',change:{kind:'rework'}}}},utterance));
});
