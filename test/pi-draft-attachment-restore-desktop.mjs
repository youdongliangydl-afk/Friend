// Real Electron acceptance for restoring ordinary external draft attachments across a restart.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright',
  'draft-attachment-restore',
);
mkdirSync(output, { recursive: true });
const result = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };
const check = (text) => result.checks.push(text);

const TOKEN_A = 'DRAFT-ATTACHMENT-ALPHA-93715';
const TOKEN_B = 'DRAFT-ATTACHMENT-BETA-48261';
const TOKEN_C = 'DRAFT-ATTACHMENT-GAMMA-51628';
const TOKEN_D = 'DRAFT-ATTACHMENT-DELTA-70452';
const DRAFT_A = '外部草稿 A：请确认重启后仍带着附件。';
const DRAFT_B = '外部草稿 B：修改后不应发送。';
const DRAFT_C = '外部草稿 C：删除后不应发送。';
const DRAFT_D = '外部草稿 D：变成符号链接后不应发送。';
const MISSING = '附件已变化或找不到，请重新选择';

let server;
let client;
let app;
let page;

const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const chips = () => chat().locator('.pi-draft-chip');
const chipRemove = (name) =>
  chat().getByRole('button', { name: '移除 ' + name, exact: true });
const restoredBanner = () => chat().locator('.pi-restored-attachments');
// Startup verification errors use the app-level `.pi-error` alert; composer errors use
// `.pi-compose-error`. Accept either.
const errorBox = () => page.locator('.pi-error, .pi-compose-error');
const button = (name) => page.getByRole('button', { name, exact: true });
const asJson = (body) => JSON.stringify(body);
const storedEntries = () =>
  JSON.parse(readFileSync(join(client.data, 'draft-attachments.json'), 'utf8')).entries;

async function shot(name, record = true) {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  if (record) result.screenshots.push(name + '.png');
}

async function installPicker(file) {
  await app.evaluate(
    ({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
      dialog.showOpenDialogSync = () => [path];
    },
    file,
  );
}

async function addLocalFile(file) {
  await installPicker(file);
  await button('添加附件与工作模式').click();
  await button('添加本地文件').click();
  await chipRemove(basename(file)).waitFor();
}

async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();
}

async function waitForRestoredChip(file, draft) {
  const name = basename(file);
  await eventually(
    async () => {
      const chip = await chipRemove(name).count();
      const banner = await restoredBanner().count();
      const errors = await errorBox().count();
      const value = await input().inputValue();
      return chip === 1 && banner === 0 && errors === 0 && value === draft;
    },
    '重启后未恢复外部附件 chip 或草稿：' + name,
    30_000,
  );
}

async function waitForInvalidAttachment(file) {
  const name = basename(file);
  await eventually(
    async () => {
      if (!(await errorBox().count())) return false;
      const text = await errorBox().innerText().catch(() => '');
      return text.includes(MISSING) && text.includes(name);
    },
    '失效外部附件未显示「' + MISSING + '」错误：' + name,
    30_000,
  );
  await eventually(async () => (await restoredBanner().count()) === 0, '失效附件仍显示 restored banner');
  await eventually(async () => (await chips().count()) === 0, '失效附件仍显示 draft chip');
  assert.equal(await chipRemove(name).count(), 0);
}

async function closeError() {
  const close = page.getByRole('button', { name: '关闭错误', exact: true });
  if (await close.count()) {
    await close.first().click();
    await eventually(async () => (await errorBox().count()) === 0, '错误提示未关闭');
  }
}

try {
  server = await fixture(() => '草稿附件已收到。');
  client = await isolatedApp(server, executable);
  const external = join(client.root, 'external');
  mkdirSync(external);

  const fileA = join(external, 'outside-draft-A.txt');
  const fileB = join(external, 'outside-draft-B.txt');
  const fileC = join(external, 'outside-draft-C.txt');
  const fileD = join(external, 'outside-draft-D.txt');
  writeFileSync(fileA, '外部草稿附件 A 正文 ' + TOKEN_A + '\n第二行：恢复后应随消息发送。\n');
  writeFileSync(fileB, '外部草稿附件 B 正文 ' + TOKEN_B + '\n');
  writeFileSync(fileC, '外部草稿附件 C 正文 ' + TOKEN_C + '\n');
  writeFileSync(fileD, '外部草稿附件 D 正文 ' + TOKEN_D + '\n');
  for (const path of [fileA, fileB, fileC, fileD]) {
    assert.equal(path.startsWith(client.workspace + '/'), false, '外部附件必须位于 workspace 之外');
  }
  const nameA = basename(fileA);
  const nameB = basename(fileB);
  const nameC = basename(fileC);
  const nameD = basename(fileD);

  await launch();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat'),
    '未找到初始普通会话',
  );
  const sessionId = session.id;

  // 1. Pick an external file through the real picker; main must remember its identity.
  await addLocalFile(fileA);
  assert.equal(await chips().count(), 1);
  assert.ok((await chips().first().innerText()).includes(nameA), 'chip 未显示附件文件名');
  assert.equal(await chips().first().getAttribute('title'), fileA);
  assert.equal(await restoredBanner().count(), 0);
  assert.equal(await errorBox().count(), 0);
  const registry = JSON.parse(readFileSync(join(client.data, 'draft-attachments.json'), 'utf8'));
  const saved = registry.entries.find((entry) => entry.path === fileA);
  assert.ok(saved, 'pick 后 main 未记录外部附件身份');
  assert.equal(saved.identity.kind, 'file');
  assert.match(saved.identity.ino, /^\d+$/);
  await input().fill(DRAFT_A);
  assert.equal(await input().inputValue(), DRAFT_A);
  assert.equal(server.requests.length, 0, '仅添加草稿附件不应发送');
  await shot('01-picked-external-draft');
  check('真实 picker 加入 workspace 外文件，main 记录 lstat 身份，草稿未发送');

  // 2. Close the window and relaunch the same profile: verify restores chip, draft, allowlist.
  await client.closeWindow();
  app = undefined;
  await launch();
  await waitForRestoredChip(fileA, DRAFT_A);
  assert.equal(await chips().count(), 1, '重启后应只有一份恢复附件');
  assert.ok((await chips().first().innerText()).includes(nameA), '恢复后的 chip 未显示文件名');
  assert.equal(await chips().first().getAttribute('title'), fileA);
  await shot('02-restored-external-draft');
  check('重启后 restored banner 消失、外部附件 chip（含文件名）恢复、草稿文本仍在');

  await input().press('Enter');
  const requestA = await server.waitFor(
    (body) => asJson(body).includes(TOKEN_A),
    '重启恢复后发送未收到含外部附件正文的请求',
  );
  const bodyA = asJson(requestA.body);
  assert.ok(bodyA.includes(nameA), '请求缺少外部附件名');
  assert.ok(bodyA.includes(DRAFT_A), '请求缺少草稿文本');
  const viewA = await eventually(async () => {
    const current = await view(sessionId);
    const users = current.messages.filter((message) => message.role === 'user');
    return current.session.status === 'idle' && users.length === 1 ? current : undefined;
  }, '发送恢复附件后会话未回到只有一条用户消息的空闲状态');
  const userA = viewA.messages.find((message) => message.role === 'user');
  assert.ok(userA?.materials?.length, 'view 的用户消息缺少附件 materials');
  const materialA = userA.materials.find((item) => item.name === nameA);
  assert.ok(materialA, 'view 的 user materials 缺少外部附件名');
  assert.ok((materialA.text ?? '').includes(TOKEN_A), 'view 的 user materials 缺少附件文本');
  await eventually(
    () => !storedEntries().some((entry) => entry.path === fileA),
    '发送后 draft-attachments.json 仍保留已消费路径',
  );
  await shot('03-sent-restored-external-draft');
  check('Enter 发送后 server 请求含外部附件文本；view 的 user materials 含 name/text');
  check('发送后 draft-attachments.json 不再保留已消费的外部附件授权');

  // 3. Pick a second external file, draft, close, modify it, relaunch: it must not restore or send.
  await addLocalFile(fileB);
  await input().fill(DRAFT_B);
  assert.equal(await chips().count(), 1);
  await shot('04-second-draft-before-close');
  await client.closeWindow();
  app = undefined;
  appendFileSync(fileB, '关闭窗口后被改写。\n');
  const requestCountBeforeB = server.requests.length;
  await launch();
  await waitForInvalidAttachment(fileB);
  await eventually(
    () => !storedEntries().some((entry) => entry.path === fileB),
    '失效后 draft-attachments.json 仍保留外部附件身份',
  );
  assert.equal(await input().inputValue(), DRAFT_B, '失效后草稿文本应仍在输入框');
  await shot('05-invalid-modified');
  await page.waitForTimeout(600);
  assert.equal(server.requests.length, requestCountBeforeB, '失效附件不应发送');
  assert.equal(
    server.requests.some((record) => asJson(record.body).includes(TOKEN_B)),
    false,
    '失效附件的旧正文不应进入请求',
  );
  const viewB = await view(sessionId);
  assert.equal(
    viewB.messages.filter((message) => message.role === 'user').length,
    1,
    '失效附件不应新增用户消息',
  );
  check('关闭后修改外部文件：重启显示「附件已变化或找不到，请重新选择」，无 chip/banner，未发送旧内容');
  await closeError();

  // 4. Same flow with deletion.
  await addLocalFile(fileC);
  await input().fill(DRAFT_C);
  await client.closeWindow();
  app = undefined;
  unlinkSync(fileC);
  const requestCountBeforeC = server.requests.length;
  await launch();
  await waitForInvalidAttachment(fileC);
  await eventually(
    () => !storedEntries().some((entry) => entry.path === fileC),
    '删除失效后 draft-attachments.json 仍保留外部附件身份',
  );
  await shot('06-invalid-deleted');
  await page.waitForTimeout(600);
  assert.equal(server.requests.length, requestCountBeforeC, '已删除附件不应发送');
  assert.equal(
    server.requests.some((record) => asJson(record.body).includes(TOKEN_C)),
    false,
    '已删除附件的旧正文不应进入请求',
  );
  check('关闭后删除外部文件：重启同样报错且不恢复、不发送');
  await closeError();

  // 5. Same flow when the remembered path is replaced by a symbolic link.
  const symlinkTarget = join(external, 'symlink-target.txt');
  writeFileSync(symlinkTarget, '替换目标 ' + TOKEN_D + '\n');
  await addLocalFile(fileD);
  await input().fill(DRAFT_D);
  await client.closeWindow();
  app = undefined;
  unlinkSync(fileD);
  symlinkSync(symlinkTarget, fileD);
  const requestCountBeforeD = server.requests.length;
  await launch();
  await waitForInvalidAttachment(fileD);
  await eventually(
    () => !storedEntries().some((entry) => entry.path === fileD),
    '符号链接失效后 draft-attachments.json 仍保留外部附件身份',
  );
  await shot('07-invalid-symlink');
  await page.waitForTimeout(600);
  assert.equal(server.requests.length, requestCountBeforeD, '符号链接附件不应发送');
  assert.equal(
    server.requests.some((record) => asJson(record.body).includes(TOKEN_D)),
    false,
    '符号链接附件的旧正文不应进入请求',
  );
  check('关闭后换成符号链接：重启同样不恢复并提示重新选择');

  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  if (page) await shot('failure', false).catch(() => {});
} finally {
  try {
    await client?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    await server?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
}
if (!result.passed) process.exitCode = 1;
