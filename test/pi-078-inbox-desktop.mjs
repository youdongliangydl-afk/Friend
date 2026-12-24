// Isolated Electron journey. Never connects to an IM account or transmits a reply.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { eventually, fixture, isolatedApp, lastUser, tool, toolNames } from './pi-desktop-fixture.mjs';
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'secretary');
mkdirSync(out, { recursive: true });
const live = process.argv.includes('--live'),
  exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const evidence = { passed: false, live, errors: [], analysisWithoutTools: false };
const server = live
  ? undefined
  : await fixture((body) => {
      if (!body.tools?.length && lastUser(body).includes('messages')) {
        evidence.analysisWithoutTools = true;
        return JSON.stringify({
          summary: '项目交付前请核对 GL-417',
          action: '核对报表后再答复',
          draft: '收到，我先核对 GL-417 的数据。',
          important: true,
          due: '2027-01-15T15:00:00+08:00',
        });
      }
      if (!toolNames(body).includes('doro_inbox')) return '仅供用户核对的本地交付草稿。';
      if (lastUser(body).includes('请把草稿改为')) {
        if (body.messages.at(-1).role !== 'tool') return tool('doro_inbox', {}, 'lookup');
        if (body.messages.at(-1).tool_call_id === 'lookup') {
          const box = JSON.parse(body.messages.at(-1).content);
          const item = box.items[0];
      assert.match(item.source.excerpt,/GL-417/);
      assert.ok(item.analysis.suggestedNextStep);
      assert.ok(!('action' in item.source) && !('draft' in item.source));
          return tool(
            'doro_update_draft',
            {
              id: item.id,
              version: item.version,
              instruction: '请把草稿改为',
              text: '资料收到，核对后再确认。',
            },
            'revise',
          );
        }
        return '已更新本地草稿，没有发送。';
      }
      if (body.messages.at(-1).role !== 'tool') return tool('doro_inbox', {}, 'inbox');
      return 'GL-417 等待核对，尚未回复。';
    });
const client = await isolatedApp(server, exe, { hidden: true, live });
let page, app;
const shot = (name) =>
  page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
const b = (name) => page.getByRole('button', { name, exact: true }).first();
const snap = () => page.evaluate(() => window.friendPi.snapshot());
async function start() {
  ({ page, app } = await client.launch());
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => evidence.errors.push(e.message));
  assert.ok(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocused()),
    ),
  );
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await b('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await page.locator('.secretary-title-button').first().click();
}
const read = async () =>
  page.evaluate(async () =>
    window.friendPi.secretary({ ownerId: (await window.friendPi.snapshot()).assistantId, op: 'read' }),
  );
try {
  await start();
  if (!live) {
    await app.evaluate(({ipcMain})=>{
      if(process.env.FRIEND_ISOLATED_TEST!=='1') throw Error('fixture only');
      ipcMain.removeHandler('pi:inboxChats');
      let count=0;
      globalThis.pickerCalls=()=>count;
      ipcMain.handle('pi:inboxChats',async()=> {
        count++;
        return {chats:[{name:'示例项目群',id:'oc_demo1',kind:'group'},
          {name:'林同学',id:'oc_demo2',kind:'p2p'}],more:false};
      });
    });
    await b('关注会话').click();
    assert.equal(await app.evaluate(()=>globalThis.pickerCalls()),0);
    await b('选择最近会话').click();
    const picker=page.getByLabel('按名称或 ID 过滤');
    await picker.fill('林');
    await page.getByRole('option',{name:/林同学/}).waitFor();
    await shot('picker');
    await picker.press('ArrowDown');
    await picker.press('Enter');
    const id = page.locator('.secretary-form-fields input').first();
    assert.equal(await id.inputValue(),'oc_demo2');
    assert.equal(await app.evaluate(()=>globalThis.pickerCalls()),1);
    assert.equal((await read()).watches.length,0);
    await page.locator('.secretary-form').getByRole('button',{name:'微信'}).click();
    assert.equal(await id.inputValue(),'');
    await page.locator('.secretary-form').getByRole('button',{name:'取消'}).click();
    evidence.picker=true;
  }
  await b('粘贴消息').click();
  const form = page.locator('.secretary-form').first();
  await form
    .locator('textarea')
    .fill('小林：请在 2027 年 1 月 15 日下午三点前核对 GL-417 的报表并准备一份交付清单。先不要承诺结果。');
  await form.locator('input').first().fill('测试项目');
  await form.locator('input').last().fill('优先处理项目交付，准备中文答复，不对外承诺。');
  await b('整理消息').click();
  await page.locator('.secretary-message-open').first().waitFor({ timeout: 97000 });
  const first = (await read()).items[0];
  evidence.advice = first;
  assert.ok(first.important && first.summary.includes('GL-417') && first.action && first.draft);
  assert.equal(first.due, Date.parse('2027-01-15T15:00:00+08:00'));
  assert.equal(first.delivery, 'none');
  await b('草稿').click();
  const draft = page.locator('.secretary-composer textarea').first();
  await draft.fill('我先核对资料，再向你反馈。');
  await b('刷新收件箱').click();
  await eventually(async () => !(await read()).busy, '收件箱繁忙');
  assert.equal(await draft.inputValue(), '我先核对资料，再向你反馈。');
  await b('保存草稿').click();
  await eventually(async () => (await read()).items[0].draft === '我先核对资料，再向你反馈。', '未保存草稿');
  await shot('advice');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.fill('请只用 doro_inbox，查一下 GL-417 要办什么，截止时间是什么？不要创建任务或发送回复。');
  await input.press('Enter');
  const view = () =>
    page.evaluate(async () => window.friendPi.view((await window.friendPi.snapshot()).assistantId));
  const chat = await eventually(
    async () => {
      const v = await view();
      return v.messages.some((m) => m.role === 'assistant' && m.text) && v.session.status === 'idle' && v;
    },
    '模型未完成查询',
    90000,
  );
  evidence.tools = chat.messages.filter((m) => m.tool).map((m) => [m.tool, !!m.error]);
  evidence.answer = chat.messages.findLast((m) => m.role === 'assistant' && m.text).text;
  assert.ok(evidence.tools.some(([n, e]) => n === 'doro_inbox' && !e) && evidence.answer.includes('GL-417'));
  await shot('followup');
  await input.fill(
    '【语音转写】请把草稿改为“资料收到，核对后再确认。” 只针对 GL-417。使用 doro_inbox 获取 id 和 version，再用 doro_update_draft 保存到本机，不发送。',
  );
  await input.press('Enter');
  await eventually(
    async () => {
      const s = await view(),
        i = (await read()).items[0];
      return (
        s.session.status === 'idle' &&
        s.messages.some((m) => m.tool === 'doro_update_draft' && !m.error) &&
        i.delivery === 'none' &&
        i.draft.includes('资料收到')
      );
    },
    '草稿未按用户要求更新',
    live ? 72000 : 12000,
  );
  evidence.voiceLabelEditWithoutDelivery = true;
  await b('刷新收件箱').click();
  await eventually(async () => (await draft.inputValue()).includes('资料收到'), '草稿未同步');
  await shot('updated');
  await b('稍后').click();
  await b('1 小时').click();
  await eventually(async () => {
    const i = (await read()).items[0];
    return i.due !== first.due && i.due > Date.now();
  }, '跟进时间没更新');
  await client.closeWindow();
  await start();
  assert.equal((await read()).items[0].id, first.id);
  assert.match((await read()).items[0].draft, /资料收到/);
  evidence.reopened = true;
  if (!live) {
    // Simulated positive confirmation is confined to this fixture's local, non-sending handoff.
    await app.evaluate(({ dialog, BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.isVisible = () => true;
      w.isFocused = () => true;
      dialog.showMessageBox = async (_w, opt) => ({ response: opt.message.includes('创建普通会话') ? 1 : 0 });
    });
    await b('创建会话').click();
    const id = await eventually(async () => (await read()).items[0].sessionId, '没有生成独立会话');
    evidence.child = (await snap()).sessions.find((s) => s.id === id)?.kind;
    assert.equal(evidence.child, 'chat');
    const work=await eventually(async()=> (await read()).items[0].work,'首轮成果未回到收件箱');
    assert.match(work.summary,/本地交付草稿/);
    await b('刷新收件箱').click();
    await page.locator('.secretary-work summary').first().click();
    await shot('work');
    evidence.firstTurnWork=work;
  }
  await b('完成').click();
  await eventually(async () => (await read()).items[0].state === 'done', '没有完成');
  assert.deepEqual(evidence.errors, []);
  if (server) assert.deepEqual(server.errors, []);
  evidence.passed = true;
} finally {
  if (page && !evidence.passed) {
    await shot('failure').catch(() => {});
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-460),
    );
  }
  writeFileSync(join(out, 'result.json'), JSON.stringify(evidence, null, 2));
  await client.close();
  await server?.close();
}
