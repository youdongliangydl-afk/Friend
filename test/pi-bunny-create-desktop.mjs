// Controlled Electron desktop acceptance: create-mode delegation of a reusable capability.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  repo,
  tool,
  toolNames,
  lastUser,
  toolText,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'bunny-create');
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = { sourceSha256: null, passed: false, errors: [], checks: [], screenshots: [] };
const title = '创建可复用乘积能力';
const topic = '数字乘积能力';
const capabilityId = 'multiply_values';
const capabilityName = '数值乘积';
const capabilityDescription = '计算一组数字的乘积';
const capabilityCode = 'return input.values.reduce((product, value) => product * value, 1);';
const capabilityTests = [
  { input: { values: [2, 3, 4] }, expected: 24 },
  { input: { values: [5, 7] }, expected: 35 },
];
const goal = [
  `用 define_capability 创建一个可复用的本地能力：id=${capabilityId}，name=${capabilityName}，description=${capabilityDescription}。`,
  '函数接收 {"values":[数字]}，返回全部数字的乘积，只能使用纯同步 JavaScript。',
  '首次创建传 expectedVersion:0，并提供 2 组不同测试：{"values":[2,3,4]} 期望 24，{"values":[5,7]} 期望 35。',
  'define_capability 成功后，用 run_capability 以 {"values":[6,7]} 验算得到 42，再交付结果。不要写文件或安排其他任务。',
].join('');
const prompt = '请创建一个可复用的数字乘积能力，交给普通托管会话执行并核验。';
const followUpMarker = 'CREATE_FOLLOWUP_7f3a';
const factors = Array.from({ length: 3 }, () => 2 + Math.floor(Math.random() * 8));
const expectedProduct = factors.reduce((product, value) => product * value, 1);
const followUpPrompt = `请直接复用刚才创建的能力 ${capabilityId}，计算 ${JSON.stringify({ values: factors })} 的乘积并只汇报结果，不要新建任务。 ${followUpMarker}`;
let created, defineReceipt, workerRunReceipt, inspectReceipt, reviewReceipt, followRunReceipt;
let taskCreateCalls = 0;
let taskInspectCalls = 0;
let taskReviewCalls = 0;
let defineCalls = 0;
let workerRunCalls = 0;
let followRunCalls = 0;
let server, client, page;

const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const receiptOrText = (body) => {
  const text = toolText(body).at(-1);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((session) => window.friendPi.view(session), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const waitTask = (predicate, description) =>
  eventually(
    async () => {
      const task = (await state()).tasks.find((t) => t.id === created?.taskId);
      return task && predicate(task) && task;
    },
    description,
    30_000,
  );
const waitIdle = (id) =>
  eventually(async () => (await view(id)).session.status === 'idle', '主助理没有恢复空闲', 30_000);
const toolsOf = (session) =>
  session.messages.filter((m) => m.role === 'tool' && !m.error && !m.running).map((m) => m.tool);
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};

try {
  proof.sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256;
  server = await fixture((body, index) => {
    const names = toolNames(body);
    const user = lastUser(body);
    const call = latestCall(body);
    // A managed worker is the only session holding define_capability.
    if (names.includes('define_capability')) {
      assert.ok(names.includes('run_capability'), '托管 worker 缺少 run_capability');
      assert.ok(user.includes(goal), '托管 worker 未收到任务目标');
      if (call.startsWith('define_')) {
        defineReceipt = receipt(body);
        assert.equal(defineReceipt.id, capabilityId);
        assert.equal(defineReceipt.name, capabilityName);
        assert.equal(defineReceipt.version, 1);
        assert.equal(defineReceipt.testCount, capabilityTests.length);
        assert.equal(defineReceipt.enabled, true);
        workerRunCalls++;
        return tool('run_capability', { id: capabilityId, input: { values: [6, 7] } }, `run_${index}`);
      }
      if (call.startsWith('run_')) {
        workerRunReceipt = receipt(body);
        assert.equal(workerRunReceipt.id, capabilityId);
        assert.equal(workerRunReceipt.version, 1);
        assert.equal(workerRunReceipt.output, 42);
        return `已创建能力 ${capabilityId}（v${defineReceipt.version}），验算 6×7=${workerRunReceipt.output}。`;
      }
      defineCalls++;
      return tool(
        'define_capability',
        {
          id: capabilityId,
          name: capabilityName,
          description: capabilityDescription,
          code: capabilityCode,
          tests: capabilityTests,
          expectedVersion: 0,
        },
        `define_${index}`,
      );
    }
    assert.ok(names.includes('task_create'), '主助理缺少 task_create');
    assert.ok(!names.includes('define_capability'), '主助理不应拥有 define_capability');
    for (const reading of ['list_capabilities', 'inspect_capability', 'run_capability'])
      assert.ok(names.includes(reading), `主助理缺少读取工具 ${reading}`);
    const createSchema = body.tools?.find((entry) => entry.function.name === 'task_create')?.function
      .parameters;
    const mode = createSchema?.properties?.agentMode;
    assert.ok(mode, 'task_create 缺少 agentMode 字段');
    assert.ok(
      mode.const === 'create' || mode.enum?.includes('create'),
      'task_create.agentMode 必须支持 create',
    );
    if (user.includes('[Friend 任务事件]')) {
      const event = JSON.parse(user.split('[Friend 任务事件] ').at(-1))[0];
      if (call.startsWith('inspect_')) {
        inspectReceipt = receipt(body);
        assert.equal(inspectReceipt.status, 'review', '任务未进入待核验状态');
        assert.ok(Array.isArray(inspectReceipt.capabilityEvidence), 'task_inspect 缺少 capabilityEvidence');
        assert.equal(inspectReceipt.capabilityEvidence.length, 1);
        const [evidence] = inspectReceipt.capabilityEvidence;
        assert.equal(evidence.id, capabilityId);
        assert.equal(evidence.name, capabilityName);
        assert.equal(evidence.version, 1);
        assert.equal(evidence.testCount, capabilityTests.length);
        taskReviewCalls++;
        return tool(
          'task_review',
          {
            taskId: event.taskId,
            runId: inspectReceipt.runId,
            verdict: 'done',
            summary: '已核验乘积能力创建与验算成果。',
          },
          `review_${index}`,
        );
      }
      if (call.startsWith('review_')) {
        reviewReceipt = receiptOrText(body);
        return '乘积能力已创建并完成核验。';
      }
      taskInspectCalls++;
      return tool('task_inspect', { taskId: event.taskId }, `inspect_${index}`);
    }
    if (user.includes(followUpMarker)) {
      if (call.startsWith('run_')) {
        followRunReceipt = receipt(body);
        assert.equal(followRunReceipt.id, capabilityId);
        assert.equal(followRunReceipt.version, 1);
        assert.equal(followRunReceipt.output, expectedProduct);
        return `乘积是 ${followRunReceipt.output}。`;
      }
      followRunCalls++;
      return tool('run_capability', { id: capabilityId, input: { values: factors } }, `run_${index}`);
    }
    if (call.startsWith('create_')) {
      created = receipt(body);
      assert.ok(created.taskId, 'task_create 回执缺少 taskId');
      return '已派发乘积能力创建任务。';
    }
    assert.ok(user.includes(prompt), user);
    taskCreateCalls++;
    return tool('task_create', { agentMode: 'create', title, topic, goal }, `create_${index}`);
  });
  client = await isolatedApp(server, executable);
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  const owner = await eventually(async () => (await state()).assistantId, '助理未创建');
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill(prompt);
  await input.press('Enter');
  const done = await waitTask((task) => task.status === 'done', '能力创建任务未完成核验');
  await waitIdle(owner);
  assert.equal(done.id, created.taskId);
  const saved = await page.evaluate((id) => window.friendPi.inspectCapability(id), capabilityId);
  assert.deepEqual(saved.tests, capabilityTests);
  assert.equal(taskCreateCalls, 1);
  assert.equal(taskInspectCalls, 1);
  assert.equal(taskReviewCalls, 1);
  assert.equal(defineCalls, 1);
  assert.equal(workerRunCalls, 1);
  for (const [name, value] of Object.entries({
    created,
    defineReceipt,
    workerRunReceipt,
    inspectReceipt,
    reviewReceipt,
  }))
    assert.ok(value, `${name} 回执缺失`);
  const worker = await view(done.sessionId);
  assert.equal(worker.session.kind, 'task');
  assert.equal(worker.session.taskId, done.id);
  assert.ok(worker.session.managed);
  const workerTools = toolsOf(worker);
  assert.equal(workerTools.filter((name) => name === 'define_capability').length, 1);
  assert.equal(workerTools.filter((name) => name === 'run_capability').length, 1);
  const manager = await view(owner);
  const managerTools = toolsOf(manager);
  assert.equal(managerTools.filter((name) => name === 'task_create').length, 1);
  assert.ok(managerTools.includes('task_inspect'));
  assert.ok(managerTools.includes('task_review'));
  assert.ok(!managerTools.includes('define_capability'));
  const managerText = manager.messages.filter((m) => m.role === 'assistant' && m.text).at(-1)?.text ?? '';
  assert.ok(managerText.includes('核验'), managerText);
  await shot('01-capability-created');
  proof.checks.push(
    '主助理无 define_capability 且有读取工具，以 task_create(agentMode=create,title,topic,goal) 派发单个托管任务',
  );
  proof.checks.push(
    '托管 worker 以 expectedVersion=0 和 2 组不同 tests 创建能力；define 回执 version=1、testCount=2，run_capability 验算 42 后交付',
  );
  proof.checks.push(
    '主助理 task_inspect 实收 capabilityEvidence=[{id,name,version,testCount}]，随即 task_review 完成核验',
  );
  const beforeRestart = await state();
  const beforeTask = beforeRestart.tasks.find((task) => task.id === created.taskId);
  assert.ok(beforeTask, '重启前缺少任务记录');
  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await eventually(
    async () =>
      (await page.locator('.pi-manager-chat').isVisible()) || (await button('Doro助理').isVisible()),
    '等待恢复助理入口',
  );
  if (!(await page.locator('.pi-manager-chat').isVisible())) await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  const restoredOwner = await eventually(async () => (await state()).assistantId, '重启后助理未加载');
  const restored = await eventually(
    async () => {
      const snap = await state();
      const task = snap.tasks.find((t) => t.id === created.taskId);
      return task?.status === 'done' && { snap, task };
    },
    '重启后任务记录未保留',
    30_000,
  );
  assert.equal(restored.snap.tasks.length, beforeRestart.tasks.length);
  assert.equal(restored.task.id, beforeTask.id);
  assert.equal(restored.task.runs.length, beforeTask.runs.length);
  await shot('02-restarted');
  const beforeFollowTasks = restored.snap.tasks.map((t) => [t.id, t.runs.length]).sort();
  const followInput = page.getByRole('textbox', { name: '输入消息', exact: true });
  await followInput.fill(followUpPrompt);
  await followInput.press('Enter');
  const follow = await eventually(
    async () => {
      const session = await view(restoredOwner);
      if (session?.session?.status !== 'idle') return undefined;
      const last = session.messages?.filter((m) => m.role === 'assistant' && m.text).at(-1)?.text;
      return last?.includes(String(expectedProduct)) && { session, last };
    },
    '追问未返回正确随机乘积',
    30_000,
  );
  assert.equal(followRunCalls, 1);
  assert.equal(followRunReceipt.id, capabilityId);
  assert.equal(followRunReceipt.version, 1);
  assert.equal(followRunReceipt.output, expectedProduct);
  assert.ok(follow.last.includes(String(expectedProduct)), follow.last);
  assert.equal(taskCreateCalls, 1, '追问时不应新建任务');
  assert.equal(defineCalls, 1);
  assert.equal(workerRunCalls, 1);
  assert.ok(toolsOf(follow.session).includes('run_capability'));
  assert.ok(!toolsOf(follow.session).includes('define_capability'));
  assert.deepEqual((await state()).tasks.map((t) => [t.id, t.runs.length]).sort(), beforeFollowTasks);
  await shot('03-follow-up-reused');
  proof.checks.push(
    '重启后能力与任务保留；追问时主助理直接用 run_capability 得到正确随机乘积，未新建任务或执行轮次',
  );
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(error.stack || String(error));
  if (server?.errors.length) proof.errors.push(...server.errors);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client?.close();
  await server?.close();
}
