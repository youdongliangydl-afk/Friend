import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, repo } from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'input-preferences');
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json')));
const proof = { passed: false, sourceSha256, errors: [], screens: [], ime: {} };
const msg = '## 读书会\n\n- **核对**书目\n- 确认场地\n\n参考 https://example.org/guide。';
const server = await fixture((body) => {
  assert.equal(lastUser(body), msg);
  return '收到书目和场地安排。';
});
const client = await isolatedApp(server, exe);
let page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const area = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const b = (name) => page.getByRole('button', { name, exact: true });
const toggle = (name) => page.getByRole('switch', { name, exact: true });
async function shot(name) {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screens.push(name);
}
async function open() {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await area().waitFor();
}
async function prefs() {
  await page.keyboard.press('Meta+Slash');
  await toggle('输入框使用纯文本模式').waitFor();
}
try {
  await open();
  await area().fill(msg);
  await b('预览排版').click();
  const preview = page.locator('.pi-draft-preview');
  await preview.locator('strong').waitFor();
  assert.equal(server.requests.length, 0);
  await shot('01-preview');
  await b('继续编辑').click();
  assert.equal(await area().inputValue(), msg);
  const settle = () =>
    page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  async function noImeSend(step, evidence) {
    await settle();
    evidence.draft = await area().inputValue();
    evidence.requests = server.requests.length;
    assert.equal(evidence.draft, msg, step + '：草稿被改动');
    assert.equal(evidence.requests, 0, step + '：意外触发了模型请求');
  }
  // React synthetic guard: a dispatched compositionstart followed by a cancelable Enter must be ignored.
  proof.ime.syntheticGuard = await area().evaluate((el) => {
    el.focus();
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(enter);
    return { cancelable: enter.cancelable, defaultPrevented: enter.defaultPrevented };
  });
  assert.equal(proof.ime.syntheticGuard.cancelable, true);
  assert.equal(proof.ime.syntheticGuard.defaultPrevented, false);
  await noImeSend('synthetic compositionstart 后的 Enter', proof.ime.syntheticGuard);
  await area().evaluate((el) =>
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' })),
  );
  // Native IME flags: isComposing or keyCode 229 must not send or alter the draft.
  proof.ime.nativeIsComposing = await area().evaluate((el) => {
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(enter);
    return { isComposing: enter.isComposing, defaultPrevented: enter.defaultPrevented };
  });
  assert.equal(proof.ime.nativeIsComposing.isComposing, true);
  assert.equal(proof.ime.nativeIsComposing.defaultPrevented, false);
  await noImeSend('原生 isComposing Enter', proof.ime.nativeIsComposing);
  proof.ime.nativeKeyCode229 = await area().evaluate((el) => {
    const enter = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(enter, 'keyCode', { value: 229 });
    el.dispatchEvent(enter);
    return { keyCode: enter.keyCode, defaultPrevented: enter.defaultPrevented };
  });
  assert.equal(proof.ime.nativeKeyCode229.keyCode, 229);
  assert.equal(proof.ime.nativeKeyCode229.defaultPrevented, false);
  await noImeSend('原生 keyCode 229 Enter', proof.ime.nativeKeyCode229);
  // Real blur during composition without compositionend: ordinary Enter must still send once.
  proof.ime.resume = await area().evaluate((el) => {
    el.focus();
    const focusedBefore = document.activeElement === el;
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.blur();
    const blurred = document.activeElement !== el;
    el.focus();
    return {
      focusedBefore,
      blurred,
      refocused: document.activeElement === el,
      compositionEndDispatched: false,
    };
  });
  assert.equal(proof.ime.resume.focusedBefore, true);
  assert.equal(proof.ime.resume.blurred, true);
  assert.equal(proof.ime.resume.refocused, true);
  await settle();
  proof.ime.resume.draftBeforeEnter = await area().inputValue();
  proof.ime.resume.requestsBeforeEnter = server.requests.length;
  assert.equal(proof.ime.resume.draftBeforeEnter, msg, '丢焦重聚焦后草稿被改动');
  assert.equal(proof.ime.resume.requestsBeforeEnter, 0, '丢焦重聚焦本身不应触发发送');
  await shot('31-ime-resume');
  await area().press('Enter');
  await eventually(() => server.requests.length === 1, '丢焦且未收到 compositionend 后，普通回车未恢复发送');
  proof.ime.resume.requestsAfterResume = server.requests.length;
  assert.equal(proof.ime.resume.requestsAfterResume, 1);
  await page.getByText('收到书目和场地安排。', { exact: true }).waitFor();
  await eventually(
    async () => (await page.locator('.pi-message-user').count()) === 1,
    '恢复发送应恰好产生一条用户消息',
  );
  const bubble = () => page.locator('.pi-message-user .pi-user-text');
  await bubble().locator('strong').waitFor();
  assert.equal(await bubble().locator('li').count(), 2);
  await shot('02-rich');
  await prefs();
  const both = () => page.getByRole('radiogroup', { name: '跟进消息行为' });
  assert.ok(await both().getByRole('radio', { name: '立即发送' }).isChecked());
  await both().getByRole('radio', { name: '排队' }).check();
  await eventually(async () => (await snapshot()).settings.defaultMode === 'followUp', '队列模式未保存');
  await toggle('输入框使用纯文本模式').check();
  await toggle('转至新会话继续 (/handoff)').uncheck();
  await eventually(
    async () => (await snapshot()).settings.desktop.handoffEnabled === false,
    '交接设置未保存',
  );
  await shot('03-settings');
  await b('返回会话').click();
  assert.equal(await bubble().innerText(), msg);
  assert.equal(await bubble().locator('a').innerText(), 'https://example.org/guide');
  await shot('04-plain-links');
  const id = (await snapshot()).sessions[0].id;
  await assert.rejects(
    page.evaluate((id) => window.friendPi.act({ type: 'handoff', op: 'prepare', id }), id),
    /已关闭/,
  );
  await client.closeWindow();
  await open();
  assert.equal((await snapshot()).settings.desktop.plainTextInput, true);
  assert.equal((await snapshot()).settings.defaultMode, 'followUp');
  await area().fill(msg);
  assert.equal(await b('预览排版').count(), 0);
  await area().fill('/handoff');
  await page.getByRole('listbox', { name: '命令选择' }).waitFor();
  assert.equal(await page.getByRole('option', { name: /转至新会话继续/ }).count(), 0);
  await area().press('Escape');
  await prefs();
  await both().getByRole('radio', { name: '立即发送' }).check();
  await eventually(async () => (await snapshot()).settings.defaultMode === 'steer', '未恢复默认发送方式');
  await toggle('输入框使用纯文本模式').uncheck();
  await b('返回会话').click();
  await bubble().locator('strong').waitFor();
  assert.equal(server.requests.length, 1);
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  proof.passed = true;
  console.log('PASS preview, raw model input, persisted settings, links, commands, immediate vs queue');
} finally {
  if (!proof.passed) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
