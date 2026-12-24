// Real Electron acceptance for long plain-text paste becoming a draft text attachment.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'long-paste');
mkdirSync(output, { recursive: true });
const result = { passed: false, sourceSha256, checks: [], screenshots: [], errors: [] };

let server;
let client;
let app;
let page;
let clipboardBefore;
let clipboardRestored = false;

const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const chat = () => page.locator('.pi-ordinary-chat').first();
const input = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const chipRemove = (name) => chat().getByRole('button', { name: '移除 ' + name, exact: true });
const chips = () => chat().locator('.pi-draft-chip');
const captureInfo = () => page.evaluate(() => window.friendPi.captureInfo());
const errorBox = () => chat().locator('.pi-compose-error');
const asJson = (body) => JSON.stringify(body);
const escaped = (text) => JSON.stringify(text).slice(1, -1);

async function shot(name, record = true) {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  if (record) result.screenshots.push(name + '.png');
}

// Exactly 6000 Unicode code points including the unique START/END markers.
function longText(label) {
  const start = `LONGPASTE-${label}-START`;
  const end = `LONGPASTE-${label}-END`;
  const text = start + '\n' + '长'.repeat(6000 - start.length - end.length - 2) + '\n' + end;
  assert.equal(Array.from(text).length, 6000);
  return text;
}

// Electron clipboard + Cmd+V: the real native paste path, so preventDefault is observable
// as the textarea staying empty instead of receiving 6000 characters.
async function paste(text) {
  await app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
  await input().click();
  await page.keyboard.press('Meta+V');
}

async function saveClipboard() {
  return app.evaluate(({ clipboard }) => {
    const formats = clipboard.availableFormats();
    return {
      formats,
      text: clipboard.readText(),
      html: clipboard.readHTML(),
      rtf: clipboard.readRTF(),
      image: formats.some((format) => format.startsWith('image/'))
        ? clipboard.readImage().toPNG().toString('base64')
        : '',
    };
  });
}

async function restoreClipboard(saved) {
  await app.evaluate(({ clipboard, nativeImage }, saved) => {
    const data = {};
    if (saved.formats.includes('text/plain') && saved.text) data.text = saved.text;
    if (saved.formats.includes('text/html') && saved.html) data.html = saved.html;
    if (saved.formats.includes('text/rtf') && saved.rtf) data.rtf = saved.rtf;
    if (saved.formats.some((format) => format.startsWith('image/')) && saved.image)
      data.image = nativeImage.createFromBuffer(Buffer.from(saved.image, 'base64'));
    if (Object.keys(data).length) clipboard.write(data);
    else clipboard.clear();
  }, saved);
}

async function restoreSavedClipboard() {
  if (clipboardRestored || !clipboardBefore || !app) return;
  clipboardRestored = true;
  await restoreClipboard(clipboardBefore).catch(() => {});
}

const idleWith = (id, users) =>
  eventually(
    async () => {
      const state = await view(id);
      return (
        state.session.status === 'idle' &&
        state.messages.filter((message) => message.role === 'user').length === users &&
        state
      );
    },
    '会话未回到 ' + users + ' 条用户消息的空闲状态',
    30_000,
  );

try {
  server = await fixture(() => '长文本已收到。');
  client = await isolatedApp(server, executable);
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();
  clipboardBefore = await saveClipboard();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => item.kind === 'chat'),
    '未找到可用的聊天会话',
  );
  const sessionId = session.id;

  const short = '短文本'.repeat(1666) + '尾';
  assert.equal(Array.from(short).length, 4999);
  await paste(short);
  await eventually(async () => (await input().inputValue()) === short, '4999 字短文本未照常进入 textarea');
  assert.equal(await chips().count(), 0);
  assert.equal(server.requests.length, 0);
  await shot('01-short-inline');
  result.checks.push('4999 字短文本经系统剪贴板粘贴进入 textarea，不生成附件也不触发请求');
  await input().fill('');
  assert.equal(await input().inputValue(), '');

  const one = longText('ONE');
  await paste(one);
  await chipRemove('pasted-text-1.txt').waitFor();
  assert.equal(await input().inputValue(), '');
  assert.equal(await chips().count(), 1);
  const onePath = await chips().first().getAttribute('title');
  assert.equal(onePath, join(client.data, 'captures', 'pasted-text-1.txt'));
  assert.equal(readFileSync(onePath, 'utf8'), one);
  assert.equal(statSync(onePath).mode & 0o777, 0o600);
  await eventually(async () => (await captureInfo()).kept === 1, '第一份粘贴文本未受暂存保护');
  await shot('02-long-attached');
  result.checks.push('6000 字 ONE 文本粘贴后 textarea 清空，出现 pasted-text-1.txt chip（0600 文件）');

  await input().press('Enter');
  const oneRequest = await server.waitFor(
    (body) => asJson(body).includes('LONGPASTE-ONE-START'),
    '未收到 ONE 长文本附件请求',
  );
  const oneBody = asJson(oneRequest.body);
  assert.ok(oneBody.includes('LONGPASTE-ONE-END'), 'ONE 请求缺少 END');
  assert.ok(oneBody.includes(escaped(one)), 'ONE 请求未包含完整 6000 字正文');
  assert.ok(oneBody.includes('pasted-text-1.txt'), 'ONE 请求未包含文本附件名');
  await idleWith(sessionId, 1);
  await eventually(async () => (await captureInfo()).kept === 0, '发送 ONE 后暂存仍被占用');
  assert.equal(await chips().count(), 0);
  result.checks.push('发送 ONE 后请求 JSON 含完整 6000 字正文与 START/END');

  const two = longText('TWO');
  const three = longText('THREE');
  await paste(two);
  await chipRemove('pasted-text-2.txt').waitFor();
  await paste(three);
  await chipRemove('pasted-text-3.txt').waitFor();
  assert.equal(await input().inputValue(), '');
  assert.equal(await chips().count(), 2);
  await shot('03-two-attached');
  const requestsBeforeRemove = server.requests.length;
  await chipRemove('pasted-text-2.txt').click();
  await eventually(async () => (await chipRemove('pasted-text-2.txt').count()) === 0, '移除后 TWO chip 仍存在');
  assert.equal(await chips().count(), 1);
  assert.equal(await chipRemove('pasted-text-3.txt').count(), 1);
  assert.equal(await input().inputValue(), '');
  assert.equal(server.requests.length, requestsBeforeRemove, '仅移除 chip 不应发送消息');
  await eventually(async () => (await captureInfo()).kept === 1, '移除 TWO 后应仅剩 THREE 受保护');
  result.checks.push('连续粘贴生成 pasted-text-2.txt / pasted-text-3.txt；移除 2 不发送消息');

  await input().press('Enter');
  const threeRequest = await server.waitFor(
    (body) => asJson(body).includes('LONGPASTE-THREE-START'),
    '未收到 THREE 长文本附件请求',
  );
  const threeBody = asJson(threeRequest.body);
  assert.ok(threeBody.includes('LONGPASTE-THREE-END'), 'THREE 请求缺少 END');
  assert.ok(threeBody.includes(escaped(three)), 'THREE 请求未包含完整 6000 字正文');
  assert.equal(threeBody.includes('LONGPASTE-TWO-START'), false, '已移除的 TWO 正文进入了请求');
  assert.equal(threeBody.includes('LONGPASTE-TWO-END'), false);
  assert.equal(threeBody.includes('pasted-text-2.txt'), false, '已移除的 TWO 附件名进入了请求');
  await idleWith(sessionId, 2);
  await eventually(async () => (await captureInfo()).kept === 0, '发送 THREE 后暂存仍被占用');
  result.checks.push('移除 2 后发送：请求含完整 THREE 正文，且无已移除 TWO 的 START/END');

  const infoBeforeHuge = await captureInfo();
  const requestsBeforeHuge = server.requests.length;
  const huge = 'x'.repeat(98433);
  assert.equal(Buffer.byteLength(huge), 98433);
  await paste(huge);
  await errorBox().waitFor();
  const errorText = await errorBox().innerText();
  assert.ok(errorText.includes('粘贴文本超过 96 KiB'), '缺少 96 KiB 错误提示：' + errorText);
  assert.equal(await input().inputValue(), '');
  await page.waitForTimeout(250);
  assert.equal(await chips().count(), 0);
  assert.deepEqual(await captureInfo(), infoBeforeHuge, '超限粘贴不应生成新捕获');
  assert.equal(server.requests.length, requestsBeforeHuge);
  await shot('04-too-large');
  result.checks.push('98433 字节 ASCII 粘贴不插入 textarea、不生成 chip，并提示「超过 96 KiB」');
  await chat().getByRole('button', { name: '关闭错误', exact: true }).click();
  await eventually(async () => (await errorBox().count()) === 0, '错误提示未关闭');

  const hold = longText('HOLD');
  await paste(hold);
  await chipRemove('pasted-text-4.txt').waitFor();
  assert.equal(await input().inputValue(), '');
  assert.equal(await chips().count(), 1);
  const holdPath = await chips().first().getAttribute('title');
  assert.equal(holdPath, join(client.data, 'captures', 'pasted-text-4.txt'));
  assert.equal(readFileSync(holdPath, 'utf8'), hold);
  await eventually(async () => (await captureInfo()).kept === 1, '重启前 HOLD 未受暂存保护');

  await client.closeWindow();
  app = undefined;
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();
  await eventually(async () => {
    const restoredChip = await chipRemove('pasted-text-4.txt').count();
    const pendingRestore = await chat().locator('.pi-restored-attachments').count();
    return restoredChip === 1 && pendingRestore === 0;
  }, '重启后未恢复可用的 pasted-text-4.txt chip');
  await eventually(
    async () =>
      (await view(sessionId)).messages.filter((message) => message.role === 'user').length === 2,
    '重启后旧消息未恢复',
  );
  assert.equal(await input().inputValue(), '');
  assert.equal(await chips().count(), 1);
  assert.equal(await chips().first().getAttribute('title'), holdPath);
  await eventually(async () => (await captureInfo()).kept === 1, '重启后 HOLD 未受暂存保护');
  await shot('05-restored');
  result.checks.push('未发送的 HOLD 粘贴文本在关闭并 relaunch 同 profile 后 chip 仍在并自动恢复');

  await input().press('Enter');
  const holdRequest = await server.waitFor(
    (body) => asJson(body).includes('LONGPASTE-HOLD-START'),
    '未收到重启后 HOLD 长文本附件请求',
  );
  const holdBody = asJson(holdRequest.body);
  assert.ok(holdBody.includes('LONGPASTE-HOLD-END'), 'HOLD 请求缺少 END');
  assert.ok(holdBody.includes(escaped(hold)), 'HOLD 请求未包含完整 6000 字正文');
  await idleWith(sessionId, 3);
  await eventually(async () => (await captureInfo()).kept === 0, '重启恢复发送后暂存仍被占用');
  result.checks.push('重启后发送：请求含完整 HOLD 6000 字正文与 START/END');

  assert.equal(server.requests.length, 3);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  await restoreSavedClipboard();
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  await shot('failure', false).catch(() => {});
} finally {
  await restoreSavedClipboard().catch(() => {});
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
