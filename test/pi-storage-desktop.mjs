import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'storage');
mkdirSync(out, { recursive: true });
const proof = { sourceSha256, passed: false, screens: [], errors: [] };
const service = await fixture(() => '已核对三份调研记录，保留原始资料。');
const client = await isolatedApp(service, exe);
let page, app;
const b = (name) => page.getByRole('button', { name, exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const scan = () => page.evaluate(() => window.friendPi.storage());
const nav = () => page.getByRole('navigation', { name: '设置导航' });
const category = (id) => page.locator(`.pi-storage-details [data-storage-category="${id}"] .pi-storage-size`);
const rows = () => page.locator('.pi-storage-conversation-row');
const row = (id) => page.locator(`.pi-storage-conversation-row[data-session-id="${id}"]`);
const scope = () => page.getByLabel('筛选对话类型', { exact: true });
const days = () => page.getByLabel('筛选未活动时间', { exact: true });
const saved = (id, key, value) =>
  eventually(
    async () => (await state()).sessions.find((s) => s.id === id)?.[key] === value,
    `会话 ${key} 未保存`,
  );
const exactBytes = async (loc) => Number((await loc.getAttribute('title')).replace(' B', ''));
async function shot(label) {
  await page.screenshot({ path: join(out, label + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(label);
}
async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await b('设置').waitFor();
  await app.evaluate(({ shell }) => {
    shell.openPath = async (path) => {
      globalThis.storageOpened = path;
      return '';
    };
  });
}
async function settings(section) {
  if (!(await nav().isVisible())) await b('设置').click();
  await nav().getByRole('button', { name: section, exact: true }).click();
}
async function openStorage() {
  await settings('存储空间');
  await b('重新统计').waitFor();
}
async function add(title, patch) {
  const { id } = await act({ type: 'new', title });
  if (patch) await act({ type: 'update', id, patch });
  return id;
}
function fixtureFile(relative, bytes) {
  const path = join(client.data, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 0x61));
}

try {
  await launch();
  const first = (await state()).sessions.find((s) => s.kind === 'chat');
  const title = '研究记录 A';
  const composer = page.getByRole('textbox', { name: '输入消息', exact: true });
  await composer.fill('请核对这三份调研记录。');
  await composer.press('Enter');
  await page.getByText('已核对三份调研记录，保留原始资料。', { exact: true }).waitFor();
  await saved(first.id, 'status', 'idle');
  await act({ type: 'update', id: first.id, patch: { title } });
  const pinned = await add('置顶参考', { pinned: true });
  const archived = await add('归档参考', { archived: true });
  const older = await add('长期记录');
  const assistant = (await act({ type: 'assistant' })).id;
  await client.closeWindow();
  // The fixture directory is isolated. Age persisted catalog timestamps while the host is closed.
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'));
  try {
    for (const [id, age] of [
      [first.id, 100],
      [pinned, 210],
      [archived, 45],
      [older, 220],
    ]) {
      const stored = JSON.parse(db.prepare('SELECT data FROM sessions WHERE id=?').get(id).data);
      stored.updated = Date.now() - age * 86_400_000;
      db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(stored), id);
    }
  } finally {
    db.close();
  }
  await launch();
  fixtureFile('staging/storage-fixture.txt', 1500);
  fixtureFile('workspaces/storage-fixture.txt', 7000);
  fixtureFile('chromium/storage-fixture.txt', 700);
  fixtureFile('storage-fixture.txt', 200);
  writeFileSync(join(client.workspace, 'outside-storage-fixture.txt'), Buffer.alloc(400_000));
  symlinkSync(client.workspace, join(client.data, 'outside-storage-fixture'));
  await openStorage();
  assert.ok((await exactBytes(category('cache'))) >= 1500);
  assert.ok((await exactBytes(category('files'))) >= 7000);
  assert.ok((await exactBytes(category('browser'))) >= 700);
  assert.ok((await exactBytes(category('other'))) >= 200);
  await page.getByText(/已跳过 [1-9]\d* 个链接/).waitFor();
  const totals = await page.locator('.pi-storage-settings').evaluate((panel) => {
    const total = Number(panel.querySelector('.pi-storage-summary-value strong').title.replace(' B', ''));
    const values = [...panel.querySelectorAll('.pi-storage-details [data-storage-category]')].map((row) => ({
      id: row.dataset.storageCategory,
      bytes: Number(row.querySelector('.pi-storage-size').title.replace(' B', '')),
      width: Number.parseFloat(
        panel.querySelector(`.pi-storage-bar [data-storage-category="${row.dataset.storageCategory}"]`).style
          .width,
      ),
    }));
    return { total, values };
  });
  assert.equal(
    totals.total,
    totals.values.reduce((sum, row) => sum + row.bytes, 0),
  );
  for (const item of totals.values)
    assert.ok(Math.abs(item.width - (item.bytes / totals.total) * 100) <= 0.001, JSON.stringify(item));
  const initialReport = await scan();
  assert.ok(initialReport.sessionBytes[first.id] > 0);
  assert.ok(initialReport.skippedLinks >= 1);
  proof.categories = initialReport.categories;
  await page
    .getByRole('region', { name: '存储占用', exact: true })
    .getByRole('button', { name: '打开文件夹' })
    .click();
  await eventually(
    async () => (await app.evaluate(() => globalThis.storageOpened)) === client.data,
    '错误的存储文件夹',
  );
  await shot('01-overview');
  const cache = await exactBytes(category('cache'));
  fixtureFile('staging/storage-extra.txt', 4096);
  await b('重新统计').click();
  await eventually(
    async () => (await exactBytes(category('cache'))) === cache + 4096,
    '重新统计未读取新增文件',
  );
  await b('查看对话').click();
  await scope().selectOption('normal');
  await days().selectOption('180');
  assert.equal(await rows().count(), 2);
  assert.equal(await rows().filter({ hasText: '置顶参考' }).count(), 1);
  assert.equal(await rows().filter({ hasText: '长期记录' }).count(), 1);
  assert.equal(await b('归档 置顶参考').count(), 0);
  await days().selectOption('90');
  assert.equal(await rows().count(), 3);
  await days().selectOption('30');
  assert.equal(await rows().count(), 3);
  await scope().selectOption('archived');
  assert.equal(await rows().count(), 1);
  await page.getByRole('button', { name: '打开会话 归档参考', exact: true }).waitFor();
  await days().selectOption('0');
  await scope().selectOption('assistant');
  await row(assistant).waitFor();
  assert.equal(await row(assistant).getByRole('button', { name: /归档/ }).count(), 0);
  for (const id of [pinned, assistant, archived]) {
    const rejected = await page.evaluate(async (sessionId) => {
      try {
        await window.friendPi.storageArchive(sessionId);
        return false;
      } catch {
        return true;
      }
    }, id);
    assert.equal(rejected, true, '存储页必须保护置顶、助理和已归档会话');
  }
  await scope().selectOption('normal');
  await days().selectOption('90');
  await shot('02-conversations');
  await b('归档 ' + title).click();
  await saved(first.id, 'archived', true);
  await page
    .getByRole('status')
    .filter({ hasText: '已归档「' + title + '」' })
    .waitFor();
  await scope().selectOption('archived');
  await days().selectOption('0');
  await row(first.id).waitFor();
  await shot('03-archived');
  const after = await scan();
  assert.equal(after.sessionBytes[first.id], initialReport.sessionBytes[first.id]);
  await b('打开会话 ' + title).click();
  await b('恢复会话').waitFor();
  await page.getByText('已核对三份调研记录，保留原始资料。', { exact: true }).waitFor();
  await settings('已归档任务');
  await b('恢复 ' + title).click();
  await saved(first.id, 'archived', false);
  await openStorage();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 520));
  await b('查看对话').click();
  const fits = await page
    .locator('.pi-storage-settings')
    .evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  assert.equal(fits, true);
  await shot('04-narrow');
  assert.deepEqual(service.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log(
    'PASS storage categories, actual proportions, recount, root folder, filters, guarded archive, retained transcript, restore',
  );
} finally {
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await service.close();
}
