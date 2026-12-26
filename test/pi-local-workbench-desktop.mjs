// Real Electron renderer / main IPC / temporary profile; deterministic loopback model only.
// Work 只做项目对话；个人进度、私有评审板与可见范围只在 Personal Agent 的任务面板下作为辅助工具。
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolText } from './pi-desktop-fixture.mjs';
const dir=join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'personal-mode-regression'); mkdirSync(dir,{recursive:true});
const activePrompt='继续核对这份资料，完成后汇报。', hold=deferred();
const progressPrompt='查一下已授权项目里的竞品资料核对进度。';
const observedTitle='竞品资料核对', draftTitle='本周评审草稿';
// 被观察普通会话的原文与私有评审项，任何情况下都不得进入助理请求。
const privateTexts=['先整理资料来源。','材料已记录；此回复来自隔离验收夹具。','请从编辑角度核对本周的三条记录。','第二轮核对完毕。','确认评审材料与引用来源'];
let observedReceipt;
const endpoint=await fixture((body,index)=>{
  const user=lastUser(body);
  if(user.includes(progressPrompt)){
    if(body.messages.at(-1)?.tool_call_id?.startsWith('call_fixture_readonly_progress_')){
      observedReceipt=JSON.parse(toolText(body).at(-1));return '已核对可见范围的状态，没有接手任务。';
    }
    return tool('project_progress',{},'call_fixture_readonly_progress_'+index);
  }
  return user===activePrompt?{hold:hold.promise,content:'第二轮核对完毕。'}:'材料已记录；此回复来自隔离验收夹具。';
});
const client=await isolatedApp(endpoint,undefined,{hidden:true});
let page,app,stage='打开隔离桌面';
const proof={passed:false,checks:[],screens:[],pageErrors:[],usedRealServices:false};
const b=name=>page.getByRole('button',{name,exact:true});
const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
const fire=a=>page.evaluate(x=>window.friendPi.act(x),a);
const view=id=>page.evaluate(s=>window.friendPi.view(s),id);
const desk=(sessionId)=>page.evaluate(id=>window.friendPi.localDesk({op:'read',sessionId:id}),sessionId);
const editor=()=>page.getByLabel('输入消息',{exact:true}).first();
const sendButton=()=>page.locator('button.pi-send-button:visible').first();
const modeButton=name=>page.getByRole('button',{name,exact:true});
const modeGroup=()=>modeButton('Work Agent').locator('xpath=ancestor::*[@role="group"][1]');
const boardPage=()=>page.locator('.pi-personal-board-page');
const boardList=()=>page.getByRole('region',{name:'任务面板',exact:true});
const auxSection=(label)=>page.locator('details.pi-aux-section').filter({has:page.locator('summary',{hasText:label})}).first();
const review=()=>auxSection('私有评审板');
const scopePanel=()=>auxSection('可见范围');
const targetRow=(title)=>scopePanel().locator('ul.pi-aux-targets > li').filter({hasText:title}).first();
const allowSwitch=(title)=>targetRow(title).getByRole('switch',{name:'允许助理只读查看本项目状态',exact:true});
const boundRow=(title)=>review().locator('ul.pi-aux-bound > li').filter({hasText:title}).first();
const pressed=async(name)=>(await modeButton(name).getAttribute('aria-pressed'))==='true';
async function launch(){({page,app}=await client.launch());await page.setViewportSize({width:1180,height:830});page.on('pageerror',e=>proof.pageErrors.push(String(e)));await page.locator('header.pi-titlebar').first().waitFor({timeout:25000});}
async function visit(id){const row=page.locator('[data-session-id="'+id+'"] > button[aria-current]').first();if(!await row.isVisible()){const expand=b('展开侧栏');if(await expand.isVisible())await expand.click();}await row.click({timeout:10000});await page.locator('[data-visible-session="'+id+'"]').first().waitFor();}
async function shot(file){await page.screenshot({path:join(dir,file),scale:'css',animations:'disabled'});proof.screens.push(file);}
async function entry(name){for(const role of ['button','tab','link']){const el=page.getByRole(role,{name,exact:true}).filter({visible:true});if(await el.count()===1)return el;}throw new Error('Personal 内缺少唯一入口：'+name);}
async function entryCount(name){let n=0;for(const role of ['button','tab','link'])n+=await page.getByRole(role,{name,exact:true}).count();return n;}
async function toWork(){if(!await pressed('Work Agent'))await modeButton('Work Agent').click();await eventually(()=>pressed('Work Agent'),'切回 Work Agent');await editor().waitFor();}
async function toPersonal(which){if(!await pressed('Personal Agent'))await modeButton('Personal Agent').click();await eventually(()=>pressed('Personal Agent'),'切到 Personal Agent');await (await entry(which)).click();}
async function openAux(el){await el.waitFor();if(!await el.evaluate(x=>x.open))await el.locator('summary').click();}
// Work 只能是项目对话：没有个人进度条、没有独立任务面板、也没有助理会话。
async function assertWorkOnly(where){
  assert.equal(await page.locator('button.pi-desk-summary').count(),0,where+'：Work 不应出现个人进度摘要行');
  assert.equal(await page.locator('.pi-desk').count(),0,where+'：Work 不应出现个人进度条');
  assert.equal(await page.getByRole('region',{name:'个人助理进度',exact:true}).count(),0,where+'：Work 不应出现个人助理进度区');
  assert.equal(await boardPage().count(),0,where+'：Work 不应出现独立任务面板页');
  assert.equal(await boardList().count(),0,where+'：Work 不应出现任务面板主列表');
  assert.equal(await entryCount('任务面板'),0,where+'：Work 不应出现任务面板入口');
  assert.equal(await entryCount('主对话'),0,where+'：Work 不应出现主对话入口');
  assert.equal(await page.locator('details.pi-aux-section').count(),0,where+'：Work 不应出现评审板或可见范围');
  const labels=await page.evaluate(()=>[...document.querySelectorAll('.pi-chat-area [aria-label]')].map(el=>el.getAttribute('aria-label')||'').filter(l=>/个人助理进度|任务面板|评审板|可见范围/.test(l)));
  assert.deepEqual(labels,[],where+'：Work 对话区不应挂个人助理面板');
}
const second='请从编辑角度核对本周的三条记录。';
try {
  await launch();
  // Public setup actions, using a temp workspace substituted for the native folder picker.
  await app.evaluate(({dialog},root)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[root]});},client.workspace);
  await fire({type:'assistant'});
  for(const [id,name,prompt] of [['researcher-fixture','调研员','先列资料来源，再给结论。'],['editor-fixture','编辑','先核对用词，再给简洁改稿。']])await fire({type:'agentProfile',op:'save',agent:{id,name,prompt,pinned:false}});
  const a=(await fire({type:'new',choose:true,title:observedTitle,agentId:'researcher-fixture'})).id;
  const w=(await fire({type:'new',workspace:client.workspace,title:draftTitle})).id;
  assert.ok(a&&w&&a!==w);
  const owner=(await snap()).assistantId;
  assert.ok(owner,'个人助理必须可用');
  stage='Work 只做项目对话';
  await modeButton('Work Agent').first().waitFor({timeout:15000});
  assert.equal(await modeButton('Work Agent').count(),1,'Work Agent 入口必须唯一');
  assert.equal(await modeButton('Personal Agent').count(),1,'Personal Agent 入口必须唯一');
  const group=modeGroup();
  assert.equal(await group.count(),1,'模式切换组必须唯一');
  const box=await group.boundingBox();
  assert.ok(box&&box.x<page.viewportSize().width/2&&box.y<120,'模式切换必须位于左上：'+JSON.stringify(box));
  await toWork();await visit(a);await assertWorkOnly('宽窗口');
  assert.equal(await page.locator('[data-session-id="'+owner+'"]').count(),0,'Work 列表不得出现助理会话');
  proof.checks.push('左上只有 Work/Personal 切换；Work 只有项目对话，没有进度摘要、任务面板、评审板与助理会话');
  stage='旧会话换主';await fire({type:'send',id:a,mode:'steer',text:'先整理资料来源。',attachments:[]});
  await eventually(async()=>{const v=await view(a);return v.session.status==='idle'&&v.messages.some(m=>m.role==='assistant'&&m.agentName==='调研员');},stage);
  await page.getByLabel('会话主 Agent',{exact:true}).selectOption('editor-fixture');
  await eventually(async()=>(await view(a)).session.agent?.id==='editor-fixture' && await page.getByLabel('会话主 Agent',{exact:true}).isEnabled(), '换主操作完成、旧执行器已释放');
  await fire({type:'send',id:a,mode:'steer',text:second,attachments:[]});
  await eventually(async()=>{const v=await view(a);return v.session.status==='idle'&&v.messages.some(m=>m.role==='assistant'&&m.agentName==='编辑')&&v.messages.some(m=>m.role==='assistant'&&m.agentName==='调研员');},'同一条会话的旧、新作者准确');proof.checks.push('空闲旧会话从下一轮换主，旧发言仍为调研员');
  stage='从角色继续旧会话';const count=(await snap()).sessions.length;await b('设置').click();await page.getByRole('navigation',{name:'设置导航'}).getByRole('button',{name:'Agents',exact:true}).click();await page.locator('[data-pref-anchor="agent-editor-fixture"]').getByRole('button',{name:'编辑',exact:true}).click();
  const resume=page.locator('[aria-label="继续已有会话"] .pref-agent-session').first();await resume.waitFor();await resume.scrollIntoViewIfNeeded();await shot('03-role-history.png');await resume.click();await page.locator('[data-visible-session="'+a+'"]').first().waitFor();assert.equal((await snap()).sessions.length,count);proof.checks.push('角色页继续回到原会话，不新建');
  stage='草稿与项目授权';await visit(w);const draft='周会备注：回来后继续写。';await editor().fill(draft);await assertWorkOnly('草稿会话');
  await toPersonal('任务面板');await boardPage().waitFor();
  await openAux(scopePanel());await targetRow(observedTitle).waitFor();
  assert.equal(await allowSwitch(observedTitle).isChecked(),false,'授权前必须默认关闭');
  await allowSwitch(observedTitle).check();
  await eventually(async()=>(await desk(owner)).rows.some(r=>r.id===a),'获准的状态可见');
  proof.checks.push('Work 草稿写入后仍无个人面板；只有勾选可见范围后普通会话才进入可见范围');
  stage='主助理跨会话只读查询';await toPersonal('主对话');await page.locator('[data-visible-session="'+owner+'"]').first().waitFor();
  await editor().fill(progressPrompt);await sendButton().click();
  await eventually(()=>observedReceipt?.sessions?.some(r=>r.title===observedTitle),stage);
  assert.equal(observedReceipt.untrusted,true);
  assert.deepEqual(Object.keys(observedReceipt.sessions.find(r=>r.title===observedTitle)).sort(),['role','status','title','updated']);
  assert.equal((await snap()).tasks.length,0);
  const leaked=endpoint.requests.filter(r=>lastUser(r.body).includes(progressPrompt)).flatMap(r=>privateTexts.filter(t=>JSON.stringify(r.body).includes(t)));
  assert.deepEqual(leaked,[],'助理请求不得带上被观察普通会话的原文或私有评审项');
  proof.checks.push('助理在真实界面请求中只收到授权状态，没有创建或接管任务，也没有读到观察会话原文');
  stage='写入评审板';await toPersonal('任务面板');await boardPage().waitFor();
  assert.equal(await boardList().count(),1,'任务面板主列表必须唯一');
  assert.equal(await review().count(),1,'私有评审板必须唯一');
  assert.equal(await scopePanel().count(),1,'可见范围必须唯一');
  assert.ok(await review().evaluate(el=>!!el.closest('.pi-personal-board-page')),'私有评审板必须在任务面板页内');
  assert.ok(await scopePanel().evaluate(el=>!!el.closest('.pi-personal-board-page')),'可见范围必须在任务面板页内');
  await openAux(review());
  const pick=review().getByRole('combobox',{name:'选入评审板的事项'});
  await eventually(async()=>await pick.locator('option[value="'+a+'"]').count()===1,'获准来源出现在评审板候选里');
  const text='确认评审材料与引用来源';await review().getByRole('textbox',{name:'新增检查项'}).fill(text);await review().getByRole('button',{name:'添加',exact:true}).click();
  const itemBox=()=>review().getByRole('checkbox',{name:text,exact:true});await itemBox().check();
  await pick.selectOption(a);await review().getByRole('button',{name:'加入评审板',exact:true}).click();
  await eventually(async()=>{const v=await desk(owner);return v.sources.includes(a)&&v.items.some(i=>i.checked&&i.text===text);},stage);
  await boundRow(observedTitle).waitFor();
  assert.ok((await boundRow(observedTitle).innerText()).includes('仅观察'),'被观察的普通会话必须标明仅观察');
  assert.equal(await boardList().locator('.pi-board-row').filter({hasText:observedTitle}).count(),0,'观察来源不得成为任务面板主列表的一行');
  const outside=await page.evaluate(title=>{
    const root=document.querySelector('.pi-personal-board-page');if(!root)return ['no-page'];
    const aux=[...root.querySelectorAll('details.pi-aux-section')];
    return [...root.querySelectorAll('*')].filter(el=>el.children.length===0&&(el.textContent||'').includes(title)&&!aux.some(x=>x.contains(el))).map(el=>(el.textContent||'').trim().slice(0,60));
  },observedTitle);
  assert.deepEqual(outside,[],'观察来源只能出现在评审板/可见范围等辅助工具里，不得进入任务面板主列表');
  proof.checks.push('评审板与可见范围在任务面板下作为辅助工具；观察来源标明仅观察且不进入主列表');
  stage='工作状态自动刷新';await fire({type:'send',id:a,mode:'steer',text:activePrompt,attachments:[]});await endpoint.waitFor(body=>lastUser(body)===activePrompt,'模拟任务已开始');
  await eventually(async()=>{const t=await review().innerText();return t.includes(observedTitle)&&t.includes('进行中');},stage);
  await shot('01-board-progress.png');proof.checks.push('绑定获准普通来源后，评审板随工作会话状态自动刷新为进行中');
  stage='窄窗口任务面板';await page.setViewportSize({width:750,height:720});
  await boardPage().waitFor();await openAux(review());
  assert.ok(await itemBox().isChecked(),'窄窗口下评审板勾选仍在');
  assert.equal(await modeButton('Work Agent').count(),1,'窄窗口下模式切换仍唯一');
  await page.setViewportSize({width:1180,height:830});
  stage='草稿保留与模式往返';await toWork();await visit(w);assert.equal(await editor().inputValue(),draft);
  assert.equal(await page.getByLabel('会话主 Agent',{exact:true}).count(),1,'会话主 Agent 控件必须唯一');
  assert.equal(await page.getByLabel('切换会话模式',{exact:true}).count(),1,'会话模式控件必须唯一');
  await assertWorkOnly('回到 Work');
  await page.setViewportSize({width:750,height:720});await assertWorkOnly('窄窗口');assert.equal(await editor().inputValue(),draft);
  await modeButton('Personal Agent').focus();await page.keyboard.press('Enter');
  await eventually(()=>pressed('Personal Agent'),'键盘切到 Personal Agent');
  assert.equal(await page.locator('[data-visible-session="'+w+'"]').count(),0,'Personal 不得显示 Work 会话');
  await modeButton('Work Agent').click();await eventually(()=>pressed('Work Agent'),'鼠标切回 Work Agent');
  await visit(w);assert.equal(await editor().inputValue(),draft,'往返个人面板后草稿不得丢失');
  await page.setViewportSize({width:1180,height:830});
  proof.checks.push('往返 Personal 与窄窗口后，Work 草稿与评审板勾选都保留，两种顶栏控件各一');
  stage='本轮结束回执';hold.resolve();
  await eventually(async()=>(await desk(owner)).rows.find(r=>r.id===a)?.group==='finished','本轮结束回执');
  await toPersonal('任务面板');await boardPage().waitFor();await openAux(review());
  await eventually(async()=>!(await review().innerText()).includes('进行中'),'评审板不再显示进行中');
  stage='重开仍保留勾选与来源';await client.closeWindow();await launch();await toPersonal('任务面板');await boardPage().waitFor();await openAux(review());
  await eventually(async()=>await itemBox().isChecked()&&(await desk(owner)).sources.includes(a),stage);proof.checks.push('隔离应用重启后保留勾选和显式来源');
  stage='撤权与不复活';await openAux(scopePanel());await targetRow(observedTitle).waitFor();
  await allowSwitch(observedTitle).uncheck();
  await eventually(async()=>{const v=await desk(owner);return !v.sources.includes(a)&&!v.rows.some(r=>r.id===a)&&!(await review().innerText()).includes(observedTitle);},'撤权即时移除来源');
  await allowSwitch(observedTitle).check();
  await eventually(async()=>{const v=await desk(owner);return v.rows.some(r=>r.id===a)&&!v.sources.includes(a);},'重新授权后不自动加入私有板');
  proof.checks.push('撤权移除标题和绑定，再授权不自动复活');
  stage='观察来源不跨模式';const before=(await snap()).sessions.length;
  assert.equal(await page.getByRole('button',{name:'打开原会话',exact:true}).count(),0,'辅助面板不得提供打开原会话的入口');
  assert.equal(await page.locator('[data-visible-session="'+a+'"]').count(),0,'Personal 不得显示被观察会话的对话');
  assert.equal((await snap()).sessions.length,before,'不得新建会话');
  proof.checks.push('Personal 里的观察来源既不打开原会话也不跨模式显示对话，更不会新建会话');
  await shot('02-personal-board.png');
  assert.deepEqual(proof.pageErrors,[]);assert.deepEqual(endpoint.errors,[]);proof.passed=true;
} catch(error){proof.failedAt=stage;proof.error=String(error?.stack??error).slice(0,2600);console.error('FAILED at',stage,proof.error);if(page&&!page.isClosed()){await page.screenshot({path:join(dir,'diagnostic.png'),scale:'css'}).catch(()=>{});console.error('Visible UI tail:',(await page.locator('body').innerText().catch(()=>'' )).slice(-2200));}process.exitCode=1;
} finally {hold.resolve();await client.close().catch(()=>{});await endpoint.close().catch(()=>{});writeFileSync(join(dir,'personal-mode-regression.json'),JSON.stringify(proof,null,2)+'\n');console.log(JSON.stringify(proof));}
