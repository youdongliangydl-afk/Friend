import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, tool, userTexts } from './pi-desktop-fixture.mjs';
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'adopt');
mkdirSync(out, { recursive: true });
const first = '记下青榆材料编号 CC703。',
  goal = '请复核前面的材料编号。';
const events = [];
const endpoint = await fixture((body) => {
  const user = lastUser(body),
    last = body.messages.at(-1);
  if (user === first) return '材料编号为 CC703。';
  if (user.includes(goal) && !user.includes('[Friend 任务事件]')) {
    assert.ok(userTexts(body).some((m) => m.includes(first)));
    events.push('original_history');
    return '材料的编号确认为 CC703。';
  }
  const marker = '[Friend 任务事件] ';
  if (user.includes(marker)) {
    const [{ taskId }] = JSON.parse(user.slice(user.indexOf(marker) + marker.length));
    if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'inspect');
    const receipt = JSON.parse(last.content);
    if (last.tool_call_id === 'inspect') {
      assert.equal(receipt.taskId, taskId);
      assert.match(JSON.stringify(receipt.messages), /CC703/);
      events.push('inspect');
      return tool(
        'task_review',
        { taskId, runId: receipt.runId, verdict: 'done', summary: '原会话已确认 CC703' },
        'review',
      );
    }
    assert.equal(receipt.status, 'done');
    events.push('review');
    return '助理核对完成，编号为 CC703。';
  }
  throw Error('unexpected fixture input');
});
const client = await isolatedApp(endpoint, process.argv[2]);
let page;
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const btn = (name) => page.getByRole('button', { name, exact: true });
const shot = (name) =>
  page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
try {
  ({ page } = await client.launch());
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill(first);
  const origin = (await snap()).sessions[0];
  await input.press('Enter');
  await page.getByText('材料编号为 CC703。', { exact: true }).waitFor();
  await eventually(async () => (await snap()).sessions[0].status === 'idle', 'parent did not settle');
  for (const confirmed of [false, true]) {
    await btn('当前会话操作').click();
    await btn('交给助理跟进').click();
    const modal = page.getByRole('dialog', { name: '交给助理跟进' });
    await modal.locator('textarea').fill(goal);
    if (!confirmed) {
      await modal.getByText('取消').click();
      assert.equal((await snap()).tasks.length, 0);
      continue;
    }
    await shot('01-confirm');
    await modal.getByText('开始跟进').click();
  }
  await page.getByText('助理核对完成，编号为 CC703。', { exact: true }).waitFor({ timeout: 20000 });
  const state = await snap();
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0].sessionId, origin.id);
  assert.equal(state.tasks[0].workspace, origin.workspace);
  assert.equal(state.tasks[0].status, 'done');
  assert.deepEqual(events, ['original_history', 'inspect', 'review']);
  assert.deepEqual(endpoint.errors, []);
  await shot('02-same-chat');
  writeFileSync(join(out, 'result.json'), JSON.stringify({ passed: true, retainedId: origin.id, events }));
  console.log(
    'PASS explicit cancel, original chat identity, history, manager inspection, review and final report',
  );
} catch (error) {
  await shot('failed').catch(() => {});
  throw error;
} finally {
  await client.close();
  await endpoint.close();
}
