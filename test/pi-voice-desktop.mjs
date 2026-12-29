import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

// Usage: node test/pi-voice-desktop.mjs dev | /absolute/path/to/Friend.app/Contents/MacOS/Friend
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'voice');
mkdirSync(output, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const existing = '原有草稿：先确认会议室';
const transcribed = '明天上午十点开会';
const result = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  checks: [],
  screenshots: [],
};
const endpoint = await fixture(() => '已收到语音转写内容。');
const client = await isolatedApp(endpoint, exe, {hidden:true});
let page, app;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true }).first();
const button = (name) => page.getByRole('button', { name, exact: true }).first();
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
  result.screenshots.push(name + '.png');
};
const settle = (ms) => new Promise((done) => setTimeout(done, ms));
try {
  ({ page, app } = await client.launch());
  // Stub only this isolated main process's voice IPC. No real microphone, renderer or model changes.
  const isolated = await app.evaluate(({ ipcMain }) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1') return false;
    ipcMain.removeHandler('pi:doroVoice');
    const calls = [];
    let pending;
    let delayStop = false;
    const finish = (text) => {
      const recording = pending;
      pending = undefined;
      recording?.resolve({ text });
    };
    globalThis.voiceFixture = {
      calls,
      delayStop() { delayStop = true; },
      release() { delayStop = false; finish('明天上午十点开会'); },
    };
    ipcMain.handle('pi:doroVoice', async (_event, { action, ownerId, token }) => {
      calls.push({ action, ownerId, token });
      if (action === 'start') {
        if (pending) throw Error('重复录音');
        return new Promise(resolve => { pending = { ownerId, token, resolve }; });
      }
      if (!pending || pending.ownerId !== ownerId || pending.token !== token) throw Error('录音会话不匹配');
      if (action === 'cancel') finish('取消后的迟到结果');
      else if (action === 'stop' && !delayStop) finish('明天上午十点开会');
      return {};
    });
    return true;
  });
  assert.equal(isolated, true, '仅允许在 FRIEND_ISOLATED_TEST=1 的隔离进程替换语音 IPC');

  await input().waitFor();
  // Work also has a voice menu. No device starts before a deliberate hold or call confirmation.
  assert.equal(await page.locator('.pi-manager-chat').isVisible(), false, '隔离新配置应处于普通模式');
  for (const name of ['开始语音输入', '停止语音输入', '取消语音输入'])
    assert.equal(await page.getByRole('button', { name, exact: true }).count(), 0, '普通模式出现 ' + name);
  await input().focus();
  await page.keyboard.press('Alt+Space');
  assert.equal(await app.evaluate(() => globalThis.voiceFixture.calls.length), 0);
  await shot('01-normal-no-mic');
  result.checks.push('普通模式没有直接启动录音的按钮，未调用个人听写');

  await button('个人助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await input().waitFor();
  await button('语音输入或持续通话').waitFor();
  assert.equal(await page.getByRole('button', { name: '连续语音' }).count(), 0);
  await input().fill(existing);
  await button('语音输入或持续通话').click();
  await button('持续通话…').waitFor();
  assert.equal(await app.evaluate(() => globalThis.voiceFixture.calls.length), 0);
  await button('按住听写').hover();
  await page.mouse.down();
  await button('取消语音输入').waitFor();
  const checkLayout = async () => {
    const composer = page.locator('.pi-manager-chat .pi-composer');
    assert.equal(await composer.locator('.pi-model-button').count(), 1, '输入区只能有一个会话模型控件');
    const metrics = await composer.evaluate((root) => ({
      edit: root.querySelector('textarea').getBoundingClientRect().width,
      right: root.querySelector('.pi-send-button').getBoundingClientRect().right,
      edge: root.getBoundingClientRect().right,
    }));
    assert.ok(metrics.edit >= 150 && metrics.right <= metrics.edge, JSON.stringify(metrics));
  };
  await checkLayout();
  await page.locator('.doro-voice-time').waitFor();
  await shot('02-voice-recording');
  assert.equal(await input().inputValue(), existing, '录音中不应改变草稿');
  result.checks.push('个人助理语音菜单默认按住听写，持续通话单独确认');

  await page.keyboard.press('Escape');
  await page.mouse.up();
  await button('语音输入或持续通话').waitFor();
  assert.equal(await input().inputValue(), existing, '取消语音输入改变了草稿');
  await settle(800);
  assert.equal(endpoint.requests.length, 0, '取消语音输入不得发送消息');
  await shot('03-voice-cancelled');
  result.checks.push('取消语音输入不改变已有草稿');

  // The test window stays hidden. All audio actions in this process go to the fixture above.
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: false, configurable: true }));
  const actions = () => app.evaluate(() => globalThis.voiceFixture.calls.map(call => call.action));
  const hold = async () => {
    await input().focus();
    await page.keyboard.down('Alt');
    await page.keyboard.down('Space');
    await button('取消语音输入').waitFor();
  };
  await app.evaluate(() => globalThis.voiceFixture.delayStop());
  await hold();
  await page.keyboard.down('Space');
  await page.keyboard.up('Space');
  await page.keyboard.up('Alt');
  await eventually(async () => (await actions()).at(-1) === 'stop', '松键没有结束录音');
  assert.deepEqual(await actions(), ['start', 'cancel', 'start', 'stop']);
  assert.equal(await input().inputValue(), existing);
  await page.keyboard.press('Enter');
  assert.equal(endpoint.requests.length, 0, '转写未就绪时提前发送了已有草稿');
  await app.evaluate(() => globalThis.voiceFixture.release());
  const filled = await eventually(async () => {
    const value = await input().inputValue();
    return value.includes(existing) && value.includes(transcribed) && value;
  }, '语音转写未追加到已有草稿');
  assert.ok(filled.startsWith(existing), '原有文字应保留在草稿开头');
  assert.ok(filled.indexOf(existing) < filled.indexOf(transcribed), '转写应追加在原有文字之后');
  await button('语音输入或持续通话').waitFor();
  await checkLayout();
  await shot('04-voice-appended');
  await settle(800);
  assert.equal(endpoint.requests.length, 0, '追加语音转写后不得自动发送');
  result.checks.push('停止语音输入后转写追加到已有草稿且不自动发送');

  assert.ok(filled.includes('【语音转写】'));
  await input().fill(filled.replace('【语音转写】', ''));
  await input().press('Enter');
  const record = await endpoint.waitFor(
    (body) => JSON.stringify(body).includes(transcribed),
    '未收到含语音转写的模型请求',
  );
  const request = JSON.stringify(record.body);
  assert.ok(request.includes('【语音转写】'), '模型请求缺少【语音转写】');
  assert.ok(request.includes(transcribed), '模型请求缺少原转写');
  assert.ok(request.includes(existing), '模型请求缺少原有文字');
  await shot('05-sent');
  result.checks.push('真实发送后模型请求含【语音转写】、原转写与原有文字');

  const before = (await actions()).length;
  await input().fill('应保留的草稿');
  await hold();
  await page.keyboard.press('Escape');
  await page.keyboard.up('Space');
  await page.keyboard.up('Alt');
  await hold();
  await input().evaluate(el => el.blur());
  await page.keyboard.up('Space');
  await page.keyboard.up('Alt');
  await eventually(async () => (await actions()).length === before + 4, '失焦未取消录音');
  assert.deepEqual((await actions()).slice(before), ['start', 'cancel', 'start', 'cancel']);
  assert.equal(await input().inputValue(), '应保留的草稿');
  result.checks.push('按住 ⌥ 空格只录一段，重复按键不重启，松开转写，Enter 显式发送');
  result.checks.push('Esc 和失焦均取消，已取消的转写不会进入草稿');

  await hold();
  await page.keyboard.up('Alt');
  await eventually(async () => (await input().inputValue()).includes(transcribed), '先松开 Option 未结束录音');
  await page.keyboard.up('Space');
  assert.deepEqual((await actions()).slice(before + 4), ['start', 'stop']);
  await shot('06-hold-shortcut');
  result.checks.push('先松开 Option 同样结束录音，转写保留至用户发送');
  await page.evaluate(() => window.friendPi.act({ type: 'settings', patch: { desktop: { sendKey: 'modEnter' } } }));
  await eventually(async () => (await button('发送').getAttribute('title'))?.includes('⌘ Enter'), '发送设置未生效');
  await input().fill('核对另一种发送键：' + transcribed);
  await input().press('Enter');
  assert.match(await input().inputValue(), /\n$/);
  await input().press('Meta+Enter');
  await endpoint.waitFor(body => JSON.stringify(body).includes('核对另一种发送键'), '⌘ Enter 未发送草稿');
  result.checks.push('切换现有发送偏好后，Enter 换行、⌘ Enter 发送');
  assert.deepEqual(endpoint.errors, []);
  result.passed = true;
  console.log('PASS voice', result.checks);
} catch (e) {
  result.error = e.name;
  result.line = e.stack
    ?.split('\n')
    .find((l) => l.includes('pi-voice-desktop.mjs:'))
    ?.split('mjs:')
    .at(-1);
  if (page) await shot('failure').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await endpoint.close();
}
