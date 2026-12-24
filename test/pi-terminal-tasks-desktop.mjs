#!/usr/bin/env node
// Isolated real Electron acceptance for the workbench 「终端任务」 panel.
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
  'terminal-tasks',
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

const prefix = 'TERMINAL-TASKS';
const prompts = {
  done: `${prefix} DONE 运行带输出的终端命令，核对终端任务区。`,
  timeout: `${prefix} TIMEOUT 运行 1 秒超时的命令。`,
  stop: `${prefix} STOP 运行 30 秒长命令，然后从终端任务区停止本轮。`,
};
const commands = {
  done: "sleep 6; printf 'TERMINAL_OK'",
  timeout: 'sleep 5',
  stop: 'sleep 30',
};
const doneTimeoutMs = 20_000;
const answers = {
  done: '终端任务完成，已核对 TERMINAL_OK。',
  timeout: '终端任务超时，状态为超时。',
};
let unexpected;

// The deterministic model only ever runs the declared sequence. Each run returns the
// real shell receipt to the model so the tool loop finishes without an external model.
const server = await fixture((body) => {
  const prompt = lastUser(body);
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const result = () => JSON.parse(toolText(body).at(-1));
  if (prompt === prompts.done) {
    if (!receipt)
      return tool('run_shell', { command: commands.done, timeoutMs: doneTimeoutMs }, 'terminal_done_call');
    assert.equal(receipt, 'terminal_done_call');
    const value = result();
    assert.equal(value.output, 'TERMINAL_OK');
    assert.equal(value.exitCode, 0);
    assert.equal(value.command, commands.done);
    assert.equal(value.timeoutMs, doneTimeoutMs);
    return answers.done;
  }
  if (prompt === prompts.timeout) {
    if (!receipt) return tool('run_shell', { command: commands.timeout, timeoutMs: 1000 }, 'terminal_timeout_call');
    assert.equal(receipt, 'terminal_timeout_call');
    const value = result();
    assert.equal(value.termination, 'timeout');
    assert.equal(value.exitCode, null);
    return answers.timeout;
  }
  if (prompt === prompts.stop) {
    if (!receipt) return tool('run_shell', { command: commands.stop, timeoutMs: 30_000 }, 'terminal_stop_call');
    assert.equal(receipt, 'terminal_stop_call');
    assert.equal(result().termination, 'abort');
    return '终端任务取消后的回执。';
  }
  unexpected = prompt;
  throw new Error('未声明的模型请求：' + prompt.slice(0, 200));
});

const harness = await isolatedApp(server, executable);
let app;
let page;
let session;
let stepName = '初始化';
const pageErrors = [];

const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const button = (name) => page.getByRole('button', { name, exact: true });
const panel = () => page.locator('aside[aria-label="工作台"]');
const overview = () => page.locator('aside[aria-label="工作台概览"]');
const terminal = () => panel().locator('section[aria-label="终端任务"]');
const sessionRow = (id) => page.locator(`[data-session-id="${id}"]`);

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

async function waitSettled(id) {
  return eventually(async () => {
    const current = await view(id);
    return ['idle', 'failed', 'interrupted'].includes(current.session.status) ? current : undefined;
  }, '会话未结束：' + id);
}

async function openWorkbench() {
  if (!(await panel().isVisible().catch(() => false)) && !(await overview().isVisible().catch(() => false)))
    await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).click();
  await eventually(
    async () => (await panel().isVisible().catch(() => false)) || (await overview().isVisible().catch(() => false)),
    '工作台未打开',
  );
}

async function showTerminalTab() {
  await openWorkbench();
  if (await overview().isVisible().catch(() => false)) {
    // An empty deck renders no tab bar: enter the expanded workbench first.
    await overview().getByRole('button', { name: /^工作台/ }).click();
    await panel().waitFor();
  }
  if (!(await terminal().isVisible().catch(() => false))) {
    const add = button('添加标签页');
    if (await add.isVisible().catch(() => false)) {
      await add.click();
      await page.getByRole('menuitem', { name: '进度', exact: true }).click();
    } else {
      await panel()
        .locator('nav[aria-label="工作台视图"]')
        .getByRole('button', { name: '进度', exact: true })
        .click();
    }
  }
  await terminal().waitFor();
}

try {
  await step('00 隔离启动并新建会话', async () => {
    ({ app, page } = await harness.launch());
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await button('新建会话').waitFor();
    await input().waitFor();
    const state = await snapshot();
    assert.ok(
      state.settings.profiles.some((profile) => profile.active && profile.model === model),
      '环境 fixture 模型应是活动模型',
    );
    const before = new Set(state.sessions.map((item) => item.id));
    await button('新建会话').click();
    session = await eventually(
      async () => (await snapshot()).sessions.find((item) => !before.has(item.id) && item.kind === 'chat'),
      '新建会话未持久化',
    );
    await sessionRow(session.id).locator('button[aria-current="true"]').waitFor();
    await input().waitFor();
    proof.sessionId = session.id;
    mark('isolated-launch');
  });

  await step('01 批准 run_shell 后运行中显示终端任务区', async () => {
    await send(prompts.done);
    await server.waitFor((body) => lastUser(body) === prompts.done, '模型未收到第一条终端命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: commands.done });
    await approval.waitFor();
    assert.match(await approval.innerText(), /执行终端命令/);
    await shot('01-approval');
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();

    const running = await eventually(async () => {
      const current = await view(session.id);
      return current.messages.find(
        (message) => message.tool === 'run_shell' && message.running && message.command === commands.done,
      );
    }, 'run_shell 未进入运行中');
    assert.equal(running.cwd, '.');
    assert.equal(running.timeoutMs, doneTimeoutMs);
    assert.ok(Number.isFinite(running.startedAt));
    assert.equal((await view(session.id)).pending.length, 0, '批准后 pending 应已清空');

    await openWorkbench();
    await overview().waitFor();
    const progress = overview().locator('.pwb-overview-progress');
    await eventually(
      async () => (await progress.innerText()).includes('终端 1 进行中'),
      '概览未显示终端 1 进行中',
    );
    assert.match(await progress.innerText(), /进度/);
    assert.equal(
      await progress.locator('.pwb-overview-empty').filter({ hasText: '终端任务 1 进行中' }).count(),
      1,
    );
    await shot('02-overview-running');
    mark('overview-running-terminal');

    await showTerminalTab();
    const item = terminal().locator('.pwb-terminal-item').filter({ hasText: commands.done });
    await item.waitFor();
    assert.equal(await item.getAttribute('data-running'), 'true');
    assert.equal(await item.locator('.pwb-terminal-main code').textContent(), commands.done);
    assert.equal(await item.locator('.pwb-terminal-main span').first().textContent(), '进行中');
    const meta = item.locator('.pwb-terminal-meta');
    assert.match(await meta.innerText(), /已运行\s*(?:不到 1 秒|\d+\s*秒)/);
    await eventually(
      async () => /已运行\s*\d+\s*秒/.test(await meta.innerText()),
      '运行中「已运行」用时未计时',
      5_000,
    );
    assert.match(await meta.innerText(), /超时 20 秒/);
    assert.equal(await meta.locator('span[title="工作目录 ."]').count(), 1);
    await item.getByRole('button', { name: '停止本轮', exact: true }).waitFor();
    await item.getByRole('button', { name: '定位会话', exact: true }).waitFor();
    assert.match(await item.locator('.pwb-terminal-wait').innerText(), /输出会在命令结束后显示/);
    assert.match(await terminal().locator('.pwb-terminals-heading').innerText(), /1 进行中 · 1 条/);
    await shot('03-terminal-running');
    mark('running-terminal-panel');
  });

  await step('02 命令结束显示用时、已完成与终端输出', async () => {
    const item = terminal().locator('.pwb-terminal-item').filter({ hasText: commands.done });
    await eventually(
      async () => (await item.locator('.pwb-terminal-main span').first().textContent()) === '已完成',
      '命令结束后终端任务未显示已完成',
      30_000,
    );
    assert.equal(await item.getAttribute('data-running'), 'false');
    assert.match(await item.innerText(), /用时\s*(?:不到 1 秒|\d+\s*秒)/);
    assert.match(await item.locator('pre.pwb-terminal-output').innerText(), /TERMINAL_OK/);

    const finished = (await view(session.id)).messages.find(
      (message) =>
        message.tool === 'run_shell' && message.command === commands.done && !message.running,
    );
    assert.ok(finished, '已完成记录应留在会话消息里');
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.outcome, 'ok');
    assert.equal(finished.error, false);
    assert.ok(finished.durationMs >= 6000, '记录应带真实用时');
    await shot('04-terminal-completed');
    mark('completed-terminal-panel');

    const card = panel()
      .locator('.pwb-card')
      .filter({ hasText: '执行终端命令' })
      .filter({ hasText: 'TERMINAL_OK' })
      .last();
    await card.waitFor();
    await card.locator('summary').filter({ hasText: '技术详情' }).click();
    const detail = card.locator('pre.pwb-output');
    await detail.waitFor({ state: 'visible' });
    assert.match(await detail.innerText(), /TERMINAL_OK/);
    mark('completed-workbench-body');

    await page.getByText(answers.done, { exact: true }).first().waitFor();
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
  });

  await step('03 1 秒超时显示「超时」而不是「待核实」', async () => {
    await send(prompts.timeout);
    await server.waitFor((body) => lastUser(body) === prompts.timeout, '模型未收到超时命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: commands.timeout });
    await approval.waitFor();
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    const item = terminal().locator('.pwb-terminal-item').filter({ hasText: commands.timeout });
    await item.waitFor();
    await eventually(
      async () => (await item.locator('.pwb-terminal-main span').first().textContent()) === '超时',
      '1 秒超时后终端任务未显示「超时」',
      20_000,
    );
    const text = await item.innerText();
    assert.ok(!text.includes('待核实'), '超时不应显示待核实');
    assert.match(text, /用时\s*(?:不到 1 秒|\d+\s*秒)/);
    assert.match(text, /超时 1 秒/);
    const timedOut = (await view(session.id)).messages.find(
      (message) =>
        message.tool === 'run_shell' && message.command === commands.timeout && !message.running,
    );
    assert.ok(timedOut, '超时记录应留在会话消息里');
    assert.equal(timedOut.termination, 'timeout');
    assert.equal(timedOut.outcome, 'unknown');
    assert.equal(timedOut.exitCode, null);
    await shot('05-terminal-timeout');
    mark('timeout-status');

    await page.getByText(answers.timeout, { exact: true }).first().waitFor();
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
  });

  await step('04 长命令运行中停止本轮，立即变为已取消', async () => {
    await send(prompts.stop);
    await server.waitFor((body) => lastUser(body) === prompts.stop, '模型未收到长命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: commands.stop });
    await approval.waitFor();
    const approvedAt = Date.now();
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    const item = terminal().locator('.pwb-terminal-item').filter({ hasText: commands.stop });
    await item.waitFor();
    await eventually(
      async () => (await item.locator('.pwb-terminal-main span').first().textContent()) === '进行中',
      '长命令未显示进行中',
      10_000,
    );
    await item.getByRole('button', { name: '停止本轮', exact: true }).click();
    const stoppedAt = Date.now();
    await eventually(
      async () => (await item.locator('.pwb-terminal-main span').first().textContent()) === '已取消',
      '停止本轮后终端任务未变为已取消',
      15_000,
    );
    const stopElapsed = Date.now() - stoppedAt;
    assert.ok(
      stopElapsed < 12_000 && Date.now() - approvedAt < 25_000,
      '停止本轮不应继续等待 30 秒长命令：' + stopElapsed + 'ms',
    );
    assert.match(await item.innerText(), /用时\s*(?:不到 1 秒|\d+\s*秒)/);
    assert.ok(!(await item.innerText()).includes('待核实'));
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'interrupted');
    const stopped = settled.messages.find(
      (message) => message.tool === 'run_shell' && message.command === commands.stop && !message.running,
    );
    assert.ok(stopped, '取消记录应留在会话消息里');
    assert.equal(stopped.outcome, 'cancelled');
    assert.equal(stopped.termination, 'abort');
    assert.ok(stopped.durationMs < 15_000, '停止后记录的用时不应接近 30 秒');
    proof.stopElapsedMs = stopElapsed;
    proof.stopDurationMs = stopped.durationMs;
    await shot('06-terminal-cancelled');
    mark('stop-cancelled');
  });

  await step('05 同一 isolate 重启后终端记录仍带命令与状态', async () => {
    await harness.closeWindow();
    ({ app, page } = await harness.launch());
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await button('新建会话').waitFor();
    await input().waitFor();
    const row = sessionRow(session.id);
    await row.waitFor();
    if (!(await row.locator('button[aria-current="true"]').count())) {
      await row.locator('button').first().click();
      await row.locator('button[aria-current="true"]').waitFor();
    }
    await input().waitFor();
    await showTerminalTab();
    const items = terminal().locator('.pwb-terminal-item');
    await eventually(async () => (await items.count()) === 3, '重启后终端任务记录数不是 3');
    for (const [command, status] of [
      [commands.done, '已完成'],
      [commands.timeout, '超时'],
      [commands.stop, '已取消'],
    ]) {
      const item = items.filter({ hasText: command });
      assert.equal(
        await item.locator('.pwb-terminal-main span').first().textContent(),
        status,
        '重启后状态：' + command,
      );
    }
    assert.match(await terminal().innerText(), /TERMINAL_OK/);
    await shot('07-terminal-relaunched');
    mark('relaunch-records');
  });

  assert.deepEqual(pageErrors, [], '渲染进程未捕获异常');
  assert.deepEqual(server.errors, [], '回环模型错误');
  assert.deepEqual(server.blocked, [], '隔离测试未预期网络访问');
  assert.equal(unexpected, undefined, '未声明的模型请求');
  proof.requestCount = server.requests.length;
  proof.passed = true;
  proof.finishedAt = new Date().toISOString();
  console.log('PASS 终端任务：批准、运行中用时、完成输出、超时、停止本轮、重启记录');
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
  console.log('终端任务验收证据：' + output);
}
