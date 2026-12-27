import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './evolution-fixture';
import { WorkspaceFiles } from '../src/tools/files';

async function checkedProject(t:TestContext) {
  const f = fixture(t);
  f.user('请只读核对项目资料并回复检查结果。');
  await f.call('task_create',{title:'核对资料',topic:'项目回顾',goal:'只读检查并回答。'});
  const [task] = f.records.values();
  f.finish();
  f.consume(task.sessionId);
  f.finish(task.sessionId,'已核对本期资料。');
  Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  const inspect = () => f.call('task_inspect',{taskId:task.id});
  await inspect();
  await f.call('task_review',{taskId:task.id,runId:task.current,verdict:'done',summary:'已核对本期资料。'});
  f.finish();
  f.manager.reconcileDeliveries();
  assert.equal(f.manager.personalFeedback(f.owner)?.reports?.length,1);
  const ask = (text:string) => f.user(text,{matterId:task.matterId});
  const at=Date.now()+60_000;
  const follow = () => f.call('personal_followup',{
    taskId:task.id,title:'后续复查',at,expiresAt:at+60_000,
    sources:[{label:'有效项目',path:'now.csv',previousPath:'old.csv',operation:'distinct',column:'item',basisColumns:['unit']}],
  });
  const plans = () => f.manager.continuityViews(f.owner.id)?.continuity ?? [];
  const tick = () => {
    Reflect.set(f.manager,'now',()=>at);
    f.manager.tickContinuity(f.owner.id);
  };
  return {...f,task,inspect,ask,plans,tick,follow};
}

test('Manager binds proposal to a newly inspected owner request. Only direct approval reads the baseline, and the manager tick checks once',async t=>{
  const f=await checkedProject(t);
  writeFileSync(join(f.workspace,'old.csv'),'item,unit\nA,set\nA,set\n');
  writeFileSync(join(f.workspace,'now.csv'),'item,unit\nA,set\nB,set\n');
  f.ask('下次跟进需要哪些资料？');
  await f.inspect();
  await assert.rejects(f.follow());
  assert.deepEqual(f.plans(),[]);
  f.finish();
  f.ask('下一期在本项目跟进核对有效项目，只检查一次。');
  await assert.rejects(f.follow());
  await f.inspect();
  const reads=t.mock.method(WorkspaceFiles.prototype,'readVersionedSnapshot');
  const proposal = await f.follow();
  const [plan]=f.plans();
  assert.equal(plan.status,'proposed');
  assert.equal(JSON.stringify(proposal).includes(plan.token),false);
  assert.equal(reads.mock.calls.length,0);
  const input = {ownerId:f.owner.id,id:plan.id,token:plan.token,op:'confirm'} as const;
  assert.throws(()=>f.manager.actContinuity({...input,ownerId:f.task.sessionId}));
  f.manager.actContinuity(input);
  assert.throws(()=>f.manager.actContinuity(input));
  assert.equal(f.plans()[0].status,'scheduled');
  assert.deepEqual(reads.mock.calls.map(c=>c.arguments[0]),['old.csv']);
  const sent=f.sent.length;
  f.tick();
  f.tick();
  assert.equal(f.plans()[0].status,'completed');
  assert.equal(f.plans()[0].comparisons[0].delta,1);
  assert.deepEqual(reads.mock.calls.map(c=>c.arguments[0]),['old.csv','now.csv']);
  assert.equal(f.sent.length,sent);
});

test('Manager only starts a new run on explicit change. A question, stale approval or old report cannot complete it',async t=>{
  const f=await checkedProject(t);
  const first = f.task.current;
  const change = () => f.call('personal_revise',{taskIds:[f.task.id],kind:'rework',instruction:'仅调整统计说明'});
  f.ask('统计说明改了哪里？');
  await f.inspect();
  await assert.rejects(change());
  assert.equal(f.task.current,first);
  f.finish();
  f.ask('这次只调整统计说明，保留其他依据。');
  await f.inspect();
  await change();
  assert.notEqual(f.task.current,first);
  assert.equal(f.task.runs.length,2);
  assert.equal(f.manager.continuityViews(f.owner.id)?.personalRevisions[0]?.revision,1);
  await assert.rejects(f.call('task_review',{taskId:f.task.id,runId:first,verdict:'done',summary:'旧的核对结果。'}));
  f.manager.reconcileDeliveries();
  const history=f.manager.personalFeedback(f.owner)?.reports??[];
  assert.equal(history.length,1);
  assert.equal(history[0].items[0].runId,first);
});

test('three real managed assignments keep the independent branch when the measured input changes during review',async t=>{
  const f=fixture(t);
  f.user('请分别核对票数、访谈主题以及引用票数的摘要，整理文字结论。');
  for (const title of ['计量','主题','摘要']) await f.call('task_create',{
    title,topic:'核对材料',goal:'单独查清'+title+'并给出文字结果。',noTerminal:true,
  });
  const tasks=[...f.records.values()];
  assert.equal(tasks.length,3);
  const [measure,unrelated,brief]=tasks;
  assert.equal(new Set(tasks.map(task=>task.matterId)).size,1);
  for (const task of tasks) {
    f.consume(task.sessionId);
    f.finish(task.sessionId,task.title+'已查清。');
    assert.equal(task.status,'review');
  }
  f.finish();
  const first=tasks.map(task=>task.current);
  f.user('请重新计算有效票数，调整受影响的摘要，访谈主题保持原样。',{matterId:measure.matterId});
  for (const task of tasks) await f.call('task_inspect',{taskId:task.id});
  const pending=f.sent.length;
  const update=await f.call('personal_revise',{kind:'rework',taskIds:[measure.id],
    instruction:'改用有效票数，摘要采用相同口径。',dependencies:[{taskId:brief.id,dependsOn:[measure.id]}]});
  assert.ok(update);
  assert.deepEqual(tasks.map(task=>task.runs.length),[2,1,2]);
  assert.equal(unrelated.current,first[1]);
  assert.notEqual(measure.current,first[0]);
  assert.notEqual(brief.current,first[2]);
  assert.deepEqual(f.sent.slice(pending).map(row=>row.sid).sort(),[measure.sessionId,brief.sessionId].sort());
  assert.equal(f.manager.personalFeedback(f.owner)?.reports?.length,0);
  await assert.rejects(f.call('task_review',{taskId:brief.id,runId:first[2],verdict:'done',summary:'旧版摘要'}));
  assert.equal(f.manager.personalFeedback(f.owner)?.reports?.length,0);
});

test('Manager rejects writing over a protected path and still permits publication of a separate revision',async t=>{
  const f=fixture(t);
  f.user('请整理活动说明，将文字保存到 Guide.md，使用内置文件工具。');
  await f.call('task_create',{title:'整理说明',topic:'说明修订',goal:'整理文字写入 Guide.md。',outputPaths:['Guide.md'],noTerminal:true});
  const [task]=f.records.values();
  const worker=f.host.catalog.get(task.sessionId);
  f.consume(task.sessionId);
  writeFileSync(join(f.workspace,'Guide.md'),'previous draft');
  f.finish(task.sessionId,'说明初稿已准备。');
  f.finish();
  assert.equal(task.status,'review');
  f.user('现在修改活动说明中的分区介绍，保留初稿，另存新版。',{matterId:task.matterId});
  await f.call('task_inspect',{taskId:task.id});
  await f.call('personal_revise',{kind:'rework',taskIds:[task.id],instruction:'核对分区介绍，另存新版。'});
  assert.deepEqual(task.objectiveChange?.protectedPaths,['Guide.md']);
  assert.equal(f.manager.canPublishProject(worker,true,['Guide.md'],true),false);
  assert.equal(f.manager.canPublishProject(worker,true,['guide.md'],true),false);
  assert.equal(f.manager.canPublishProject(worker,true,undefined),false);
  assert.equal(f.manager.canPublishProject(worker,true,['Guide-2.md'],true),true);
  assert.equal(f.manager.candidateAuthority(worker,['Guide.md']),undefined);
  assert.equal(f.manager.authorize(worker,{id:'edit',kind:'approval',risk:'write',tool:'edit',title:'改稿',detail:'替换',
    target:join(f.workspace,'Guide.md'),before:'previous draft',after:'new'}),false);
  assert.equal(f.manager.authorize(worker,{id:'external',kind:'approval',risk:'external',tool:'mcp_call',title:'调用',detail:'拒绝'}),false);
});
