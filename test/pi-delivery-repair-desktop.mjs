// A14. A single user message, a real rejected artifact, a bounded correction on the
// original pair, a second independent test, and one durable report after restart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';
import { pdf } from './pi-delivery-samples.mjs';

const failed=process.argv.includes('--terminal-failure');
const late=process.argv.includes('--late-change');
const output=resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright'),
  failed?'delivery-failure':late?'delivery-recheck':'delivery-quiet-repair');
mkdirSync(output,{recursive:true});
const project='报表助手';
const prompt='给报表助手开发 PDF 导出，检查第二页页脚，完成后告诉我。';
const proof={
  source:JSON.parse(readFileSync(join(repo,'dist-pi/build-info.json'),'utf8')).sourceSha256,
  passed:false,fixtureModel:true,failed,checks:[],errors:[],events:[],screens:[],samples:[],
};
let buildId,checkId,writes=0,checks=0,reviews=0,repairs=0;
const onTest=deferred(),onRepair=deferred(),onPass=deferred();
const sha=(input)=>createHash('sha256').update(input).digest('hex');
const model=await fixture((body,index)=>{
  if (index>65) throw Error('unexpected repeated execution');
  const input=lastUser(body);
  const calls=body.messages.slice(body.messages.findLastIndex((m)=>m.role==='user')+1).filter((m)=>m.role==='tool');
  const key=calls.at(-1)?.tool_call_id?.split('_')[0];
  const take=(op,args,id)=>tool(op,args,id+'_'+index);
  const manager=toolNames(body).includes('task_create');
  let result;
  if (key) {
    try { result=JSON.parse(toolText(body).at(-1)); }
    catch { result={error:toolText(body).at(-1)?.slice(0,200)}; }
  }
  proof.events.push({index,manager,key,status:result?.status,issues:result?.delivery?.issues,error:result?.error});
  if (manager) {
    if (input.includes('[Friend 任务事件]')) {
      const entries=JSON.parse(input.slice(input.indexOf('[Friend 任务事件]')+'[Friend 任务事件]'.length).trim());
      const tasks=entries.filter((e)=>e.eventKind==='review').map((e)=>e.taskId);
      if(!tasks.length) return '无需进一步处理。';
      if (key==='inspect') {
        assert.equal(result.status,'review',JSON.stringify(result));
        if(result.delivery?.issues?.length) {
          proof.defects=result.delivery.issues;
          if (!failed) {
            assert.equal(repairs++,0);
            return take('task_continue',{taskId:buildId,text:'第二页页脚被裁切，修复后重新提交。'},'repair');
          }
        }
        assert.ok(failed || checks===2 || (late && checks===3));
        return take('task_review',{taskId:result.taskId,runId:result.runId,verdict:failed?'failed':'done',
          summary:failed?'第二页页脚未通过验证，已保留报告。':
            result.taskId===buildId?'已修正导出 PDF 的第二页页脚。':'重新运行测试，第二页页脚在可见区域。'},'verdict');
      }
      if (key==='repair') {
        assert.equal(result.status,'running',JSON.stringify(result));
        return '正在静默补做。';
      }
      if (key==='verdict') {
        assert.equal(result.status,failed?'failed':'done',JSON.stringify(result));
        reviews++;
        if (late && reviews===2) {
          // The manager has recorded both verdicts, but its coordination turn has
          // not finished. Preserve the artifact itself and change a test input.
          writeFileSync(join(workspace,'test-value.txt'),'revised');
          proof.changedBeforePublication=true;
        }
      }
      const target=tasks[calls.filter((m)=>m.tool_call_id.startsWith('verdict_')).length];
      return target?take('task_inspect',{taskId:target},'inspect'):'自动核验完成。';
    }
    if(!key) return take('task_create',{title:'导出 PDF 报告',topic:'报表交付',goal:'完成 PDF 并核对页脚。',
      agentMode:'standard',projectQuote:project,deliverables:['PDF'],verificationGoal:'对交付版本实跑测试，复核 PDF。'},'dispatch');
    assert.ok(result?.verification,JSON.stringify(result));
    buildId=result.taskId;
    checkId=result.verification.taskId;
    return '两条分工已创建，这段文字不应进入主对话。';
  }
  if (!key) return take('delivery_progress',{op:'status'},'scope');
  if (key==='scope') {
    assert.equal(result.version,1,JSON.stringify(result));
    return take('delivery_progress',{op:'adopt',version:1,items:['PDF'],
      plan:result.role==='build'?'导出两页 PDF，保留页脚。':'独立复核页脚与测试结果。'},'adopt');
  }
  if (key==='adopt' && result.role==='build') {
    writes++;
    if (writes===1) return take('write',{path:'report.pdf',content:pdf('01')},'write');
    assert.equal(writes,2);
    return {...take('edit',{path:'report.pdf',oldText:'32 01 Td (Page 2)',newText:'32 31 Td (Page 2)'},'write'),hold:onRepair.promise};
  }
  if (key==='adopt' && result.role==='check') {
    return result.candidate ? take('run_tests',{},'tests') : '等待当前 PDF 完成。';
  }
  if (key==='write') {
    assert.equal(result.status,'applied',JSON.stringify(result));
    return take('delivery_progress',{op:'submit',version:1,files:[{path:'report.pdf',items:['PDF']}]},'submit');
  }
  if (key==='submit') {
    assert.ok(result.readyForCheck,JSON.stringify(result));
    return '本次实际文件已提交。';
  }
  if (key==='tests') {
    checks++;
    if(late && checks===3) {
      assert.equal(reviews,2);
      assert.equal(readFileSync(join(workspace,'test-value.txt'),'utf8'),'revised');
      proof.retestedCurrentVersion=true;
    }
    assert.equal(result.status,checks===1?'failed':'passed',JSON.stringify(result));
    return {hold:checks===1?onTest.promise:onPass.promise,content:checks===1?'独立测试失败，页脚需修正。':'修订后的测试通过。'};
  }
  throw Error(JSON.stringify({key,result}));
});
const isolated=await isolatedApp(model,process.env.FRIEND_TEST_CANDIDATE,{hidden:true});
const workspace=join(isolated.root,project);
mkdirSync(workspace);
writeFileSync(join(workspace,'test-value.txt'),'original');
writeFileSync(join(workspace,'package.json'),JSON.stringify({scripts:{test:
  "grep -a -q '32 31 Td (Page 2)' report.pdf && grep -a -q '/Count 2' report.pdf"}}));
let page,client,owner;
const button=(name)=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
const view=(id)=>page.evaluate((sid)=>window.friendPi.view(sid),id);
const state=()=>page.evaluate(()=>window.friendPi.snapshot());
const act=(a)=>page.evaluate((input)=>window.friendPi.act(input),a);
const reports=async()=>(await view(owner)).messages.filter((m)=>m.personalDelivery);
const wait=(read,label)=>eventually(async()=>{
  if (model.errors.length||proof.errors.length) throw Error(JSON.stringify([model.errors,proof.errors]));
  return read();
},label,35000);
async function launch() {
  ({app:client,page}=await isolated.launch());
  page.on('pageerror',(error)=>proof.errors.push(String(error)));
  page.on('dialog',async(dialog)=>{proof.errors.push('Unexpected dialog: '+dialog.type());await dialog.dismiss();});
  await page.setViewportSize({width:1220,height:860});
  await client.evaluate(({dialog,Notification})=>{
    globalThis.userAlerts=0;
    dialog.showMessageBox=async()=>{globalThis.userAlerts++;return {response:0,checkboxChecked:false};};
    Notification.prototype.show=function(){globalThis.userAlerts++;};
  });
}
async function capture(name) {
  await page.mouse.move(0,0);
  await page.screenshot({path:join(output,name+'.png'),animations:'disabled',scale:'css'});
  proof.screens.push(name+'.png');
}
async function sample(phase,expected=0) {
  const messages=(await view(owner)).messages;
  const assistant=messages.filter((m)=>m.role==='assistant');
  const user=messages.filter((m)=>m.role==='user');
  const pending=await page.evaluate((ownerId)=>window.friendPi.personalTasks({op:'decisionCount',ownerId}),owner);
  const alerts=await client.evaluate(()=>globalThis.userAlerts);
  proof.samples.push({phase,messages:assistant.length,pending:pending.count,alerts,userInputs:user.length});
  assert.equal(alerts,0);
  assert.equal(pending.count,0);
  assert.equal(assistant.length,expected);
  assert.equal(user.length,1);
}
try {
  await launch();
  await client.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},workspace);
  await button('Personal Agent').click();
  await button('主对话').click();
  owner=await wait(async()=>(await state()).assistantId,'缺少个人助理。');
  await act({type:'assignmentProject',id:owner});
  const input=page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
  await input.fill(prompt);
  await input.press('Enter');
  await wait(()=>checks===1,'当前版测试未真实失败。');
  const before=readFileSync(join(workspace,'report.pdf'));
  assert.equal(sha(before),sha(pdf('01')));
  writeFileSync(join(output,'clipped.pdf'),before);
  await sample('independent-check-failed');
  proof.checks.push('单条委托，首次实际测试失败，没有中途通知或错误结案');
  onTest.resolve();
  if (!failed) {
    await wait(()=>writes===2,'没有在原开发分工修正缺陷。');
    await sample('repairing');
    assert.ok(proof.defects.some((problem)=>problem.includes('测试失败')));
    assert.ok(proof.defects.some((problem)=>problem.includes('页脚')));
    onRepair.resolve();
    await wait(()=>checks===2,'修订版未复验。');
    await sample('rechecking');
    const current=readFileSync(join(workspace,'report.pdf'));
    assert.equal(sha(current),sha(pdf(31)));
    writeFileSync(join(output,'accepted.pdf'),current);
    proof.checks.push('自动纠正页脚并由原测试会话重新跑通，未新增事项或用户输入');
    onPass.resolve();
  }
  await wait(async()=>(await reports()).length===1,'缺少唯一的终态结果。');
  const final=(await reports())[0];
  const tasks=(await state()).tasks;
  assert.deepEqual(tasks.map((t)=>t.id).sort(),[buildId,checkId].sort());
  assert.ok(tasks.every((t)=>t.status===(failed?'failed':'done')));
  assert.equal(reviews,late?3:2);
  assert.equal(repairs,failed?0:1);
  assert.equal(checks,failed?1:late?3:2);
  if (late) {
    assert.equal(proof.changedBeforePublication,true);
    assert.equal(proof.retestedCurrentVersion,true);
    assert.equal(writes,2);
    const runs=(await view(tasks.find((t)=>t.id===checkId).sessionId)).messages.filter((m)=>m.tool==='run_tests' && m.projectTestVersion);
    assert.equal(runs.length,2);
    assert.notEqual(runs[0].projectTestVersion,runs[1].projectTestVersion);
    proof.regressionVersions=runs.map((m)=>m.projectTestVersion);
    proof.checks.push('验收后终报前项目变化，独立复验最新项目，无额外开发写入');
  }
  if (failed) {
    assert.doesNotMatch(final.text,/已完成并核对/);
    assert.match(final.text,/失败|未通过|未完成/);
  } else {
    const progress=tasks[0].deliveryProgress;
    assert.deepEqual(progress.verified.footers,[2]);
    const artifact=final.personalDelivery.items.flatMap((item)=>item.files).find((f)=>f.path==='report.pdf');
    assert.equal(artifact?.sha256,sha(pdf(31)));
    proof.verified=progress.verified;
  }
  proof.summary={reportId:final.id,writes,checks,repairs,reviews};
  await sample('final',1);
  await page.getByText(/第二页页脚/).first().waitFor();
  assert.equal(await page.locator('.pi-tracking').filter({hasText:/项待处理/}).count(),0);
  await page.locator('.pia-report-task').first().waitFor();
  await capture('01-终态反馈');
  proof.checks.push('只显示一份准确结果，主对话、通知、待办与实际结果一致');
  await isolated.closeWindow();
  await launch();
  await wait(async()=>(await state()).assistantId===owner,'重启后助理已变化。');
  assert.deepEqual((await reports()).map((entry)=>entry.id),[final.id]);
  await sample('restart',1);
  proof.checks.push('重新打开同一份报告，未重复执行或重发');
  proof.passed=true;
} catch(error) {
  process.exitCode=1;
  proof.error=String(error.stack??error).slice(0,1400);
  if (page&&!page.isClosed()) {
    proof.visible=(await page.locator('body').innerText().catch(()=>'' )).slice(0,1150);
    proof.tasks=(await state().catch(()=>({tasks:[]}))).tasks.map(({status,summary,deliveryProgress})=>({status,summary,deliveryProgress}));
    await capture('diagnostic').catch(()=>{});
  }
} finally {
  for (const hold of [onTest,onRepair,onPass]) hold.resolve();
  await isolated.close().catch(()=>{});
  await model.close().catch(()=>{});
  writeFileSync(join(output,'result.json'),JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify({passed:proof.passed,checks:proof.checks,error:proof.error,errors:proof.errors}));
}
