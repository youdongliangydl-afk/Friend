// Isolated desktop acceptance for capabilities: real Electron client, deterministic SSE model,
// create-mode define_capability + run_capability, failed revision preservation, v2 revision,
// default PTC list/run without define, restart run and trajectory view.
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
  throw new Error('用法：node test/pi-capabilities-desktop.mjs [App 可执行文件绝对路径]');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'capabilities');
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

const capId = 'unique_count';
const capNameV1 = '唯一值计数';
const capDescriptionV1 = '统计输入数组中的唯一值数量';
const capNameV2 = '唯一值计数（修订）';
const capDescriptionV2 = '统计输入数组中的唯一值数量，兼容重复值';
const capCodeV1 = 'return new Set(input.values).size;';
const capCodeV2 = 'return [...new Set(input.values)].length;';
const capBadCode = 'return new Set(input.values).size + 1;';
const capTests = [
  { input: { values: [] }, expected: 0 },
  { input: { values: [1, 1, 2] }, expected: 2 },
];
const createPrompt = '请在创造模式定义 unique_count 能力并立即运行它：输入 [1, 2, 1]，然后告诉我结果。';
const failPrompt = '请用旧版本号尝试修订 unique_count 并给出错误实现，确认失败不会覆盖版本 1。';
const revisePrompt = '请把 unique_count 修订为版本 2，保持计数逻辑和测试不变。';
const ptcPrompt = '请列出所有能力，并用版本 2 运行 unique_count，输入 [1, 2, 1]。';
const restartPrompt = '重启后请再次用版本 2 运行 unique_count，输入 [3, 3, 4, 5]。';
const createAnswer = '已创建 unique_count 能力版本 1，运行结果为 2。';
const failAnswer = '修订失败，unique_count 版本 1 保持不变。';
const reviseAnswer = '已将 unique_count 修订为版本 2。';
const ptcAnswer = 'unique_count 版本 2 可用，运行结果为 2。';
const restartAnswer = '重启后 unique_count 版本 2 运行结果为 3。';

function capability(overrides = {}) {
  return {
    id: capId,
    name: capNameV1,
    description: capDescriptionV1,
    code: capCodeV1,
    tests: capTests,
    expectedVersion: 0,
    ...overrides,
  };
}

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

function assertCapabilityTools(body, { define, list }) {
  const names = toolNames(body);
  assert.ok(names.includes('run_capability'), '模型工具清单缺少 run_capability');
  if (define) {
    assert.ok(names.includes('define_capability'), '创造模式工具清单缺少 define_capability');
    const defineTool = body.tools.find((entry) => entry.function.name === 'define_capability');
    assert.equal(defineTool.type, 'function');
    const params = defineTool.function.parameters;
    assert.equal(params.type, 'object');
    for (const field of ['id', 'name', 'description', 'code', 'tests', 'expectedVersion'])
      assert.ok(params.properties?.[field], `define_capability 缺少字段 ${field}`);
  } else {
    assert.ok(!names.includes('define_capability'), '默认 PTC 会话不得向模型开放 define_capability');
  }
  if (list) assert.ok(names.includes('list_capabilities'), '模型工具清单缺少 list_capabilities');
  const runTool = body.tools.find((entry) => entry.function.name === 'run_capability');
  assert.equal(runTool.type, 'function');
  for (const field of ['id', 'input', 'version'])
    assert.ok(runTool.function.parameters.properties?.[field], `run_capability 缺少字段 ${field}`);
  return names;
}

function assertCapabilityResult(receipt, expected, label) {
  const parsed = parseJson(receipt, label);
  assert.equal(parsed.id, capId, `${label} id`);
  assert.equal(parsed.version, expected.version, `${label} version`);
  if ('output' in expected) assert.deepEqual(parsed.output, expected.output, `${label} output`);
  return parsed;
}

function assertFailedReceipt(receipt, label) {
  let parsed;
  try {
    parsed = parseJson(receipt, label);
  } catch {
    assert.match(receipt, /失败|错误|版本|测试|error|version|test/i, `${label} 应为失败回执`);
    return receipt;
  }
  assert.ok(
    parsed && (parsed.error !== undefined || parsed.ok === false || parsed.success === false),
    `${label} 应返回失败信息：${receipt}`,
  );
  assert.notEqual(parsed.version, 2, `${label} 失败修订不得生成版本 2`);
  return parsed;
}

const endpoint = await fixture((body) => {
  if (lastUser(body) === 'Reply with OK.') return 'OK';
  const user = lastUser(body);
  const receipts = turnReceipts(body);
  const has = (id) => Object.hasOwn(receipts, id);

  if (user === createPrompt) {
    if (!has('cap_define_v1')) {
      const names = assertCapabilityTools(body, { define: true, list: false });
      proof.evidence.push({ stage: 'create-tools', tools: names });
      assert.ok(!has('cap_run_v1'), '首轮运行回执不应早于定义调用');
      return multi(
        tool('define_capability', capability({ expectedVersion: 0 }), 'cap_define_v1'),
        tool('run_capability', { id: capId, input: { values: [1, 2, 1] }, version: 1 }, 'cap_run_v1'),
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
    const ran = assertCapabilityResult(receipts.cap_run_v1, { version: 1, output: 2 }, 'run v1');
    proof.evidence.push({ stage: 'define-run-v1-receipts', defined, ran });
    return createAnswer;
  }

  if (user === failPrompt) {
    if (!has('cap_define_bad')) {
      const names = assertCapabilityTools(body, { define: true, list: false });
      proof.evidence.push({ stage: 'fail-revise-tools', tools: names });
      return tool(
        'define_capability',
        capability({
          code: capBadCode,
          tests: capTests,
          expectedVersion: 0,
        }),
        'cap_define_bad',
      );
    }
    assertFailedReceipt(receipts.cap_define_bad, '失败修订回执');
    if (!has('cap_run_after_fail')) {
      return tool(
        'run_capability',
        { id: capId, input: { values: [1, 2, 1] }, version: 1 },
        'cap_run_after_fail',
      );
    }
    const ran = assertCapabilityResult(
      receipts.cap_run_after_fail,
      { version: 1, output: 2 },
      '失败修订后运行 v1',
    );
    proof.evidence.push({ stage: 'failed-revise-v1-preserved', failed: receipts.cap_define_bad, ran });
    return failAnswer;
  }

  if (user === revisePrompt) {
    if (!has('cap_define_v2')) {
      assertCapabilityTools(body, { define: true, list: false });
      return tool(
        'define_capability',
        capability({
          name: capNameV2,
          description: capDescriptionV2,
          code: capCodeV2,
          tests: capTests,
          expectedVersion: 1,
        }),
        'cap_define_v2',
      );
    }
    const defined = assertCapabilityResult(receipts.cap_define_v2, { version: 2 }, 'define v2');
    proof.evidence.push({ stage: 'define-v2-receipt', defined });
    return reviseAnswer;
  }

  if (user === ptcPrompt) {
    if (!has('cap_list')) {
      const names = assertCapabilityTools(body, { define: false, list: true });
      proof.evidence.push({ stage: 'ptc-tools', tools: names });
      return multi(
        tool('list_capabilities', {}, 'cap_list'),
        tool('run_capability', { id: capId, input: { values: [1, 2, 1] }, version: 2 }, 'cap_run_v2'),
      );
    }
    assert.ok(has('cap_run_v2'), 'PTC 会话的 list 与 run 回执应一并返回');
    const listText = receipts.cap_list;
    assert.ok(listText.includes(capId), 'list_capabilities 回执缺少 unique_count：' + listText);
    assert.match(listText, /version["']?\s*:\s*2\b/i, 'list_capabilities 未显示版本 2：' + listText);
    const listed = parseJson(listText, 'list_capabilities 回执');
    const ran = assertCapabilityResult(receipts.cap_run_v2, { version: 2, output: 2 }, 'PTC run v2');
    proof.evidence.push({ stage: 'ptc-list-run-receipts', listed, ran });
    return ptcAnswer;
  }

  if (user === restartPrompt) {
    if (!has('cap_run_restart')) {
      const names = assertCapabilityTools(body, { define: false, list: true });
      proof.evidence.push({ stage: 'restart-tools', tools: names });
      return tool(
        'run_capability',
        { id: capId, input: { values: [3, 3, 4, 5] }, version: 2 },
        'cap_run_restart',
      );
    }
    const ran = assertCapabilityResult(receipts.cap_run_restart, { version: 2, output: 3 }, '重启后运行 v2');
    proof.evidence.push({ stage: 'restart-run-receipt', ran });
    return restartAnswer;
  }

  throw new Error('未声明的模拟请求：' + user);
});

let client, page, primaryId;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const trajectory = (id) => page.evaluate((id) => window.friendPi.trajectory(id), id);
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
  await shot('01-define-and-run-v1');
  proof.checks.push(
    '创造模式首轮同一次发言内调用 define_capability 与 run_capability，真实回执为版本 1 且输出 2。',
  );

  const failed = await send(sessionA, failPrompt, failAnswer);
  const failedCard = failed.state.messages.filter((message) => message.tool === 'define_capability').at(-1);
  assert.ok(
    failedCard && (failedCard.error || /失败|错误|版本|测试|version|test/i.test(failedCard.text ?? '')),
    '失败修订须在界面显示失败',
  );
  assert.ok(
    failed.state.messages.some((message) => message.tool === 'run_capability' && !message.error),
    '失败修订后版本 1 仍真实可运行',
  );
  await shot('02-failed-revision-v1-preserved');
  proof.checks.push('失败的修订被拒绝且不覆盖版本 1，随后版本 1 仍返回输出 2。');

  const revised = await send(sessionA, revisePrompt, reviseAnswer);
  const revisedCard = revised.state.messages.filter((message) => message.tool === 'define_capability').at(-1);
  assert.ok(revisedCard && !revisedCard.error, '成功修订须显示 define_capability 成功');
  await shot('03-define-v2');
  proof.checks.push('携带 expectedVersion 1 的成功修订生成版本 2。');

  const sessionB = await newChat();
  assert.equal((await view(sessionB.id)).session.agentMode, 'ptc', '新默认会话应为 PTC');
  const listed = await send(sessionB, ptcPrompt, ptcAnswer);
  assert.ok(
    listed.state.messages.some((message) => message.tool === 'list_capabilities' && !message.error),
    '默认 PTC 会话须真实执行 list_capabilities',
  );
  assert.ok(
    listed.state.messages.some((message) => message.tool === 'run_capability' && !message.error),
    '默认 PTC 会话须真实执行 run_capability',
  );
  assert.ok(
    !listed.state.messages.some((message) => message.tool === 'define_capability'),
    '默认 PTC 会话不得调用 define_capability',
  );
  await shot('04-ptc-list-and-run-v2');
  proof.checks.push(
    '新的默认 PTC 会话开放 list_capabilities/run_capability、不开放 define_capability，列出并运行版本 2。',
  );

  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await selectSession(sessionB.id);
  assert.equal((await view(sessionB.id)).session.agentMode, 'ptc', '重启后会话仍应保持 PTC');
  const restarted = await send(sessionB, restartPrompt, restartAnswer);
  assert.ok(
    restarted.state.messages.some((message) => message.tool === 'run_capability' && !message.error),
    '重启后 run_capability 须真实执行',
  );
  await shot('05-restart-run-v2');

  const ptcRows = await trajectory(sessionB.id);
  const ptcToolRows = ptcRows.filter((row) => row.kind === 'tool' && !row.error);
  assert.ok(
    ptcToolRows.some((row) => row.label === 'list_capabilities'),
    '重启后轨迹缺少 list_capabilities 调用',
  );
  assert.ok(
    ptcToolRows.filter((row) => row.label === 'run_capability').length >= 2,
    '重启后轨迹应包含重启前后两次 run_capability 调用',
  );
  const createRows = await trajectory(sessionA.id);
  const createToolRows = createRows.filter((row) => row.kind === 'tool');
  const defineRows = createToolRows.filter((row) => row.label === 'define_capability');
  assert.ok(
    defineRows.filter((row) => !row.error).length >= 2,
    '轨迹应保留 v1/v2 两次成功的 define_capability 调用',
  );
  assert.ok(
    defineRows.some((row) => row.error),
    '轨迹应保留失败的修订调用',
  );
  assert.ok(
    createToolRows.some((row) => row.label === 'run_capability' && !row.error),
    '轨迹应保留创造模式下的 run_capability 调用',
  );
  proof.evidence.push({
    stage: 'trajectory',
    ptc: ptcToolRows.map((row) => ({ label: row.label, error: !!row.error })),
    create: createToolRows.map((row) => ({ label: row.label, error: !!row.error })),
  });

  await page.getByRole('tab', { name: '轨迹', exact: true }).click();
  await page.locator('.pi-trajectory').waitFor();
  await eventually(
    async () => (await page.locator('.pi-trace-row.is-tool').count()) >= 3,
    '重启后轨迹时间线未渲染',
  );
  assert.ok(
    (await page.locator('.pi-trace-row').filter({ hasText: 'run_capability' }).count()) >= 2,
    '轨迹界面应渲染两次 run_capability',
  );
  assert.ok(
    (await page.locator('.pi-trace-row').filter({ hasText: 'list_capabilities' }).count()) >= 1,
    '轨迹界面应渲染 list_capabilities',
  );
  await shot('06-trajectory-capability-calls');
  proof.checks.push('重启后再次运行版本 2 得到输出 3，并在轨迹与轨迹界面查看能力调用记录。');

  await page.getByRole('button', { name: '插件 · 技能', exact: true }).click();
  const library = page.getByRole('region', { name: '我的能力' });
  const button = (name) => library.getByRole('button', { name, exact: true });
  await library.locator('.cap-row-main').filter({ hasText: capNameV2 }).click();
  await button('测试').click();
  await library.locator('textarea').fill(JSON.stringify({ values: [5, 6, 7, 6, 23] }));
  await button('运行').click();
  await library.locator('.cap-result .cap-output').filter({ hasText: '4' }).waitFor();
  await shot('07-use-from-settings');
  await button('版本').click();
  await button('回滚').click();
  await button('确认回滚').click();
  await eventually(
    async () => (await snapshot()).capabilities.find((c) => c.id === capId)?.version === 3,
    '回滚没有保存为新版本',
  );
  const toggle = library.locator('.cap-switch-track');
  await toggle.click();
  await eventually(
    async () => (await snapshot()).capabilities.find((c) => c.id === capId)?.enabled === false,
    '未停用',
  );
  await toggle.click();
  await eventually(
    async () => (await snapshot()).capabilities.find((c) => c.id === capId)?.enabled === true,
    '未启用',
  );
  await shot('08-rollback');
  proof.checks.push('管理界面实际试用得到4，回滚后保存为新版本3，停用并重新启用成功。');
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
