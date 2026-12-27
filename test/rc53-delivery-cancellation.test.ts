import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog, type StoredSession } from '../src/pi/catalog';
import { confirmedCancelledOverwrite } from '../src/pi/delivery-cancellation';
import type { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { personalConversation } from '../src/pi/personal-delivery';
import { projectCertificate } from '../src/pi/project-target';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { personalReportMessage } from '../src/pi/renderer/personal-delivery-report';
import type { PiSchedule } from '../src/pi/schedule';
import type { Message } from '../src/pi/shared';
import { effectDigest, effectSpec } from '../src/pi/tool-effect-contract';
import { toolAuthorityDigest } from '../src/pi/tool-effects';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const path = '货架.txt', before = '西区', after = '东区';
const summary = '已取消修改，文件内容是模型推测的值。';

function setup(ctx: TestContext, actor = 'user') {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'friend-cancelled-delivery-')));
  const workspace = join(root,'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace,path),before);
  const profile = join(root,'profile');
  const catalog = new PiCatalog(profile);
  const owner: StoredSession = { id:'owner',kind:'assistant',title:'Personal',status:'idle',model:'fixture',
    permission:'ask',workspace,delegationRoot:workspace,archived:false,pinned:false,created:1,updated:3 };
  const worker: StoredSession = { ...owner,id:'worker',kind:'task',taskId:'assignment',delegationRoot:undefined,
    temporary:false,piSessionId:'pi-worker' };
  catalog.save(owner);
  catalog.save(worker);
  const certificate=projectCertificate(workspace);
  const { dev, ino } = statSync(workspace);
  const task: Assignment = {
    id:'assignment',current:'run',sessionId:worker.id,matterId:'inventory',delegationId:'delegation',
    projectSource:'default',projectCertificate:certificate,projectParticipation:{
      ownerId:owner.id,token:'grant',directory:{dev,ino}},
    personalDelivery:true,topic:'仓库',title:'内部修改',goal:'更新货架',summary:'',status:'review',workspace,
    runOutputPaths:[path],outputPaths:[path],authority:2,created:1,updated:6,revisions:0,takeover:false,files:[],
    runs:[{id:'run',at:2,status:'review',sessionId:worker.id,delegationId:'delegation',summary:''}],
    settledEvidence:JSON.stringify(['run','idle','answer',false]),
  };
  const command='command', entry='entry', call='edit-call';
  catalog.admit(worker,{id:command,text:task.goal,attachments:[],mode:'steer',status:'queued'});
  assert.ok(catalog.mark(command,worker.id,'consumed',entry));
  const authority=toolAuthorityDigest(worker,{taskId:task.id,delegationId:task.delegationId,runId:'run',authority:2});
  const scope={sid:worker.id,workspace,authority,current:()=>true,personal:true,
    intent:effectDigest([worker.id,task.delegationId,task.id,'run',command,'execution'])};
  const reserved=catalog.effects.reserve(scope,effectSpec('edit',call,{path,oldText:before,newText:after}));
  assert.ok(reserved.kind==='reserved');
  catalog.record(worker.id,{kind:'approval',id:'approval',callId:call,title:'覆盖文件',detail:'修改',tool:'edit',
    risk:'write',target:join(workspace,path),before,after},actor,false,{operationId:reserved.operationId,scope});
  const messages: Message[] = [
    {id:entry,entryId:entry,role:'user',text:task.goal,at:3,taskOrigin:'assistant'},
    {id:'rejected',role:'tool',text:'未获批准',at:4,tool:'edit',callId:call,file:path,outcome:'rejected',
      beforeHash:hash(before),afterHash:hash(after),error:true,applied:false},
    {id:'answer',role:'assistant',text:summary,at:5,finalAnswer:true},
  ];
  catalog.db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT');
  catalog.db.prepare('INSERT INTO assignments VALUES(?,?)').run(task.id,JSON.stringify(task));
  const host={catalog,root:profile,config:{desktop:()=>({assistantEnabled:true})},
    pending:()=>[],currentRequestId:()=>undefined,currentInput:()=>undefined,
    view:()=>({session:worker,messages,pending:[],tools:[]}),changed(){},updatePersonalLastReply(){}} as unknown as PiHost;
  const manager=new Manager(host,{describe:()=>undefined} as unknown as PiSchedule);
  ctx.after(()=>{manager.close();catalog.close();rmSync(root,{recursive:true,force:true});});
  manager.setProjectAccess({candidates:()=>[workspace],permitted:(id,dir)=>id===owner.id && dir===workspace});
  async function publish(){
    const signal=new AbortController().signal;
    await manager.call(owner,'task_inspect',{taskId:task.id},signal);
    await manager.call(owner,'task_review',{taskId:task.id,runId:task.current,verdict:'failed',summary},signal);
    manager.reconcileDeliveries();
    const feedback=manager.personalFeedback(owner)!;
    assert.equal(feedback.reports.length,1);
    const [message]=personalConversation([],feedback).messages;
    const updated={...task,pending:[],runs:[{...task.runs[0],status:'failed'}]};
    const cards=reportCards([message],[updated]).get(message.id);
    return { stored:feedback.reports[0].items[0], shown:personalReportMessage(message,cards).text };
  }
  return {catalog,task,messages,publish};
}

test('a rejected overwrite in the consumed run publishes one cancellation, preserving the real failed verdict and raw review', async ctx=>{
  const f=setup(ctx);
  assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,f.messages),path);
  const {stored,shown}=await f.publish();
  assert.equal(stored.status,'failed');
  assert.equal(stored.failureEvidence,'missing');
  assert.equal(stored.summary,summary);
  assert.equal(stored.cancelledOverwrite,path);
  assert.match(shown,/取消/);
  assert.match(shown,/覆盖/);
  assert.doesNotMatch(shown,/模型推测|已写入|缺少指定|未通过|内部修改/);
  assert.equal(readFileSync(join(f.task.workspace,path),'utf8'),before);
});

test('a manager denial has identical model text and no proof of a user decision', async ctx=>{
  const f=setup(ctx,'manager');
  assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,f.messages),undefined);
  const {stored,shown}=await f.publish();
  assert.equal(stored.cancelledOverwrite,undefined);
  assert.match(shown,/缺少指定文件/);
  assert.doesNotMatch(shown,/已取消|模型推测/);
});

test('changed authorization, execution, file, ambiguous input or unknown writes cannot be described as a cancellation',ctx=>{
  const f=setup(ctx);
  for(const change of [{current:'old'}, {delegationId:'elsewhere'}, {id:'another'}, {authority:3},
    {runOutputPaths:['另一个.txt']}, {runOutputPaths:[path,'第二份.txt']}])
    assert.equal(confirmedCancelledOverwrite(f.catalog,{...f.task,...change},f.messages),undefined);
  const [input,edit]=f.messages;
  for(const change of [{file:'另一个.txt'},{callId:'stale'},{outcome:'unknown'},{outcome:'superseded'},
    {running:true},{applied:true},{applied:undefined},{beforeHash:undefined},{priorWorkspace:true}])
    assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,[input,{...edit,...change}]),undefined);
  for(const another of [input,edit,{...edit,applied:true},{...edit,tool:'run_shell',outcome:'unknown'}])
    assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,[...f.messages,another]),undefined);
  f.catalog.db.prepare("UPDATE commands SET state='discarded' WHERE sid=?").run(f.task.sessionId);
  assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,f.messages),undefined);
});

test('the approval, attempt and terminal declined operation must all match',ctx=>{
  const f=setup(ctx);
  for(const alter of ["UPDATE decisions SET approved=1","UPDATE decisions SET sid='other'",
    "UPDATE pi_tool_effects SET state='unknown'","UPDATE pi_tool_effects SET origin='other'",
    "UPDATE pi_tool_effects SET target='wrong-output'","DELETE FROM pi_tool_attempts","DELETE FROM decisions"]){
    f.catalog.db.exec('SAVEPOINT control');
    f.catalog.db.exec(alter);
    assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,f.messages),undefined,alter);
    f.catalog.db.exec('ROLLBACK TO control; RELEASE control');
  }
  assert.equal(confirmedCancelledOverwrite(f.catalog,f.task,f.messages),path);
});
