import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fixture, isolatedApp, deferred, repo, lastUser, eventually } from './pi-desktop-fixture.mjs';

const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'submission');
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
const next = '补充参与者的视角。';
const gate = deferred();
const service = await fixture(async (body, index) => {
  assert.equal(lastUser(body), [request, next][index]);
  if (index === 0) await gate.promise;
  return index === 0
    ? '你最希望和谁交流？你最认同哪个观点？还有什么分歧？'
    : '每位参与者都可以选一个最想交流的观点。';
});
const client = await isolatedApp(service, exe, { hidden:true });
try {
  const { page } = await client.launch();
  page.on('pageerror', (e) => proof.errors.push(e.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  const chat = page.locator('.pi-ordinary-chat');
  const shot = async (name) => {
    await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
    proof.screenshots.push(name + '.png');
  };
  await input.waitFor();
  const status = chat.locator('.pi-thinking');
  const primary = chat.locator('.pi-message-user').filter({ hasText: request });
  const state = () =>
    page.evaluate(async () => {
      const snap = await window.friendPi.snapshot();
      return window.friendPi.view(snap.sessions.find((s) => s.kind === 'chat').id);
    });
  await input.fill(request);
  await input.press('Enter');
  await primary.waitFor();
  assert.equal(await primary.count(), 1);
  assert.equal(await chat.locator('.pi-queued-item').filter({ hasText: request }).count(), 0);
  if (await chat.locator('.pi-submitting').count()) {
    await shot('01-start');
    proof.observedStartup = true;
  }
  await eventually(() => service.requests.length === 1, '首条请求未送达', 30000);
  await status.filter({ hasText: '等待模型回复' }).waitFor();
  await status.locator('.pi-elapsed').waitFor();
  const pending = await state();
  assert.ok(pending.submission?.recorded);
  assert.equal(pending.messages.filter((m) => m.role === 'user').length, 1);
  assert.equal(await chat.locator('.pi-submitting').count(), 0);
  assert.equal(await primary.count(), 1);
  await shot('02-await');
  proof.checks.push('首次输入只显示一次，真实 Pi 接收后展示等待和计时');
  const stop = chat.locator('.pi-stop-button');
  const send = chat.locator('.pi-send-button');
  const oneAction = async (action) => {
    await action.waitFor();
    assert.equal(await chat.locator('.pi-send-button, .pi-stop-button').count(),1);
    assert.doesNotMatch(await chat.locator('.pi-composer-bar').innerText(),/即时纠偏/);
    return action.boundingBox();
  };
  const box = await oneAction(stop);
  await input.fill('   ');
  await oneAction(stop);
  await input.fill(next);
  assert.deepEqual(await oneAction(send),box);
  await shot('02-send');
  await input.fill('');
  assert.deepEqual(await oneAction(stop),box);
  await input.fill(next);
  await send.click();
  await oneAction(stop);
  proof.controls = {box, stable:true, whiteSpace:'stop', text:'send', cleared:'stop'};
  proof.checks.push('运行中空白停止，有字同位发送，清空恢复停止');

  await chat.locator('.pi-queued-item').filter({ hasText: next }).waitFor();
  const waiting = await state();
  assert.equal(waiting.submission?.id, pending.submission.id);
  assert.equal(waiting.queue.length, 1);
  assert.equal(waiting.queue[0].text, next);
  assert.equal(await primary.count(), 1);
  await shot('03-steer');
  gate.resolve();
  await eventually(
    async () => service.requests.length === 2 && (await state()).session.status === 'idle',
    '两条输入没有正常结束',
    30000,
  );
  await chat.getByText('每位参与者都可以选一个最想交流的观点。', { exact: true }).waitFor();
  const final = await state();
  assert.equal(final.submission, undefined);
  assert.deepEqual(
    final.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [request, next],
  );
  assert.deepEqual(final.queue, []);
  assert.equal(await chat.locator('.pi-submitting, .pi-queued-item, .pi-thinking').count(), 0);
  await shot('04-finished');
  proof.checks.push('首轮等待期间追加即时纠偏，两次均只提交一次，结束后清掉等待信息');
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
