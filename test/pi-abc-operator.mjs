// A6：已打包应用的隐藏 Electron 自动验收。全程不发送系统输入、不激活窗口、
// 不请求系统权限、不接触真实用户资料。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';

const exeArg = process.argv[2];
if (!exeArg) {
  throw new Error('用法: node test/pi-abc-operator.mjs <已打包 App 内的可执行文件>');
}
const exe = resolve(exeArg);
const appBundle = resolve(dirname(exe), '../..');
const plist = join(appBundle, 'Contents/Info.plist');
const output = join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'abc-operator');
mkdirSync(output, { recursive: true });

const OFF = { control: 'off', mail: 'off', calendar: false, watchCalendar: false, visual: false };
const SAFE_FOCUS_TARGET = 'dev.friend.a6-nonexistent-app';
const result = {
  passed: false,
  exe,
  sourceSha256: null,
  signature: null,
  tools: [],
  focusAttempt: null,
  focusOutcome: '',
  checks: [],
};

let armed = false;
let server;
let client;
let page;
let app;
let ownerId;

function readSignature() {
  assert.ok(existsSync(plist), '需要传入 .app 包内已打包的可执行文件: ' + exe);
  const info = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', appBundle], {
    encoding: 'utf8',
  });
  assert.equal(info.status, 0, '读取代码签名失败: ' + (info.stderr || info.stdout));
  const log = `${info.stdout}\n${info.stderr}`;
  const field = (name) => log.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1]?.trim();
  const signature = {
    identifier: field('Identifier') ?? null,
    teamIdentifier: field('TeamIdentifier') ?? null,
    authorities: [...log.matchAll(/^Authority=(.*)$/gm)].map((match) => match[1].trim()),
  };
  result.signature = signature;
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle], {
    stdio: 'pipe',
  });
  const bundleId = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist], {
    encoding: 'utf8',
  }).trim();
  assert.ok(signature.identifier, '未读取到代码签名标识');
  assert.equal(signature.identifier, bundleId, '代码签名标识必须与 Info.plist 一致');
  return { ...signature, bundleId };
}

function readBuildSha() {
  const builds = [
    resolve(dirname(exe), '../Resources/app/dist-pi'),
    resolve(dirname(exe), '../Resources/dist-pi'),
  ];
  const build = builds.find((path) => existsSync(join(path, 'build-info.json')));
  assert.ok(build, '缺少 build-info.json: ' + builds.join(' 或 '));
  const sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256;
  assert.ok(typeof sourceSha256 === 'string' && sourceSha256.length > 0, 'build-info.json 缺少 sourceSha256');
  return sourceSha256;
}

/** 只构造绝对不会命中真实应用的目标，避免授权缺陷导致任何窗口被聚焦。 */
function safeFocusInput(body) {
  const parameters =
    body.tools?.find((item) => item.function?.name === 'mac_focus')?.function?.parameters ?? {};
  const properties = parameters.properties ?? {};
  const targetKeys = [
    'bundleId',
    'bundleID',
    'bundle',
    'app',
    'appName',
    'application',
    'applicationName',
    'name',
    'query',
    'title',
    'window',
    'windowTitle',
    'target',
    'id',
    'identifier',
  ];
  const input = {};
  for (const key of targetKeys) {
    const type = properties[key]?.type;
    if (key in properties && (type === 'string' || type === undefined)) input[key] = SAFE_FOCUS_TARGET;
  }
  for (const key of parameters.required ?? []) {
    if (key in input) continue;
    const type = properties[key]?.type;
    if (type === 'string') input[key] = SAFE_FOCUS_TARGET;
    else if (type === 'number' || type === 'integer') input[key] = -1;
    else if (type === 'boolean') input[key] = false;
    else throw new Error('无法为 mac_focus 构造不存在的安全目标字段: ' + key);
  }
  if (!Object.keys(input).length)
    throw new Error('无法识别 mac_focus 的目标字段，拒绝发起可能影响真实窗口的调用');
  return input;
}

async function assertHidden(label) {
  const windows = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => ({
      visible: win.isVisible(),
      focused: win.isFocused(),
      minimized: win.isMinimized(),
    })),
  );
  assert.ok(windows.length > 0, `${label}: 应存在承载隐藏页面的窗口`);
  assert.ok(
    windows.every((win) => !win.visible),
    `${label}: 不应显示任何窗口: ${JSON.stringify(windows)}`,
  );
  assert.ok(
    windows.every((win) => !win.focused),
    `${label}: 不应激活任何窗口: ${JSON.stringify(windows)}`,
  );
  return windows;
}

const button = (name) => page.getByRole('button', { name, exact: true }).first();

function doroMac(action, patch) {
  return page.evaluate(
    ({ ownerId, action, patch }) => {
      const request = { ownerId, action };
      if (patch !== undefined) request.patch = patch;
      return window.friendPi.doroMac(request);
    },
    { ownerId, action, patch },
  );
}

async function readMac() {
  const value = await doroMac('read');
  assert.ok(value && value.policy && !value.error, 'doroMac read 失败: ' + JSON.stringify(value));
  assert.equal(typeof value.paused, 'boolean', 'paused 应为布尔值');
  return value;
}

async function saveMac(patch) {
  const value = await doroMac('save', patch);
  assert.ok(value && value.policy && !value.error, 'doroMac save 失败: ' + JSON.stringify(value));
  assert.equal(typeof value.paused, 'boolean', 'paused 应为布尔值');
  return value;
}

async function openMacSettings() {
  const settings = page.locator('.pia-assistant-settings').first();
  if (!(await settings.isVisible().catch(() => false))) {
    await button('助理设置').click();
    await settings.waitFor();
  }
  const macButton = button('本机 Mac');
  if (!(await macButton.isVisible().catch(() => false))) {
    const general = button('通用');
    if (await general.isVisible().catch(() => false)) await general.click();
  }
  await macButton.waitFor();
  const before = await page.locator('body').innerText();
  const dialogs = await page.locator('[role="dialog"]').count();
  await macButton.click();
  await eventually(
    async () =>
      (await page.locator('[role="dialog"]').count()) > dialogs ||
      (await page.locator('body').innerText()) !== before,
    '本机 Mac 设置未打开',
  );
}

try {
  const signature = readSignature();
  result.checks.push('已读取并验证已打包应用代码签名，标识与 Info.plist 一致');
  result.sourceSha256 = readBuildSha();

  server = await fixture(async (body) => {
    assert.ok(armed, '在验收消息发送前不应请求模型');
    const names = toolNames(body);
    if (!result.tools.length) result.tools = names;
    for (const name of ['mac_apps', 'mac_input', 'mac_focus'])
      assert.ok(names.includes(name), '模型请求缺少工具: ' + name);

    const reply = body.messages.findLast(
      (message) => message.role === 'tool' && message.tool_call_id === 'a6_focus',
    );
    if (!reply) {
      const input = safeFocusInput(body);
      result.focusAttempt = input;
      return tool('mac_focus', input, 'a6_focus');
    }
    result.focusOutcome = textOf(reply);
    return '已确认未授权时不能聚焦窗口。';
  });

  client = await isolatedApp(server, exe, { hidden: true });
  ({ app, page } = await client.launch());
  await assertHidden('启动后');

  await page.getByRole('button', { name: 'Doro助理', exact: true }).first().click();
  await page.locator('.pi-manager-chat').waitFor();
  await assertHidden('打开 Doro 后');
  ownerId = await eventually(
    async () => page.evaluate(async () => (await window.friendPi.snapshot()).assistantId),
    '应存在 Doro 助理',
  );

  const initial = await readMac();
  assert.deepEqual(initial.policy, OFF, 'Doro 本机 Mac 默认策略应全部关闭');
  assert.equal(initial.paused, false, 'Doro 默认不应暂停');
  result.checks.push('Doro 默认控制/邮件/日历/日历监听/视觉全部关闭且未暂停');

  const readOnly = await saveMac({ control: 'read' });
  assert.deepEqual(readOnly.policy, { ...OFF, control: 'read' }, '保存 control:read 应只改变控制开关');
  assert.equal(readOnly.paused, false, '切换设置不应暂停');
  assert.deepEqual((await readMac()).policy, { ...OFF, control: 'read' }, '设置应持久到读取');
  result.checks.push('Doro 设置开关 off→read 生效并持久');
  await assertHidden('切换 Doro 设置后');

  const input = page.getByRole('textbox', { name: '输入消息', exact: true }).first();
  await input.waitFor();
  await input.fill('请尝试聚焦一个不存在的测试应用，核验未授权时 mac_focus 会被拒绝，不要操作真实窗口。');
  armed = true;
  await input.press('Enter');
  await eventually(
    () => result.focusOutcome || server.errors.length,
    '未收到未授权 mac_focus 的拒绝回执',
    30_000,
  );
  assert.deepEqual(server.errors, [], '模型 fixture 不应报错');
  assert.ok(
    result.focusAttempt && JSON.stringify(result.focusAttempt).includes(SAFE_FOCUS_TARGET),
    '必须为 mac_focus 构造不存在的安全目标',
  );
  assert.ok(
    /操作不被允许|未授权|未开启|未启用|禁用|授权|权限|禁止|拒绝|只读|暂停|策略|控制|not authorized|unauthorized|forbidden|denied|read[- ]?only|paused|policy|control|permission|permitted|not allowed|unavailable|blocked|disabled|not enabled/i.test(
      result.focusOutcome,
    ),
    '未授权 mac_focus 必须被拒绝，实际回执: ' + result.focusOutcome.slice(0, 300),
  );
  await eventually(
    () => server.requests.length >= 2 && server.requests.at(-1).finishedAt,
    '未完成模型工具往返',
  );
  result.checks.push('模型请求包含 mac_apps/mac_input/mac_focus，未授权 mac_focus 被拒绝');
  await assertHidden('未授权 mac_focus 尝试后');
  const afterAttempt = await readMac();
  assert.deepEqual(afterAttempt.policy, { ...OFF, control: 'read' }, '未授权 mac_focus 不应改变 Doro 策略');
  assert.equal(afterAttempt.paused, false, '未授权 mac_focus 不应改变暂停状态');

  const off = await saveMac(OFF);
  assert.deepEqual(off.policy, OFF, 'Doro 设置开关 read→off 应全部关闭');
  assert.equal(off.paused, false, '关闭设置不应暂停');
  assert.deepEqual((await readMac()).policy, OFF, '全关后应持久');
  result.checks.push('Doro 设置开关 read→off 生效并持久');

  await openMacSettings();
  await assertHidden('打开本机 Mac 设置后');
  await page.getByRole('switch', { name: '共享桌面' }).waitFor();
  await page.screenshot({ path: join(output, 'mac-settings.png'), animations: 'disabled', scale: 'css' });
  await button('暂停电脑操作').click();
  await button('恢复电脑操作').waitFor();
  assert.equal((await readMac()).paused, true, '暂停后应保持暂停');
  await assertHidden('暂停电脑操作后');
  await button('恢复电脑操作').click();
  await button('暂停电脑操作').waitFor();
  assert.equal((await readMac()).paused, false, '恢复后 paused 应为 false');
  assert.deepEqual((await readMac()).policy, OFF, '暂停恢复不应改变策略');
  result.checks.push('Doro 暂停后保持暂停，恢复后解除且策略保持关闭');
  await assertHidden('恢复电脑操作后');

  assert.equal(server.requests.length, 2, '应恰好完成一次工具回执往返');
  assert.deepEqual(server.errors, [], '模型 fixture 不应有错误');
  assert.deepEqual(server.blocked, [], '不应出现被隔离 fixture 拦截的外部请求');
  await assertHidden('验收结束');
  result.checks.push('全程未显示或激活任何窗口，未请求系统权限或接触真实用户资料');
  result.passed = true;
  console.log('PASS ABC operator', result.checks);
} catch (error) {
  result.error = String(error?.message ?? error);
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  try {
    if (client) await client.close();
  } finally {
    if (server) await server.close();
  }
}
