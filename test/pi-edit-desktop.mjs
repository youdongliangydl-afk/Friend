// Isolated Electron acceptance of inline editing and native Pi branch input.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  repo,
  userTexts,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'message-edit');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, screenshots: [], pageErrors: [] };
const first = '保留上一轮问题';
const oldText = '旧问题正文';
const newText = '编辑后的问题正文';
const draft = '独立保留的下方草稿';
const attached = '发送时的附件内容';
const filename = 'snapshot.txt';
const gate = deferred();
const server = await fixture((body) => {
  const last = lastUser(body);
  if (last === first) return '上一轮完整回答';
  if (last.startsWith(oldText)) return { hold: gate.promise, content: '原问题的回答' };
  assert.ok(last.startsWith(newText));
  return '新分支的回答';
});
const client = await isolatedApp(server, executable);
let page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const composer = () => chat().getByRole('textbox', { name: '输入消息', exact: true });
const editor = () => chat().getByRole('textbox', { name: '编辑消息', exact: true });
const editButton = () => chat().getByRole('button', { name: '编辑', exact: true });
const button = (name) => chat().getByRole('button', { name, exact: true });
const action = (args) => page.evaluate((args) => window.friendPi.act(args), args);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' });
  proof.screenshots.push(name);
};
try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.pageErrors.push(error.message));
  await composer().waitFor();
  const source = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  const idle = () =>
    eventually(async () => (await view(source.id)).session.status === 'idle', '原会话未结束');
  await composer().fill(first);
  await composer().press('Enter');
  await chat().getByText('上一轮完整回答', { exact: true }).waitFor();
  await idle();
  writeFileSync(join(source.workspace, filename), attached);
  await action({ type: 'send', id: source.id, text: oldText, attachments: [filename] });
  await server.waitFor((body) => lastUser(body).startsWith(oldText), '原消息未发送');
  assert.equal(await editButton().count(), 0, '运行中不应提供编辑');
  gate.resolve();
  await chat().getByText('原问题的回答', { exact: true }).waitFor();
  await idle();
  const history = await view(source.id);
  const users = history.messages.filter((message) => message.role === 'user');
  assert.deepEqual(
    users.map((message) => message.text),
    [first, oldText],
  );
  assert.equal(await editButton().count(), 1);
  await assert.rejects(
    action({ type: 'edit', id: source.id, messageId: users[0].id, text: '伪造旧入口' }),
    /最后一条/,
  );
  await assert.rejects(
    action({ type: 'edit', id: source.id, messageId: 'not-an-entry', text: '伪造入口' }),
    /最后一条/,
  );
  const dataDir = join(client.data, 'pi-sessions', source.id);
  const transcript = join(
    dataDir,
    readdirSync(dataDir).find((name) => name.endsWith('.jsonl')),
  );
  const sourceBytes = readFileSync(transcript);
  writeFileSync(join(source.workspace, filename), '发送后修改的文件');
  await composer().fill(draft);
  await eventually(async () => (await view(source.id)).session.draft === draft, '草稿未保存');
  await editButton().click();
  assert.equal(await editor().inputValue(), oldText);
  assert.equal(await composer().inputValue(), draft);
  assert.equal(await chat().getByText('原问题的回答', { exact: true }).count(), 1);
  await editor().fill('取消的内容');
  await button('取消').click();
  assert.equal(await editor().count(), 0);
  assert.equal(await composer().inputValue(), draft);
  assert.equal(server.requests.length, 2);
  await editButton().click();
  await editor().fill(newText);
  await editor().dispatchEvent('compositionstart');
  await editor().dispatchEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, bubbles: true });
  await editor().dispatchEvent('compositionend');
  assert.equal(await editor().inputValue(), newText);
  assert.equal(server.requests.length, 2);
  await shot('02-inline-edit');
  // Simulate a source failure after the UI cached the message, then retry the same input.
  writeFileSync(transcript, sourceBytes.subarray(0, -1));
  await button('在新分支发送').click();
  await chat().getByRole('alert').filter({ hasText: '会话记录不完整' }).waitFor();
  assert.equal(await page.getByText(/会话记录不完整/).count(), 1);
  assert.doesNotMatch(await chat().getByRole('alert').innerText(), /remote method|pi:act/);
  assert.equal(await editor().inputValue(), newText);
  await shot('01-failed-edit-retained');
  writeFileSync(transcript, sourceBytes);
  await button('在新分支发送').click();
  const request = await server.waitFor(
    (body) => lastUser(body).startsWith(newText),
    '编辑消息未进入真实 Pi 请求',
  );
  assert.equal(server.requests.length, 3);
  assert.deepEqual(
    userTexts(request.body).map((text) => text.split('\n')[0]),
    [first, newText],
  );
  assert.match(lastUser(request.body), new RegExp(attached));
  assert.doesNotMatch(lastUser(request.body), /发送后修改的文件/);
  assert.doesNotMatch(JSON.stringify(request.body.messages), /旧问题正文|原问题的回答/);
  await chat().getByText('新分支的回答', { exact: true }).waitFor();
  const branch = await eventually(
    async () => (await snapshot()).sessions.find((session) => session.parentId === source.id),
    '未找到编辑分支',
  );
  const updatedSource = await view(source.id);
  assert.equal(updatedSource.session.draft, draft);
  assert.deepEqual(updatedSource.messages, history.messages);
  assert.deepEqual(readFileSync(transcript), sourceBytes);
  assert.equal(readFileSync(join(source.workspace, filename), 'utf8'), '发送后修改的文件');
  assert.equal(
    (await view(branch.id)).messages.filter((message) => message.role === 'user').at(-1).text,
    newText,
  );
  await shot('03-new-branch');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.pageErrors, []);
  proof.passed = true;
  console.log(
    'PASS inline Pi edit, cancel, IME, retained failure, context, attachment snapshot, source and draft',
  );
} finally {
  gate.resolve();
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'proof.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
