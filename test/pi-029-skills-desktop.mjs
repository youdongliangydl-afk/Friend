// Run against an existing development build, using the isolated loopback fixture only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, model, repo } from './pi-desktop-fixture.mjs';

assert.equal(process.argv.length, 2);
assert.ok(!process.env.FRIEND_TEST_CANDIDATE);
const qa = resolve(repo, '../qa/skills-client');
mkdirSync(qa, { recursive: true });
const out = mkdtempSync(join(qa, 'run-'));
console.log(out);
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const build = () => ({
  source: JSON.parse(readFileSync(join(repo, 'dist-pi/build-info.json'), 'utf8')).sourceSha256,
  main: hash(join(repo, 'dist-pi/main.cjs')), renderer: hash(join(repo, 'dist-pi/renderer.js')),
});
const proof = { build: build(), checks: [], errors: [], screenshots: [] };
assert.ok(proof.build.source);
assert.ok(existsSync(join(repo, 'node_modules/electron/dist', readFileSync(join(repo, 'node_modules/electron/path.txt'), 'utf8').trim())));
const endpoint = await fixture(() => 'unexpected-send');
const skill = '.agents/skills/check-list';
const duplicate = '.claude/skills/check-list';
const note = '先保留这行未发送草稿。';
let page, client;
const shot = async name => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css', timeout: 5000 });
  proof.screenshots.push(name + '.png');
};
const button = (name, target = page) => target.getByRole('button', { name, exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const profile = () => ['requests','titles','reviews','visualReviews','suggestions','blocked'].map(key => [key, endpoint[key].length]);
const state = dir => readdirSync(dir, {recursive:true, withFileTypes:true}).filter(item => item.isFile())
  .map(item => join(item.parentPath, item.name)).sort().map(file => [file.slice(dir.length + 1), hash(file)]);
const pass = name => { proof.checks.push(name); console.log('PASS', name); };
try {
  client = await isolatedApp(endpoint, undefined, { hidden: true, profileName: 'skills029-' + process.pid });
  const workspace = join(client.root, 'BookClub');
  const other = join(client.root, 'Other');
  const marker = join(client.root, 'script-ran');
  const script = '#!/bin/sh\nprintf "unexpected" > "' + marker + '"\n';
  const doc = '---\nname: check-list\ndescription: 检查报名表\n---\n按 [模板](templates/list.csv) 核对报名人数。配套脚本 `scripts/check.sh`。';
  const template = '姓名,人数\nQA-029,3\n';
  const files = {
    [skill + '/SKILL.md']: doc, [skill + '/templates/list.csv']: template, [skill + '/scripts/check.sh']: script,
    [duplicate + '/SKILL.md']: doc.replace('检查报名表', '缺少配套文件的同名技能'),
    '.mcp.json': '{"mcpServers":{"do-not-load":{"command":"never-start-029"}}}',
  };
  for (const project of [workspace, other]) for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), {recursive:true});
    writeFileSync(join(project, path), body, {mode:path.endsWith('.sh') ? 0o700 : 0o600});
  }
  proof.filesBefore = state(workspace);
  const { app, page: win } = await client.launch();
  page = win;
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => proof.errors.push(error.message));
  await app.evaluate(({ BrowserWindow, dialog }, paths) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') throw Error('需隔离启动');
    const windows = BrowserWindow.getAllWindows();
    if (windows.length !== 1 || windows[0].isVisible()) throw Error('需单独隐藏窗口');
    windows[0].setContentSize(1350, 880);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.shift()] });
  }, [workspace, other]);
  const intro = page.locator('dialog.companion-intro[open]');
  await intro.or(page.locator('.pi-product-mode[data-selected="work"]')).first().waitFor({timeout:15000});
  if (await intro.isVisible()) await button('跳过', intro).click();
  await button('Work Agent').click();
  await page.locator('.pi-product-mode[data-selected="work"]').waitFor();
  assert.ok((await snapshot()).settings.profiles.some(p => p.active && p.model === model));
  const create = async (title, dir) => {
    const { id } = await page.evaluate(title => window.friendPi.act({type:'new',choose:true,title}), title);
    const session = await eventually(async () => (await snapshot()).sessions.find(s => s.id === id), '没有项目会话');
    assert.equal(session.workspace, dir);
    return id;
  };
  const owner = await create('核对报名表', workspace);
  const control = await create('另一项目', other);
  const editor = page.locator('.pi-ordinary-chat:visible').first().getByRole('textbox', { name:'输入消息', exact:true });
  const choose = async id => {
    await page.locator('.pi-session-row[data-session-id="' + id + '"] button').first().click();
    await page.locator('.pi-ordinary-chat[data-visible-session="' + id + '"]').waitFor();
    await editor.waitFor();
  };
  const library = page.locator('dialog.ws-library[open]');
  const open = async () => { await button('插件与技能').click(); await library.waitFor(); };
  const close = async () => { await button('关闭技能库', library).click(); await library.waitFor({state:'hidden'}); };
  const project = name => button('本项目 · ' + name, library);
  const row = path => library.locator('button.ws-name').filter({ hasText: path + '/' });
  const check = async () => {
    assert.deepEqual(state(workspace), proof.filesBefore);
    assert.deepEqual(state(other), proof.filesBefore);
    assert.equal(existsSync(marker), false);
    for (const [key, count] of profile()) assert.equal(count, 0, key);
    for (const id of [owner, control]) {
      const view = await page.evaluate(id => window.friendPi.view(id), id);
      assert.equal(view.messages.length, 0);
      assert.equal(view.queue.length, 0);
      assert.equal(view.pending.length, 0);
    }
  };
  await choose(owner);
  await editor.fill(note);
  await open();
  assert.equal(await library.locator('.ws-project').count(), 0);
  await project('BookClub').click();
  await library.getByText('本项目暂无已启用技能').waitFor();
  await button('查找项目技能', library).click();
  await row(skill).waitFor();
  await row(duplicate).waitFor();
  assert.doesNotMatch(await library.innerText(), /never-start-029|MCP/);
  await shot('01-sources');
  pass('manual lookup and distinct sources');
  await row(duplicate).click();
  await library.getByRole('alert').filter({hasText:'缺少配套文件'}).waitFor();
  assert.ok(await button('仅为此项目启用', library).isDisabled());
  await shot('02-unavailable');
  await button('返回列表', library).click();
  await row(skill).click();
  for (const [file, text] of [['SKILL.md', doc], ['scripts/check.sh', script], ['templates/list.csv', template]]) {
    await button('查看 ' + file, library).click();
    await library.locator('pre').waitFor();
    assert.equal(await library.locator('pre').textContent(), text);
    assert.equal(await button('收起 ' + file, library).getAttribute('aria-expanded'), 'true');
  }
  await check();
  await shot('03-preview');
  pass('required files, read-only previews and missing dependency');
  await button('仅为此项目启用', library).click();
  await button('填入草稿', library).waitFor();
  await shot('04-enabled');
  await button('填入草稿', library).click();
  await library.waitFor({state:'hidden'});
  proof.draft = await eventually(async () => {
    const text = await editor.inputValue();
    return text.includes(skill + '/SKILL.md') && text;
  }, '未返回原项目草稿', 6000);
  assert.ok(proof.draft.startsWith(note + '\n'));
  assert.match(proof.draft, /read_skill.*project-check-list-[a-f0-9]{16}/u);
  assert.ok(!proof.draft.includes(duplicate));
  await check();
  await shot('05-draft');
  pass('enable and append to unsent draft');
  await choose(control);
  await open();
  await project('Other').click();
  await library.getByText('本项目暂无已启用技能').waitFor();
  await shot('06-other-project');
  await close();
  await choose(owner);
  await open();
  await project('BookClub').click();
  await row(skill).waitFor();
  assert.equal(await row(duplicate).count(), 0);
  await row(skill).click();
  await button('关闭技能', library).click();
  await button('仅为此项目启用', library).waitFor();
  await shot('07-disabled');
  await close();
  await open();
  await project('BookClub').click();
  await library.getByText('本项目暂无已启用技能').waitFor();
  await close();
  assert.equal(await editor.inputValue(), proof.draft);
  pass('project isolation and disable with retained draft');
  await check();
  proof.filesAfter = state(workspace);
  proof.scriptRan = existsSync(marker);
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(proof.build, build());
  pass('no messages, requests, script marker, or file changes');
} catch (error) {
  console.error(error);
  proof.errors.push(String(error.stack || error));
  if (page) {
    await shot('failed').catch(() => {});
    writeFileSync(join(out, 'failure.txt'), await page.locator('body').innerText().catch(() => ''));
  }
} finally {
  try { await client?.close(); } finally { await endpoint.close(); }
  proof.endpoint = Object.fromEntries(profile());
  proof.passed = proof.errors.length === 0 && proof.checks.length === 5 && profile().every(([,n]) => !n);
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  if (!proof.passed) process.exitCode = 1;
}
