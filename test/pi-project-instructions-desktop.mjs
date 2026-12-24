// Real Electron acceptance for on-demand project instructions status and manual reload.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, textOf } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'project-instructions');
mkdirSync(output, { recursive: true });
const result = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };

let server;
let client;
let page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const slash = () => chat().getByRole('listbox', { name: '命令选择', exact: true });
const plus = () => chat().getByRole('button', { name: '添加附件与工作模式', exact: true });
const statusLine = () => chat().locator('.pi-project-instructions');
const plusReload = () => chat().getByText('重新读取项目说明').first();
const slashReload = () => slash().getByRole('option').filter({ hasText: '重新读取项目说明' }).first();
const systemText = (body) =>
  body.messages
    .filter((message) => message.role === 'system')
    .map(textOf)
    .join('\n');
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  result.screenshots.push(name + '.png');
};
const idle = (id) =>
  eventually(
    async () => (await snapshot()).sessions.find((session) => session.id === id)?.status === 'idle',
    '会话未回到空闲',
  );
const waitPrompt = (text) =>
  server.waitFor((body) => lastUser(body).includes(text), '未收到模型请求：' + text);

try {
  const hold = deferred();
  server = await fixture((body) =>
    lastUser(body).includes('PROJECT-INSTRUCTIONS-DESKTOP-HOLD')
      ? { hold: hold.promise, content: '保持运行测试结束。' }
      : '项目说明桌面测试完成。',
  );
  client = await isolatedApp(server, executable);
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();

  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat'),
    '未找到可用的新会话',
  );
  const sessionId = session.id;
  const initialView = await view(sessionId);
  const workspace = initialView.session.workspace;
  assert.ok(workspace, 'view.session.workspace 必须存在');
  assert.equal(existsSync(join(workspace, 'AGENTS.md')), false, '新会话 workspace 初始不应有 AGENTS.md');
  assert.deepEqual(initialView.projectInstructions ?? {}, {}, '未找到项目说明时状态应为空');
  assert.equal(await statusLine().count(), 0, '默认不应常驻项目说明状态行');
  assert.equal(await chat().getByText('未找到', { exact: true }).count(), 0, '默认不应常驻未找到提示');
  await shot('01-none');
  result.checks.push('新会话初始：不常驻项目说明或未找到提示');

  await plus().click();
  await plusReload().waitFor();
  assert.match(await chat().innerText(), /未找到/, '加号命令应显示当前项目说明状态');
  await shot('02-plus-status');
  await plus().click();

  const alpha = 'PROJECT-INSTRUCTIONS-DESKTOP-ALPHA\nVerify the desktop alpha invariant.\n';
  const alphaBytes = Buffer.byteLength(alpha);
  writeFileSync(join(workspace, 'AGENTS.md'), alpha);
  await plus().click();
  await plusReload().waitFor();
  await plusReload().click();
  const loaded = await eventually(async () => {
    const value = (await view(sessionId)).projectInstructions;
    return value?.name === 'AGENTS.md' && value.bytes === alphaBytes ? value : false;
  }, '加号命令未加载 AGENTS.md 状态');
  assert.equal(loaded.path, join(workspace, 'AGENTS.md'));
  assert.equal(await statusLine().count(), 0, '已加载项目说明仍不应常驻状态行');
  assert.equal(server.requests.length, 0, '刷新项目说明不能触发模型请求');
  await shot('03-loaded-alpha');
  result.checks.push('加号命令显示「未找到」并加载 AGENTS.md，不常驻状态行且不请求模型');

  const alphaPrompt = '桌面项目说明 ALPHA 查询';
  await input().fill(alphaPrompt);
  await input().press('Enter');
  const alphaRequest = await waitPrompt(alphaPrompt);
  await idle(sessionId);
  const alphaSystem = systemText(alphaRequest.body);
  assert.match(alphaSystem, /PROJECT-INSTRUCTIONS-DESKTOP-ALPHA/, '系统提示缺少 ALPHA 项目说明');
  assert.doesNotMatch(alphaSystem, /PROJECT-INSTRUCTIONS-DESKTOP-BETA/);
  const afterAlpha = await view(sessionId);
  const originalIds = afterAlpha.messages.map((message) => message.id);
  assert.ok(originalIds.length > 0, '首轮消息应已持久化');
  const sessionsBefore = (await snapshot()).sessions.length;
  await shot('04-alpha-request');
  result.checks.push('刷新后 prompt：请求 system 含 ALPHA');

  const beta =
    'PROJECT-INSTRUCTIONS-DESKTOP-BETA\nVerify the desktop beta invariant with a longer line so the byte count changes.\n';
  const betaBytes = Buffer.byteLength(beta);
  assert.notEqual(betaBytes, alphaBytes);
  writeFileSync(join(workspace, 'AGENTS.md'), beta);
  assert.equal(await statusLine().count(), 0, '改 AGENTS.md 后仍不应常驻状态行');
  const requestsBeforeBeta = server.requests.length;
  await input().fill('/reload-instructions');
  await slash().waitFor();
  const staleOption = slashReload();
  await staleOption.waitFor();
  assert.match(
    await staleOption.innerText(),
    new RegExp('AGENTS\\.md\\s*·\\s*' + alphaBytes + '\\s*字节'),
    '未刷新前命令应显示 host 缓存的旧字节数',
  );
  await shot('05-slash-stale');
  result.checks.push('改 AGENTS.md 未刷新：命令显示 host 缓存的旧字节数，无常驻状态行');

  await staleOption.click();
  await eventually(async () => {
    const value = (await view(sessionId)).projectInstructions;
    return value?.name === 'AGENTS.md' && value.bytes === betaBytes;
  }, '斜杠命令未重新读取项目说明');
  assert.equal(server.requests.length, requestsBeforeBeta, '斜杠刷新不能触发模型请求');
  assert.equal(await statusLine().count(), 0, '斜杠刷新后仍不应常驻状态行');
  await shot('06-loaded-beta');
  result.checks.push('斜杠命令「重新读取项目说明」更新状态且不请求模型');

  const betaPrompt = '桌面项目说明 BETA 查询';
  await input().fill(betaPrompt);
  await input().press('Enter');
  const betaRequest = await waitPrompt(betaPrompt);
  await idle(sessionId);
  const betaSystem = systemText(betaRequest.body);
  assert.match(betaSystem, /PROJECT-INSTRUCTIONS-DESKTOP-BETA/, '系统提示缺少 BETA 项目说明');
  assert.doesNotMatch(betaSystem, /PROJECT-INSTRUCTIONS-DESKTOP-ALPHA/, '旧 ALPHA 项目说明仍在系统提示中');
  const afterBeta = await view(sessionId);
  const afterIds = afterBeta.messages.map((message) => message.id);
  assert.ok(afterIds.length > originalIds.length, 'BETA 轮后消息数量应增加');
  assert.deepEqual(afterIds.slice(0, originalIds.length), originalIds, '原消息仍应保留且顺序不变');
  assert.equal(afterBeta.session.id, sessionId);
  assert.equal(afterBeta.session.workspace, workspace);
  assert.equal((await snapshot()).sessions.length, sessionsBefore, '重新读取不应新建会话或分支');
  await shot('07-beta-request');
  result.checks.push('BETA prompt：system 含 BETA 不含 ALPHA，原消息仍在，无新会话/分支');

  // An abnormal instruction file is the only persistent, non-blocking hint.
  rmSync(join(workspace, 'AGENTS.md'));
  symlinkSync('fixture.txt', join(workspace, 'AGENTS.md'));
  const requestsBeforeWarning = server.requests.length;
  await input().fill('/reload-instructions');
  await slash().waitFor();
  const warningOption = slashReload();
  await warningOption.waitFor();
  await warningOption.click();
  const warning = await eventually(async () => {
    const value = (await view(sessionId)).projectInstructions;
    return value?.warning ? value : false;
  }, '斜杠命令未报告项目说明异常');
  assert.equal(warning.name, undefined);
  assert.match(warning.warning, /符号链接/);
  const warningHint = chat().locator('.pi-project-instructions.is-warning');
  await warningHint.waitFor();
  assert.equal(await warningHint.getAttribute('role'), 'status', '异常提示应为非阻塞状态');
  assert.match(await warningHint.innerText(), /符号链接/);
  assert.equal(await warningHint.locator('[role="alert"]').count(), 0, '异常提示不应使用阻塞告警');
  assert.equal(await warningHint.locator('button').count(), 0, '异常提示不应常驻刷新按钮');
  assert.equal(server.requests.length, requestsBeforeWarning, '异常刷新不能触发模型请求');
  await shot('08-warning');
  result.checks.push('符号链接异常：仅显示非阻塞提示，无常驻刷新按钮，不请求模型');

  // While a turn is running the manual reload command stays disabled.
  await input().fill('PROJECT-INSTRUCTIONS-DESKTOP-HOLD');
  await input().press('Enter');
  await server.waitFor(
    (body) => lastUser(body).includes('PROJECT-INSTRUCTIONS-DESKTOP-HOLD'),
    '未收到保持运行请求',
  );
  await input().fill('/reload-instructions');
  await slash().waitFor();
  const busyOption = slashReload();
  await busyOption.waitFor();
  assert.equal(await busyOption.isDisabled(), true, '运行中斜杠命令应禁用');
  await shot('09-running-disabled');
  result.checks.push('运行中斜杠命令 disabled');
  await input().fill('');
  await input().press('Escape');
  hold.resolve();
  await idle(sessionId);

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
