import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'global-search');
mkdirSync(out, { recursive: true });
const proof = { sourceSha256, passed: false, screens: [], errors: [] };
const service = await fixture(() => '第一版龙眼**地图**标出了三个果园。\n\n第二版龙眼地图加上了采收月份。');
const client = await isolatedApp(service, exe);
let app, page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const b = (name) => page.getByRole('button', { name, exact: true });
const t = (name) => page.getByRole('textbox', { name, exact: true });
const composer = () => t('输入消息');
const search = () => t('搜索会话');
const local = () => t('搜索当前会话');
const options = () => page.locator('.pg-list [role=option]');
const item = (term) => options().filter({ hasText: term });
const tab = (name) => page.getByRole('tablist', { name: '搜索分类' }).getByRole('tab', { name, exact: true });
const focused = (loc) =>
  eventually(() => loc.evaluate((el) => el === document.activeElement), '输入焦点没有跟随跳转');
const hitCount = (text) =>
  eventually(async () => (await page.locator('.pi-finder-count').textContent()) === text, '未定位到 ' + text);
const open = async (key = 'Meta+KeyK') => {
  await page.keyboard.press(key);
  await search().waitFor();
  await focused(search());
};
async function shot(label) {
  await page.screenshot({ path: join(out, label + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(label);
}
async function choose(file) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
  }, file);
}
const absent = (loc) => loc.waitFor({ state: 'hidden' });
const select = (id) => page.locator('[data-session-id="' + id + '"] button[aria-current=true]').waitFor();
try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await composer().waitFor();
  const initial = (await state()).sessions.find((s) => s.kind === 'chat');
  await act({ type: 'update', id: initial.id, patch: { title: '果园调研报告' } });
  await composer().fill('整理本月果园的分布情况。');
  await composer().press('Enter');
  await page.getByText('第二版龙眼地图加上了采收月份。', { exact: true }).waitFor();
  await eventually(
    async () => (await state()).sessions.find((s) => s.id === initial.id)?.status === 'idle',
    '初始会话未完成',
  );
  await composer().fill('未发送草稿白鹭');
  // Exercise two presses in the same render frame, then use the snapshot IPC
  // as a barrier. Both toggles must have reached the catalog independently.
  const flags = await page.evaluate(async (id) => {
    const hotkey = (code, key, mod) =>
      window.dispatchEvent(
        new KeyboardEvent('keydown', { code, key, metaKey: true, ...mod, bubbles: true, cancelable: true }),
      );
    const read = async () => {
      const s = (await window.friendPi.snapshot()).sessions.find((s) => s.id === id);
      return [s.pinned, s.archived];
    };
    for (let repeat = 0; repeat < 2; repeat++) hotkey('KeyP', 'p', { altKey: true });
    for (let repeat = 0; repeat < 2; repeat++) hotkey('KeyA', 'A', { shiftKey: true });
    return await read();
  }, initial.id);
  assert.deepEqual(flags, [false, false]);
  const paths = ['文献组', '产品组'].map((n) => join(client.root, n, '资料'));
  const ids = [];
  for (const [i, p] of paths.entries()) {
    mkdirSync(p, { recursive: true });
    await choose(p);
    ids.push((await act({ type: 'new', title: i ? '每周进度' : '产地档案', choose: true })).id);
  }
  const archived = (await act({ type: 'new', title: '往年五月', workspace: paths[0] })).id;
  await act({ type: 'update', id: archived, patch: { archived: true } });
  const skill = join(client.root, 'garden-outline');
  mkdirSync(skill);
  const file = join(skill, 'SKILL.md');
  writeFileSync(file, '---\nname: garden-outline\ndescription: 用于生成果园调查提纲\n---\n整理果园报告');
  await choose(file);
  await act({ type: 'resource', op: 'installSkill' });
  await composer().focus();
  await open();
  assert.equal(await options().first().getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('.pg-group').first().innerText(), '最近访问');
  assert.match(await options().first().innerText(), /果园调研报告/);
  await shot('01-recent');
  await search().fill('打开');
  await tab('命令').click();
  assert.match(await options().first().innerText(), /打开项目文件夹/);
  await search().press('ArrowDown');
  assert.equal(await options().nth(1).getAttribute('aria-selected'), 'true');
  await search().press('Escape');
  await absent(search());
  await focused(composer());
  assert.equal(await composer().inputValue(), '未发送草稿白鹭');
  await open('Meta+KeyG');
  assert.equal(await tab('会话').getAttribute('aria-selected'), 'true');
  await search().fill('未发送草稿白鹭');
  await page.locator('.pg-empty').waitFor();
  await search().fill('每周进度');
  await item('每周进度').click();
  await select(ids[1]);
  await composer().fill('第二个会话的独立草稿');
  await open('Meta+Shift+KeyP');
  await search().fill('整理本月');
  await search().fill('龙眼地图');
  await item('果园调研报告').locator('small mark').first().waitFor();
  assert.equal(await options().count(), 1);
  assert.equal(await item('果园调研报告').locator('small mark').count(), 2);
  await shot('02-message');
  await search().dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await search().waitFor();
  await search().press('Enter');
  await select(initial.id);
  await local().waitFor();
  await hitCount('1 / 2');
  await focused(local());
  assert.equal(await local().inputValue(), '龙眼地图');
  assert.equal(
    await page.evaluate(() => [...CSS.highlights.get('pi-finder-current')][0].toString()),
    '龙眼地图',
  );
  await local().press('Enter');
  await hitCount('2 / 2');
  await shot('03-landed');
  await b('关闭查找').click();
  await absent(local());
  assert.equal(await composer().inputValue(), '未发送草稿白鹭');
  await page.keyboard.press('Meta+BracketLeft');
  await select(ids[1]);
  assert.equal(await composer().inputValue(), '第二个会话的独立草稿');
  await page.keyboard.press('Meta+BracketRight');
  await select(initial.id);
  await open();
  await search().fill('资料');
  await tab('项目').click();
  assert.equal(await item('资料').count(), 2);
  await tab('会话').click();
  await b('筛选').click();
  await search().fill('');
  const projectToggle = page.getByRole('button', { name: '筛选项目', exact: true });
  const projectPop = page.getByRole('group', { name: '项目筛选面板' });
  const projectOption = (path) => projectPop.locator('.pg-project-option').filter({ hasText: path });
  const projectCheck = (path) => projectOption(path).getByRole('checkbox');
  const pickProject = async (path) => {
    await projectOption(path).click();
    await eventually(() => projectCheck(path).isChecked(), '项目未选中：' + path);
  };
  const chip = (path) => page.locator('.pg-chip[title="' + path + '"]');
  const archiveChip = page.locator('.pg-active-filters .pg-chip').filter({ hasText: '包含归档' });
  await projectToggle.click();
  await projectPop.waitFor();
  await focused(page.getByRole('textbox', { name: '搜索项目', exact: true }));
  await page.keyboard.press('Escape');
  await absent(projectPop);
  await search().waitFor();
  await focused(projectToggle);
  await projectToggle.click();
  await projectPop.waitFor();
  assert.ok((await projectPop.locator('.pg-project-path').allTextContents()).includes(paths[0]));
  await pickProject(paths[0]);
  await pickProject(paths[1]);
  assert.equal(await projectPop.locator('.pg-project-summary').textContent(), '已选 2 项');
  assert.equal(await projectToggle.locator('.pg-project-badge').textContent(), '2');
  await eventually(async () => (await options().count()) === 2, '两个项目并集应显示两个会话');
  await item('产地档案').waitFor();
  await item('每周进度').waitFor();
  assert.equal(await item('果园调研报告').count(), 0);
  assert.equal(await item('往年五月').count(), 0);
  await search().fill('每周');
  await item('每周进度').waitFor();
  await eventually(async () => (await options().count()) === 1, '项目筛选与搜索词未取交集');
  await search().fill('');
  await eventually(async () => (await options().count()) === 2, '清空搜索词未恢复两个项目的结果');
  await page.getByRole('checkbox', { name: '包含归档' }).check();
  await item('往年五月').waitFor();
  await eventually(async () => (await options().count()) === 3, '包含归档后未显示归档会话');
  await chip(paths[0]).waitFor();
  await chip(paths[1]).waitFor();
  await archiveChip.waitFor();
  await shot('04-project-chips');
  await chip(paths[0]).getByRole('button').click();
  await absent(chip(paths[0]));
  await chip(paths[1]).waitFor();
  await eventually(async () => (await options().count()) === 1, '移除一个项目标签后结果未更新');
  await item('每周进度').waitFor();
  assert.equal(await item('产地档案').count(), 0);
  await page.getByRole('button', { name: '重置搜索筛选', exact: true }).click();
  await absent(page.locator('.pg-active-filters'));
  assert.equal(await page.getByRole('checkbox', { name: '包含归档' }).isChecked(), false);
  await item('产地档案').waitFor();
  await item('每周进度').waitFor();
  assert.equal(await item('往年五月').count(), 0);
  await projectToggle.click();
  await projectPop.waitFor();
  await pickProject(paths[0]);
  await projectToggle.click();
  await absent(projectPop);
  await search().fill('往年');
  await page.locator('.pg-empty').waitFor();
  await page.getByRole('checkbox', { name: '包含归档' }).check();
  await item('往年五月').waitFor();
  await shot('04-archive');
  await item('往年五月').click();
  await b('恢复会话').waitFor();
  await open();
  await search().fill('往年');
  await page.locator('.pg-empty').waitFor();
  await search().fill('换行');
  await item('文件预览自动换行').click();
  await page.locator('[data-pref-anchor="文件预览自动换行"].pref-search-highlight').waitFor();
  await shot('05-settings');
  await page.keyboard.press('Escape');
  await open();
  await search().fill('调查提纲');
  await tab('插件 · 技能').click();
  await item('garden-outline').waitFor();
  await shot('06-plugin');
  await item('garden-outline').click();
  await page.locator('[data-pref-anchor="skill-garden-outline"].pref-search-highlight').waitFor();
  await page.keyboard.press('Escape');
  const alias = '榆树研究计划';
  await page.evaluate(
    ({ path, alias }) => {
      const key = 'friend:sidebar-organization-v1';
      const data = JSON.parse(localStorage.getItem(key) || '{}');
      localStorage.setItem(
        key,
        JSON.stringify({ ...data, projectNames: { ...data.projectNames, [path]: alias } }),
      );
    },
    { path: paths[0], alias },
  );
  await open();
  await search().fill(alias);
  await tab('项目').click();
  await item(alias).waitFor();
  await search().fill(paths[0]);
  await item(alias).waitFor();
  await shot('07-project-alias');
  await search().press('Escape');
  await absent(search());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 520));
  await open();
  await search().fill('龙眼地图');
  await b('筛选').click();
  await item('果园调研报告').waitFor();
  assert.ok(
    await page
      .locator('.pi-global-search')
      .evaluate(
        (el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight,
      ),
  );
  await shot('07-narrow');
  await search().press('Escape');
  await absent(search());
  await page.keyboard.press('Meta+Shift+BracketRight');
  await absent(b('恢复会话'));
  assert.equal(service.requests.length, 1);
  assert.deepEqual(service.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS search across sessions, draft and history, category filters, archive, keyboard, message, plugin and settings links',
  );
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await service.close();
}
