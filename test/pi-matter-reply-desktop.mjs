// Isolated Electron, local model fixture. No task calls are authorized by this case.
import assert from 'node:assert/strict';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { fixture,isolatedApp,repo,tool,userTexts,lastUser,toolText,eventually } from './pi-desktop-fixture.mjs';
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output/playwright'), 'matter-reply');
mkdirSync(out,{recursive:true});
const title='聚会筹备', question='这次按几人准备？', answer='按 20 人，另有两位候补。';
const secondTitle='周末放映', draft='先记下这条没有发出的草稿';
const another='再确认一下，刚刚说的人数是多少？';
const aside='先聊别的，给我推荐一个周末活动。';
const proof={passed:false,errors:[],observations:[]};
let id,stage=0;
const endpoint=await fixture(body=>{
  const text=lastUser(body);
  const context=userTexts(body).findLast(x=>x.startsWith('Friend 当前记录。'));
  const record=context&&JSON.parse(context.slice(context.indexOf('{')));
  if(stage===0) {
    assert.equal(record.selectedMatter.matterId,id);
    stage=1;
    return tool('ask_user',{question,options:['10 人','20 人']},'party_question');
  }
  if(stage===1) {stage=2;return '人数可以稍后告诉我。';}
  if(stage===2) {
    assert.equal(text,aside);
    assert.equal(record.selectedMatter,undefined);
    stage=3;
    return '可以去徒步。';
  }
  if(stage===3) {
    assert.equal(text,answer);
    assert.equal(record.selectedMatter.matterId,id);
    const row=record.pendingDecisions.find(d=>d.title===question);
    assert.equal(row.action,'answer');
    stage=4;
    return tool('task_reply',{index:row.index,quote:answer},'party_reply');
  }
  if (stage===5) {
    assert.equal(text,another);
    assert.equal(record.selectedMatter.matterId,id);
    stage=6;return '20 人，另有两位候补。';
  }
  assert.equal(stage,4);
  assert.equal(JSON.parse(toolText(body).at(-1)).status,'resolved');
  stage=5;
  return '按 20 人准备，另记两位候补。';
});
const client=await isolatedApp(endpoint, process.env.FRIEND_TEST_CANDIDATE,{hidden:true});
let page,owner;
const button=name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
const editor=()=>page.getByRole('textbox',{name:'输入消息',exact:true}).first();
const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
const decisions=()=>page.evaluate(async ownerId=>(await window.friendPi.personalTasks({op:'decisions',ownerId})).decisions,owner);
const shot=label=>page.screenshot({path:join(out,label+'.png'),scale:'css'});
async function launch(){
  const win=await client.launch();page=win.page;page.setDefaultTimeout(9000);
  await page.setViewportSize({width:1320,height:820});
  page.on('pageerror',e=>proof.errors.push(e.message));
  await button(/^Personal Agent/).click();await button('主对话').click();
  await editor().waitFor();owner=(await snap()).assistantId;
}
async function send(msg,reply,count){
  await editor().fill(msg);
  await button('发送').click();
  await page.getByText(reply,{exact:true}).first().waitFor();
  await eventually(async()=>await page.evaluate(async id=>(await window.friendPi.view(id)).session.status==='idle',owner),'主会话未回到空闲');
  const pending=await decisions();
  assert.equal(pending.length,count);
  assert.equal((await snap()).tasks.length,0);
  assert.equal(await editor().inputValue(),'');
  proof.observations.push({msg,reply,pending:count});
  await shot(String(stage));
}
try{
  await launch();
  await page.locator('.pa-rail').getByRole('button',{name:'新建事项'}).click();
  const dialog=()=>page.getByRole('dialog',{name:'新建事项'});
  await dialog().getByLabel('事项名称').fill(title);
  await dialog().getByRole('button',{name:'新建事项',exact:true}).click();
  await dialog().waitFor({state:'hidden'});
  id=(await snap()).matters.find(m=>m.title===title).id;
  await page.locator('.pi-task-reference').filter({hasText:title}).waitFor();
  await page.locator('.pa-matter__open').first().click();
  await send('请先问我参与人数，等我回复后再讨论安排。','人数可以稍后告诉我。',1);
  const chip=()=>page.locator('.pi-task-reference[data-following]');
  const clear=async()=>page.locator('.pi-task-reference').waitFor({state:'hidden'});
  const open=async label=>{
    await page.locator('.pa-matter__open').filter({hasText:label}).click();
    await chip().filter({hasText:label}).waitFor();
    assert.equal(await page.locator('.pi-task-reference').count(),1);
  };
  const back=async()=>{await button('返回事项').click();await clear();};
  await chip().waitFor();
  await button('移除事项引用').click();
  await clear();
  await send(aside,'可以去徒步。',1);
  await clear();
  await page.locator('.pa-detail__title').waitFor();
  await page.locator('.pa-quote').click();
  await chip().waitFor();
  await client.closeWindow();await launch();
  assert.equal((await decisions())[0].title,question);
  await clear();
  const requests=endpoint.requests.length;
  await page.locator('.pa-rail').getByRole('button',{name:'新建事项'}).click();
  await dialog().getByLabel('事项名称').fill(secondTitle);
  await dialog().getByRole('button',{name:'新建事项',exact:true}).click();
  await dialog().waitFor({state:'hidden'});
  await button('移除事项引用').click();
  await editor().fill(draft);
  await open(title);
  await back();
  await open(secondTitle);
  await page.getByRole('tab',{name:'文件',exact:true}).click();
  await clear();
  await page.getByRole('tab',{name:'助理工作台',exact:true}).click();
  await open(title);
  await button('收起助理工作台').click();
  await clear();
  assert.equal(await editor().inputValue(),draft);
  await button('显示我的事项').click();
  await open(secondTitle);
  await button('Work Agent').click();
  await button(/^Personal Agent/).click();
  await button('主对话').click();
  await clear();
  assert.equal(await editor().inputValue(),draft);
  assert.equal(endpoint.requests.length, requests);
  await editor().fill('');
  await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
  await shot('list');
  const theme = async (label, value) => {
    await button('设置').click();
    await page.getByRole('navigation',{name:'设置导航'}).getByRole('button',{name:'外观',exact:true}).click();
    await button(label).click();
    await eventually(async () => (await page.locator('html').getAttribute('data-theme')) === value, label);
    await page.keyboard.press('Escape');
    await page.getByRole('navigation',{name:'设置导航'}).waitFor({state:'hidden'});
  };
  const paper = () => page.locator('.pi-assistant-page').evaluate(el=>getComputedStyle(el).backgroundColor);
  const day = await paper();
  await theme('深色模式','dark');
  const night = await paper();
  assert.notEqual(day,night);
  await shot('list-dark');
  await page.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  await open(title);
  await shot('linked-dark');
  assert.equal(await page.locator('.pa-guide').isVisible(),false);
  await button('运行信息').click();
  await page.getByRole('dialog',{name:'运行信息'}).getByText('换行').waitFor();
  await shot('info-dark');
  const icons = await page.locator('.pi-run-info-usage .pi-metrics-icon').evaluateAll(nodes =>
    nodes.map(n=>n.getBoundingClientRect().width));
  assert.ok(icons.length && icons.every(w => w >= 12 && w <= 20));
  await page.keyboard.press('Escape');
  await page.getByRole('dialog',{name:'运行信息'}).waitFor({state:'hidden'});
  await button('交付文件').click();
  await clear();
  assert.equal(await page.getByRole('tab',{name:'文件',exact:true}).getAttribute('aria-selected'),'true');
  await button('主对话').click();
  await theme('浅色模式','light');
  await page.emulateMedia({colorScheme:'dark'});
  assert.equal(await paper(),day);
  await theme('跟随系统',null);
  assert.equal(await paper(),night);
  await page.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
  await eventually(async()=>await paper()===day,'系统浅色未同步');
  await page.setViewportSize({width:970,height:660});
  await page.waitForTimeout(260);
  await shot('narrow');
  const inside = await page.locator('.pi-personal-sidebar .pi-product-mode-count').evaluate(el =>
    el.getBoundingClientRect().right <= el.closest('button').getBoundingClientRect().right);
  assert.ok(inside);
  await page.setViewportSize({width:1320,height:820});
  await open(title);
  await page.locator('.pa-guide').waitFor({state:'visible',timeout:2000});
  await page.waitForTimeout(830);
  await shot('linked');
  await page.locator('.pa-guide').waitFor({state:'hidden',timeout:2000});
  await chip().waitFor();
  assert.equal(endpoint.requests.length,requests);
  proof.appearance={day,night,system:true,reducedMotion:true,guide:true};
  await send(answer,'按 20 人准备，另记两位候补。',0);
  await chip().waitFor();
  await send(another,'20 人，另有两位候补。',0);
  await chip().waitFor();
  const messages=await page.evaluate(async id=>(await window.friendPi.view(id)).messages.filter(m=>m.role==='user').slice(-2),owner);
  assert.deepEqual(messages.map(m=>m.taskReference?.id),[id,id]);
  proof.linked=messages.map(m=>({id:m.id,matter:m.taskReference.id}));
  await back();
  await shot('unlinked');
  assert.equal(stage,6);assert.deepEqual(endpoint.errors,[]);assert.deepEqual(proof.errors,[]);
  proof.passed=true;
}catch(e){proof.errors.push(String(e.stack).slice(0,500),...endpoint.errors);await shot('diagnostic').catch(()=>{});process.exitCode=1}
finally{
  await client.close();await endpoint.close();
  writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2));console.log(JSON.stringify(proof));
}
