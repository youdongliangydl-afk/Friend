// Controlled Electron desktop acceptance: Doro dispatches ordinary PTC and standard worker modes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

const executable = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-doro-modes-desktop.mjs [App 可执行文件绝对路径]');
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const buildInfo = join(build, 'build-info.json');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'doro-modes');
mkdirSync(out, { recursive: true });
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256,
  packaged: !!executable,
  checks: [],
  screenshots: [],
  errors: [],
  evidence: [],
};

const ptcMarker = 'DORO_MODE_PTC_6207';
const standardMarker = 'DORO_MODE_STANDARD_3185';
const prompt =
  '请分别派发两个普通任务：一个用 PTC 模式验证代码计算 6×7，一个用标准模式列出工作目录。不要创建可复用能力。';
const goalPtc = `${ptcMarker} 使用可用工具完成环境验证，并在真实代码沙箱中执行 6*7，核对结果为 42。不要创建能力或文件。`;
const goalStandard = `${standardMarker} 直接使用文件列表工具查看当前工作目录。不要创建能力或文件。`;
const creationTools = ['define_capability'];

let createdPtc, createdStandard, codemodeText, listText;
let taskCreateCalls = 0;
let ptcCodemodeCalls = 0;
let standardListCalls = 0;
let server, client, page;

const toolResult = (body, id) =>
  body.messages.filter((message) => message.role === 'tool' && message.tool_call_id === id).at(-1);
const receipt = (message) => JSON.parse(textOf(message));
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((session) => window.friendPi.view(session), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const toolsOf = (session) =>
  session.messages.filter((m) => m.role === 'tool' && !m.error && !m.running).map((m) => m.tool);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};

function assertCodemode42(text) {
  assert.match(text, /^Script completed\nWall time /, '真实 codemode 应成功完成');
  const output = text.split('\nOutput:\n')[1]?.trim();
  assert.ok(output, 'codemode 缺少输出段');
  let value;
  try {
    value = JSON.parse(output);
  } catch {
    value = output;
  }
  assert.ok(value === 42 || value === '42', `codemode 6*7 应输出 42：${text}`);
}

try {
  server = await fixture((body, index) => {
    const names = toolNames(body);
    const user = lastUser(body);
    for (const name of creationTools) assert.ok(!names.includes(name), `当前会话不应拥有创造工具 ${name}`);

    // Ordinary task workers never hold task_create; Doro does.
    if (names.includes('task_create')) {
      const ptcResult = toolResult(body, 'create_ptc');
      const standardResult = toolResult(body, 'create_standard');
      if (ptcResult) {
        createdPtc = receipt(ptcResult);
        assert.ok(createdPtc.taskId, 'PTC task_create 回执缺少 taskId');
      }
      if (standardResult) {
        createdStandard = receipt(standardResult);
        assert.ok(createdStandard.taskId, '标准 task_create 回执缺少 taskId');
      }
      if (!ptcResult) {
        assert.ok(user.includes(prompt), '主助理未收到用户请求');
        assert.ok(names.includes('task_create'), '主助理缺少 task_create');
        taskCreateCalls++;
        return tool('task_create', { agentMode: 'ptc', title: 'PTC 模式验证', goal: goalPtc }, 'create_ptc');
      }
      if (!standardResult) {
        taskCreateCalls++;
        return tool(
          'task_create',
          { agentMode: 'standard', title: '标准模式列目录', goal: goalStandard },
          'create_standard',
        );
      }
      return '两个任务已派发。';
    }

    if (user.includes(ptcMarker)) {
      assert.ok(names.includes('codemode'), 'PTC 工作者缺少 codemode');
      assert.ok(names.includes('list'), 'PTC 工作者缺少直接 list');
      const result = toolResult(body, 'ptc_codemode');
      if (!result) {
        ptcCodemodeCalls++;
        return tool('codemode', { code: 'return 6 * 7;' }, 'ptc_codemode');
      }
      codemodeText = textOf(result);
      assertCodemode42(codemodeText);
      return 'PTC 工具执行完成。';
    }

    if (user.includes(standardMarker)) {
      assert.ok(names.includes('list'), '标准工作者缺少直接 list');
      assert.ok(!names.includes('codemode'), '标准工作者不应拥有 codemode');
      const result = toolResult(body, 'std_list');
      if (!result) {
        standardListCalls++;
        return tool('list', { path: '.' }, 'std_list');
      }
      listText = textOf(result);
      assert.ok(!/^error\b/i.test(listText.trim()), `标准 list 执行失败：${listText}`);
      return '标准工具执行完成。';
    }
    assert.fail(`无法识别会话角色：${user.slice(0, 120)}`);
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

  const tasks = await eventually(
    async () => {
      const snap = await state();
      const ptcTask = snap.tasks.find((task) => task.id === createdPtc?.taskId);
      const standardTask = snap.tasks.find((task) => task.id === createdStandard?.taskId);
      return ptcTask && standardTask && { snap, ptcTask, standardTask };
    },
    '未创建两个独立任务',
    30_000,
  );
  const settleWorker = async (sessionId, expectedTool) => {
    const settled = await eventually(
      async () => {
        const current = await view(sessionId);
        if (current.session.status === 'failed') throw new Error(current.session.error ?? '工作者失败');
        const ok = current.messages.some(
          (message) =>
            message.role === 'tool' && message.tool === expectedTool && !message.error && !message.running,
        );
        return current.session.status === 'idle' && !current.messages.some((m) => m.running) && ok && current;
      },
      `工作者未完成 ${expectedTool}`,
      30_000,
    );
    return settled;
  };
  const ptcSession = await settleWorker(tasks.ptcTask.sessionId, 'codemode');
  const standardSession = await settleWorker(tasks.standardTask.sessionId, 'list');

  assert.equal(tasks.snap.tasks.length, 2, '主助理不应额外创建任务');
  assert.notEqual(createdPtc.taskId, createdStandard.taskId);
  for (const [worker, taskId] of [
    [ptcSession, createdPtc.taskId],
    [standardSession, createdStandard.taskId],
  ]) {
    assert.equal(worker.session.kind, 'task');
    assert.equal(worker.session.taskId, taskId);
    assert.equal(worker.session.managed, true);
  }

  const ptcTools = toolsOf(ptcSession);
  assert.equal(ptcTools.filter((name) => name === 'codemode').length, 1, 'PTC 工作者应执行一次 codemode');
  assert.equal(ptcTools.filter((name) => name === 'list').length, 0);
  const standardTools = toolsOf(standardSession);
  assert.equal(standardTools.filter((name) => name === 'list').length, 1, '标准工作者应执行一次 list');
  assert.equal(standardTools.filter((name) => name === 'codemode').length, 0, '标准工作者不应执行 codemode');
  for (const name of creationTools) {
    assert.ok(!ptcTools.includes(name), `PTC 工作者不应执行 ${name}`);
    assert.ok(!standardTools.includes(name), `标准工作者不应执行 ${name}`);
  }
  assertCodemode42(codemodeText);
  assert.ok(typeof listText === 'string', '标准 list 应有工具回执');

  const currentSnapshot = await state();
  const workspaceOf = (sessionId, session) =>
    session.session.workspace ?? currentSnapshot.sessions?.find((item) => item.id === sessionId)?.workspace;
  const ptcWorkspace = workspaceOf(tasks.ptcTask.sessionId, ptcSession);
  const standardWorkspace = workspaceOf(tasks.standardTask.sessionId, standardSession);
  assert.ok(ptcWorkspace && standardWorkspace, '工作者会话缺少工作目录');
  assert.notEqual(ptcWorkspace, standardWorkspace, '两个工作者不应共享工作目录');
  assert.notEqual(ptcWorkspace, client.workspace, 'PTC 工作者应使用独立临时目录');
  assert.notEqual(standardWorkspace, client.workspace, '标准工作者应使用独立临时目录');
  for (const dir of [ptcWorkspace, standardWorkspace]) {
    assert.ok(dir.startsWith(client.root), `工作者目录不在隔离根内：${dir}`);
    assert.ok(existsSync(dir), `工作者临时目录不存在：${dir}`);
  }

  const manager = await eventually(
    async () => {
      const current = await view(owner);
      return toolsOf(current).filter((name) => name === 'task_create').length === 2 && current;
    },
    'Doro 未记录两个 task_create',
    15_000,
  );
  const managerTools = toolsOf(manager);
  assert.equal(
    managerTools.filter((name) => name === 'task_create').length,
    2,
    'Doro 应派发两个 task_create',
  );
  assert.ok(!managerTools.includes('define_capability'), 'Doro 不应创建能力');
  assert.equal(taskCreateCalls, 2);
  assert.equal(ptcCodemodeCalls, 1);
  assert.equal(standardListCalls, 1);
  await shot('01-doro-modes');
  proof.evidence.push({
    taskIds: [createdPtc.taskId, createdStandard.taskId],
    workspaces: [ptcWorkspace, standardWorkspace],
    ptcTools,
    standardTools,
    codemodeOutput: codemodeText,
    listOutput: listText.slice(0, 400),
  });
  proof.checks.push(
    'Doro 以两个普通 task_create 显式派发 agentMode=ptc 与 agentMode=standard，未创建能力或额外任务',
  );
  proof.checks.push('两个工作者均可直接使用 list、均无创造工具，且各自使用独立临时工作目录');
  proof.checks.push(
    'PTC 工作者真实执行 codemode 6*7 得到 42；标准工作者直接执行 list 且工具清单与记录均无 codemode',
  );
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  assert.equal(JSON.parse(readFileSync(buildInfo, 'utf8')).sourceSha256, proof.sourceSha256);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error.stack ?? error), ...(server?.errors ?? []));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client?.close();
  await server?.close();
}
