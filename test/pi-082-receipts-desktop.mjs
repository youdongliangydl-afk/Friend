// Verify native tool output, the persisted Pi rows and the corresponding disclosure controls.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fixture, isolatedApp, eventually, tool, toolText } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright','verification');
mkdirSync(out, {recursive:true});
const server = await fixture((body) => {
  const count = toolText(body).length;
  if (count===0) return tool('ptc_checkpoint', {
    paths:['a.json','b.json'], fields:['good','returns','ref']
  },'count');
  if (count===1) {
    const first = JSON.parse(toolText(body)[0]);
    assert.deepEqual(first.totals,{fields:{ good:97, returns:13 }});
    return tool('verify_deliverable', {path:'a.json', requiredText:'maple'}, 'valid');
  }
  if (count===2) {
    assert.equal(JSON.parse(toolText(body)[1]).verified,true);
    return tool('verify_deliverable', {path:'b.json',requiredText:'cedar'}, 'invalid');
  }
  assert.equal(JSON.parse(toolText(body)[2]).verified,false);
  return '两份合计 97 件，退回 13 件。第二份缺少所需文本。';
});
const client = await isolatedApp(server,process.argv[2], {hidden:true});
const report={passed:false, errors:[]};
async function expand(locator) {
  if(!await locator.evaluate(el=>el.open)) await locator.locator(':scope > summary').first().click();
}
try {
  const { page,app }=await client.launch();
  assert(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible() && !w.isFocused())));
  page.setDefaultTimeout(20000);
  page.on('pageerror',error=>report.errors.push(error.message));
  const chats=async()=> (await page.evaluate(()=>window.friendPi.snapshot())).sessions.filter(s=>s.kind==='chat');
  const ids=new Set((await chats()).map(s=>s.id));
  await page.getByRole('button',{name:'新建会话',exact:true}).first().click();
  const session=await eventually(async()=>(await chats()).find(s=>!ids.has(s.id)),'本次会话');
  assert(session.workspace.startsWith(client.root+'/'));
  writeFileSync(join(session.workspace,'a.json'),JSON.stringify({good:42,returns:5,ref:'maple'}));
  writeFileSync(join(session.workspace,'b.json'),JSON.stringify({good:55,returns:8,ref:'pine'}));
  const input=page.getByRole('textbox',{name:'输入消息',exact:true}).first();
  await input.fill('核对库存和退货数，再检查第一份的 maple 和第二份的 cedar。');
  await input.press('Enter');
  await page.getByText('两份合计 97 件，退回 13 件。第二份缺少所需文本。',{exact:true}).first().waitFor();
  const view=await page.evaluate(id=>window.friendPi.view(id),session.id);
  report.tools=view.messages.filter(m=>m.tool).map(m=>({name:m.tool,error:m.error,ok:m.outcome,hash:!!m.hash,file:m.file}));
  assert.equal(report.tools.length,3);
  for (const detail of await page.locator('.pi-tool-trace-collapse').all()) await expand(detail);
  const cards=page.locator('.pi-tool-card');
  const batch=cards.filter({hasText:'核验批处理检查点'}).first();
  await expand(batch.locator(':scope > details'));
  await expand(batch.locator('.pi-checkpoint-summary').first());
  report.totals=await batch.locator('.pi-checkpoint-totals').innerText();
  assert.match(report.totals,/good\s*97/);
  assert.match(report.totals,/returns\s*13/);
  await page.screenshot({path:join(out,'totals.png'),animations:'disabled',scale:'css'});
  const checks=cards.filter({hasText:'核验交付文件'});
  assert.equal(await checks.count(),2);
  for (const card of await checks.all()) await expand(card.locator(':scope > details'));
  const receipts=page.locator('.pi-verification-summary');
  await receipts.nth(1).waitFor(); // React mounts the disclosure contents on the toggle event.
  assert.equal(await receipts.count(),2);
  await expand(receipts.last());
  await receipts.last().scrollIntoViewIfNeeded();
  report.valid=await receipts.first().innerText();
  report.invalid=await receipts.last().innerText();
  assert.match(report.valid,/核验通过/);
  assert.match(report.invalid,/核验未通过/);
  assert.match(report.invalid,/cedar/);
  await page.screenshot({path:join(out,'checks.png'),animations:'disabled',scale:'css'});
  assert.deepEqual(server.errors,[]);
  assert.deepEqual(report.errors,[]);
  report.passed=true;
} finally {
  writeFileSync(join(out,'result.json'),JSON.stringify(report,null,2));
  await client.close();
  await server.close();
}
