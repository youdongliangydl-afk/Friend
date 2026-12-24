// Synthetic 429s after delivery, and during the separate verification by the main assistant.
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
  userTexts,
  toolText,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'bunny-quota');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe
      ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json')
      : join(repo, 'dist-pi/build-info.json'),
    'utf8',
  ),
);
const proof = {
  sourceSha256,
  passed: false,
  checks: [],
  errors: [],
  screenshots: [],
  writes: 0,
  inspections: 0,
  reviews: 0,
};
let page,
  created,
  workerReady = false,
  assistantReady = false;
const name = '周末活动安排',
  goal = '核对活动安排并写入日历草案，请勿对外发送。';
const limit = { httpError: 429, headers: { 'retry-after': '8' }, message: 'Too Many Requests' };
const server = await fixture((body, n) => {
  const calls = body.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
  const last = calls.at(-1) ?? '';
  const users = userTexts(body);
  if (toolNames(body).includes('task_create')) {
    const event = users.findLast((t) => t.includes('[Friend 任务事件]'));
    if (event) {
      const task = JSON.parse(event.split('[Friend 任务事件] ').at(-1))[0];
      if (last.startsWith('review_')) return '已核对交付，活动草案已就绪。';
      if (last.startsWith('inspect_')) {
        if (!assistantReady) return limit;
        const facts = JSON.parse(toolText(body).at(-1));
        assert.equal(facts.status, 'review');
        proof.reviews++;
        return tool(
          'task_review',
          { taskId: task.taskId, runId: facts.runId, verdict: 'done', summary: '已核实活动草案。' },
          'review_' + n,
        );
      }
      proof.inspections++;
      return tool('task_inspect', { taskId: task.taskId }, 'inspect_' + n);
    }
    if (last.startsWith('create_')) {
      created = JSON.parse(toolText(body).at(-1));
      return '已交给活动助理，完成后我会核对。';
    }
    return tool('task_create', { title: name, topic: '活动', goal }, 'create_' + n);
  }
  assert.ok(users.some((t) => t.includes(goal)));
  if (last.startsWith('write_')) return workerReady ? '日历草案已写好。' : limit;
  proof.writes++;
  return tool('write', { path: '活动.md', content: '周六十点在一楼集合。' }, 'write_' + n);
});
const client = await isolatedApp(server, exe);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const task = async () => (await snapshot()).tasks.find((t) => t.id === created?.taskId);
const open = async () => {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
};
async function shot(name) {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
}
try {
  await open();
  await page.evaluate(() =>
    window.friendPi.act({
      type: 'settings',
      patch: { desktop: { nextStepCard: false, nextSentence: false } },
    }),
  );
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('.pi-manager-chat').waitFor();
  const owner = (await snapshot()).assistantId;
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('请安排周末活动，写好后替我核对文件。');
  await input.press('Enter');
  await eventually(
    async () => created && (await view(created.sessionId)).session.quota,
    '工作会话未进入额度等待',
    40000,
  );
  const first = await task();
  assert.equal(first.status, 'waiting');
  assert.equal(first.files.length, 1);
  const file = first.files[0];
  assert.equal(proof.inspections, 0);
  await eventually(async () => (await snapshot()).sessions.some((s) => s.quota), '等待队列未同步');
  await page.locator('.pi-quota-inbox').waitFor();
  await shot('01-delivered');
  workerReady = true;
  await eventually(async () => (await view(owner)).session.quota, '核验会话没有等待', 45000);
  assert.equal((await task()).status, 'review');
  assert.equal(proof.inspections, 1);
  assert.equal(proof.writes, 1);
  await page.locator('.pi-quota-status').first().waitFor();
  await shot('02-verification');
  proof.checks.push('写文件后遇到限流，保留原任务、原交付和原对话，恢复后只核验一次');
  await client.closeWindow();
  assistantReady = true;
  await open();
  await eventually(
    async () => (await task())?.status === 'done' && (await view(owner)).session.status === 'idle',
    '重启后未完成核验',
    40000,
  );
  const done = await task();
  assert.equal(done.runs.length, first.runs.length);
  assert.equal(done.files.length, 1);
  assert.equal(done.files[0].version, file.version);
  assert.equal(done.sessionId, first.sessionId);
  assert.equal(proof.writes, 1);
  assert.equal(proof.inspections, 1);
  assert.equal(proof.reviews, 1);
  assert.equal((await view(owner)).messages.filter((m) => m.role === 'user').length, 1);
  assert.equal((await view(first.sessionId)).messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(
    (await view(first.sessionId)).messages.find((m) => m.id === file.version).after,
    '周六十点在一楼集合。',
  );
  await page.getByText('已核对交付，活动草案已就绪。', { exact: true }).first().waitFor();
  await shot('03-review-complete');
  proof.checks.push('主助理核验中再次遇到限流，重启后自动接着核验，原文件版本和执行次数均未变化');
  assert.deepEqual([...server.errors, ...server.blocked, ...proof.errors], []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(error.stack ?? String(error), ...server.errors);
  if (page) await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
