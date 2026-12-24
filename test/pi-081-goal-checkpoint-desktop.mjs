// Real Electron + Pi worker: tool progress may exceed the two-continuation limit, idle prose still pauses.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'goal-checkpoint');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const result = { sourceSha256, passed: false, errors: [], checks: [], screens: [], states: [], requests: [] };
const files = [
  { name: 'alpha.txt', marker: 'alpha-31847' },
  { name: 'beta.txt', marker: 'beta-72641' },
  { name: 'gamma.txt', marker: 'gamma-19305' },
  { name: 'delta.txt', marker: 'delta-84072' },
];
const objective = '按顺序读取四个文件并完成目标核对';
const idleObjective = '只做文字说明';
let scenario = 'progress';
let progressStep = 0;
let idleCalls = 0;
const server = await fixture((body, n) => {
  result.requests.push({
    n,
    scenario,
    user: lastUser(body),
    finishGoal: toolNames(body).includes('finish_goal'),
  });
  if (scenario === 'progress') {
    const step = progressStep++;
    if (step % 2 === 1) {
      const round = (step - 1) / 2;
      if (round < files.length) {
        assert.ok(toolText(body).at(-1).includes(files[round].marker), `第 ${round + 1} 轮缺少 read 回执`);
        return `已核对 ${files[round].name}，继续。`;
      }
      return '四个文件核对完成。';
    }
    const round = step / 2;
    if (round >= 1)
      assert.ok(
        JSON.stringify(body.messages).includes(objective) && lastUser(body).includes('自动续作'),
        '自动续作未携带目标',
      );
    if (round < files.length) {
      assert.ok(toolNames(body).includes('ptc_checkpoint'), 'PTC 目标缺少批量读取');
      assert.ok(!toolNames(body).includes('codemode'), '目标模式不允许任意脚本');
      return tool('ptc_checkpoint', { paths: [files[round].name], fields: ['marker'] }, `read_${round + 1}`);
    }
    assert.ok(toolNames(body).includes('finish_goal'), '模型工具清单缺少 finish_goal');
    const receipts = toolText(body).join('\n');
    for (const file of files) assert.ok(receipts.includes(file.marker), `模型上下文缺少 ${file.name} 回执`);
    return tool(
      'finish_goal',
      {
        status: 'completed',
        summary: '四文件核对完成',
        evidence: files.map((file) => file.marker).join(' '),
      },
      'goal_verified',
    );
  }
  idleCalls += 1;
  assert.ok(idleCalls <= 3, '无进展时仍在自动续作');
  assert.ok(JSON.stringify(body.messages).includes(idleObjective), '无进展续作未携带目标');
  return `第 ${idleCalls} 轮暂无可核验进展。`;
});
const client = await isolatedApp(server, exe, { hidden: true });
let page, sid;
const button = (name) => page.getByRole('button', { name, exact: true });
const panel = () => page.locator('.pi-goal-panel');
const view = (id = sid) => page.evaluate((sessionId) => window.friendPi.view(sessionId), id);
const act = (action) => page.evaluate((next) => window.friendPi.act(next), action);
async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await button('设置').waitFor();
}
async function goalSession(inputs = []) {
  const created = await act({ type: 'new' });
  const id = created?.id;
  assert.ok(id, '新建会话未返回 id');
  await eventually(async () => {
    const snapshot = await page.evaluate(() => window.friendPi.snapshot());
    return snapshot.sessions.find((session) => session.id === id);
  }, '新建会话未出现');
  await page.locator(`[data-session-id="${id}"]`).locator('button').first().click();
  await act({ type: 'update', id, patch: { permission: 'allPermissions' } });
  const { session } = await eventually(async () => {
    const current = await view(id);
    return current.session.permission === 'allPermissions' && idle(current.session) ? current : undefined;
  }, '新会话未就绪');
  assert.equal(session.kind, 'chat');
  assert.equal(session.workMode ?? 'normal', 'normal');
  assert.ok(session.workspace.startsWith(client.root + sep), '会话目录必须在隔离临时目录内');
  for (const file of inputs)
    writeFileSync(join(session.workspace, file.name), JSON.stringify({ marker: file.marker }));
  await act({ type: 'settings', patch: { desktop: { nextStepCard: false, nextSentence: false } } });
  await button('添加附件与工作模式').click();
  await page.locator('.pi-workmode-popover').getByRole('button', { name: /^目标/ }).click();
  await panel().waitFor();
  return id;
}
function idle(session) {
  return !['running', 'starting', 'waiting'].includes(session.status);
}
async function checkpoint(name, status, timeout = 30_000) {
  const state = await eventually(
    async () => {
      const { session } = await view();
      return session.goal?.status === status && idle(session) ? session : undefined;
    },
    '目标未达到 ' + status,
    timeout,
  );
  result.states.push({ name, status: state.status, goal: state.goal, requests: server.requests.length });
  await panel().waitFor();
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screens.push(name);
  return state;
}
async function send(text) {
  await page.getByRole('textbox', { name: '输入消息', exact: true }).fill(text);
  await button('发送').click();
}
try {
  await launch();
  sid = await goalSession(files);
  await send(objective);
  const completed = await checkpoint('01-progress-completed', 'completed');
  const completeView = await view(sid);
  assert.equal(completeView.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(completeView.metrics.rounds, 1);
  assert.ok(completeView.metrics.steps >= 9);
  assert.ok(completed.goal.attempts >= 3, '工具进展应允许超过两次续作');
  assert.equal(completed.goal.callId, 'goal_verified');
  assert.equal(completed.goal.summary, '四文件核对完成');
  assert.ok(files.every((file) => completed.goal.evidence.includes(file.marker)));
  assert.equal(progressStep, 10);
  const messages = (await view()).messages;
  for (const [index, file] of files.entries()) {
    const receipt = messages.find(
      (message) =>
        message.role === 'tool' &&
        message.callId === `read_${index + 1}` &&
        (message.outcome === undefined || message.outcome === 'ok') &&
        !message.error &&
        !message.running,
    );
    assert.ok(receipt, `缺少第 ${index + 1} 个 read 工具回执`);
    assert.equal(receipt.tool, 'ptc_checkpoint');
    assert.ok(receipt.text.includes(file.marker), `read 回执内容不匹配 ${file.name}`);
    assert.ok(receipt.entryId, `read 回执缺少持久条目 ${file.name}`);
  }
  const finishReceipt = messages.find(
    (message) => message.role === 'tool' && message.callId === 'goal_verified',
  );
  assert.ok(finishReceipt?.entryId, '完成依据缺少持久工具条目');
  assert.equal(completed.goal.entryId, finishReceipt.entryId);
  assert.ok((await panel().innerText()).includes('四文件核对完成'));
  result.checks.push(
    '四轮新增 ptc_checkpoint 进展自动续作成功，attempts>=3 且 finish_goal 完成依据关联持久回执',
  );

  scenario = 'no-progress';
  await panel().locator('.pi-goal-title').click();
  const progress = panel().getByRole('region', { name: '最近进展' });
  await progress.waitFor();
  assert.equal(await progress.locator('li').count(), 4);
  for (const file of files) assert.ok((await progress.innerText()).includes(file.name));
  await page.screenshot({ path: join(out, '03-checkpoint.png'), scale: 'css' });
  result.checks.push('目标面板回读四项批量核验进展。');
  sid = await goalSession();
  await send(idleObjective);
  const paused = await checkpoint('02-no-progress-paused', 'paused');
  assert.equal(idleCalls, 3);
  assert.equal(paused.goal.attempts, 2);
  assert.ok(paused.goal.reason);
  await delay(900);
  const stable = await view();
  assert.equal(stable.session.goal?.status, 'paused');
  assert.equal(idleCalls, 3);
  result.checks.push('无工具进展的文字回复连续三轮后收敛暂停，无无限续作');

  assert.deepEqual([...server.errors, ...server.blocked, ...result.errors], []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error instanceof Error ? error.stack : String(error), ...server.errors);
  await page?.screenshot({ path: join(out, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
