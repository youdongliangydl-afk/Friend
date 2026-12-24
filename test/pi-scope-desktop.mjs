// A packaged Electron journey. The model only creates a synthetic conversation.
// File lookups must stay local, keep the draft and never invoke an Agent tool.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const base = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json')));
const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'scope');
mkdirSync(dir, { recursive: true });
const proof = { passed: false, sourceSha256, errors: [], checks: [], screens: [] };
const server = await fixture(() => '联调已经排期。请与项目组核对**联调**安排。');
const client = await isolatedApp(server, exe);
let page, app;
const b = (name) => page.getByRole('button', { name, exact: true });
const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const finder = () => page.locator('.pi-conversation-finder-bar input');
const count = () => page.locator('.pi-finder-count');
const hits = () => page.getByRole('listbox', { name: '项目搜索结果' }).getByRole('option');
const press = (k) => page.keyboard.press(k);
const waitCount = (value) =>
  eventually(async () => (await count().textContent()) === value, '期待 ' + value, 5000);
const focus = () => finder().evaluate((e) => e === document.activeElement);
const marked = (key = 'pi-finder-current') =>
  page.evaluate((key) => {
    const target = CSS.highlights.get(key)?.values().next().value;
    if (!target) return null;
    const box = target.getBoundingClientRect();
    const p = target.startContainer.parentElement?.closest('[data-read-file],.pi-chat-scroll');
    if (!p || !p.isConnected) return null;
    const view = (p.closest('.pwb-document') ?? p).getBoundingClientRect();
    const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const readable = box.width > 0 && box.height > 0 && p.contains(at);

    return {
      text: target.toString(),
      file: p.dataset.readFile,
      visible:
        readable && box.top >= view.top - 2 && box.bottom <= view.bottom + 2 && box.bottom <= innerHeight,
      top: box.top,
      limit: view.bottom,
      left: box.left,
    };
  }, key);
const shot = async (name) => {
  await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screens.push(name);
};
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await box().waitFor();
  const [{ workspace, id }] = (await page.evaluate(() => window.friendPi.snapshot())).sessions;
  assert.ok(workspace.startsWith(client.root + '/'));
  const note = '例会纪要.md';
  writeFileSync(join(workspace, note), '# 本周议题\n\n临时**联调**时间为周三。\n\n确认联调后的负责人。');
  mkdirSync(join(workspace, '资料'));
  const file = join(workspace, '资料', '执行计划.txt');
  writeFileSync(
    file,
    '工作项\n' +
      Array.from({ length: 108 }, (_, i) => '任务 ' + (i + 1)).join('\n') +
      '\n🌲联调在周五，联调有两个模块。\n报告仅用于测试\n',
  );
  writeFileSync(join(workspace, '.env'), 'SECRET=联调');
  writeFileSync(join(workspace, 'binary.bin'), Buffer.from('联调\0'));
  await box().fill('核对这周联调进度。');
  await box().press('Enter');
  await page.getByText('联调已经排期。', { exact: false }).waitFor();
  await eventually(
    async () => (await page.evaluate((id) => window.friendPi.view(id), id)).session.status === 'idle',
    '对话未结束',
  );
  const promptCount = server.requests.length;
  const draft = '先留在草稿里，不要发送。';
  await box().fill(draft);
  await press('Meta+f');
  await finder().fill('联调');
  await waitCount('1 / 3');
  assert.equal(await b('在文件中搜索').count(), 0);
  await press('Enter');
  await waitCount('2 / 3');
  await shot('01-chat');
  await press('Escape');
  await press('Meta+p');
  await page.locator('.pwb-row').filter({ hasText: note }).click();
  await page.getByRole('heading', { name: '本周议题' }).waitFor();
  await box().focus();
  await press('Meta+f');
  await finder().fill('联调');
  await waitCount('1 / 3');
  await press('Enter');
  await waitCount('2 / 3');
  await shot('02-modes');
  await b('在文件中搜索').click();
  await waitCount('1 / 2');
  assert.ok(await focus());
  assert.equal(await finder().inputValue(), '联调');
  assert.ok((await marked()).file.includes(note));
  await press('Shift+Enter');
  await waitCount('2 / 2');
  await shot('03-file');
  await b('在当前会话中搜索').click();
  await waitCount('2 / 3');
  assert.equal((await marked()).file, undefined);
  await b('在文件中搜索').click();
  await waitCount('2 / 2');
  await b('源码').click();
  await eventually(async () => !!(await marked())?.file, '切换源码后没有当前匹配');
  assert.equal(await count().textContent(), '2 / 2');
  proof.checks.push('会话第 2/3 处与文件第 2/2 处相互保留，Markdown、源码和反向循环均可查找');
  await b('在项目文件中搜索').click();
  await eventually(async () => (await hits().count()) === 4, '项目正文没有四处命中');
  await shot('04-project');
  assert.equal(await hits().locator('mark').count(), 4);
  assert.equal(await page.locator('.pi-project-match-path').count(), 2);
  assert.equal(await page.getByText('已跳过 1 个过大、二进制或无法读取的文件').count(), 1);
  const target = hits().filter({ hasText: '两个模块' });
  assert.equal(await target.count(), 2);
  const positions = await target.evaluateAll((nodes) => nodes.map((n) => n.title));
  assert.match(positions[0], /第 110 行，第 3 列/);
  await target.last().click();
  await eventually(async () => (await marked('pi-project-current'))?.visible, '项目命中未滚入可见范围');
  const final = await marked('pi-project-current');
  assert.equal(final.text, '联调');
  assert.ok(final.file.includes('执行计划.txt'));
  await shot('05-location');
  await press('Shift+Enter');
  await eventually(async () => {
    const prev = await marked('pi-project-current');
    return prev?.file.includes('执行计划.txt') && prev.left < final.left;
  }, '同一行没有定位到前一个实例');
  await b('查看列表').click();
  writeFileSync(file, '文件已改变\n新的联调时间为周六。');
  await target.first().click();
  await page.getByText('文件已更新，显示当前内容。请刷新搜索结果后重新定位。').waitFor({ timeout: 5000 });
  assert.equal(await marked('pi-project-current'), null);
  await shot('06-stale');
  await b('刷新项目搜索').click();
  await eventually(async () => (await hits().count()) === 3, '刷新项目后未更新');
  await hits().filter({ hasText: '周六' }).click();
  await eventually(async () => (await marked('pi-project-current'))?.visible, '未高亮更新后的新位置');
  assert.equal(await page.getByText('文件已更新，显示当前内容。请刷新搜索结果后重新定位。').count(), 0);
  proof.checks.push('按项目中每次出现计数，忽略隐藏文件与二进制，逐个定位相同行并校验文件版本，刷新后可重试');
  await b('在文件中搜索').click();
  await waitCount('1 / 1');
  assert.equal(await finder().inputValue(), '联调');
  await b('在当前会话中搜索').click();
  await waitCount('2 / 3');
  await b('在项目文件中搜索').click();
  await finder().fill('周三');
  await finder().fill('不存在的内容');
  await finder().fill('周六');
  await eventually(async () => (await hits().count()) === 1, '搜索词变化后未更新结果');
  await press('ArrowDown');
  assert.equal(await hits().getAttribute('aria-selected'), 'true');
  await press('Enter');
  await eventually(
    async () => (await marked('pi-project-current'))?.text === '周六',
    '键盘搜索没有选中最后一次搜索',
  );
  await press('Escape');
  assert.equal(await box().inputValue(), draft);
  assert.equal(await marked('pi-project-current'), null);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(670, 560));
  await page.emulateMedia({ colorScheme: 'dark' });
  await press('Meta+f');
  await finder().fill('联调');
  await waitCount('1 / 1');
  await b('在项目文件中搜索').click();
  await eventually(async () => (await hits().count()) === 3, '窄窗口结果缺失');
  const dims = await page.locator('.pi-project-results').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return (
      rect.bottom <= innerHeight + 1 &&
      rect.right <= innerWidth &&
      rect.left >= 0 &&
      el.scrollWidth <= el.clientWidth + 1
    );
  });
  assert.ok(dims);
  await shot('07-narrow');
  await b('在当前会话中搜索').click();
  await waitCount('1 / 3');
  await press('Escape');
  assert.ok(await box().evaluate((el) => el === document.activeElement));
  assert.equal(await box().inputValue(), draft);
  assert.equal(server.requests.length, promptCount);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('输入变化、键盘导航、窄窗口与深色模式、草稿保留，未增加模型请求');
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (e) {
  proof.errors.push(String(e.stack ?? e));
  if (page) await shot('failure').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(dir, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
