// Isolated Electron acceptance of workbench diff views using real Pi file tool snapshots.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const button = (name) => panel().getByRole('button', { name, exact: true });
const cards = () => panel().locator('.pwd-card');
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
  const session = await page.evaluate(async () =>
    (await window.friendPi.snapshot()).sessions.find((session) => session.kind === 'chat'),
  );
  mkdirSync(join(session.workspace, 'src'), { recursive: true });
  mkdirSync(join(session.workspace, 'notes'), { recursive: true });
  await send('创建差异报告');
  await approve(report);
  await mainChat().getByText('首次完成。', { exact: true }).waitFor();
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
  await page.keyboard.press('Meta+p');
  await page.getByRole('button', { name: '添加标签页', exact: true }).click();
  await page.getByRole('menuitem', { name: '变更', exact: true }).click();
  await button('全部').waitFor();
  assert.equal(await button('全部').getAttribute('aria-pressed'), 'true');
  assert.equal(await cards().count(), 4);
  const totals = panel().locator('.pwd-visible-total');
  await totals.locator('.pwd-plus').waitFor();
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+6');
  assert.equal(await totals.locator('.pwd-minus').textContent(), '−1');
  const latest = panel().getByRole('region', { name: '上轮对话变更', exact: true });
  await latest.locator('.pwd-turn-total .pwd-plus').waitFor();
  assert.equal(await latest.locator('.pwd-turn-total .pwd-plus').textContent(), '+3');
  assert.equal(await latest.locator('.pwd-turn-total .pwd-minus').textContent(), '−1');
  const reportCards = cards().filter({ hasText: report });
  assert.equal(await reportCards.count(), 2);
  await button('上轮对话').click();
  assert.equal(await reportCards.count(), 1);
  assert.equal(await cards().count(), 3);
  await totals.locator('.pwd-plus').waitFor();
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+3');
  assert.equal(await totals.locator('.pwd-minus').textContent(), '−1');
  await reportCards.first().locator('.pwd-preview[data-layout="unified"]').waitFor();
  assert.deepEqual(await reportCards.first().locator('.pwd-inline-change').allTextContents(), ['1', '2']);
  assert.deepEqual(await reportCards.first().locator('.pwd-removed .pwd-gutter').allTextContents(), [
    '2',
    '',
  ]);
  assert.deepEqual(await reportCards.first().locator('.pwd-added .pwd-gutter').allTextContents(), ['', '2']);
  await shot('01-unified-latest');
  await button('双栏').click();
  const change = reportCards
    .first()
    .locator('.pwd-split-row')
    .filter({ has: page.locator('.pwd-inline-change') });
  assert.equal(await change.count(), 1);
  assert.deepEqual(await change.locator('.pwd-gutter').allTextContents(), ['2', '2']);
  await shot('02-split-latest');
  await button('显示文件树').click();
  const tree = panel().getByRole('complementary', { name: '变更文件树' });
  const search = tree.getByRole('searchbox', { name: '搜索变更文件' });
  await search.fill('report');
  assert.equal(await cards().count(), 1);
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+1');
  assert.equal(await totals.locator('.pwd-minus').textContent(), '−1');
  await button('收起全部').click();
  assert.equal(await panel().locator('.pwd-preview').count(), 0);
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+1');
  await button('展开全部').click();
  assert.equal(await panel().locator('.pwd-preview').count(), 1);
  await search.clear();
  await tree.getByRole('button', { name: 'details.txt' }).click();
  assert.equal(await cards().count(), 1);
  assert.match(await cards().first().textContent(), /notes\/details\.txt/);
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+2');
  assert.equal(await totals.locator('.pwd-minus').textContent(), '−0');
  await button('下一处变更').click();
  assert.equal(await button('下一处变更').isDisabled(), true);
  assert.equal(
    await tree.getByRole('button', { name: 'details.txt' }).getAttribute('aria-current'),
    'location',
  );
  await tree.getByRole('button', { name: '显示所有匹配文件' }).click();
  assert.equal(await cards().count(), 3);
  await shot('03-searchable-tree');
  await search.fill('rejected');
  assert.equal(await cards().count(), 1);
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+0');
  assert.equal(await totals.locator('.pwd-minus').textContent(), '−0');
  await search.clear();
  await button('收起全部').click();
  await button('下一处变更').click();
  const selectedCard = () => panel().locator('.pwd-card[data-current="true"]');
  assert.match(await selectedCard().textContent(), /notes\/details\.txt/);
  assert.equal(await selectedCard().locator('[data-diff-hunk][data-current="true"]').count(), 1);
  assert.equal(
    await tree.getByRole('button', { name: 'details.txt' }).getAttribute('aria-current'),
    'location',
  );
  await button('下一处变更').press('Alt+ArrowDown');
  assert.match(await selectedCard().textContent(), /src\/report\.txt/);
  assert.equal(
    await tree.getByRole('button', { name: 'report.txt' }).getAttribute('aria-current'),
    'location',
  );
  await shot('03b-navigation-split');
  await button('单栏').click();
  assert.equal(await selectedCard().locator('.pwd-unified-row[data-current="true"]').count(), 1);
  await button('上一处变更').click();
  assert.match(await selectedCard().textContent(), /notes\/details\.txt/);
  await button('下一处变更').click();
  assert.match(await selectedCard().textContent(), /src\/report\.txt/);
  result.evidence.changeNavigation = {
    selectedId: await selectedCard().getAttribute('data-change-id'),
    treePath: await tree.getByRole('button', { name: 'report.txt' }).getAttribute('title'),
  };
  await shot('03c-navigation-unified');
  const rawBefore = selectedCard().locator('details').filter({ hasText: '查看变更前' });
  await rawBefore.locator('summary').click();
  await rawBefore.locator('pre').waitFor();
  assert.equal(await rawBefore.locator('pre').textContent(), first);
  await rawBefore.locator('summary').click();
  const originalSize = await electron.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getSize(),
  );
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(850, 700));
  await eventually(async () => (await page.evaluate(() => innerWidth)) <= 850, '窄窗尺寸未生效');
  const narrow = await panel()
    .locator('.pwd-root')
    .evaluate((node) => ({ scroll: node.scrollWidth, client: node.clientWidth }));
  assert.ok(narrow.scroll <= narrow.client + 1, '窄窗变更面板横向溢出');
  await shot('03d-navigation-narrow');
  await electron.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size),
    originalSize,
  );
  const diffView = () =>
    panel()
      .locator('.pwd-root')
      .evaluate((node) => ({
        layout: node.querySelector('.pwd-preview')?.getAttribute('data-layout') ?? '',
        previews: node.querySelectorAll('.pwd-preview').length,
        cards: node.querySelectorAll('.pwd-card').length,
        current: node.querySelector('.pwd-card[data-current="true"]')?.getAttribute('data-change-id') ?? '',
      }));
  const viewBeforeSearch = await diffView();
  assert.ok(viewBeforeSearch.previews > 0 && viewBeforeSearch.current, '审查差异未展开可供查找');
  await page.keyboard.press('Meta+f');
  const finder = page.locator('.pi-conversation-finder-bar');
  await finder.waitFor();
  const reviewScope = finder.getByRole('button', { name: '在审查差异中搜索', exact: true });
  await reviewScope.click();
  assert.equal(await reviewScope.getAttribute('aria-pressed'), 'true');
  const reviewSearch = finder.getByRole('textbox', { name: '搜索审查差异', exact: true });
  assert.equal(await reviewSearch.getAttribute('placeholder'), '在审查差异中搜索');
  await reviewSearch.fill('first note');
  const diffCount = () => finder.locator('.pi-finder-count').textContent();
  await eventually(async () => (await diffCount()) === '1 / 1', '审查差异未仅匹配可见差异行正文');
  assert.equal(await diffCount(), '1 / 1');
  result.evidence.diffSearch = {
    scope: await finder.getAttribute('data-scope'),
    count: await diffCount(),
    current: viewBeforeSearch.current,
  };
  await shot('03e-diff-search');
  await page.keyboard.press('Escape');
  await eventually(
    async () => (await finder.count()) === 0 || !(await finder.first().isVisible()),
    '审查差异查找栏未关闭',
  );
  assert.deepEqual(await diffView(), viewBeforeSearch);
  await button('双栏').click();
  // Restore the full expanded state before the original fold assertions.
  await button('收起全部').click();
  await button('展开全部').click();
  await button('隐藏文件树').click();
  await button('收起全部').click();
  assert.equal(await panel().locator('.pwd-preview').count(), 0);
  await shot('04-collapsed');
  await button('展开全部').click();
  assert.equal(await panel().locator('.pwd-preview').count(), 3);
  await button('全部').click();
  await reportCards
    .last()
    .getByRole('button', { name: /查看此版本/ })
    .click();
  await panel().locator('.pwb-version select').waitFor();
  assert.equal(await panel().locator('.pwb-version option:checked').innerText(), '历史交付 · 第 1 版');
  assert.equal(await panel().locator('pre.pwb-code').textContent(), first);
  await shot('05-historical-preview');
  await page.getByRole('button', { name: '切换到变更', exact: true }).click();
  await button('上轮对话').click();
  await send('无文件修改');
  await mainChat().getByText('没有写入文件。', { exact: true }).waitFor();
  await eventually(async () => (await view()).session.status === 'idle', '无修改轮次未结束');
  await panel().getByText('本轮暂无已应用文件变更', { exact: true }).waitFor();
  assert.equal(await cards().count(), 0);
  assert.equal(await totals.locator('.pwd-plus').textContent(), '+0');
  assert.equal(await button('下一处变更').isDisabled(), true);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log(
    'PASS workbench diff scope, exact snapshot counts, line numbers, inline changes, split view, search, fold and historical versions',
  );
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
  await server.close();
}
