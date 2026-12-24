// Isolated desktop acceptance for capability panels: real Electron create-mode capability
// with a declarative panel, title-area panel entry, reusable UI across sessions, draft action,
// v2 revision with changed computation/submit label, and no extra model requests.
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
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-capability-panel-desktop.mjs [App 可执行文件绝对路径]');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'capability-panel');
mkdirSync(out, { recursive: true });
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256,
  packaged: !!exe,
  checks: [],
  screenshots: [],
  errors: [],
  evidence: [],
};

const capId = 'sales_quote';
const capName = '销售试算';
const capDescriptionV1 = '根据数量与单价试算销售金额';
const capDescriptionV2 = '根据数量与单价试算销售金额，每件额外加收 2 元';
const capCodeV1 = 'return input.quantity * input.price;';
const capCodeV2 = 'return input.quantity * (input.price + 2);';
const panelFields = [
  { key: 'quantity', label: '数量', kind: 'number', initial: 3 },
  { key: 'price', label: '单价', kind: 'number', initial: 5 },
];
const panelV1 = { title: '销售试算', submit: '试算', view: 'auto', fields: panelFields };
const panelV2 = { ...panelV1, submit: '重新试算' };
const capTestsV1 = [
  { input: { quantity: 3, price: 5 }, expected: 15 },
  { input: { quantity: 4, price: 7 }, expected: 28 },
];
const capTestsV2 = [
  { input: { quantity: 3, price: 5 }, expected: 21 },
  { input: { quantity: 4, price: 7 }, expected: 36 },
];
const createPrompt = '请在创造模式定义销售试算能力并立即运行它：数量 3、单价 5。';
const revisePrompt = '请把销售试算修订为版本 2：每件额外加收 2 元，并把提交按钮改为重新试算。';
const createAnswer = '已创建销售试算能力版本 1，试算结果为 15。';
const reviseAnswer = '已将销售试算修订为版本 2，每件额外加收 2 元。';

const multi = (...calls) => ({ tool: calls.map((call) => call.tool) });

function turnMessages(body) {
  const index = body.messages.findLastIndex((message) => message.role === 'user');
  return body.messages.slice(index + 1);
}

function turnReceipts(body) {
  return Object.fromEntries(
    turnMessages(body)
      .filter((message) => message.role === 'tool')
      .map((message) => [message.tool_call_id, textOf(message)]),
  );
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.search(/[\[{]/);
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        // Fall through to the descriptive error below.
      }
    }
    throw new Error(`${label} 不是 JSON：${text}`);
  }
}

function assertDefineTools(body) {
  const names = toolNames(body);
  assert.ok(names.includes('run_capability'), '创造模式工具清单缺少 run_capability');
  assert.ok(names.includes('define_capability'), '创造模式工具清单缺少 define_capability');
  const defineTool = body.tools.find((entry) => entry.function.name === 'define_capability');
  assert.equal(defineTool.type, 'function');
  const params = defineTool.function.parameters;
  assert.equal(params.type, 'object');
  for (const field of ['id', 'name', 'description', 'code', 'tests', 'expectedVersion', 'panel'])
    assert.ok(params.properties?.[field], `define_capability 缺少字段 ${field}`);
  return names;
}

function assertCapabilityResult(receipt, expected, label) {
  const parsed = parseJson(receipt, label);
  assert.equal(parsed.id, capId, `${label} id`);
  assert.equal(parsed.version, expected.version, `${label} version`);
  if ('output' in expected) assert.deepEqual(parsed.output, expected.output, `${label} output`);
  return parsed;
}

const endpoint = await fixture((body) => {
  if (lastUser(body) === 'Reply with OK.') return 'OK';
  const user = lastUser(body);
  const receipts = turnReceipts(body);
  const has = (id) => Object.hasOwn(receipts, id);

  if (user === createPrompt) {
    if (!has('cap_define_v1')) {
      const names = assertDefineTools(body);
      proof.evidence.push({ stage: 'create-tools', tools: names });
      assert.ok(!has('cap_run_v1'), '首轮运行回执不应早于定义调用');
      return multi(
        tool(
          'define_capability',
          {
            id: capId,
            name: capName,
            description: capDescriptionV1,
            code: capCodeV1,
            tests: capTestsV1,
            expectedVersion: 0,
            panel: panelV1,
          },
          'cap_define_v1',
        ),
        tool('run_capability', { id: capId, input: { quantity: 3, price: 5 }, version: 1 }, 'cap_run_v1'),
      );
    }
    assert.ok(has('cap_run_v1'), '首轮 define 与 run 的回执须在同一次发言内一并返回');
    const sameTurn = turnMessages(body).some(
      (message) =>
        message.role === 'assistant' &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.length === 2 &&
        message.tool_calls
          .map((call) => call.id)
          .sort()
          .join(',') === 'cap_define_v1,cap_run_v1',
    );
    assert.ok(sameTurn, '首轮 define_capability 和 run_capability 必须在同一次助手发言中调用');
    const defined = assertCapabilityResult(receipts.cap_define_v1, { version: 1 }, 'define v1');
    const ran = assertCapabilityResult(receipts.cap_run_v1, { version: 1, output: 15 }, 'run v1');
    proof.evidence.push({ stage: 'define-run-v1-receipts', defined, ran });
    return createAnswer;
  }

  if (user === revisePrompt) {
    if (!has('cap_define_v2')) {
      assertDefineTools(body);
      return tool(
        'define_capability',
        {
          id: capId,
          name: capName,
          description: capDescriptionV2,
          code: capCodeV2,
          tests: capTestsV2,
          expectedVersion: 1,
          panel: panelV2,
        },
        'cap_define_v2',
      );
    }
    const defined = assertCapabilityResult(receipts.cap_define_v2, { version: 2 }, 'define v2');
    proof.evidence.push({ stage: 'define-v2-receipt', defined });
    return reviseAnswer;
  }

  throw new Error('未声明的模拟请求：' + user);
});

let client, page, primaryId;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const spaceRecords = (version, action, extra = {}) =>
  page.evaluate((arg) => window.friendPi.spaceRecords(arg), { id: capId, version, action, ...extra });
const panel = () => page.locator('[role="region"][aria-label="能力工作台"]:visible').first();
const openTrigger = () => page.locator('button[aria-label="打开能力面板"]:visible').first();
const closeTrigger = () => page.locator('button[aria-label="关闭能力面板"]:visible').first();
const shot = async (name) => {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};

async function selectSession(id) {
  const row = page.locator(`[data-session-id="${id}"]`);
  if (!(await row.locator('button[aria-current="true"]').count()))
    await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
}

async function newChat() {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat' && !before.has(item.id)),
    '新对话未创建',
  );
  assert.equal(session.profileId, primaryId);
  await selectSession(session.id);
  return session;
}

async function settled(id) {
  return eventually(
    async () => {
      const state = await view(id);
      if (state.session.status === 'failed') throw new Error(state.session.error ?? '对话失败');
      return state.session.status === 'idle' && state;
    },
    '对话未恢复空闲',
    30_000,
  );
}

const waitRequest = (first, predicate, message) =>
  eventually(() => endpoint.requests.slice(first).find(({ body }) => predicate(body)), message, 30_000);

async function send(session, text, answer) {
  const first = endpoint.requests.length;
  await input().fill(text);
  await input().press('Enter');
  const request = await waitRequest(first, (body) => lastUser(body) === text, `模型未实际收到 ${text}`);
  await eventually(
    async () =>
      (await view(session.id)).messages.some(
        (message) => message.role === 'assistant' && message.text === answer,
      ),
    `对话没有完成 ${text}`,
    30_000,
  );
  const state = await settled(session.id);
  assert.equal(state.pending.length, 0);
  assert.ok(!state.messages.some((message) => message.running));
  await eventually(
    async () => (await page.locator('.pi-message-assistant').filter({ hasText: answer }).count()) > 0,
    `界面未显示回答：${answer}`,
  );
  return { state, request };
}

async function switchModeByUi(session, optionName, mode) {
  const picker = page.locator('[aria-label="切换会话模式"]:visible, [title="切换会话模式"]:visible').first();
  await picker.waitFor();
  await picker.click();
  const option = page.getByRole('option', { name: optionName });
  await option.waitFor();
  await option.click();
  await eventually(
    async () => (await view(session.id)).session.agentMode === mode,
    `会话模式未通过 UI 切换到 ${mode}`,
  );
}

async function openPanel() {
  await openTrigger().waitFor();
  await openTrigger().click();
  await panel().waitFor();
  return panel();
}

async function closePanel() {
  await closeTrigger().waitFor();
  await closeTrigger().click();
  await eventually(async () => (await panel().count()) === 0, '能力面板未关闭');
}

async function panelText(region) {
  return region.evaluate((element) =>
    [
      element.innerText,
      ...[...element.querySelectorAll('input,textarea,select,output')].map(
        (node) => node.value ?? node.textContent ?? '',
      ),
    ].join('\n'),
  );
}

async function expectResult(region, expected) {
  await eventually(async () => {
    const text = await panelText(region);
    return new RegExp(`(^|[^0-9])${expected}([^0-9]|$)`).test(text);
  }, `能力面板未显示试算结果 ${expected}`);
}

async function assertSessionPreserved(sessionId, messageCount) {
  const state = await view(sessionId);
  assert.equal(state.session.status, 'idle', '面板操作后会话应保持空闲');
  assert.equal(state.messages.length, messageCount, '面板操作不应改变原会话消息');
  assert.equal(
    await page.locator(`[data-session-id="${sessionId}"] button[aria-current="true"]`).count(),
    1,
    '当前会话应保持选中',
  );
}

async function assertPanelFields(region, submitLabel) {
  const quantity = region.getByLabel('数量', { exact: true });
  const price = region.getByLabel('单价', { exact: true });
  await quantity.waitFor();
  await price.waitFor();
  assert.equal(await quantity.inputValue(), '3');
  assert.equal(await price.inputValue(), '5');
  await region.getByRole('button', { name: submitLabel, exact: true }).waitFor();
  return { quantity, price };
}

try {
  client = await isolatedApp(endpoint, exe);
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await act({
    type: 'settings',
    patch: {
      desktop: { nextSentence: false, nextStepCard: false, assistantEnabled: false, expandTools: true },
    },
  });
  await act({
    type: 'model',
    op: 'testAndSave',
    model,
    baseUrl: endpoint.origin + '/v1',
    apiKey: 'friend-pi-desktop-fixture-key',
    provider: 'openai-compatible',
    api: 'openai-completions',
    contextWindow: 16384,
    maxOutputTokens: 1024,
    unlockOnStart: true,
  });
  const profile = (await snapshot()).settings.profiles.find(
    (item) => item.model === model && item.id !== 'environment',
  );
  assert.ok(profile && profile.status === 'passed');
  primaryId = profile.id;
  await act({ type: 'model', op: 'select', profileId: primaryId });

  const configRequests = endpoint.requests.length;
  const sessionA = await newChat();
  assert.equal((await view(sessionA.id)).session.agentMode, 'ptc', '新会话默认应为 PTC');
  await switchModeByUi(sessionA, /创造模式/, 'create');
  assert.equal((await view(sessionA.id)).session.agentMode, 'create');
  proof.checks.push('经 UI 标题模式选择器从默认 PTC 切换到创造模式。');

  const created = await send(sessionA, createPrompt, createAnswer);
  assert.ok(
    created.state.messages.some((message) => message.tool === 'define_capability' && !message.error),
    '创造模式须真实执行 define_capability',
  );
  assert.ok(
    created.state.messages.some((message) => message.tool === 'run_capability' && !message.error),
    '创造模式须在同一次发言中真实执行 run_capability',
  );
  await eventually(
    async () => (await snapshot()).capabilities.find((item) => item.id === capId)?.version === 1,
    '带面板能力版本 1 未保存',
  );
  await shot('01-define-and-run-v1');
  proof.checks.push(
    '创造模式首轮同一次发言内 define_capability（含 panel）与 run_capability，真实回执为版本 1 且输出 15。',
  );

  const requestsBeforePanel = endpoint.requests.length;
  const beforeV1 = await settled(sessionA.id);
  const p1 = await openPanel();
  assert.ok(await p1.isVisible(), '能力工作台区域应可见');
  const { quantity: quantityV1, price: priceV1 } = await assertPanelFields(p1, '试算');
  const submitV1 = p1.getByRole('button', { name: '试算', exact: true });
  await submitV1.click();
  await expectResult(p1, 15);
  await quantityV1.fill('4');
  await priceV1.fill('7');
  await submitV1.click();
  await expectResult(p1, 28);

  await p1.getByRole('button', { name: '置顶这一能力', exact: true }).click();
  await p1.getByRole('button', { name: '取消置顶', exact: true }).waitFor();
  await eventually(async () => (await spaceRecords(1, 'list')).pinned === true, '置顶未写入能力状态');

  const recordName = '四件七元';
  await p1.getByRole('button', { name: '保存到本机', exact: true }).click();
  const recordNameInput = p1.getByLabel('记录名称', { exact: true });
  await recordNameInput.waitFor();
  await recordNameInput.fill(recordName);
  await p1.getByRole('button', { name: '保存记录', exact: true }).click();
  const recordEntry = p1.locator('li.capability-panel-record').filter({ hasText: recordName });
  await recordEntry.waitFor();
  await eventually(
    async () =>
      (await spaceRecords(1, 'list')).entries.some((entry) => entry.name === recordName),
    '具名记录未保存到本机',
  );

  await quantityV1.fill('9');
  await priceV1.fill('9');
  assert.equal(await quantityV1.inputValue(), '9');
  const draftBeforeLoad = await input().inputValue();
  const messagesBeforeLoad = (await view(sessionA.id)).messages.length;
  await recordEntry.getByRole('button', { name: '载入', exact: true }).click();
  await eventually(
    async () => (await quantityV1.inputValue()) === '4' && (await priceV1.inputValue()) === '7',
    '载入未还原输入值',
  );
  await p1.getByText(/未自动运行或发送草稿/).waitFor();
  assert.equal(await p1.locator('.capability-panel-result').count(), 0, '载入不应自动运行产生结果');
  assert.equal(endpoint.requests.length, requestsBeforePanel, '置顶/保存/载入不得触发模型请求');
  assert.equal(await input().inputValue(), draftBeforeLoad, '载入不应发送到草稿');
  assert.equal((await view(sessionA.id)).messages.length, messagesBeforeLoad, '载入不应改变对话消息');
  await shot('06-local-record');
  await submitV1.click();
  await expectResult(p1, 28);
  proof.checks.push(
    '面板内点击“置顶这一能力”后按钮变为“取消置顶”，保存具名记录“四件七元”；修改输入为 9/9 后点击载入仅还原 4/7，不自动运行、不发送草稿、不改变对话与请求，再次提交复算得 28。',
  );

  const draftButton = p1.getByRole('button', { name: '发送到草稿', exact: true });
  await draftButton.waitFor();
  await shot('02-interactive');
  await draftButton.click();
  const draft = await eventually(async () => (await input().inputValue()) || false, '发送到草稿未写入输入框');
  proof.evidence.push({ stage: 'panel-v1-draft', draft });
  assert.equal(endpoint.requests.length, requestsBeforePanel, '能力面板试用与草稿不得触发模型请求');
  await assertSessionPreserved(sessionA.id, beforeV1.messages.length);
  if (!(await panel().count())) {
    await openTrigger().click();
    await panel().waitFor();
  }
  await closePanel();
  await assertSessionPreserved(sessionA.id, beforeV1.messages.length);
  assert.equal(endpoint.requests.length, requestsBeforePanel, '关闭能力面板不得触发模型请求');
  await input().fill('');
  proof.checks.push(
    '定义后标题区出现“打开能力面板”；面板内数量/单价输入 3/5 试算得 15、改 4/7 得 28；发送到草稿写入输入框且保留原会话、无模型请求；关闭按钮收起面板。',
  );

  const revised = await send(sessionA, revisePrompt, reviseAnswer);
  const revisedCard = revised.state.messages.filter((message) => message.tool === 'define_capability').at(-1);
  assert.ok(revisedCard && !revisedCard.error, '成功修订须显示 define_capability 成功');
  await eventually(
    async () => (await snapshot()).capabilities.find((item) => item.id === capId)?.version === 2,
    '带面板能力版本 2 未保存',
  );
  await shot('03-define-v2');
  proof.checks.push('携带 expectedVersion 1 的成功修订生成版本 2，并更新代码与面板提交文案。');

  const requestsBeforeV2 = endpoint.requests.length;
  const beforeV2 = await settled(sessionA.id);
  const p2 = await openPanel();
  const { quantity: quantityV2, price: priceV2 } = await assertPanelFields(p2, '重新试算');
  assert.equal(await p2.getByRole('button', { name: '试算', exact: true }).count(), 0, '旧提交按钮应被替换');

  await p2.locator('.capability-panel-records summary').click();
  const oldEntry = p2.locator('li.capability-panel-record').filter({ hasText: recordName });
  await oldEntry.waitFor();
  await oldEntry.getByText('此记录属于 v1，当前为 v2').waitFor();
  assert.equal(
    await oldEntry.getByRole('button', { name: '载入', exact: true }).count(),
    0,
    '旧版本记录不应提供载入',
  );
  assert.equal(await quantityV2.inputValue(), '3', '旧版本记录不应填入当前版本输入');
  assert.equal(await priceV2.inputValue(), '5', '旧版本记录不应填入当前版本输入');
  assert.equal(endpoint.requests.length, requestsBeforeV2, '查看旧版本记录不得触发模型请求');
  await oldEntry.getByRole('button', { name: '删除', exact: true }).click();
  const confirmDelete = oldEntry.getByRole('group', { name: '删除确认' });
  await confirmDelete.waitFor();
  await confirmDelete.getByRole('button', { name: '确认删除', exact: true }).click();
  await eventually(
    async () =>
      (await spaceRecords(2, 'list')).entries.length === 0 &&
      (await p2.locator('li.capability-panel-record').count()) === 0,
    '旧版本记录未删除',
  );
  await p2.getByText(/暂无记录/).waitFor();
  assert.equal(await quantityV2.inputValue(), '3');
  assert.equal(await priceV2.inputValue(), '5');
  assert.equal(endpoint.requests.length, requestsBeforeV2, '删除旧版本记录不得触发模型请求');
  proof.checks.push(
    '版本 2 面板中版本 1 的旧记录仅展示版本提示且没有“载入”按钮，当前输入保持 3/5；可经“删除→确认删除”移除，全程无模型请求。',
  );

  const submitV2 = p2.getByRole('button', { name: '重新试算', exact: true });
  await submitV2.click();
  await expectResult(p2, 21);
  await quantityV2.fill('4');
  await priceV2.fill('7');
  await submitV2.click();
  await expectResult(p2, 36);
  assert.equal(endpoint.requests.length, requestsBeforeV2, '版本 2 面板试算不得触发模型请求');
  await assertSessionPreserved(sessionA.id, beforeV2.messages.length);
  await shot('04-panel-v2');
  await closePanel();
  proof.checks.push('版本 2 面板提交按钮变为“重新试算”，输入 3/5 得 21、4/7 得 36，旧按钮消失且无模型请求。');

  const sessionB = await newChat();
  assert.equal((await view(sessionB.id)).session.agentMode, 'ptc', '新默认会话应为 PTC');
  const requestsBeforePtc = endpoint.requests.length;
  const beforePtc = await settled(sessionB.id);
  const pPtc = await openPanel();
  const { quantity: quantityPtc } = await assertPanelFields(pPtc, '重新试算');
  assert.equal(await pPtc.getByRole('button', { name: '发送到草稿', exact: true }).count(), 0);
  await pPtc.getByRole('button', { name: '重新试算', exact: true }).click();
  await expectResult(pPtc, 21);
  await pPtc.getByRole('button', { name: '发送到草稿', exact: true }).waitFor();
  await quantityPtc.fill('4');
  await pPtc.getByLabel('单价', { exact: true }).fill('7');
  await pPtc.getByRole('button', { name: '重新试算', exact: true }).click();
  await expectResult(pPtc, 36);
  assert.equal(endpoint.requests.length, requestsBeforePtc, 'PTC 会话打开能力面板不得触发模型请求');
  await assertSessionPreserved(sessionB.id, beforePtc.messages.length);
  await shot('05-ptc-panel');
  await closePanel();
  proof.checks.push(
    '默认 PTC 会话标题区可打开同一能力面板，显示版本 2 的“重新试算”并得到 21/36，保留原会话且无模型请求。',
  );

  assert.equal(endpoint.requests.length, requestsBeforePtc, '整个面板流程不应产生多余模型请求');
  assert.equal(
    endpoint.requests.length - configRequests,
    4,
    '两轮对话各两次模型请求，其余操作不应触发模型请求',
  );
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(proof.errors, []);
  assert.equal(JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256, proof.sourceSha256);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error), ...endpoint.errors);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  await endpoint.close();
}
