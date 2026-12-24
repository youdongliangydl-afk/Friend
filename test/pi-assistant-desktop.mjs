#!/usr/bin/env node
// Desktop integration for the actual Pi assistant + independent task workers.
// All model requests go to the controlled loopback SSE fixture, never a user account.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  model,
  repo,
  tool,
  toolNames,
  toolText,
  userTexts,
  textOf,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-assistant-desktop.mjs [App 可执行文件绝对路径]');
const parentOutput = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright/pi-assistant-desktop'),
);
const output = join(
  parentOutput,
  'assistant-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid,
);
mkdirSync(output, { recursive: true });
const prompts = {
  ordinary: 'PI-ASSISTANT-ORDINARY 普通会话，助理初始化后应保留。',
  pair: 'PI-ASSISTANT-PAIR 同时安排论文简报和周报两个任务，周报还要每天 20:30 执行，不必在主对话等待。',
  status: 'PI-ASSISTANT-STATUS 两件事现在各自做到哪一步了？',
  mainBusy: 'PI-ASSISTANT-MAINBUSY 主助理先处理一条受控长回复。',
  follow: 'PI-ASSISTANT-FOLLOW 引用论文简报任务后继续核对它的文件。',
  noRef: 'PI-ASSISTANT-NOREF 不引用任何任务，只核对总体进度。',
  A: 'PI-ASSISTANT-TASK-A 生成论文简报，只使用本地测试标记 ALDER_A。',
  B: 'PI-ASSISTANT-TASK-B 生成周报，只使用本地测试标记 BETULA_B。',
  reviseA: 'PI-ASSISTANT-REVISE-A 按引用补查已有论文简报文件。',
  directB: 'PI-ASSISTANT-DIRECT-B 用户直接在托管周报会话里补充检查要求。',
};
const definitions = {
  A: { title: '论文简报 A', topic: '青叶项目资料', goal: prompts.A, token: 'ALDER_A' },
  B: {
    title: '周报 B',
    topic: '青叶项目资料',
    goal: prompts.B,
    schedule: { kind: 'daily', time: '20:30' },
    scheduleQuote: '每天 20:30',
    runNow: true,
    token: 'BETULA_B',
  },
};
const fileName = 'summary.md';
const ordinaryAnswer = '普通会话已保存，独立于Doro助理。';
const report = (key) => `# ${definitions[key].title}\n\n验证标记 ${definitions[key].token}\n`;
const draftReport = (key) => report(key).replace(definitions[key].token, 'PENDING_' + key);
const workerAnswer = (key) => `${definitions[key].title}独立交付完成，证据 ${definitions[key].token}。`;
const gates = { A: deferred(), B: deferred(), Aresult: deferred(), Bresult: deferred(), manager: deferred() };
const question = '论文简报需采用哪种展示方式？';
const businessAnswer = '中文简报';
const directAnswer = '周报 B 用户直接补充检查完成，原交付 BETULA_B。';
const created = {};
const observed = { reviewCalls: [], inspectCalls: [], eventMessages: [], listCalls: [], continuations: [] };
const unexpected = [];
let failOneReview = false;
const rendererErrors = [];
let endpoint, harness, app, page;
let stepName = '初始化';
let ordinary, assistantId;
const outcome = {
  started: new Date().toISOString(),
  executable: executable ?? 'dist-pi/main.cjs',
  output,
  steps: [],
};

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function captureBuild() {
  const dir = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
  const manifestPath = join(dir, 'build-info.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const hashes = Object.fromEntries(
    Object.keys(manifest.files).map((name) => [name, sha256(join(dir, name))]),
  );
  assert.deepEqual(hashes, manifest.files, '候选构建与发布清单不一致');
  return {
    directory: dir,
    manifestSha256: sha256(manifestPath),
    hashes,
    ...(executable && { executableSha256: sha256(executable) }),
  };
}

const jsonReceipt = (body) => JSON.parse(toolText(body).at(-1));
const currentTool = (body) =>
  body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '';
function eventKeys(text) {
  const marker = '[Friend 任务事件] ';
  const eventPosition = text.indexOf(marker);
  assert.ok(eventPosition >= 0);
  const events = JSON.parse(text.slice(eventPosition + marker.length));
  const keys = events.map((event) =>
    Object.keys(definitions).find((key) => created[key]?.taskId === event.taskId),
  );
  assert.ok(keys.length && keys.every(Boolean), '任务事件应包含已知任务标识');
  return keys;
}
function eventNext(keys, key, index) {
  const next = keys[keys.indexOf(key) + 1];
  return next
    ? tool('task_inspect', { taskId: created[next].taskId }, `call_assistant_inspect_${next}_${index}`)
    : keys.map((k) => definitions[k].title).join('、') + '本次状态已核对并回报。';
}
function createTask(key, index) {
  const { token: _token, ...input } = definitions[key];
  return tool(
    input.schedule ? 'task_schedule_new' : 'task_create',
    input,
    `call_assistant_create_${key}_${index}`,
  );
}
function captureCreated(body, key) {
  const task = jsonReceipt(body);
  assert.equal(task.title, definitions[key].title);
  assert.ok(task.taskId && task.sessionId, '助理派发返回任务与会话标识');
  created[key] = task;
  return task;
}
function fixtureResponse(body, index) {
  const latest = lastUser(body);
  const receipt = currentTool(body);
  const tools = toolNames(body);
  if (latest.includes(prompts.ordinary)) {
    assert.ok(!tools.includes('task_create'));
    return ordinaryAnswer;
  }
  if (latest.includes(prompts.pair)) {
    assert.ok(tools.includes('task_create') && tools.includes('task_list'), '主助理获得真实任务工具');
    if (receipt.startsWith('call_assistant_create_A_')) {
      captureCreated(body, 'A');
      return createTask('B', index);
    }
    if (receipt.startsWith('call_assistant_create_B_')) {
      captureCreated(body, 'B');
      return '已派发论文简报 A 和周报 B，可以继续交代其他事情。';
    }
    return createTask('A', index);
  }
  if (latest.includes(prompts.status)) {
    if (receipt.startsWith('call_assistant_list_')) {
      const result = jsonReceipt(body);
      assert.ok(result.tasks.some((task) => (task.taskId ?? task.id) === created.A.taskId));
      assert.ok(result.tasks.some((task) => (task.taskId ?? task.id) === created.B.taskId));
      observed.listCalls.push(result.tasks);
      return '已查看实际进度：论文简报 A 和周报 B 均已存在。';
    }
    return tool('task_list', {}, `call_assistant_list_${index}`);
  }
  if (latest.includes(prompts.mainBusy))
    return { prefix: '主助理正在整理当前信息。', content: '主助理已整理概况。', hold: gates.manager.promise };
  if (latest.includes(prompts.follow)) {
    assert.ok(tools.includes('task_continue'));
    if (receipt.startsWith('call_assistant_continue_')) {
      const task = jsonReceipt(body);
      assert.equal(task.taskId ?? task.id, created.A.taskId, '引用须续作原任务');
      observed.continuations.push(task);
      return '已在论文简报 A 的原任务继续核对。';
    }
    const selected = '"selectedTask":{"taskId":"' + created.A.taskId + '"';
    assert.ok(
      body.messages.some((message) => textOf(message).includes(selected)),
      '显式引用必须绑定到真实请求的 selectedTask',
    );
    return tool(
      'task_continue',
      { taskId: created.A.taskId, text: prompts.reviseA },
      `call_assistant_continue_${index}`,
    );
  }
  if (latest.includes(prompts.noRef)) {
    const oldSelected = '"selectedTask":{"taskId":"' + created.A.taskId + '"';
    assert.ok(
      !body.messages.some((message) => textOf(message).includes(oldSelected)),
      '后续无引用请求不得携带旧 selectedTask',
    );
    if (receipt.startsWith('call_assistant_no_ref_')) {
      assert.equal(jsonReceipt(body).tasks.length, 2);
      return '已在无引用状态完成总体查询。';
    }
    return tool('task_list', {}, `call_assistant_no_ref_${index}`);
  }
  if (latest.includes('[Friend 任务事件]')) {
    const keys = eventKeys(latest);
    if (failOneReview && keys.includes('A')) {
      failOneReview = false;
      return { httpError: 400 };
    }
    const current = receipt.match(/^call_assistant_(?:inspect|review)_([AB])_/);
    if (receipt.startsWith('call_assistant_inspect_')) {
      const key = current?.[1];
      assert.ok(key && keys.includes(key));
      const taskId = created[key].taskId;
      const detail = jsonReceipt(body);
      assert.equal(detail.taskId, taskId, '检查结果与事件任务一致');
      observed.inspectCalls.push({ key, detail });
      if (detail.status === 'waiting') {
        const clarification = detail.pending.find((item) => item.kind === 'question');
        assert.ok(clarification && key === 'A', '待答状态必须有对应的业务问题');
        assert.equal(detail.delegationReady, false);
        return '需要你确认一下。' + clarification.title;
      }
      const messageText = JSON.stringify(detail.messages ?? []);
      const completed =
        messageText.includes(workerAnswer(key)) ||
        messageText.includes('论文简报 A 后续核对完成') ||
        messageText.includes(directAnswer);
      if (detail.status === 'review' && completed) {
        assert.ok(detail.runId, '审核必须来自本次检查的 runId');
        const summary = `${definitions[key].title}已核验，交付证据 ${definitions[key].token}。`;
        observed.reviewCalls.push({ taskId, runId: detail.runId, summary });
        return tool(
          'task_review',
          { taskId, runId: detail.runId, verdict: 'done', summary },
          `call_assistant_review_${key}_${index}`,
        );
      }
      return eventNext(keys, key, index);
    }
    if (receipt.startsWith('call_assistant_review_')) {
      const key = current?.[1];
      assert.ok(key && keys.includes(key));
      const result = jsonReceipt(body);
      assert.equal(result.taskId, created[key].taskId);
      assert.equal(result.status, 'done', '主助理审核真实回执');
      if (keys.length === 2) {
        assert.equal(result.delegationReady, key === keys.at(-1), '仅同批最后一项核验后可以终报');
      }
      return eventNext(keys, key, index);
    }
    observed.eventMessages.push(latest);
    return tool(
      'task_inspect',
      { taskId: created[keys[0]].taskId },
      `call_assistant_inspect_${keys[0]}_${index}`,
    );
  }
  if (latest.includes(prompts.directB)) {
    assert.ok(!tools.includes('task_create'));
    assert.ok(userTexts(body).includes(prompts.B), '直接补充仍继续原托管会话');
    assert.ok(!userTexts(body).includes(prompts.A), '托管直接补充不能串入另一任务');
    if (receipt.startsWith('call_assistant_direct_read_')) {
      assert.match(toolText(body).at(-1), /BETULA_B/, '用户直接补充后真实读取原周报文件');
      return directAnswer;
    }
    return tool('read', { path: fileName }, `call_assistant_direct_read_${index}`);
  }
  if (latest.includes(prompts.reviseA)) {
    assert.ok(!tools.includes('task_create'));
    if (receipt.startsWith('call_assistant_revise_read_')) {
      failOneReview = true;
      assert.match(toolText(body).at(-1), /ALDER_A/, '续作同一任务真实读取之前资料');
      return '论文简报 A 后续核对完成，原交付 ALDER_A。';
    }
    return tool('read', { path: fileName }, `call_assistant_revise_read_${index}`);
  }
  for (const key of ['A', 'B']) {
    if (!latest.includes(prompts[key])) continue;
    assert.ok(!tools.includes('task_create') && tools.includes('write'), '任务会话只获得自身执行工具');
    assert.ok(
      !userTexts(body).some(
        (text) =>
          text.includes(prompts.pair) ||
          text.includes(prompts.status) ||
          text.includes(prompts[key === 'A' ? 'B' : 'A']),
      ),
      '任务上下文不得混入主会话或另一任务',
    );
    if (receipt.startsWith(`call_assistant_write_${key}_`)) {
      assert.match(toolText(body).at(-1), /applied/, '自动新建草稿须实际写入');
      if (key === 'A')
        return tool(
          'ask_user',
          { question, options: [businessAnswer, '双语表格'] },
          `call_assistant_question_A_${index}`,
        );
      return tool(
        'edit',
        { path: fileName, oldText: 'PENDING_' + key, newText: definitions[key].token },
        `call_assistant_edit_${key}_${index}`,
      );
    }
    if (receipt.startsWith('call_assistant_question_A_')) {
      assert.equal(key, 'A');
      assert.match(toolText(body).at(-1), /中文简报/, '真实业务追问回答进入 A 的模型请求');
      return tool(
        'edit',
        { path: fileName, oldText: 'PENDING_A', newText: definitions.A.token },
        `call_assistant_edit_A_${index}`,
      );
    }
    if (receipt.startsWith(`call_assistant_edit_${key}_`)) {
      assert.match(toolText(body).at(-1), /applied/, '实际文件更新回执');
      return key === 'A'
        ? {
            prefix: '论文简报文件已写入，等候验收。',
            content: workerAnswer(key),
            hold: gates.Aresult.promise,
          }
        : {
            prefix: '周报文件自动更新完成，等候验收。',
            content: workerAnswer(key),
            hold: gates.Bresult.promise,
          };
    }
    return {
      ...tool('write', { path: fileName, content: draftReport(key) }, `call_assistant_write_${key}_${index}`),
      prefix: `正在独立处理${definitions[key].title}。`,
      hold: gates[key].promise,
    };
  }
  unexpected.push(latest);
  throw new Error('未声明的助理模型请求：' + latest.slice(0, 240));
}

const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
async function assertManagedUi() {
  assert.equal(
    await page.locator('.pi-permission-button').count(),
    0,
    '主助理与托管任务不应显示普通权限选择',
  );
  for (const label of ['批准本次', '批准并记住', '长期批准', '撤销授权', '代理模式']) {
    assert.equal(
      await page.getByRole('button', { name: label, exact: true }).count(),
      0,
      '托管状态不应存在授权操作：' + label,
    );
  }
}
async function assertNoTaskAuthorization() {
  assert.equal(
    await assistantPanel().getByText('长期授权', { exact: true }).count(),
    0,
    '事项详情不应展示长期授权',
  );
  assert.equal(await assistantPanel().getByRole('button', { name: '撤销授权', exact: true }).count(), 0);
}
const mainChat = () => page.locator('.pi-chat-area').first();
const assistantMessage = (text) =>
  mainChat().locator('.pi-message-assistant .pi-message-body').filter({ hasText: text });
const sidebarRow = (id) => page.locator(`[data-session-id="${id}"]`);
const assistantPanel = () => page.locator('section[aria-label="我的事项"]');
const taskRow = (key) =>
  assistantPanel().getByRole('button', { name: '查看任务 ' + definitions[key].title, exact: true });
const alert = (key) =>
  page.locator('[aria-label="待处理任务"] .pia-alert').filter({ hasText: definitions[key].title });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const task = async (key) => (await snapshot()).tasks.find((item) => item.id === created[key]?.taskId);
const waitTask = (key, predicate, label, timeout = 18_000) =>
  eventually(
    async () => {
      const current = await task(key);
      return current && predicate(current) && current;
    },
    label,
    timeout,
  );
async function waitIdle(id) {
  return eventually(
    async () => {
      const current = await view(id);
      return current.session.status === 'idle' && current;
    },
    `未恢复空闲：${id}`,
    20_000,
  );
}
async function waitAnswer(text) {
  await assistantMessage(text).last().waitFor({ timeout: 20_000 });
}
async function send(text) {
  await input().fill(text);
  await input().press('Enter');
}
async function resize(width, height) {
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
    [width, height],
  );
  await page.waitForFunction(
    ([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1,
    [width, height],
  );
}
async function capture(name) {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
}
async function step(name, run) {
  stepName = name;
  const started = Date.now();
  console.log(`RUN  ${name}`);
  try {
    await run();
    outcome.steps.push({ name, status: 'PASS', durationMs: Date.now() - started });
    console.log(`PASS ${name}`);
  } catch (error) {
    outcome.steps.push({
      name,
      status: 'FAIL',
      durationMs: Date.now() - started,
      error: String(error?.stack ?? error),
    });
    throw error;
  }
}
async function newChat() {
  const before = new Set((await snapshot()).sessions.map((session) => session.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => !before.has(item.id) && item.kind === 'chat'),
    '未新建普通会话',
  );
  await sidebarRow(session.id).locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
  return session;
}
async function openAssistant() {
  await button('Doro助理').click();
  assistantId = await eventually(async () => (await snapshot()).assistantId, '未打开主助理会话');
  await page.locator('[aria-label="Doro助理"][aria-current="true"]').waitFor({ state: 'attached' });
  await button('展开侧栏').waitFor();
  await input().waitFor();
  await assistantPanel().waitFor();
}
async function showTaskDetails(key) {
  if (!(await taskRow(key).isVisible())) {
    const back = assistantPanel().getByRole('button', { name: '我的事项', exact: true });
    if (await back.isVisible()) await back.click();
  }
  const ended = assistantPanel()
    .locator('details.pia-completed:not([open])')
    .filter({ hasText: definitions[key].title });
  if (await ended.isVisible()) await ended.locator('summary').click();
  await taskRow(key).click();
  const tab = assistantPanel().getByRole('tab', { name: '任务', exact: true });
  if (await tab.isVisible()) await tab.click();
  await assistantPanel().getByRole('heading', { name: definitions[key].title, exact: true }).waitFor();
}
async function openTask(key) {
  const current = await task(key);
  await showTaskDetails(key);
  await assistantPanel()
    .locator('.pia-task-shortcuts')
    .getByRole('button', { name: '打开原会话', exact: true })
    .click();
  await sidebarRow(current.sessionId).locator('button[aria-current="true"]').waitFor();
  await button('助理托管 · 我来接管').waitFor();
  return current;
}
function workFile(workspace, path) {
  const child = relative(harness.root, workspace);
  assert.ok(
    child && child !== '..' && !child.startsWith('../') && !isAbsolute(child),
    '任务工作区须在独立目录内',
  );
  return join(workspace, path);
}
async function checkTaskFile(key) {
  const current = await task(key);
  assert.equal(readFileSync(workFile(current.workspace, fileName), 'utf8'), report(key));
  assert.ok(
    current.files.some((file) => file.path.endsWith(fileName)),
    '任务资料索引必须绑定具体文件',
  );
}

try {
  outcome.build = captureBuild();
  outcome.tests = {
    desktop: sha256(join(repo, 'test/pi-assistant-desktop.mjs')),
    fixture: sha256(join(repo, 'test/pi-desktop-fixture.mjs')),
  };
  endpoint = await fixture(fixtureResponse);
  harness = await isolatedApp(endpoint, executable);
  await step('01 独立配置启动，保留一条真实普通会话', async () => {
    ({ app, page } = await harness.launch());
    page.on('pageerror', (error) => rendererErrors.push(error.message));
    await button('新建会话').waitFor();
    await input().waitFor();
    assert.ok(
      (await snapshot()).settings.profiles.some((profile) => profile.model === model && profile.active),
    );
    await resize(1360, 850);
    await page.emulateMedia({ colorScheme: 'light' });
    ordinary = await newChat();
    await send(prompts.ordinary);
    await waitAnswer(ordinaryAnswer);
    assert.ok(
      (await waitIdle(ordinary.id)).messages.some((message) => message.text.includes(ordinaryAnswer)),
    );
    await openAssistant();
    await assertManagedUi();
    await capture('01-assistant-empty');
  });
  await step('02 主助理派发两项并行任务，另发进度追问不创建新任务', async () => {
    await send(prompts.pair);
    await waitAnswer('已派发论文简报 A 和周报 B');
    assert.ok(
      created.A &&
        created.B &&
        created.A.taskId !== created.B.taskId &&
        created.A.sessionId !== created.B.sessionId,
    );
    const [requestA, requestB] = await Promise.all([
      endpoint.waitFor((body) => lastUser(body).includes(prompts.A), 'A 任务实际模型请求尚未收到'),
      endpoint.waitFor((body) => lastUser(body).includes(prompts.B), 'B 任务实际模型请求尚未收到'),
    ]);
    assert.equal(requestA.finishedAt, undefined, 'A 任务仍在执行');
    assert.equal(requestB.finishedAt, undefined, 'B 任务仍在执行');
    const runningA = await waitTask('A', (item) => item.status === 'running', 'A 未处于执行中');
    const runningB = await waitTask('B', (item) => item.status === 'running', 'B 未处于执行中');
    assert.notEqual(runningA.workspace, runningB.workspace);
    assert.equal((await snapshot()).tasks.length, 2);
    assert.equal(runningA.matterId, runningB.matterId);
    assert.equal(runningA.delegationId, runningB.delegationId);
    assert.ok(runningA.matterId && runningA.delegationId);
    await assistantPanel().getByText('1 个事项 · 2 个任务').waitFor();
    const liveToggle = assistantPanel().getByRole('button', { name: '任务动态' });
    await liveToggle.filter({ hasText: '2 项执行中' }).click();
    const pendingWork = assistantPanel().getByRole('list', { name: '当前动态' });
    assert.equal(await pendingWork.getByRole('listitem').count(), 2);
    await capture('02a-running');
    await liveToggle.click();
    await assistantPanel().getByRole('button', { name: '引用整个事项', exact: true }).click();
    const matterBar = page.locator('.pi-task-reference:visible');
    await matterBar.filter({ hasText: '引用整个事项 · 青叶项目资料' }).waitFor();
    assert.equal(await matterBar.count(), 1, '事项引用应只有一个引用条');
    assert.equal(await matterBar.locator('.pi-reference-locate').getAttribute('title'), '青叶项目资料');
    assert.ok((await matterBar.innerText()).includes('2 个任务'), '事项引用条应显示 2 个任务');
    assert.equal(await button('移除事项引用', matterBar).count(), 1);
    assert.equal(await button('移除任务引用', matterBar).count(), 0);
    await capture('02-two-parallel');
    await send(prompts.status);
    await waitAnswer('已查看实际进度：论文简报 A 和周报 B 均已存在。');
    await waitIdle(assistantId);
    const issueQuery = await endpoint.waitFor(
      (body) => lastUser(body).includes(prompts.status),
      '未送达事项追问',
    );
    assert.ok(
      issueQuery.body.messages.some((m) =>
        textOf(m).includes('"selectedMatter":{"matterId":"' + runningA.matterId + '"'),
      ),
    );
    assert.equal(observed.listCalls.length, 1, '状态追问必须读取任务列表');
    assert.ok(
      observed.listCalls[0].every((item) => item.status === 'running'),
      '状态查询的实际记录显示两个正在执行的任务',
    );
    assert.equal((await snapshot()).tasks.length, 2);
    assert.ok(!requestA.finishedAt && !requestB.finishedAt, '主助理可用且两项执行不被打断');
    await assertManagedUi();
    await capture('03-status-during-parallel');
  });
  await step('03 A 真实业务待答、托管不显示权限、显式接管恢复普通审批', async () => {
    gates.A.resolve();
    const waiting = await waitTask(
      'A',
      (item) => item.status === 'waiting' && item.pending.some((request) => request.kind === 'question'),
      'A 尚未出现真实业务待答',
    );
    assert.equal((await task('B')).status, 'running');
    assert.ok(
      waiting.pending.every((request) => request.kind === 'question'),
      '托管任务不应产生权限审批卡',
    );
    const file = workFile(waiting.workspace, fileName);
    assert.equal(readFileSync(file, 'utf8'), draftReport('A'), '托管任务默认获准创建实际草稿');
    await alert('A').waitFor();
    const live = assistantPanel().getByRole('button', { name: '任务动态' });
    await live.filter({ hasText: '1 项待处理 · 1 项执行中' }).click();
    const actions = assistantPanel().getByRole('list', { name: '当前动态' }).getByRole('listitem');
    await actions.first().filter({ hasText: definitions.A.title }).waitFor();
    await capture('03a-attention');
    await live.click();
    await assertManagedUi();
    await alert('A').locator('.pia-alert-head').click();
    await alert('A').getByRole('button', { name: businessAnswer, exact: true }).waitFor();
    await capture('04-business-question-in-manager');
    await waitIdle(assistantId);
    assert.equal(await mainChat().locator('.pia-report-links').count(), 0, '业务待答不得提前生成交付');
    await openTask('A');
    await assertManagedUi();
    const questionCard = page.locator('[data-request-id]').filter({ hasText: question });
    await questionCard.getByRole('button', { name: businessAnswer, exact: true }).waitFor();
    await button('助理托管 · 我来接管').click();
    await waitTask('A', (item) => item.takeover, '任务接管未生效');
    await button('你已接管 · 交还助理').waitFor();
    await page.locator('.pi-permission-button').waitFor();
    await questionCard.getByRole('button', { name: businessAnswer, exact: true }).click();
    await endpoint.waitFor(
      (body) =>
        lastUser(body).includes(prompts.A) && toolText(body).some((text) => text.includes(businessAnswer)),
      '业务待答没有进入 A 模型',
    );
    const approval = page.locator('[data-request-id]').filter({ hasText: fileName });
    await approval.getByRole('button', { name: '批准本次', exact: true }).waitFor();
    assert.equal(readFileSync(file, 'utf8'), draftReport('A'), '接管后普通权限审批之前文件保持旧版本');
    assert.equal(await approval.getByRole('button', { name: '长期批准', exact: true }).count(), 0);
    assert.equal(await approval.getByRole('button', { name: '批准并记住', exact: true }).count(), 0);
    await capture('05-takeover-normal-approval');
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    await eventually(() => readFileSync(file, 'utf8') === report('A'), '普通审批批准后 A 文件未修改');
    await button('你已接管 · 交还助理').click();
    await waitTask('A', (item) => !item.takeover, '无法将 A 交还主助理');
    await page.locator('.pi-permission-button').waitFor({ state: 'detached' });
    await assertManagedUi();
    gates.Aresult.resolve();
    await openAssistant();
  });
  await step('04 B 默认授权自动执行，直接发言仍托管，主助理核验双任务多轮', async () => {
    gates.B.resolve();
    await endpoint.waitFor(
      (body) => lastUser(body).includes(prompts.B) && currentTool(body).startsWith('call_assistant_edit_B_'),
      'B 未实际自动执行并提交文件修改',
    );
    const runningB = await waitTask('B', (item) => item.status === 'running', 'B 任务未持续执行');
    assert.equal(
      readFileSync(workFile(runningB.workspace, fileName), 'utf8'),
      report('B'),
      'B 托管任务自动完成新建和修改',
    );
    assert.equal(runningB.pending.length, 0, 'B 托管任务自动操作不应出现权限待审');
    await assertManagedUi();
    assert.equal(await alert('B').count(), 0);
    await openTask('B');
    await assertManagedUi();
    assert.equal((await view(runningB.sessionId)).pending.length, 0);
    await capture('06-managed-task-no-approval');
    await openAssistant();
    gates.Bresult.resolve();
    await waitTask(
      'A',
      (item) => ['done', 'scheduled'].includes(item.status) && item.files.length > 0,
      'A 未经主助理审核交付',
      25_000,
    );
    await waitTask(
      'B',
      (item) => ['done', 'scheduled'].includes(item.status) && item.files.length > 0,
      'B 未经主助理审核交付',
      25_000,
    );
    await waitIdle(assistantId);
    await checkTaskFile('A');
    await checkTaskFile('B');
    const files = mainChat().locator('.pia-report-file');
    await files.last().waitFor();
    assert.equal(await files.count(), 2, '两项任务的同名文件各自只出现一次');
    assert.equal(await mainChat().locator('.pia-report-links').count(), 1, '同批任务一条汇报');
    assert.equal(
      (await view(assistantId)).messages.filter(
        (m) => m.role === 'assistant' && m.text.includes('本次状态已核对并回报。'),
      ).length,
      1,
      '业务提问和合并结论必须分开，不能提前汇报单项',
    );
    await mainChat().locator('.pi-quoted-task').filter({ hasText: '2 项任务' }).waitFor();
    await capture('06a-batch-report');
    const rootDraft = '助理草稿，未发送。';
    const taskDraft = '只留在论文任务中的草稿。';
    const reply = mainChat()
      .locator('.pi-message-assistant')
      .filter({ hasText: '本次状态已核对并回报。' })
      .last();
    const thread = assistantPanel().locator('.pia-task-thread');
    const sideInput = thread.getByRole('textbox', { name: /^侧栏输入消息/ });
    const managerMessages = (await view(assistantId)).messages.length;
    await input().fill(rootDraft);
    await reply.getByRole('button', { name: definitions.A.title, exact: true }).click();
    await sideInput.waitFor();
    await thread.getByText('由助理发送', { exact: true }).first().waitFor();
    await sideInput.fill(taskDraft);
    await reply.getByRole('button', { name: definitions.B.title, exact: true }).click();
    await thread.filter({ hasText: workerAnswer('B') }).waitFor();
    assert.equal(await sideInput.inputValue(), '');
    await button('切换到任务对话 ' + definitions.A.title).click();
    await eventually(async () => (await sideInput.inputValue()) === taskDraft, '任务草稿没有按会话隔离');
    await capture('06e-task-tabs');
    await button('关闭任务标签 ' + definitions.A.title).click();
    await thread.filter({ hasText: workerAnswer('B') }).waitFor();
    assert.equal(await input().inputValue(), rootDraft);
    assert.equal((await view(assistantId)).messages.length, managerMessages);
    assert.equal(await button('移除任务引用').count(), 0);
    assert.equal(await page.locator('.pi-task-reference:visible').count(), 0, '切换任务标签后不应出现引用条');
    assert.equal(await thread.locator('.pi-permission-button').count(), 0);
    await button('关闭任务标签 ' + definitions.B.title).click();
    await thread.waitFor({ state: 'hidden' });
    await button('预览 论文简报 A summary.md 第 2 版').click();
    await assistantPanel().getByText('最新交付 · 第 2 版', { exact: true }).waitFor();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'ALDER_A' }).waitFor();
    await button('v1').click();
    await assistantPanel().getByText('历史交付 · 第 1 版', { exact: true }).waitFor();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'PENDING_A' }).waitFor();
    await button('版本对照').click();
    await assistantPanel()
      .locator('.pia-version-compare .pia-file-text:visible')
      .filter({ hasText: 'ALDER_A' })
      .waitFor();
    assert.equal(await assistantPanel().locator('.pia-version-compare .pia-file-text:visible').count(), 2);
    await capture('06b-version-compare');
    await button('预览 周报 B summary.md 第 2 版').click();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'BETULA_B' }).waitFor();
    assert.doesNotMatch(await assistantPanel().locator('.pia-file-text:visible').innerText(), /ALDER_A/);
    const tabs = assistantPanel().locator('.pia-tab-label');
    assert.equal(await tabs.count(), 2, '同名文件应保留为两个独立标签');
    await tabs.first().click();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'PENDING_A' }).waitFor();
    await tabs.last().click();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'BETULA_B' }).waitFor();
    await assistantPanel().getByRole('button', { name: '我的事项', exact: true }).click();
    const openSearch = assistantPanel().getByRole('button', { name: '打开事项搜索', exact: true });
    await openSearch.click();
    const search = assistantPanel().getByRole('searchbox', { name: '搜索事项', exact: true });
    await search.fill('no-such-file-022');
    await assistantPanel().getByText('未找到匹配的事项').waitFor();
    await search.fill(fileName);
    await assistantPanel().locator('.pia-material-main:visible').first().waitFor();
    await capture('06d-search');
    await search.press('Escape');
    await search.waitFor({ state: 'visible' });
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.isEditable(), true);
    await search.press('Escape');
    await search.waitFor({ state: 'hidden' });
    await capture('06c-deliveries');
    await openSearch.click();
    await search.fill(fileName);
    await assistantPanel().locator('.pia-material-main:visible').first().click();
    await assistantPanel().locator('.pia-file-text:visible').first().waitFor();
    await assistantPanel().getByRole('button', { name: '我的事项', exact: true }).click();
    await search.waitFor();
    assert.equal(await search.inputValue(), fileName);
    await search.press('Escape');
    await search.waitFor({ state: 'visible' });
    assert.equal(await search.inputValue(), '');
    assert.equal(await search.isEditable(), true);
    await search.press('Escape');
    await search.waitFor({ state: 'hidden' });
    assert.ok(observed.reviewCalls.some((call) => call.taskId === created.A.taskId));
    assert.ok(observed.reviewCalls.some((call) => call.taskId === created.B.taskId));
    const beforeDirect = await task('B');
    const relatedList = mainChat()
      .locator('.pia-related-group')
      .filter({ hasText: definitions.B.title })
      .last();
    await relatedList.locator('summary').click();
    assert.equal(await relatedList.evaluate((e) => e.open), true, '展开关联任务后可分别进入两条任务');
    assert.ok(beforeDirect.schedule && beforeDirect.next, '周期任务保留未来排期');
    await relatedList
      .getByRole('button', { name: '打开任务对话 ' + definitions.B.title, exact: true })
      .last()
      .click();
    await thread.filter({ hasText: workerAnswer('B') }).waitFor();
    await assertManagedUi();
    await sideInput.fill(prompts.directB);
    await sideInput.press('Enter');
    await endpoint.waitFor((body) => lastUser(body).includes(prompts.directB), '直接发言未进入 B 的模型请求');
    await thread.locator('.pi-message-assistant').filter({ hasText: directAnswer }).waitFor();
    assert.equal(
      (await view(beforeDirect.sessionId)).messages.findLast((m) => m.role === 'user').taskOrigin,
      undefined,
    );
    assert.equal(await input().inputValue(), rootDraft);
    await capture('06f-task-direct');
    await input().fill('');
    await button('在主区域打开任务').click();
    await waitAnswer(directAnswer);
    assert.equal((await task('B')).takeover, false, '用户直接在任务会话发言，不应自动切换到手动接管');
    await button('助理托管 · 我来接管').waitFor();
    await assertManagedUi();
    await openAssistant();
    const afterDirect = await waitTask(
      'B',
      (item) => ['done', 'scheduled'].includes(item.status) && item.runs.length > beforeDirect.runs.length,
      '用户直接补充的原托管任务未再次审核',
      25_000,
    );
    assert.equal(afterDirect.id, beforeDirect.id);
    assert.equal(afterDirect.sessionId, beforeDirect.sessionId);
    assert.equal(afterDirect.next, beforeDirect.next);
    assert.equal(afterDirect.takeover, false);
    await waitIdle(assistantId);
    for (const reviewed of observed.reviewCalls)
      assert.ok(observed.inspectCalls.some((inspected) => inspected.detail.runId === reviewed.runId));
    await capture('06-reviewed-deliverables');
    await showTaskDetails('B');
    await assertNoTaskAuthorization();
    await assistantPanel().getByRole('button', { name: '暂停日程', exact: true }).click();
    await waitTask('B', (item) => item.paused === true, '周期任务暂停未持久化');
    await assistantPanel().getByRole('button', { name: '恢复日程', exact: true }).click();
    await waitTask('B', (item) => item.paused === false && !!item.next, '周期任务恢复未产生下一次日程');
    assert.equal((await task('A')).id, created.A.taskId);
  });
  await step('05 浏览与引用分开，补查继续原论文任务', async () => {
    const beforeA = await task('A');
    const beforeB = await task('B');
    await showTaskDetails('A');
    assert.equal(await button('移除任务引用').count(), 0, '只浏览事项不得改变主会话回复对象');
    assert.equal(await page.locator('.pi-task-reference:visible').count(), 0, '只浏览事项不得产生引用条');
    await capture('07-task-detail');
    assert.ok((await assistantPanel().locator('[aria-label="执行记录"] .pia-run').count()) >= 1);
    const historyRows = assistantPanel().locator('[aria-label="执行记录"] .pia-run');
    const withTools = beforeA.runs.find((r) => r.activity?.length);
    assert.ok(withTools, '已完成的任务应保留本次工具回执');
    const index = beforeA.runs
      .slice()
      .sort((a, b) => b.at - a.at)
      .findIndex((r) => r.id === withTools.id);
    const row = historyRows.nth(index);
    await row.locator('.pia-run-head').click();
    const activity = row.getByRole('list', { name: '本次工具调用' });
    await activity.waitFor();
    assert.equal(await activity.getByRole('listitem').count(), withTools.activity.length);
    await activity.scrollIntoViewIfNeeded();
    await capture('07e-run-tools');
    await row.locator('.pia-run-head').click();
    await assistantPanel().getByRole('tab', { name: '资料', exact: true }).click();
    await assistantPanel().locator('.pia-material-main:visible').filter({ hasText: fileName }).click();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'ALDER_A' }).waitFor();
    await capture('07a-current-material');
    await assistantPanel().getByRole('button', { name: '返回资料' }).click();
    await assistantPanel().getByRole('tab', { name: '任务', exact: true }).click();
    await assertNoTaskAuthorization();
    await assertManagedUi();
    await send(prompts.mainBusy);
    const managerResponse = await endpoint.waitFor(
      (body) => lastUser(body).includes(prompts.mainBusy),
      '未收到主助理在途回复请求',
    );
    await waitAnswer('主助理正在整理当前信息。');
    assert.equal(managerResponse.finishedAt, undefined);
    const cite = assistantPanel().getByRole('button', { name: '引用任务', exact: true });
    await cite.click();
    const taskBar = page.locator('.pi-task-reference:visible');
    await taskBar.waitFor();
    assert.equal(await taskBar.count(), 1, '显式引用任务应只有一个引用条');
    assert.ok(
      (await taskBar.innerText()).includes('引用任务 · ' + definitions.A.title),
      '任务引用应保留原文',
    );
    assert.equal(await taskBar.locator('.pi-reference-locate').getAttribute('title'), definitions.A.title);
    assert.equal(await button('移除任务引用', taskBar).count(), 1);
    assert.equal(await button('移除事项引用', taskBar).count(), 0);
    await capture('08-explicit-reference');
    await resize(850, 700);
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.match(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), /dark/);
    const rect = await assistantPanel().evaluate((el) => ({
      box: el.getBoundingClientRect().toJSON(),
      width: innerWidth,
      height: innerHeight,
    }));
    assert.ok(
      rect.box.left >= 0 && rect.box.right <= rect.width + 1 && rect.box.bottom <= rect.height + 1,
      '窄屏事项抽屉不可越界',
    );
    await capture('08a-narrow-dark-reference');
    await assistantPanel().getByRole('button', { name: '关闭我的事项', exact: true }).click();
    await button('移除任务引用').waitFor();
    assert.ok(await input().isEnabled(), '关闭抽屉后输入区可继续操作，引用仍保留');
    await page.emulateMedia({ colorScheme: 'light' });
    await resize(1360, 850);
    await page.locator('.pi-titlebar').getByRole('button', { name: '我的事项', exact: true }).click();
    await assistantPanel().waitFor();
    await send(prompts.follow);
    await page.locator('.pi-queued-item').filter({ hasText: prompts.follow }).waitFor();
    assert.equal(
      endpoint.requests.filter((record) => lastUser(record.body).includes(prompts.follow)).length,
      0,
      '主助理仍在输出，上下文消息应待处理',
    );
    gates.manager.resolve();
    await waitAnswer('已在论文简报 A 的原任务继续核对。');
    await endpoint.waitFor((body) => lastUser(body).includes(prompts.reviseA), '原任务没有收到后续补查请求');
    const stalled = await waitTask('A', (t) => t.reviewInterrupted, '核验中断后没有恢复入口');
    assert.equal(stalled.status, 'review');
    const workerRequests = () =>
      endpoint.requests.filter((r) => lastUser(r.body).includes(prompts.reviseA)).length;
    const beforeRecovery = workerRequests();
    await showTaskDetails('A');
    await button('恢复核验').waitFor();
    await capture('08b-resume-review');
    await button('恢复核验').click();
    const updated = await waitTask(
      'A',
      (item) => ['done', 'scheduled'].includes(item.status) && item.runs.length > beforeA.runs.length,
      '续作的新执行记录未核验完成',
      25_000,
    );
    assert.equal(updated.id, beforeA.id);
    assert.equal(workerRequests(), beforeRecovery, '恢复核验不能重新执行工作会话');
    assert.equal(updated.runs.length, stalled.runs.length);
    assert.equal(updated.sessionId, beforeA.sessionId);
    const currentB = await task('B');
    assert.equal(currentB.id, beforeB.id);
    assert.equal(currentB.runs.length, beforeB.runs.length);
    assert.equal(currentB.next, beforeB.next);
    assert.equal((await snapshot()).tasks.length, 2, '续作不能误建任务');
    await checkTaskFile('A');
    await waitIdle(assistantId);
    assert.equal(await button('移除任务引用').count(), 0, '发送后引用清除');
    assert.equal(await page.locator('.pi-task-reference:visible').count(), 0, '发送后引用条清除');
    await send(prompts.noRef);
    await waitAnswer('已在无引用状态完成总体查询。');
    const frozen = mainChat().locator('.pi-quoted-task').filter({ hasText: '基于 v2' });
    await frozen.last().waitFor();
    await frozen.last().click();
    await assistantPanel().locator('.pia-file-text:visible').filter({ hasText: 'ALDER_A' }).waitFor();
    await assistantPanel().locator('.pia-locate-file:visible').first().click();
    await mainChat().locator('.pi-message-highlight').waitFor();
    await capture('09-same-task-followup');
  });
  await step('06 初始化助理确认后保留普通会话，原任务隔离清理', async () => {
    if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
    await button('Doro助理').click({ button: 'right' });
    await button('初始化助理').click();
    const dialog = page.getByRole('dialog', { name: '初始化助理', exact: true });
    await dialog.waitFor();
    await capture('10-reset-confirm');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal((await snapshot()).tasks.length, 2, '取消初始化后原任务保持');
    if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
    await button('Doro助理').click({ button: 'right' });
    await button('初始化助理').click();
    await dialog.getByRole('button', { name: '确认初始化', exact: true }).click();
    const oldAssistantId = assistantId;
    const reset = await eventually(async () => {
      const state = await snapshot();
      return state.tasks.length === 0 && state.assistantId && state.assistantId !== oldAssistantId && state;
    }, '初始化后任务/主助理历史未清理');
    assert.equal((await view(reset.assistantId)).messages.length, 0, '新主助理会话应无旧历史');
    for (const key of ['A', 'B']) {
      const retained = reset.sessions.find((session) => session.id === created[key].sessionId);
      assert.ok(
        retained && retained.kind === 'chat' && !retained.taskId,
        '原任务会话解除托管后可作为普通会话保留',
      );
      assert.equal(readFileSync(workFile(retained.workspace, fileName), 'utf8'), report(key));
    }
    if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
    await sidebarRow(ordinary.id).locator('button').first().click();
    await waitAnswer(ordinaryAnswer);
    assert.ok((await view(ordinary.id)).messages.some((message) => message.text.includes(ordinaryAnswer)));
    await capture('11-ordinary-preserved');
    await harness.closeWindow();
    assert.deepEqual(captureBuild(), outcome.build, '重开前候选构建一致');
    ({ app, page } = await harness.launch());
    page.on('pageerror', (error) => rendererErrors.push(error.message));
    await page.locator('[aria-label="新建会话"]').waitFor({ state: 'attached' });
    assert.equal((await snapshot()).tasks.length, 0, '重开后被初始化的任务不得复活');
    if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
    await sidebarRow(ordinary.id).locator('button').first().click();
    await waitAnswer(ordinaryAnswer);
    await capture('12-ordinary-preserved-after-reopen');
  });
  assert.deepEqual(captureBuild(), outcome.build);
  assert.equal(
    new Set(observed.reviewCalls.map((call) => call.runId)).size,
    observed.reviewCalls.length,
    '同一执行不得重复审核',
  );
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(rendererErrors, []);
  assert.deepEqual(unexpected, []);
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
  for (const gate of Object.values(gates)) gate.resolve();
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
  outcome.observed = observed;
  outcome.created = created;
  writeFileSync(join(output, 'statistics.json'), JSON.stringify(outcome, null, 2) + '\n');
  writeFileSync(join(output, 'requests.json'), JSON.stringify(endpoint?.requests ?? [], null, 2) + '\n');
  console.log(`助理桌面验收证据目录：${output}`);
}
