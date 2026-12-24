// Isolated Electron acceptance for the visible Pi compaction summary card (0.64.0).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  model,
  repo,
  textOf,
  toolNames,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable
  ? resolve(dirname(executable), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'compaction-visibility');
mkdirSync(out, { recursive: true });
const proof = { sourceSha256, checks: [], screenshots: [], errors: [], passed: false };

const SUMMARY = 'FRIEND_COMPACTION_VISIBILITY_SUMMARY_6481';
const probe = (body) => lastUser(body) === 'Reply with OK.';
const isSummary = (body) =>
  body.messages.some(
    (message) => message.role === 'system' && textOf(message).includes('context summarization assistant'),
  );
const summaryRequests = () => server.requests.filter(({ body }) => isSummary(body));
let holdSummary = null;

const server = await fixture(async (body) => {
  if (probe(body)) return 'OK';
  if (isSummary(body)) {
    assert.deepEqual(toolNames(body), [], '摘要请求不得获得执行工具');
    if (holdSummary) {
      const pending = holdSummary;
      holdSummary = null;
      pending.started.resolve();
      await pending.release.promise;
      return `## Goal\n${SUMMARY}`;
    }
    return `## Goal\n${SUMMARY}`;
  }
  const text = lastUser(body);
  if (text.includes('FIRST_COMPACTION_TURN')) return '第一轮回复。';
  if (text.includes('SECOND_COMPACTION_TURN')) return '第二轮回复。';
  if (text.includes('AFTER_COMPACTION')) return '压缩后回复。';
  if (text.includes('CANCEL_TURN')) return '取消测试回复。';
  if (text.includes('PLAIN_TURN')) return '未压缩回复。';
  return '未预期的验收输入';
});

let client;
let page;
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((value) => window.friendPi.view(value), id);
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const chat = () => page.locator('.pi-ordinary-chat').first();
const card = () => chat().locator('.pi-compaction-card');
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
}
async function activate(id) {
  await page.locator(`.pi-session-row[data-session-id="${id}"] > button`).first().click();
  await page.locator(`.pi-session-row[data-session-id="${id}"] button[aria-current="true"]`).waitFor();
  await eventually(
    async () => (await chat().getAttribute('data-visible-session')) === id,
    '未切换到会话 ' + id,
  );
  await input().waitFor();
}
async function newChat(title) {
  const created = await act({ type: 'new', title });
  assert.ok(created.id, '新建会话失败：' + title);
  await eventually(
    async () => (await snapshot()).sessions.some((session) => session.id === created.id),
    '新建会话未出现在 snapshot：' + title,
  );
  await activate(created.id);
  return created.id;
}
async function settle(id) {
  return eventually(
    async () => {
      const current = await view(id);
      if (current.session.status === 'failed') throw Error(current.session.error || '会话操作失败');
      return current.session.status === 'idle' && current;
    },
    '会话未恢复空闲',
    30000,
  );
}
async function send(id, text, answer) {
  await input().fill(text);
  await input().press('Enter');
  await eventually(
    async () =>
      (await view(id)).messages.some(
        (message) => message.role === 'assistant' && message.text === answer,
      ),
    '会话没有实际回复',
  );
  await settle(id);
}
async function expectCard(id) {
  const current = await eventually(
    async () => {
      const value = await view(id);
      return value.compaction && (await card().count()) === 1 && value;
    },
    '页面没有出现 .pi-compaction-card',
    30000,
  );
  return current;
}
try {
  client = await isolatedApp(server, executable);
  await launch();
  await act({
    type: 'settings',
    patch: { desktop: { nextSentence: false, nextStepCard: false, assistantEnabled: false } },
  });
  await act({
    type: 'model',
    op: 'testAndSave',
    model,
    baseUrl: server.origin + '/v1',
    provider: 'openai-compatible',
    api: 'openai-completions',
    apiKey: 'friend-pi-desktop-fixture-key',
    contextWindow: 16384,
    maxOutputTokens: 1024,
    unlockOnStart: true,
  });
  const profiles = (await snapshot()).settings.profiles;
  const small = profiles.find(
    (profile) => profile.id !== 'environment' && profile.contextWindow === 16384,
  );
  assert.ok(small && small.status === 'passed', '未创建 16K 上下文的测试配置');
  await act({ type: 'model', op: 'select', profileId: small.id });

  const id = await newChat('上下文压缩可见性');
  assert.equal((await view(id)).session.profileId, small.id, '新会话必须绑定测试配置');
  await send(id, 'FIRST_COMPACTION_TURN 第一轮', '第一轮回复。');
  assert.equal((await view(id)).compaction, undefined, '首轮不应出现压缩卡');
  await send(
    id,
    'SECOND_COMPACTION_TURN ' + 'threshold context '.repeat(6000),
    '第二轮回复。',
  );
  assert.equal((await view(id)).compaction, undefined, 'manual compaction 前不应出现压缩卡');
  await act({ type: 'compact', id });
  const threshold = await expectCard(id);
  assert.equal(threshold.compaction.reason, 'manual');
  assert.match(threshold.compaction.summary, new RegExp(SUMMARY));
  assert.equal(typeof threshold.compaction.at, 'number');
  assert.equal(await card().getAttribute('data-compaction-reason'), 'manual');
  assert.equal(await card().getAttribute('data-compaction-at'), String(threshold.compaction.at));
  proof.checks.push('manual compaction 后页面出现 .pi-compaction-card，View.compaction 含 summary/at/reason');

  assert.equal(await card().evaluate((element) => element.open), false, '压缩卡默认必须折叠');
  assert.equal(await card().locator('.pi-compaction-summary').isVisible(), false);
  const header = await card().locator('summary').textContent();
  assert.match(header ?? '', /上下文已压缩/);
  assert.match(header ?? '', /手动压缩/);
  assert.match(header ?? '', /展开摘要/);
  assert.equal(await card().locator('time').getAttribute('datetime'), new Date(threshold.compaction.at).toISOString());
  assert.ok(await card().locator('time').isVisible(), '压缩卡必须显示时间');

  await card().locator('summary').click();
  await eventually(async () => card().evaluate((element) => element.open), '点击 summary 未展开压缩卡');
  await card().locator('.pi-compaction-summary').waitFor({ state: 'visible' });
  assert.equal(await card().locator('.pi-compaction-summary').textContent(), threshold.compaction.summary);
  assert.equal(
    (await card().locator('.pi-compaction-summary').textContent())?.includes('[Friend 工具]'),
    false,
  );
  await shot('01-expanded-compaction');
  proof.checks.push('默认折叠，点击 summary 展开显示摘要、原因和时间');

  await send(id, 'AFTER_COMPACTION 下一轮', '压缩后回复。');
  const afterBody = server.requests.findLast(({ body }) => lastUser(body).includes('AFTER_COMPACTION'));
  assert.ok(afterBody, '没有收到压缩后的下一轮请求');
  const afterText = JSON.stringify(afterBody.body);
  assert.match(afterText, new RegExp(SUMMARY), '下一请求仍应收到 Pi 摘要');
  for (const forbidden of [
    'forest-compaction',
    'pi-compaction-card',
    '上下文已自动压缩',
    '上下文已压缩',
    '展开摘要',
    '接近上下文上限',
    '上下文溢出恢复',
  ]) {
    assert.equal(afterText.includes(forbidden), false, '下一请求泄漏了 ' + forbidden);
  }
  const systemText = afterBody.body.messages
    .filter((message) => message.role === 'system')
    .map(textOf)
    .join('\n');
  assert.equal(systemText.includes(SUMMARY), false, '摘要卡片文字不得进入 system');
  proof.checks.push('下一请求 messages/system 不含卡片文字或 forest-compaction marker，摘要仍由 Pi 正常提供');

  const plainId = await newChat('无压缩会话');
  await send(plainId, 'PLAIN_TURN 短消息', '未压缩回复。');
  assert.equal((await view(plainId)).compaction, undefined);
  assert.equal(await card().count(), 0, '未压缩会话不应出现压缩卡');
  proof.checks.push('无压缩会话没有压缩卡');
  await activate(id);

  await client.closeWindow();
  await launch();
  await activate(id);
  const reopened = await expectCard(id);
  assert.equal(reopened.compaction.reason, 'manual');
  assert.equal(await card().evaluate((element) => element.open), false);
  await card().locator('summary').click();
  await card().locator('.pi-compaction-summary').waitFor({ state: 'visible' });
  assert.equal(await card().locator('.pi-compaction-summary').textContent(), reopened.compaction.summary);
  await activate(plainId);
  assert.equal(await card().count(), 0, '重启后无压缩会话仍不应出现压缩卡');
  proof.checks.push('重启并重新打开会话后仍有可展开的压缩卡，无压缩会话仍无卡');

  const cancelId = await newChat('取消压缩');
  await send(cancelId, 'CANCEL_TURN_A ' + 'cancel context '.repeat(1500), '取消测试回复。');
  await send(cancelId, 'CANCEL_TURN_B ' + 'cancel context '.repeat(1500), '取消测试回复。');
  assert.equal((await view(cancelId)).compaction, undefined);
  holdSummary = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const pending = holdSummary;
  const summaryCount = summaryRequests().length;
  await act({ type: 'compact', id: cancelId });
  await pending.started.promise;
  await eventually(async () => summaryRequests().length > summaryCount, '压缩未请求摘要', 30000);
  await page.getByRole('button', { name: '终止当前执行', exact: true }).click();
  await eventually(
    async () => !['running', 'starting'].includes((await view(cancelId)).session.status),
    '取消压缩后会话仍在运行',
    30000,
  );
  pending.release.resolve();
  assert.equal((await view(cancelId)).compaction, undefined, '取消压缩后不应出现压缩卡');
  assert.equal(await card().count(), 0, '取消压缩后页面不应出现压缩卡');
  await shot('02-cancelled');
  proof.checks.push('取消压缩后不出现压缩卡');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  holdSummary?.release.resolve();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  await server.close();
}
