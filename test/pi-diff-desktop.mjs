// Isolated Electron acceptance of Git-only diffs and real Pi file receipts.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'workbench-diff');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, screenshots: [], errors: [], evidence: {} };
const report = 'src/report.txt';
const notes = 'notes/details.txt';
const rejected = 'notes/rejected.txt';
const first = 'header\nscore = 10\nfooter\n';
const second = 'header\nscore = 20\nfooter\n';
const secondFile = 'first note\nsecond note\n';
const server = await fixture((body) => {
  const last = body.messages.at(-1);
  const prompt = lastUser(body);
  if (prompt === '创建差异报告')
    return last.role === 'tool'
      ? '首次完成。'
      : tool('write', { path: report, content: first }, 'diff-write');
  if (prompt === '修订差异报告') {
    if (last.role !== 'tool')
      return tool('edit', { path: report, oldText: 'score = 10', newText: 'score = 20' }, 'diff-edit');
    if (last.tool_call_id === 'diff-edit')
      return tool('write', { path: notes, content: secondFile }, 'diff-notes');
    if (last.tool_call_id === 'diff-notes')
      return tool('write', { path: rejected, content: 'unapplied\n' }, 'diff-rejected');
    if (last.tool_call_id === 'diff-rejected') return '二次完成。';
  }
  if (prompt === '无文件修改') return '没有写入文件。';
  throw Error('unexpected request ' + prompt);
});
const client = await isolatedApp(server, exe);
let page, electron;
const panel = () => page.locator('.pi-right-panel');
const mainChat = () => page.locator('.pi-chat-area:not(.pi-side-chat)');
const shot = async (name) => {
  const path = name + '.png';
  await page.screenshot({ path: join(out, path), scale: 'css', animations: 'disabled' });
  result.screenshots.push(path);
};
const send = async (prompt) => {
  const composer = mainChat().getByRole('textbox', { name: '输入消息' });
  await composer.fill(prompt);
  await composer.press('Enter');
};
const approve = async (name, action = '批准本次') =>
  page
    .locator('[data-request-id]')
    .filter({ hasText: name })
    .getByRole('button', { name: action, exact: true })
    .click();
try {
  ({ page, app: electron } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await mainChat().getByRole('textbox', { name: '输入消息' }).waitFor();
  const workspace = join(client.root, 'project');
  mkdirSync(workspace);
  const git = (...args) => execFileSync('git', args, { cwd: workspace, env: {
    ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
  }}).toString();
  git('init', '--template=');
  await electron.evaluate(({dialog}, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, workspace);
  const { id } = await page.evaluate(() => window.friendPi.act({ type: 'new', choose: true, title: '改动核对' }));
  const row = page.locator('[data-session-id="' + id + '"]');
  await row.locator('button').first().click();
  await row.locator('button[aria-current="true"]').waitFor();
  const session = (await page.evaluate(() => window.friendPi.snapshot())).sessions.find(s => s.id === id);
  assert.equal(session.workspace, workspace);
  mkdirSync(join(session.workspace, 'src'), { recursive: true });
  mkdirSync(join(session.workspace, 'notes'), { recursive: true });
  await send('创建差异报告');
  await approve(report);
  await mainChat().getByText('首次完成。', { exact: true }).waitFor();
  git('add', report);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '首版报告');
  await send('修订差异报告');
  await approve(report);
  await approve(notes);
  await approve(rejected, '拒绝');
  await mainChat().getByText('二次完成。', { exact: true }).waitFor();
  const view = () => page.evaluate((id) => window.friendPi.view(id), session.id);
  await eventually(async () => (await view()).session.status === 'idle', '会话未结束');
  const snapshots = (await view()).messages.filter((message) => message.file && message.after !== undefined);
  result.evidence.snapshots = snapshots.map(({ id, file, before, after, applied }) => ({
    id,
    file,
    before,
    after,
    applied,
  }));
  assert.equal(readFileSync(join(session.workspace, report), 'utf8'), second);
  assert.equal(readFileSync(join(session.workspace, notes), 'utf8'), secondFile);
  assert.equal(existsSync(join(session.workspace, rejected)), false);
  assert.equal(snapshots.filter((message) => message.applied === true).length, 3);
  assert.equal(snapshots.filter((message) => message.applied === false).length, 1);
  assert.equal(await mainChat().locator('.pi-turn-file-summary,.pi-trace-file-delta,.work-snippet').count(), 0);
  const files = mainChat().locator('.pi-file-card').filter({ hasText: 'report.txt' });
  assert.equal(await files.count(), 2);
  await files.first().click();
  await panel().locator('.pwb-code').filter({ hasText: 'score = 10' }).waitFor();
  assert.equal(await panel().locator('.pi-line-diff').count(), 0);
  await shot('01-historical-preview');
  await page.getByRole('button', { name: '新标签页', exact: true }).click();
  const home = page.locator('.studio-home');
  assert.equal(await home.getByRole('button', { name: '变更', exact: true }).count(), 0);
  await home.getByRole('button', { name: 'Git', exact: true }).click();
  await panel().getByRole('button', { name: '未提交', exact: true }).waitFor();
  await panel().getByRole('button', { name: /report\.txt/ }).click();
  await panel().locator('.pwr-diff').getByText(/score = 20/).waitFor();
  await panel().getByRole('button', { name: '提交历史', exact: true }).click();
  await panel().getByText('首版报告', { exact: true }).waitFor();
  assert.match(git('diff', '--', report), /score = 20/);
  await shot('02-git-history');
  await send('无文件修改');
  await mainChat().getByText('没有写入文件。', { exact: true }).waitFor();
  await eventually(async () => (await view()).session.status === 'idle', '无修改轮次未结束');
  assert.equal(await panel().locator('.pwd-root').count(), 0);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log(
    'PASS Git history and working changes, approval, file receipts and historical preview',
  );
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
