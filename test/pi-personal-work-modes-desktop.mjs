// Exercise actual Electron DOM, trusted bridge and real local task lifecycle against an offline model fixture.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const out=join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'personal-work-modes');mkdirSync(out,{recursive:true});
const planned='下周访谈提纲', active='竞品资料核对', done='周会摘要整理';
const titles={done:'整理周会纪要',active:'核对竞品材料'};
const goals={done:'核准周会摘要，交回一段简洁结论。',active:'核对指定的竞品资料，交回来源对照。'};
const replyDone='周会摘要已核对：记录只包含周会里程碑。';
const fileName='周会纪要.md',fileText='周会纪要\n本周议题：统一任务面板。';
const replyActive='竞品资料已核对：这是来源对照的执行记录。';
const hold=deferred();
const model=await fixture((body, index)=>{
  const usr=lastUser(body),last=body.messages.at(-1),suffix=String(index);
  if(toolNames(body).includes('task_create')){
    if(usr.includes('[Friend 任务事件]')){
      const m=usr.match(/"taskId":"([^"]+)"/);assert.ok(m,'event must bind a task');
      const taskId=m[1];
      if(last.role!=='tool')return tool('task_inspect',{taskId},'mode_review_inspect_'+suffix);
      if(last.tool_call_id.startsWith('mode_review_inspect_')){const detail=JSON.parse(toolText(body).at(-1));if(detail.status!=='review')return '已记录待处理状态。';return tool('task_review',{taskId,runId:detail.runId,verdict:'done',summary:detail.title+'已核验。'},'mode_review_done_'+suffix);}
      return '已经按任务自己的回执汇报。';
    }
    for(const [key,title] of [['done',done],['active',active]]){
      if(usr.includes(title))return last.role==='tool'?'已安排独立分工。':tool('task_create',{title:titles[key],topic:title,goal:goals[key]},'mode_launch_'+key+'_'+suffix);
    }
    return '这是个人助理主对话，不是某项任务的执行记录。';
  }
  if(usr.includes(goals.active))return{hold:hold.promise,content:replyActive};
  if(usr.includes(goals.done)){
    if(last.role==='tool')return replyDone;
    return tool('write',{path:fileName,content:fileText},'mode_exact_document_'+suffix);
  }
  return '项目内的回复与个人助理分开。';
});
const client=await isolatedApp(model,undefined,{hidden:true});let page,app,stage='启动';
const build=JSON.parse(readFileSync(join(repo,'dist-pi','build-info.json'),'utf8'));
const proof={passed:false,source:build.sourceSha256,checks:[],screens:[],errors:[],usedRealServices:false};
const button=(name,loc)=> (loc||page).getByRole('button',{name,exact:true});
const snapshot=()=>page.evaluate(()=>window.friendPi.snapshot());
const act=arg=>page.evaluate(a=>window.friendPi.act(a),arg);
const boardAPI=arg=>page.evaluate(a=>window.friendPi.personalTasks(a),arg);
const visible=(locator)=>locator.filter({visible:true}).first();
async function press(label,root=page){
  // Controls may be buttons, tabs, selected menu entries or native radios, but must be visible and operable.
  const target=visible(root.getByRole('button',{name:label,exact:true}).or(root.getByRole('tab',{name:label,exact:true})).or(root.getByRole('menuitem',{name:label,exact:true})).or(root.getByRole('radio',{name:label,exact:true})));
  if(!await target.count()) {const trigger=visible(root.getByRole('button',{name:/选择工作模式|切换工作区|切换产品模式/}));if(await trigger.count())await trigger.click();}
  await target.click();
}
async function capture(name){await page.mouse.move(4,4);await page.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});proof.screens.push(name+'.png');}
const start=async()=>{({app,page}=await client.launch());await page.setViewportSize({width:1180,height:830});page.on('pageerror',e=>proof.errors.push(String(e)));};
async function runStep(name,fn){stage=name;await fn();proof.checks.push(name);}
const editor=()=>visible(page.getByRole('textbox',{name:'输入消息',exact:true}));
const taskRow=title=>visible(page.getByRole('button',{name:'查看任务详情：'+title,exact:true}).or(page.getByRole('button',{name:new RegExp('^'+title+'(?:\\s|$)')})));
const threadLink=title=>visible(page.getByRole('button',{name:'查看执行会话：'+title,exact:true}).or(page.getByRole('button',{name:new RegExp('^(?:查看|打开|进入)执行会话.*'+title)})));
try{
 await start();await press('Work Agent');await editor().waitFor();
 const work=await page.locator('[data-visible-session]:visible').first().getAttribute('data-visible-session');assert.ok(work);
 const workDraft='项目草稿：只在工作区继续编辑。',managerDraft='助理草稿：等任务面板核对完再发。';
 await runStep('Work 无助理进度且保留独立执行模式',async()=>{await editor().fill(workDraft);assert.equal(await page.locator('.pi-desk-summary').count(),0);assert.equal(await page.getByRole('region',{name:'个人助理进度',exact:true}).count(),0);assert.equal(await page.getByRole('heading',{name:'任务面板',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'切换会话模式',exact:true}).count(),1);await capture('01-work-agent');});
 let owner;
 await runStep('Personal 左上入口切换到唯一主助理，可独立访问任务面板',async()=>{const before=(await snapshot()).tasks.length;await press('Personal Agent');await press('主对话');owner=await eventually(async()=>(await snapshot()).assistantId,'未创建主助理');await editor().fill(managerDraft);await capture('02-personal-chat');const beforeRead=model.requests.length;await visible(page.getByRole('button',{name:/^查看任务进展/})).click();await page.getByRole('heading',{name:'任务面板',exact:true}).waitFor();assert.equal(model.requests.length,beforeRead,'欢迎入口只导航不发消息');await press('主对话');assert.equal(await editor().inputValue(),managerDraft);assert.equal(await page.getByRole('button',{name:'任务面板',exact:true}).filter({visible:true}).count(),1,'展开侧栏时任务面板入口唯一');await press('任务面板');await page.getByRole('heading',{name:'任务面板',exact:true}).waitFor();assert.equal(await editor().count(),0,'面板必须是单独的主区域，而非聊天下面的栏');assert.equal((await snapshot()).tasks.length,before);});
 const list=()=>boardAPI({op:'list',ownerId:owner}); const readItem=async(title)=>eventually(async()=> (await list()).items.find(i=>i.title===title),'未找到 '+title);
 await runStep('只建规划不派发，规划详情没有伪执行会话',async()=>{
   await press('新建事项');const modal=page.getByRole('dialog',{name:'新建事项',exact:true});await modal.getByLabel('事项名称').fill(planned);await modal.getByLabel('事项目标').fill('先确定访谈方向，暂时不开始执行。');await button('新建事项',modal).click();await modal.waitFor({state:'hidden'});
   const item=await readItem(planned);assert.equal(item.phase,'planning');assert.equal(item.executionCount,0);assert.equal((await snapshot()).tasks.length,0);assert.equal(model.requests.length,0);
   await taskRow(planned).click();await page.getByText(/尚未.*(?:会话|派发)|暂无.*执行会话|未.*生成.*会话/).filter({visible:true}).first().waitFor();assert.equal((await boardAPI({op:'detail',ownerId:owner,itemId:item.id})).executions.length,0);await press('返回任务面板');
 });
 async function dispatch(title,key){return act({type:'createMatter',id:owner,requestId:randomUUID(),title,goal:'请立即派一个独立分工。'+goals[key],projects:[],files:[],dispatch:true});}
 await runStep('真实任务在规划、进行、完成三组中保持独立',async()=>{await dispatch(done,'done');await eventually(async()=>(await list()).items.find(i=>i.title===done&&i.phase==='done'),'等待实际任务核验',30000);await dispatch(active,'active');await model.waitFor(body=>lastUser(body).includes(goals.active)&&!toolNames(body).includes('task_create'),'独立分工未实际启动');await eventually(async()=>(await list()).items.some(i=>i.title===active&&i.phase==='active'),'活动任务');
   for(const label of ['规划中','进行中','已完成'])await visible(page.getByRole('heading',{name:new RegExp('^'+label)})).waitFor();for(const title of [planned,active,done])await taskRow(title).waitFor();const seen=await snapshot();assert.equal(seen.tasks.length,2);assert.equal(seen.sessions.filter(s=>s.kind==='assistant').length,1);await capture('03-personal-task-board');});
 let completed,other,execute;
 await runStep('点任务进入真实详情，匹配状态、目标和分工',async()=>{completed=await readItem(done);other=await readItem(active);await taskRow(done).click();await threadLink(titles.done).waitFor();const d=await boardAPI({op:'detail',ownerId:owner,itemId:completed.id});assert.equal(d.executions.length,1);execute=d.executions[0];assert.equal(execute.title,titles.done);assert.ok(d.goal.includes('周会')||d.goal.includes('摘要'));assert.notEqual(execute.sessionId,owner);await capture('04-task-detail');});
 await runStep('详情打开准确执行会话，可逐级返回；拒绝错配的任务和会话',async()=>{await threadLink(titles.done).click();await page.getByText(replyDone,{exact:true}).filter({visible:true}).first().waitFor();assert.equal(await page.getByText(replyActive,{exact:true}).filter({visible:true}).count(),0);const d=await boardAPI({op:'thread',ownerId:owner,itemId:completed.id,sessionId:execute.sessionId});assert.equal(d.sessionId,execute.sessionId);assert.ok(d.messages.some(m=>m.text===replyDone));await assert.rejects(()=>boardAPI({op:'thread',ownerId:owner,itemId:other.id,sessionId:execute.sessionId}));await capture('05-execution-thread');await press('返回任务详情');await threadLink(titles.done).waitFor();await press('返回任务面板');await taskRow(done).waitFor();});
 await runStep('从主对话汇报直接进入同一任务详情，返回列表不重放导航',async()=>{await press('主对话');const report=visible(page.locator('button.pia-report-task').filter({hasText:titles.done}));await report.waitFor();const n=(await snapshot()).tasks.length;await report.click();await page.getByRole('region',{name:'任务详情',exact:true}).waitFor();await threadLink(titles.done).waitFor();assert.equal(await page.locator('.pi-assistant-desk-slot:visible').count(),0);await press('返回任务面板');await taskRow(done).waitFor();assert.equal((await snapshot()).tasks.length,n);});
 await runStep('主对话成果链接在同一任务详情打开本轮文件快照',async()=>{
   await press('主对话');const link=visible(page.locator('.pia-report-file').filter({hasText:fileName}));await link.waitFor();const version=await link.getAttribute('data-file-version');assert.ok(version);await link.click();const snapArea=page.getByRole('region',{name:'成果快照',exact:true});await snapArea.waitFor();await eventually(async()=>await snapArea.locator('pre').textContent()===fileText,'需显示同一版本的快照');const d=await boardAPI({op:'detail',ownerId:owner,itemId:completed.id});assert.ok(d.executions.some(ex=>ex.sessionId===execute.sessionId&&ex.files.some(f=>f.version===version&&f.path===fileName)));assert.equal(await page.locator('.pi-assistant-desk-slot:visible').count(),0);await press('返回任务面板');await taskRow(done).waitFor();
 });
 await runStep('后台真实状态迁移不在 Work 注入进度，模式切换不重复派工',async()=>{await press('Work Agent');await editor().waitFor();assert.equal(await editor().inputValue(),workDraft);assert.equal(await page.locator('.pi-desk-summary').count(),0);assert.equal(await page.getByRole('heading',{name:'任务面板',exact:true}).count(),0);assert.equal(await page.locator('[data-visible-session]:visible').first().getAttribute('data-visible-session'),work);hold.resolve();await eventually(async()=>(await list()).items.find(i=>i.title===active&&i.phase==='done'),'后台结案',35000);assert.equal(await editor().inputValue(),workDraft);await press('Personal Agent');await press('任务面板');await taskRow(active).waitFor();await press('主对话');assert.equal(await editor().inputValue(),managerDraft);await press('Work Agent');assert.equal((await snapshot()).tasks.length,2);});
 await runStep('窄窗口可用键盘切换且没有双模式页面重叠',async()=>{await page.setViewportSize({width:740,height:715});const personal=visible(page.getByRole('button',{name:'Personal Agent',exact:true}));await personal.focus();await page.keyboard.press('Enter');await press('任务面板');await page.getByRole('heading',{name:'任务面板',exact:true}).waitFor();assert.equal(await editor().count(),0);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));await press('Work Agent');assert.equal(await editor().inputValue(),workDraft);});
 await runStep('本人手动接管后仅在 Work 打开原记录，不被 Personal 继续读取',async()=>{await fireTakeover();const mine=page.locator('[data-session-id="'+execute.sessionId+'"] > button[aria-current]:visible').first();await mine.waitFor();await mine.click();await page.locator('[data-visible-session="'+execute.sessionId+'"]:visible').first().waitFor();assert.equal(await page.locator('.pi-desk-summary').count(),0);await assert.rejects(()=>boardAPI({op:'thread',ownerId:owner,itemId:completed.id,sessionId:execute.sessionId}));async function fireTakeover(){await act({type:'task',taskId:execute.taskId,op:'takeover'});}});
 assert.deepEqual(proof.errors,[]);assert.deepEqual(model.errors,[]);proof.passed=true;
}catch(error){proof.failedAt=stage;proof.error=String(error?.stack||error).slice(0,2400);console.error('FAILED',stage,proof.error);if(page&&!page.isClosed()){await page.screenshot({path:join(out,'diagnostic.png'),scale:'css'}).catch(()=>{});const s=await snapshot().catch(()=>null);console.error('Visible UI:',(await page.locator('body').innerText().catch(()=>'' )).slice(0,3500),'fixture error:',model.errors,'session types:',s?.sessions?.map(x=>[x.kind,x.title,x.status]),'tasks:',s?.tasks?.map(x=>[x.title,x.status]));}process.exitCode=1;
}finally{hold.resolve();await client.close().catch(()=>{});await model.close().catch(()=>{});writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2)+'\n');console.log(JSON.stringify(proof));}
