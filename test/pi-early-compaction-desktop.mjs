// Real Electron acceptance for the experimental early auto-compaction switch.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'early-compaction');
mkdirSync(output, { recursive: true });
const build = process.argv[2]
  ? resolve(dirname(process.argv[2]), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, errors: [], checks: [], screenshots: [] };

let server;
let client;
let page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const settings = () => page.getByRole('main', { name: '设置', exact: true });
const settingsNav = () => page.getByRole('navigation', { name: '设置导航' });
const search = () => page.getByRole('combobox', { name: '搜索设置', exact: true });
const toggle = () => page.getByRole('switch', { name: '提前自动压缩', exact: true });
const stored = async () => (await snapshot()).settings.desktop?.earlyAutoCompaction ?? false;
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  result.screenshots.push(name + '.png');
};

async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
}
async function openSettings() {
  await button('设置').click();
  await settings().waitFor();
}
async function lab() {
  await settingsNav().getByRole('button', { name: '实验室', exact: true }).click();
  await toggle().waitFor();
}
async function closeSettings() {
  await button('返回会话').click();
  await settings().waitFor({ state: 'hidden' });
}

try {
  server = await fixture(() => '已连接');
  client = await isolatedApp(server, process.argv[2]);
  await launch();

  await openSettings();
  await search().fill('提前自动压缩');
  const found = page.getByRole('option', { name: '提前自动压缩', exact: true });
  await found.waitFor();
  assert.equal(await found.isVisible(), true);
  await shot('01-settings-search');
  await found.click();
  await toggle().waitFor();
  result.checks.push('设置搜索可定位实验室的「提前自动压缩」开关');
  assert.equal(await toggle().isChecked(), false, '默认应关闭提前自动压缩');
  assert.equal(await stored(), false, '默认设置应关闭提前自动压缩');
  await page.getByRole('button', { name: '清除搜索', exact: true }).click();
  await shot('02-default-off');

  await toggle().click();
  await eventually(async () => (await stored()) === true, '提前自动压缩开关未保存');
  assert.equal((await snapshot()).settings.desktop?.earlyAutoCompaction, true);
  assert.equal(await toggle().isChecked(), true);
  await shot('03-enabled');
  result.checks.push('默认关闭；点击开关后 snapshot.settings.desktop.earlyAutoCompaction 为 true');

  await closeSettings();
  assert.equal(await stored(), true, '重开设置前偏好丢失');
  await button('设置').click();
  await settings().waitFor();
  await lab();
  assert.equal(await toggle().isChecked(), true, '重开设置后开关未回显');
  assert.equal(await stored(), true);
  await shot('04-reopened-enabled');
  result.checks.push('重开设置后仍为开启，snapshot 读取仍为 true');

  await client.closeWindow();
  await launch();
  assert.equal(await stored(), true, '重启后提前自动压缩偏好丢失');
  await openSettings();
  await lab();
  assert.equal(await toggle().isChecked(), true, '重启后开关未回显');
  await shot('05-restart-enabled');
  result.checks.push('关闭窗口并重新启动后仍为开启');

  await toggle().click();
  await eventually(async () => (await stored()) === false, '提前自动压缩关闭未保存');
  assert.equal((await snapshot()).settings.desktop?.earlyAutoCompaction, false);
  assert.equal(await toggle().isChecked(), false);
  await shot('06-disabled');
  result.checks.push('再次点击开关后 snapshot.settings.desktop.earlyAutoCompaction 为 false');

  await closeSettings();
  await button('设置').click();
  await settings().waitFor();
  await lab();
  assert.equal(await toggle().isChecked(), false, '重开设置后关闭状态未回显');
  assert.equal(await stored(), false);

  await client.closeWindow();
  await launch();
  assert.equal(await stored(), false, '重启后关闭状态丢失');
  await openSettings();
  await lab();
  assert.equal(await toggle().isChecked(), false, '重启后开关应保持关闭');
  await shot('07-restart-disabled');
  result.checks.push('关闭后重开设置及重启仍为关闭');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  await shot('failure').catch(() => {});
} finally {
  try {
    await client?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    await server?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
}
if (!result.passed) process.exitCode = 1;
