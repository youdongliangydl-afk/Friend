// Desktop acceptance for the MCP "测试连接" settings action: isolated Electron, stdio fixture,
// a missing command, and an HTTP server that echoes a header secret in its 401 body.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'mcp-probe');
mkdirSync(output, { recursive: true });
const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { sourceSha256, passed: false, output, checks: [], screenshots: [], errors: [] };

const fixturePath = join(repo, 'test/pi-mcp-fixture-server.mjs');
const secret = 'friend-mcp-probe-secret-7f3a';
const missing = '/definitely/missing/friend-mcp';
let page, app, endpoint, httpServer, client;

const probeRow = () => page.locator('[data-pref-anchor="mcp-probe"]');
const brokenRow = () => page.locator('[data-pref-anchor="mcp-broken"]');
const leakyRow = () => page.locator('[data-pref-anchor="mcp-leaky"]');
const testButton = () => page.getByRole('button', { name: '测试 MCP 连接', exact: true });
async function rowText(locator) {
  return ((await locator.textContent()) ?? '').trim();
}
async function shot(name) {
  const path = join(output, name + '.png');
  await page.screenshot({ path, scale: 'css', animations: 'disabled' });
  result.screenshots.push(path);
}

try {
  endpoint = await fixture(() => 'ok');
  httpServer = createServer((request, response) => {
    request.resume();
    response.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('token ' + secret + ' rejected');
  });
  await new Promise((done) => httpServer.listen(0, '127.0.0.1', done));
  const leakyUrl = `http://127.0.0.1:${httpServer.address().port}/mcp`;

  client = await isolatedApp(endpoint, executable);
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));

  await page.getByRole('button', { name: '设置', exact: true }).click();
  const nav = page.getByRole('navigation', { name: '设置导航' });
  await nav.getByRole('button', { name: 'MCP', exact: true }).click();
  const textarea = page.getByLabel('完整 MCP JSON 配置', { exact: true });
  await textarea.waitFor();
  await page.getByText('尚未配置 MCP 服务。', { exact: true }).waitFor();

  const twoServers = JSON.stringify({
    mcpServers: {
      probe: { command: process.execPath, args: [fixturePath] },
      broken: { command: missing },
    },
  });
  await textarea.fill(twoServers);
  await page.getByRole('button', { name: '保存并授权', exact: true }).click();
  await probeRow().waitFor();
  await brokenRow().waitFor();
  await page.getByText('MCP 配置已保存', { exact: true }).waitFor();
  assert.match(await rowText(probeRow()), /probe\s*已配置/);
  assert.match(await rowText(brokenRow()), /broken\s*已配置/);
  await shot('01-configured');
  result.checks.push('MCP 设置通过 textarea 保存 probe 与 broken 两个服务');

  await testButton().waitFor();
  await testButton().click();
  await page
    .getByText('已测试 2 个 MCP 服务：1 个连接成功，1 个失败', { exact: true })
    .waitFor({ timeout: 30_000 });
  const connected = await eventually(async () => {
    const text = await rowText(probeRow());
    return text.includes('已连接 · 3 个工具') ? text : '';
  }, 'probe 未显示「已连接 · 3 个工具」', 15_000);
  const failed = await eventually(async () => {
    const text = await rowText(brokenRow());
    return text.includes('连接失败') ? text : '';
  }, 'broken 未显示「连接失败」', 15_000);
  assert.doesNotMatch(connected, /连接失败/);
  assert.match(failed, /连接失败/);
  await shot('02-tested');
  result.checks.push('probe 显示「已连接 · 3 个工具」');
  result.checks.push('broken 显示「连接失败」');
  result.checks.push('通知为「已测试 2 个 MCP 服务：1 个连接成功，1 个失败」');

  const threeServers = JSON.stringify({
    mcpServers: {
      probe: { command: process.execPath, args: [fixturePath] },
      broken: { command: missing },
      leaky: { url: leakyUrl, headers: { Authorization: 'Bearer ' + secret } },
    },
  });
  await textarea.fill(threeServers);
  await page.getByRole('button', { name: '保存并授权', exact: true }).click();
  await leakyRow().waitFor();
  await eventually(async () => (await rowText(leakyRow())).includes('已配置'), 'leaky 未出现在列表中');
  await eventually(async () => !(await rowText(probeRow())).includes('已连接'), '保存新配置后旧状态未清空');
  await testButton().click();
  await page
    .getByText('已测试 3 个 MCP 服务：1 个连接成功，2 个失败', { exact: true })
    .waitFor({ timeout: 30_000 });
  const leaky = await eventually(async () => {
    const text = await rowText(leakyRow());
    return text.includes('连接失败') && text.includes('[已隐藏]') ? text : '';
  }, 'leaky 未显示脱敏后的连接失败状态', 15_000);
  assert.match(leaky, /\[已隐藏\]/);
  assert.ok(!leaky.includes(secret), '状态行泄露了 header secret');
  assert.ok(!(await page.locator('main[aria-label="设置"]').innerText()).includes(secret), '设置页泄露了 header secret');
  await shot('03-secret-redacted');
  result.checks.push('401 错误中的 header secret 替换为「已隐藏」，设置页不含原值');
  result.checks.push('通知为「已测试 3 个 MCP 服务：1 个连接成功，2 个失败」');

  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  if (page) await shot('failure').catch(() => {});
} finally {
  try {
    await client?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    await endpoint?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    if (httpServer) await new Promise((done) => httpServer.close(done));
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
}
if (!result.passed) process.exitCode = 1;
