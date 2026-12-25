import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, eventually, repo, toolNames, tool, toolText } from './pi-desktop-fixture.mjs';
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'doro');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  layouts: [],
};
const server = await fixture((body) => {
  const names = toolNames(body);
  assert(names.includes('doro_today'));
  assert(!names.some((name) => /calendar|brief_schedule/.test(name)));
  if (!toolText(body).length) return tool('doro_today', {}, 'tasks');
  const summary = JSON.parse(toolText(body).at(-1));
  assert(!('calendar' in summary || 'dailyBrief' in summary));
  assert(Array.isArray(summary.tasks));
  return '当前没有待处理的任务。';
});
const client = await isolatedApp(server, exe, { hidden: true });
let page;
try {
  const run = await client.launch();
  page = run.page;
  const button = (name) => page.getByRole('button', { name, exact: true }).first();
  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  const shot = (name) =>
    page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  await input.waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await button('个人助理').click();
  await page.locator('.doro-welcome').waitFor();
  await shot('01-welcome');
  await input.fill('保留我的草稿');
  await button('查看任务进展，填入输入框').click();
  await eventually(async () => /保留我的草稿[\s\S]*进展/.test(await input.inputValue()), '未保留草稿');
  await input.fill('');
  await button('助理设置').click();
  const settings = page.getByRole('region', { name: '助理设置面板' });
  await settings.waitFor();
  assert.equal(await settings.locator('nav').count(), 0);
  assert.equal(await settings.getByRole('heading', { name: '布局' }).count(), 1);
  assert.equal(await settings.getByRole('heading', { name: '模型' }).count(), 1);
  const icons = page.locator(
    '.doro-welcome__identity img.pi-brand-mark,.pi-title-project img.pi-brand-mark,button[aria-label="个人助理"] img.pi-brand-mark,.pia-settings-brand img.pi-brand-mark',
  );
  assert((await icons.count()) >= 4);
  assert(
    await icons.evaluateAll((nodes) =>
      nodes.every((img) => img.complete && img.naturalWidth && img.src.endsWith('/friend.svg')),
    ),
  );
  assert.doesNotMatch(await page.locator('body').innerText(), /Doro|每日简报|本机日历|连接日历|本机 Mac|\.ics/);
  assert(await page.evaluate(() => !window.friendPi.doroCalendar && !window.friendPi.doroBrief));
  for (const [w, h] of [
    [1240, 820],
    [1024, 700],
    [1440, 900],
  ]) {
    await run.app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
      [w, h],
    );
    await page.waitForTimeout(350);
    const layout = await page.evaluate(() => {
      const el = (sel) => document.querySelector(sel);
      const bounds = (sel) => el(sel).getBoundingClientRect().toJSON();
      const bar = bounds('.pi-manager-chat .pi-composer-bar'),
        row = bounds('.pi-manager-chat .pi-composer'),
        input = bounds('.pi-manager-chat textarea'),
        footer = bounds('.pi-manager-chat .pi-composer-footer');
      const panel = el('.pia-assistant-settings');
      return {
        width: innerWidth,
        height: innerHeight,
        row,
        input,
        bar,
        footer,
        overflow: panel.scrollWidth - panel.clientWidth,
        buttons: [...el('.pi-manager-chat .pi-composer-bar').querySelectorAll('button')]
          .map((b) => b.getBoundingClientRect().toJSON())
          .filter((r) => r.width > 0),
      };
    });
    result.layouts.push(layout);
    await shot(w === 1240 ? '01-settings' : 'settings-' + w);
    assert(
      layout.input.width > layout.row.width * 0.78 && layout.input.bottom <= layout.bar.top + 1,
      '输入区被工具挤占',
    );
    assert(layout.footer.bottom <= layout.height + 1 && layout.overflow <= 2, '底栏或设置越界');
    assert(
      layout.buttons.every((r) => r.x >= layout.row.x - 1 && r.right <= layout.row.right + 1),
      '工具栏越界',
    );
  }
  await input.fill('第一行草稿\n第二行仍可输入');
  await button('关闭助理设置').click();
  assert.match(await input.inputValue(), /第二行仍可输入/);
  assert.equal(server.requests.length, 0);
  await input.fill('请查询目前的任务进展');
  await input.press('Enter');
  await page.getByText('当前没有待处理的任务。', { exact: true }).first().waitFor({ timeout: 30000 });
  assert.deepEqual(server.errors, []);
  result.passed = true;
  console.log('PASS 助理通用设置、三种窗口布局、无内置日历与简报、任务查询');
} finally {
  if (!result.passed && page) await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
