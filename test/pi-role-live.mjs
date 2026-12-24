// Opt-in installed client acceptance. The model sees only synthetic text in an isolated profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, isolatedApp } from './pi-desktop-fixture.mjs';
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
assert.ok(process.argv[2] && process.argv.includes('--live'), '需要安装包绝对路径和 --live');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'real-handoff');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
  ),
);
const token = randomUUID().slice(0, 8),
  topic = randomUUID().slice(0, 8),
  hidden = randomUUID().slice(0, 8);
const name = '读书会记录员';
const agent = {
  id: 'book-club',
  name,
  prompt:
    '你是读书会记录员。每次回答先写本次组号 ' +
    token +
    '，再给出简短结论。使用对话中已有的材料，不调用工具。',
  pinned: true,
};
const proof = { sourceSha256, packaged: !!exe, passed: false, errors: [], token, topic, screens: [] };
const client = await isolatedApp(undefined, exe, { live: true });
let page;
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const b = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(name);
};
async function send(id, text, n) {
  await input().fill(text);
  await input().press('Enter');
  const transcript = await eventually(
    async () => {
      const v = await view(id);
      if (v.pending.length || v.messages.some((m) => m.role === 'tool') || v.session.status === 'failed')
        throw Error('未按纯文字要求执行');
      const last = v.messages.at(-1);
      return v.session.status === 'idle' &&
        last?.role === 'assistant' &&
        v.messages.filter((m) => m.role === 'user').length === n
        ? v
        : undefined;
    },
    '未完成预期会话',
    95000,
  );
  return transcript;
}
try {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await input().waitFor();
  await page.evaluate((agent) => window.friendPi.act({ type: 'agentProfile', op: 'save', agent }), agent);
  await page.locator('.pi-pinned-agent').getByText(name, { exact: true }).click();
  const source = await eventually(
    async () => (await snap()).sessions.find((s) => s.agent?.id === agent.id),
    '没有创建模板会话',
  );
  await page.locator('[data-session-id="' + source.id + '"] [aria-current=true]').waitFor();
  const text =
    '记录活动编号 ' +
    topic +
    '。读书会周五核对书目，周六发放材料。请按角色格式简短复述活动编号和这两步计划。不使用任何工具。';
  const initial = await send(source.id, text, 1);
  const answer = initial.messages.at(-1);
  assert.ok(
    !text.includes(token) && answer.text.includes(token) && answer.text.includes(topic),
    '模板标识或活动编号缺失',
  );
  proof.sourceId = source.id;
  proof.answer = answer.text;
  await page
    .locator('[data-message-id="' + answer.id + '"]')
    .getByRole('button', { name: '引用', exact: true })
    .click();
  await page.locator('.pi-quote-preview').waitFor();
  await shot('01-reply');
  const next = await send(source.id, '依据引用的安排，简短回答周五做什么，活动编号保持不变。', 2);
  assert.equal(next.messages.at(-2).replyTo.id, answer.id);
  assert.equal(next.messages.at(-2).replyTo.text, answer.text.trim());
  assert.match(next.messages.at(-1).text, /书目/);
  proof.quoteId = answer.id;
  await shot('02-answer');
  const original = '原会话的未发送草稿 ' + hidden;
  await input().fill(original);
  await b('添加附件与工作模式').click();
  await page
    .getByRole('button', { name: /转至新会话继续/ })
    .first()
    .click();
  const modal = page.getByRole('dialog', { name: '转至新会话继续' });
  await modal.getByRole('textbox', { name: /续接重点/ }).fill('务必逐字保留活动编号和两天的安排。');
  await modal.getByRole('button', { name: '生成交接草稿' }).click();
  const field = modal.getByRole('textbox', { name: '交接草稿' });
  await field.waitFor({ timeout: 110000 });
  const draft = await field.inputValue();
  assert.ok(
    draft.includes(topic) && draft.includes('周五') && draft.includes('周六') && !draft.includes(hidden),
    '交接重点不完整或串入原草稿',
  );
  proof.draft = draft;
  await shot('03-preview');
  await modal.getByRole('button', { name: '创建新会话' }).click();
  const target = await eventually(
    async () => (await snap()).sessions.find((s) => s.agent?.id === agent.id && s.id !== source.id),
    '未创建目标',
  );
  await page.locator('[data-session-id="' + target.id + '"] [aria-current=true]').waitFor();
  assert.equal(target.workspace, source.workspace);
  assert.equal(target.profileId, source.profileId);
  assert.equal(target.permission, source.permission);
  assert.equal((await view(target.id)).messages.length, 0);
  assert.equal(await input().inputValue(), draft);
  assert.equal((await view(source.id)).session.draft, original);
  assert.deepEqual((await view(source.id)).messages, next.messages);
  proof.newId = target.id;
  proof.sourceUntouched = true;
  proof.newHistoryEmpty = true;
  await shot('04-independent');
  const final = await send(target.id, draft + '\n\n仅据此回答周六的安排和活动编号，不采取任何其他动作。', 1);
  proof.continuation = final.messages.at(-1).text;
  assert.ok(proof.continuation.includes(topic) && /材料/.test(proof.continuation));
  await shot('05-continue');
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS installed model, role, explicit quote and handoff');
} finally {
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
}
