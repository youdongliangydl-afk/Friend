// Isolated Electron acceptance using real HTTP 429 and SSE responses; optional packaged executable path.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, userTexts } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'quota');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
const result = { sourceSha256, passed: false, checks: [], screens: [], errors: [], requests: [] };
const scenarios = new Map();
const ready = (prompt) => `额度测试完成 ${prompt}`;
// Pi converts hidden custom continuation messages for the provider. Match only
// our original fixture inputs and verify each of them still occurs once.
const scenario = (body) => userTexts(body).findLast((text) => scenarios.has(text)) ?? lastUser(body);
const server = await fixture((body) => {
  const prompt = scenario(body);
  assert.ok(scenarios.has(prompt), '未知额度测试请求：' + prompt);
  const retryAfter = scenarios.get(prompt);
  return retryAfter
    ? { httpError: 429, headers: { 'retry-after': String(retryAfter) }, message: 'Too Many Requests' }
    : ready(prompt);
});
const app = await isolatedApp(server, exe);
let page;
const button = (name) => page.getByRole('button', { name, exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const chat = () => page.locator('.pi-chat-area:not(.pi-side-chat)');
const status = () => chat().locator('.pi-quota-status');
const inbox = () => page.locator('.pi-quota-inbox');
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const requests = (prompt) => server.requests.filter((item) => scenario(item.body) === prompt);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
async function shot(name) {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screens.push(name + '.png');
}
async function open() {
  ({ page } = await app.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await composer().waitFor();
}
async function setPreference(enabled) {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: '通用', exact: true })
    .click();
  const toggle = page.getByRole('switch', { name: '额度重置后自动继续', exact: true });
  if ((await toggle.isChecked()) !== enabled) await toggle.click();
  else if ((await snapshot()).settings.desktop?.autoResumeQuota === undefined) {
    await toggle.click();
    await eventually(() => toggle.isChecked().then((checked) => checked !== enabled), '额度偏好未更新');
    await toggle.click();
  }
  await eventually(
    async () => (await snapshot()).settings.desktop?.autoResumeQuota === enabled,
    '额度偏好未保存',
  );
  await button('返回会话').click();
}
async function select(id) {
  const row = page.locator(`.pi-session-row[data-session-id="${id}"] > button`).first();
  await row.click();
  await eventually(
    () =>
      chat()
        .getAttribute('data-visible-session')
        .then((value) => value === id),
    '会话没有切换',
  );
  await composer().waitFor();
}
async function newChat(title) {
  const { id } = await act({ type: 'new', title });
  assert.ok(id, '会话未创建');
  await select(id);
  return id;
}
async function send(id, prompt, retryAfter) {
  scenarios.set(prompt, retryAfter);
  await select(id);
  await composer().fill(prompt);
  await composer().press('Enter');
}
async function queued(id, state = 'waiting') {
  return eventually(
    async () => {
      const quota = (await view(id)).session.quota;
      return quota?.state === state ? quota : undefined;
    },
    `会话 ${id} 未进入额度状态 ${state}`,
    30_000,
  );
}
const cleared = (id) => eventually(async () => !(await view(id)).session.quota, `会话 ${id} 未退出额度队列`);
async function done(id, prompt) {
  await eventually(
    async () => {
      const current = await view(id);
      return (
        current.session.status === 'idle' &&
        !current.session.quota &&
        current.messages.some((m) => m.role === 'assistant' && m.text.includes(ready(prompt)))
      );
    },
    `会话 ${id} 未正常结束`,
    30_000,
  );
}
async function cancel(id) {
  await select(id);
  await status().getByRole('button', { name: '取消自动继续', exact: true }).click();
  await cleared(id);
  await status().waitFor({ state: 'hidden' });
}

try {
  await open();
  await act({ type: 'settings', patch: { desktop: { nextStepCard: false, nextSentence: false } } });
  await setPreference(true);
  const auto = await newChat('自动继续测试');
  const automatic = 'Q_QUOTA_AUTOMATIC';
  await send(auto, automatic, 6);
  const wait = await queued(auto);
  assert.ok(wait.resetAt > Date.now(), '真实 HTTP 429 恢复时间已失效');
  scenarios.set(automatic, 0);
  await status().getByText('模型额度 · 额度等待中', { exact: true }).waitFor();
  assert.match(await status().textContent(), /恢复时间.*剩余/);
  await chat().locator('.pi-message-error').first().waitFor({ state: 'hidden' });
  await shot('01-quota-waiting');
  const before = requests(automatic).length;
  await done(auto, automatic);
  assert.ok(requests(automatic).length > before, '没有发起恢复请求');
  const resumed = requests(automatic).at(-1);
  assert.ok(resumed.receivedAt >= wait.resetAt - 200, '恢复请求提前发起');
  assert.equal(userTexts(resumed.body).filter((text) => text === automatic).length, 1);
  assert.equal(
    (await view(auto)).messages.filter((m) => m.role === 'user' && m.text === automatic).length,
    1,
  );
  await status().waitFor({ state: 'hidden' });
  assert.equal(await chat().locator('.pi-message-error').count(), 0);
  await shot('02-quota-resumed');
  result.checks.push(
    '真实 HTTP 429、Retry-After 进入秒级倒计时，到期收到成功 SSE，模型上下文和 UI 的用户输入都仅一份',
  );

  const canceled = await newChat('取消继续测试');
  const cancelPrompt = 'Q_QUOTA_CANCELED';
  await send(canceled, cancelPrompt, 6);
  const cancelWait = await queued(canceled);
  scenarios.set(cancelPrompt, 0);
  await cancel(canceled);
  const cancelRequests = requests(cancelPrompt).length;
  await delay(Math.max(0, cancelWait.resetAt - Date.now()) + 1200);
  assert.equal(requests(cancelPrompt).length, cancelRequests, '取消后到期重新请求');
  assert.equal(await status().count(), 0);
  result.checks.push('取消按钮清除等待记录，到达恢复时间后未重新请求模型');

  const redirected = await newChat('发送新消息测试');
  const oldPrompt = 'Q_QUOTA_REPLACED';
  await send(redirected, oldPrompt, 90);
  await queued(redirected);
  scenarios.set(oldPrompt, 0);
  const newPrompt = 'Q_QUOTA_NEW_MESSAGE';
  await send(redirected, newPrompt, 0);
  await done(redirected, newPrompt);
  assert.equal((await view(redirected)).messages.filter((m) => m.role === 'user').length, 2);
  result.checks.push('等待期间实际从输入框发送新消息可退出旧等待并正常对话');

  const first = await newChat('重启待继续一');
  const firstPrompt = 'Q_QUOTA_RESTART_ONE';
  await send(first, firstPrompt, 90);
  const firstWait = await queued(first);
  scenarios.set(firstPrompt, 0);
  const second = await newChat('重启待继续二');
  const secondPrompt = 'Q_QUOTA_RESTART_TWO';
  await send(second, secondPrompt, 90);
  const secondWait = await queued(second);
  scenarios.set(secondPrompt, 0);
  assert.ok(firstWait.queuedAt <= secondWait.queuedAt, '入队时间不可倒序');
  const restartRequests = server.requests.length;
  await app.closeWindow();
  await open();
  const firstConfirm = await queued(first, 'confirm');
  const secondConfirm = await queued(second, 'confirm');
  assert.equal(firstConfirm.resetAt, firstWait.resetAt);
  assert.equal(secondConfirm.resetAt, secondWait.resetAt);
  assert.equal(server.requests.length, restartRequests, '重启后未经确认请求模型');
  await inbox().getByText('2 个会话待确认继续', { exact: true }).waitFor();
  await inbox().locator('.pi-quota-inbox-trigger').click();
  await inbox().getByRole('button', { name: '全部确认（2）', exact: true }).waitFor();
  await shot('03-quota-restart-confirmation');
  await inbox().locator('.pi-quota-inbox-trigger').press('Escape');
  assert.equal(await inbox().locator('.pi-quota-inbox-trigger').getAttribute('aria-expanded'), 'false');
  await inbox().locator('.pi-quota-inbox-trigger').click();
  await inbox().getByRole('button', { name: '全部确认（2）', exact: true }).click();
  await queued(first);
  await queued(second);
  assert.equal(server.requests.length, restartRequests, '确认后在恢复时间之前请求模型');
  await cancel(first);
  await cancel(second);
  result.checks.push(
    '关闭重启保留两个恢复时间，统一提示并可通过 Esc 收起；全部确认仅重新排队，恢复时间前无模型请求',
  );

  const disabling = await newChat('关闭额度自动继续');
  const disablingPrompt = 'Q_QUOTA_DISABLE_EXISTING';
  await send(disabling, disablingPrompt, 90);
  await queued(disabling);
  scenarios.set(disablingPrompt, 0);
  await setPreference(false);
  await cleared(disabling);
  const disabled = await newChat('偏好关闭后触发限额');
  const disabledPrompt = 'Q_QUOTA_DISABLED';
  await send(disabled, disabledPrompt, 6);
  await eventually(
    async () => {
      const session = (await view(disabled)).session;
      return !!requests(disabledPrompt).length && ['failed', 'interrupted'].includes(session.status);
    },
    '关闭偏好后的 429 未正常结束',
    30_000,
  );
  assert.equal((await view(disabled)).session.quota, undefined);
  await status().waitFor({ state: 'hidden' });
  await inbox().waitFor({ state: 'hidden' });
  const disabledRequests = requests(disabledPrompt).length;
  scenarios.set(disabledPrompt, 0);
  await delay(6200);
  assert.equal(requests(disabledPrompt).length, disabledRequests, '关闭自动继续后到期重新请求');
  await shot('04-quota-disabled');
  result.checks.push('通用设置关闭后清除既有等待，新的限额错误不再加入自动继续队列');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error instanceof Error ? error.stack : String(error));
  throw error;
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  result.requests = server.requests.map(({ receivedAt, body }) => ({ receivedAt, users: userTexts(body) }));
  result.errors.push(...server.errors, ...server.blocked.map((item) => JSON.stringify(item)));
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await app.close();
  await server.close();
}
