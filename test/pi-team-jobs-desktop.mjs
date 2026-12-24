#!/usr/bin/env node
// Isolated real Electron acceptance for shared team tasks and background shell jobs.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
  toolText,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const output = join(
  resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')),
  'team-jobs',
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

const firstSubject = '调研共享任务';
const secondSubject = '复核依赖任务';
const jobCommand = 'printf FRIEND_LIVE_JOB; sleep 45';
const prompts = {
  tasks: 'TEAM 创建两项存在依赖的共享任务。',
  job: 'JOB 启动无害后台命令。',
  chat: 'CHAT 后台命令运行期间继续聊天。',
  after: 'AFTER 后台命令终止后继续聊天。',
  off: 'OFF 关闭共享任务开关后核对工具清单。',
  iso: 'ISO 在独立会话中核对适用工具。',
};
let startedJob;
let unexpected;

const server = await fixture((body) => {
  const prompt = lastUser(body);
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const result = () => JSON.parse(toolText(body).at(-1));
  const names = toolNames(body);
  const hasTeamTools = names.some((name) => name.startsWith('team_task_'));
  if (prompt === prompts.tasks) {
    assert.ok(hasTeamTools, '开启 teamEnabled 后普通会话应提供共享任务工具');
    assert.ok(names.includes('start_job'), '普通会话应提供后台命令工具');
    if (!receipt)
      return tool(
        'team_task_create',
        { subject: firstSubject, description: '先完成调研', blocked_by: [] },
        'team_task_one',
      );
    if (receipt === 'team_task_one') {
      const created = result();
      assert.equal(created.subject, firstSubject);
      assert.deepEqual(created.blocked_by, []);
      return tool(
        'team_task_create',
        { subject: secondSubject, description: '依赖第一项完成', blocked_by: [created.id] },
        'team_task_two',
      );
    }
    assert.equal(receipt, 'team_task_two');
    const created = result();
    assert.equal(created.subject, secondSubject);
    assert.equal(created.blocked_by.length, 1);
    return '共享任务已创建，第二项等待第一项。';
  }
  if (prompt === prompts.job) {
    assert.ok(names.includes('start_job'), '普通会话应提供 start_job');
    if (!receipt) return tool('start_job', { command: jobCommand }, 'job_start_one');
    assert.equal(receipt, 'job_start_one');
    const started = result();
    assert.equal(started.status, 'running');
    assert.equal(started.command, jobCommand);
    assert.match(started.jobId, /^[0-9a-f-]{36}$/);
    startedJob = started;
    return '后台命令已批准并开始运行。';
  }
  if (prompt === prompts.chat) {
    assert.ok(names.includes('start_job'), '后台命令运行期间聊天轮次仍有 start_job');
    assert.ok(hasTeamTools, '共享任务工具在开关打开时仍可用');
    return '后台命令运行期间，聊天轮次正常完成。';
  }
  if (prompt === prompts.after) return '后台命令终止后，主会话仍可继续聊天。';
  if (prompt === prompts.off) {
    assert.ok(!hasTeamTools, '关闭 teamEnabled 后模型不应再收到共享任务工具');
    assert.ok(names.includes('start_job'), '关闭共享任务开关不影响后台命令工具');
    return '共享任务开关已关闭。';
  }
  if (prompt === prompts.iso) {
    assert.ok(!hasTeamTools, '关闭开关后隔离会话同样没有共享任务工具');
    assert.ok(names.includes('start_job'), '隔离会话仍有后台命令工具');
    return '隔离会话聊天正常。';
  }
  unexpected = prompt;
  throw new Error('未声明的模型请求：' + String(prompt).slice(0, 200));
});

const harness = await isolatedApp(server, executable);
let page;
let session;
let isolated;
let stepName = '初始化';
const pageErrors = [];

const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const button = (name) => page.getByRole('button', { name, exact: true });
const panel = () => page.locator('aside[aria-label="工作台"]');
const overview = () => page.locator('aside[aria-label="工作台概览"]');
const teamBoard = () => page.locator('section[aria-label="共享任务板"]');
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
  if (
    !(await panel()
      .isVisible()
      .catch(() => false)) &&
    !(await overview()
      .isVisible()
      .catch(() => false))
  )
    await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).click();
  await eventually(
    async () =>
      (await panel()
        .isVisible()
        .catch(() => false)) ||
      (await overview()
        .isVisible()
        .catch(() => false)),
    '工作台未打开',
  );
}

async function showOverview() {
  await openWorkbench();
  if (
    await panel()
      .isVisible()
      .catch(() => false)
  )
    await page.locator('button[title="返回概览"]:visible').first().click();
  await overview().waitFor();
}

async function newChatSession(known) {
  const before = new Set((await snapshot()).sessions.map((item) => item.id));
  await button('新建会话').click();
  const created = await eventually(async () => {
    const state = await snapshot();
    return (
      state.sessions.find((item) => !before.has(item.id) && item.kind === 'chat' && !known.has(item.id)) ??
      undefined
    );
  }, '新建会话未持久化');
  await sessionRow(created.id).locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
  return created;
}

async function expectTeamBoard(firstId, secondId) {
  await showOverview();
  await eventually(async () => (await teamBoard().count()) === 1, '工作台概览未显示共享任务板');
  const board = teamBoard();
  assert.match(await board.innerText(), /共享任务板 · 0\/2/);
  const progress = board.locator('progress[aria-label="共享任务进度"]');
  assert.equal(await progress.getAttribute('value'), '0');
  assert.equal(await progress.getAttribute('max'), '2');
  const rows = board.locator('li[data-state]');
  await eventually(async () => (await rows.count()) === 2, '共享任务板行数不是 2');
  assert.equal(await rows.nth(0).getAttribute('data-state'), 'pending');
  assert.equal(await rows.nth(1).getAttribute('data-state'), 'pending');
  assert.match(await rows.nth(0).innerText(), new RegExp(firstSubject));
  assert.match(await rows.nth(1).innerText(), new RegExp(secondSubject));
  const blockers = await rows.nth(1).locator('small').innerText();
  assert.ok(blockers.includes('等待 ' + firstSubject), '第二项应显示等待第一项：' + blockers);
  assert.ok(firstId && secondId, '应已记录两项共享任务 ID');
}

try {
  await step('00 隔离启动、打开开关并新建普通会话', async () => {
    ({ page } = await harness.launch());
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await button('新建会话').waitFor();
    await input().waitFor();
    await page.evaluate(() =>
      window.friendPi.act({
        type: 'settings',
        patch: { desktop: { teamEnabled: true, childDepth: 2 } },
      }),
    );
    await eventually(async () => {
      const desktop = (await snapshot()).settings.desktop;
      return desktop?.teamEnabled === true && desktop?.childDepth === 2;
    }, '偏好未保存 teamEnabled=true, childDepth=2');
    session = await newChatSession(new Set());
    assert.equal(session.kind, 'chat');
    proof.sessionId = session.id;
    mark('isolated-launch-and-prefs');
  });

  await step('01 普通会话调用 team_task_create 两次并建立依赖', async () => {
    await send(prompts.tasks);
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
    const tasks = settled.teamTasks;
    assert.ok(Array.isArray(tasks) && tasks.length === 2, '应持久化两项共享任务');
    const [first, second] = tasks;
    assert.equal(first.subject, firstSubject);
    assert.equal(first.status, 'pending');
    assert.deepEqual(first.blocked_by, []);
    assert.equal(second.subject, secondSubject);
    assert.equal(second.status, 'pending');
    assert.deepEqual(second.blocked_by, [first.id]);
    proof.teamTaskIds = tasks.map((task) => task.id);
    await page.getByText('共享任务已创建，第二项等待第一项。', { exact: true }).first().waitFor();
    mark('team-tasks-created');
  });

  await step('02 工作台概览显示共享任务板与阻塞依赖', async () => {
    await expectTeamBoard(proof.teamTaskIds[0], proof.teamTaskIds[1]);
    await shot('01-team-board');
    mark('team-board-dependency');
  });

  await step('03 同一隔离目录重启后共享任务板与依赖保留', async () => {
    await harness.closeWindow();
    ({ page } = await harness.launch());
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
    const tasks = (await view(session.id)).teamTasks;
    assert.ok(Array.isArray(tasks) && tasks.length === 2, '重启后应读回两项共享任务');
    assert.deepEqual(tasks[1].blocked_by, [tasks[0].id]);
    await expectTeamBoard(proof.teamTaskIds[0], proof.teamTaskIds[1]);
    await shot('02-team-board-relaunch');
    mark('team-board-relaunch');
  });

  await step('04 start_job 经用户批准后台运行并返回 jobId', async () => {
    await send(prompts.job);
    await server.waitFor((body) => lastUser(body) === prompts.job, '模型未收到后台命令请求');
    const approval = page.locator('[data-request-id]').filter({ hasText: jobCommand });
    await approval.waitFor();
    assert.match(await approval.innerText(), /启动后台命令/);
    await shot('03-job-approval');
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    await eventually(() => startedJob, '后台命令未返回 jobId');
    assert.equal(startedJob.status, 'running');
    const jobs = await page.evaluate((id) => window.friendPi.listJobs(id), session.id);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, startedJob.jobId);
    assert.equal(jobs[0].status, 'running');
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
    await page.getByText('后台命令已批准并开始运行。', { exact: true }).first().waitFor();
    proof.jobId = startedJob.jobId;
    mark('job-approved');
  });

  await step('05 后台命令运行期间其他轮次仍能聊天', async () => {
    await send(prompts.chat);
    await server.waitFor((body) => lastUser(body) === prompts.chat, '模型未收到运行期间聊天请求');
    await page.getByText('后台命令运行期间，聊天轮次正常完成。', { exact: true }).first().waitFor();
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
    const [job] = await page.evaluate((id) => window.friendPi.listJobs(id), session.id);
    assert.equal(job.jobId, startedJob.jobId);
    assert.equal(job.status, 'running', '聊天轮次不应终止后台命令');
    mark('chat-while-job-running');
  });

  await step('06 工作台查看后台命令输出并定向终止，不停止主会话', async () => {
    await showOverview();
    const section = overview().locator('section[aria-label="后台命令"]');
    await section.waitFor();
    await eventually(
      async () => (await section.innerText()).includes('后台命令 · 1 进行中'),
      '概览未显示后台命令进行中',
    );
    assert.equal(await section.getByRole('button', { name: /查看全部 1 条/ }).count(), 1);
    await shot('04-overview-job-running');
    await section.getByRole('button', { name: /查看全部/ }).click();
    const panelSection = panel().locator('section[aria-label="后台命令"]');
    await panelSection.waitFor();
    const row = panelSection.locator('.pwb-job').filter({ hasText: jobCommand });
    await row.waitFor();
    await eventually(
      async () => (await row.locator('[data-status]').textContent()) === '进行中',
      '后台命令未显示进行中',
    );
    await row.getByRole('button', { name: '查看输出', exact: true }).click();
    await eventually(async () => {
      const pre = row.locator('pre');
      return (await pre.count()) === 1 && (await pre.innerText()).includes('FRIEND_LIVE_JOB');
    }, '后台命令输出未显示 FRIEND_LIVE_JOB');
    await shot('05-job-output');
    mark('job-output-visible');

    const stopping = Date.now();
    await row.getByRole('button', { name: '终止', exact: true }).click();
    await eventually(
      async () => (await row.locator('[data-status]').getAttribute('data-status')) === 'stopped',
      '定向终止后后台命令未变为已终止',
      15_000,
    );
    proof.jobStopMs = Date.now() - stopping;
    const jobs = await page.evaluate((id) => window.friendPi.listJobs(id), session.id);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].jobId, startedJob.jobId);
    assert.equal(jobs[0].status, 'stopped');
    assert.match(await row.innerText(), /已终止/);
    await shot('06-job-stopped');
    const afterStop = await view(session.id);
    assert.equal(afterStop.session.status, 'idle', '定向终止后台命令不应停止主会话');
    mark('job-targeted-stop');

    await send(prompts.after);
    await page.getByText('后台命令终止后，主会话仍可继续聊天。', { exact: true }).first().waitFor();
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
    mark('main-session-continues');
  });

  await step('07 关闭 teamEnabled：共享任务工具与任务板不再适用', async () => {
    await page.evaluate(() =>
      window.friendPi.act({ type: 'settings', patch: { desktop: { teamEnabled: false } } }),
    );
    await eventually(
      async () => (await snapshot()).settings.desktop?.teamEnabled === false,
      '偏好未保存 teamEnabled=false',
    );
    await send(prompts.off);
    await page.getByText('共享任务开关已关闭。', { exact: true }).first().waitFor();
    const settled = await waitSettled(session.id);
    assert.equal(settled.session.status, 'idle');
    assert.ok(!settled.teamTasks?.length, '关闭开关后会话视图不再暴露共享任务');
    await showOverview();
    await eventually(async () => (await teamBoard().count()) === 0, '关闭开关后工作台仍显示共享任务板');
    await eventually(
      async () => (await overview().innerText()).includes('跟踪较长任务的进度'),
      '概览未回到普通进度占位',
    );
    await shot('07-team-disabled');
    mark('team-disabled');
  });

  await step('08 隔离会话：无共享任务板、看不到或终止他人后台命令，仍能聊天', async () => {
    isolated = await newChatSession(new Set([session.id]));
    assert.notEqual(isolated.id, session.id);
    proof.isolatedSessionId = isolated.id;
    await send(prompts.iso);
    await page.getByText('隔离会话聊天正常。', { exact: true }).first().waitFor();
    const settled = await waitSettled(isolated.id);
    assert.equal(settled.session.status, 'idle');
    assert.ok(!settled.teamTasks?.length, '隔离普通会话不共享任务板');
    const otherJobs = await page.evaluate((id) => window.friendPi.listJobs(id), isolated.id);
    assert.deepEqual(otherJobs, [], '隔离会话看不到其他会话的后台命令');
    const readOther = await page.evaluate(
      async ({ id, jobId }) => {
        try {
          await window.friendPi.readJob(id, jobId);
          return 'ok';
        } catch (error) {
          return String(error);
        }
      },
      { id: isolated.id, jobId: startedJob.jobId },
    );
    assert.match(readOther, /当前会话/, '隔离会话读取后台命令应被拒绝');
    const stopOther = await page.evaluate(
      async ({ id, jobId }) => {
        try {
          await window.friendPi.stopJob(id, jobId);
          return 'ok';
        } catch (error) {
          return String(error);
        }
      },
      { id: isolated.id, jobId: startedJob.jobId },
    );
    assert.match(stopOther, /当前会话/, '隔离会话终止后台命令应被拒绝');
    await showOverview();
    await eventually(async () => (await teamBoard().count()) === 0, '隔离会话概览不应显示共享任务板');
    await eventually(
      async () => (await overview().locator('section[aria-label="后台命令"]').count()) === 0,
      '隔离会话概览不应显示其他会话的后台命令',
    );
    await shot('08-isolated-session');
    mark('isolated-session');
  });

  assert.deepEqual(pageErrors, [], '渲染进程未捕获异常');
  assert.deepEqual(server.errors, [], '回环模型错误');
  assert.deepEqual(server.blocked, [], '隔离测试未预期网络访问');
  assert.equal(unexpected, undefined, '未声明的模型请求');
  proof.requestCount = server.requests.length;
  proof.passed = true;
  proof.finishedAt = new Date().toISOString();
  console.log('PASS 共享任务与后台命令：依赖任务板、重启保留、后台输出与定向终止、关闭开关与隔离会话');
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
  console.log('共享任务与后台命令验收证据：' + output);
}
