import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fixture,isolatedApp,eventually} from './pi-desktop-fixture.mjs';
const server=await fixture(()=>({content:'本周的阅读计划已整理好。'}));
const client=await isolatedApp(server,process.argv[2]);
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT??'output/playwright','work-menu');mkdirSync(out,{recursive:true});
let page,app;const errors=[];
const start=async()=>{
 ({page,app}=await client.launch());page.setDefaultTimeout(5000);page.on('pageerror',e=>errors.push(e.message));
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1312,880));
 await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();await editor().waitFor();
};
const editor=()=>page.getByRole('textbox',{name:'输入消息',exact:true});
const b=name=>page.getByRole('button',{name,exact:true});
const shot=name=>page.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
const projects=()=>page.locator('.pi-project-title > button:first-child');
const names=()=>projects().locator('.pi-label').allTextContents();
try{
 await start();await editor().fill('帮我制定本周的阅读计划');await page.locator('.pi-ordinary-chat .pi-send-button').click();
 await page.getByText('本周的阅读计划已整理好。').first().waitFor();assert.equal(await page.locator('.pi-message-author').count(),0);
 const bar=page.locator('.pi-input-tools').filter({has:page.locator('.pi-permission-button')}).first();
 const permission=bar.locator('.pi-permission-button');await permission.waitFor();
 assert.equal(await permission.innerText(),'自动执行');
 await permission.click();
 const permissionMenu=page.getByRole('group',{name:'会话权限',exact:true});
 assert.deepEqual(await permissionMenu.getByRole('button').allTextContents(),['自动执行','智能审批','逐项审批']);
 await b('逐项审批').click();await page.getByRole('button',{name:'会话权限 · 逐项审批'}).waitFor();
 await permission.click();await b('智能审批').click();await page.getByRole('button',{name:'会话权限 · 智能审批'}).waitFor();
 await bar.locator('.pi-composer-metrics').waitFor();await shot('00-toolbar');
 for(const w of [520,380]){
  await bar.evaluate((el,w)=>el.style.setProperty('width',w+'px','important'),w);
  await bar.locator('.pi-composer-metrics').waitFor({state:'hidden'});
  assert.equal(await permission.isVisible(),w===520);
  assert(await bar.locator('.pi-send-button').isVisible());assert(await bar.locator('.pi-model-button').isVisible());
  assert(await bar.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 }
 await editor().fill('/permissions');await page.keyboard.press('Enter');if((await editor().inputValue()).trim()==='/permissions')await page.keyboard.press('Enter');
 await b('逐项审批').waitFor();await page.keyboard.press('Escape');await editor().fill('');
 await bar.evaluate(el=>el.style.removeProperty('width'));await permission.waitFor();await bar.locator('.pi-composer-metrics').waitFor();
 await b('添加附件与工作模式').click();await page.locator('.pi-add-menu').waitFor();
 const keys=await page.locator('.pi-add-menu button small').allTextContents();console.log('plus',keys);
 assert.deepEqual(await page.locator('.pi-command-ways button small').allTextContents(),['/goal','/plan']);
 assert.deepEqual(keys.filter(k=>['/compact','/side','/permissions'].includes(k)),['/compact','/side']);
 const hidden=['permissions','new','reload-instructions','export','handoff','fork','delegate'];for(const key of hidden)assert(!keys.includes('/'+key));
 await shot('01-plus');await page.keyboard.press('Escape');await editor().fill('/');await page.locator('.pi-slash-menu').waitFor();
 const slash=await page.locator('.pi-slash-menu button small').allTextContents();console.log('slash',slash);
 assert.deepEqual(slash,[...slash].sort((a,b)=>a.localeCompare(b,'en')));for(const k of [...hidden,'normal','agents','mcp'])assert(slash.includes('/'+k),k);
 await shot('02-slash');await editor().fill('/fork');await page.keyboard.press('Enter');assert.equal(await editor().inputValue(),'/fork ');await editor().fill('');
 await page.locator('.pi-new-project').click();await page.locator('.wc-dialog input').fill('阅读清单');await b('创建').click();await page.locator('.wc-dialog').waitFor({state:'detached'});
 await page.locator('.pi-project-title').filter({hasText:'阅读清单'}).first().waitFor();const initial=await names();console.log('projects',initial);assert.equal(initial.length,2);
 await projects().first().dragTo(projects().last());await eventually(async()=> (await names())[0]===initial[1],'drag sort',3000);
 await projects().first().press('Alt+ArrowDown');assert.deepEqual(await names(),initial);await projects().last().dragTo(projects().first());await eventually(async()=> (await names())[0]===initial[1],'reverse sort',3000);
 await client.closeWindow();await start();await page.locator('.pi-project-title').filter({hasText:'阅读清单'}).first().waitFor();assert.deepEqual(await names(),initial.reverse());
 assert.deepEqual(errors,[]);assert.equal(server.requests.length,1);console.log('PASS assistant header, plus, slash sorting and staging, bidirectional project drag, keyboard and reload');
} catch(e){console.log(errors,await names(),(await page.locator('body').innerText()).slice(-370));await shot('failure');throw e;}finally{await client.close();await server.close();}
