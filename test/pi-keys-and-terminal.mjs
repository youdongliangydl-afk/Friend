import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fixture, isolatedApp, eventually } from './pi-desktop-fixture.mjs';
const exe = process.argv[2],
  output = join(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'keys-and-terminal');
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(dirname(exe), '../Resources/app/dist-pi/build-info.json')))
    .sourceSha256,
  steps: [],
  errors: [],
};
const server = await fixture(() => {
  throw Error('unexpected model request');
});
const h = await isolatedApp(server, exe);
mkdirSync(output, { recursive: true });
let page;
try {
  ({ page } = await h.launch());
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const shot = (name) => page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  const key = (s) => page.keyboard.press(s);
  page.on('pageerror', (e) => proof.errors.push(e.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('暂不发送的操作记录');
  const id = (await state()).sessions[0].id;
  await key('Meta+Slash');
  await btn('录制打开终端第 1 个快捷键').click();
  await key('Meta+Shift+KeyU');
  await eventually(
    async () => (await state()).settings.desktop?.shortcuts?.terminal?.[0] === 'Mod+Shift+KeyU',
    '保存终端快捷键失败',
  );
  await btn('返回会话').click();
  await eventually(async () => (await btn('终端').getAttribute('title')).includes('⌘⇧U'), '标题提示没有刷新');
  await key('Meta+KeyJ');
  assert.equal(await page.locator('.pi-terminal').count(), 0);
  await key('Meta+Shift+KeyU');
  const term = page.locator('.pi-terminal');
  await term.and(page.locator('[data-state=ready]')).waitFor();
  await term.locator('.xterm').click();
  await eventually(() => page.evaluate(() => !!document.activeElement?.closest('.xterm')), '终端未获得焦点');
  await key('Meta+KeyN');
  assert.equal((await state()).sessions.length, 1);
  await key('Meta+Shift+KeyU');
  await term.waitFor({ state: 'hidden' });
  await key('Meta+Shift+KeyU');
  await term.and(page.locator('[data-state=ready]')).waitFor();
  await shot('01-terminal-shortcut');
  const shell = await term.locator('.xterm').elementHandle();
  await btn('隐藏终端').click();
  await term.waitFor({ state: 'hidden' });
  await key('Meta+Shift+KeyU');
  await term.and(page.locator('[data-state=ready]')).waitFor();
  assert.ok(await shell.evaluate(node => node.isConnected), '隐藏终端应保留同一终端实例');
  await btn('终止进程').click();
  await term.getByRole('button', {name:'取消', exact:true}).click();
  await term.and(page.locator('[data-state=ready]')).waitFor();
  await btn('终止进程').click();
  await btn('确认终止').click();
  await term.waitFor({ state: 'detached' });
  assert.equal(await input.inputValue(), '暂不发送的操作记录');
  proof.steps.push('终端自定义快捷键、旧键解除、作用域、恢复与草稿');
  await input.click();
  await key('Meta+Alt+KeyP');
  await eventually(async () => (await state()).sessions.find((s) => s.id === id).pinned, '快捷键置顶');
  await key('Meta+Alt+KeyR');
  const rename = page.getByRole('dialog', { name: '重命名会话' });
  await rename.getByRole('textbox').fill('技术评审');
  await key('Meta+KeyN');
  assert.equal((await state()).sessions.length, 1);
  await key('Enter');
  await eventually(
    async () => (await state()).sessions.find((s) => s.id === id).title === '技术评审',
    '快捷键重命名',
  );
  await rename.waitFor({ state: 'hidden' });
  await input.click();
  await page.evaluate(() => {
    window.logs = [];
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.code === 'KeyC')
          window.logs.push([
            e.key,
            e.code,
            e.ctrlKey,
            e.altKey,
            e.metaKey,
            e.shiftKey,
            !!document.querySelector('[aria-modal=true]'),
          ]);
      },
      true,
    );
  });
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (v) => {
          window.testCopy = v;
        },
      },
    }),
  );
  await key('Meta+Alt+KeyC');
  console.log('events', await page.evaluate(() => window.logs));
  await eventually(() => page.evaluate((id) => window.testCopy === 'friend://conversation/' + id, id), '复制会话链接');
  await key('Meta+Shift+KeyC');
  const dir = (await state()).sessions.find((s) => s.id === id).workspace;
  await eventually(() => page.evaluate((dir) => window.testCopy === dir, dir), '复制工作目录');
  await key('Meta+Shift+KeyA');
  await eventually(async () => (await state()).sessions.find((s) => s.id === id).archived, '归档');
  await key('Meta+Shift+KeyA');
  await eventually(async () => (await state()).sessions.find((s) => s.id === id).archived === false, '恢复');
  proof.steps.push('置顶、改名、复制链接与目录、归档及恢复');
  assert.deepEqual(server.requests, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', proof.steps);
} catch (e) {
  proof.failure = String(e);
  await page?.screenshot({ path: join(output, 'failure.png') });
  throw e;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await h.close();
  await server.close();
}
