import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { mkdirSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';
const live = process.argv.includes('--live');
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', live ? 'real-doro' : 'doro');
mkdirSync(output, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const code = String(randomInt(10000, 99999));
const second = String(Number(code) + 1);
let briefCalls = 0;
const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  checks: [],
  code,
  second,
  screenshots: [],
};
const endpoint = live
  ? undefined
  : await fixture((body) => {
      if (String(body.messages[0].content).includes('每日简报') && !body.tools?.length) {
        briefCalls++;
        assert.match(JSON.stringify(body), new RegExp(second));
        return '今天有产品沟通会 ' + second + '，请准备好演示资料。';
      }
      assert.ok(toolNames(body).includes('doro_today'));
      if (!toolText(body).length) return tool('doro_today', {}, 'daily');
      assert.ok(toolText(body).at(-1).includes(code));
      return '已确认产品沟通会，编号 ' + code + '。';
    });
const client = await isolatedApp(endpoint, exe, { live, hidden: true });
const path = join(realpathSync(client.workspace), '产品安排.ics');
const write = (marker) => {
  const d = new Date();
  const day = [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('');
  writeFileSync(
    path,
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:one',
      'SUMMARY:产品沟通会 ' + marker,
      'DESCRIPTION:PRIVATE_NOT_FOR_MODEL',
      'DTSTART:' + day + 'T153000',
      'DTEND:' + day + 'T163000',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
  );
};
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const button = (name) => page.getByRole('button', { name, exact: true }).first();
async function start() {
  ({ page, app } = await client.launch());
  await input().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await button('个人助理').click();
  await button('助理设置').waitFor();
}
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screenshots.push(name + '.png');
};
try {
  await start();
  await page.locator('.doro-welcome').waitFor();
  assert.equal((await state()).doroBrief.enabled, false);
  await input().fill('保留我的草稿');
  await button('整理今日简报，填入输入框').click();
  await eventually(async () => /保留我的草稿[\s\S]*今日简报/.test(await input().inputValue()), '草稿未追加');
  await input().fill('');
  await button('整理简报').click();
  await eventually(async () => /整理一份简报/.test(await input().inputValue()), '右栏简报入口');
  await input().fill('');
  assert.equal(endpoint?.requests.length ?? 0, 0);
  const icons = page.locator('.doro-welcome__identity img.pi-brand-mark, .pi-title-project img.pi-brand-mark, button[aria-label="个人助理"] img.pi-brand-mark');
  assert.ok((await icons.count()) >= 3);
  assert(await icons.evaluateAll(nodes => nodes.every(img => img.complete && img.naturalWidth && img.src.endsWith('/friend.svg'))));
  assert.equal((await page.locator('.doro-welcome h1').innerText()).trim(), '个人助理');
  assert(!(await page.locator('body').innerText()).includes('Doro'));
  await shot('01-welcome');
  result.checks.push('Doro 两处简报入口只追加草稿，保留原文，不自动发送');
  write(code);
  // Only the native file chooser is stubbed, in this isolated profile. All file and model paths are real.
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, path);
  await button('助理设置').click();
  await page.locator('.pia-settings-brand img.pi-brand-mark[src="./friend.svg"]').waitFor();
  assert.equal((await page.locator('.pia-settings-brand h2').innerText()).trim(), '个人助理');
  await shot('01-settings');
  await button('连接 .ics 文件').click();
  await page
    .locator('.doro-calendar-events')
    .getByText('产品沟通会 ' + code, { exact: true })
    .waitFor();
  await shot('02-calendar');
  await button('关闭助理设置').click();
  await page
    .getByTestId('doro-agenda')
    .getByText('产品沟通会 ' + code, { exact: true })
    .first()
    .waitFor();
  const id = (await state()).assistantId;
  const view = () => page.evaluate((s) => window.friendPi.view(s), id);
  await input().fill(
    '请查一下我今天已连接的本机日历，告诉我产品沟通会名称后的五位编号和时间。仅查询，不要安排任务。',
  );
  await input().press('Enter');
  const v = await eventually(
    async () => {
      const x = await view();
      if (x.session.status === 'failed' || x.pending?.length) throw Error('助理查询失败');
      return x.session.status === 'idle' && x.messages.some((m) => m.role === 'assistant' && m.text) && x;
    },
    '等待日历查询',
    90000,
  );
  const message = v.messages.findLast((m) => m.role === 'assistant' && m.text);
  assert.ok(message.text.includes(code));
  assert.ok(v.messages.some((m) => m.tool === 'doro_today' && !m.error && JSON.stringify(m).includes(code)));
  assert.equal(JSON.stringify(v.messages).includes('PRIVATE_NOT_FOR_MODEL'), false);
  assert.equal((await state()).tasks.length, 0);
  result.checks.push('实际读取今天的日历标题和时间，回执与随机编号匹配，无任务或私密备注');
  await shot('03-chat');
  write(second);
  await button('助理设置').click();
  if (!live) {
    const settings = page.locator('.doro-brief-settings');
    await settings.getByRole('switch').click();
    await settings.getByLabel('生成时间', { exact: true }).fill('00:00');
    await settings.getByRole('button', { name: '保存', exact: true }).click();
    await eventually(async () => (await state()).doroBrief.enabled, '每日简报未启用');
  } else await button('立即生成').click();
  const brief = await eventually(
    async () => {
      const b = (await state()).doroBrief;
      if (b.status === 'failed') throw Error('每日简报失败');
      return b.status === 'ready' && b;
    },
    '等待简报',
    100000,
  );
  assert.ok(brief.text.includes(second));
  assert.ok(!brief.text.includes(code));
  assert.equal(brief.enabled, !live);
  await button('关闭助理设置').click();
  await page.locator('.doro-brief-result').getByText(new RegExp(second)).first().waitFor();
  await page
    .getByTestId('doro-agenda')
    .getByText('产品沟通会 ' + second, { exact: true })
    .first()
    .waitFor();
  await shot('04-brief');
  result.checks.push('文件更新后独立生成只读简报，重新读取新编号');
  await client.closeWindow();
  await start();
  assert.equal((await state()).assistantId, id);
  assert.equal((await state()).doroBrief.text, brief.text);
  if (!live) {
    assert.equal((await state()).doroBrief.time, '00:00');
    assert.equal(briefCalls, 1);
    result.checks.push('真实后台定时器在当天到点自动生成一次，重启未重复请求');
  }
  await button('助理设置').click();
  await page
    .locator('.doro-calendar-events')
    .getByText('产品沟通会 ' + second, { exact: true })
    .waitFor();
  await button('断开').click();
  await button('连接 .ics 文件').waitFor();
  const cal = await page.evaluate((ownerId) => window.friendPi.doroCalendar({ ownerId, action: 'read' }), id);
  assert.deepEqual(cal, { connected: false, events: [] });
  await button('关闭助理设置').click();
  await page.getByTestId('doro-agenda').waitFor({ state: 'detached' });
  assert.ok(readFileSync(path, 'utf8').includes(second));
  result.checks.push('重启后简报和连接仍在，断开后不可再读且原文件保留');
  assert.deepEqual(endpoint?.errors ?? [], []);
  result.passed = true;
  console.log('PASS Doro', live ? 'live' : 'desktop', result.checks);
} catch (e) {
  result.error = e.name;
  result.line = e.stack
    ?.split('\n')
    .find((l) => l.includes('pi-doro-desktop.mjs:'))
    ?.split('mjs:')
    .at(-1);
  if (page) await shot('failure').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await endpoint?.close();
}
