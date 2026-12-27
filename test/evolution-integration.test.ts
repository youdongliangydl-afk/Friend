import { fixture } from './evolution-fixture';
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ambiguousPersonalSource} from '../src/pi/project-inputs';

test('Repeated Chinese verb boundary admits only the full corresponding file, not a shared glyph or path suffix',async t=>{
  const f=fixture(t);
  f.user('请读取取数明细.csv，把数量相加，将结果保存到合计.txt。只用内置文件工具，不用终端、网络或外发。');
  await f.call('task_create',{title:'汇总',goal:'读取得到的结果。读取取数明细.csv，求和，写入合计.txt。',outputPaths:['合计.txt'],noTerminal:true});
  assert.deepEqual(f.pending()[0].paths,['取数明细.csv']);
  assert.equal(f.records.size,1);
  assert.equal(ambiguousPersonalSource('读取样记录.csv','读取样记录.csv',[]),true);
  assert.equal(ambiguousPersonalSource('读取取样记录.csv','读取其他/取样记录.csv',[]),true);
});
async function group(t:TestContext) {
  const f=fixture(t);
  f.user('帮我核对展厅布局和接待安排，用文字说明，先分别核对再汇总。');
  for (const subject of ['布局','接待']) await f.call('task_create',{
    title:'核实'+subject,topic:'场地安排',goal:'独立核实'+subject+'，只给出文字。',noTerminal:true});
  const tasks=[...f.records.values()];
  assert.equal(tasks.length,2);
  assert.equal(tasks[0].matterId,tasks[1].matterId);
  assert.equal(tasks[0].personalObjective,true);
  assert.notEqual(tasks[0].sessionId,tasks[1].sessionId);
  for (const task of tasks) {
    f.consume(task.sessionId);
    f.finish(task.sessionId, task===tasks[0]?'展厅入口在东侧。':'接待人员在东侧等候。');
    assert.equal(task.status,'review');
  }
  f.finish();
  return {...f,tasks};
}
test('Two receipts support one consolidated verdict scoped to the original versions',async t=>{
  const f=await group(t);
  const [a,b]=f.tasks;
  const inspect=(taskId:string)=>f.call('task_inspect',{taskId}) as Promise<any>;
  const first=await inspect(a.id);
  assert.equal(first.objectiveContext?.required,false);
  assert.ok(first.deliveryBody?.version);
  await f.call('task_review',{taskId:a.id,runId:a.current,verdict:'done',summary:'展厅入口已核实。',bodyVersion:first.deliveryBody.version});
  assert.equal(f.manager.personalFeedback(f.owner)!.reports.length,0);
  const second=await inspect(b.id);
  assert.equal(second.objectiveContext?.required,true);
  assert.ok(second.deliveryBody?.version);
  const objectiveReview={conclusion:'入口和接待地点一致，都在东侧。',basis:[
    {taskId:a.id,version:first.deliveryBody.version,quote:'展厅入口在东侧。'},
    {taskId:b.id,version:second.deliveryBody.version,quote:'接待人员在东侧等候。'}]};
  await f.call('task_review',{taskId:b.id,runId:b.current,verdict:'done',summary:'接待已核实。',bodyVersion:second.deliveryBody.version,objectiveReview});
  for(let i=0;i<2;i++) Reflect.get(f.manager,'publishPersonalReports').call(f.manager,f.owner);
  const reports=f.manager.personalFeedback(f.owner)!.reports;
  assert.equal(reports.length,1);
  assert.equal(reports[0].verification?.state,'verified',JSON.stringify(reports[0].verification));
  assert.equal(reports[0].verification?.evidence.length,2);
  assert.equal(reports[0].verification?.conclusion,objectiveReview.conclusion);
});
test('A project proposal waits for the owner, rejects forged tokens and can be revoked',async t=>{
  const f=await group(t);
  const [a]=f.tasks;
  writeFileSync(join(f.workspace,'量.csv'),'口径,人数\n到场,4\n');
  f.user('请下周跟进数据，再核对一次。',{matterId:a.matterId});
  const at=Date.now()+86400000;
  const args={taskId:a.id,at,expiresAt:at+86400000,title:'到场人数',sources:[{path:'量.csv',previousPath:'量.csv',operation:'sum',column:'人数',basisColumns:['口径'],label:'人数'}]};
  await assert.rejects(f.call('personal_followup',args));
  await f.call('task_inspect',{taskId:a.id});
  const response=await f.call('personal_followup',args) as any;
  assert.equal(response.status,'proposed');
  assert.equal(response.token,undefined);
  const view=()=>f.manager.continuityViews(f.owner.id)!.continuity[0];
  const request={op:'confirm' as const,ownerId:f.owner.id,id:view().id,token:view().token};
  assert.throws(()=>f.manager.actContinuity({...request,token:'stale'}));
  f.manager.actContinuity(request);
  assert.equal(view().status,'scheduled');
  assert.throws(()=>f.manager.actContinuity(request));
  f.manager.actContinuity({...request,op:'revoke',token:view().token});
  assert.equal(view().status,'revoked');
});

test('A change while the original Work is answering retires that run and only restarts that item after a clean receipt',async t=>{
  const f=fixture(t);
  f.user('检查入口和接待，最后一起汇报。只要文字。');
  for(const title of ['入口','接待'])
    await f.call('task_create',{topic:'安排',title,goal:'核对'+title,noTerminal:true});
  const [a,b]=f.records.values();
  f.consume(a.sessionId);f.consume(b.sessionId);f.finish(b.sessionId,'接待安排已核实。');
  f.finish();
  const original=a.current;
  f.user('入口改用东侧通道，接待安排不变。',{matterId:a.matterId});
  for(const task of [a,b])await f.call('task_inspect',{taskId:task.id});
  const request={kind:'rework',taskIds:[a.id],instruction:'复核东侧通道。'};
  const response=await f.call('personal_revise',request) as any;
  assert.deepEqual(response.pending,[a.id]);
  assert.equal(f.sent.filter(x=>x.sid===a.sessionId).length,1);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(a.sessionId),true,['过期.txt']),false);
  f.finish();
  f.finish(a.sessionId,'旧口径，入口待定。');
  await new Promise(r=>setTimeout(r,40));
  assert.equal(a.runs.length,2);
  assert.equal(b.runs.length,1);
  assert.notEqual(a.current,original);
  assert.equal(f.manager.personalFeedback(f.owner)!.reports.length,0);
  assert.equal(f.sent.filter(x=>x.sid===a.sessionId).length,2);
  assert.ok(!f.sent.filter(x=>x.sid===a.sessionId).at(-1)?.command.text.includes('接待安排不变'));
  await assert.rejects(f.call('task_review',{taskId:a.id,runId:original,verdict:'done',summary:'旧版'}));
});

test('A question with a matter reference cannot create or revise work even if an execution tool is selected',async t=>{
  const f=await group(t);
  const [a,b]=f.tasks;
  f.user('接待安排怎么样了？',{matterId:a.matterId});
  for(const task of [a,b]) await f.call('task_inspect',{taskId:task.id});
  await assert.rejects(f.call('task_create',{title:'重复',goal:'重新确认位置'}));
  await assert.rejects(f.call('task_continue',{taskId:a.id,text:'重复执行'}));
  await assert.rejects(f.call('personal_revise',{kind:'rework',taskIds:[b.id],instruction:'重复执行'}));
  assert.equal(f.records.size,2);
  assert.deepEqual(f.tasks.map(task=>task.runs.length),[1,1]);
});

test('A reference to existing work cannot turn the entire main-chat message into a new or continued worker command',async t=>{
  const f=await group(t);
  const [a]=f.tasks;
  const message='请重新检查接待地点。我和你聊过的私事与此无关。';
  f.user(message,{matterId:a.matterId});
  await f.call('task_inspect',{taskId:a.id});
  await assert.rejects(f.call('task_create',{title:'核对地点',goal:message}),/直接转发/);
  await assert.rejects(f.call('task_continue',{taskId:a.id,text:message}),/直接转发/);
  assert.equal(f.records.size,2);
  assert.ok(f.sent.filter(row=>row.sid!==f.owner.id).every(row=>!row.command.text.includes(message)));
});
