import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { voicePrefix } from '../src/pi/personal-voice-contract';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { fixture } from './evolution-fixture';

// Bind a synthetic business question to two real independent work sessions.
// Only the reviewer's finding and the voice model call are supplied here.
async function question(t:TestContext) {
  const f=fixture(t);
  f.user('分别核对库存和采购。');
  for (const title of ['库存','采购']) await f.call('task_create',{title,goal:'核对'+title,topic:'运营'});
  const group=[...f.records.values()];
  assert.equal(group.length,2);
  for (const task of group) {
    f.consume(task.sessionId);
    f.finish(task.sessionId,'已核对'+task.title+'。');
    assert.equal(task.status,'review');
  }
  f.finish();
  const [task]=group;
  const version=Reflect.get(f.manager,'publicationIdentity').call(f.manager,group);
  task.objectivePause={kind:'missing',run:task.current!,authority:task.authority,version,detail:'应采用哪个状态字段？'};
  const ticket=Reflect.get(f.manager,'publishObjectiveQuestion').call(f.manager,task);
  assert.ok(ticket);
  const reply=(quote:string)=>f.call('task_reply',{index:1,quote});
  const say=(text:string,intent:VoiceDispatch={kind:'task',route:'agent'})=>{
    const requestId='voice-'+randomUUID();
    f.manager.currentVoiceCall=()=> 'fixture-call';
    f.manager.voiceInput({requestId,ownerId:f.owner.id,text:voicePrefix+text,closing:false,
      reference:{matterId:task.matterId},intent});
    assert.equal(f.consume(f.owner.id).id,requestId);
  };
  return {...f,task,ticket,reply,say};
}

const instruction='状态字段写“暂缓”，按这个值继续核对。';

test('037 authenticated task_reply records the literal status once; no keyword veto or synthetic choice',async t=>{
  const f=await question(t);
  f.say(instruction);
  await assert.rejects(f.reply('不存在的字段'));
  await assert.rejects(f.reply(voicePrefix));
  const pending=f.pending().find(d=>d.id===f.ticket.id)!;
  assert.equal(pending.state,'pending');
  assert.deepEqual(await f.reply(instruction),{status:'resolved'});
  assert.equal(f.task.objectiveAnswer?.fact,instruction);
  assert.equal(f.task.objectiveAnswer?.run,f.task.current);
  assert.equal(f.task.objectivePause,undefined);
  assert.equal(f.task.runs.length,1);
  await assert.rejects(f.reply(instruction));
});

test('037 typed and renderer answers cannot forge spoken origin even during a live question',async t=>{
  const f=await question(t);
  f.say(instruction);
  const {id,token}=f.ticket;
  const forged={kind:'supplement' as const,text:instruction,voice:true};
  await assert.rejects(f.decisions.resolve(f.owner.id,id,token,forged),/选项无效/);
  await assert.rejects(f.decisions.resolve(f.owner.id,id,token,{kind:'supplement',text:instruction}),/追问或暂缓/);
  assert.equal(f.task.objectiveAnswer,undefined);
  f.finish();
  f.user(instruction,{matterId:f.task.matterId});
  await assert.rejects(f.reply(instruction));
  assert.equal(f.task.objectiveAnswer,undefined);
});

test('037 question or stale authorization cannot consume an objective answer',async t=>{
  const f=await question(t);
  f.say(instruction,{kind:'query'});
  await assert.rejects(f.reply(instruction));
  f.finish();
  f.say(instruction);
  f.task.authority++;
  await assert.rejects(f.reply(instruction));
  assert.equal(f.task.objectiveAnswer,undefined);
});

test('037 a literal field containing a pause term remains an answer',async t=>{
  const f=await question(t);
  f.say(instruction);
  await f.reply('状态字段写“暂缓”');
  assert.equal(f.task.objectiveAnswer?.fact,'状态字段写“暂缓”');
});
