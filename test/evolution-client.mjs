// Actual renderer, SQLite, Task and Work engines. Only the language service is
// a deterministic local SSE endpoint. No live model or user profile is used.
import assert from 'node:assert/strict';
import {copyFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {run} from './rc51-qa-harness.mjs';
import {tool,toolText,toolNames,lastUser,userTexts} from './pi-desktop-fixture.mjs';
const ask='核对展厅入口和接待安排，最后给我一个统一结论。只要文字，不用终端。';
const tick=process.argv.includes('--tick');
const follow=tick?'稍后跟进一次签到人数，按原口径比较。':'下周同一时间只跟进一次签到人数，按原口径比较。';
const revise='请把接待安排改为入口处有志愿者，其他结论保留。';
const question='为什么要我决定？先说明情况，不改任何内容。';
const choice=process.argv.includes('--choice');
const facts=['展厅入口在东侧。',choice?'接待安排写的是西侧。':'接待安排在东侧。'];
const ids=[],versions=new Map();
let clarified=false, changed=false;
const reviewed=new Set();
const finalText='入口和接待地点一致，都在东侧。';
function model(q,body,n,event) {
  const user=lastUser(body), prev=body.messages.at(-1);
  const id=prev.role==='tool'?prev.tool_call_id:'';
  const call=(name,args)=>tool(name,args,'evo_'+name+'_'+n);
  let r;
  if(id){
    const result=toolText(body).at(-1);
    event.receipt=result.slice(0,440);
    try{r=JSON.parse(result)}catch{throw Error('Rejected '+id+' '+result.slice(0,400))}
  }
  if(user.includes('[Friend 任务事件]')){
    event.role='review';
    const batch=JSON.parse(user.split('[Friend 任务事件]').at(-1).trim());
    const ready=batch.filter(item=>item.eventKind==='review').map(i=>i.taskId);
    if(id.startsWith('evo_task_inspect_')){
      const i=ids.indexOf(r.taskId);
      assert.ok(i>=0&&r.deliveryBody?.version);
      versions.set(r.taskId,r.deliveryBody.version);
      const result={taskId:r.taskId,runId:r.runId,verdict:'done',bodyVersion:r.deliveryBody.version,
        summary:changed?'接待处将安排志愿者。':'已核对本项。'};
      if(r.objectiveContext?.required) {
        assert.equal(r.objectiveContext.tasks.length,2);
        const basis=r.objectiveContext.tasks.map(item=>({taskId:item.taskId,version:item.bodyVersion,quote:facts[ids.indexOf(item.taskId)]}));
        result.objectiveReview={conclusion:choice?'按已确认的入口安排接待。':finalText,basis,
          limitations:['现场开放时间尚未确认。'],nextStep:'到场前再向场馆确认开放时间。'};
        if(choice && !clarified) {
          result.objectiveReview.issues=[{kind:'choice',detail:'入口在东侧，接待说明写的是西侧，两处不一致。'}];
          result.businessChoice={options:['接待跟随入口','保留原接待点'],recommended:1,reason:'从入口直接到接待点，来宾不必绕行。'};
        } else if(choice) assert.ok(r.objectiveContext.tasks.some(i=>i.clarification==='接待跟随入口'));
      }
      return call('task_review',result);
    }
    if(id.startsWith('evo_task_review_')){
      if(r.waitingForOwner) return '等待确认。';
      assert.equal(r.status,'done');
      reviewed.add(r.taskId);
    }
    const next=ready.find(i=>!reviewed.has(i));
    return next ? call('task_inspect',{taskId:next}) : '已核对。';
  }
  if(toolNames(body).includes('task_create')||toolNames(body).includes('task_reply')){
    event.role='personal';
    const ctx=userTexts(body).findLast(t=>t.startsWith('Friend 当前记录。'));
    const factsNow=ctx&&JSON.parse(ctx.slice(ctx.indexOf('{')));
    if(user.includes(question))return '两处记录不一致，需要确认接待地点。';
    if(user.includes('接待跟随入口')){
      if (!id) return call('task_reply',{index:factsNow.pendingDecisions.find(d=>d.action==='answer').index,quote:'接待跟随入口'});
      assert.equal(r.status,'resolved');clarified=true;
      return '我会按这个口径核对。';
    }
    if(user.includes(follow)){
      if(!id) return call('task_inspect',{taskId:ids[0]});
      if(id.startsWith('evo_task_inspect_')){
        const at=Date.now()+(tick?17000:7*86400000);
        return call('personal_followup',{taskId:ids[0],title:'签到人数',at,expiresAt:at+3600000,sources:[
          {label:'到场人数',path:'签到.csv',previousPath:'签到.csv',operation:'sum',column:'人数',basisColumns:['口径']}]});
      }
      assert.equal(r.status,'proposed');
      return '确认后，我会在下周核对一次。';
    }
    if(user.includes(revise)){
      if(!id)return call('task_inspect',{taskId:ids[0]});
      if(id.startsWith('evo_task_inspect_')&&r.taskId===ids[0])return call('task_inspect',{taskId:ids[1]});
      if(id.startsWith('evo_task_inspect_')){
        changed=true;reviewed.delete(ids[1]);
        return call('personal_revise',{kind:'rework',taskIds:[ids[1]],instruction:'接待处增设志愿者。保留原有入口，不写文件。'});
      }
      assert.deepEqual(r.affected,[ids[1]]);
      return '我只更新接待安排。';
    }
    assert.ok(user.includes(ask),user.slice(-240));
    if(id){assert.ok(r.taskId);ids.push(r.taskId);}
    return ids.length<2 ? call('task_create',{topic:'展厅接待',title:ids.length?'接待安排':'展厅入口',
      goal:ids.length?'核实接待说明中的接待位置，用一句话回复。':'核实场馆入口方向，用一句话回复。',noTerminal:true}) : '我会一起核对。';
  }
  event.role='work';
  assert.ok(![ask,revise,question,follow,'接待跟随入口'].some(text=>user.includes(text)),'Original Personal input was forwarded');
  if(changed)return '东侧入口处有志愿者接待。';
  return facts[user.includes('核实场馆入口方向')?0:1];
}
await run(choice?'evolution-choice':'evolution-complete',model,async q=>{
  copyFileSync(import.meta.filename,join(q.out,'evolution-client.mjs'));
  const {check,visible,btn,send,capture,wait,input,shot}=q;
  await visible('.pi-assignment-project').first().click();await btn(/选择.*文件夹/).click();
  await q.page.waitForFunction(path=>[...document.querySelectorAll('button')].some(b=>b.title===path),q.project);
  writeFileSync(join(q.project,'签到.csv'),'口径,人数\n入场,18\n');
  await send(ask);
  const reports=async()=> (await q.view()).messages.filter(m=>m.personalDelivery).map(m=>m.personalDelivery);
  if(choice){
    await wait(async()=>(await q.decisions()).length===1,'business decision',30000);
    await q.idle();
    check('有分歧只提醒一次，没有提前结案',(await reports()).length===0);
    await capture('conflict');
    await visible('.pa-status-toggle').first().click();
    if(!await visible('.pa-reply').count())await btn(/回主对话查看建议/).click();
    await visible('.pa-recommendation').first().waitFor();
    check('只读工作台包含背景，回到主对话处理', (await visible('.pa-question-context').first().innerText()).includes('接待说明'));
    await shot('choice');
    await send(question,'两处记录不一致');
    check('追问保留待办，不启动新工作',(await q.decisions()).length===1&&q.proof.events.filter(e=>e.role==='work').length===2);
    if (!await visible('.pa-recommendation').count()) await btn(/回主对话查看建议/).click();
    const before=q.service.requests.length;
    await visible('.pa-answer-options button').filter({hasText:'接待跟随入口'}).first().click();
    check('点击建议只填入草稿',await input().inputValue()==='接待跟随入口'&&before===q.service.requests.length);
    await shot('draft');await send();
  }
  await wait(async()=>(await reports()).length===1,'one consolidated review',36000);
  await q.idle();
  const one=(await reports())[0];
  check('两项证据合并为一次汇报',one.items.length===2&&one.verification?.state==='verified'&&
    one.verification.evidence.length===2&&one.verification.limitations.length===1&&!!one.verification.nextStep,one.verification);
  check('用户只面对主助理，隐式执行无直投',ids.length===2&&new Set(ids).size===2&&q.proof.events.filter(e=>e.role==='work').length===2);
  await capture('first-report');
  if(process.argv.includes('--measure-personal'))await (await import('./personal-focus-measure.mjs')).measurePersonal(q,'P04-summary');
  const materials=visible('.pa-materials > summary').first();
  await materials.waitFor();
  check('同一份汇报下的多份正文默认折叠',await visible('.pa-materials[open]').count()===0);
  await materials.click();
  await wait(async()=>await visible('.pa-materials[open]').count()===1,'evidence available');
  await shot('expanded-evidence');
  if(process.argv.includes('--measure-personal'))await (await import('./personal-focus-measure.mjs')).measurePersonal(q,'P04-open');
  await materials.click();
  if(!choice){
    await send(follow,'确认后');
    await visible('.pa-followups .pa-status-toggle').first().click();
    await shot('proposal');
    const status=async()=> (await q.snap()).continuity?.[0]?.status;
    check('未确认时无授权',await status()==='proposed');
    await btn('授权跟进一次').click();
    await wait(async()=>await status()==='scheduled','scheduled');
    await shot('authorized');
    if(tick){
      const requests=q.service.requests.length;
      writeFileSync(join(q.project,'签到.csv'),'口径,人数\n入场,23\n');
      await wait(async()=>await status()==='completed','confirmed local comparison',33000);
      await shot('compared');
      const result=(await q.snap()).continuity[0];
      q.save('comparison',result);
      check('授权时间到达仅比较本地数据，计算 18 到 23 的变化',result.comparisons[0].delta===5&&requests===q.service.requests.length);
      await q.launch();await q.delay(600);
      check('重开保留同一份比较结果且未触发模型调用', JSON.stringify((await q.snap()).continuity[0])===JSON.stringify(result) &&
        q.service.requests.length===requests);
      return;
    }
    await btn('撤销跟进').click();
    await wait(async()=>await status()==='revoked','revoked');
    await shot('withdrawn');
    check('点击明确授权后可以撤销',await status()==='revoked');
    await send(revise);
    await wait(async()=>(await reports()).length===2,'new revision',30000);
    const revised=await capture('revised');
    check('只改接待安排，旧版仍可回看',revised.tasks.find(i=>i.id===ids[1]).runs.length===2 &&
      revised.tasks.find(i=>i.id===ids[0]).runs.length===1 && (await reports())[0].id===one.id);
  }
  const prior=await q.state();await q.launch();await q.delay(600);
  const after=await capture('reopened');
  check('重开不重复执行、没有重复汇报',prior.stored===after.stored&&prior.requests===after.requests&&
    prior.tasks.every(a=>after.tasks.some(b=>a.id===b.id&&a.runs.length===b.runs.length)));
  if(!choice)check('重开仍为已撤销',(await q.snap()).continuity?.[0]?.status==='revoked');
});
