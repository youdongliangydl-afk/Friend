#!/usr/bin/env node
// Real wall-clock desktop schedules: hide the window, then exit and recover a different missed run.
// Usage: node test/pi-background.mjs [absolute packaged executable path]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, model, repo, userTexts } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
if (process.argv.length > 3) throw new Error('用法：node test/pi-background.mjs [App 可执行文件绝对路径]');
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright/pi-background')),
  'background-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid,
);
mkdirSync(output, { recursive: true });
const sample = {
  hiddenSeed: 'PI-BACKGROUND-HIDDEN-SEED 普通会话原始背景 A。',
  hiddenRun: 'PI-BACKGROUND-HIDDEN-RUN 单次定时，关窗后仍执行。',
  missedSeed: 'PI-BACKGROUND-MISSED-SEED 普通会话原始背景 B。',
  missedRun: 'PI-BACKGROUND-MISSED-RUN 单次定时，退出错过后补跑。',
};
const answer = {
  hiddenSeed: '普通会话 A 原始对话已保存。',
  hiddenRun: '关窗状态下定时会话已实际运行。',
  missedSeed: '普通会话 B 原始对话已保存。',
  missedRun: '退出错过的单次定时已实际补跑。',
};
const outcome = {
  started: new Date().toISOString(),
  executable: executable ?? 'dist-pi/main.cjs',
  output,
  steps: [],
  timing: {},
};
const rendererErrors = [];
let endpoint, harness, app, page;
let stepName = '启动';
let A, B;
let dueA, dueB;

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function captureBuild() {
  const dir = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
  const manifestPath = join(dir, 'build-info.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const hashes = Object.fromEntries(
    Object.keys(manifest.files).map((name) => [name, sha256(join(dir, name))]),
  );
  assert.deepEqual(hashes, manifest.files);
  return {
    directory: dir,
    manifestSha256: sha256(manifestPath),
    hashes,
    ...(executable && { executableSha256: sha256(executable) }),
  };
}
function reply(body) {
  const latest = lastUser(body);
  const key = Object.keys(sample).find((name) => latest.includes(sample[name]));
  assert.ok(key, '意外模型请求：' + latest);
  if (key === 'hiddenRun') {
    assert.ok(userTexts(body).includes(sample.hiddenSeed), '隐藏窗口后定时须继续原会话');
    assert.ok(!userTexts(body).includes(sample.missedSeed));
  }
  if (key === 'missedRun') {
    assert.ok(userTexts(body).includes(sample.missedSeed), '重启补跑须继续原会话');
    assert.ok(!userTexts(body).includes(sample.hiddenSeed));
  }
  return answer[key];
}
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const schedule = async (id) => (await snapshot()).chatSchedules.find((item) => item.sessionId === id);
const dialog = () => page.getByRole('dialog', { name: '会话定时任务', exact: true });
const row = (id) => page.locator(`[data-session-id="${id}"]`);
const requestMatches = (text) => endpoint.requests.filter((record) => lastUser(record.body).includes(text));
function localInput(at) {
  const date = new Date(at);
  const two = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}
async function assertScheduleFit() {
  const width = await dialog()
    .locator('.pi-chat-schedule-body')
    .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
  assert.ok(width.scroll <= width.client + 1, '日程弹窗横向溢出：' + JSON.stringify(width));
}
async function capture(name) {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
}
async function step(name, fn) {
  stepName = name;
  const start = Date.now();
  console.log(`RUN  ${name}`);
  try {
    await fn();
    outcome.steps.push({ name, status: 'PASS', durationMs: Date.now() - start });
    console.log(`PASS ${name}`);
  } catch (error) {
    outcome.steps.push({
      name,
      status: 'FAIL',
      durationMs: Date.now() - start,
      error: String(error?.stack ?? error),
    });
    throw error;
  }
}
async function openApp() {
  assert.deepEqual(captureBuild(), outcome.build, '候选构建变化');
  ({ app, page } = await harness.launch());
  page.on('pageerror', (error) => rendererErrors.push(error.message));
  await button('新建会话').waitFor();
  await input().waitFor();
  assert.ok((await snapshot()).settings.profiles.some((item) => item.active && item.model === model));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1360, 850));
  await page.emulateMedia({ colorScheme: 'light' });
}
async function newConversation(prompt, expected) {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat' && !before.has(item.id)),
    '未创建普通会话',
  );
  await row(session.id).locator('button[aria-current="true"]').waitFor();
  await input().fill(prompt);
  await button('发送').click();
  await page.locator('.pi-message-assistant').filter({ hasText: expected }).waitFor();
  await eventually(async () => (await view(session.id)).session.status === 'idle', '首轮未结束');
  return session;
}
async function chooseSession(id) {
  await row(id).locator('button').first().click();
  await row(id).locator('button[aria-current="true"]').waitFor();
}
async function setSchedule(id, prompt, at) {
  await chooseSession(id);
  await page.locator('.pi-session-row.is-active > button').first().click({ button: 'right' });
  await page.locator('.pi-row-popover').getByRole('button', { name: '设置定时任务', exact: true }).click();
  await dialog().getByLabel('发送内容').fill(prompt);
  await dialog().getByRole('button', { name: '仅一次', exact: true }).click();
  await dialog().getByLabel('执行日期和时间').fill(localInput(at));
  await dialog().getByRole('button', { name: '启用日程', exact: true }).click();
  const saved = await eventually(async () => {
    const item = await schedule(id);
    return item?.enabled && item;
  }, '单次计划未保存');
  assert.deepEqual(saved.config, { prompt, rule: { kind: 'once', at } });
  assert.equal(saved.next, at);
  await assertScheduleFit();
  await capture(`schedule-${id.slice(0, 8)}-saved`);
  await dialog().getByRole('button', { name: '完成', exact: true }).click();
}
async function showSchedule(id) {
  await chooseSession(id);
  await page.locator('.pi-session-row.is-active > button').first().click({ button: 'right' });
  await page.locator('.pi-row-popover').getByRole('button', { name: '设置定时任务', exact: true }).click();
  await dialog().waitFor();
}
async function waitRun(id, timeout = 25_000) {
  return eventually(
    async () => {
      const item = await schedule(id);
      return item?.runs.find((run) => run.status === 'success');
    },
    '缺少定时执行成功记录',
    timeout,
  );
}
async function openHiddenWindow() {
  await app.evaluate(({ app }) => app.emit('activate'));
  await eventually(
    async () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.isVisible())),
    '重新激活窗口失败',
  );
}

try {
  outcome.build = captureBuild();
  outcome.tests = {
    background: sha256(join(repo, 'test/pi-background.mjs')),
    fixture: sha256(join(repo, 'test/pi-desktop-fixture.mjs')),
  };
  endpoint = await fixture(reply);
  harness = await isolatedApp(endpoint, executable);
  await step('01 建立两个独立普通会话和真实短时单次定时', async () => {
    await openApp();
    A = await newConversation(sample.hiddenSeed, answer.hiddenSeed);
    B = await newConversation(sample.missedSeed, answer.missedSeed);
    assert.notEqual(A.workspace, B.workspace);
    const nextMinute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    // Both controls save minute-resolution timestamps. Leave sufficient time to close the first window.
    dueA = nextMinute - Date.now() >= 15_000 ? nextMinute : nextMinute + 60_000;
    dueB = dueA + 60_000;
    await setSchedule(A.id, sample.hiddenRun, dueA);
    await setSchedule(B.id, sample.missedRun, dueB);
    outcome.timing.dueA = dueA;
    outcome.timing.dueB = dueB;
    assert.ok(Date.now() < dueA - 5_000, '关窗以前必须保留触发时间');
    assert.equal(endpoint.requests.length, 2, '未来定时保存后不能立即入模');
  });
  await step('02 实际关闭原生窗口，进程保留并按计划唤醒原会话', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await eventually(
      async () =>
        app.evaluate(
          ({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().length === 1 && !BrowserWindow.getAllWindows()[0].isVisible(),
        ),
      '原生关窗应隐藏并保留应用',
    );
    outcome.timing.windowClosedAt = Date.now();
    const first = await endpoint.waitFor(
      (body) => lastUser(body).includes(sample.hiddenRun),
      '关窗后到点未触发实际 SSE',
      Math.max(15_000, dueA - Date.now() + 20_000),
    );
    assert.ok(first.receivedAt >= dueA && first.receivedAt <= dueA + 20_000, '真实定时触发时间不符合排期');
    assert.ok(
      await app.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isVisible()),
      '执行后台任务时桌面窗口仍隐藏',
    );
    outcome.timing.hiddenRequestAt = first.receivedAt;
    const run = await waitRun(A.id);
    assert.ok(run.id && run.at >= dueA - 1_000);
    assert.equal(requestMatches(sample.hiddenRun).length, 1, '同一计划只能触发一次');
    assert.ok(
      (await view(A.id)).messages.some(
        (message) => message.role === 'assistant' && message.text.includes(answer.hiddenRun),
      ),
    );
    assert.equal(requestMatches(sample.missedRun).length, 0);
    outcome.hiddenRun = run;
    await openHiddenWindow();
    await showSchedule(A.id);
    await dialog()
      .getByRole('button', { name: /运行历史/ })
      .click();
    await dialog().getByText('已结束', { exact: true }).last().waitFor();
    await assertScheduleFit();
    await capture('02-hidden-run-history');
    await dialog().getByRole('button', { name: '完成', exact: true }).click();
  });
  await step('03 在第二个计划触发前退出整个应用并等待真实错过', async () => {
    assert.ok(Date.now() < dueB - 10_000, '退出应发生在第二次计划触发前');
    await harness.closeWindow();
    outcome.timing.quitAt = Date.now();
    assert.ok(outcome.timing.quitAt < dueB);
    // Do not modify the system clock or persisted schedule. Wait until the real scheduled minute has passed.
    await eventually(
      () => Date.now() >= dueB + 2_000,
      '等待错过时间失败',
      Math.max(10_000, dueB - Date.now() + 10_000),
    );
    assert.equal(requestMatches(sample.missedRun).length, 0, '应用完全退出期间不得伪造执行');
    outcome.timing.relaunchAfter = Date.now();
  });
  await step('04 同配置重启，错过记录可见并通过 UI 补跑原会话', async () => {
    await openApp();
    const missed = await eventually(async () => {
      const item = await schedule(B.id);
      return item?.missedCount === 1 && item.runs.some((run) => run.status === 'missed') && item;
    }, '重开后缺少真实错过记录');
    assert.equal(missed.missed, dueB);
    assert.equal(requestMatches(sample.missedRun).length, 0, '重启不可擅自补跑');
    outcome.missedRecord = missed.runs.find((run) => run.status === 'missed');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(740, 620));
    await page.waitForFunction(() => Math.abs(innerWidth - 740) <= 1 && Math.abs(innerHeight - 620) <= 1);
    await showSchedule(B.id);
    const catchUp = dialog().getByRole('button', { name: '补跑一次', exact: true });
    await catchUp.waitFor();
    const modalBounds = await dialog().boundingBox();
    const actionBounds = await catchUp.boundingBox();
    assert.ok(
      modalBounds &&
        actionBounds &&
        actionBounds.x >= modalBounds.x &&
        actionBounds.x + actionBounds.width <= modalBounds.x + modalBounds.width + 1,
      '窄窗补跑按钮横向越界',
    );
    await dialog()
      .getByRole('button', { name: /运行历史/ })
      .click();
    await dialog().getByText('已错过', { exact: true }).waitFor();
    await assertScheduleFit();
    await capture('03-missed-on-restart');
    await dialog().getByRole('button', { name: '补跑一次', exact: true }).click();
    const retry = await endpoint.waitFor(
      (body) => lastUser(body).includes(sample.missedRun),
      '补跑没有实际调用模型',
    );
    const run = await waitRun(B.id);
    assert.ok(run.id && run.id !== outcome.missedRecord.id, '补跑生成独立执行记录');
    const state = await schedule(B.id);
    assert.equal(state.missedCount, 0, '补跑成功后处理原错过记录');
    assert.ok(
      state.runs.some(
        (item) =>
          item.status === 'missed' && item.id === outcome.missedRecord.id && item.summary.includes('已补跑'),
      ),
    );
    assert.equal(requestMatches(sample.missedRun).length, 1, '补跑一次不得重复执行');
    assert.ok(
      (await view(B.id)).messages.some(
        (message) => message.role === 'assistant' && message.text.includes(answer.missedRun),
      ),
    );
    outcome.timing.catchUpRequestAt = retry.receivedAt;
    outcome.catchUpRun = run;
    await assertScheduleFit();
    await capture('04-catchup-success-history');
    await dialog().getByRole('button', { name: '完成', exact: true }).click();
    await page.locator('.pi-message-assistant').filter({ hasText: answer.missedRun }).waitFor();
    await capture('05-catchup-original-conversation');
  });
  assert.deepEqual(captureBuild(), outcome.build);
  assert.equal(endpoint.requests.length, 4);
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(rendererErrors, []);
  outcome.status = 'PASS';
} catch (error) {
  outcome.status = 'FAIL';
  outcome.failedStep = stepName;
  outcome.error = String(error?.stack ?? error);
  if (page && !page.isClosed()) {
    await capture('failure').catch(() => {});
    outcome.visible = await page
      .locator('body')
      .innerText()
      .catch(() => '');
    outcome.snapshot = await snapshot().catch(() => undefined);
  }
  console.error(`FAIL ${stepName}\n${outcome.error}`);
  process.exitCode = 1;
} finally {
  try {
    await harness?.close();
  } catch (error) {
    outcome.cleanupError = String(error);
    process.exitCode = 1;
  }
  await endpoint?.close();
  outcome.finished = new Date().toISOString();
  outcome.requestCount = endpoint?.requests.length ?? 0;
  outcome.fixtureErrors = endpoint?.errors ?? [];
  outcome.blocked = endpoint?.blocked ?? [];
  outcome.rendererErrors = rendererErrors;
  outcome.profileIsolation = harness && {
    root: harness.root,
    data: harness.data,
    retained: process.env.FRIEND_PI_TEST_KEEP_PROFILE === '1',
  };
  writeFileSync(join(output, 'statistics.json'), JSON.stringify(outcome, null, 2) + '\n');
  writeFileSync(join(output, 'requests.json'), JSON.stringify(endpoint?.requests ?? [], null, 2) + '\n');
  console.log(`后台定时验收证据目录：${output}`);
}
