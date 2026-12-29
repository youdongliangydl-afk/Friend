// Real hidden renderer, private draft storage and a held loopback Pi request.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, deferred, repo, eventually, lastUser } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'composer-primary');
mkdirSync(out, { recursive: true });
const exe = process.env.FRIEND_TEST_CANDIDATE;
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const identity = () => JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const proof = {
  packaged: !!exe, passed: false, fixtureModel: true, hidden: true,
  commit: identity().commit, source: identity().sourceSha256, checks: [], errors: [],
};
const gate = deferred();
const paragraphs = Array.from({length: 45}, (_, i) => '### 第 ' + (i + 1) + ' 段\n\n用于核对阅读位置的内容。').join('\n\n');
const service = await fixture(body => lastUser(body).includes('等候校对')
  ? { hold: gate.promise, content: '已完成。' } : paragraphs);
const client = await isolatedApp(service, exe, { hidden: true });
let page;
const shot = name => page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
const button = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
const scroll = position => page.locator('.pi-chat-scroll').first().evaluate((node, top) => {
  if (typeof top === 'number') node.scrollTop = top;
  return node.scrollTop;
}, position);

try {
  const window = await client.launch();
  page = window.page;
  page.on('pageerror', error => proof.errors.push(error.message));
  page.setDefaultTimeout(7000);
  const field = page.getByRole('textbox', { name: '输入消息', exact: true }).filter({ visible: true }).first();
  await field.waitFor();
  assert.equal(await button('截图').count(), 0);
  assert.equal(await button('展开编辑').count(), 0);
  await field.fill('/plan');
  await page.locator('.pi-slash-menu [aria-selected=true]').waitFor();
  await field.press('Enter');
  assert.equal(await field.inputValue(), '/plan ');
  assert.equal(await page.locator('.pi-active-mode').count(), 0);
  assert.equal(service.requests.length, 0);
  await field.fill('/');
  await page.locator('.pi-slash-menu [aria-selected=true]').waitFor();
  assert.match(await page.locator('.pi-slash-menu [aria-selected=true]').innerText(), /规划/);
  await field.press('Escape');
  proof.checks.push('回车仅填入，近期命令置顶');
  await field.fill('请显示校对正文');
  await field.press('Enter');
  await page.locator('.pi-message-assistant').first().waitFor({ timeout: 20000 });
  await page.locator('.pi-stop-button').waitFor({ state: 'detached' });
  const text = Array.from({length:30}, (_,i) => '第 ' + i + ' 行内容').join('\n');
  await field.fill(text);
  await button('展开编辑').waitFor();
  proof.before = await scroll(275);
  await button('展开编辑').click();
  await page.getByRole('dialog', { name: '编辑草稿' }).waitFor();
  await shot('01-expanded');
  await field.press('Meta+End');
  await field.press('Enter');
  assert.equal(await field.inputValue(), text + '\n');
  await button('收回').click();
  await button('展开编辑').waitFor();
  assert.equal(await field.inputValue(), text + '\n');
  assert.equal(service.requests.length, 1);
  proof.after = await scroll();
  assert.ok(proof.before > 0 && Math.abs(proof.before - proof.after) <= 2);
  proof.checks.push('展开换行，正文、草稿、阅读位置保留');
  await field.fill('等候校对');
  await field.press('Enter');
  await eventually(() => service.requests.length === 2, '未收到待处理请求');
  await field.fill('新增一条排队补充');
  const send = page.locator('.pi-send-button').first();
  const stop = page.locator('.pi-stop-button').first();
  assert.ok(await stop.isVisible() && await send.isVisible());
  const mode = await page.evaluate(async () => (await window.friendPi.snapshot()).settings.defaultMode);
  await field.press(mode === 'followUp' ? 'Enter' : 'Meta+Shift+Enter');
  await button('取回编辑').waitFor();
  await field.fill('保留原草稿');
  await shot('02-queued');
  await button('取回编辑').click();
  await eventually(async () => (await field.inputValue()).includes('新增一条排队补充'), '没有取回到草稿');
  assert.equal(await field.inputValue(), '保留原草稿\n\n新增一条排队补充');
  gate.resolve();
  await page.getByText('已完成。', { exact: true }).first().waitFor();
  assert.equal(service.requests.length, 2);
  assert.equal(await field.inputValue(), '保留原草稿\n\n新增一条排队补充');
  proof.checks.push('未接收补充合并草稿，放行原请求后未重发');
  const files = ['A.txt', 'B.txt', 'C.txt'].map(name => join(client.root, name));
  files.forEach(path => writeFileSync(path, 'fixture contents'));
  const chooseFiles = paths => window.app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected });
  }, paths);
  await chooseFiles(files);
  await button('添加附件与工作模式').click();
  await button('添加文件').click();
  const chip = page.locator('.pi-draft-chip');
  await chip.nth(2).waitFor();
  writeFileSync(files[1], 'updated fixture contents');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button('重选 B.txt').waitFor();
  assert.equal(await send.isDisabled(), true);
  assert.deepEqual(await chip.evaluateAll(nodes => nodes.map(n => n.title)), [files[0], files[2]]);
  await shot('03-files');
  await chooseFiles([files[1]]);
  await button('重选 B.txt').click();
  await chip.nth(2).waitFor();
  assert.deepEqual(await chip.evaluateAll(nodes => nodes.map(n => n.title)), files);
  writeFileSync(files[1], 'last revision');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button('重选 B.txt').waitFor();
  await button('移除 B.txt').click();
  assert.deepEqual(await chip.evaluateAll(nodes => nodes.map(n => n.title)), [files[0], files[2]]);
  for (const name of ['A.txt','C.txt']) await button('移除 ' + name).click();
  proof.checks.push('失效项置顶并阻止发送，重选和移除都保留其他附件次序');
  for (const color of ['#1238ab', '#cd46ad']) {
    await field.evaluate(async (input, fill) => {
      const canvas = document.createElement('canvas');
      canvas.width = 80;
      canvas.height = 40;
      const brush = canvas.getContext('2d');
      brush.fillStyle = fill;
      brush.fillRect(0, 0, 80, 40);
      const image = await new Promise(done => canvas.toBlob(done, 'image/png'));
      const transfer = new DataTransfer();
      transfer.items.add(new File([image], 'paste.png', { type: 'image/png' }));
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    }, color);
  }
  const thumbs = page.locator('.pi-draft-thumb');
  await thumbs.nth(1).waitFor();
  const [first,second] = await thumbs.evaluateAll(nodes => nodes.map(n => n.querySelector('img').src));
  assert.notEqual(first, second);
  await thumbs.nth(1).click();
  const preview = page.getByRole('dialog', { name: '待发送图片' });
  await preview.waitFor();
  assert.equal(await preview.locator('img').getAttribute('src'), second);
  await button('关闭图片预览').click();
  await shot('04-thumbs');
  await page.locator('.pi-chip-close').last().click();
  await eventually(async () => (await thumbs.count()) === 1, '删除一张图未生效');
  assert.equal(await thumbs.locator('img').getAttribute('src'), first);
  assert.equal(service.requests.length, 2);
  proof.checks.push('模拟粘贴两张合成图，第二张预览正确，单独移除后第一张仍在');
  await page.locator('.pi-product-mode button').filter({ hasText: 'Personal' }).first().click();
  await eventually(async () => (await button('跳过').count()) || (await page.locator('.pi-manager-chat').count()),
    '个人助理未打开');
  if (await button('跳过').count()) await button('跳过').click();
  await field.waitFor();
  await button('添加附件与工作模式').click();
  await button('长期目标').waitFor();
  await button('本次资料').waitFor();
  await shot('05-personal-menu');
  assert.equal(await button('截图').count(), 0);
  proof.checks.push('Personal 加号含长期目标和本次资料，无截图入口');
  assert.equal(identity().sourceSha256, proof.source, '构建在检查期间已更新');
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error.stack));
  if (page) await shot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  gate.resolve();
  await client.close();
  await service.close();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  console.log(JSON.stringify(proof));
}
