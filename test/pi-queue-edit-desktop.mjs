import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import {
  fixture,
  isolatedApp,
  deferred,
  repo,
  lastUser,
  userTexts,
  eventually,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'queue-edit');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  packaged: !!exe,
  errors: [],
  checks: [],
  screenshots: [],
};

const request = '帮我整理读书会的三个讨论问题。';
const queuedOld = '把第一个问题改成关于人物成长。';
const queuedRemove = '再补充作者生平背景作为背景材料。';
const edited = '把第二个问题改成关于叙事结构。';
const draft = '这条草稿必须原样保留。';
const forbidden = [queuedOld, queuedRemove, draft];

const gate = deferred();
const service = await fixture(async (body, index) => {
  const users = userTexts(body);
  for (const value of forbidden) {
    assert.ok(!users.some((text) => text.includes(value)), `不应发往模型: ${value}`);
  }
  if (index === 0) {
    assert.deepEqual(users, [request]);
    await gate.promise;
    return '第一轮回复：可以围绕人物、结构与分歧展开。';
  }
  assert.equal(lastUser(body), edited, '插入当前轮次的内容应为编辑后的文本');
  assert.equal(users.filter((text) => text === edited).length, 1, '编辑后的文本只应出现一份');
  return '已把编辑后的消息插入当前轮次。';
});

const client = await isolatedApp(service, exe, { hidden: true });
try {
  const { page } = await client.launch();
  page.on('pageerror', (e) => proof.errors.push(e.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  const chat = page.locator('.pi-ordinary-chat');
  const queued = () => chat.locator('.pi-queued-item');
  const shot = async (name) => {
    await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
    proof.screenshots.push(name + '.png');
  };
  const state = () =>
    page.evaluate(async () => {
      const snap = await window.friendPi.snapshot();
      return window.friendPi.view(snap.sessions.find((s) => s.kind === 'chat').id);
    });

  await input.waitFor();
  const status = chat.locator('.pi-thinking');
  const primary = chat.locator('.pi-message-user').filter({ hasText: request });

  // 1. 普通会话发出首条消息，模型延迟完成，当前轮次保持 busy。
  await input.fill(request);
  await input.press('Enter');
  await primary.waitFor();
  assert.equal(await primary.count(), 1);
  await eventually(() => service.requests.length === 1, '首条请求未送达', 30000);
  await status.filter({ hasText: '等待模型回复' }).waitFor();
  await status.locator('.pi-elapsed').waitFor();
  const pending = await state();
  assert.ok(pending.submission?.recorded);
  assert.equal(pending.queue.length, 0);

  // 2. 将运行中发送方式切到下一轮（followUp），连续排队两条纯文本。
  const modeButton = page.getByTitle('运行中发送方式');
  await modeButton.waitFor();
  if ((await page.evaluate(async () => (await window.friendPi.snapshot()).settings.defaultMode)) !== 'followUp') {
    await modeButton.click();
    const popover = page.locator('.pi-compose-popover').filter({ hasText: '运行中发送方式' });
    await popover.getByRole('button', { name: /下一轮/ }).click();
    await eventually(async () => (await page.evaluate(async () => (await window.friendPi.snapshot()).settings.defaultMode)) === 'followUp', '未能切换到下一轮');
  }
  assert.match(await input.getAttribute('placeholder'), /下一轮/);
  const enqueue = async (text) => {
    await input.fill(text);
    await input.press('Enter');
    await queued().filter({ hasText: text }).waitFor();
    await eventually(
      async () => (await state()).queue.some((item) => item.text === text),
      '消息未进入队列: ' + text,
    );
  };
  await enqueue(queuedOld);
  await enqueue(queuedRemove);
  await eventually(async () => (await state()).queue.length === 2, '两条消息未全部进入队列');
  const toggle = page.locator('.pi-queue-toggle');
  await toggle.waitFor();
  assert.match(await page.locator('.pi-queue-summary').innerText(),/下一轮\s*2\s*条/);
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await queued().count(), 0);
  assert.equal((await state()).queue.length, 2);
  const preview = page.locator('.pi-queue-preview');
  assert.equal(await preview.locator('.pi-queue-preview-text').textContent(), queuedOld);
  await shot('00-folded');
  await preview.click();
  const inlineEdit = queued().locator('textarea');
  await inlineEdit.waitFor();
  await inlineEdit.fill('放弃这次输入');
  await inlineEdit.press('Escape');
  await eventually(async () => page.evaluate(() => document.activeElement?.textContent?.includes('编辑')), '取消后焦点未回到编辑');
  assert.equal((await state()).queue[0].text, queuedOld);
  assert.equal(service.requests.length, 1);
  proof.checks.push('折叠预览下一条并直接编辑，Esc 取消不影响正在执行的工作');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const queuedState = await state();
  assert.deepEqual(queuedState.queue.map((item) => item.text).sort(), [queuedOld, queuedRemove].sort());
  assert.ok(queuedState.queue.every((item) => item.mode === 'followUp'));
  const oldId = queuedState.queue.find((item) => item.text === queuedOld).id;
  const removeId = queuedState.queue.find((item) => item.text === queuedRemove).id;
  assert.ok(oldId && removeId && oldId !== removeId);
  assert.equal(await queued().count(), 2);
  assert.equal(service.requests.length, 1);
  proof.checks.push('模型延迟处理时两条纯文本以 followUp 进入待处理队列');
  await shot('01-queued');

  // 3. 输入原草稿，后续队列操作不得丢失它。
  await input.fill(draft);
  assert.equal(await input.inputValue(), draft);
  await shot('02-draft');

  // 4. 编辑第一条队列消息。
  const oldItem = queued().filter({ hasText: queuedOld });
  await oldItem.getByRole('button', { name: /编辑/ }).click();
  const editorSelector = 'textarea, input[type="text"], input:not([type]), [contenteditable="true"]';
  const editing = queued().filter({ has: page.locator(editorSelector) });
  const editor = editing.locator(editorSelector).first();
  await editor.waitFor();
  await editor.fill(edited);
  const save = editing.getByRole('button', { name: /保存|确定|确认|完成/ });
  if (await save.count()) await save.first().click();
  else await editor.press('Enter');
  await eventually(async () => {
    const item = (await state()).queue.find((entry) => entry.id === oldId);
    return item?.text === edited;
  }, '队列消息编辑未生效');
  await queued().filter({ hasText: edited }).waitFor();
  assert.equal(await oldItem.count(), 0);
  assert.equal(await input.inputValue(), draft);
  proof.checks.push('编辑队列消息仅更新文本且保留原草稿');
  await shot('03-edited');

  // 5. 移除另一条队列消息。
  const removeItem = queued().filter({ hasText: queuedRemove });
  await removeItem.getByRole('button', { name: /移除|删除/ }).click();
  await eventually(async () => {
    const s = await state();
    return !s.queue.some((entry) => entry.id === removeId);
  }, '队列消息移除未生效');
  await removeItem.waitFor({ state: 'detached' });
  assert.equal(await queued().count(), 1);
  assert.equal(await queued().filter({ hasText: queuedRemove }).count(), 0);
  assert.equal(await queued().filter({ hasText: edited }).count(), 1);
  assert.equal(await input.inputValue(), draft);
  proof.checks.push('移除另一条队列消息后只剩编辑后的消息');
  await shot('04-removed');

  // 6. 将编辑后的这条插入当前轮次，不提前发送旧文。
  const editedItem = queued().filter({ hasText: edited });
  await editedItem
    .getByRole('button', { name: /本轮优先|插入当前轮次|发送到当前轮次|立即发送|插入/ })
    .click();
  await eventually(async () => {
    const s = await state();
    const item = s.queue.find((entry) => entry.id === oldId);
    return !item || item.mode === 'steer' || item.status !== 'queued';
  }, '插入当前轮次未生效');
  assert.equal(await input.inputValue(), draft);
  assert.equal(service.requests.length, 1);
  assert.deepEqual(userTexts(service.requests[0].body), [request]);
  proof.checks.push('插入当前轮次前真实模型仍只收到原始首条消息');
  await shot('05-steered');

  // 7. 放行首轮模型响应，核对真实 Pi 实际发给本地夹具的内容。
  gate.resolve();
  await eventually(
    async () => service.requests.length === 2 && (await state()).session.status === 'idle',
    '编辑后的消息没有插入并完成当前轮次',
    30000,
  );
  await chat.getByText('已把编辑后的消息插入当前轮次。', { exact: true }).waitFor();
  const final = await state();
  assert.equal(final.submission, undefined);
  assert.deepEqual(final.queue, []);
  assert.deepEqual(
    final.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [request, edited],
  );
  assert.equal(await primary.count(), 1);
  assert.equal(await chat.locator('.pi-message-user').filter({ hasText: edited }).count(), 1);
  assert.equal(await chat.locator('.pi-message-user').filter({ hasText: queuedOld }).count(), 0);
  assert.equal(await chat.locator('.pi-message-user').filter({ hasText: queuedRemove }).count(), 0);
  assert.equal(await queued().count(), 0);
  assert.equal(await input.inputValue(), draft);

  assert.equal(service.requests.length, 2);
  const sentUsers = service.requests.flatMap((record) => userTexts(record.body));
  assert.deepEqual(
    service.requests.map((record) => userTexts(record.body)),
    [[request], [request, edited]],
  );
  assert.equal(sentUsers.filter((text) => text === edited).length, 1);
  assert.equal(sentUsers.filter((text) => text.includes(queuedOld)).length, 0);
  assert.equal(sentUsers.filter((text) => text.includes(queuedRemove)).length, 0);
  assert.equal(sentUsers.filter((text) => text.includes(draft)).length, 0);
  proof.checks.push('真实 Pi 只消费编辑后文本一份，旧文从未发出，队列清空且原草稿保留');
  await shot('06-finished');

  assert.deepEqual(service.errors, []);
  assert.deepEqual(service.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (e) {
  proof.errors.push(String(e));
  throw e;
} finally {
  gate.resolve();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await service.close();
}
