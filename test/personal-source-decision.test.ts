import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ObjectiveReview } from '../src/pi/personal-verification';
import { fixture } from './evolution-fixture';

test('a real manager choice freezes the decision and exact line references only after a second review', async t => {
  const f = fixture(t);
  const samples = [
    { path:'schedule.txt', title:'安排', text:'第一节在中庭进行。\n请走南侧通道。\n时间待定。\n', body:'第一节在中庭。' },
    { path:'draft.txt', title:'草稿', text:'本次改到北楼。\n', body:'拟改到北楼。' },
  ];
  for (const sample of samples) writeFileSync(join(f.workspace, sample.path), sample.text);
  f.user('先读取「schedule.txt」，再读取「draft.txt」，分别核对两份安排。有冲突时先问我，只要文字说明，不改文件。');
  for (const sample of samples) await f.call('task_create', {
    title:sample.title,topic:'排练安排',goal:'读取「' + sample.path + '」，核对活动地点，不改文件。', noTerminal:true,
  });
  const tasks = [...f.records.values()];
  assert.equal(tasks.length,2);
  f.finish();
  for (const [index,task] of tasks.entries()) {
    const { path, text, body } = samples[index];
    f.consume(task.sessionId);
    const id = randomUUID(), hash = createHash('sha256').update(text).digest('hex');
    f.receive(task.sessionId,{type:'message',message:{
      id,entryId:id,at:Date.now(),role:'tool',tool:'read',outcome:'ok',file:path,hash,
      text:JSON.stringify({path,size:Buffer.byteLength(text),offset:0,content:text,sha256:hash}),
    }});
    f.finish(task.sessionId,body);
  }
  const dispatch = () => {
    Reflect.get(f.manager,'dispatchEvents').call(f.manager);
    f.consume(f.owner.id);
  };
  dispatch();
  const [one, two] = tasks;
  const inspect = (taskId:string) => f.call('task_inspect',{taskId}) as unknown as Promise<{
    deliveryBody: { version:string };
    objectiveContext: { tasks: { taskId:string; clarification?:string; inputSources: {version:string}[] }[] };
  }>;
  const first=await inspect(one.id);
  await f.call('task_review',{taskId:one.id,runId:one.current,verdict:'done',summary:samples[0].body,
    bodyVersion:first.deliveryBody.version});
  const last=await inspect(two.id);
  const basis:ObjectiveReview['basis'] = tasks.flatMap((task,index) => [
    {taskId:task.id,version:index ? last.deliveryBody.version : first.deliveryBody.version,quote:samples[index].body},
    {taskId:task.id,version:last.objectiveContext.tasks.find(t => t.taskId === task.id)!.inputSources[0].version,
      quote:samples[index].text.split('\n')[0],subject:samples[index].title},
  ]);
  const review = {taskId:two.id,runId:two.current,verdict:'done',summary:samples[1].body,
    bodyVersion:last.deliveryBody.version};
  const options=['保留中庭','改到北楼'];
  await f.call('task_review',{...review,objectiveReview:{basis,conclusion:'地点有冲突。',
    issues:[{kind:'choice',detail:'请确定最终地点。'}]},
    businessChoice:{options,recommended:1,reason:'原安排已公布。'}});
  f.finish();
  assert.equal(f.pending().length,1);
  assert.equal(f.manager.personalFeedback(f.owner)!.reports.length,0);
  f.user(options[0],{matterId:two.matterId});
  await f.call('task_reply',{index:1,quote:options[0]});
  f.finish();
  dispatch();
  assert.ok((await inspect(two.id)).objectiveContext.tasks.some(item => item.clarification === options[0]));
  basis[1].disposition='adopted';
  basis[3].disposition='superseded';
  basis.push({taskId:one.id,version:basis[1].version,quote:'时间待定。',limitationIndex:1});
  await f.call('task_review',{...review,objectiveReview:{basis,conclusion:'按你的决定，仍在中庭排练。',
    limitations:['具体时间未确定。']}});
  f.finish();
  f.manager.reconcileDeliveries();
  const reports = f.manager.personalFeedback(f.owner)!.reports;
  assert.equal(reports.length,1);
  const check=reports[0].verification!;
  assert.equal(check.state,'verified');
  assert.equal(check.decided,true);
  const inputs = check.evidence.filter(pin => pin.kind === 'input');
  assert.deepEqual(inputs.map(pin=>pin.disposition),['adopted','superseded']);
  assert.deepEqual(inputs[0].limitations,[{text:'具体时间未确定。',lines:[3]}]);
  assert.deepEqual(inputs[1].lines,[1]);
  assert.equal(f.sent.filter(row=>row.sid!==f.owner.id).length,2);
});
