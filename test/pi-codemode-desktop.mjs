// Isolated desktop acceptance: the fixture issues ordinary JSON function calls to the real Pi worker.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'codemode');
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

const rawMarkers = ['PTC_PRIVATE_FIXTURE_A_2093', 'PTC_PRIVATE_FIXTURE_B_5281', 'PTC_OUTSIDE_FIXTURE_4707'];
const summaryMarker = 'PTC_NATIVE_SUMMARY_7621';
const modeNames = {
  standard: '标准模式',
  ptc: 'PTC 模式',
  create: '创造模式',
};
const builtinIds = ['create', 'ptc', 'standard'];
const isSummary = (body) =>
  body.messages.some(
    (message) => message.role === 'system' && textOf(message).includes('context summarization assistant'),
  );
const programRequests = new Set(['PTC_PROGRAM_NEW', 'PTC_PROGRAM_AFTER_COMPACT']);
const markerModes = new Map();
const reply = (marker) => '已核对 ' + marker;
const ordinaryTools = ['read', 'list', 'grep', 'write', 'run_shell'];
const createTools = ['codemode', 'define_mode', 'inspect_mode', ...ordinaryTools];
function assertModeScope(body, mode, marker) {
  const names = new Set(toolNames(body));
  const label = `${mode}模式(${marker})`;
  if (mode === 'ptc') {
    for (const name of ['codemode', ...ordinaryTools]) assert.ok(names.has(name), `${label}缺少 ${name}`);
    for (const name of ['define_mode', 'inspect_mode'])
      assert.ok(!names.has(name), `${label}不能提供 ${name}`);
  } else if (mode === 'standard') {
    for (const name of ['codemode', 'define_mode', 'inspect_mode'])
      assert.ok(!names.has(name), `${label}不能提供 ${name}`);
    for (const name of ordinaryTools) assert.ok(names.has(name), `${label}缺少 ${name}`);
  } else if (mode === 'create') {
    for (const name of createTools) assert.ok(names.has(name), `${label}缺少 ${name}`);
  } else {
    throw new Error(`未知会话模式 ${mode}`);
  }
}
function modeToolsOkay(tools, mode) {
  if (!tools.length) return true;
  const names = new Set(tools);
  if (mode === 'ptc')
    return (
      names.has('codemode') &&
      names.has('read') &&
      names.has('run_shell') &&
      !names.has('define_mode') &&
      !names.has('inspect_mode')
    );
  if (mode === 'standard')
    return (
      !names.has('codemode') &&
      !names.has('define_mode') &&
      !names.has('inspect_mode') &&
      names.has('read') &&
      names.has('run_shell')
    );
  if (mode === 'create')
    return (
      names.has('codemode') &&
      names.has('define_mode') &&
      names.has('inspect_mode') &&
      names.has('read') &&
      names.has('run_shell')
    );
  return true;
}
const script = `
  const entries = JSON.parse(await tools.list({})).entries.filter(entry => entry.path.startsWith('ptc-'));
  const files = await Promise.all(entries.map(entry => tools.read({path:entry.path})));
  const numbers = files.map(value => Number(JSON.parse(value).content.split('\\n')[0]));
  const search = JSON.parse(await tools.grep({query:'PTC_ROW'}));
  const attempts = [
    ['write',{path:'unexpected.txt',content:'unexpected'}],
    ['run_shell',{command:'touch unexpected.txt'}],
    ['ask_user',{question:'Unexpected request'}],
    ['mcp_call',{}], ['web_search',{}], ['spawn_agent',{}], ['codemode',{code:'return 1;'}],
    ['read',{path:'../outside.txt'}], ['read',{path:'escape-link.txt'}]
  ];
  const denied = await Promise.allSettled(attempts.map(async ([name,args]) => tools[name](args)));
  return { total:numbers.reduce((a,b)=>a+b,0), rows:search.matches.length,
    callable:ALL_TOOLS.map(tool=>tool.name).sort(), denied:denied.every(result=>result.status==='rejected'),
    process:typeof process, fetch:typeof fetch, models:typeof models };
`;
const expected = {
  total: 42,
  rows: 2,
  callable: ['grep', 'list', 'read'],
  denied: true,
  process: 'undefined',
  fetch: 'undefined',
  models: 'undefined',
};
function scriptResult(text) {
  assert.match(text, /^Script completed\nWall time /, '原生 Pi 程序化工具应成功完成');
  return JSON.parse(text.split('\nOutput:\n')[1]);
}

const endpoint = await fixture((body, index) => {
  if (lastUser(body) === 'Reply with OK.') return 'OK';
  if (isSummary(body)) {
    assert.deepEqual(toolNames(body), [], '压缩模型不能获得 PTC 或普通执行工具');
    return `## Goal\n${summaryMarker}`;
  }
  const user = lastUser(body);
  const marker = user.split(' ')[0];
  const mode = markerModes.get(marker);
  if (mode) assertModeScope(body, mode, marker);
  if (programRequests.has(marker)) {
    const recent = body.messages.slice(body.messages.findLastIndex((message) => message.role === 'user') + 1);
    const result = recent.findLast(
      (message) => message.role === 'tool' && message.tool_call_id?.startsWith('ptc_'),
    );
    if (!result) {
      const declaration = body.tools.find((entry) => entry.function.name === 'codemode');
      assert.equal(declaration.type, 'function');
      assert.equal(declaration.function.parameters.properties.code.type, 'string');
      assert.deepEqual(declaration.function.parameters.required, ['code']);
      for (const name of ['read', 'list', 'grep', 'write', 'run_shell'])
        assert.ok(toolNames(body).includes(name));
      return tool('codemode', { code: script }, 'ptc_' + index);
    }
    assert.deepEqual(scriptResult(textOf(result)), expected);
    for (const privateValue of rawMarkers) assert.ok(!JSON.stringify(body.messages).includes(privateValue));
  }
  return reply(marker);
});

let client, page;
let primaryId;
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
const messages = (state) => state.messages.map(({ id, role, text, tool }) => ({ id, role, text, tool }));
function nativeEntries(id) {
  const dir = join(client.data, 'pi-sessions', id);
  const files = readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.jsonl'));
  assert.equal(files.length, 1, '压缩和 PTC 必须保留同一个原生会话文件');
  return readFileSync(join(dir, files[0]), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}
function isolatedWorkspace(session) {
  const local = relative(client.root, session.workspace);
  assert.ok(local && local !== '..' && !local.startsWith('../') && !isAbsolute(local));
  return session.workspace;
}
function prepareFiles(session) {
  const workspace = isolatedWorkspace(session);
  writeFileSync(join(workspace, 'ptc-a.txt'), `12\nPTC_ROW\n${rawMarkers[0]}`);
  writeFileSync(join(workspace, 'ptc-b.txt'), `30\nPTC_ROW\n${rawMarkers[1]}`);
  const outside = join(client.root, 'outside.txt');
  writeFileSync(outside, rawMarkers[2]);
  symlinkSync(outside, join(workspace, 'escape-link.txt'));
}
async function assertMode(id, mode, message = `会话模式应为 ${mode}`) {
  return eventually(async () => (await view(id)).session.agentMode === mode, message);
}
async function assertReloaded(id, mode) {
  await eventually(
    async () => modeToolsOkay((await view(id)).tools, mode),
    `切换到 ${mode} 后仍保留旧 worker 工具范围`,
    30_000,
  );
}
async function openAgentsSettings() {
  await button('设置').click();
  await page
    .getByRole('navigation', { name: '设置导航' })
    .getByRole('button', { name: 'Agents', exact: true })
    .click();
}
async function closeSettings() {
  await button('返回会话').click();
  await input().waitFor();
}
async function switchModeViaMenu(name) {
  await page.locator('[aria-label="切换会话模式"]:visible').first().click();
  const item = page
    .locator('[role="menuitem"], [role="menuitemradio"], [role="option"], [role="radio"]')
    .filter({ hasText: name });
  if (await item.count()) await item.last().click();
  else await page.getByText(name, { exact: true }).last().click();
}
async function assertPickerBuiltins() {
  await page.locator('[aria-label="切换会话模式"]:visible').first().click();
  const options = page.locator('[role="option"]:visible');
  await options.first().waitFor();
  const ids = await options.evaluateAll((els) => els.map((el) => el.getAttribute('data-mode')));
  assert.deepEqual([...ids].sort(), builtinIds, '模式选择器只展示3个内置模式');
  const texts = (await options.allInnerTexts()).join('\n');
  for (const removed of ['聊天模式', '极简模式'])
    assert.ok(!texts.includes(removed), `模式选择器不应展示 ${removed}`);
  await page.keyboard.press('Escape');
  await eventually(async () => (await options.count()) === 0, '模式选择器未关闭');
}
async function selectSession(id) {
  const row = page.locator(`[data-session-id="${id}"]`);
  if (!(await row.locator('button[aria-current="true"]').count()))
    await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
}
async function newChat(mode) {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat' && !before.has(item.id)),
    '新对话未创建',
  );
  assert.equal(session.profileId, primaryId);
  await selectSession(session.id);
  prepareFiles(session);
  assert.equal((await view(session.id)).session.agentMode, mode, `新会话应使用 ${mode} 模式`);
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
async function send(session, text, mode) {
  const marker = text.split(' ')[0];
  markerModes.set(marker, mode);
  const first = endpoint.requests.length;
  await input().fill(text);
  await input().press('Enter');
  const request = await eventually(
    () => endpoint.requests.slice(first).find(({ body }) => lastUser(body) === text && !isSummary(body)),
    `模型未实际收到 ${marker}`,
    30_000,
  );
  assertModeScope(request.body, mode, marker);
  await eventually(
    async () =>
      (await view(session.id)).messages.some(
        (message) => message.role === 'assistant' && message.text === reply(marker),
      ),
    `对话没有完成 ${marker}`,
    30_000,
  );
  const state = await settled(session.id);
  assert.equal(state.session.agentMode, mode, `${marker} 后会话模式仍应为 ${mode}`);
  assert.equal(state.pending.length, 0);
  assert.ok(!state.messages.some((message) => message.running));
  proof.evidence.push({
    sessionId: session.id,
    marker,
    mode,
    tools: toolNames(request.body),
  });
  return state;
}
async function verifyProgram(session, marker, screenshot) {
  const state = await send(session, marker, 'ptc');
  const result = state.messages.findLast((message) => message.tool === 'codemode');
  assert.ok(result && !result.error, '会话必须展示原生 PTC 工具结果');
  assert.deepEqual(scriptResult(result.text), expected);
  assert.equal(existsSync(join(session.workspace, 'unexpected.txt')), false);
  const native = nativeEntries(session.id).findLast(
    (entry) =>
      entry.type === 'message' &&
      entry.message.role === 'toolResult' &&
      entry.message.toolName === 'codemode',
  );
  assert.ok(native?.message.nestedCalls?.complete);
  const nested = native.message.nestedCalls.calls;
  assert.deepEqual(
    nested
      .filter((call) => call.status === 'ok')
      .map((call) => call.name)
      .sort(),
    ['grep', 'list', 'read', 'read'],
  );
  assert.deepEqual(
    nested.filter((call) => call.status === 'error').map((call) => call.name),
    ['read', 'read'],
  );
  proof.evidence.push({
    sessionId: session.id,
    outerCall: result.callId,
    nativeEntry: native.id,
    nested: nested.map(({ id, name, status }) => ({ id, name, status })),
    output: scriptResult(result.text),
  });
  const row = page.locator(`.pi-tool-card[data-message-id="${result.id}"]`);
  await row.waitFor();
  await row.locator('details > summary').click();
  await row.locator('.pi-tool-output').filter({ hasText: 'Script completed' }).waitFor();
  assert.match(await row.innerText(), /"total":42/);
  await shot(screenshot);
}
async function compact(session, oldMarker, mode, screenshot) {
  assert.equal((await view(session.id)).session.agentMode, mode);
  await send(session, 'COMPACT_HISTORY' + ' long'.repeat(4200), mode);
  const before = messages(await settled(session.id));
  const compactions = nativeEntries(session.id).filter((entry) => entry.type === 'compaction').length;
  const first = endpoint.requests.length;
  await input().fill('/compact');
  await page.getByRole('option', { name: '压缩上下文', exact: true }).click();
  const summary = await eventually(
    () => endpoint.requests.slice(first).find(({ body }) => isSummary(body)),
    '压缩命令没有实际发送原生摘要请求',
    30_000,
  );
  assert.deepEqual(toolNames(summary.body), []);
  assert.ok(
    summary.body.messages.some((message) => textOf(message).includes(oldMarker)),
    '摘要输入缺少旧对话',
  );
  const entry = await eventually(
    () =>
      nativeEntries(session.id)
        .filter((item) => item.type === 'compaction')
        .slice(compactions)
        .find((item) => item.summary.includes(summaryMarker)),
    '原生压缩记录未落盘',
    30_000,
  );
  const after = await settled(session.id);
  assert.deepEqual(messages(after), before, '压缩不能改变原始消息');
  assert.equal(after.session.agentMode, mode, '压缩不能改变会话模式');
  await assertMode(session.id, mode, `压缩后会话模式应保持 ${mode}`);
  await assertReloaded(session.id, mode);
  proof.evidence.push({
    sessionId: session.id,
    mode,
    compactionEntry: entry.id,
    beforeMessages: before.length,
  });
  await shot(screenshot);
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
  // A small synthetic context lets /compact exercise the actual native summary path.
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

  const initial = await snapshot();
  assert.equal(initial.defaultAgentMode, 'ptc', '默认 Agent 模式应为 ptc');
  assert.ok(Array.isArray(initial.modes), 'snapshot.modes 应为数组');
  assert.deepEqual(
    initial.modes.map((mode) => mode.id).sort(),
    builtinIds,
    '首次启动快照只能包含3个内置模式 standard/ptc/create',
  );
  const modes = new Map(initial.modes.map((mode) => [mode.id, mode]));
  for (const [id, name] of Object.entries(modeNames)) {
    const mode = modes.get(id);
    assert.ok(mode, `snapshot.modes 缺少内置模式 ${id}`);
    assert.equal(mode.name, name, `内置模式名称错误 ${id}`);
    assert.equal(typeof mode.description, 'string', `内置模式缺少描述 ${id}`);
  }

  const ptcOld = await newChat('ptc');
  await verifyProgram(ptcOld, 'PTC_PROGRAM_NEW', '01-ptc-default');
  proof.checks.push(
    '默认 PTC 模式的新会话提供原生 PTC，真实列表、读取、grep 与计算只回传聚合结果，命令、写入、模型、外部和越界读取均无法在脚本内执行。',
  );

  await openAgentsSettings();
  for (const name of Object.values(modeNames))
    await page.locator(`[aria-label="设为默认 ${name}"]`).waitFor();
  assert.equal(
    await page.locator('.mp-settings [aria-label^="设为默认 "]').count(),
    3,
    '设置页只展示3个内置模式',
  );
  const settingsText = await page.locator('.mp-settings').innerText();
  for (const removed of ['聊天模式', '极简模式'])
    assert.ok(!settingsText.includes(removed), `设置页不应展示 ${removed}`);
  await shot('01b-mode-settings-ptc');
  await page.locator('[aria-label="设为默认 标准模式"]').click();
  await eventually(
    async () => (await snapshot()).defaultAgentMode === 'standard',
    'Agents 设置未将默认模式保存为 standard',
  );
  await shot('02-default-standard');
  await closeSettings();
  proof.checks.push('设置-Agents 可通过“设为默认 标准模式”按钮保存默认模式。');

  await selectSession(ptcOld.id);
  await assertMode(ptcOld.id, 'ptc', '修改默认模式不能改变既有 PTC 会话');
  await send(ptcOld, 'PTC_AFTER_DEFAULT_STANDARD', 'ptc');

  const standardOld = await newChat('standard');
  await send(standardOld, 'STANDARD_OLD_BEGIN', 'standard');
  await shot('03-standard-new');
  proof.checks.push(
    '默认切换为标准模式后，新建普通会话为标准模式且不提供 PTC；旧 PTC 会话保留原模式与 PTC 工具。',
  );

  const modeSwitcher = await newChat('standard');
  await send(modeSwitcher, 'SWITCH_STANDARD_BEGIN', 'standard');
  await assertPickerBuiltins();
  const beforeUiSwitch = messages(await settled(modeSwitcher.id));
  await switchModeViaMenu(modeNames.create);
  await assertMode(modeSwitcher.id, 'create', '标题旁切换模式未选中创造模式');
  const afterUiSwitch = await settled(modeSwitcher.id);
  assert.equal(afterUiSwitch.session.id, modeSwitcher.id);
  assert.deepEqual(messages(afterUiSwitch), beforeUiSwitch, '切换模式不能丢失既有会话消息');
  await assertReloaded(modeSwitcher.id, 'create');
  proof.evidence.push({ sessionId: modeSwitcher.id, switch: 'ui', from: 'standard', to: 'create' });
  await send(modeSwitcher, 'SWITCH_CREATE', 'create');
  await shot('04-create-switch');

  const beforeIpcStandard = messages(await settled(modeSwitcher.id));
  await act({ type: 'agentMode', op: 'switch', id: modeSwitcher.id, mode: 'standard' });
  await assertMode(modeSwitcher.id, 'standard', 'IPC 切换未选中标准模式');
  const afterIpcStandard = await settled(modeSwitcher.id);
  assert.equal(afterIpcStandard.session.id, modeSwitcher.id);
  assert.deepEqual(messages(afterIpcStandard), beforeIpcStandard, 'IPC 切换标准模式不能丢失消息');
  await assertReloaded(modeSwitcher.id, 'standard');
  proof.evidence.push({ sessionId: modeSwitcher.id, switch: 'ipc', from: 'create', to: 'standard' });
  await send(modeSwitcher, 'SWITCH_STANDARD', 'standard');
  await shot('05-standard-switch');

  const beforeIpcPtc = messages(await settled(modeSwitcher.id));
  await act({ type: 'agentMode', op: 'switch', id: modeSwitcher.id, mode: 'ptc' });
  await assertMode(modeSwitcher.id, 'ptc', 'IPC 切换未选中 PTC 模式');
  const afterIpcPtc = await settled(modeSwitcher.id);
  assert.equal(afterIpcPtc.session.id, modeSwitcher.id);
  assert.deepEqual(messages(afterIpcPtc), beforeIpcPtc, 'IPC 切换 PTC 模式不能丢失消息');
  await assertReloaded(modeSwitcher.id, 'ptc');
  proof.evidence.push({ sessionId: modeSwitcher.id, switch: 'ipc', from: 'standard', to: 'ptc' });
  await send(modeSwitcher, 'SWITCH_PTC', 'ptc');
  await shot('06-ptc-switch');
  proof.checks.push(
    '标题旁“切换会话模式”按可见名称选择、IPC 切换与远程模式均保留同一会话和消息；模式卸载旧 worker，具体新请求的原始 body 证明创造模式提供 codemode、define_mode、inspect_mode，标准模式缺少 codemode/define_mode/inspect_mode，PTC 恢复 codemode。',
  );

  await act({ type: 'agentMode', op: 'default', mode: 'create' });
  await eventually(
    async () => (await snapshot()).defaultAgentMode === 'create',
    'IPC 未将默认模式保存为 create',
  );
  assert.equal((await view(standardOld.id)).session.agentMode, 'standard');
  assert.equal((await view(ptcOld.id)).session.agentMode, 'ptc');
  const createDefault = await newChat('create');
  await send(createDefault, 'CREATE_DEFAULT', 'create');
  await shot('07-create-default');
  proof.checks.push('IPC 设置默认模式只影响新建会话，既有标准与 PTC 会话保持原模式。');

  await selectSession(standardOld.id);
  await compact(standardOld, 'STANDARD_OLD_BEGIN', 'standard', '08-compact-standard');
  await send(standardOld, 'STANDARD_AFTER_COMPACT', 'standard');
  proof.checks.push('标准模式会话在默认模式变化并执行 /compact 后仍保持标准模式，新请求继续缺少 PTC。');

  await selectSession(ptcOld.id);
  await compact(ptcOld, 'PTC_PROGRAM_NEW', 'ptc', '09-compact-ptc');
  await verifyProgram(ptcOld, 'PTC_PROGRAM_AFTER_COMPACT', '10-ptc-after-compact');
  proof.checks.push(
    'PTC 模式会话执行 /compact 后仍保持 PTC 模式，原生摘要、JSONL 与旧消息完整，随后 PTC 程序继续成功。',
  );

  const beforeLeave = await settled(ptcOld.id);
  const historicalBefore = beforeLeave.messages.findLast((message) => message.tool === 'codemode');
  assert.ok(historicalBefore && !historicalBefore.error);
  const beforeLeaveMessages = messages(beforeLeave);
  await act({ type: 'agentMode', op: 'switch', id: ptcOld.id, mode: 'standard' });
  await assertMode(ptcOld.id, 'standard', '离开 PTC 模式未生效');
  const afterLeave = await settled(ptcOld.id);
  assert.deepEqual(messages(afterLeave), beforeLeaveMessages, '离开 PTC 模式不能丢失历史程序结果');
  const historical = afterLeave.messages.findLast((message) => message.tool === 'codemode');
  assert.ok(historical && !historical.error);
  assert.deepEqual(scriptResult(historical.text), expected);
  await assertReloaded(ptcOld.id, 'standard');
  await send(ptcOld, 'PTC_LEFT_STANDARD', 'standard');
  await shot('11-left-ptc');
  proof.checks.push('离开 PTC 模式后具体新请求不再提供 codemode，成功的历史程序化工具结果仍可查看。');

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
