import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { Assignment } from '../src/pi/manager';
import type { Action, Message } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';

type Input = Extract<ToWorker,{type:'send'}>;
type Send = Extract<Action,{type:'send'}>;
const brief = {title:'查验入库',topic:'秋季仓储',goal:'读取 stock.csv 汇总，保存到 total.txt。',outputPaths:['total.txt']};

// Use the real catalog, scoped decision registry, manager, Pi admission and
// consumption paths. Only the subprocess boundary is replaced.
function fixture(t:TestContext, temporary = false) {
  const base = realpathSync(mkdtempSync(join(tmpdir(),'friend-rc51-engine-')));
  const workspace = join(base,'ledger');
  mkdirSync(workspace);
  const host = new PiHost(join(base,'profile'),'',{
    get:()=>({profiles:[{id:'stub',model:'stub',baseUrl:'',active:true,locked:false}],
      permission:'ask',defaultMode:'steer',webConfigured:false,webProvider:'duckduckgo'}),
    model:()=>{throw Error('Unexpected model call');},web:()=>({provider:'duckduckgo'}),
  },()=>{});
  const coordinator = new Coordinator(host,{tools:()=>[]} as unknown as DesktopActions);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  if (!temporary) owner.delegationRoot = workspace;
  host.catalog.save(owner);
  const decisions = new PersonalDecisionService(id=>id===owner.id);
  manager.setDecisionService(decisions);
  manager.setProjectDecisionService(decisions);
  manager.setProjectAccess({candidates:()=>[],permitted:(id,path)=>id===owner.id && path===workspace});
  const sent: {sid:string;command:Input}[] = [];
  const runners = new Map<string,unknown>();
  function open({id,workspace}:{id:string;workspace:string}) {
    if (!runners.has(id)) runners.set(id,{
      ready:true,messages:[] as Message[],pending:new Map(),callbacks:new Map(),questionTimers:new Map(),
      remotes:new Map(),tools:[],revision:0,protectedProject:workspace,
      child:{exitCode:0,signalCode:null,connected:true,once(){},on(){},off(){},kill(){},
        send(command:ToWorker){if (command.type==='send') sent.push({sid:id,command});}},
    });
    return runners.get(id);
  }
  Reflect.set(host,'open',open);
  Reflect.set(host,'live',runners);
  t.after(async()=>{coordinator.close();await host.close();rmSync(base,{recursive:true,force:true});});
  const records = Reflect.get(manager,'records') as Map<string,Assignment>;
  const receive = (sid:string,event:FromWorker) => Reflect.get(host,'receive').call(host,host.catalog.get(sid),runners.get(sid),event);
  function consume(sid:string) {
    const cmd = sent.findLast(s=>s.sid===sid)?.command;
    assert.ok(cmd);
    const id = randomUUID();
    receive(sid,{type:'message',message:{id,entryId:id,role:'user',at:Date.now(),
      text:cmd.text.slice(0,cmd.materialIndex?.length),taskOrigin:cmd.taskOrigin,taskReference:cmd.taskReference,
      ...(cmd.personalTurn && {personalTurn:{requestId:cmd.id,kind:cmd.personalTurn}})}});
    receive(sid,{type:'ack',id:cmd.id,entryId:id,status:'consumed'});
    return cmd;
  }
  function user(text:string, options:Partial<Send>={}) {
    manager.input({type:'send',id:owner.id,personalChat:true,text,requestId:randomUUID(),...options});
    return consume(owner.id);
  }
  function finish(sid=owner.id,text='收到') {
    const id = randomUUID();
    receive(sid,{type:'message',message:{id,entryId:id,at:Date.now(),role:'assistant',text,finalAnswer:true}});
    receive(sid,{type:'settled',aborted:false});
  }
  const pending = ()=>decisions.pending(owner.id);
  const call = (name:string,args:Record<string,unknown>={})=>manager.call(owner,name,args,new AbortController().signal);
  async function missing() {
    user('读取 stock.csv 汇总，保存到 total.txt。');
    await call('task_create',brief);
    finish();
    const [task] = records.values();
    assert.equal(task.status,'waiting');
    assert.equal(pending().length,1);
    assert.equal(task.runs.length,0);
    return task;
  }
  return {base,workspace,host,manager,owner,records,decisions,receive,call,sent,pending,user,consume,finish,missing};
}

test('06 · a ticket without a selected matter binds only the matching files, leaves a question alone and resumes once',async t=>{
  const f=fixture(t);
  const task=await f.missing();
  const source=join(f.base,'stock.csv');
  writeFileSync(source,'item,weight\ntea,4\n');
  f.host.draftMaterials.scope(f.owner,true);
  f.host.selectionCurrent=(id,path)=>id===f.owner.id && path===source;
  const [d]=f.pending();
  const options={attachments:[source],supply:{decisionId:d.id,token:d.token}};
  const question=f.user('先别补件，只看看有什么字段？',options);
  assert.equal(question.taskReference,undefined);
  assert.match(question.context!,/pendingSupply/);
  assert.ok(question.text.includes('item,weight'));
  assert.ok(!question.context!.includes(d.token));
  f.finish();
  assert.equal(f.pending().length,1);
  assert.equal(task.runs.length,0);
  assert.ok(!existsSync(join(f.workspace,'stock.csv')));
  const command=f.user('这是仓储要补的资料，请继续。顺便看看第二行。',options);
  assert.equal(command.taskReference,undefined);
  assert.ok(command.context!.includes(task.matterId));
  await assert.rejects(f.call('task_reply',{index:1,quote:'请继续'}));
  await f.call('task_supply_files');
  assert.equal(f.pending().length,0);
  assert.equal(readFileSync(join(f.workspace,'stock.csv'),'utf8'),readFileSync(source,'utf8'));
  assert.equal(task.runs.length,1);
  assert.equal(task.inputResume?.requestId,command.id);
  const workers=f.sent.filter(s=>s.sid===task.sessionId);
  assert.equal(workers.length,1);
  assert.equal(workers[0].command.text,brief.goal);
  assert.equal(workers[0].command.id,task.inputResume?.commandId);
  assert.ok(!workers[0].command.context?.includes('顺便看看'));
  await assert.rejects(f.call('task_supply_files'));
  await assert.rejects(f.call('task_continue',{taskId:task.id,text:'继续'}));
  await assert.rejects(f.call('task_run_once',{taskId:task.id}));
  await assert.rejects(f.call('task_create',{...brief,outputPaths:undefined}));
  assert.equal(f.sent.filter(s=>s.sid===task.sessionId).length,1);
  assert.equal(f.records.size,1);
  const receipt=()=>f.host.catalog.db.prepare('SELECT entry_id FROM pi_input_receipts WHERE request_id=? AND sid=?')
    .get(workers[0].command.id,task.sessionId);
  assert.equal(receipt(),undefined);
  f.consume(task.sessionId);
  assert.ok(receipt());
});

test('07 · original directory requires a live exact matter or file mention, rechecks missing files, then releases only the original task',async t=>{
  const f=fixture(t), task=await f.missing();
  const other=f.user('最近天气怎样？');
  assert.doesNotMatch(other.context!,/pendingDecisions/);
  await assert.rejects(f.call('task_reply',{index:1,quote:'天气'}));
  f.finish();
  const reminder='秋季仓储的资料已放好，请继续。';
  const reply=()=>f.call('task_reply',{index:1,quote:reminder});
  f.user(reminder);
  await assert.rejects(reply(),/仍未找到/);
  assert.equal(task.runs.length,0);
  f.finish();
  writeFileSync(join(f.workspace,'stock.csv'),'new');
  f.user(reminder);
  await reply();
  assert.equal(task.runs.length,1);
  assert.equal(f.records.size,1);
});

test('08 · a same-name copy needs a choice, stale turns cannot authorize, and the next original-location answer releases once',async t=>{
  const f=fixture(t), task=await f.missing();
  mkdirSync(join(f.workspace,'archive'));
  writeFileSync(join(f.workspace,'archive','stock.csv'),'old');
  writeFileSync(join(f.workspace,'stock.csv'),'new');
  const notice='秋季仓储的资料已就位，请接着做。';
  f.user(notice);
  const result=await f.call('task_reply',{index:1,quote:notice});
  assert.deepEqual((result as {candidates:string[]}).candidates.sort(),['archive/stock.csv','stock.csv']);
  assert.equal(f.pending().length,1);
  assert.equal(task.runs.length,0);
  f.finish();
  const correction='不要用原目录，请先等一下。';
  f.user(correction);
  await f.call('task_reply',{index:1,quote:'原目录'});
  assert.equal(task.runs.length,0);
  f.finish();
  const choice='请使用原目录的文件。';
  const clarification=f.user(choice);
  assert.match(clarification.context!,/sameNameCandidates/);
  await assert.rejects(f.call('task_reply',{index:1,quote:notice}));
  await f.call('task_reply',{index:1,quote:choice});
  assert.equal(task.runs.length,1);
  assert.equal(f.pending().length,0);
  assert.equal(readFileSync(join(f.workspace,'stock.csv'),'utf8'),'new');
  assert.equal(readFileSync(join(f.workspace,'archive','stock.csv'),'utf8'),'old');
});

test('13 · an unknown write cannot be replayed by continuation, retry or a fresh task to the same output',async t=>{
  const f=fixture(t);
  f.user('请保存到 total.txt。');
  await f.call('task_create',{...brief,goal:'保存到 total.txt。'});
  f.finish();
  const [task]=f.records.values();
  f.consume(task.sessionId);
  const path=join(f.workspace,'total.txt');
  writeFileSync(path,'existing');
  f.host.catalog.db.prepare(`INSERT INTO pi_tool_effects
    (operation_id,sid,intent,ordinal,step,authority,origin,tool,target,signature,state,issued)
    VALUES(?,?,?,1,1,?,'fixture','write',?,?,'unknown',?)`)
    .run(randomUUID(),task.sessionId,task.current!,String(task.authority),path,'fixture',Date.now());
  f.finish(task.sessionId);
  f.user('等等，如果已经保存就别再写 total.txt。',{matterId:task.matterId});
  await f.call('task_inspect',{taskId:task.id});
  await assert.rejects(f.call('task_continue',{taskId:task.id,text:'再存一次'}),/核实/);
  await assert.rejects(f.call('task_run_once',{taskId:task.id}),/核实/);
  await assert.rejects(f.call('task_create',{...brief,title:'新建一次',goal:'另存 total.txt'}),/核实/);
  await assert.rejects(f.call('task_create',{title:'绕过原任务',goal:'用其他方式重写'}),/核实/);
  assert.equal(f.records.size,1);
  assert.equal(f.sent.filter(s=>s.sid===task.sessionId).length,1);
  assert.equal(readFileSync(path,'utf8'),'existing');
  assert.equal(f.host.catalog.unresolved(task.sessionId).length,1);
});

for(const temporary of [false,true]) test('Work only reads verified '+(temporary?'temporary':'project')+' origins without acquiring control',async t=>{
  const f=fixture(t,temporary);
  f.user('独立完成核对');
  await f.call('task_create',{title:'核对',goal:'核对已提供的资料'});
  const [task]=f.records.values();
  const count=f.sent.length;
  assert.equal(f.manager.workProjectReadable(task.id),true);
  assert.equal(f.sent.length,count);
  assert.equal(task.takeover,false);
  const work=f.host.catalog.get(task.sessionId);
  work.privateAssignmentHistory=true;
  assert.equal(f.manager.workProjectReadable(task.id),false);
  delete work.privateAssignmentHistory;
  if(temporary) {
    assert.ok(!task.projectParticipation);
    const old=task.temporaryOrigin!;
    delete task.temporaryOrigin;
    assert.equal(f.manager.workProjectReadable(task.id),false);
    task.temporaryOrigin=old;
  } else {
    delete f.owner.delegationRoot;
    assert.equal(f.manager.workProjectReadable(task.id),false);
    f.owner.delegationRoot=f.workspace;
  }
  assert.equal(f.manager.workProjectReadable(task.id),true);
  renameSync(task.workspace,task.workspace+'-old');
  mkdirSync(task.workspace);
  assert.equal(f.manager.workProjectReadable(task.id),false);
});

test('a stale attachment token cannot silently become a directory confirmation',async t=>{
  const f=fixture(t), task=await f.missing();
  writeFileSync(join(f.workspace,'stock.csv'),'already present');
  const [d]=f.pending();
  f.user('资料就绪',{matterId:task.matterId,supply:{decisionId:d.id,token:randomUUID()}});
  await assert.rejects(f.call('task_supply_files'));
  await assert.rejects(f.call('task_reply',{index:1,quote:'资料就绪'}));
  assert.equal(f.pending().length,1);
  assert.equal(task.runs.length,0);
});

test('directory search rechecks the original authorization after asynchronous enumeration',async t=>{
  const f=fixture(t), task=await f.missing();
  writeFileSync(join(f.workspace,'stock.csv'),'new');
  f.user('stock.csv 已放好，继续。');
  const release=f.call('task_reply',{index:1,quote:'stock.csv 已放好，继续。'});
  f.manager.setProjectAccess({candidates:()=>[],permitted:()=>false});
  await assert.rejects(release,/变化|失效/);
  assert.equal(task.runs.length,0);
  assert.equal(f.manager.workProjectReadable(task.id),false);
});

test('one consumed delegation produces a single verified report, then an explicit revision requires fresh inspection',async t=>{
  const f=fixture(t);
  const source=f.user('请只读检查并回复结论。');
  const args={title:'核对',topic:'验算',goal:'只读检查，答复结果。'};
  await f.call('task_create',args);
  await f.call('task_create',args);
  assert.equal(f.records.size,1);
  const [task]=f.records.values();
  const reports=()=>f.manager.personalFeedback(f.owner)?.reports??[];
  assert.equal(reports().length,0);
  f.finish();
  f.consume(task.sessionId);
  f.finish(task.sessionId,'两次核对结果一致。');
  assert.equal(reports().length,0);
  Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  f.consume(f.owner.id);
  await f.call('task_inspect',{taskId:task.id});
  const approve=()=>f.call('task_review',{taskId:task.id,runId:task.current,verdict:'done',summary:'两次核对结果一致。'});
  await approve();
  await assert.rejects(approve());
  f.finish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(reports().length,1);
  assert.equal(reports()[0].delegationId,source.id);
  const first=task.current;
  const q=f.user('核对的结论是什么？',{matterId:task.matterId});
  assert.doesNotMatch(q.context!,/projectFileRoute/);
  await f.call('task_inspect',{taskId:task.id});
  await assert.rejects(f.call('task_continue',{taskId:task.id,text:'再做一次'}),/核对已有结果/);
  assert.equal(task.current,first);
  f.finish();
  const next=f.user('请重新核对遗漏项。',{matterId:task.matterId});
  const revise=()=>f.call('task_continue',{taskId:task.id,text:'核对遗漏项。'});
  await assert.rejects(revise(),/task_inspect/);
  await f.call('task_inspect',{taskId:task.id});
  await revise();
  await assert.rejects(revise(),/重复/);
  assert.equal(task.delegationId,next.id);
  assert.notEqual(task.current,first);
  assert.equal(task.runs.length,2);
  assert.equal(reports().length,1);
  assert.equal(reports()[0].items[0].runId,first);
});

test('paired Personal corrections keep the authenticated requirement but send only the model brief',async t=>{
  const f=fixture(t);
  f.user('开发 PDF 和 Excel 导出功能');
  await f.call('task_create',{title:'文件导出',goal:'实现两种导出',deliverables:['PDF','Excel']});
  f.finish();
  const tasks=[...f.records.values()];
  assert.equal(tasks.length,2);
  for (const task of tasks) f.consume(task.sessionId);
  const [task]=tasks;
  const request=f.user('今天我不在办公室，修复图例遮挡。',{matterId:task.matterId});
  await f.call('task_inspect',{taskId:task.id});
  const revise=()=>f.call('task_continue',{taskId:task.id,text:'修复导出图例的遮挡。'});
  await revise();
  await assert.rejects(revise());
  for (const member of tasks) {
    const commands=f.sent.filter(s=>s.sid===member.sessionId);
    assert.equal(commands.length,2);
    assert.match(commands[1].command.text,/修复导出图例/);
    assert.doesNotMatch(JSON.stringify(commands[1].command),/办公室/);
    assert.equal(member.delegationId,request.id);
  }
});

test('08 · a same-name original replaced between clarification and selection requires fresh confirmation',async t=>{
  const f=fixture(t), task=await f.missing();
  const path=join(f.workspace,'stock.csv');
  mkdirSync(join(f.workspace,'copy'));
  writeFileSync(join(f.workspace,'copy','stock.csv'),'backup');
  writeFileSync(path,'first');
  const reply=async (quote:string)=>{
    f.user(quote);
    const result=await f.call('task_reply',{index:1,quote});
    f.finish();
    return result as {status:string;changed?:boolean};
  };
  assert.equal((await reply('秋季仓储的资料已放好。')).status,'pending');
  renameSync(path,join(f.workspace,'first.csv'));
  writeFileSync(path,'second');
  const result=await reply('用原目录里的那份。');
  assert.equal(result.changed,true);
  assert.equal(result.status,'pending');
  assert.equal(task.runs.length,0);
  assert.equal((await reply('确认用原目录里的新文件。')).status,'resolved');
  assert.equal(task.runs.length,1);
});

test('compact ambiguous source names do not create a suffix wait or send a guessed path to Work',async t=>{
  const f=fixture(t);
  const request='读取样记录.csv，求平均值。';
  f.user(request);
  await assert.rejects(f.call('task_create',{title:'分析',goal:request}),/文件名/);
  await assert.rejects(f.call('task_create',{title:'分析',goal:'核对 取样记录.csv 的内容。'}),/文件名/);
  assert.equal(f.pending().length,0);
  assert.equal(f.records.size,0);
  f.finish();
  f.user('请读取「取样记录.csv」，求平均值。');
  await f.call('task_create',{title:'分析',goal:'核对 取样记录.csv 的内容。'});
  assert.deepEqual(f.pending()[0].paths,['取样记录.csv']);
});
