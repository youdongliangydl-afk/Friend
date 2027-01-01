// Verify file version previews without per-turn diff cards against native file receipts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (exe && !isAbsolute(exe)) throw Error('已签名 App 的可执行文件需要绝对路径');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'turn-files');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, screenshots: [], errors: [], evidence: {} };
const report = 'report.txt',
  notes = 'notes.txt',
  rejected = 'rejected.txt';
const first = 'header\nscore = 10\nfooter\n';
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  switch (lastUser(body)) {
    case '创建本轮报告':
      return last.role === 'tool'
        ? '首次完成。'
        : tool('write', { path: report, content: first }, 'turn-write');
    case '再次修订报告':
      if (last.role !== 'tool')
        return tool('edit', { path: report, oldText: 'score = 10', newText: 'score = 20' }, 'turn-edit-1');
      if (last.tool_call_id === 'turn-edit-1')
        return tool('edit', { path: report, oldText: 'score = 20', newText: 'score = 30' }, 'turn-edit-2');
      if (last.tool_call_id === 'turn-edit-2')
        return tool('write', { path: notes, content: '本轮说明\n' }, 'turn-notes');
      if (last.tool_call_id === 'turn-notes')
        return tool('write', { path: rejected, content: '未通过\n' }, 'turn-reject');
      if (last.tool_call_id === 'turn-reject') return '本轮修订完成。';
      break;
    case '没有文件操作':
      return '没有文件变更。';
  }
  throw Error('unexpected request ' + lastUser(body));
});
const client = await isolatedApp(server, exe);
let page;
const chat = () => page.locator('.pi-chat-area:not(.pi-side-chat)');
const panel = () => page.locator('.pi-right-panel');
const summaries = () => chat().locator('.pi-turn-file-summary');
const shot = async (name) => {
  const path = name + '.png';
  await page.screenshot({ path: join(out, path), scale: 'css', animations: 'disabled' });
  result.screenshots.push(path);
};
const send = async (text) => {
  const composer = chat().getByRole('textbox', { name: '输入消息' });
  await composer.fill(text);
  await composer.press('Enter');
};
const approve = (path, action = '批准本次') =>
  page
    .locator('[data-request-id]')
    .filter({ hasText: path })
    .getByRole('button', { name: action, exact: true })
    .click();
try {
  const { app, page: window } = await client.launch();
  page = window;
  page.on('pageerror', (error) => result.errors.push(error.message));
  await chat().getByRole('textbox', { name: '输入消息' }).waitFor();
  const session = await page.evaluate(async () =>
    (await window.friendPi.snapshot()).sessions.find((s) => s.kind === 'chat'),
  );
  const view = () => page.evaluate((id) => window.friendPi.view(id), session.id);
  await send('创建本轮报告');
  await approve(report);
  await chat().getByText('首次完成。', { exact: true }).waitFor();
  await send('再次修订报告');
  await approve(report);
  await approve(report);
  await approve(notes);
  await approve(rejected, '拒绝');
  assert.equal(await summaries().count(), 0);
  const snapshots = (await view()).messages.filter(message => message.file === report && message.applied);
  assert.equal(snapshots.length, 3);
  assert.equal(existsSync(join(session.workspace, rejected)), false);
  const reportCards = chat().locator('.pi-file-card').filter({ hasText: report });
  assert.equal(await reportCards.count(), 3);
  await reportCards.nth(1).click();
  await panel().locator('pre.pwb-code').filter({ hasText: 'score = 20' }).waitFor();
  assert.equal(await panel().getByLabel('版本').inputValue(), snapshots[1].id);
  assert.equal(await panel().locator('pre.pwb-code').textContent(), first.replace('10', '20'));
  assert.equal(await panel().locator('.pi-line-diff').count(), 0);
  await shot('01-exact-version');
  await send('没有文件操作');
  await chat().getByText('没有文件变更。', { exact: true }).waitFor();
  await eventually(async () => (await view()).session.status === 'idle', '第三轮未结束');
  assert.equal(await summaries().count(), 0);
  await page.getByRole('button', { name: '从此处回退', exact: true }).first().click();
  const rewind = page.getByRole('dialog', { name: '从此处回退' });
  await rewind.getByRole('button', { name: '确认回退' }).waitFor();
  await rewind.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(readFileSync(join(session.workspace, report), 'utf8'), first.replace('10', '30'));
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(850, 700));
  await page.emulateMedia({ colorScheme: 'dark' });
  await reportCards.last().scrollIntoViewIfNeeded();
  const bounds = await reportCards.last().evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  assert.ok(bounds.scroll <= bounds.client + 1, '窄窗文件卡片横向越界');
  await shot('02-narrow-dark');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (error) {
  result.errors.push(String(error?.stack ?? error));
  throw error;
} finally {
  if (!result.passed && page) {
    result.evidence.lastState = await page
      .evaluate(async () => {
        const s = (await window.friendPi.snapshot()).sessions.find((s) => s.kind === 'chat');
        const view = await window.friendPi.view(s.id);
        return {
          status: s.status,
          errors: s.error,
          messages: view.messages,
          active: document.querySelectorAll('.pi-turn-file-summary').length,
        };
      })
      .catch(() => undefined);
    await shot('failure').catch(() => {});
  }
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
