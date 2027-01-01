#!/usr/bin/env node
// Isolated real Electron acceptance for the cross-session 「终端任务」 overview.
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
  tool,
  toolText,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')),
  'terminal-overview',
);
mkdirSync(output, { recursive: true });
const buildDirectory = executable
  ? resolve(dirname(executable), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const build = JSON.parse(readFileSync(join(buildDirectory, 'build-info.json'), 'utf8'));
const proof = {
  passed: false,
  sourceSha256: build.sourceSha256,
  startedAt: new Date().toISOString(),
  executable: executable ?? 'dist-pi/main.cjs',
  checks: {},
  screenshots: [],
  errors: [],
  steps: [],
};
const mark = (name) => {
  proof.checks[name] = true;
};

const prefix = 'TERMINAL-OVERVIEW';
const prompts = {
  a: `${prefix} A 运行长终端命令，核对跨会话总览。`,
  b: `${prefix} B 运行长终端命令，核对跨会话总览。`,
};
const command = 'sleep 30';
const timeoutMs = 30_000;
const cwd = 'terminal-cwd';
const titles = { a: '终端总览 A', b: '终端总览 B' };
const calls = { a: 'terminal_overview_a_call', b: 'terminal_overview_b_call' };
let unexpected;

// The deterministic model only runs this declared shell request. Return the real shell
// receipt to the model if an abort lets it request a follow-up turn.
const server = await fixture((body) => {
  const prompt = lastUser(body);
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const side = prompt === prompts.a ? 'a' : prompt === prompts.b ? 'b' : undefined;
  if (side) {
    if (!receipt) return tool('run_shell', { command, cwd, timeoutMs }, calls[side]);
    assert.equal(receipt, calls[side], '终端回执应属于同一会话');
    const value = JSON.parse(toolText(body).at(-1));
    assert.equal(value.command, command);
    assert.equal(value.cwd, cwd);
    assert.equal(value.termination, 'abort');
    return '终端任务已停止。';
  }
  unexpected = prompt;
  throw new Error('未声明的模型请求：' + String(prompt).slice(0, 200));
});

const harness = await isolatedApp(server, executable);
let app;
let page;
let stepName = '初始化';
const pageErrors = [];

const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const button = (name) => page.getByRole('button', { name, exact: true });
const trigger = () => page.getByRole('button', { name: '终端任务', exact: true });
const dialog = () => page.getByRole('dialog', { name: '终端任务' });
const visibleChat = (id) =>
  page.locator(`.pi-chat-area:not(.pi-side-chat)[data-visible-session="${id}"]`);
const sessionRow = (id) => page.locator(`.pi-session-row[data-session-id="${id}"]`);

async function shot(name) {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
}

async function step(name, run) {
  stepName = name;
  const started = Date.now();
  console.log('RUN ', name);
  try {
    await run();
    proof.steps.push({ name, passed: true, durationMs: Date.now() - started });
    console.log('PASS', name);
  } catch (error) {
    proof.steps.push({ name, passed: false, durationMs: Date.now() - started });
    throw error;
  }
}

async function send(text) {
  await input().fill(text);
  await button('发送').click();
}

async function newChat() {
  const before = new Set((await snapshot()).sessions.map((item) => item.id));
  await button('新建会话').click();
  const created = await eventually(
    async () =>
      (await snapshot()).sessions.find((item) => !before.has(item.id) && item.kind === 'chat'),
    '新建会话未持久化',
  );
  await eventually(
    async () => (await snapshot()).sessions.some((item) => item.id === created.id),
    '新会话未出现在快照',
  );
  await input().waitFor();
  await visibleChat(created.id).waitFor();
  return created;
}

async function setTitle(id, title) {
  await act({ type: 'update', id, patch: { title } });
  await eventually(
    async () => (await snapshot()).sessions.find((item) => item.id === id)?.title === title,
    '会话标题未更新：' + title,
  );
}

try {
  await step('00 隔离启动与空态总览', async () => {
    ({ app, page } = await harness.launch());
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await button('新建会话').waitFor();
    await input().waitFor();
    const state = await snapshot();
    assert.ok(
      state.settings.profiles.some((profile) => profile.active && profile.model === model),
      '环境 fixture 模型应是活动模型',
    );
    assert.deepEqual(state.terminalTasks ?? [], [], '空态快照不应包含终端任务');
    await trigger().waitFor();
    assert.equal(await trigger().isVisible(), true);
    assert.equal(await trigger().locator('.pi-terminal-overview-count').count(), 0);
    await trigger().click();
    await dialog().waitFor();
    assert.equal(await dialog().getAttribute('role'), 'dialog');
    assert.equal(await dialog().getAttribute('aria-labelledby'), 'pi-terminal-overview-title');
    assert.equal(await dialog().getAttribute('aria-modal'), 'true');
    assert.equal(await dialog().getByRole('heading', { level: 2 }).innerText(), '终端任务');
    assert.equal(await dialog().locator('.pi-terminal-overview-row').count(), 0);
    await eventually(async () => (await dialog().innerText()).includes('暂无运行的终端任务'), '空态文案缺失');
    await shot('01-empty');
    mark('empty-state');
    await dialog().getByRole('button', { name: '关闭终端任务', exact: true }).click();
    await dialog().waitFor({ state: 'detached' });
    mark('isolated-launch');
  });

  let A;
  let B;
  let runningA;
  let runningB;

  await step('01 新建 A：等待批准时总览已包含 A（state=approval）', async () => {
    A = await newChat();
    proof.sessionA = A.id;
    mkdirSync(join(A.workspace, cwd), { recursive: true });
    await setTitle(A.id, titles.a);
    await send(prompts.a);
    await server.waitFor((body) => lastUser(body) === prompts.a, '模型未收到 A 的终端命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: command });
    await approval.waitFor();
    assert.match(await approval.innerText(), /执行终端命令/);

    const observed = await eventually(async () => {
      const tasks = (await snapshot()).terminalTasks ?? [];
      const task = tasks.find((item) => item.sessionId === A.id);
      return task?.state === 'approval' ? { task, count: tasks.length } : undefined;
    }, 'A 等待批准时 snapshot.terminalTasks 未包含 state=approval 的 A');
    proof.approvalObservation = {
      included: true,
      state: observed.task.state,
      taskCount: observed.count,
    };
    assert.equal(observed.task.sessionTitle, titles.a);
    assert.equal(observed.task.command, command);
    assert.equal(observed.task.cwd, cwd);
    assert.equal(observed.task.timeoutMs, timeoutMs);
    assert.ok(Number.isFinite(observed.task.startedAt));
    const pendingMessage = (await view(A.id)).messages.find(
      (item) => item.tool === 'run_shell' && item.running === true && item.callId === calls.a,
    );
    await eventually(async () => (await trigger().getAttribute('aria-description'))?.includes('等待批准'), '未提示等待批准');
    assert.equal(await trigger().locator('.pi-terminal-overview-count').isVisible(), false);
    assert.ok(pendingMessage, '等待批准时 view 应有 callId 对应的 run_shell 消息');
    assert.equal(observed.task.messageId, pendingMessage.id);
    assert.equal(observed.task.startedAt, pendingMessage.startedAt);
    await shot('02-approval');
    mark('approval-state');

    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    runningA = await eventually(async () => {
      const current = await view(A.id);
      return current.messages.find(
        (item) => item.tool === 'run_shell' && item.running === true && item.command === command,
      );
    }, 'A 批准后 run_shell 未进入运行中');
    assert.equal(runningA.cwd, cwd);
    assert.equal(runningA.timeoutMs, timeoutMs);
    assert.ok(Number.isFinite(runningA.startedAt));
    assert.equal((await view(A.id)).pending.length, 0, '批准后 pending 应已清空');
    await eventually(async () => {
      const task = ((await snapshot()).terminalTasks ?? []).find((item) => item.sessionId === A.id);
      return task?.state === 'running';
    }, '批准后 A 的总览状态未变为 running');
    mark('approval-running');
  });

  await step('02 新建 B 并批准：快照有 2 条运行中任务，侧栏有运行蓝点', async () => {
    B = await newChat();
    proof.sessionB = B.id;
    mkdirSync(join(B.workspace, cwd), { recursive: true });
    await setTitle(B.id, titles.b);
    await send(prompts.b);
    await server.waitFor((body) => lastUser(body) === prompts.b, '模型未收到 B 的终端命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: command });
    await approval.waitFor();
    await eventually(async () => {
      const tasks = (await snapshot()).terminalTasks ?? [];
      return (
        tasks.find((item) => item.sessionId === A.id)?.state === 'running' &&
        tasks.find((item) => item.sessionId === B.id)?.state === 'approval'
      );
    }, 'A 运行中、B 待批准未同时出现在 snapshot.terminalTasks');
    mark('approval-b-state');
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    runningB = await eventually(async () => {
      const current = await view(B.id);
      return current.messages.find(
        (item) => item.tool === 'run_shell' && item.running === true && item.command === command,
      );
    }, 'B 批准后 run_shell 未进入运行中');

    const tasks = await eventually(async () => {
      const current = (await snapshot()).terminalTasks ?? [];
      return current.length === 2 && current.every((item) => item.state === 'running')
        ? current
        : undefined;
    }, 'snapshot.terminalTasks 应恰好有 2 条 running 任务');
    assert.deepEqual(
      tasks.map((item) => item.sessionId).sort(),
      [A.id, B.id].sort(),
      'terminalTasks 应覆盖 A 与 B',
    );
    for (const [side, session, running] of [
      ['a', A, runningA],
      ['b', B, runningB],
    ]) {
      const task = tasks.find((item) => item.sessionId === session.id);
      assert.ok(task, 'terminalTasks 缺少会话 ' + side);
      assert.equal(task.sessionTitle, titles[side]);
      assert.equal(task.messageId, running.id);
      assert.equal(task.command, command);
      assert.equal(task.cwd, cwd);
      assert.equal(task.timeoutMs, timeoutMs);
      assert.equal(task.startedAt, running.startedAt);
      assert.equal(task.state, 'running');
      assert.ok(Number.isFinite(task.startedAt));
    }
    assert.deepEqual(
      tasks.map((item) => item.startedAt),
      [...tasks].sort((left, right) => left.startedAt - right.startedAt).map((item) => item.startedAt),
      'terminalTasks 应按 startedAt 升序排列',
    );
    mark('two-running-summary');

    await trigger().waitFor({ state: 'visible' });
    assert.equal(await trigger().getAttribute('aria-expanded'), 'false');
    const badge = trigger().locator('.pi-terminal-overview-count');
    await badge.waitFor();
    assert.equal(await badge.getAttribute('data-running'), '2');
    const dot = await badge.boundingBox();
    assert.ok(dot && dot.width === 6 && dot.height === 6, '运行状态应为 6px 蓝点');
    assert.equal(await badge.getAttribute('aria-label'), '2 个运行中');
    assert.equal(await page.locator('[aria-label="2 个运行中"]').count(), 1);
    mark('sidebar-badge');
    await shot('03-two-running-sidebar');
  });

  await step('03 在 B 打开总览：焦点、宽度、当前行保持终端与点击 A 行切换', async () => {
    await visibleChat(B.id).waitFor();

    // Keep the built-in terminal panel open while choosing the current session row.
    // A redundant select(B.id) would call setTerminalState('closed') and hide it.
    await button('终端').click();
    const term = page.locator('.pi-terminal');
    await term.waitFor();
    await term.locator('.pi-terminal[data-state=ready]').waitFor();
    assert.equal(await button('终端').getAttribute('aria-pressed'), 'true');

    await trigger().click();
    let panel = dialog();
    await panel.waitFor();
    assert.equal(await panel.getAttribute('role'), 'dialog');
    assert.equal(await panel.getAttribute('aria-labelledby'), 'pi-terminal-overview-title');
    assert.equal(await panel.getByRole('heading', { level: 2 }).innerText(), '终端任务');

    const close = panel.locator('.pi-terminal-overview-close');
    await eventually(
      () => close.evaluate((el) => document.activeElement === el),
      '打开 dialog 后焦点未移到关闭按钮',
    );
    mark('dialog-focus-close');
    await page.keyboard.press('Shift+Tab');
    await eventually(
      () => panel.evaluate((root) => root.contains(document.activeElement)),
      'Shift+Tab 后焦点不在 dialog 内',
    );
    mark('dialog-focus-trap');

    const { width, viewport } = await panel.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      viewport: window.innerWidth,
    }));
    proof.dialogWidth = width;
    assert.ok(Math.abs(width - Math.min(349, viewport - 24)) <= 1, '就地概览宽度异常 ' + width);
    const source = await trigger().boundingBox();
    const box = await panel.boundingBox();
    assert.ok(source && box && box.x <= source.x && box.x + box.width >= source.x + source.width &&
      box.y >= source.y + source.height && box.y <= source.y + source.height + 10, '弹层应紧邻终端入口');
    mark('dialog-width');

    await shot('04-overview-two-running');

    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    await eventually(
      () => trigger().evaluate((el) => document.activeElement === el),
      'Escape 关闭后焦点未回到触发按钮',
    );
    assert.equal(await trigger().getAttribute('aria-expanded'), 'false');
    assert.equal(await term.isVisible(), true, 'Escape 应只关闭 dialog，不应影响内置终端');
    mark('dialog-escape-returns-trigger');

    await trigger().click();
    panel = dialog();
    await panel.waitFor();
    assert.match(await panel.innerText(), /2 个运行中/);
    assert.equal(await panel.locator('.pi-terminal-overview-row').count(), 2);

    for (const [side, session] of [
      ['a', A],
      ['b', B],
    ]) {
      const row = panel.locator(`.pi-terminal-overview-row[data-terminal-session="${session.id}"]`);
      await row.waitFor();
      const running = side === 'a' ? runningA : runningB;
      assert.equal(await row.getAttribute('data-terminal-message'), running.id);
      assert.equal(await row.getAttribute('data-terminal-state'), 'running');
      const text = await row.innerText();
      assert.ok(text.includes(titles[side]), '总览行缺少会话标题：' + side);
      assert.ok(text.includes(command), '总览行缺少命令：' + side);
      assert.match(text, /运行中/);
      assert.match(text, /已运行\s*(?:不到 1 秒|\d+\s*秒)/);
      assert.match(text, /超时 30 秒/);
      assert.equal(
        await row.locator(`span[title="工作目录 ${cwd}"]`).count(),
        1,
        '总览行缺少 cwd：' + side,
      );
    }
    assert.equal(
      await panel.locator('.pi-terminal-overview-row.is-current').getAttribute('data-terminal-session'),
      B.id,
      'B 选中时当前会话行应标记 B',
    );
    mark('overview-two-rows');

    await panel.locator('.pi-terminal-overview-row.is-current').click();
    await panel.waitFor({ state: 'detached' });
    await visibleChat(B.id).waitFor();
    assert.equal(
      await page.locator('.pi-chat-area:not(.pi-side-chat)').getAttribute('data-visible-session'),
      B.id,
      '点击当前会话行后仍应停留在 B',
    );
    const stillB = await view(B.id);
    assert.ok(
      stillB.messages.some(
        (item) => item.tool === 'run_shell' && item.running === true && item.command === command,
      ),
      '点击当前会话行后 B 的 run_shell 仍应 running',
    );
    assert.equal(await term.isVisible(), true, '点击当前会话行不应调用 select 关闭内置终端');
    assert.equal(await button('终端').getAttribute('aria-pressed'), 'true');
    mark('current-row-keeps-b');
    mark('current-row-keeps-terminal');

    await trigger().click();
    panel = dialog();
    await panel.waitFor();
    const rowA = panel.locator(`.pi-terminal-overview-row[data-terminal-session="${A.id}"]`);
    await rowA.click();
    await panel.waitFor({ state: 'detached' });
    await visibleChat(A.id).waitFor();
    await eventually(
      async () => (await visibleChat(A.id).innerText()).includes('正在执行终端命令'),
      '切换到 A 后未显示正在执行的终端命令',
      10_000,
    );
    const currentA = await view(A.id);
    assert.ok(
      currentA.messages.some(
        (item) => item.tool === 'run_shell' && item.running === true && item.command === command,
      ),
      '切换到 A 后 running run_shell 仍应存在',
    );
    await shot('05-switched-to-a-running');
    mark('row-switch-session');

    await sessionRow(B.id).locator('button').first().click();
    await visibleChat(B.id).waitFor();
    await eventually(
      async () => (await visibleChat(B.id).innerText()).includes('正在执行终端命令'),
      '切回 B 后未显示正在执行的终端命令',
      10_000,
    );
    assert.equal(await dialog().count(), 0, '切换会话后总览不应自动重新打开');
    mark('switch-back-b');
  });

  await step('04 停止 A/B：terminalTasks 清空、badge 消失并可看到空态', async () => {
    await act({ type: 'stop', id: A.id });
    await act({ type: 'stop', id: B.id });
    await eventually(async () => {
      const state = await snapshot();
      return (
        (state.terminalTasks ?? []).length === 0 &&
        state.sessions.find((item) => item.id === A.id)?.status === 'interrupted' &&
        state.sessions.find((item) => item.id === B.id)?.status === 'interrupted'
      );
    }, '停止后 terminalTasks 未清空或会话未进入 interrupted', 15_000);
    for (const id of [A.id, B.id]) {
      const current = await view(id);
      assert.ok(
        !current.messages.some((item) => item.tool === 'run_shell' && item.running === true),
        '停止后仍有 running 的 run_shell 消息：' + id,
      );
      assert.equal(current.pending.length, 0);
    }
    await eventually(
      async () => (await trigger().locator('.pi-terminal-overview-count').count()) === 0,
      '停止后侧栏蓝点未消失',
    );
    assert.equal(await page.locator('[aria-label="2 个运行中"]').count(), 0);
    mark('stopped-clears-summary');
    mark('badge-clears');

    await trigger().click();
    const panel = dialog();
    await panel.waitFor();
    assert.equal(await panel.locator('.pi-terminal-overview-row').count(), 0);
    await eventually(async () => (await panel.innerText()).includes('暂无运行的终端任务'), '停止后未显示空态');
    await shot('06-empty-after-stop');
    mark('empty-after-stop');
    await panel.getByRole('button', { name: '关闭终端任务', exact: true }).click();
    await panel.waitFor({ state: 'detached' });
  });

  assert.deepEqual(pageErrors, [], '渲染进程未捕获异常');
  assert.deepEqual(server.errors, [], '回环模型错误');
  assert.deepEqual(server.blocked, [], '隔离测试未预期网络访问');
  assert.equal(unexpected, undefined, '未声明的模型请求');
  proof.requestCount = server.requests.length;
  proof.passed = true;
  proof.finishedAt = new Date().toISOString();
  console.log('PASS 跨会话终端任务总览：approval/running 两条、点行切换、停止后清空');
} catch (error) {
  proof.errors.push(String(error?.stack ?? error));
  proof.failedStep = stepName;
  proof.finishedAt = new Date().toISOString();
  console.error(error);
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  proof.finishedAt ||= new Date().toISOString();
  proof.fixtureErrors = server.errors;
  proof.blocked = server.blocked;
  proof.rendererErrors = pageErrors;
  try {
    await harness.close();
  } catch (error) {
    proof.errors.push('cleanup: ' + String(error));
    process.exitCode = 1;
  }
  await server.close();
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  console.log('终端总览验收证据：' + output);
}
