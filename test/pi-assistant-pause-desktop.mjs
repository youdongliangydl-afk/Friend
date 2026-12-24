import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  tool,
  toolNames,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'assistant-pause');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = { passed: false, errors: [], screenshots: [], checks: [], sourceSha256: null };
const finish = deferred();
let server, client, page;
const filename = 'pause-evidence.md';
const content = 'PAUSE_PRESERVED_MATERIAL_6281';
const title = '暂停测试任务';
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
const openLab = async () => {
  await page.keyboard.press('Meta+Comma');
  await button('实验室', page.getByRole('navigation', { name: '设置导航' })).click();
  await page.getByRole('switch', { name: '启用助理协作' }).waitFor();
};
const enabled = () => page.getByRole('switch', { name: '启用助理协作' });
try {
  proof.sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256;
  server = await fixture((body, index) => {
    const user = lastUser(body);
    const last = body.messages.at(-1);
    const call = last?.role === 'tool' ? last.tool_call_id : '';
    if (toolNames(body).includes('task_create')) {
      if (user.includes('[Friend 任务事件]')) {
        const taskId = JSON.parse(
          user.slice(user.indexOf('[Friend 任务事件] ') + '[Friend 任务事件] '.length),
        )[0].taskId;
        if (call.startsWith('inspect_')) {
          const detail = JSON.parse(last.content);
          if (detail.status !== 'review') return '任务仍在执行。';
          return tool(
            'task_review',
            { taskId, runId: detail.runId, verdict: 'done', summary: '资料已核验' },
            `review_${index}`,
          );
        }
        if (call.startsWith('review_')) return '任务及资料已完成。';
        return tool('task_inspect', { taskId }, `inspect_${index}`);
      }
      if (call.startsWith('create_')) return '已派发暂停测试任务。';
      return tool(
        'task_create',
        { title, topic: '暂停测试', goal: 'PAUSE_WORKER 创建资料' },
        `create_${index}`,
      );
    }
    if (user.includes('PAUSE_WORKER')) {
      if (call.startsWith('write_'))
        return { prefix: '资料已写入，任务仍在运行。', content: '资料完成。', hold: finish.promise };
      return tool('write', { path: filename, content }, `write_${index}`);
    }
    return '普通会话仍可对话。';
  });
  client = await isolatedApp(server, exe);
  const launch = async () => {
    ({ page } = await client.launch());
    page.on('pageerror', (e) => proof.errors.push(e.message));
    await input().waitFor();
  };
  await launch();
  await button('Doro助理').click();
  const assistantId = await eventually(async () => (await state()).assistantId, '助理未创建');
  await page.locator('.pi-manager-chat').waitFor();
  await send('请派发暂停测试任务。');
  const running = await eventually(
    async () => {
      const task = (await state()).tasks.find((t) => t.title === title);
      return task?.status === 'running' && task.files?.some((f) => f.path === filename) && task;
    },
    '任务未进入运行状态或没有资料',
    30000,
  );
  await openLab();
  assert.equal(await enabled().isChecked(), true);
  await enabled().click();
  await page
    .getByRole('alert')
    .filter({ hasText: /任务|运行|进行/ })
    .waitFor();
  assert.equal(await enabled().isChecked(), true, '后台拒绝后开关应保持开启');
  assert.notEqual((await state()).settings.desktop?.assistantEnabled, false);
  await shot('01-busy-rejected');
  proof.checks.push('运行中的任务阻止关闭，错误可见且开关保持开启');
  finish.resolve();
  const done = await eventually(
    async () => {
      const s = await state();
      const task = s.tasks.find((t) => t.id === running.id);
      return (
        task?.status === 'done' && s.sessions.find((x) => x.id === assistantId)?.status === 'idle' && task
      );
    },
    '任务未完成或助理未空闲',
    30000,
  );
  const file = done.files.find((f) => f.path === filename);
  assert.ok(file?.version);
  assert.equal(readFileSync(join(done.workspace, filename), 'utf8'), content);
  await enabled().click();
  await eventually(async () => (await state()).settings.desktop?.assistantEnabled === false, '关闭未保存');
  assert.equal(await enabled().isChecked(), false);
  await shot('02-disabled');
  await page.keyboard.press('Escape');
  await eventually(async () => (await button('Doro助理').count()) === 0, '侧栏仍显示助理');
  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('dialog', { name: '全局搜索' });
  await palette.getByRole('textbox', { name: '搜索会话' }).fill('Doro助理');
  await eventually(
    async () => (await palette.getByRole('option').filter({ hasText: 'Doro助理' }).count()) === 0,
    '全局搜索仍可打开助理',
  );
  await shot('03-search-disabled');
  await page.keyboard.press('Escape');
  await client.closeWindow();
  await launch();
  assert.equal((await state()).settings.desktop?.assistantEnabled, false, '重启后关闭状态未保存');
  assert.equal(await button('Doro助理').count(), 0);
  await send('普通会话关闭后测试');
  await page.getByText('普通会话仍可对话。', { exact: true }).waitFor();
  await shot('04-restarted-chat');
  proof.checks.push('关闭后侧栏和全局搜索不提供助理入口，重启保持关闭，普通会话可对话');
  await openLab();
  assert.equal(await enabled().isChecked(), false);
  await enabled().click();
  await eventually(async () => (await state()).settings.desktop?.assistantEnabled === true, '重新开启未保存');
  await page.keyboard.press('Escape');
  await button('Doro助理').click();
  const after = await state();
  assert.equal(after.assistantId, assistantId);
  const restored = after.tasks.find((t) => t.id === done.id);
  assert.ok(restored, '原任务应保留');
  assert.equal(restored.sessionId, done.sessionId);
  assert.ok(
    restored.files.some(
      (f) => f.path === filename && f.version === file.version && f.sessionId === file.sessionId,
    ),
  );
  assert.equal(readFileSync(join(restored.workspace, filename), 'utf8'), content);
  assert.equal((await view(assistantId)).session.id, assistantId);
  const restoredLink = page
    .locator('.pi-manager-chat')
    .getByRole('button', { name: '打开任务对话 ' + title, exact: true })
    .first();
  await restoredLink.waitFor();
  assert.equal(await restoredLink.innerText(), title);
  await restoredLink.click();
  await page.getByRole('textbox', { name: '侧栏输入消息 · ' + title, exact: true }).waitFor();
  await shot('05-restored');
  proof.checks.push('重新启用后原助理 ID、任务及资料版本和内容保留');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(error.stack || String(error));
  if (page) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  finish.resolve();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  if (client) await client.close();
  if (server) await server.close();
}
