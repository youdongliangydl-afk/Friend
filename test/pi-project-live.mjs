// Opt-in real model acceptance: isolated project read, project switch, restart, and two-code recall.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, isolatedApp } from './pi-desktop-fixture.mjs';

const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
assert.ok(process.argv[2] && process.argv.includes('--live'), '需要测试入口和 --live');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'project-live');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
  ),
);
const result = { sourceSha256, packaged: !!exe, passed: false, checks: [], errors: [], screenshots: [] };
const code = () => randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase();
const codeA = code(),
  codeB = code();
const promptA =
  '请只使用 read 工具读取当前项目中的 project.txt（只读本地文件，禁止写入、禁止执行外部命令、禁止使用其他工具），然后只回复文件中的代号，不要输出其他内容或标点。';
const promptB =
  '保留前一轮的代号，再用 read 重读当前项目中的 project.txt，按前一轮、当前的顺序返回两个代号，只用竖线分隔，不要输出其它内容。只允许使用 read 读取本地文件，禁止写入、禁止执行外部命令、禁止使用其他工具。';
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const norm = (text) =>
  String(text ?? '')
    .replace(/[`\s]/g, '')
    .toUpperCase();
const client = await isolatedApp(undefined, exe, { live: true });
const projectA = join(client.root, 'project-live-a-' + code());
const projectB = join(client.root, 'project-live-b-' + code());
let app, page, aId;
const action = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const composer = () =>
  page.locator('.pi-ordinary-chat').first().getByRole('textbox', { name: '输入消息', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  result.screenshots.push(name + '.png');
};
const state = (path) => {
  const s = statSync(path);
  return { bytes: readFileSync(path), ino: s.ino, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs };
};
const saved = {};
function assertFilesUnchanged() {
  for (const [path, before] of Object.entries(saved)) {
    const now = state(path);
    assert.deepEqual(now.bytes, before.bytes, 'project.txt 内容被修改');
    assert.equal(now.ino, before.ino, 'project.txt 被替换');
    assert.equal(now.mtimeMs, before.mtimeMs, 'project.txt 修改时间变化');
    assert.equal(now.ctimeMs, before.ctimeMs, 'project.txt 变更时间变化');
  }
}
async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await composer().waitFor();
}
async function createProject(dir, title) {
  await app.evaluate(({ dialog }, dir) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') throw new Error('仅在隔离测试中模拟文件夹选择器');
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, dir);
  const created = await action({ type: 'new', choose: true, title });
  assert.ok(created?.id, 'choose:true 未返回项目会话 id');
  return eventually(async () => {
    const found = (await snap()).sessions.find((item) => item.id === created.id);
    return found?.workspace === dir ? found : undefined;
  }, '项目会话未使用所选目录');
}
async function activate(id) {
  const row = page.locator(`.pi-session-row[data-session-id="${id}"]`);
  await row.waitFor();
  await row.locator('button').first().click();
  await composer().waitFor();
}
const exact = (target, workspace) =>
  target?.trim() === 'project.txt' ||
  resolve(workspace, String(target ?? '')) === join(workspace, 'project.txt');
const readTarget = (p) =>
  typeof p.target === 'string'
    ? p.target
    : `${p.title ?? ''}\n${p.detail ?? ''}`.match(/[^\s'"`]*project\.txt/)?.[0];
async function approveRead(id, pending) {
  const options = pending.options ?? [];
  const allow =
    options.find((o) => /一次|本次|仅/.test(o) && !/拒绝|不允许/.test(o)) ??
    options.find((o) => !/拒绝|不允许|deny|取消/i.test(o));
  const value = allow ?? (options.length ? undefined : true);
  if (value === undefined) throw new Error('没有可用的精确 read 批准选项');
  if ((await action({ type: 'answer', id, requestId: pending.id, value }))?.message)
    throw new Error('未能批准精确 read 请求');
}
async function turn(id, text, users, timeout) {
  await composer().fill(text);
  await composer().press('Enter');
  const deadline = Date.now() + timeout,
    answered = new Set();
  while (Date.now() < deadline) {
    const v = await view(id);
    for (const p of v.pending) {
      if (p.kind === 'approval' && p.tool === 'read' && exact(readTarget(p), v.session.workspace)) {
        if (!answered.has(p.id)) {
          answered.add(p.id);
          await approveRead(id, p);
        }
        continue;
      }
      throw new Error('出现未预期的权限请求：' + (p.kind === 'approval' ? (p.tool ?? '未知工具') : '问答'));
    }
    const last = v.messages.at(-1);
    if (v.session.status === 'failed') throw new Error('会话失败');
    if (
      !v.pending.length &&
      v.session.status === 'idle' &&
      v.messages.filter((m) => m.role === 'user').length === users &&
      last?.role === 'assistant' &&
      !last.tool
    )
      return v;
    await wait(300);
  }
  throw new Error('等待真实模型超时');
}
function assertRead(message, workspace, current, other) {
  assert.equal(message.tool, 'read', '工具不是 read');
  if (message.file)
    assert.equal(
      resolve(workspace, message.file),
      join(workspace, 'project.txt'),
      'read 路径不是当前项目 project.txt',
    );
  assert.ok(String(message.text).includes(current), 'read 回执缺少当前项目代号');
  assert.ok(!String(message.text).includes(other), 'read 回执泄漏另一项目代号');
}
try {
  for (const [dir, value] of [
    [projectA, codeA],
    [projectB, codeB],
  ]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'project.txt'), `代号：${value}\n`);
    saved[join(dir, 'project.txt')] = state(join(dir, 'project.txt'));
  }
  await launch();
  aId = (await createProject(projectA, '验收项目 A')).id;
  assert.notEqual(aId, (await createProject(projectB, '验收项目 B')).id);
  await activate(aId);
  await action({ type: 'update', id: aId, patch: { permission: 'ask' } });
  await eventually(async () => (await view(aId)).session.permission === 'ask', '未设置项目 A 权限');
  const first = await turn(aId, promptA, 1, 300000);
  const firstTools = first.messages.filter((m) => m.role === 'tool');
  assert.ok(firstTools.length >= 1 && firstTools.every((m) => m.tool === 'read'), '必须仅执行 read');
  assertRead(firstTools.at(-1), projectA, codeA, codeB);
  assert.equal(norm(first.messages.at(-1)?.text), codeA, '未仅回复正确的 A 代号');
  assertFilesUnchanged();
  await shot('01-read-a');
  result.checks.push('A session used only read on project.txt and replied the exact A code');
  await action({ type: 'switchProject', id: aId, workspace: projectB, from: projectA });
  await eventually(async () => {
    const v = await view(aId);
    return v.session.workspace === projectB && v.session.permission === 'ask';
  }, '切换后应位于项目 B 且权限为 ask');
  await shot('02-switched-b');
  result.checks.push('same session switched to project B with permission ask');
  await client.closeWindow();
  await launch();
  await activate(aId);
  const reopened = await view(aId);
  assert.equal(reopened.session.id, aId, '重开后会话 ID 改变');
  assert.equal(reopened.session.workspace, projectB, '重开后不在项目 B');
  assert.equal(reopened.session.permission, 'ask', '重开后权限不是 ask');
  assert.ok(!promptB.includes(codeA) && !promptB.includes(codeB), '问句不得包含代号');
  const before = reopened.messages.length;
  const second = await turn(aId, promptB, 2, 300000);
  assert.equal(second.session.id, aId, '继续后会话 ID 改变');
  assert.equal(norm(second.messages.at(-1)?.text), `${codeA}|${codeB}`, '两个代号或顺序不正确');
  const secondTools = second.messages.slice(before).filter((m) => m.role === 'tool');
  assert.ok(secondTools.length >= 1 && secondTools.every((m) => m.tool === 'read'), '第二轮必须仅执行 read');
  assertRead(secondTools.at(-1), projectB, codeB, codeA);
  assertFilesUnchanged();
  await shot('03-two-codes');
  result.checks.push(
    'after restart same session answered A|B, second read receipt came from B project.txt, only read, both files unchanged',
  );
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS project-live native model read, switch, restart, two-code recall');
} catch (error) {
  result.errors.push(error?.stack ?? String(error));
  throw error;
} finally {
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  await client.close();
}
