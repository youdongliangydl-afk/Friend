// Real Bunny desktop session driven by a controlled loopback SSE model.
// Verifies no-progress loop protection: seven different reads continue, repeated no-progress
// reads are reminded, blocked and terminated, task sessions/task_* stay exempt, and the
// composer no longer shows a tool-round budget field.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  textOf,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'),
  'bunny-round-budget',
);
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { sourceSha256, passed: false, checks: [], errors: [], screenshots: [] };

const SEARCH_PROMPT = 'BUNNY_LOOP_SEARCH 请逐个读取不同的检索文件。';
const REPEAT_PROMPT = 'BUNNY_LOOP_REPEAT 请反复读取同一个文件。';
const TASK_PROMPT = 'BUNNY_LOOP_TASK 请委派一个小任务。';
const CHAT_PROMPT = 'BUNNY_LOOP_CHAT 普通会话反复读取同一个文件。';
const TASK_TITLE = '无进展保护验证任务';
const TASK_GOAL = 'BUNNY_LOOP_TASK_GOAL 核对无进展保护验证任务。';
const LOOP_NOTICE_TEXT =
  '【工具调用提醒】同一工具调用已连续 3 轮没有取得新内容。请更换参数、换一种检索方式，或根据已有结果收束，不要重复同一调用。';
const LOOP_LIMIT_TEXT =
  '【工具调用警告】同一工具调用已连续 4 轮没有取得新内容。再次重复同一调用将被拦截，请立即更换参数或检索方式。';
const LOOP_BLOCKED_TEXT =
  '同一工具调用已连续多轮没有新进展，本次重复调用已拦截。请更换参数或检索方式；继续重复同一调用将终止本轮执行。';
const REPEAT_FILE = 'loop-repeat.txt';
const REPEAT_MARK = 'BUNNY_REPEAT_SAME';
const SEARCH_MARK = 'BUNNY_SEARCH_';

const messageText = (message) => textOf(message);
const systemText = (body) =>
  body.messages
    .filter((message) => message.role === 'system')
    .map(messageText)
    .join('\n');
const toolMessages = (body) => body.messages.filter((message) => message.role === 'tool');
const toolTexts = (body) => toolMessages(body).map(messageText);
const toolCallId = (message) => String(message.tool_call_id ?? message.toolCallId ?? '');
const requestText = ({ body }) => systemText(body) + '\n' + toolTexts(body).join('\n');
function afterLastUser(body, marker) {
  const index = body.messages.findLastIndex(
    (message) => message.role === 'user' && messageText(message).includes(marker),
  );
  return index < 0 ? [] : body.messages.slice(index + 1);
}

let searchStep = 0;
let repeatStep = 0;
let chatStep = 0;

const server = await fixture(async (body) => {
  const last = lastUser(body);
  const manager = toolNames(body).includes('task_create');

  if (manager && last === SEARCH_PROMPT) {
    const step = searchStep++;
    if (step < 7)
      return tool(
        'show_ui',
        {
          kind: 'table',
          title: SEARCH_MARK + (step + 1),
          columns: [{ label: '编号', type: 'number' }],
          rows: [[step + 1]],
        },
        `loop_search_${step + 1}`,
      );
    return '不同检索完成。';
  }
  if (manager && last === REPEAT_PROMPT) {
    const step = repeatStep++;
    if (step < 6)
      return tool(
        'show_ui',
        { kind: 'table', title: REPEAT_MARK, columns: [{ label: '编号', type: 'number' }], rows: [[1]] },
        `loop_repeat_${step + 1}`,
      );
    return '重复调用流程结束。';
  }
  if (manager && last === TASK_PROMPT) {
    const created = body.messages.some(
      (message) => message.role === 'tool' && toolCallId(message) === 'loop_task_create',
    );
    if (!created) return tool('task_create', { title: TASK_TITLE, goal: TASK_GOAL }, 'loop_task_create');
    return '已委派任务。';
  }
  if (last.includes('[Friend 任务事件]')) {
    const events = JSON.parse(last.slice(last.indexOf('[Friend 任务事件] ') + '[Friend 任务事件] '.length));
    const taskId = events[0].taskId;
    const after = afterLastUser(body, '[Friend 任务事件]');
    if (after.some((message) => message.role === 'tool' && toolCallId(message) === 'loop_task_review'))
      return '任务已核对完成。';
    const inspected = after.filter(
      (message) => message.role === 'tool' && toolCallId(message).startsWith('loop_inspect_'),
    );
    if (inspected.length < 5) return tool('task_inspect', { taskId }, `loop_inspect_${inspected.length + 1}`);
    const detail = JSON.parse(messageText(inspected.at(-1)));
    if (detail.status !== 'review') return '稍后再核对任务。';
    return tool(
      'task_review',
      { taskId, runId: detail.runId, verdict: 'done', summary: '无进展保护验证任务已核对。' },
      'loop_task_review',
    );
  }
  if (last.includes(TASK_GOAL)) {
    const reads = afterLastUser(body, TASK_GOAL).filter(
      (message) => message.role === 'tool' && toolCallId(message).startsWith('loop_task_read_'),
    );
    if (reads.length < 6) return tool('read', { path: 'fixture.txt' }, `loop_task_read_${reads.length + 1}`);
    return '任务执行完成。';
  }
  if (last === CHAT_PROMPT) {
    const step = chatStep++;
    if (step < 6) return tool('read', { path: 'fixture.txt' }, `loop_chat_read_${step + 1}`);
    return '普通会话完成。';
  }
  throw new Error('unexpected model request: ' + last.slice(0, 160));
});

const client = await isolatedApp(server, exe);
let app, page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((value) => window.friendPi.view(value), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const panel = () => page.locator('section[aria-label="我的事项"]');
const loopUi = () => page.locator('.pi-tool-round-budget');
let owner;
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
async function shot(name) {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
}
async function ownerId() {
  if (!owner) owner = (await state()).assistantId;
  assert.ok(owner, '缺少主助理会话');
  return owner;
}
async function waitText(id, text, label, timeout = 40000) {
  return eventually(
    async () => {
      const current = await view(id);
      return (
        current.session.status === 'idle' &&
        current.messages.some((message) => message.role === 'assistant' && message.text === text)
      );
    },
    label,
    timeout,
  );
}
async function showTaskList() {
  if (!(await panel().isVisible())) {
    await page.locator('button.pi-workbench-toggle').click();
    await panel().waitFor();
  }
  const back = panel().getByRole('button', { name: '我的事项', exact: true });
  if (await back.isVisible()) await back.click();
  const completed = panel().locator('details.pia-completed:not([open])');
  while (await completed.count()) await completed.first().locator('summary').click();
}

try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();

  for (let i = 1; i <= 7; i++)
    writeFileSync(
      join(client.workspace, `loop-search-${i}.txt`),
      `${SEARCH_MARK}${i} distinct content for search ${i}\n`,
    );
  writeFileSync(join(client.workspace, REPEAT_FILE), `${REPEAT_MARK} unchanged content\n`);

  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { generativeUI: true } } }),
  );
  await button('Doro助理').click();
  owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  await page.locator('.pi-manager-chat').waitFor();
  assert.equal(await loopUi().count(), 0);

  await send(SEARCH_PROMPT);
  await waitText(owner, '不同检索完成。', '不同检索流程未结束');
  const searchRequests = server.requests.filter(({ body }) => lastUser(body) === SEARCH_PROMPT);
  assert.equal(searchRequests.length, 8);
  for (const request of searchRequests) {
    const text = requestText(request);
    assert.ok(!text.includes(LOOP_NOTICE_TEXT));
    assert.ok(!text.includes(LOOP_LIMIT_TEXT));
    assert.ok(!text.includes(LOOP_BLOCKED_TEXT));
  }
  const searchResults = toolTexts(searchRequests.at(-1).body).filter((text) => text.includes(SEARCH_MARK));
  assert.equal(searchResults.length, 7, '七轮不同调用都应执行');
  assert.equal(new Set(searchResults.map((text) => text.match(/BUNNY_SEARCH_\d+/)?.[0])).size, 7);
  assert.equal((await view(owner)).context?.toolRounds, undefined);
  assert.equal(await loopUi().count(), 0);
  await shot('01-different-searches');
  proof.checks.push('7 轮不同数据展示全部继续执行，无提醒或拦截');

  await send(REPEAT_PROMPT);
  await eventually(
    async () => {
      const repeatRequests = server.requests.filter(({ body }) => lastUser(body) === REPEAT_PROMPT);
      return repeatRequests.length >= 6 && (await view(owner)).session.status === 'idle';
    },
    '重复调用终止流程未结束',
    40000,
  );
  await new Promise((done) => setTimeout(done, 250));
  const repeatRequests = server.requests.filter(({ body }) => lastUser(body) === REPEAT_PROMPT);
  assert.equal(repeatRequests.length, 6, '模型重复调用应在第二次拦截时终止');
  assert.ok(!systemText(repeatRequests[2].body).includes(LOOP_NOTICE_TEXT));
  assert.ok(systemText(repeatRequests[3].body).includes(LOOP_NOTICE_TEXT));
  assert.ok(systemText(repeatRequests[4].body).includes(LOOP_LIMIT_TEXT));
  assert.ok(toolTexts(repeatRequests[5].body).some((text) => text.includes(LOOP_BLOCKED_TEXT)));
  assert.equal(
    toolTexts(repeatRequests[5].body).filter((text) => text.includes(REPEAT_MARK)).length,
    4,
    '只有前 4 次重复展示真正执行',
  );
  await shot('02-repeat-blocked');
  proof.checks.push('相同参数连续无新进展：第 3 轮提醒、第 4 轮警告、第 5 轮拦截、再次重复终止');

  await send(TASK_PROMPT);
  const task = await eventually(
    async () => {
      const found = (await state()).tasks.find((item) => item.title === TASK_TITLE);
      return found?.status === 'done' && found;
    },
    '委派任务未完成',
    60000,
  );
  await eventually(
    async () => {
      const current = await view(owner);
      return (
        current.session.status === 'idle' &&
        current.messages.some(
          (message) => message.role === 'assistant' && message.text === '任务已核对完成。',
        )
      );
    },
    '任务核对流程未结束',
    60000,
  );
  assert.ok(task.sessionId);
  assert.ok((await view(task.sessionId)).session.taskId);
  assert.equal((await view(task.sessionId)).session.kind, 'task');
  assert.equal((await view(task.sessionId)).context?.toolRounds, undefined);

  const taskRequests = server.requests.filter(({ body }) => {
    const last = lastUser(body);
    return last.includes(TASK_GOAL) && !last.includes('[Friend 任务事件]');
  });
  assert.ok(taskRequests.length >= 7);
  assert.equal(
    toolMessages(taskRequests.at(-1).body).filter((message) =>
      toolCallId(message).startsWith('loop_task_read_'),
    ).length,
    6,
    '任务会话的重复读取不应被拦截',
  );
  for (const request of taskRequests) {
    const text = requestText(request);
    assert.ok(!text.includes(LOOP_NOTICE_TEXT));
    assert.ok(!text.includes(LOOP_LIMIT_TEXT));
    assert.ok(!text.includes(LOOP_BLOCKED_TEXT));
  }
  const managerTaskRequests = server.requests.filter(
    ({ body }) => toolNames(body).includes('task_create') && lastUser(body).includes('[Friend 任务事件]'),
  );
  assert.ok(managerTaskRequests.length > 0);
  const inspectResults = toolMessages(managerTaskRequests.at(-1).body).filter((message) =>
    toolCallId(message).startsWith('loop_inspect_'),
  );
  assert.equal(inspectResults.length, 5, 'task_inspect 连续重复调用应全部执行');
  assert.ok(inspectResults.every((message) => !messageText(message).includes(LOOP_BLOCKED_TEXT)));
  for (const request of managerTaskRequests) {
    const text =
      systemText(request.body) + afterLastUser(request.body, '[Friend 任务事件]').map(messageText).join('\n');
    assert.ok(!text.includes(LOOP_NOTICE_TEXT));
    assert.ok(!text.includes(LOOP_LIMIT_TEXT));
    assert.ok(!text.includes(LOOP_BLOCKED_TEXT));
  }
  proof.checks.push('普通任务会话和 task_* 管理调用重复无进展仍可继续');

  await showTaskList();
  const row = panel().locator(`.pia-bunny-task[data-task-id="${task.id}"]`);
  await row.waitFor();
  await row.getByRole('button', { name: '查看任务 ' + TASK_TITLE, exact: true }).click();
  await panel()
    .locator('.pia-task-shortcuts')
    .getByRole('button', { name: '打开原会话', exact: true })
    .click();
  await eventually(
    async () => (await page.evaluate(() => localStorage.getItem('friend-pi-session'))) === task.sessionId,
    '任务会话未被选中',
  );
  await eventually(
    async () => (await page.locator('.pi-manager-chat').count()) === 0,
    '任务会话仍显示助理布局',
  );
  assert.equal(await loopUi().count(), 0);
  await shot('03-task-no-loop-ui');
  proof.checks.push('任务会话没有 .pi-tool-round-budget');

  const beforeChats = new Set((await state()).sessions.map((session) => session.id));
  if (!(await button('新建会话').isVisible())) await button('展开侧栏').click();
  await button('新建会话').click();
  const chat = await eventually(
    async () =>
      (await state()).sessions.find((session) => session.kind === 'chat' && !beforeChats.has(session.id)),
    '未新建普通会话',
  );
  await eventually(
    async () => (await page.evaluate(() => localStorage.getItem('friend-pi-session'))) === chat.id,
    '普通会话未被选中',
  );
  assert.equal(await loopUi().count(), 0);
  assert.equal((await view(chat.id)).context?.toolRounds, undefined);
  await send(CHAT_PROMPT);
  await waitText(chat.id, '普通会话完成。', '普通会话未结束');
  const chatRequests = server.requests.filter(({ body }) => lastUser(body) === CHAT_PROMPT);
  assert.equal(chatRequests.length, 7);
  assert.equal(
    toolMessages(chatRequests.at(-1).body).filter((message) =>
      toolCallId(message).startsWith('loop_chat_read_'),
    ).length,
    6,
    '普通会话重复读取不应被拦截',
  );
  for (const request of chatRequests) {
    const text = requestText(request);
    assert.ok(!text.includes(LOOP_NOTICE_TEXT));
    assert.ok(!text.includes(LOOP_LIMIT_TEXT));
    assert.ok(!text.includes(LOOP_BLOCKED_TEXT));
  }
  assert.equal((await view(chat.id)).context?.toolRounds, undefined);
  assert.equal(await loopUi().count(), 0);
  await shot('04-chat-no-loop-ui');
  proof.checks.push('普通 chat 会话没有 .pi-tool-round-budget 或 toolRounds，重复读取不受保护规则影响');

  assert.deepEqual([...server.errors, ...server.blocked, ...proof.errors], []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(error.stack || String(error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  proof.modelErrors = server.errors;
  proof.blocked = server.blocked;
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
