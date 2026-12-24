import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, repo, eventually } from './pi-desktop-fixture.mjs';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'bulk-archive');
mkdirSync(dir, { recursive: true });
const exeArg = process.argv[2] ? resolve(process.argv[2]) : undefined;

function readSourceSha256(executable) {
  const candidates = [];
  if (executable) candidates.push(resolve(dirname(executable), '../Resources/app/dist-pi/build-info.json'));
  candidates.push(join(repo, 'dist-pi', 'build-info.json'));
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const value = JSON.parse(readFileSync(file, 'utf8')).sourceSha256;
      if (typeof value === 'string' && value) return value;
    } catch {}
  }
  return null;
}

const result = {
  sourceSha256: readSourceSha256(exeArg),
  passed: false,
  checks: [],
  errors: [],
  screenshots: [],
};
const server = await fixture(() => {
  throw Error('bulk archive actions should not call a model');
});
const client = await isolatedApp(server, exeArg);
let page;
let app;

const act = (action) => page.evaluate((a) => window.friendPi.act(a), action);
const sessions = () => page.evaluate(async () => (await window.friendPi.snapshot()).sessions);
const button = (name) => page.getByRole('button', { name, exact: true });
const nav = () => page.getByRole('navigation', { name: '设置导航' });
const archiveRegion = () => page.getByRole('region', { name: '已归档任务列表' });
const archiveSearch = () => archiveRegion().getByRole('searchbox', { name: '搜索已归档任务' });

async function shot(name) {
  if (!page) return;
  await page.screenshot({ path: join(dir, name + '.png'), scale: 'css', animations: 'disabled' });
  result.screenshots.push(name + '.png');
}

async function check(name, body) {
  try {
    await body();
    result.checks.push({ name, passed: true });
  } catch (error) {
    result.checks.push({ name, passed: false, error: error.message });
    throw error;
  }
}

async function open() {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await page.locator('.pi-sidebar').waitFor();
  await button('打开项目').waitFor();
}

async function waitText(locator, text, timeout = 15_000) {
  return eventually(
    async () => {
      if ((await locator.count()) === 0) return false;
      return (await locator.first().innerText()).includes(text);
    },
    `未显示文本：${text}`,
    timeout,
  );
}

async function openProjectMenu(name) {
  await button('项目操作 ' + name).click();
  await page.getByRole('menu', { name: '项目操作' }).waitFor();
}

async function projectAction(name) {
  await page.getByRole('menuitem', { name, exact: true }).click();
}

async function renameProject(current, next) {
  await openProjectMenu(current);
  await projectAction('编辑项目');
  const dialog = page.getByRole('dialog', { name: '编辑项目' });
  await dialog.waitFor();
  const input = dialog.getByRole('textbox', { name: '项目名称' });
  await input.fill(next);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await button('项目操作 ' + next).waitFor();
}

async function openArchiveDialog(name) {
  await openProjectMenu(name);
  await projectAction('归档对话');
  const dialog = page.getByRole('dialog', { name: '归档对话' });
  await dialog.waitFor();
  return dialog;
}

async function openArchivedSettings() {
  await button('设置').click();
  await nav().getByRole('button', { name: '已归档任务' }).click();
  await archiveRegion().waitFor();
  await archiveSearch().waitFor();
}

const project1Name = '验收甲项目';
const project2Name = '验收乙项目';
let p1a, p1b, p2a, p2b, p2arch;
let baseWorkspace;
let other;

try {
  assert.ok(result.sourceSha256, '缺少构建清单 sourceSha256');
  await open();
  await page.locator('.pi-project-title').first().waitFor();

  // Open a real workspace outside the automatically created temporary chat.
  baseWorkspace = join(client.root, '验收甲目录');
  mkdirSync(baseWorkspace);
  writeFileSync(join(baseWorkspace, 'fixture.txt'), 'bulk archive fixture\n');
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, baseWorkspace);
  p1a = (await act({ type: 'new', choose: true, title: '甲项目会话一' })).id;
  await act({ type: 'update', id: p1a, patch: { title: '甲项目会话一' } });
  await act({ type: 'new', workspace: baseWorkspace, title: '甲项目会话二' });
  p1b = (
    await eventually(
      async () => (await sessions()).find((session) => session.title === '甲项目会话二'),
      '未创建甲项目会话二',
    )
  ).id;

  // 真实隔离项目二：打开独立目录，两条普通会话、一个已归档项 + 一个文件。
  other = join(client.root, '验收乙目录');
  mkdirSync(other);
  writeFileSync(join(other, 'notes.txt'), 'bulk archive other fixture\n');
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, other);
  await button('打开项目').click();
  const otherFolder = basename(other);
  await button('项目操作 ' + otherFolder).waitFor();
  const opened = await eventually(
    async () => (await sessions()).find((session) => session.workspace === other && !session.archived),
    '打开真实目录后应生成项目会话',
  );
  p2a = opened.id;
  await act({ type: 'update', id: p2a, patch: { title: '乙项目会话一' } });
  await act({ type: 'new', workspace: other, title: '乙项目会话二' });
  await act({ type: 'new', workspace: other, title: '乙项目旧归档' });
  const seeded = await eventually(async () => {
    const all = await sessions();
    const a = all.find((session) => session.title === '乙项目会话一');
    const b = all.find((session) => session.title === '乙项目会话二');
    const c = all.find((session) => session.title === '乙项目旧归档');
    return a && b && c ? { a, b, c } : false;
  }, '乙项目会话未创建');
  p2b = seeded.b.id;
  p2arch = seeded.c.id;
  await act({ type: 'update', id: p2arch, patch: { archived: true } });
  await eventually(
    async () => (await sessions()).find((session) => session.id === p2arch)?.archived === true,
    '乙项目旧归档未标记',
  );
  for (const id of [p1a, p1b, p2a, p2b]) await page.locator(`[data-session-id="${id}"]`).waitFor();
  await renameProject(basename(baseWorkspace), project1Name);
  await renameProject(otherFolder, project2Name);
  await shot('01-seeded');

  await check('项目归档对话显示选中数并支持取消与部分选择', async () => {
    let dialog = await openArchiveDialog(project1Name);
    const hint = dialog.locator('.pi-archive-toolbar .pi-organizer-hint');
    await waitText(hint, '共 2 个可归档 · 已选 2 个');
    const archiveLayout = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const options = Array.from(element.querySelectorAll('.pi-archive-option'), (option) => {
        const check = option.querySelector('input[type="checkbox"]').getBoundingClientRect();
        const title = option.querySelector('.pi-organizer-item-name').getBoundingClientRect();
        const row = option.getBoundingClientRect();
        return {
          checkWidth: check.width,
          checkHeight: check.height,
          titleWidth: title.width,
          titleHeight: title.height,
          titleLeft: title.left,
          titleRight: title.right,
          rowLeft: row.left,
          rowRight: row.right,
        };
      });
      return {
        radius: parseFloat(style.borderTopLeftRadius),
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        options,
      };
    });
    assert.ok(
      Number.isFinite(archiveLayout.radius) && archiveLayout.radius >= 11.5 && archiveLayout.radius <= 14,
      '归档对话圆角未生效：' + JSON.stringify(archiveLayout),
    );
    assert.ok(
      archiveLayout.left >= -1 &&
        archiveLayout.top >= -1 &&
        archiveLayout.right <= archiveLayout.viewportWidth + 1 &&
        archiveLayout.bottom <= archiveLayout.viewportHeight + 1,
      '归档对话越出窗口：' + JSON.stringify(archiveLayout),
    );
    assert.equal(archiveLayout.options.length, 2, '归档对话应列出两个选项');
    for (const option of archiveLayout.options) {
      assert.ok(
        option.checkWidth >= 13 &&
          option.checkWidth <= 15 &&
          option.checkHeight >= 13 &&
          option.checkHeight <= 15,
        '归档复选框宽度不符：' + JSON.stringify(option),
      );
      assert.ok(
        option.titleWidth >= 80 &&
          option.titleHeight > 0 &&
          option.titleLeft >= archiveLayout.left - 1 &&
          option.titleRight <= archiveLayout.right + 1 &&
          option.titleLeft >= option.rowLeft - 1 &&
          option.titleRight <= option.rowRight + 1,
        '归档标题可见范围异常：' + JSON.stringify(option),
      );
    }
    assert.equal(await dialog.getByRole('checkbox').count(), 2);
    assert.equal(await dialog.getByText('乙项目', { exact: false }).count(), 0, '归档对话不应列出另一项目');
    const confirm = dialog.getByRole('button', { name: '确认归档', exact: true });
    assert.equal(await confirm.isEnabled(), true);
    await shot('02-archive-dialog-selected');

    await dialog.getByRole('button', { name: '取消全选', exact: true }).click();
    await waitText(hint, '已选 0 个');
    await eventually(async () => confirm.isDisabled(), '未选择时确认归档应禁用');
    await shot('03-archive-none-selected');

    const first = dialog.getByRole('checkbox', { name: '甲项目会话一', exact: true });
    await first.click();
    await eventually(async () => first.isChecked(), '部分选择未生效');
    await waitText(hint, '已选 1 个');
    await eventually(async () => confirm.isEnabled(), '部分选择后确认归档应可用');
    await shot('04-archive-partial');

    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const current = await sessions();
    assert.equal(current.find((session) => session.id === p1a).archived, false, '取消归档不应修改会话');
    assert.equal(current.find((session) => session.id === p1b).archived, false, '取消归档不应修改会话');

    dialog = await openArchiveDialog(project1Name);
    await waitText(dialog.locator('.pi-archive-toolbar .pi-organizer-hint'), '已选 2 个');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  });

  await check('确认归档两条且另一项目与文件不受影响', async () => {
    const dialog = await openArchiveDialog(project1Name);
    await waitText(dialog.locator('.pi-archive-toolbar .pi-organizer-hint'), '已选 2 个');
    await dialog.getByRole('button', { name: '确认归档', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await eventually(async () => {
      const all = await sessions();
      return (
        all.find((session) => session.id === p1a)?.archived === true &&
        all.find((session) => session.id === p1b)?.archived === true
      );
    }, '两条甲项目会话应被归档');
    const current = await sessions();
    assert.equal(current.find((session) => session.id === p2a).archived, false, '另一项目会话不应被归档');
    assert.equal(current.find((session) => session.id === p2b).archived, false, '另一项目会话不应被归档');
    assert.equal(current.find((session) => session.id === p2arch).archived, true, '另一项目原有归档项应保持');
    await eventually(
      async () => (await page.locator(`[data-session-id="${p1a}"]`).count()) === 0,
      '归档后甲项目会话应移出列表',
    );
    assert.equal(await page.locator(`[data-session-id="${p1b}"]`).count(), 0);
    for (const id of [p2a, p2b]) assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
    assert.equal(await page.locator(`[data-session-id="${p2arch}"]`).count(), 0);
    assert.ok(existsSync(join(baseWorkspace, 'fixture.txt')), '归档不应删除甲项目文件');
    assert.ok(existsSync(join(other, 'notes.txt')), '归档不应删除乙项目文件');
    await shot('05-after-archive');
  });

  await check('已归档任务按名称和项目别名筛选', async () => {
    await openArchivedSettings();
    const rows = archiveRegion().locator('.pref-archive-row');
    const search = archiveSearch();
    await eventually(async () => (await rows.count()) === 3, '已归档任务应列出三条');
    await waitText(archiveRegion().locator('.pref-archive-count'), '3 条结果');
    await shot('06-archived-list');

    await search.fill('旧归档');
    await eventually(async () => (await rows.count()) === 1, '按名称筛选应剩一条');
    assert.match(await rows.first().innerText(), /乙项目旧归档/);
    await shot('07-filter-name');

    await search.fill('');
    await eventually(async () => (await rows.count()) === 3, '清空筛选应恢复三条');
    await search.fill(project2Name);
    await eventually(async () => (await rows.count()) === 1, '按乙项目别名筛选应剩一条');
    assert.match(await rows.first().innerText(), /乙项目旧归档/);

    await search.fill(project1Name);
    await eventually(async () => (await rows.count()) === 2, '按甲项目别名筛选应剩两条');
    const texts = await rows.allInnerTexts();
    assert.ok(texts.some((text) => text.includes('甲项目会话一')));
    assert.ok(texts.some((text) => text.includes('甲项目会话二')));
    assert.ok(
      texts.every((text) => !text.includes('乙项目旧归档')),
      '别名筛选不应包含其他项目',
    );
    await shot('08-filter-alias');
  });

  await check('批量恢复支持全选取消且隐藏归档项不恢复', async () => {
    const region = archiveRegion();
    const rows = region.locator('.pref-archive-row');
    // 当前仍按甲项目别名筛选：两条可见，乙项目旧归档被隐藏。
    await eventually(async () => (await rows.count()) === 2, '批量恢复前应显示两条');
    const batch = region.getByRole('button', { name: '批量恢复', exact: true });
    await batch.click();
    const selectAll = region.getByRole('button', { name: '全选当前结果', exact: true });
    await selectAll.waitFor();
    await eventually(
      async () => (await region.getByRole('checkbox').count()) === 2,
      '批量模式应显示两个复选框',
    );
    const confirm = region.getByRole('button', { name: '确认恢复', exact: true });
    const confirmCount = region.locator('.pref-archive-confirm-count');
    const one = region.getByRole('checkbox', { name: '选择归档任务 甲项目会话一', exact: true });
    const two = region.getByRole('checkbox', { name: '选择归档任务 甲项目会话二', exact: true });

    await selectAll.click();
    await eventually(async () => (await one.isChecked()) && (await two.isChecked()), '全选应选中可见两条');
    await eventually(
      async () => (await selectAll.getAttribute('aria-pressed')) === 'true',
      '全选状态应反映按下',
    );
    await waitText(confirmCount, '2');
    for (const row of await rows.all()) {
      const boxes = await row.evaluate((element) => {
        const rect = (selector) => element.querySelector(selector).getBoundingClientRect();
        return {
          check: rect('input').width,
          title: rect('.pref-archive-name > span').width,
          right: rect('.pi-button').right,
          edge: element.getBoundingClientRect().right,
        };
      });
      assert.ok(
        boxes.check >= 14 && boxes.check <= 22 && boxes.title >= 80 && boxes.right <= boxes.edge + 1,
        JSON.stringify(boxes),
      );
    }
    await shot('09-batch-all-selected');

    await selectAll.click();
    await eventually(async () => !(await one.isChecked()) && !(await two.isChecked()), '再次点击应取消全选');
    await eventually(
      async () => (await selectAll.getAttribute('aria-pressed')) === 'false',
      '取消全选状态应反映',
    );
    await eventually(async () => confirm.isDisabled(), '未选中时确认恢复应禁用');
    await waitText(confirmCount, '0');
    await shot('10-batch-deselected');

    await region.getByRole('button', { name: '取消', exact: true }).click();
    await batch.waitFor();
    await eventually(
      async () => (await region.getByRole('checkbox').count()) === 0,
      '取消批量模式应隐藏复选框',
    );

    await batch.click();
    await selectAll.waitFor();
    await one.click();
    await waitText(confirmCount, '1');
    await shot('11-batch-partial');
    await selectAll.click();
    await waitText(confirmCount, '2');
    await shot('12-batch-confirm');

    await confirm.click();
    await eventually(async () => (await rows.count()) === 0, '可见已归档任务应全部恢复');
    await waitText(region.locator('.pref-archive-result'), '已恢复 2 个任务');
    const current = await sessions();
    assert.equal(current.find((session) => session.id === p1a).archived, false, '甲项目会话一应已恢复');
    assert.equal(current.find((session) => session.id === p1b).archived, false, '甲项目会话二应已恢复');
    assert.equal(
      current.find((session) => session.id === p2arch).archived,
      true,
      '被筛选隐藏的归档项不应被恢复',
    );
    assert.equal(current.find((session) => session.id === p2a).archived, false);
    assert.equal(current.find((session) => session.id === p2b).archived, false);

    await archiveSearch().fill('');
    await eventually(async () => (await rows.count()) === 1, '清空筛选后应只剩乙项目归档项');
    assert.match(await rows.first().innerText(), /乙项目旧归档/);
    await shot('13-hidden-item-remains');
  });

  await check('重启后恢复结果与剩余归档项保留', async () => {
    await client.closeWindow();
    await open();
    await button('项目操作 ' + project1Name).waitFor();
    await button('项目操作 ' + project2Name).waitFor();
    for (const id of [p1a, p1b, p2a, p2b]) {
      await page.locator(`[data-session-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
    }
    assert.equal(
      await page.locator(`[data-session-id="${p2arch}"]`).count(),
      0,
      '仍归档的会话不应出现在主列表',
    );
    const current = await sessions();
    assert.equal(current.find((session) => session.id === p1a).archived, false);
    assert.equal(current.find((session) => session.id === p1b).archived, false);
    assert.equal(current.find((session) => session.id === p2a).archived, false);
    assert.equal(current.find((session) => session.id === p2b).archived, false);
    assert.equal(current.find((session) => session.id === p2arch).archived, true);
    assert.ok(existsSync(join(baseWorkspace, 'fixture.txt')));
    assert.ok(existsSync(join(other, 'notes.txt')));
    const labels = (await page.locator('.pi-project-title .pi-label').allInnerTexts()).map((text) =>
      text.trim(),
    );
    assert.ok(labels.includes(project1Name), '甲项目显示名应保留');
    assert.ok(labels.includes(project2Name), '乙项目显示名应保留');
    await shot('14-restart-sidebar');

    await openArchivedSettings();
    const region = archiveRegion();
    await eventually(
      async () => (await region.locator('.pref-archive-row').count()) === 1,
      '重启后应只剩一条已归档任务',
    );
    assert.match(await region.locator('.pref-archive-row').first().innerText(), /乙项目旧归档/);
    assert.equal(await region.getByRole('checkbox').count(), 0);
    await shot('15-restart-archived');
  });

  await check('未调用模型或产生页面异常', async () => {
    assert.equal(server.requests.length, 0);
    assert.equal(server.titles.length, 0);
    assert.equal(server.suggestions.length, 0);
    assert.deepEqual(server.errors, []);
    assert.deepEqual(result.errors, []);
  });

  result.passed = true;
} catch (error) {
  result.errors.push(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  if (!result.passed) await shot('failure').catch(() => {});
  writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
