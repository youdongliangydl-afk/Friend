// Signed desktop test. A local model fixture holds one delegation while the other finishes.
// Read only the two supported apps' Dock status via the actual signed helper. No chat data.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, tool, toolText } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = join(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright','parallel-signals');
mkdirSync(out, { recursive:true });
const gate = deferred();
const report = {errors:[],passed:false};
const server = await fixture(body => {
  const input = lastUser(body);
  if (input === '核对文档目录') return {content:'文档目录已核对',hold:gate.promise};
  if (input === '核对两项数量') return '两项数量一致';
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  if (!receipt) return tool('spawn_agent',{title:'文档核对',prompt:'核对文档目录'},'doc');
  const r = JSON.parse(toolText(body).at(-1));
  if (receipt === 'doc') {
    report.doc = r.id;
    return tool('spawn_agent',{title:'数量核对',prompt:'核对两项数量'},'stock');
  }
  if (receipt === 'stock') {
    report.stock = r.id;
    return tool('list_agents',{waitForAny:[report.doc,report.stock],timeoutMs:10000},'ready');
  }
  if (receipt === 'ready') {
    report.ready = r.readyIds;
    assert.deepEqual(r.readyIds,[report.stock]);
    return tool('wait_agent',{id:report.stock,timeoutMs:0},'get_stock');
  }
  if (receipt === 'get_stock') {
    assert.match(r.summary,/两项数量一致/);
    report.first = true;
    return tool('wait_agent',{id:report.doc,timeoutMs:25000},'get_doc');
  }
  assert.equal(receipt,'get_doc');
  assert.match(r.summary,/文档目录已核对/);
  return '两项核对均已收齐。';
});
const client = await isolatedApp(server,exe,{hidden:true});
let page;
const shot = (key) => page.screenshot({path:join(out,key+'.png'),scale:'css',animations:'disabled'});
try {
  const launched = await client.launch();
  page = launched.page;
  page.setDefaultTimeout(9500);
  page.on('pageerror',e=>report.errors.push(e.message));
  const button = name => page.getByRole('button',{name,exact:true}).first();
  const snapshot = () => page.evaluate(()=>window.friendPi.snapshot());
  report.hidden = await launched.app.evaluate(({ BrowserWindow })=>BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused()));
  assert.ok(report.hidden);
  await button('新建会话').click();
  const field = page.getByRole('textbox',{name:'输入消息',exact:true}).first();
  await field.fill('把文档和数量分给两个子任务，先收集完成的结果。');
  await field.press('Enter');
  await eventually(()=>{if(server.errors.length)throw Error(server.errors.join(' / '));return report.first;},'并行子任务没有按预期返回',20000);
  const group = page.locator('.pi-delegated-group').first();
  await group.waitFor();
  const summary=group.locator('summary').first();
  await eventually(async()=>/已结束\s+1/.test(await summary.innerText()),'未更新进度');
  assert.match(await summary.innerText(),/运行中\s+1/);
  await shot('in-progress');
  const filters = group.getByRole('group', {name:'按子任务状态筛选'});
  const cards = group.locator('.pi-delegated-main');
  await filters.getByRole('button',{name:'运行中'}).click();
  assert.equal(await cards.count(),1);
  const working = await cards.first().innerText();
  await filters.getByRole('button',{name:'已结束'}).click();
  assert.equal(await cards.count(),1);
  assert.notEqual(await cards.first().innerText(), working);
  await filters.getByRole('button',{name:'运行中'}).click();
  await shot('filtered');
  report.filtered = true;
  await summary.click();
  await group.locator('.pi-delegated-main').first().waitFor({state:'hidden'});
  await summary.click();
  await group.locator('.pi-delegated-main').first().waitFor();
  gate.resolve();
  await page.getByText('两项核对均已收齐。',{exact:true}).first().waitFor();
  await eventually(async()=>/已结束\s+2/.test(await summary.innerText()),'未收齐两个子任务');
  assert.equal(await cards.count(),2);
  await shot('collected');
  report.parallel = true;
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  const ownerId=(await snapshot()).assistantId;
  const mac = (action,patch) => page.evaluate(req=>window.friendPi.doroMac(req),{action,patch,ownerId});
  const initial=await mac('read');
  assert.equal(initial.chatSignals.feishu.enabled,false);
  assert.equal(initial.chatSignals.wechat.enabled,false);
  await mac('save',{control:'read'});
  await button('助理设置').click();
  await page.locator('.pia-assistant-settings').first().waitFor();
  if (!(await button('本机 Mac').isVisible())) await button('通用').click();
  await button('本机 Mac').click();
  const toggle=name=>page.getByRole('switch',{name:name+'消息感知',exact:true});
  await toggle('飞书').waitFor();
  report.accessibility=initial.accessibility;
  if (initial.accessibility) {
    for (const name of ['飞书','微信']) {
      await toggle(name).click();
      await eventually(async()=>await toggle(name).getAttribute('aria-checked')==='true','消息感知未开启');
    }
    report.sources=(await mac('read')).chatSignals;
    await toggle('飞书').scrollIntoViewIfNeeded();
    await shot('chat-signals');
    for (const name of ['飞书','微信']) {
      await toggle(name).click();
      await eventually(async()=>await toggle(name).getAttribute('aria-checked')==='false','消息感知未关闭');
    }
    assert.equal((await mac('read')).chatSignals.wechat.enabled,false);
  } else {
    assert.ok(await toggle('飞书').isDisabled());
    await shot('access-needed');
  }
  await mac('halt');
  assert.deepEqual(server.errors,[]);
  assert.deepEqual(report.errors,[]);
  report.passed=true;
} finally {
  gate.resolve();
  if (!report.passed && page) await shot('error').catch(()=>{});
  writeFileSync(join(out,'result.json'),JSON.stringify({...report,fixtureErrors:server.errors},null,2));
  await client.close();
  await server.close();
}
