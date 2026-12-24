// Guard the exact model-facing prefix across tool calls, a new turn and a worker restart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, isolatedApp, eventually, lastUser, tool, toolText } from './pi-desktop-fixture.mjs';

const extended = process.argv.includes('--long');
const server = await fixture((body, index) => {
  if (extended && body.messages.at(-1)?.role === 'user') {
    return tool('read', { path: 'cache.txt' }, 'call_round' + index);
  }
  if (!toolText(body).length) return tool('read', { path: 'cache.txt' }, 'call_prefix1');
  return '完成 ' + lastUser(body);
});
const client = await isolatedApp(server, process.argv[2] || undefined, { hidden: true });
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
let id;
let page;
const field = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
async function open() {
  const window = await client.launch();
  page = window.page;
  assert(await window.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused())));
  if (!id) {
    const all = () => page.evaluate(() => window.friendPi.snapshot());
    const before = new Set((await all()).sessions.map(s => s.id));
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click();
    const session = await eventually(async () => (await all()).sessions.find(s => s.kind==='chat' && !before.has(s.id)), '新会话');
    assert(session.workspace.startsWith(client.root+'/'));
    writeFileSync(join(session.workspace,'cache.txt'), '缓存样本');
    id = session.id;
    if (process.argv[3] === 'standard') await page.evaluate(id => window.friendPi.act({type:'agentMode',op:'switch',id,mode:'standard'}),id);
  } else {
    const item = page.locator('[data-session-id="'+id+'"]').first();
    if (await item.count()) await item.locator('button').first().click();
  }
  await field().waitFor();
}
async function ask(text) {
  await field().fill(text);
  await field().press('Enter');
  await eventually(async () => {
    const view = await page.evaluate(id => window.friendPi.view(id), id);
    return view.session.status==='idle' && view.messages.at(-1)?.text==='完成 '+text;
  },'完成回复');
}
try {
  await open();
  if (extended) {
    for (let i = 0; i < 112; i++) {
      if (i === 8 || i === 64) {
        await client.closeWindow();
        await open();
      }
      await ask('继续读取样本 ' + i);
    }
  } else {
    await ask('先读取样本');
    await ask('保持上下文');
    await client.closeWindow();
    await open();
    await ask('重启后继续');
  }
  const bodies = server.requests.map(r=>r.body);
  assert.equal(bodies.length, extended ? 224 : 4);
  assert.deepEqual(server.errors,[]);
  const rows = bodies.map(({ messages, tools },index) => {
    const prior = bodies[index-1]?.messages ?? [];
    const diff = prior.findIndex((m,i)=>hash(m)!==hash(messages[i]??null));
    return {index,system:hash(messages[0]),tools:hash(tools),length:messages.length,prior:prior.length,matched:diff<0?prior.length:diff};
  });
  console.log(JSON.stringify(rows));
  for (const row of rows) {
    assert.equal(row.tools,rows[0].tools,'工具定义必须稳定');
    assert.equal(row.matched,row.prior,'已有消息必须构成后续请求的完整前缀');
  }
} finally {
  await client.close();
  await server.close();
}
