import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fixture, isolatedApp, eventually,lastUser} from './pi-desktop-fixture.mjs';
const model='DeepSeek-V4.1-Flash';
const server=await fixture(body=>{
  const side=lastUser(body).includes('雨天');
  return {content:side?'下雨就把读书会移到一楼，入口放一张指引牌。':'周六下午两点在书店见。先读一段短篇，再各自分享喜欢的一句话。',usage:{prompt_tokens:1000,completion_tokens:50,total_tokens:1050,prompt_tokens_details:{cached_tokens:side?300:800}}};
},model);
const client=await isolatedApp(server,process.argv[2]);
const out=resolve(process.env.FRIEND_PI_TEST_OUTPUT??'output/playwright','side-upgrade');mkdirSync(out,{recursive:true});
let page,app;const errors=[];
const start=async()=>{
  ({page,app}=await client.launch());page.setDefaultTimeout(5500);
  page.on('pageerror',e=>errors.push(e.message));
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1312,880));
  await page.locator('.pi-product-mode button').filter({hasText:'Work'}).first().click();
  await page.locator('.pi-ordinary-chat .pi-composer').waitFor();
};
const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
const act=a=>page.evaluate(a=>window.friendPi.act(a),a);
const b=name=>page.getByRole('button',{name,exact:true});
const shot=name=>page.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
const row=id=>page.locator('.pi-session-row[data-session-id="'+id+'"]');
async function focus(selector,name){
  const field=page.locator(selector+' input').first();await field.focus();
  const css=await field.evaluate((el,sel)=>({outline:getComputedStyle(el).outlineStyle,outer:getComputedStyle(el.closest(sel)).boxShadow}),selector);
  console.log(name,css);await shot(name);assert.equal(css.outline,'none');assert.notEqual(css.outer,'none');
}
try {
  await start();
  await act({type:'model',op:'testAndSave',model,provider:'openai-compatible',api:'openai-completions',baseUrl:server.origin+'/v1',apiKey:'friend-pi-desktop-fixture-key',thinkingMode:'reasoning-effort',reasoningEffort:'high',reasoningEffortLevels:['low','high','max'],contextWindow:1000000,maxOutputTokens:32768});
  const state=await snap(), profile=state.settings.profiles.find(p=>p.model===model),id=state.sessions.find(s=>s.kind==='chat').id;
  await act({type:'update',id,patch:{profileId:profile.id}});
  const main=page.locator('.pi-ordinary-chat'),side=page.locator('.pi-side-chat');
  await main.locator('.pi-model-button').filter({hasText:'DeepSeek'}).click();
  const slider=page.locator('.pmp-scale input');await slider.waitFor();assert.deepEqual(JSON.parse(await slider.getAttribute('data-levels')),['low','high','max']);
  await shot('01-picker');await slider.press('End');await eventually(async()=>(await snap()).sessions.find(s=>s.id===id).thinkingChoice==='max','choice');await page.keyboard.press('Escape');
  const send=async(p,text)=>{await p.locator('.pi-composer textarea').first().fill(text);await p.locator('.pi-send-button').click();};
  await send(main,'帮我安排周六的书店读书会。');
  await main.getByText('周六下午两点',{exact:false}).first().waitFor();
  await eventually(async()=>(await snap()).sessions.find(s=>s.id===id).status==='idle','main settled');
  assert.equal(server.requests.at(-1).body.reasoning_effort,'max');
  await b('在会话内查找').click();await focus('.pi-conversation-finder-bar','02-finder');await page.keyboard.press('Escape');
  await b('工作台').click();await focus('.studio-home form','03-home');await page.locator('.studio-home nav button').nth(1).click();
  await side.getByText('周六下午两点',{exact:false}).first().waitFor();
  const branch=(await snap()).sessions.find(s=>s.sideChat);assert(branch);assert.equal(await row(branch.id).count(),0);
  assert.equal(await page.getByText(/历史消息与文件记录|填入主对话草稿/).count(),0);
  await send(side,'雨天怎么办？');await side.getByText('下雨就把',{exact:false}).first().waitFor();
  await eventually(async()=>(await snap()).sessions.find(s=>s.id===branch.id).status==='idle','side settled');
  for (const [p,label] of [[main,'从此处分叉会话'],[side,'升级为主对话']]){
    const bar=p.locator('[aria-label="回复操作"]').last();await bar.hover();
    assert.deepEqual(await bar.locator('button').evaluateAll(els=>els.map(e=>e.getAttribute('aria-label'))),['复制','引用',label]);
  }
  const layout=await page.locator('.pi-chat-area .pi-composer:visible').evaluateAll(els=>els.map(el=>{const r=el.getBoundingClientRect();return [r.y,r.bottom,getComputedStyle(el.parentElement).paddingBottom,el.innerText.slice(-90)];}));
  console.log('layout',layout);await shot('04-side');assert.equal(layout.length,2);assert(Math.abs(layout[0][1]-layout[1][1])<1 && Math.abs(layout[0][0]-layout[1][0])<1);
  assert.match(layout[0][3],/80\.0/);assert.match(layout[1][3],/30\.0/);
  await b('关闭侧聊').click();await b('任务详情').click();await page.locator('.work-detail-sheet button').filter({hasText:branch.title}).first().click();
  const draft='把读书会改到室内';await side.locator('.pi-composer textarea').first().fill(draft);
  await side.getByRole('button',{name:'升级为主对话'}).last().click();
  await page.locator('.pi-session-row.is-active[data-session-id="'+branch.id+'"]').waitFor();
  const upgraded=await snap();const promoted=upgraded.sessions.find(s=>s.id===branch.id);assert(!promoted.sideHistoryEnd && !promoted.sideChat);assert.equal(promoted.parentId,id);
  await eventually(async()=>await main.locator('.pi-composer textarea').first().inputValue()===draft,'draft');
  await shot('05-upgraded');
  await client.closeWindow();await start();await row(branch.id).waitFor();await row(branch.id).click();await page.locator('.pi-ordinary-chat').getByText('下雨就把',{exact:false}).first().waitFor();
  await eventually(async()=> (await page.locator('.pi-ordinary-chat .pi-composer').innerText()).includes('30.0'),'upgraded cache after restart');
  await page.locator('.pi-ordinary-chat [aria-label="回复操作"]').first().getByRole('button',{name:'从此处分叉会话'}).click();
  const fork=await eventually(async()=>(await snap()).sessions.find(s=>s.parentId===branch.id),'fork');
  await row(fork.id).waitFor();const history=await eventually(async()=>{const v=await page.evaluate(id=>window.friendPi.view(id),fork.id);return v.messages.length && v;},'committed fork');assert(history.messages.some(m=>m.text.includes('周六')));assert(!history.messages.some(m=>m.text.includes('雨天')));
  assert.deepEqual(errors,[]);assert.deepEqual(server.errors,[]);writeFileSync(join(out,'result.json'),JSON.stringify({layout,passed:true}));console.log('PASS picker, focus rings, inherited messages, actions, side upgrade, restart, fork point');
} catch(e){await shot('failure').catch(()=>{});console.log(errors,(await page.locator('body').innerText().catch(()=>''))?.slice(-400));throw e;}
finally{await client.close();await server.close();}
