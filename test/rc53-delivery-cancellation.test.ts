import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog, type StoredSession } from '../src/pi/catalog';
import { confirmedCancelledOverwrite, confirmedCancelledVoiceOperation } from '../src/pi/delivery-cancellation';
import type { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { personalConversation, reportMessage, type PersonalDeliveryReport } from '../src/pi/personal-delivery';
import { projectCertificate } from '../src/pi/project-target';
import { mainIndex } from '../src/pi/renderer/handoff-projection';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { personalReportMessage } from '../src/pi/renderer/personal-delivery-report';
import type { PiSchedule } from '../src/pi/schedule';
import type { Message } from '../src/pi/shared';
import { effectDigest, effectSpec } from '../src/pi/tool-effect-contract';
import { toolAuthorityDigest } from '../src/pi/tool-effects';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const path = '货架.txt', before = '西区', after = '东区';
const summary = '已取消修改，文件内容是模型推测的值。';

function setup(ctx: TestContext, actor = 'user', mode: 'edit' | 'voice' = 'edit') {
  const voice = mode === 'voice';
  const delegationId = voice ? 'voice-69b22fc6-53b0-4dfe-981d-f068e3966eee' : 'delegation';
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
    id:'assignment',current:'run',sessionId:worker.id,matterId:'inventory',delegationId,
    projectSource:'default',projectCertificate:certificate,projectParticipation:{
      ownerId:owner.id,token:'grant',directory:{dev,ino}},
    personalDelivery:true,topic:'仓库',title:'内部修改',goal:'更新货架',summary:'',status:'review',workspace,
    ...(!voice && {runOutputPaths:[path],outputPaths:[path]}),authority:2,created:1,updated:6,revisions:0,takeover:false,files:[],
    runs:[{id:'run',at:2,status:'review',sessionId:worker.id,delegationId,summary:''}],
    settledEvidence:JSON.stringify(['run','idle','answer',false]),
  };
  const command='command', entry='entry', call='edit-call';
  catalog.admit(worker,{id:command,text:task.goal,attachments:[],mode:'steer',status:'queued'});
  assert.ok(catalog.mark(command,worker.id,'consumed',entry));
  const authority=toolAuthorityDigest(worker,{taskId:task.id,delegationId:task.delegationId,runId:'run',authority:2});
  const scope={sid:worker.id,workspace,authority,current:()=>true,personal:true,
    intent:effectDigest([worker.id,task.delegationId,task.id,'run',command,'execution'])};
  const reserved=catalog.effects.reserve(scope,voice
    ? effectSpec('mcp_call',call,{server:'files',tool:'delete_files',arguments:{count:36}})
    : effectSpec('edit',call,{path,oldText:before,newText:after}));
  assert.ok(reserved.kind==='reserved');
  catalog.record(worker.id,voice ? {kind:'approval',id:'approval',callId:call,title:'清理旧版导出',detail:'36 份文件',
    tool:'mcp_call',risk:'external',target:'files/delete_files'} : {kind:'approval',id:'approval',callId:call,title:'覆盖文件',detail:'修改',tool:'edit',
    risk:'write',target:join(workspace,path),before,after},actor,false,{operationId:reserved.operationId,scope});
  const messages: Message[] = [
    {id:entry,entryId:entry,role:'user',text:task.goal,at:3,taskOrigin:'assistant'},
    {id:'rejected',role:'tool',text:'未获批准',at:4,tool:'edit',callId:call,file:path,outcome:'rejected',
      beforeHash:hash(before),afterHash:hash(after),error:true,applied:false},
    {id:'answer',role:'assistant',text:summary,at:5,finalAnswer:true},
  ];
  if (voice) messages.splice(1,1,
    {id:'discovery',role:'tool',tool:'tool_search',text:'',at:3,callId:'search',outcome:'ok',error:false},
    {id:'rejected',role:'tool',text:'未获批准',at:4,tool:'mcp_call',callId:call,outcome:'rejected',error:true});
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
    return { stored:feedback.reports[0].items[0], shown:personalReportMessage(message,cards).text,message,cards };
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

test('036 Personal projects only a proven pre-dispatch voice refusal as cancelled and keeps its Work verdict',async ctx=>{
  const f=setup(ctx,'user','voice');
  const {stored,shown,message,cards}=await f.publish();
  assert.equal(stored.status,'failed');
  assert.equal(stored.failureEvidence,'review');
  assert.equal(stored.summary,summary);
  assert.equal(stored.cancelledOperation,true);
  assert.equal(shown,'已取消。');
  assert.equal(message.text,shown);
  const reopened=reportMessage(JSON.parse(JSON.stringify(message.personalDelivery)));
  assert.equal(personalReportMessage(reopened,cards).text,shown);
  assert.equal(mainIndex([reopened],new Map([[reopened.id,cards!]])).conversation[0].text,shown);
  assert.equal(personalReportMessage(reopened,[]).text,'暂时无法查看这份汇报。');
  assert.deepEqual(f.catalog.unresolved(f.task.sessionId),[]);
});

test('036 a manager, expiry or a cancelled-sounding review cannot manufacture a personal refusal',async ctx=>{
  for(const actor of ['manager','superseded']){
    const f=setup(ctx,actor,'voice');
    const {stored,shown}=await f.publish();
    assert.equal(stored.cancelledOperation,undefined);
    assert.match(shown,/这部分结果未通过核对/);
    assert.doesNotMatch(shown,/已取消/);
  }
});

test('036 voice cancellation needs the same single command, action and user decision without dispatch evidence',ctx=>{
  const {catalog,task,messages}=setup(ctx,'user','voice');
  const check=()=>confirmedCancelledVoiceOperation(catalog,task,messages);
  assert.equal(check(),true);
  for(const change of [{current:'different'},{authority:3},{delegationId:'voice-69b22fc6-53b0-4dfe-981d-f068e3966eef'},
    {sessionId:'other'},{runOutputPaths:[path]},{deliveryId:'joint'},{takeover:true}]){
    assert.equal(confirmedCancelledVoiceOperation(catalog,{...task,...change},messages),false);
  }
  const [input,search,call,answer]=messages;
  for(const changed of [{outcome:'unknown'},{outcome:'error'},{outcome:'superseded'},{applied:true},{callId:'other'},
      {priorWorkspace:true},{running:true},{error:false},{truncated:true}])
    assert.equal(confirmedCancelledVoiceOperation(catalog,task,[input,search,{...call,...changed},answer]),false);
  for(const other of [input,call,{...search,error:true},{...search,tool:'write',applied:true},
      {...search,tool:'mcp_call',outcome:'ok'},{...answer,lengthTruncated:true as const}]){
    assert.equal(confirmedCancelledVoiceOperation(catalog,task,[...messages,other]),false);
  }
  for(const sql of ["UPDATE decisions SET approved=1","DELETE FROM decisions","DELETE FROM pi_tool_attempts",
    "DELETE FROM pi_input_receipts","UPDATE pi_tool_effects SET state='unknown'","UPDATE pi_tool_effects SET state='done'",
    "UPDATE pi_tool_effects SET reported='ok'","UPDATE pi_tool_effects SET receipt='received'",
    "INSERT INTO external_calls VALUES('other','worker','other','files',5)",
    "INSERT INTO pi_tool_attempts SELECT sid,intent,'another',operation_id FROM pi_tool_attempts"]){
    catalog.db.exec('SAVEPOINT refusal');
    catalog.db.exec(sql);
    assert.equal(check(),false,sql);
    catalog.db.exec('ROLLBACK TO refusal; RELEASE refusal');
  }
  assert.equal(check(),true);
});

test('036 a voice refusal must never hide another item, an actual write or an uncertain delivery',async ctx=>{
  const {stored,message,cards}=await setup(ctx,'user','voice').publish();
  const base=message.personalDelivery!;
  const show=(report:PersonalDeliveryReport)=>personalReportMessage(reportMessage(report),cards).text;
  for(const item of [{...stored,cancelledOperation:undefined},{...stored,effects:undefined},
      {...stored,failureEvidence:'system' as const,summary:'外部执行结果尚未确认。'}]){
    const text=show({...base,items:[item]});
    assert.match(text,/本次交付未完成/);
    assert.doesNotMatch(text,/已取消/);
  }
  const changed=show({...base,items:[{...stored,effects:[{path:'已有结果.txt',kind:'write'}]}]});
  assert.match(changed,/已写入 已有结果.txt/);
  const next={...stored,taskId:'next',sessionId:'next-session',runId:'next-run',status:'done' as const,
    summary:'已完成另一项',cancelledOperation:undefined,failureEvidence:undefined};
  const mixed=reportMessage({...base,items:[stored,next]});
  const first=cards![0];
  const other={...first,task:{...first.task,id:next.taskId,sessionId:next.sessionId},runId:next.runId,status:'done' as const};
  assert.match(personalReportMessage(mixed,[first,other]).text,/本次交付部分完成[\s\S]+已完成另一项/);
  assert.match(show({...base,unstarted:[{taskId:'next',matterId:'inventory',sessionId:'later',title:'后续',reason:'failed'}]}),/后续部分尚未开始/);
});
