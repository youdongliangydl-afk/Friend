import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, repo, eventually } from './pi-desktop-fixture.mjs';

const dir = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'sidebar-organization');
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
  throw Error('organization actions should not call a model');
});
const client = await isolatedApp(server, exeArg);
let page;
let app;

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exact = (name) => new RegExp('^\\s*' + escapeRegExp(name) + '\\s*$');
const starts = (name) => new RegExp('^\\s*' + escapeRegExp(name));
const act = (action) => page.evaluate((a) => window.friendPi.act(a), action);
const sessions = () => page.evaluate(async () => (await window.friendPi.snapshot()).sessions);
const button = (name) => page.getByRole('button', { name, exact: true });
const sectionButton = (name) => button('分区操作 ' + name);
const projectGroup = (name) =>
  page
    .locator('.pi-project')
    .filter({ has: page.locator('.pi-project-title .pi-label', { hasText: name }) })
    .first();
const projectNames = async () =>
  (await page.locator('.pi-project-title .pi-label').allInnerTexts()).map((text) => text.trim());

function actionLocator(container, name) {
  const start = starts(name);
  const whole = exact(name);
  return container
    .getByRole('menuitem', { name: start })
    .or(container.getByRole('menuitemcheckbox', { name: start }))
    .or(container.getByRole('menuitemradio', { name: start }))
    .or(container.getByRole('button', { name: start }))
    .or(container.getByRole('option', { name: start }))
    .or(container.getByRole('radio', { name: start }))
    .or(
      container
        .locator(
          'button:visible, [role="menuitem"]:visible, [role="menuitemcheckbox"]:visible, [role="menuitemradio"]:visible, [role="option"]:visible, [role="radio"]:visible',
        )
        .filter({ hasText: whole }),
    )
    .first();
}

const sectionOf = (name) =>
  page
    .locator('[data-section-id]')
    .filter({ has: sectionButton(name) })
    .first();

async function openSectionActions(name) {
  await sectionButton(name).click();
  await actionLocator(page, '删除分区').waitFor();
}

async function shot(name) {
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
  await button('打开项目').waitFor();
}

async function settleDialog(dialog) {
  const confirm = dialog.getByRole('button', {
    name: /^(移出|移出分区|移动.*|确定|保存.*|确认.*|加入.*|应用|完成.*)$/,
  });
  const outcome = await eventually(async () => {
    if (!(await dialog.isVisible())) return 'closed';
    if (await confirm.count()) {
      const target = confirm.first();
      if ((await target.isVisible()) && (await target.isEnabled())) return 'confirm';
    }
    return false;
  }, '分区操作对话框未完成');
  if (outcome === 'confirm') {
    await confirm.first().click();
    await dialog.waitFor({ state: 'hidden' });
  }
}

async function chooseExistingSection(dialog, name) {
  await actionLocator(dialog, name).click();
  await settleDialog(dialog);
}

async function pinState(name) {
  await button('项目操作 ' + name).click();
  const unpin = actionLocator(page, '取消置顶');
  const pin = actionLocator(page, '置顶');
  await unpin.or(pin).first().waitFor();
  let state = null;
  if (await unpin.count()) {
    state = '取消置顶';
  } else {
    state = await pin
      .first()
      .evaluate((node) => ({
        checked: node.getAttribute('aria-checked'),
        pressed: node.getAttribute('aria-pressed'),
        dataState: node.getAttribute('data-state'),
      }))
      .catch(() => null);
  }
  await page.keyboard.press('Escape');
  await actionLocator(page, '编辑项目')
    .waitFor({ state: 'hidden' })
    .catch(() => {});
  return state;
}

async function moveSessionIntoExistingSection(id, sectionName, { screenshot } = {}) {
  const row = page.locator(`[data-session-id="${id}"]`);
  await row.waitFor();
  await row.click({ button: 'right' });
  const popover = row.locator('.pi-row-popover');
  await popover.waitFor();
  if (screenshot) await shot(screenshot);
  await actionLocator(popover, '移动到分区').click();
  const dialog = page.getByRole('dialog').last();
  await dialog.waitFor();
  await actionLocator(dialog, sectionName).waitFor();
  await chooseExistingSection(dialog, sectionName);
}

const projectBIds = [];
let other;
let baseWorkspace;
let externalId;

try {
  assert.ok(result.sourceSha256, '缺少构建清单 sourceSha256');
  await open();
  await page.locator('.pi-project-title').first().waitFor();

  const original = (await sessions()).find((session) => session.kind === 'chat');
  assert.ok(original, '需要一个初始聊天会话');
  baseWorkspace = original.workspace;
  mkdirSync(baseWorkspace, { recursive: true });
  writeFileSync(join(baseWorkspace, 'fixture.txt'), 'sidebar organization fixture\n');
  assert.ok(existsSync(join(baseWorkspace, 'fixture.txt')), '初始工作区应放好测试文件');
  await act({ type: 'update', id: original.id, patch: { title: '验收总览' } });
  await act({ type: 'new', workspace: baseWorkspace, title: '侧栏独立会话' });
  const external = await eventually(
    async () => (await sessions()).find((session) => session.title === '侧栏独立会话'),
    '未创建侧栏独立会话',
  );
  externalId = external.id;
  await page.locator(`[data-session-id="${externalId}"]`).waitFor();

  other = join(client.root, '资料整理');
  mkdirSync(other);
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, other);
  await button('打开项目').click();
  await button('项目操作 资料整理').waitFor();

  const chosen = await eventually(
    async () => (await sessions()).find((session) => session.workspace === other),
    '打开真实目录后应生成项目会话',
  );
  await act({ type: 'update', id: chosen.id, patch: { title: '项目会话甲' } });
  await act({ type: 'new', workspace: other, title: '项目会话乙' });
  await act({ type: 'new', workspace: other, title: '项目会话丙' });
  const projectSessions = await eventually(async () => {
    const all = await sessions();
    const found = ['项目会话甲', '项目会话乙', '项目会话丙'].map((title) =>
      all.find((session) => session.title === title),
    );
    return found.every(Boolean) ? found : false;
  }, '项目会话未创建');
  projectBIds.push(...projectSessions.map((session) => session.id));
  for (const id of projectBIds) await page.locator(`[data-session-id="${id}"]`).waitFor();

  await check('项目菜单与编辑显示名', async () => {
    const titleLabel = page.locator('.pi-project-title .pi-label').filter({ hasText: '资料整理' }).first();
    await titleLabel.click({ button: 'right' });
    const edit = actionLocator(page, '编辑项目');
    await edit.waitFor();
    const menu = page.locator('dialog.pi-organizer-dialog.pi-organizer-menu').last();
    await menu.waitFor();
    const menuStyle = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        radius: parseFloat(style.borderTopLeftRadius),
        position: style.position,
        top: rect.top,
        left: rect.left,
        right: rect.right,
        bottom: rect.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    });
    assert.ok(
      Number.isFinite(menuStyle.radius) && menuStyle.radius >= 9.5 && menuStyle.radius <= 12,
      '项目菜单圆角未生效：' + JSON.stringify(menuStyle),
    );
    assert.equal(menuStyle.position, 'fixed', '项目菜单应固定定位：' + JSON.stringify(menuStyle));
    assert.ok(
      menuStyle.left >= -1 &&
        menuStyle.top >= -1 &&
        menuStyle.right <= menuStyle.viewportWidth + 1 &&
        menuStyle.bottom <= menuStyle.viewportHeight + 1,
      '项目菜单越出窗口：' + JSON.stringify(menuStyle),
    );
    await shot('01-project-menu');
    assert.ok((await actionLocator(page, '置顶').count()) > 0, '项目菜单缺少置顶');
    assert.ok((await actionLocator(page, '移动到分区').count()) > 0, '项目菜单缺少移动到分区');
    await edit.click();

    const dialog = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('textbox', { name: '项目名称' }) })
      .first();
    await dialog.waitFor();
    const input = dialog.getByRole('textbox', { name: '项目名称' });
    assert.equal(await input.inputValue(), '资料整理');
    await input.fill('读书会资料');
    await shot('02-edit-project');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    await button('项目操作 读书会资料').waitFor();
    assert.equal(await button('项目操作 资料整理').count(), 0);
    const label = projectGroup('读书会资料').locator('.pi-project-title .pi-label').first();
    assert.match((await label.innerText()).trim(), /读书会资料/);
    assert.equal(basename(other), '资料整理', '显示名改动不应改动真实目录名');
    assert.ok(existsSync(other));
    const current = await sessions();
    for (const id of projectBIds)
      assert.equal(current.find((session) => session.id === id)?.workspace, other);
  });

  await check('项目置顶', async () => {
    await button('项目操作 读书会资料').click();
    const pin = actionLocator(page, '置顶');
    await pin.waitFor();
    await shot('03-project-actions');
    await pin.click();
    await eventually(async () => (await projectNames())[0] === '读书会资料', '置顶后项目应排在最前');
    await page.keyboard.press('Escape');
    await actionLocator(page, '编辑项目')
      .waitFor({ state: 'hidden' })
      .catch(() => {});
  });

  await check('项目整体进入新建分区', async () => {
    await button('项目操作 读书会资料').click();
    await actionLocator(page, '移动到分区').click();
    const dialog = page.getByRole('dialog').last();
    await dialog.waitFor();
    await actionLocator(dialog, '新建分区').waitFor();
    await shot('04-section-dialog');
    await actionLocator(dialog, '新建分区').click();
    const input = dialog.getByRole('textbox', { name: '分区名称' });
    await input.waitFor();
    await input.fill('学习资料');
    await shot('05-new-section');
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });

    await sectionButton('学习资料').waitFor();
    const section = sectionOf('学习资料');
    await section.getByRole('button', { name: '项目操作 读书会资料', exact: true }).waitFor();
    for (const id of projectBIds) {
      await section.locator(`[data-session-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
    }
    await shot('06-project-in-section');
  });

  await check('单独会话迁入已有分区', async () => {
    const section = sectionOf('学习资料');
    const row = page.locator(`[data-session-id="${externalId}"]`);
    await row.waitFor();
    assert.equal(await section.locator(`[data-session-id="${externalId}"]`).count(), 0);
    await moveSessionIntoExistingSection(externalId, '学习资料', { screenshot: '07-session-menu' });
    await section.locator(`[data-session-id="${externalId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${externalId}"]`).count(), 1);
    assert.equal((await sessions()).find((session) => session.id === externalId)?.workspace, baseWorkspace);
    await shot('08-session-in-section');
  });

  await check('单独会话移出分区', async () => {
    const section = sectionOf('学习资料');
    const row = section.locator(`[data-session-id="${externalId}"]`);
    await row.click({ button: 'right' });
    const popover = row.locator('.pi-row-popover');
    await popover.waitFor();
    const direct = actionLocator(popover, '移出分区');
    if (await direct.count()) {
      await direct.first().click();
    } else {
      await actionLocator(popover, '移动到分区').click();
      const dialog = page.getByRole('dialog').last();
      await dialog.waitFor();
      await actionLocator(dialog, '移出分区').click();
      await settleDialog(dialog);
    }
    await eventually(
      async () => (await page.locator(`[data-section-id] [data-session-id="${externalId}"]`).count()) === 0,
      '会话应移出分区',
    );
    assert.equal(await page.locator(`[data-session-id="${externalId}"]`).count(), 1);
    assert.equal((await sessions()).find((session) => session.id === externalId)?.workspace, baseWorkspace);
    await shot('09-session-outside-section');
  });

  await check('单独会话重新加入已有分区', async () => {
    await moveSessionIntoExistingSection(externalId, '学习资料');
    await sectionOf('学习资料').locator(`[data-session-id="${externalId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${externalId}"]`).count(), 1);
  });

  await check('重命名分区', async () => {
    const before = sectionOf('学习资料');
    const oldId = await before.getAttribute('data-section-id');
    await openSectionActions('学习资料');
    assert.ok((await actionLocator(page, '删除分区').count()) > 0, '分区菜单缺少删除分区');
    await actionLocator(page, '重命名分区').click();
    const dialog = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('textbox', { name: '分区名称' }) })
      .first();
    await dialog.waitFor();
    const input = dialog.getByRole('textbox', { name: '分区名称' });
    await input.fill('学习园地');
    await shot('10-rename-section');
    const submit = dialog.getByRole('button', { name: /^(保存|确定|重命名|确认|完成)/ });
    await submit.first().click();
    await dialog.waitFor({ state: 'hidden' });
    await sectionButton('学习园地').waitFor();
    assert.equal(await sectionButton('学习资料').count(), 0);
    const after = sectionOf('学习园地');
    assert.equal(await after.getAttribute('data-section-id'), oldId);
    assert.equal(await after.locator(`[data-session-id="${externalId}"]`).count(), 1);
    for (const id of projectBIds) assert.equal(await after.locator(`[data-session-id="${id}"]`).count(), 1);
    await shot('11-section-renamed');
  });

  await check('重启后保留项目、分区、置顶与迁移', async () => {
    await client.closeWindow();
    await open();
    await button('项目操作 读书会资料').waitFor();
    await sectionButton('学习园地').waitFor();
    assert.equal(await button('项目操作 资料整理').count(), 0);
    const section = sectionOf('学习园地');
    await section.getByRole('button', { name: '项目操作 读书会资料', exact: true }).waitFor();
    for (const id of projectBIds) {
      await section.locator(`[data-session-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
    }
    await section.locator(`[data-session-id="${externalId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${externalId}"]`).count(), 1);
    const current = await sessions();
    for (const id of projectBIds)
      assert.equal(current.find((session) => session.id === id)?.workspace, other);
    assert.equal(current.find((session) => session.id === externalId)?.workspace, baseWorkspace);
    assert.ok(existsSync(other));
    assert.ok(existsSync(join(baseWorkspace, 'fixture.txt')));

    const order = await projectNames();
    const pin = await pinState('读书会资料');
    assert.ok(
      order[0] === '读书会资料' ||
        pin === '取消置顶' ||
        pin?.checked === 'true' ||
        pin?.pressed === 'true' ||
        pin?.dataState === 'checked' ||
        pin?.dataState === 'on',
      '置顶状态应在重启后保留',
    );
    await shot('12-restart-persist');
  });

  await check('删除分区后会话与工作区未变', async () => {
    const before = (await sessions()).map((session) => session.id).sort();
    const sectionId = await sectionOf('学习园地').getAttribute('data-section-id');
    await openSectionActions('学习园地');
    await actionLocator(page, '删除分区').click();
    const confirm = page
      .getByRole('dialog')
      .getByRole('button', { name: /^(删除|删除分区|确认删除|确定|确认)/ });
    const outcome = await eventually(async () => {
      if ((await page.locator(`[data-section-id="${sectionId}"]`).count()) === 0) return 'removed';
      if (await confirm.count()) {
        const target = confirm.first();
        if ((await target.isVisible()) && (await target.isEnabled())) return 'confirm';
      }
      return false;
    }, '删除分区未完成');
    if (outcome === 'confirm') {
      await confirm.first().click();
      await eventually(
        async () => (await page.locator(`[data-section-id="${sectionId}"]`).count()) === 0,
        '确认后分区仍存在',
      );
    }
    await button('项目操作 读书会资料').waitFor();
    assert.equal(await page.locator('[data-section-id]').count(), 0);
    const after = await sessions();
    assert.deepEqual(after.map((session) => session.id).sort(), before);
    for (const id of projectBIds) {
      await page.locator(`[data-session-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
      assert.equal(after.find((session) => session.id === id)?.workspace, other);
    }
    await page.locator(`[data-session-id="${externalId}"]`).waitFor();
    assert.equal(await page.locator(`[data-session-id="${externalId}"]`).count(), 1);
    assert.equal(after.find((session) => session.id === externalId)?.workspace, baseWorkspace);
    assert.ok(existsSync(other));
    assert.ok(existsSync(join(baseWorkspace, 'fixture.txt')));
    await shot('13-section-deleted');
  });

  await check('删除后重启仍保留会话与工作区', async () => {
    await client.closeWindow();
    await open();
    await button('项目操作 读书会资料').waitFor();
    assert.equal(await page.locator('[data-section-id]').count(), 0);
    const current = await sessions();
    for (const id of [...projectBIds, externalId]) {
      await page.locator(`[data-session-id="${id}"]`).waitFor();
      assert.equal(await page.locator(`[data-session-id="${id}"]`).count(), 1);
    }
    for (const id of projectBIds)
      assert.equal(current.find((session) => session.id === id)?.workspace, other);
    assert.equal(current.find((session) => session.id === externalId)?.workspace, baseWorkspace);
    const label = projectGroup('读书会资料').locator('.pi-project-title .pi-label').first();
    assert.match((await label.innerText()).trim(), /读书会资料/);
    assert.ok(existsSync(other));
    await shot('14-final-persist');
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
