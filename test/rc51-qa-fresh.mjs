// A first real request in a new profile. No pre-existing matters or privileged setup.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { deferred, userTexts, lastUser, toolNames, toolText, tool } from './pi-desktop-fixture.mjs';
import { run } from './rc51-qa-harness.mjs';
const file=process.argv.includes('--file'),choose=process.argv.includes('--pick');
const goal=file?'请读取 取货清单.csv 的数量列求和，结果保存到统计.txt。':'请帮我整理周末放映的方案，分三步写成活动计划，在对话里告诉我。';
const title=file?'取货统计':'活动计划';
const ask=goal+' 不使用终端、网络或外发。';
const hold=deferred();
let receipt,worker;
await run('fresh-'+(choose?'picked':file?'blank-file':'blank'),(q,body,n,e)=>{
  const text=lastUser(body); e.input=text.slice(-240);
  if(text.includes('刚刚那件事叫什么')&&toolNames(body).includes('task_create')){
    const raw=userTexts(body).findLast(t=>t.startsWith('Friend 当前记录。'));
    e.reference=raw&&JSON.parse(raw.slice(raw.indexOf('{'))).selectedMatter?.matterId;
    return '这件事叫周末放映。';
  }
  if(!toolNames(body).includes('task_create')){
    worker=true;e.kind='work';
    return {hold:hold.promise,content:'放映前准备，中途观影，结束后交流。'};
  }
  e.kind='personal';
  if(body.messages.at(-1).role==='tool'){
    const record=toolText(body).at(-1);
    e.receipt=record.slice(0,630);
    try {receipt=JSON.parse(record)}catch{receipt={error:record.slice(0,250)}}
    return receipt.waitingForInputs?.length?'还需要取货清单.csv。':receipt.taskId?'我来整理一下。':'请先确认可以使用的项目文件夹。';
  }
  assert.ok(text.includes(ask));
  return tool('task_create',{title,topic:'周末放映',goal,...file&&{outputPaths:['统计.txt']},noTerminal:true},'fresh_create');
},async q=>{
  const {wait,visible,check,capture,send,btn}=q;
  try{
    const before=await capture('empty');
    check('首单前主对话无事项、任务、预设目录和待办',before.matters.length===0&&!before.tasks.length&&!before.decisions.length&&!(await q.view()).session.delegationRoot&&!q.service.requests.length,before);
    if(choose){
      await visible('.pi-assignment-project').first().click();await q.shot('choose');
      await btn(/选择.*文件夹/).click();await wait(async()=>(await q.view()).session.delegationRoot===q.project,'project selected');
      check('本人选择默认目录未派工',!(await q.snap()).tasks.length&&!q.service.requests.length);
    }
    await send(ask);
    await wait(()=>receipt,'first receipt',11000);await q.idle();await q.delay(450);
    const s=await q.snap(),t=s.tasks[0],v=await q.view(),session=s.sessions.find(x=>x.id===t?.sessionId);
    const summary={id:t?.id,matterId:t?.matterId,workspace:session?.workspace,temporary:session?.temporary,selected:v.session.delegationRoot,selectedByUser:choose,worker:!!worker,projectSource:t?.projectSource,receipt:receipt.taskId,files:readdirSync(q.project)};
    q.save('project-scope',summary);
    const after=await capture('first');
    check('首条消息从主对话发送，无预选事项',after.messages.filter(m=>m.role==='user'&&m.text.includes(ask)&&!m.ref).length===1&&q.proof.events.filter(e=>e.response==='task_create').length===1);
    check('默认目录仅在本人选择后可用',!summary.files.length&&(choose?v.session.delegationRoot===q.project:!v.session.delegationRoot)&&(!t||(choose?!session?.temporary:session?.temporary===true)),summary);
    if(file&&!choose){
      check('未选目录的文件请求不接触普通目录',!summary.files.length&&!v.session.delegationRoot&&(!session||session.temporary),summary);
    }
    if(!file||choose||t){
      const ok=check('真实工具回执、任务及首个稳定事项关联',!!t?.matterId&&t.id===receipt.taskId&&after.matters.every(m=>m.id===t.matterId)&&after.tasks.length===1,summary);
      if(choose)check('选目录首单进入缺件、未执行',!worker&&after.decisions.length===1&&after.decisions[0].matterId===t?.matterId&&after.decisions[0].paths?.[0]==='取货清单.csv'&&!t?.runs.length,after.decisions);
      if(!await visible('.pa-rail').count()&&await btn(/显示我的事项|显示助理工作台/).isVisible())await btn(/显示我的事项|显示助理工作台/).click();
      const row=visible('.pa-matter__open').first();
      check('第一件事项可在右栏找到',await row.isVisible()&&/周末放映|取货统计|活动计划/.test(await row.innerText()));
      if(await row.isVisible()){
        const count=q.service.requests.length;await row.click();await q.delay(350);await q.shot('first-reference');
        check('主动点首件事项可引用，无二次请求',ok&&await visible('.pa-detail').count()===1&&await visible('.pi-task-reference').count()===1&&q.service.requests.length===count);
        if(await visible('.pi-task-reference').count()){
          await send('刚刚那件事叫什么？只告诉我名字。','这件事叫周末放映');
          const ref=await capture('follow-reference');
          check('第二条消息带回原始事项 ID，未另建',q.proof.events.at(-1).reference===t.matterId&&ref.messages.filter(m=>m.role==='user').at(-1).ref===t.matterId&&ref.tasks.length===1);
        }
      }
    }
    if(choose){
      await visible('.pi-assignment-project').first().click();await btn(/使用.*临时|独立临时/).click();
      await wait(async()=>!(await q.view()).session.delegationRoot,'default cleared');await capture('cleared');
      check('本人移除默认目录不自动执行',!worker&&!readdirSync(q.project).length&&!(await q.view()).session.delegationRoot);
    }
  }finally{hold.resolve()}
});
