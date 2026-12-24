// Isolated desktop acceptance for the global model request proxy preference.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable
  ? resolve(dirname(executable), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'model-proxy');
mkdirSync(output, { recursive: true });
const proof = {
  passed: false,
  sourceSha256,
  checks: [],
  screenshots: [],
  errors: [],
};
const proxy = 'http://127.0.0.1:7890';
let server;
let harness;
let page;

const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const nav = () => page.getByRole('navigation', { name: '设置导航' });
const settingsMain = () => page.getByRole('main', { name: '设置', exact: true });
const proxyInput = () => page.getByLabel('模型请求代理', { exact: true });
const savedProxy = async () =>
  eventually(
    async () => {
      const current = (await snapshot()).settings.desktop?.modelProxy ?? '';
      return current === proxy ? current : undefined;
    },
    '模型请求代理未保存',
  );

async function shot(name) {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
}

async function openModels() {
  if ((await settingsMain().count()) === 0) await button('设置').click();
  await settingsMain().waitFor();
  await nav().getByRole('button', { name: '模型', exact: true }).click();
  await page.getByRole('heading', { name: '模型供应商', exact: true }).waitFor();
  await proxyInput().waitFor();
}

async function closeSettings() {
  await button('返回会话').click();
  await settingsMain().waitFor({ state: 'hidden' });
}

async function openAfterReload() {
  await page.reload({ waitUntil: 'load' });
  await button('设置').waitFor();
  await openModels();
}

async function launch() {
  const opened = await harness.launch();
  page = opened.page;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await button('设置').waitFor();
}

try {
  server = await fixture(() => 'The proxy UI test must not send a model request.');
  harness = await isolatedApp(server, executable);
  await launch();
  await openModels();

  assert.equal(await proxyInput().inputValue(), '');
  const help = await page.locator('.pi-model-proxy small').innerText();
  assert.match(help, /留空直连/);
  assert.match(help, /localhost、127\.0\.0\.1、::1/);
  assert.match(help, /连接测试/);
  assert.match(help, /获取型号列表/);
  proof.checks.push('模型页显示全局“模型请求代理”输入、保存按钮，并说明留空直连、loopback 直连及作用范围');

  await proxyInput().fill('ftp://x');
  await button('保存代理').click();
  const invalidNotice = page.getByRole('alert').filter({ hasText: /http/i });
  await invalidNotice.waitFor();
  const invalidText = await invalidNotice.innerText();
  assert.match(invalidText, /http/i);
  assert.match(invalidText, /https/i);
  assert.equal((await snapshot()).settings.desktop?.modelProxy ?? '', '');
  assert.equal(await proxyInput().inputValue(), 'ftp://x');
  await shot('01-invalid-proxy');
  proof.checks.push('保存非法 ftp://x 被拒绝，错误提示同时包含 http/https，设置未保存');

  await proxyInput().fill(proxy);
  await button('保存代理').click();
  await page.getByRole('status').filter({ hasText: '模型请求代理已保存' }).waitFor();
  assert.equal(await savedProxy(), proxy);
  assert.equal(await proxyInput().inputValue(), proxy);
  await shot('02-saved-proxy');
  proof.checks.push('填写 http://127.0.0.1:7890 保存后 snapshot.settings.desktop.modelProxy 为其值');

  await closeSettings();
  await openModels();
  assert.equal(await proxyInput().inputValue(), proxy);
  assert.equal((await snapshot()).settings.desktop?.modelProxy, proxy);
  proof.checks.push('关闭并重开设置后输入框和 snapshot 仍保留代理');

  await closeSettings();
  await openAfterReload();
  assert.equal(await proxyInput().inputValue(), proxy);
  assert.equal((await snapshot()).settings.desktop?.modelProxy, proxy);
  proof.checks.push('刷新页面后重新打开设置仍保留代理');

  await nav().getByRole('button', { name: '通用', exact: true }).click();
  await page.getByRole('heading', { name: '通用', exact: true }).waitFor();
  const ordinary = page.getByRole('switch', { name: '默认展开执行过程', exact: true });
  await ordinary.waitFor();
  const before = await ordinary.isChecked();
  await ordinary.click();
  await eventually(
    async () => (await snapshot()).settings.desktop?.expandTools === !before,
    '普通设置未保存',
  );
  await openModels();
  assert.equal(await proxyInput().inputValue(), proxy);
  assert.equal((await snapshot()).settings.desktop?.modelProxy, proxy);
  await shot('03-other-setting-kept-proxy');
  proof.checks.push('在通用页保存普通设置后，modelProxy 字段和模型页输入仍然保留');

  await harness.closeWindow();
  await launch();
  await openModels();
  assert.equal(await proxyInput().inputValue(), proxy);
  assert.equal((await snapshot()).settings.desktop?.modelProxy, proxy);
  await shot('04-restarted-proxy');
  proof.checks.push('重启应用后代理输入和 settings.desktop.modelProxy 仍然保留');

  await proxyInput().fill('');
  await button('保存代理').click();
  await page.getByRole('status').filter({ hasText: '模型请求代理已保存' }).waitFor();
  await eventually(
    async () => ((await snapshot()).settings.desktop?.modelProxy ?? '') === '',
    '清空代理未保存',
  );
  assert.equal(await proxyInput().inputValue(), '');
  await shot('05-cleared-proxy');
  proof.checks.push('清空后保存使 settings.desktop.modelProxy 变为空字符串');

  await closeSettings();
  await openAfterReload();
  assert.equal(await proxyInput().inputValue(), '');
  assert.equal((await snapshot()).settings.desktop?.modelProxy ?? '', '');
  proof.checks.push('清空保存后刷新仍保持为空');

  assert.equal(server.requests.length, 0, '该验收不应触发任何模型请求');
  assert.deepEqual(server.blocked, [], '该验收不应触发其他本地 fixture 请求');
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  if (page) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  if (harness) await harness.close();
  if (server) await server.close();
}
