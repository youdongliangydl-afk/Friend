// Real manager and worker sessions, with synthetic model responses and isolated files.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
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
const output = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'),
  'bunny-recovery',
);
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = { sourceSha256: null, passed: false, errors: [], checks: [], screenshots: [] };
const title = '山竹交付恢复';
const goal = 'RECOVERY_WORKER 整理两次交付的记录';
const prompt = '请委派山竹交付恢复事项。';
const path = 'recovery-proof.md';
const oldContent = 'RECOVERY_OLD_2716\n';
const newContent = 'RECOVERY_NEW_2716\n';
const retryInstruction = '请按原任务补做一次';
const finishRetry = deferred();
let retryStarts = 0;
let originalStarts = 0;
let created;
let server, client, page;
const latestCall = (body) => (body.messages.at(-1)?.role === 'tool' ? body.messages.at(-1).tool_call_id : '');
const receipt = (body) => JSON.parse(toolText(body).at(-1));
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((session) => window.friendPi.view(session), id);
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const panel = () => page.locator('section[aria-label="我的事项"]');
const alerts = () => page.getByLabel('待处理任务', { exact: true });
const alert = () => alerts().locator(`[data-recovery-task-id="${created.taskId}"]`);
const row = () =>
  panel()
    .getByRole('list', { name: '当前动态', exact: true })
    .locator(`li[data-task-id="${created.taskId}"]`);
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
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
try {
  proof.sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256;
  server = await fixture((body, index) => {
    const user = lastUser(body);
    const call = latestCall(body);
    if (toolNames(body).includes('task_create')) {
      if (user.includes('[Friend 任务事件]')) {
        const event = JSON.parse(user.split('[Friend 任务事件] ').at(-1))[0];
        if (call.startsWith('inspect_')) {
          const detail = receipt(body);
          if (detail.status !== 'review') return '本次执行失败，已有交付保留，请在原任务处理。';
          return tool(
            'task_review',
            { taskId: event.taskId, runId: detail.runId, verdict: 'done', summary: '已核验恢复成果。' },
            `review_${index}`,
          );
        }
        if (call.startsWith('review_')) return '本次恢复成果已核验。';
        return tool('task_inspect', { taskId: event.taskId }, `inspect_${index}`);
      }
      if (call.startsWith('create_')) {
        created = receipt(body);
        return '已派发恢复测试事项。';
      }
      assert.ok(user.includes(prompt), user);
      return tool('task_create', { title, topic: '山竹事项', goal }, `create_${index}`);
    }
    assert.ok(user.includes(goal), user);
    const retry = user.includes(retryInstruction);
    if (call.startsWith('write_'))
      return retry
        ? { prefix: '正在恢复任务。', hold: finishRetry.promise, content: '恢复完成。' }
        : { httpError: 400 };
    if (retry) retryStarts++;
    else originalStarts++;
    return retry
      ? tool('edit', { path, oldText: oldContent, newText: newContent }, `write_${index}`)
      : tool('write', { path, content: oldContent }, `write_${index}`);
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
  const failed = await waitTask(
    (task) => task.status === 'failed' && task.files.length === 1,
    '原任务没有失败或交付未保存',
  );
  await waitIdle(owner);
  const original = failed.files[0];
  assert.ok(original.version);
  assert.equal(originalStarts, 1);
  await alert().waitFor();
  await alert().locator('.pia-alert-head').click();
  await button('查看原会话', alert()).waitFor();
  await button('重试任务', alert()).waitFor();
  await shot('01-failed-chat-alert');
  await button('重试任务', alert()).click();
  await button('确认重试任务', alert()).waitFor();
  assert.equal(retryStarts, 0, '展开确认前不会执行');
  await button('返回', alert()).click();
  await button('确认重试任务', alert()).waitFor({ state: 'hidden' });
  assert.equal(retryStarts, 0, '取消确认不会执行');
  await button('查看原会话', alert()).click();
  await page.locator(`[data-session-id="${failed.sessionId}"] button[aria-current="true"]`).waitFor();
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  proof.checks.push('失败任务在助理聊天显示原会话及重试入口，展开确认、返回均未启动重试');
  await button('任务动态', panel()).click();
  await row().waitFor();
  await button('重试任务', row()).click();
  await button('确认重试任务', row()).waitFor();
  assert.ok(!(await row().innerText()).includes('{"message":'));
  await shot('02-confirm-in-activity');
  // Two immediate DOM clicks exercise synchronous guarding, before React renders the disabled state.
  await button('确认重试任务', row()).evaluate((element) => {
    element.click();
    element.click();
  });
  const running = await waitTask(
    (task) => task.status === 'running' && task.files.some((f) => f.version !== original.version),
    '确认重试后原任务未继续或未生成新交付',
  );
  assert.equal(running.sessionId, failed.sessionId);
  assert.equal(running.id, failed.id);
  assert.equal(running.runs.length, failed.runs.length + 1);
  assert.equal(retryStarts, 1);
  assert.equal((await state()).tasks.length, 1);
  assert.ok(running.files.some((file) => file.version === original.version));
  await alert().waitFor({ state: 'hidden' });
  await shot('03-retry-running');
  finishRetry.resolve();
  const done = await waitTask((task) => task.status === 'done', '重试结果未完成核验');
  await waitIdle(owner);
  assert.equal(done.sessionId, failed.sessionId);
  assert.equal(done.runs.length, failed.runs.length + 1);
  assert.equal(done.files.length, 2);
  assert.equal(retryStarts, 1);
  const session = await view(done.sessionId);
  assert.ok(
    session.messages.some((message) => message.id === original.version && message.after === oldContent),
    '旧交付快照保留',
  );
  assert.ok(
    session.messages.some((message) => message.applied && message.after === newContent),
    '新交付快照存在',
  );
  await shot('04-recovery-completed');
  proof.checks.push(
    '任务动态中确认重试，连续点击只触发一次真实 worker 执行；任务 ID、原会话、原交付快照均保留，新结果独立入库',
  );
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(error.stack || String(error));
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client?.close();
  await server?.close();
}
