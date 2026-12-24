// Isolated desktop acceptance for 创造模式: real Electron client, deterministic SSE model,
// define_mode/inspect_mode, declarative versioned custom mode, action draft fill and restart.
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
  throw new Error('用法：node test/pi-create-mode-desktop.mjs [App 可执行文件绝对路径]');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'create-mode');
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

const modeId = 'weekly-digest';
const modeName = '周报助手';
const modeDescription = '整理纯文字周报';
const actionLabel = '整理本周';
const promptV1 = '你是周报助手。根据本周记录整理纯文字周报，按进展、风险、下周计划分节，不编造未提供的事实。';
const actionV1 = '请根据本周记录整理一份纯文字周报，按进展、风险、下周计划分节。';
const promptV2 = '你是简洁的周报助手。仅依据用户提供的记录，用纯文字按进展、风险、下周计划分节输出周报。';
const actionV2 = '请根据本周记录，按进展、风险、下周计划整理一份简洁的纯文字周报。';
const stalePrompt = '这是旧版本请求中的提示词，不应覆盖现有版本。';
const normalPrompt = '普通会话确认：仅回复 OK。';
const createPrompt = '请创建一个周报助手模式，基于标准模式，用来整理纯文字周报，只使用联网搜索和抓取网页。';
const revisePrompt = '把周报助手的提示词改得更简洁，并更新“整理本周”快捷入口的提示词。';
const staleRevisePrompt = '请用旧版本号再改一次周报助手，确认不会覆盖现有版本。';
const invalidBasePrompt = '请尝试创建一个基于聊天模式的模式，确认旧基础模式被拒绝。';
const invalidToolsPrompt = '请尝试基于标准模式使用 codemode 工具创建模式，确认越权工具被拒绝。';
const userExtra = ' 本周记录：完成模式接入与周报模板；风险：接口联调待确认；下周计划：补充回归测试。';

function definition(overrides = {}) {
  return {
    id: modeId,
    name: modeName,
    description: modeDescription,
    base: 'standard',
    prompt: promptV1,
    tools: ['web_search', 'fetch_url'],
    actions: [{ label: actionLabel, prompt: actionV1 }],
    widget: {
      kind: 'calculator',
      title: '完成率试算',
      sliders: [{ id: 'done', label: '已完成', min: 0, max: 20, step: 1, value: 8 }],
      metrics: [{ label: '完成率', formula: 'done * 5', unit: '%' }],
    },
    expectedVersion: 0,
    ...overrides,
  };
}

function assertCreateSchema(body) {
  const names = toolNames(body);
  for (const name of ['define_mode', 'inspect_mode'])
    assert.ok(names.includes(name), `创造模式模型工具清单缺少 ${name}`);
  const define = body.tools.find((entry) => entry.function.name === 'define_mode');
  assert.equal(define.type, 'function');
  const params = define.function.parameters;
  assert.equal(params.type, 'object');
  const fields = ['id', 'name', 'description', 'base', 'prompt', 'tools', 'actions', 'expectedVersion'];
  assert.deepEqual([...(params.required ?? [])].sort(), [...fields].sort(), 'define_mode 必填字段');
  for (const field of fields) assert.ok(params.properties[field], `define_mode 缺少字段 ${field}`);
  assert.deepEqual(
    [...(params.properties.base.enum ?? [])].sort(),
    ['ptc', 'standard'],
    '自定义模式基础只允许 standard/ptc',
  );
  assert.equal(params.properties.expectedVersion.type, 'integer');
  assert.equal(params.properties.tools.type, 'array');
  assert.equal(params.properties.actions.type, 'array');
  assert.ok(params.properties.actions.items?.properties?.label);
  assert.ok(params.properties.actions.items?.properties?.prompt);
  const inspect = body.tools.find((entry) => entry.function.name === 'inspect_mode');
  assert.equal(inspect.type, 'function');
  assert.equal(inspect.function.parameters.properties.id.type, 'string');
}

function assertModeDefinition(actual, expected) {
  assert.equal(actual.id, modeId);
  assert.equal(actual.name, modeName);
  assert.equal(actual.description, modeDescription);
  assert.equal(actual.base, 'standard');
  assert.equal(actual.prompt, expected.prompt);
  assert.deepEqual(actual.tools, ['web_search', 'fetch_url']);
  assert.deepEqual(actual.actions, expected.actions);
  assert.equal(actual.version, expected.version);
}

const endpoint = await fixture((body) => {
  if (lastUser(body) === 'Reply with OK.') return 'OK';
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const user = lastUser(body);
  const names = toolNames(body);

  if (user === normalPrompt) {
    assert.ok(!names.includes('define_mode'), '普通会话不得向模型开放 define_mode');
    assert.ok(!names.includes('inspect_mode'), '普通会话不得向模型开放 inspect_mode');
    proof.evidence.push({ stage: 'normal-tools', tools: names });
    return 'OK';
  }
  if (user === createPrompt) {
    assertCreateSchema(body);
    if (!receipt) {
      proof.evidence.push({ stage: 'create-tools', tools: names });
      return tool('define_mode', definition(), 'define_v1');
    }
    assert.equal(receipt, 'define_v1', '未声明的创造请求');
    const saved = JSON.parse(textOf(last));
    assertModeDefinition(saved, {
      prompt: promptV1,
      actions: [{ label: actionLabel, prompt: actionV1 }],
      version: 1,
    });
    proof.evidence.push({ stage: 'define-v1-result', saved });
    return '已创建周报助手模式（版本 1）。';
  }
  if (user === revisePrompt) {
    assertCreateSchema(body);
    if (!receipt) {
      return tool(
        'define_mode',
        definition({
          prompt: promptV2,
          actions: [{ label: actionLabel, prompt: actionV2 }],
          expectedVersion: 1,
        }),
        'define_v2',
      );
    }
    assert.equal(receipt, 'define_v2', '未声明的修订请求');
    const saved = JSON.parse(textOf(last));
    assertModeDefinition(saved, {
      prompt: promptV2,
      actions: [{ label: actionLabel, prompt: actionV2 }],
      version: 2,
    });
    proof.evidence.push({ stage: 'define-v2-result', saved });
    return '已更新周报助手到版本 2。';
  }
  if (user === staleRevisePrompt) {
    assertCreateSchema(body);
    if (!receipt) {
      return tool(
        'define_mode',
        definition({
          prompt: stalePrompt,
          actions: [{ label: actionLabel, prompt: stalePrompt }],
          expectedVersion: 1,
        }),
        'define_stale',
      );
    }
    assert.equal(receipt, 'define_stale', '未声明的过期版本请求');
    const failed = textOf(last);
    assert.ok(failed.includes('模式版本已变化'), '旧版本更新须返回版本冲突：' + failed);
    proof.evidence.push({ stage: 'stale-version-rejected', result: failed });
    return '旧版本更新被拒绝，现有版本保持不变。';
  }
  if (user === invalidBasePrompt) {
    assertCreateSchema(body);
    if (!receipt) {
      return tool(
        'define_mode',
        definition({ id: 'invalid-base', name: '非法基础模式', base: 'chat' }),
        'define_invalid_base',
      );
    }
    assert.equal(receipt, 'define_invalid_base', '未声明的非法基础模式请求');
    const failed = textOf(last);
    assert.ok(/基础模式/.test(failed), '聊天基础模式须被拒绝：' + failed);
    proof.evidence.push({ stage: 'invalid-base-rejected', result: failed });
    return '非法基础模式创建被拒绝。';
  }
  if (user === invalidToolsPrompt) {
    assertCreateSchema(body);
    if (!receipt) {
      return tool(
        'define_mode',
        definition({
          id: 'invalid-tools',
          name: '越权工具模式',
          base: 'standard',
          tools: ['codemode'],
        }),
        'define_invalid_tools',
      );
    }
    assert.equal(receipt, 'define_invalid_tools', '未声明的越权工具请求');
    const failed = textOf(last);
    assert.ok(/工具/.test(failed), '超出基础模式的工具须被拒绝：' + failed);
    proof.evidence.push({ stage: 'invalid-tools-rejected', result: failed });
    return '越权工具创建被拒绝。';
  }
  if (user.includes(actionV2) && user.includes(userExtra.trim())) {
    assert.equal(user, actionV2 + userExtra, '快捷操作只应把 action.prompt 与用户内容一同送入');
    assert.deepEqual(
      [...names].sort(),
      ['fetch_url', 'web_search'],
      '自定义模式模型只能获得该模式允许的联网工具',
    );
    for (const denied of ['define_mode', 'inspect_mode', 'codemode', 'run_shell', 'write', 'edit', 'read'])
      assert.ok(!names.includes(denied), `自定义模式不得开放 ${denied}`);
    const system = body.messages
      .filter((message) => message.role === 'system')
      .map(textOf)
      .join('\n');
    assert.ok(system.includes(promptV2), '模型须收到模式提示词');
    assert.ok(!system.includes(promptV1), '模型不应收到旧版模式提示词');
    proof.evidence.push({ stage: 'custom-mode-request', tools: names, user });
    return '周报已按版本 2 模式整理完成。';
  }
  throw new Error('未声明的模拟请求：' + user);
});

let client, page, primaryId, approvalTimer, watchedId;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const shot = async (name) => {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
const modeOf = async () => (await snapshot()).modes?.find((item) => item.id === modeId);

function startApprovals(id) {
  watchedId = id;
  if (approvalTimer) return;
  approvalTimer = setInterval(async () => {
    if (!watchedId || !page) return;
    try {
      const state = await view(watchedId);
      for (const item of state.pending ?? [])
        if (item.kind === 'approval')
          await act({ type: 'answer', id: watchedId, requestId: item.id, value: true });
    } catch {
      // App may be closing or reloading during restart.
    }
  }, 200);
}

async function selectSession(id) {
  const row = page.locator(`[data-session-id="${id}"]`);
  if (!(await row.locator('button[aria-current="true"]').count()))
    await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
  startApprovals(id);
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
  return { state, request };
}

async function switchMode(session, mode) {
  await act({ type: 'agentMode', op: 'switch', id: session.id, mode });
  const state = await eventually(async () => {
    const current = await view(session.id);
    return current.session.agentMode === mode ? current : false;
  }, `会话模式未切换到 ${mode}`);
  return state;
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

  const initialModes = (await snapshot()).modes;
  assert.deepEqual(
    initialModes.map((mode) => mode.id).sort(),
    ['create', 'ptc', 'standard'],
    '首次启动快照只能包含3个内置模式',
  );
  const session = await newChat();
  await page.locator('[aria-label="切换会话模式"]:visible').first().waitFor();
  await send(session, normalPrompt, 'OK');
  await page.locator('[aria-label="切换会话模式"]:visible').first().click();
  const builtinOptions = await page
    .locator('[role="option"]:visible')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-mode')));
  assert.deepEqual([...builtinOptions].sort(), ['create', 'ptc', 'standard'], '模式选择器只展示3个内置模式');
  const optionTexts = (await page.locator('[role="option"]:visible').allInnerTexts()).join('\n');
  for (const removed of ['聊天模式', '极简模式'])
    assert.ok(!optionTexts.includes(removed), `模式选择器不应展示 ${removed}`);
  await page.keyboard.press('Escape');
  await eventually(
    async () => (await page.locator('[role="option"]:visible').count()) === 0,
    '模式选择器未关闭',
  );
  proof.checks.push('新普通会话提供“切换会话模式”且只展示3个内置模式，默认模式下模型不获得 define_mode。');

  await switchMode(session, 'create');
  assert.equal((await view(session.id)).session.agentMode, 'create');
  const created = await send(session, createPrompt, '已创建周报助手模式（版本 1）。');
  const toolsV1 = created.state.messages.findLast((message) => message.tool === 'define_mode');
  assert.ok(toolsV1 && !toolsV1.error, '创造模式须真实执行 define_mode');
  const v1 = await eventually(() => modeOf(), 'snapshot.modes 未新增自定义模式');
  assertModeDefinition(v1, {
    prompt: promptV1,
    actions: [{ label: actionLabel, prompt: actionV1 }],
    version: 1,
  });
  assert.equal((await view(session.id)).session.agentMode, 'create');
  await shot('01-define-v1');
  proof.checks.push('创造模式向模型开放 define_mode 与 inspect_mode 及其完整声明式 schema，创建模式版本 1。');

  await send(session, revisePrompt, '已更新周报助手到版本 2。');
  const v2 = await eventually(async () => {
    const current = await modeOf();
    return current?.version === 2 ? current : false;
  }, '模式未修订为版本 2');
  assertModeDefinition(v2, {
    prompt: promptV2,
    actions: [{ label: actionLabel, prompt: actionV2 }],
    version: 2,
  });
  await shot('02-define-v2');
  proof.checks.push('同一 id 携带 expectedVersion 1 修订 prompt 与快捷入口后生成版本 2。');

  const stale = await send(session, staleRevisePrompt, '旧版本更新被拒绝，现有版本保持不变。');
  const staleCard = stale.state.messages.filter((message) => message.tool === 'define_mode').at(-1);
  assert.ok(staleCard && (staleCard.error || /模式版本已变化/.test(staleCard.text)), '旧版本更新须显示失败');
  const afterStale = await modeOf();
  assertModeDefinition(afterStale, {
    prompt: promptV2,
    actions: [{ label: actionLabel, prompt: actionV2 }],
    version: 2,
  });
  await shot('03-stale-version-rejected');
  proof.checks.push('错误 expectedVersion 的修订被拒绝，未覆盖版本 2。');

  await send(session, invalidBasePrompt, '非法基础模式创建被拒绝。');
  await send(session, invalidToolsPrompt, '越权工具创建被拒绝。');
  assert.equal(
    (await snapshot()).modes.some((mode) => mode.id === 'invalid-base' || mode.id === 'invalid-tools'),
    false,
    '非法模式不得保存',
  );
  assert.equal((await view(session.id)).session.agentMode, 'create');
  await shot('03b-invalid-mode-rejected');
  proof.checks.push('自定义模式只允许 standard/ptc 基础与基础范围内的工具子集，聊天基础与越权工具均被拒绝。');

  const picker = page.locator('[aria-label="切换会话模式"]:visible').first();
  await picker.click();
  await page.getByRole('option', { name: new RegExp(modeName) }).click();
  await eventually(async () => (await view(session.id)).session.agentMode === modeId, '未切换到自定义模式');
  const actionButton = page
    .locator(`button[aria-label="${modeName}：${actionLabel}"], button:has-text("${actionLabel}")`)
    .first();
  await actionButton.waitFor();
  const beforeAction = endpoint.requests.length;
  const widget = page.getByRole('dialog', { name: '完成率试算' });
  await page.getByRole('button', { name: '完成率试算', exact: true }).click();
  await widget.waitFor();
  assert.match(await widget.locator('.pi-generated-result').innerText(), /40/);
  await widget.getByRole('slider').press('ArrowRight');
  await eventually(
    async () => (await widget.locator('.pi-generated-result').innerText()).includes('45'),
    '本地组件未更新',
  );
  await shot('04-local-widget');
  await widget.getByRole('button', { name: '关闭', exact: true }).click();
  assert.equal(endpoint.requests.length, beforeAction);
  proof.checks.push('创造模式安装交互组件，调整滑块能在本地重新计算，不发请求');
  await actionButton.click();
  await eventually(
    async () => (await input().inputValue()) === actionV2,
    '点击快捷操作未仅填入 action.prompt',
  );
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(endpoint.requests.length, beforeAction, '点击快捷操作不得自动发送');
  assert.equal(await input().inputValue(), actionV2);
  await input().click();
  await input().press('End');
  await input().pressSequentially(userExtra);
  await shot('04-custom-mode-action-draft');
  const first = endpoint.requests.length;
  await input().press('Enter');
  const customRequest = await waitRequest(
    first,
    (body) => lastUser(body).includes(actionV2) && lastUser(body).includes(userExtra.trim()),
    '自定义模式请求未收到快捷提示词与用户内容',
  );
  assert.deepEqual([...toolNames(customRequest.body)].sort(), ['fetch_url', 'web_search']);
  await eventually(
    async () =>
      (await view(session.id)).messages.some(
        (message) => message.role === 'assistant' && message.text === '周报已按版本 2 模式整理完成。',
      ),
    '自定义模式会话未完成',
    30_000,
  );
  const customState = await settled(session.id);
  assert.equal(customState.session.agentMode, modeId);
  assert.ok(
    customState.messages.some((message) => message.role === 'user' && message.text === actionV2 + userExtra),
    '会话用户消息应包含 action.prompt 与用户内容',
  );
  await shot('05-custom-mode-reply');
  proof.checks.push(
    '自定义模式只把 action.prompt 填入草稿，Enter 后模型收到提示词与用户内容且仅获得模式允许工具。',
  );

  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  const restarted = await eventually(() => modeOf(), '重启后自定义模式丢失');
  assertModeDefinition(restarted, {
    prompt: promptV2,
    actions: [{ label: actionLabel, prompt: actionV2 }],
    version: 2,
  });
  await selectSession(session.id);
  await page.locator('[aria-label="切换会话模式"]:visible').first().click();
  const option = page.getByRole('option', { name: new RegExp(modeName) });
  await option.waitFor();
  assert.ok(await option.isVisible(), '重启后自定义模式仍可在选择器中选择');
  await page.keyboard.press('Escape');
  await shot('06-restart-mode-persisted');
  proof.checks.push('重启后自定义模式版本 2 仍持久化并在会话模式选择器中可选。');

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
  if (approvalTimer) clearInterval(approvalTimer);
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  await endpoint.close();
}
