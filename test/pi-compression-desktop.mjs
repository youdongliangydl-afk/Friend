// Isolated Electron acceptance for native Pi compaction with an independently selected model.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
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

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'compression');
mkdirSync(out, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(buildInfo)).sourceSha256,
  checks: [],
  screenshots: [],
  passed: false,
  errors: [],
  evidence: [],
};

const compactModel = 'Friend-Compact';
const autoSummary = 'FRIEND_AUTO_NATIVE_SUMMARY_2194';
const compactSummary = 'FRIEND_INDEPENDENT_NATIVE_SUMMARY_7831';
const summaryText = (body) => body.messages.map(textOf).join('\n');
const isSummary = (body) =>
  body.messages.some(
    (message) => message.role === 'system' && textOf(message).includes('context summarization assistant'),
  );
const summaryRequests = (endpoint) => endpoint.requests.filter(({ body }) => isSummary(body));
const probe = (body) => lastUser(body) === 'Reply with OK.';
const reply = (text) => `主模型已处理 ${text.split(' ')[0]}。`;
const normal = await fixture((body) => {
  if (probe(body)) return 'OK';
  if (isSummary(body)) {
    assert.deepEqual(toolNames(body), []);
    return `## Goal\n${autoSummary}`;
  }
  return reply(lastUser(body));
});
const compact = await fixture((body) => {
  assert.deepEqual(toolNames(body), [], '独立压缩模型不能获得执行工具');
  if (probe(body)) return 'OK';
  assert.ok(isSummary(body), '独立压缩模型只接受 Pi 摘要请求');
  assert.match(summaryText(body), /INDEPENDENT_(BEGIN|RECENT)/, '摘要请求必须包含待压缩的会话消息');
  return `## Goal\n${compactSummary}`;
}, compactModel);

let client;
let page;
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((value) => window.friendPi.view(value), id);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const select = () => page.getByRole('combobox', { name: '压缩模型', exact: true });
const transcript = (value) => value.messages.map(({ id, role, text }) => ({ id, role, text }));
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
}
async function openSettings() {
  await page.locator('.cu-ring:visible').click();
  const details = page.getByRole('dialog', { name: '上下文详情', exact: true });
  await details.getByRole('button', { name: '压缩设置', exact: true }).click();
  await details.waitFor({ state: 'hidden' });
  await select().waitFor();
}
async function chooseCompression(id) {
  await select().selectOption(id);
  if (id) await button('确认更换').click();
  await eventually(
    async () => (await snapshot()).settings.desktop?.compressionProfileId === id,
    '压缩模型偏好未保存',
  );
  await eventually(
    async () => (await select().inputValue()) === id && (await select().isEnabled()),
    '压缩模型未回显',
  );
}

async function newChat(profileId) {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat' && !before.has(item.id)),
    '普通会话未创建',
  );
  assert.equal(session.profileId, profileId, '普通会话必须绑定主模型');
  await page.locator(`[data-session-id="${session.id}"]`).locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
  return session.id;
}
async function settled(id) {
  return eventually(
    async () => {
      const current = await view(id);
      if (current.session.status === 'failed') throw new Error(current.session.error || '会话操作失败');
      return current.session.status === 'idle' && current;
    },
    '普通会话未恢复空闲',
    30000,
  );
}
async function send(id, text) {
  await input().fill(text);
  await input().press('Enter');
  const request = await normal.waitFor((body) => lastUser(body) === text, '主模型没有收到普通会话消息');
  await eventually(
    async () =>
      (await view(id)).messages.some(
        (message) => message.role === 'assistant' && message.text === reply(text),
      ),
    '普通会话没有实际回复',
  );
  await settled(id);
  return request.body;
}
function nativeEntries(id) {
  const dir = join(client.data, 'pi-sessions', id);
  const files = readdirSync(dir, { recursive: true }).filter((filename) => filename.endsWith('.jsonl'));
  assert.equal(files.length, 1, '手动压缩应使用原始 Pi 会话文件');
  return readFileSync(join(dir, files[0]), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function compressConversation({ profileId, prefix, endpoint, summary, screenshot }) {
  const id = await newChat(profileId);
  // Same load used by test/pi-engine.test.ts's manual compaction regression.
  // 16,384 context / 1,024 output keeps approximately 5,120 recent tokens.
  const original = `${prefix}_BEGIN` + ' long'.repeat(4200);
  const recent = `${prefix}_RECENT` + ' long'.repeat(4200);
  await send(id, original);
  await send(id, recent);
  const before = transcript(await settled(id));
  assert.equal(before.filter(({ role }) => role === 'user').length, 2);
  assert.ok(before.some(({ text }) => text === original));
  assert.equal(
    nativeEntries(id).filter((entry) => entry.type === 'compaction').length,
    0,
    '进入手动压缩前已发生压缩',
  );

  const beforePrimary = summaryRequests(normal).length;
  const beforeCompact = summaryRequests(compact).length;
  if (endpoint === normal) {
    await input().fill('/compact');
    await page.getByRole('option', { name: /压缩上下文|压缩对话/ }).click();
    await button('取消命令').waitFor();
    assert.equal(summaryRequests(normal).length, beforePrimary, '选择命令不应提前执行');
    await input().press('Enter');
  } else {
    await openSettings();
    await button('手动压缩').click();
    await page.getByRole('group', { name: '压缩当前对话' }).filter({ hasText: compactModel }).waitFor();
    assert.equal(summaryRequests(compact).length, beforeCompact);
    await button('确认压缩').click();
    await button('关闭设置').click();
  }
  const request = await eventually(
    () =>
      summaryRequests(endpoint)
        .slice(endpoint === normal ? beforePrimary : beforeCompact)
        .find(({ body }) => summaryText(body).includes(`${prefix}_BEGIN`)),
    '没有收到指定模型的实际摘要请求',
    30000,
  );
  assert.equal(request.body.model, endpoint === normal ? model : compactModel);
  assert.deepEqual(toolNames(request.body), []);
  await eventually(
    () => nativeEntries(id).some((entry) => entry.type === 'compaction' && entry.summary.includes(summary)),
    '原始会话没有 Pi native compaction 条目',
    30000,
  );
  const after = transcript(await settled(id));
  assert.deepEqual(after, before, '压缩后原始会话消息必须完整保留');
  if (endpoint === compact) {
    assert.equal(summaryRequests(normal).length, beforePrimary, '独立摘要成功后仍调用了主模型压缩');
    assert.ok(summaryRequests(compact).length > beforeCompact);
  } else {
    assert.equal(summaryRequests(compact).length, beforeCompact, 'Auto 错误调用了独立压缩模型');
  }
  const entries = nativeEntries(id);
  const entry = entries.find((entry) => entry.type === 'compaction' && entry.summary.includes(summary));
  assert.ok(entry.firstKeptEntryId && entries.some((record) => record.id === entry.firstKeptEntryId));
  assert.ok(
    entries.some(
      (record) =>
        record.type === 'message' && record.message.role === 'user' && textOf(record.message) === original,
    ),
  );
  const continued = await send(id, `${prefix}_CONTINUE`);
  assert.ok(summaryText(continued).includes(summary), '压缩后的下一轮主模型没有收到已生成摘要');
  assert.ok(!summaryText(continued).includes(original), '原始旧消息仍占用主模型完整上下文');
  assert.equal((await view(id)).session.profileId, profileId);
  await shot(screenshot);
  proof.evidence.push({
    sessionId: id,
    summaryModel: request.body.model,
    summary,
    summaryTools: toolNames(request.body),
    nativeEntry: entry.id,
    firstKeptEntryId: entry.firstKeptEntryId,
    messagesBefore: before.length,
    messagesAfter: after.length,
    continuedModel: continued.model,
    continuationContainsSummary: true,
  });
  return { id, history: transcript(await view(id)) };
}

try {
  client = await isolatedApp(normal, exe, { hidden: true });
  await launch();
  await act({
    type: 'settings',
    patch: { desktop: { nextSentence: false, nextStepCard: false, assistantEnabled: true } },
  });
  await act({ type: 'assistant' });
  for (const [endpoint, name, contextWindow] of [
    [normal, model, 16384],
    [compact, compactModel, 32768],
  ]) {
    await act({
      type: 'model',
      op: 'testAndSave',
      model: name,
      baseUrl: endpoint.origin + '/v1',
      provider: 'openai-compatible',
      api: 'openai-completions',
      apiKey: 'friend-pi-desktop-fixture-key',
      contextWindow,
      maxOutputTokens: 1024,
    });
  }
  const profiles = (await snapshot()).settings.profiles;
  const primary = profiles.find((profile) => profile.model === model && profile.id !== 'environment');
  const independent = profiles.find((profile) => profile.model === compactModel);
  assert.ok(primary && independent && primary.status === 'passed' && independent.status === 'passed');
  assert.ok(
    profiles.every((profile) => [normal.origin + '/v1', compact.origin + '/v1'].includes(profile.baseUrl)),
    '测试不得使用其他模型服务',
  );
  await act({ type: 'model', op: 'select', profileId: primary.id });
  await openSettings();
  assert.equal(await select().inputValue(), '');
  assert.equal(await select().locator('option:checked').textContent(), '跟随主模型');
  assert.equal((await snapshot()).settings.desktop?.compressionProfileId ?? '', '');
  await shot('01-default-auto');
  proof.checks.push('模型高级设置默认跟随主模型，普通会话可继续使用已配置主模型');
  await button('关闭设置').click();

  await compressConversation({
    profileId: primary.id,
    prefix: 'AUTO',
    endpoint: normal,
    summary: autoSummary,
    screenshot: '02-auto-compacted',
  });
  proof.checks.push('默认 Auto 经真实 /compact 命令调用主模型生成 Pi 摘要，原始记录保留，下一轮收到摘要');

  await openSettings();
  await select().selectOption(independent.id);
  assert.equal(await button('确认更换').isDisabled(), true);
  assert.equal((await snapshot()).settings.desktop?.compressionProfileId ?? '', '');
  await assert.rejects(act({ type: 'settings', patch: { desktop: { compressionProfileId: independent.id } } }),
    /对话与附件/);
  await button('核对授权').click();
  const scope = page.getByRole('group', { name: new RegExp(compactModel + '.*数据用途') });
  await scope.getByRole('switch', { name: '对话与附件', exact: true }).click();
  await button('核对授权').click();
  await button('确认授权').click();
  await page.getByRole('table', { name: '各服务的五类数据授权' }).waitFor();
  await button('关闭设置').click();
  await openSettings();
  await chooseCompression(independent.id);
  proof.checks.push('独立模型无授权时 UI 与主进程均拦截，核对合成服务后才允许确认选择');
  await shot('03-independent-model');
  await button('关闭设置').click();
  const independentChat = await compressConversation({
    profileId: primary.id,
    prefix: 'INDEPENDENT',
    endpoint: compact,
    summary: compactSummary,
    screenshot: '04-independent-compacted',
  });
  proof.checks.push(
    '独立 Friend-Compact 接收不含执行工具的原生压缩请求，主模型继续对话且收到其摘要，原 JSONL 与界面消息完整',
  );

  await client.closeWindow();
  await launch();
  assert.deepEqual(
    transcript(await view(independentChat.id)),
    independentChat.history,
    '重启后丢失原始对话记录',
  );
  await openSettings();
  assert.equal((await snapshot()).settings.desktop?.compressionProfileId, independent.id);
  assert.equal(await select().inputValue(), independent.id);
  await shot('05-restarted');
  await chooseCompression('');
  await shot('06-cleared-auto');
  proof.checks.push('独立压缩偏好与原会话记录重启后仍保留，可清空并回到 Auto');

  // Test services reject unexpected endpoints/model IDs; only the synthetic connection probe may bypass summary classification.
  assert.ok(
    compact.requests.every(({ body }) => (probe(body) || isSummary(body)) && toolNames(body).length === 0),
  );
  assert.deepEqual(compact.titles, []);
  assert.deepEqual(compact.suggestions, []);
  for (const endpoint of [normal, compact]) {
    assert.deepEqual(endpoint.blocked, []);
    assert.deepEqual(endpoint.errors, []);
  }
  assert.equal(JSON.parse(readFileSync(buildInfo)).sourceSha256, proof.sourceSha256);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('两套 loopback fixture 的模型身份、隔离请求和错误记录校验通过');
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error));
  for (const [label, endpoint] of [
    ['primary', normal],
    ['compression', compact],
  ]) {
    proof.errors.push(...endpoint.errors.map((message) => `${label}: ${message}`));
    proof.errors.push(
      ...endpoint.blocked.map((request) => `${label}: blocked ${request.method} ${request.url}`),
    );
  }
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  await normal.close();
  await compact.close();
}
