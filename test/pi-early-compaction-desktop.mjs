// Real Electron acceptance for the Auto and percentage-based compaction controls.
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
const slider = () => page.getByRole('slider', { name: '自动压缩阈值滑杆' });
const value = () => page.getByRole('spinbutton', { name: '自动压缩阈值百分比' });
const stored = async () => (await snapshot()).settings.desktop?.compactionThreshold ?? 'auto';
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
async function modelSettings() {
  await settingsNav().getByRole('button', { name: '模型设置', exact: true }).click();
  await button('高级设置').click();
  await button('Auto').waitFor();
}
async function closeSettings() {
  await button('关闭设置').click();
  await settings().waitFor({ state: 'hidden' });
}

try {
  server = await fixture(() => '已连接');
  client = await isolatedApp(server, process.argv[2]);
  await launch();

  await openSettings();
  await search().fill('提前自动压缩');
  await page.getByRole('option', { name: /自动压缩阈值/ }).click();
  await button('Auto').waitFor();
  assert.equal(await button('Auto').getAttribute('aria-pressed'), 'true');
  assert.equal(await slider().count(), 0);
  assert.equal(await stored(), 'auto');
  await shot('01-default-auto');
  result.checks.push('旧设置名称可直达模型高级页，默认 Auto 并隐藏滑杆');

  await button('自定义').click();
  await value().fill('69');
  assert.equal(await slider().inputValue(), '69');
  await value().press('Enter');
  await eventually(async () => (await stored()) === 69, '阈值未保存');
  await shot('02-custom');
  await slider().press('ArrowRight');
  await eventually(async () => (await stored()) === 70 && (await value().inputValue()) === '70',
    '滑杆调整后的数值未保存');
  await value().fill('101');
  await value().press('Enter');
  await page.getByRole('alert').filter({ hasText: '1 至 100' }).waitFor();
  assert.equal(await stored(), 70);
  result.checks.push('输入、滑杆双向联动，超过 100 不写入配置');

  await closeSettings();
  await openSettings();
  await modelSettings();
  assert.equal(await value().inputValue(), '70');
  await client.closeWindow();
  await launch();
  await openSettings();
  await modelSettings();
  assert.equal(await slider().inputValue(), '70');
  assert.equal(await stored(), 70);
  await shot('03-restarted');
  result.checks.push('重开设置和重启后均保留 70%');

  await button('Auto').click();
  await eventually(async () => (await stored()) === 'auto', '没有恢复自动判断');
  await slider().waitFor({ state: 'hidden' });
  await client.closeWindow();
  await launch();
  await openSettings();
  await modelSettings();
  assert.equal(await button('Auto').getAttribute('aria-pressed'), 'true');
  assert.equal(await value().count(), 0);
  await shot('04-restart-auto');
  result.checks.push('恢复 Auto 后重启仍隐藏自定义数值');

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
