// Real Electron + Pi worker, isolated synthetic profile and local SSE provider.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deferred,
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
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'session-goal');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const result = { sourceSha256, passed: false, errors: [], checks: [], screens: [], states: [], requests: [] };
const hold = deferred();
const initial = '核对报告';
const updated = '读取 proof.txt 并核对标识';
const proof = 'verified-495211';
const server = await fixture((body, n) => {
  result.requests.push({ n, user: lastUser(body), finishGoal: toolNames(body).includes('finish_goal') });
  if (lastUser(body) === '检查限流')
    return { httpError: 429, headers: { 'retry-after': '120' }, message: 'Too Many Requests' };
  if (lastUser(body) === '普通问题') {
    assert.ok(!toolNames(body).includes('finish_goal'));
    return '正常会话';
  }
  switch (n) {
    case 0:
      return '还需检查报告。';
    case 1:
      assert.match(lastUser(body), /请对照原始目标继续核验交付/);
      return tool('finish_goal', { status: 'blocked', summary: '需要补充报告文件' }, 'goal_blocked');
    case 2:
      return '需要报告文件。';
    case 3:
      assert.ok(JSON.stringify(body.messages).includes(updated));
      return { prefix: '正在核对文件。', content: '待确认', hold: hold.promise };
    case 4:
      assert.ok(JSON.stringify(body.messages).includes(updated));
      return tool('read', { path: 'proof.txt' }, 'read_proof');
    case 5:
      assert.ok(toolText(body).at(-1).includes(proof));
      return tool(
        'finish_goal',
        { status: 'completed', summary: '核对成功', evidence: proof },
        'goal_verified',
      );
    case 6:
      return '已核对报告标识。';
    case 7:
      return tool('write', { path: 'denied.txt', content: 'no' }, 'goal_approval');
    case 8:
      return '已取消写入。';
    default:
      throw Error('unexpected re-execution ' + n);
  }
});
const client = await isolatedApp(server, exe);
let page, sid;
const button = (name) => page.getByRole('button', { name, exact: true });
const panel = () => page.locator('.pi-goal-panel');
const view = () => page.evaluate((id) => window.friendPi.view(id), sid);
const act = (a) => page.evaluate((action) => window.friendPi.act(action), a);
async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await button('设置').waitFor();
  if (sid)
    await page
      .locator('[data-session-id="' + sid + '"]')
      .locator('button')
      .first()
      .click();
  else
    sid = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find((s) => s.kind === 'chat').id;
}
async function checkpoint(name, status) {
  const state = await eventually(async () => {
    const { session } = await view();
    return session.goal?.status === status && !['running', 'starting', 'waiting'].includes(session.status)
      ? session
      : undefined;
  }, '目标未达到 ' + status);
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
async function clearGoal() {
  await button('清除目标').click();
  await eventually(async () => !(await view()).session.goal, '清除目标失败');
}
try {
  await launch();
  await act({ type: 'settings', patch: { desktop: { nextStepCard: false, nextSentence: false } } });
  await act({ type: 'update', id: sid, patch: { permission: 'ask' } });
  await button('添加附件与工作模式').click();
  await page.locator('.pi-workmode-popover').getByRole('button', { name: /^目标/ }).click();
  await panel().waitFor();
  await send(initial);
  const blocked = await checkpoint('01-blocked', 'blocked');
  assert.equal(blocked.goal.attempts, 1);
  assert.equal(blocked.goal.callId, 'goal_blocked');
  result.checks.push('文字回复未触发完成，续作一次后根据工具回执受阻');
  assert.ok(blocked.workspace.startsWith(client.root + sep));
  writeFileSync(join(blocked.workspace, 'proof.txt'), proof);
  await button('编辑目标').click();
  await page.getByRole('textbox', { name: '修改目标' }).fill(updated);
  await button('保存目标').click();
  await eventually(async () => (await view()).session.goal.objective === updated, '未保存更改');
  await button('继续目标').click();
  await eventually(() => server.requests.length === 4, '未继续');
  await button('暂停目标').click();
  await checkpoint('02-paused', 'paused');
  await client.closeWindow();
  await launch();
  await delay(650);
  const paused = await checkpoint('03-restarted', 'paused');
  assert.equal(paused.goal.objective, updated);
  assert.equal(server.requests.length, 4);
  result.checks.push('编辑、启动、暂停后重启，保持暂停且未新增请求');
  await button('继续目标').click();
  const completed = await checkpoint('04-completed', 'completed');
  assert.equal(completed.goal.evidence, proof);
  assert.equal(completed.goal.callId, 'goal_verified');
  assert.ok(
    (await view()).messages.some((m) => m.entryId === completed.goal.entryId && m.callId === 'goal_verified'),
  );
  assert.ok((await panel().innerText()).includes(proof));
  result.checks.push('显式继续后 Pi 实读文件，完成依据关联持久工具条目');
  await clearGoal();
  await send('申请写入文件');
  await page.locator('[data-request-id]').getByRole('button', { name: '拒绝', exact: true }).click();
  await checkpoint('05-rejected', 'paused');
  assert.equal(server.requests.length, 9);
  await clearGoal();
  await send('检查限流');
  const limited = await checkpoint('06-quota', 'paused');
  assert.equal(limited.quota, undefined);
  assert.match(limited.error, /429/);
  const limitedRequests = server.requests.length;
  assert.ok(limitedRequests >= 10 && limitedRequests <= 12);
  assert.ok(result.requests.slice(9).every((item) => item.user === '检查限流'));
  result.checks.push('拒绝审批、HTTP 429 后均暂停，未排入额度自动恢复队列');
  await clearGoal();
  await act({ type: 'update', id: sid, patch: { workMode: 'normal' } });
  await panel().waitFor({ state: 'hidden' });
  await send('普通问题');
  await eventually(
    async () => (await view()).session.status === 'idle' && server.requests.length === limitedRequests + 1,
    '普通会话异常',
  );
  assert.equal((await view()).session.goal, undefined);
  result.checks.push('清除并切回普通模式后无目标工具或续作');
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
