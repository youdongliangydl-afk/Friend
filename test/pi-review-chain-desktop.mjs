// Reproduce an automatic reviewer rejecting a draft and then requesting corrections
// in the same turn. This is an isolated Pi client with a deterministic model.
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

const exe = process.argv[2];
const base = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json')));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'review-chain');
mkdirSync(out, { recursive: true });
const proof = { passed: false, sourceSha256, errors: [], rounds: [] };
const title = '本周进度核对';
const records = [
  '第 2 行 调研已完成。还需核实改稿与复核。',
  '调研与改稿已完成，第 4 行复核未完成。合计完成 3 项。',
  '完成 2 项，分别是调研与改稿。第 4 行复核未完成。',
];
const server = await fixture((body, index) => {
  const input = lastUser(body);
  const last = body.messages.at(-1);
  const id = last.role === 'tool' ? last.tool_call_id : '';
  const issue = (name, args) => tool(name, args, name + '_' + index);
  if (!toolNames(body).includes('task_create')) {
    const n = proof.rounds.length;
    if (!id) {
      assert.ok(!toolNames(body).some((name) => ['run_shell', 'run_tests'].includes(name)));
      assert.ok(n < 3);
      return n < 2
        ? issue('write', { path: n === 0 ? '20261223-weekly.md' : 'weekly.md', content: records[n] })
        : issue('edit', { path: 'weekly.md', oldText: records[n - 1], newText: records[n] });
    }
    return records[n];
  }
  if (!input.includes('[Friend 任务事件]')) {
    if (input.includes('每天 23:58')) {
      if (id) {
        proof.task = JSON.parse(toolText(body).at(-1));
        return '已安排每日核对。';
      }
      return issue('task_schedule_new', {
        title,
        topic: '读书会',
        goal: '核对本周三项进度，写入 weekly.md。',
        outputPaths: ['weekly.md'],
        schedule: { kind: 'daily', time: '23:58' },
        scheduleQuote: '每天 23:58',
        runNow: false,
      });
    }
    if (id) return '开始核对。';
    return issue('task_run_once', { taskId: proof.task.taskId, noTerminal: true });
  }
  const { taskId, runId } = JSON.parse(input.split('[Friend 任务事件] ').at(-1))[0];
  if (!id) return issue('task_inspect', { taskId });
  if (id.startsWith('task_inspect')) {
    const state = JSON.parse(toolText(body).at(-1));
    assert.equal(state.runId, runId);
    assert.equal(state.runNoTerminal, true);
    assert.equal(state.status, 'review');
    const n = proof.rounds.push(runId);
    assert.deepEqual(state.outputPaths, ['weekly.md']);
    assert.deepEqual(state.missingOutputPaths, n === 1 ? ['weekly.md'] : []);
    if (n === 1) return issue('task_review', { taskId, runId, verdict: 'done', summary: '已写入周报。' });
    if (n === 2) return issue('task_continue', { taskId, text: '按已完成的两项更正完成数。' });
    return issue('task_review', { taskId, runId, verdict: 'done', summary: records[2] });
  }
  if (id.startsWith('task_review') && proof.rounds.length === 1) {
    if (!proof.rejectedWrongFile) {
      const reason = toolText(body).at(-1);
      assert.match(reason, /尚未按指定路径交付/);
      assert.match(reason, /weekly\.md/);
      proof.rejectedWrongFile = true;
      return issue('task_review', {
        taskId,
        runId,
        verdict: 'failed',
        summary: '待补充第 4 行，并修正文件名。',
      });
    }
    return issue('task_continue', { taskId, text: '按原定文件名 weekly.md 交付，补充改稿和第 4 行的状态。' });
  }
  return proof.rounds.length === 3 ? '核对完毕。' + records[2] : '已经退回原会话修订。';
});
const client = await isolatedApp(server, exe);
let page;
try {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  const b = (name) => page.getByRole('button', { name, exact: true });
  const send = async (text) => {
    const input = page.getByRole('textbox', { name: '输入消息', exact: true });
    await input.fill(text);
    await input.press('Enter');
  };
  const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
  const shot = (name) =>
    page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  await b('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await send('安排每天 23:58 核对读书会周报，写入 weekly.md。');
  await page.getByText('已安排每日核对。', { exact: true }).waitFor();
  const first = (await snapshot()).tasks[0];
  assert.equal(first.runs.length, 0);
  assert.ok(first.next);
  await send('先补做一次，调研和改稿已完成，第 4 行复核未完成。本次不用终端。');
  const task = await eventually(
    async () => {
      if (server.errors.length) throw Error(server.errors.join('\n'));
      const s = await snapshot();
      return (
        s.tasks[0]?.status === 'done' &&
        s.sessions.find((x) => x.kind === 'assistant').status === 'idle' &&
        s.tasks[0]
      );
    },
    '三版核验超时',
    55000,
  );
  proof.next = task.next;
  proof.runs = task.runs;
  assert.equal(task.next, first.next);
  assert.equal(task.runs.length, 3);
  assert.deepEqual(task.runs.map((r) => r.id).reverse(), proof.rounds);
  assert.deepEqual(task.runs.map((r) => r.revisionOf).reverse(), [undefined, ...proof.rounds.slice(0, 2)]);
  assert.deepEqual(
    task.runs.map((r) => r.status),
    ['done', 'revised', 'revised'],
  );
  assert.equal(task.runs[2].kind, 'manual');
  assert.ok(task.runs.every((r) => r.sessionId === first.sessionId && r.delegationId === task.delegationId));
  assert.equal(task.terminalRestriction, 'run');
  assert.equal(task.files.length, 3);
  assert.equal(proof.rejectedWrongFile, true);
  assert.deepEqual(task.files.map((f) => f.path).sort(), ['20261223-weekly.md', 'weekly.md', 'weekly.md']);
  // The snapshot can reach done before the renderer moves the row into its completed group.
  const group = page.locator('details.pia-completed').filter({
    has: page.locator('.pia-bunny-task[data-task-id="' + task.id + '"]'),
  });
  const summary = group.locator(':scope > summary');
  await summary.waitFor();
  if (!(await group.evaluate((details) => details.open))) await summary.click();
  await group.locator('.pia-bunny-task[data-task-id="' + task.id + '"]').waitFor();
  await shot('01-report');
  await b('查看任务 ' + title)
    .first()
    .click({ timeout: 4500 });
  const label = '执行 1 次 · 核验修订 2 次';
  await page.getByText(label, { exact: true }).first().waitFor({ timeout: 4500 });
  await shot('02-chain');
  proof.label = label;
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', label, '同一托管会话，三版文件，原日程和本次限制均保留');
} finally {
  if (page && !proof.passed)
    await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  proof.errors.push(...server.errors);
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
