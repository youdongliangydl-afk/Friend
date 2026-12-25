// Isolated Electron acceptance for retrying the last failed Pi reply in a new branch.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  userTexts,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'retry');
mkdirSync(out, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, checks: [], errors: [], screenshots: [] };
const check = (text) => proof.checks.push(text);
const QUESTION = '请回复重试验收结果。';
const ANSWER = '重试成功';
const FAILED_REQUESTS = 3; // 首次请求加两次自动重试
const STOP_QUESTION = '自动重试等待时停止。';
const TOOL_QUESTION = '先读取文件再失败。';

const counts = new Map();
const countOf = (prompt) => {
  const count = (counts.get(prompt) ?? 0) + 1;
  counts.set(prompt, count);
  return count;
};
const success = deferred();
const server = await fixture((body) => {
  const prompt = lastUser(body);
  const count = countOf(prompt);
  if (prompt === QUESTION) {
    if (count <= FAILED_REQUESTS) return { httpError: 500, message: 'fixture 模拟失败' };
    return { hold: success.promise, content: ANSWER };
  }
  if (prompt === STOP_QUESTION) return { httpError: 500, message: 'fixture 模拟自动重试失败' };
  if (prompt === TOOL_QUESTION) {
    if (body.messages.at(-1)?.role !== 'tool')
      return tool('read', { path: 'fixture.txt' }, 'retry_tool_read');
    if (count <= 4) return { httpError: 500, message: 'fixture 模拟工具后失败' };
    return '工具后不应成功';
  }
  return '未预期的验收输入';
});
const client = await isolatedApp(server, executable);
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const requestsFor = (prompt) =>
  server.requests.filter((record) => lastUser(record.body) === prompt);
const failedMessage = () => chat().locator('.pi-message-assistant.is-error');
const retryButton = () =>
  chat().locator('.pi-message-retry').getByRole('button', { name: '重试', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
async function activate(id) {
  await page.locator(`.pi-session-row[data-session-id="${id}"] > button`).first().click();
  await page
    .locator(`.pi-session-row[data-session-id="${id}"] button[aria-current="true"]`)
    .waitFor();
  await eventually(
    async () =>
      (await page.locator('.pi-ordinary-chat').first().getAttribute('data-visible-session')) === id,
    '未切换到会话 ' + id,
  );
  await composer().waitFor();
}
async function create(title) {
  const created = await act({ type: 'new', title });
  assert.ok(created.id, '新建会话失败：' + title);
  await eventually(
    async () => (await snapshot()).sessions.some((session) => session.id === created.id),
    '新建会话未出现在 snapshot：' + title,
  );
  await activate(created.id);
  return created.id;
}

try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await composer().waitFor();
  const source = await eventually(
    async () => (await snapshot()).sessions.find((session) => session.kind === 'chat'),
    '未找到初始会话',
  );
  await composer().fill(QUESTION);
  await composer().press('Enter');

  // The initial request plus Pi's two automatic retries all fail before the UI shows the retry action.
  await failedMessage().waitFor({ timeout: 45_000 });
  await eventually(
    async () =>
      (await snapshot()).sessions.find((session) => session.id === source.id)?.status === 'failed',
    '自动重试后原会话未进入失败状态',
    45_000,
  );
  assert.equal(server.requests.length, FAILED_REQUESTS, '应先耗尽首次请求与两次自动重试');
  assert.match(await failedMessage().innerText(), /回复失败/);
  assert.equal(await failedMessage().locator('.pi-message-retry').count(), 1, '失败回复应有重试按钮');
  assert.equal(await retryButton().count(), 1, '应恰有一个失败消息的重试按钮');
  assert.equal(await chat().locator('.pi-message-retry').count(), 1, '只有失败回复显示重试按钮');
  assert.equal(await chat().locator('.pi-message-user').count(), 1, '重试前应只有一条用户消息');
  const failedUser = await chat().locator('.pi-message-user .pi-message-body').innerText();
  assert.equal(failedUser.trim(), QUESTION);
  const before = await view(source.id);
  assert.equal(before.messages.filter((message) => message.role === 'user').length, 1);
  assert.equal(before.messages.findLast((message) => message.role === 'user')?.text, QUESTION);
  assert.equal(before.messages.at(-1)?.role, 'assistant');
  assert.equal(before.messages.at(-1)?.error, true);
  assert.equal(before.session.status, 'failed');
  check('初始请求与两次自动重试均失败后展示可重试的失败回复，且只有一条用户消息');
  await shot('01-failed');

  const originalPrompt = lastUser(server.requests[0].body);
  await retryButton().click();
  const branch = await eventually(
    async () =>
      (await snapshot()).sessions.find(
        (session) => session.id !== source.id && session.title.startsWith('重试 · '),
      ),
    '点击重试后未出现「重试 ·」分支',
    30_000,
  );
  await eventually(
    async () =>
      (await page.locator('.pi-session-row.is-active').getAttribute('data-session-id')) === branch.id,
    '重试后页面未自动切换到新分支',
  );
  await eventually(
    () => server.requests.length >= FAILED_REQUESTS + 1,
    '点击重试后未发出新的模型请求',
    30_000,
  );
  const retried = server.requests[FAILED_REQUESTS];
  assert.equal(lastUser(retried.body), originalPrompt, '重试请求应使用与原始输入一致的用户文本');
  assert.equal(lastUser(retried.body), QUESTION);
  const projected = userTexts(retried.body);
  // A retry that crosses the hour includes Pi's non-displayed local time context.
  if (projected.length === 2) {
    const prefix = '本次输入的本地时间 ';
    const time = projected.shift();
    const date = new Date(time.slice(prefix.length));
    assert.ok(Number.isFinite(date.getTime()));
    assert.equal(time, prefix + date.toString());
  }
  assert.deepEqual(projected, [QUESTION], '重试分支只应携带这一条用户输入');
  assert.equal(branch.parentId, source.id, '重试分支应挂载在原会话下');
  check('点击重试创建「重试 ·」新分支并自动切换，以相同用户文本发送下一次请求');

  // The successful reply is held so the in-progress branch can be inspected.
  await eventually(
    async () =>
      (await page.locator('.pi-ordinary-chat').first().getAttribute('data-visible-session')) ===
      branch.id,
    '重试后主聊天区未显示新分支',
  );
  await eventually(
    async () => ['starting', 'running'].includes((await view(branch.id)).session.status),
    '重试分支未进入运行状态',
  );
  await chat().locator('.pi-message-user').first().waitFor();
  assert.equal(await chat().locator('.pi-message-retry').count(), 0, '重试进行中不应显示重试按钮');
  await shot('02-retrying');
  success.resolve();

  await eventually(
    async () => {
      const result = await view(branch.id);
      return (
        result.session.status === 'idle' &&
        result.messages.some((message) => message.role === 'assistant' && message.text === ANSWER)
      );
    },
    '重试分支未返回成功回复',
    45_000,
  );
  await chat().getByText(ANSWER, { exact: true }).waitFor();

  await eventually(
    async () => (await snapshot()).sessions.find((session) => session.id === branch.id)?.status === 'idle',
    '重试成功后新分支未就绪',
  );
  assert.equal(server.requests.length, FAILED_REQUESTS + 1, '成功重试后不应再发出模型请求');
  const after = await view(branch.id);
  const usersAfter = after.messages.filter((message) => message.role === 'user');
  assert.equal(usersAfter.length, 1, '重试后用户消息数量仍应为 1');
  assert.equal(usersAfter[0].text, QUESTION, '重试后用户消息内容应与原输入一致');
  assert.equal(after.messages.some((message) => message.error), false, '重试分支不应保留失败消息');
  assert.equal(after.messages.at(-1)?.role, 'assistant');
  assert.equal(after.messages.at(-1)?.text, ANSWER);
  assert.equal(after.session.title, '重试 · ' + before.session.title);
  assert.equal(await chat().locator('.pi-message-assistant.is-error').count(), 0, '失败提示应消失');
  assert.equal(await chat().locator('.pi-message-retry').count(), 0, '成功回复不应有重试按钮');
  assert.equal(await chat().getByText(ANSWER, { exact: true }).count(), 1);
  assert.equal(await chat().locator('.pi-message-user').count(), 1);
  assert.equal(
    (await chat().locator('.pi-message-user .pi-message-body').innerText()).trim(),
    QUESTION,
  );
  check('重试成功后新分支只保留原用户消息与「重试成功」，失败提示和重试按钮消失');

  const original = await view(source.id);
  assert.ok(
    (await snapshot()).sessions.some((session) => session.id === source.id),
    '原失败会话应保留',
  );
  assert.equal(original.session.status, 'failed', '原会话应保持失败状态');
  assert.equal(original.messages.findLast((message) => message.role === 'user')?.text, QUESTION);
  assert.equal(original.messages.at(-1)?.error, true, '原会话仍保留失败回复');
  check('原失败会话仍然保留，重试只写入新分支');
  await shot('03-success');

  // Negative 1: stopping while Pi is waiting to auto-retry must not offer a retry button.
  const stopSession = await create('停止自动重试');
  await composer().fill(STOP_QUESTION);
  await composer().press('Enter');
  const retrying = await eventually(
    async () => {
      const session = (await snapshot()).sessions.find((item) => item.id === stopSession);
      return session?.status === 'running' && /正在重试/.test(session.error ?? '') ? session : null;
    },
    '未等到自动重试等待提示',
    30_000,
  );
  assert.match(retrying.error, /正在重试 1\/2/);
  assert.equal(requestsFor(STOP_QUESTION).length, 1);
  await act({ type: 'stop', id: stopSession });
  await eventually(
    async () => ['interrupted', 'failed'].includes((await view(stopSession)).session.status),
    '停止自动重试后会话未结束',
    30_000,
  );
  const stopped = await view(stopSession);
  assert.equal(stopped.session.status, 'interrupted', '停止自动重试应停在 interrupted');
  assert.equal(stopped.session.quota, undefined);
  assert.equal(requestsFor(STOP_QUESTION).length, 1, '停止后不应再发出自动重试请求');
  assert.equal(stopped.messages.at(-1)?.error, true, '停止后仍应保留失败回复提示');
  await chat().locator('.pi-message-error').filter({ hasText: '回复失败' }).waitFor();
  assert.equal(await chat().locator('.pi-message-retry').count(), 0, '停止后不应显示重试按钮');
  assert.equal(await chat().getByRole('button', { name: '重试', exact: true }).count(), 0);
  const stopUser = stopped.messages.findLast((message) => message.role === 'user');
  assert.ok(stopUser, '停止的会话应保留用户消息');
  const sessionsBeforeStopRetry = (await snapshot()).sessions.length;
  await assert.rejects(
    act({ type: 'retry', id: stopSession, messageId: stopUser.id }),
    /只有停在失败状态/,
  );
  assert.equal((await snapshot()).sessions.length, sessionsBeforeStopRetry, '停止后不应创建重试分支');
  check('自动重试等待中停止后会话停在 interrupted，显示失败提示但无重试按钮，host 也拒绝 retry');
  await shot('04-stop-during-retry');

  // Negative 2: a successful tool receipt in this turn means retry would repeat side effects.
  const toolSession = await create('工具后失败');
  const toolWorkspace = (await snapshot()).sessions.find((item) => item.id === toolSession).workspace;
  writeFileSync(join(toolWorkspace, 'fixture.txt'), 'Friend 独立工作区 fixture: ALDER_6281\n');
  await composer().fill(TOOL_QUESTION);
  await composer().press('Enter');
  await eventually(
    async () =>
      (await snapshot()).sessions.find((item) => item.id === toolSession)?.status === 'failed',
    '工具后的自动重试未耗尽',
    45_000,
  );
  const toolView = await view(toolSession);
  const toolUserIndex = toolView.messages.findLastIndex((message) => message.role === 'user');
  assert.ok(toolUserIndex >= 0);
  const toolReceipt = toolView.messages
    .slice(toolUserIndex + 1)
    .find((message) => message.role === 'tool' && message.tool === 'read');
  assert.ok(toolReceipt, '最后一次请求前应有 read 工具回执');
  assert.equal(toolReceipt.error, false, '工具回执必须成功');
  assert.match(toolReceipt.text, /ALDER_6281/);
  assert.equal(toolView.messages.at(-1)?.error, true, '工具后的失败回复仍带错误标记');
  assert.equal(requestsFor(TOOL_QUESTION).length, 4, '应为 1 次 tool 调用加 3 次失败请求');
  await chat().locator('.pi-message-assistant.is-error').waitFor();
  assert.equal(await chat().locator('.pi-message-retry').count(), 0, '成功 tool 回执后不应显示重试按钮');
  assert.equal(await chat().getByRole('button', { name: '重试', exact: true }).count(), 0);
  assert.ok(
    (await chat().getByRole('button', { name: '编辑', exact: true }).count()) > 0,
    '此失败轮仍应可编辑，重试按钮仅因工具回执而隐藏',
  );
  const toolUser = toolView.messages[toolUserIndex];
  const sessionsBeforeToolRetry = (await snapshot()).sessions.length;
  await assert.rejects(
    act({ type: 'retry', id: toolSession, messageId: toolUser.id }),
    /已经执行过工具/,
  );
  assert.equal((await snapshot()).sessions.length, sessionsBeforeToolRetry, '工具后 retry 不应创建分支');
  check('最后一次请求前已有成功 tool 回执时，失败回复不显示重试按钮，host 也拒绝 retry');
  await shot('05-tools-then-failure');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS failed reply retry and negative retry gates (stop during auto retry, successful tool receipt)',
  );
} catch (error) {
  proof.errors.push(error instanceof Error ? error.stack || error.message : String(error));
  if (page) await shot('failure').catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  success.resolve();
  proof.modelErrors = server.errors;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
