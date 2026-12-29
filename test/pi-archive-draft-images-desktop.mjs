// Exercise actual paste events and archive UI in a hidden, private Electron profile.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'archive-draft-images');
mkdirSync(out, { recursive: true });
const exe = process.env.FRIEND_TEST_CANDIDATE;
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const build = () => JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
const { commit, sourceSha256, dirty } = build();
const project = process.argv.includes('--project');
const proof = { passed: false, commit, sourceSha256, dirty, project, checks: [], errors: [], access: [] };
const model = await fixture(() => { throw Error('No model request expected'); });
const client = await isolatedApp(model, exe, { hidden: true });
const title = '归档图片隔离检查';
const draft = '保留这段说明和两张图片';
const hash = data => createHash('sha256').update(data).digest('hex');
let app, page, id, pictures;
const field = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const btn = name => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
const row = () => page.locator('.pi-session-row[data-session-id="' + id + '"]').first();
const thumbs = () => page.locator('.pi-composer .pi-draft-thumb img');
const session = () => page.evaluate(async sid => (await window.friendPi.snapshot()).sessions.find(s => s.id === sid), id);
async function shot(step) {
  await page.screenshot({path: join(out, step + '.png'), scale:'css', animations:'disabled'});
  proof.checks.push(step);
  console.log('PASS', step);
}
async function open() {
  if (page) await client.closeWindow();
  assert.equal(build().sourceSha256, sourceSha256);
  ({ app, page } = await client.launch());
  page.on('pageerror', error => proof.errors.push(error.message));
  page.setDefaultTimeout(12000);
  await btn('设置').waitFor();
}
async function paste(color) {
  const before = await thumbs().count();
  await field().evaluate(async (input, fill) => {
    const canvas = document.createElement('canvas');
    canvas.width = 160; canvas.height = 90;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = fill; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'fixture.png', {type:'image/png'}));
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles:true, cancelable:true }));
  }, color);
  await thumbs().nth(before).waitFor();
}
async function check(step) {
  await row().locator('button').first().click();
  await field().waitFor();
  await eventually(async () => await field().inputValue() === draft, '草稿正文未恢复');
  await eventually(async () => await thumbs().count() === 2, '两张缩略图未恢复');
  const items = await thumbs().evaluateAll(nodes => nodes.map(n => ({
    path: n.closest('.pi-draft-chip').title, src: n.src, width: n.naturalWidth,
  })));
  assert.equal((await session()).archived, false);
  if (!pictures) {
    pictures = items;
    proof.hashes = pictures.map(item => hash(Buffer.from(item.src.split(',')[1], 'base64')));
    assert.notEqual(proof.hashes[0], proof.hashes[1]);
  }
  assert.deepEqual(items, pictures);
  assert.equal(await page.locator('.pi-draft-problem').count(), 0);
  for (const [i, picture] of items.entries()) {
    assert.ok(picture.width > 0);
    assert.equal(hash(readFileSync(picture.path)), proof.hashes[i]);
    await thumbs().nth(i).click();
    const preview = page.getByRole('dialog', { name: '待发送图片' }).locator('img');
    await preview.waitFor();
    assert.equal(await preview.getAttribute('src'), picture.src);
    await btn('关闭图片预览').click();
  }
  await shot(step);
}
async function archived(step) {
  await eventually(async () => (await session())?.archived, '未归档');
  const result = await page.evaluate(async ({sid, paths}) => {
    const api = window.friendPi;
    const visible = await api.verifyDraftAttachments({ [sid]: paths });
    const preview = await Promise.allSettled(paths.map(path => api.attachmentImage(sid, path)));
    return { visible, denied: preview.every(r => r.status === 'rejected'), kept: (await api.captureInfo()).kept };
  }, { sid:id, paths:pictures.map(p => p.path) });
  assert.deepEqual(result, { visible: {}, denied:true, kept:2 });
  proof.access.push({ step, ...result });
  await shot(step);
}
async function archive() {
  await row().locator('button').first().click({ button:'right' });
  await page.getByText('归档', { exact:true }).filter({ visible:true }).first().click();
  await eventually(async () => (await session())?.archived, '未归档');
  await page.waitForTimeout(400);
}

try {
  await open();
  await field().waitFor();
  if (project) {
    await app.evaluate(({ dialog }, directory) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
    }, client.workspace);
    id = await page.evaluate(async title =>
      (await window.friendPi.act({ type:'new', choose:true, title })).id, title);
    assert.equal((await session()).workspace, client.workspace);
  } else id = await page.evaluate(async title => {
    const api = window.friendPi;
    const chat = (await api.snapshot()).sessions.find(s => s.kind === 'chat' && !s.archived);
    await api.act({ type:'update', id:chat.id, patch:{ title } });
    return chat.id;
  }, title);
  proof.session = id;
  await row().locator('button').first().click();
  await eventually(async () => (await row().getAttribute('class'))?.includes('is-active'), '原会话未打开');
  await field().fill(draft);
  await paste('#008877');
  await paste('#1177ff');
  await check('01-original');
  await archive();
  await archived('02-archived');
  await btn('恢复会话').click();
  await eventually(async () => !(await session()).archived, '未恢复');
  if (await btn('回到会话').count()) await btn('回到会话').click();
  await check('03-inline-restored');
  for (let i = 1; i <= 2; i++) {
    await open();
    await check('0' + (3 + i) + '-reopen-' + i);
  }
  await archive();
  await open();
  await archived('06-reopen-archived');
  await btn('设置').click();
  await page.getByRole('button', { name: /归档会话/ }).first().click();
  await btn('恢复 ' + title).waitFor();
  await shot('07-settings-archive');
  await btn('恢复 ' + title).click();
  await eventually(async () => !(await session()).archived, '归档会话页未恢复');
  await btn('关闭设置').click();
  await check('08-settings-restored');
  await open();
  await check('09-cold-restored');
  assert.equal(build().sourceSha256, sourceSha256);
  assert.deepEqual(proof.errors, []);
  assert.equal(model.requests.length, 0);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error.stack));
  console.error(proof.errors);
  if (page) await page.screenshot({ path: join(out, 'failure.png'), scale: 'css' }).catch(() => {});
  process.exitCode = 1;
} finally {
  await client.close();
  await model.close();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
}
