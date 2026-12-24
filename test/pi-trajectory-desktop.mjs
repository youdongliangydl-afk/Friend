// Isolated real Electron acceptance for ordinary-session trajectory view and rebuild.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
if (process.argv.length > 3)
  throw new Error('用法：node test/pi-trajectory-desktop.mjs [App 可执行文件绝对路径]');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'trajectory');
mkdirSync(output, { recursive: true });
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = { passed: false, sourceSha256, screenshots: [], errors: [] };

const prompt = 'TRAJPROMPT_7391 请读取工作区文件 trajectory-receipt.txt，再检查另一份不存在的文件。';
const receiptFile = 'trajectory-receipt.txt';
const receiptValue = 'TRAJECTORY_RECEIPT_8731';
const failureFile = 'missing-trajectory.txt';
const answer = '已读取工作区文件，并确认缺失路径已报错，轨迹记录应完整保留。';
const draft = 'TRAJ_DRAFT_5521 切换轨迹时不要丢失这条草稿';

const server = await fixture((body) => {
  assert.equal(lastUser(body), prompt, '模型必须收到真实用户请求');
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  if (!receipt) return tool('read', { path: receiptFile }, 'traj_read');
  if (receipt === 'traj_read') return tool('read', { path: failureFile }, 'traj_missing');
  assert.equal(receipt, 'traj_missing');
  return answer;
});

const client = await isolatedApp(server, executable);
let page;

const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const trajectory = (id) => page.evaluate((id) => window.friendPi.trajectory(id), id);
const composer = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const chatTab = () => page.getByRole('tab', { name: '对话', exact: true });
const traceTab = () => page.getByRole('tab', { name: '轨迹', exact: true });
const section = () => page.locator('.pi-trajectory');
const rowsLocator = () => section().locator('.pi-trace-row');
const visibleRows = () => section().locator('.pi-trace-row:visible');
const searchBox = () => section().getByLabel('搜索轨迹', { exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name);
};

const kinds = new Set(['system', 'user', 'context', 'assistant', 'tool', 'child']);
const validateTrajectory = (rows) => {
  assert.ok(Array.isArray(rows), 'trajectory 必须返回数组');
  assert.ok(rows.length >= 4, '轨迹记录不足：' + rows.length);
  const ids = new Set();
  for (const row of rows) {
    assert.equal(typeof row.id, 'string', 'row.id 类型');
    assert.ok(row.id.length > 0, 'row.id 不能为空');
    assert.ok(!ids.has(row.id), 'row.id 必须唯一：' + row.id);
    ids.add(row.id);
    assert.equal(typeof row.turn, 'number', 'row.turn 类型');
    assert.ok(row.turn >= 1, 'row.turn 应从 1 开始');
    assert.ok(kinds.has(row.kind), '未知轨迹类型：' + row.kind);
    assert.equal(typeof row.label, 'string', 'row.label 类型');
    assert.equal(typeof row.text, 'string', 'row.text 类型');
    assert.equal(typeof row.at, 'number', 'row.at 类型');
    assert.ok(row.at > 0, 'row.at 应为时间戳');
    if (row.durationMs !== undefined) assert.equal(typeof row.durationMs, 'number', 'durationMs 类型');
    if (row.running !== undefined) assert.equal(typeof row.running, 'boolean', 'running 类型');
    if (row.detail !== undefined) assert.equal(typeof row.detail, 'string', 'detail 类型');
    if (row.childId !== undefined) assert.equal(typeof row.childId, 'string', 'childId 类型');
  }
  return rows;
};

const rowSignature = (rows) =>
  rows.map((row) => `${row.turn}|${row.kind}|${row.label}|${row.text}|${row.error ? 'E' : ''}`).sort();

const findFailureRow = async (scope) => {
  const byFile = scope.filter({ hasText: failureFile }).first();
  if (await byFile.count()) return byFile;
  return scope.filter({ hasText: /失败|错误|ENOENT|no such file/i }).first();
};

const expandRow = async (row, description) => {
  const beforeText = await row.innerText();
  await row.click();
  await eventually(async () => {
    const own = await row.getAttribute('aria-expanded');
    if (own !== null) return own === 'true';
    const nested = row.locator('[aria-expanded]').first();
    if (await nested.count()) return (await nested.getAttribute('aria-expanded')) === 'true';
    const opened = row
      .locator(
        'details[open], .pi-trace-detail:visible, [data-trace-detail]:visible, [role="region"]:visible',
      )
      .first();
    if (await opened.count()) return true;
    return (await row.innerText()).length > beforeText.length;
  }, description);
};

try {
  ({ page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await composer().waitFor();
  const session = (await snapshot()).sessions.find((s) => s.kind === 'chat');
  assert.ok(session?.id, '缺少普通会话');
  mkdirSync(session.workspace, { recursive: true });
  writeFileSync(join(session.workspace, receiptFile), receiptValue + '\n');
  await chatTab().waitFor();
  await traceTab().waitFor();

  await composer().fill(prompt);
  await composer().press('Enter');
  await eventually(
    async () => {
      const card = page.locator('.pi-pending-card').first();
      if (await card.isVisible().catch(() => false)) {
        const approve = card.getByRole('button', { name: '批准本次', exact: true });
        if (await approve.isVisible().catch(() => false)) {
          await approve.click({ timeout: 3000 }).catch(() => {});
          return false;
        }
      }
      const current = (await snapshot()).sessions.find((s) => s.id === session.id);
      if (current?.status !== 'idle') return false;
      return (
        (await page.locator('.pi-message-assistant').filter({ hasText: '轨迹记录应完整保留' }).count()) > 0
      );
    },
    '普通会话未完成读取、失败与回答',
    30_000,
  );
  assert.equal(server.requests.length, 3, '模型应经过一次成功读取和一次失败读取');

  const rows = validateTrajectory(await trajectory(session.id));
  proof.trajectory = { count: rows.length, kinds: [...new Set(rows.map((row) => row.kind))] };
  const userData = rows.find((row) => row.kind === 'user' && row.text.includes(prompt));
  assert.ok(userData, '轨迹缺少真实用户记录');
  const assistantData = rows.find(
    (row) => row.kind === 'assistant' && row.text.includes('轨迹记录应完整保留'),
  );
  assert.ok(assistantData, '轨迹缺少真实助手记录');
  const succeeded = rows.find(
    (row) =>
      row.kind === 'tool' &&
      !row.error &&
      row.label === 'read' &&
      row.messageId &&
      (row.text + ' ' + row.detail).includes(receiptFile),
  );
  assert.ok(succeeded, '轨迹缺少成功的 read 真实回执');
  assert.ok(!JSON.stringify(succeeded).includes(receiptValue), '轨迹不暴露文件原文');
  assert.ok(
    server.requests[1].body.messages.some(
      (m) => m.role === 'tool' && JSON.stringify(m).includes(receiptValue),
    ),
    'Pi 模型须实际取得文件正文',
  );
  const failed = rows.find((row) => row.kind === 'tool' && row.error);
  assert.ok(failed, '轨迹缺少失败的 read 记录');
  assert.ok(
    `${failed.text} ${failed.detail ?? ''} ${failed.label}`.includes(failureFile),
    '失败记录应包含真实缺失文件名',
  );
  assert.ok(failed.text.length > 0 || (failed.detail ?? '').length > 0, '失败记录应有错误内容');
  assert.ok(!failed.running, '失败读取不应仍在运行');
  assert.ok(
    userData.turn <= succeeded.turn && succeeded.turn <= failed.turn && failed.turn <= assistantData.turn,
    'turn 顺序错误',
  );

  await composer().fill(draft);
  assert.equal(await composer().inputValue(), draft);
  await shot('01-chat-draft');

  await traceTab().click();
  await section().waitFor();
  await searchBox().waitFor();
  await eventually(async () => (await rowsLocator().count()) >= rows.length, '轨迹时间线未渲染');
  const toolFilter = section().getByRole('button', { name: '调用', exact: true });
  await toolFilter.click();
  assert.equal(await section().locator('.pi-trace-row.is-tool').count(), 0);
  await toolFilter.click();
  await section().locator('.pi-tr-minimap-block.is-error').first().click();
  await section().locator('.pi-trace-row.is-focus.is-error').waitFor();
  const duration = section().getByRole('button', { name: '时长', exact: true });
  await duration.click();
  assert.equal(await section().locator('.pi-trace-dur').count(), 0);
  await duration.click();
  await section().locator('.pi-trace-dur').first().waitFor({ state: 'attached' });
  const userUi = rowsLocator().filter({ hasText: 'TRAJPROMPT_7391' }).first();
  await userUi.waitFor();
  const failureUi = await findFailureRow(rowsLocator());
  await failureUi.waitFor();
  await expandRow(userUi, '点击用户轨迹行未展开');
  await shot('02-trajectory-expanded');

  const totalVisible = await visibleRows().count();
  assert.ok(totalVisible >= rows.length, '轨迹行未全部可见');
  await searchBox().fill('TRAJPROMPT_7391');
  await eventually(async () => {
    const visible = visibleRows();
    const count = await visible.count();
    return (
      count >= 1 &&
      count < totalVisible &&
      (await visible.filter({ hasText: 'TRAJPROMPT_7391' }).count()) >= 1
    );
  }, '轨迹搜索未按用户内容过滤');
  assert.equal(
    await visibleRows()
      .filter({ hasText: /失败|错误|ENOENT|no such file/i })
      .count(),
    0,
    '搜索应隐藏不匹配的失败行',
  );
  await shot('03-trajectory-search-user');

  await searchBox().fill(failureFile);
  await eventually(async () => {
    const visible = visibleRows();
    return (
      (await visible.count()) >= 1 &&
      (await visible.filter({ hasText: /失败|错误|\bno such file\b/i }).count()) >= 1
    );
  }, '轨迹搜索未定位失败记录');
  const failedUi = await findFailureRow(visibleRows());
  await failedUi.waitFor();
  await expandRow(failedUi, '点击失败轨迹行未展开');
  const failedText = await failedUi.innerText();
  assert.ok(failedText.includes(failureFile), '失败轨迹展开后应显示缺失文件名');
  assert.match(failedText, /失败|错误|不存在|ENOENT|no such file/i, '失败轨迹应显示错误信息');
  await shot('04-trajectory-search-failure');

  await searchBox().fill('');
  await eventually(async () => (await visibleRows().count()) === totalVisible, '清空轨迹搜索后未恢复全部行');

  await chatTab().click();
  await composer().waitFor();
  assert.equal(await composer().inputValue(), draft, '切到轨迹后草稿丢失');
  await shot('05-chat-draft-preserved');

  const requestsBeforeRestart = server.requests.length;
  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await chatTab().waitFor();
  if (
    !(await composer()
      .isVisible()
      .catch(() => false))
  )
    await chatTab().click();
  await composer().waitFor();
  assert.equal(await composer().inputValue(), draft, '重启后草稿未保留');
  const rebuilt = validateTrajectory(await trajectory(session.id));
  assert.deepEqual(rowSignature(rebuilt), rowSignature(rows), '重启后轨迹未从持久会话重建');
  assert.equal(server.requests.length, requestsBeforeRestart, '重启查看轨迹不应触发模型请求');
  await traceTab().click();
  await section().waitFor();
  await eventually(async () => (await rowsLocator().count()) >= rows.length, '重启后轨迹时间线未渲染');
  assert.ok(
    (await rowsLocator().filter({ hasText: 'TRAJPROMPT_7391' }).count()) >= 1,
    '重启后轨迹缺少用户记录',
  );
  const restartedFailure = await findFailureRow(rowsLocator());
  await eventually(async () => (await restartedFailure.count()) >= 1, '重启后轨迹缺少失败记录');
  await shot('06-trajectory-after-restart');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS 轨迹 tab、真实用户/工具/失败记录、搜索展开、草稿保持与重启重建');
} finally {
  if (!proof.passed && page) await shot('failure').catch(() => {});
  proof.errors.push(...server.errors);
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
