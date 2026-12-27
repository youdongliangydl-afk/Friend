// Real isolated Personal and Work windows. The model endpoint and folder are synthetic.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, deferred, repo, eventually } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'composer-primary');
mkdirSync(out, {recursive:true});
const exe = process.env.FRIEND_TEST_CANDIDATE;
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  packaged: !!exe,
  passed:false, fixtureModel:true, hidden:true,
  source:JSON.parse(readFileSync(join(build,'build-info.json'),'utf8')).sourceSha256,
  checks:[], errors:[],
};
const gate = deferred();
const service = await fixture(async () => { await gate.promise; return '已结束。'; });
const client = await isolatedApp(service, exe, {hidden:true});
try {
  const { page } = await client.launch();
  page.on('pageerror',e => proof.errors.push(e.message));
  page.setDefaultTimeout(12000);
  const btn = name => page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
  await btn('Personal Agent').click();
  await btn('主对话').click();
  const area = page.locator('.pi-manager-chat').first();
  const field = area.getByRole('textbox',{name:'输入消息',exact:true});
  const stop = area.locator('.pi-stop-button');
  const send = area.locator('.pi-send-button');
  const shot = name => page.screenshot({path:join(out,name+'.png'),animations:'allow',scale:'css'});
  await field.fill('帮我整理周末放映的准备事项，先核对取货清单。');
  await send.click();
  await eventually(()=>service.requests.length===1,'缺少请求');
  await stop.waitFor();
  const baseline = await stop.boundingBox();
  for(const [number,content] of ['', '　 ', '先把取货清单按物品分组。', '', '请保留这条未发送的草稿。'].entries()) {
    await field.fill(content);
    const action = content.trim()?send:stop;
    await action.waitFor();
    assert.equal(await area.locator('.pi-stop-button,.pi-send-button').count(),1);
    const rect=await action.boundingBox();
    assert.deepEqual(rect,baseline);
    assert.doesNotMatch(await area.locator('.pi-composer-bar').innerText(),/即时纠偏/);
    proof.checks.push({number,content,action:content.trim()?'send':'stop',rect});
    if(number===0||number===2)await shot('u01-'+(number?'send':'stop'));
  }
  await area.getByTitle('运行中发送方式').click();
  await shot('u01-more');
  await btn('停止当前执行，保留草稿').click();
  await send.waitFor();
  assert.equal(await field.inputValue(),'请保留这条未发送的草稿。');
  assert.equal(service.requests.length,1);
  assert.deepEqual(proof.errors,[]);
  proof.passed=true;
} catch(e) {
  proof.errors.push(String(e.stack));process.exitCode=1;
} finally {
  gate.resolve();await client.close();await service.close();
  writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2));
  console.log(JSON.stringify(proof));
}
