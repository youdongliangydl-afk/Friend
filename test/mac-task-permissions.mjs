// Offline browser fixture. The only bridge is a synthetic settings store with real policy validation.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const { values: { out } } = parseArgs({ options: { out: { type: 'string' } } });
if (out) mkdirSync(out, { recursive: true });
const { outputFiles } = await build({
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', outdir: 'fixture', loader: { '.svg': 'dataurl' },
  stdin: { loader: 'tsx', resolveDir: resolve(import.meta.dirname, '../src/pi/renderer'), contents: `
    import { createRoot } from 'react-dom/client';
    import './app.css';
    import './app-chat.css';
    import './appearance-palettes.css';
    import './companion-shell.css';
    import { SettingsPanel } from './SettingsPanel';
    import { patchMacPolicy } from '../doro-mac-policy';
    const owner = 'local-fixture';
    const view = {owner, profiles:[], prefs:{apps:[], sensing:false, modelGrants:{}}, used:0, busy:false};
    const calls = window.calls = [];
    const state = window.host = {policy:{control:'off', mail:'off', visual:false}, paused:false,
      accessibility:false, screenCapture:false, freefallReady:true, inputPosting:false, inputMonitoring:false,
      screenModel:{label:'示例甲', destination:'remote', vision:true, granted:false}};
    window.friendPi = {doroMac: async req => {
      calls.push(req);
      if (req.ownerId !== owner) throw Error('unexpected owner');
      if (req.action === 'save') {
        state.policy = patchMacPolicy(state.policy, req.patch);
        if (!Object.keys(req.patch).length) state.paused = false;
        if (window.failAfterSave) {
          window.failAfterSave = false;
          throw Error('synthetic readback failure');
        }
      } else if (req.action === 'halt') state.paused = true;
      else if (req.action !== 'read') throw Error('unexpected action');
      const reply = structuredClone(state);
      if (req.action === 'read' && window.holdRead) {
        window.holdRead = false;
        await new Promise(resolve => { window.resumeRead = resolve });
      }
      return reply;
    }};
    const unused = () => { throw Error('unexpected bridge call') };
    createRoot(document.querySelector('#root')).render(<SettingsPanel
      settings={{profiles:[], permission:'ask', defaultMode:'steer', webProvider:'duckduckgo', webConfigured:false}}
      sessions={[]} toolOwner={{id:owner}} target={{section:'电脑感知'}} companionAvailable
      companion={{view, run:unused, onChat:unused}} onOpenPersonal={unused} onOpenSession={unused}
      onStartAgent={unused} onSkillDraft={unused} onClose={unused} act={unused}/>);
  ` },
});

const errors = [];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--disable-background-networking', '--use-mock-keychain'] });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 }, offline: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => { errors.push('unexpected request'); return route.abort(); });
  await page.setContent('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>');
  for (const file of outputFiles) if (file.path.endsWith('.css')) await page.addStyleTag({ content: file.text });
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text });
  const button = name => page.getByRole('button', { name, exact:true });
  const toggle = name => page.getByRole('switch', { name, exact:true });
  const check = async (screen, sensitive) => {
    await page.locator('.mac-preferences[aria-busy=false] .mac-task-permissions').waitFor();
    assert.equal(await toggle('屏幕感知').isChecked(), screen);
    assert.equal(await toggle('允许操作敏感场景').isChecked(), sensitive);
    assert.deepEqual(await page.evaluate(() => window.host.policy),
      {control:'off', mail:'off', visual:false, ...(screen && {screenPerception:true}), ...(sensitive && {allowSensitive:true})});
  };
  const shot = async name => {
    const overflow = await page.locator('.mac-task-permissions *').evaluateAll(nodes =>
      nodes.filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 1).map(node => node.className));
    assert.deepEqual(overflow, []);
    if (out) await page.screenshot({ path:join(out, name + '.png') });
  };
  await check(false, false);
  assert.equal(await toggle('主动感知（L3）').isChecked(), false);
  await shot('00-off');
  await toggle('屏幕感知').click();
  await check(true, false);
  await page.getByText('已开启 · 待系统授权').waitFor();
  await shot('10-screen');
  const scope = page.locator('.mac-task-boundaries');
  assert.match(await scope.innerText(), /示例甲 · 云端 · 视觉资料未授权/);
  assert.match(await scope.innerText(), /辅助功能未授权 · 录屏未授权/);
  await toggle('允许操作敏感场景').click();
  await check(true, true);
  assert.equal(await toggle('主动感知（L3）').isChecked(), false);
  await shot('11-both');
  await button('查看系统权限').click();
  await button('请求录屏权限').waitFor();
  assert.ok(await button('请求辅助功能权限').isVisible());
  await check(true, true);
  await page.evaluate(() => {
    window.holdRead = true;
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => !!window.resumeRead);
  await button('撤销屏幕感知').click();
  await check(false, true);
  await page.evaluate(() => {
    window.resumeRead();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await check(false, true);
  assert.equal(await button('请求录屏权限').isVisible(), false);
  await button('电脑感知').click();
  await check(false, true);
  await shot('01-sensitive');
  await button('暂停电脑操作').click();
  await button('恢复电脑操作').waitFor();
  await toggle('允许操作敏感场景').click();
  await check(false, false);
  await button('解除暂停').waitFor();
  await button('解除暂停').click();
  await button('暂停电脑操作').waitFor();

  await page.evaluate(() => {
    Object.assign(window.host, {accessibility:true, screenCapture:true,
      screenModel:{label:'示例乙', destination:'local', vision:true, granted:true}});
    window.dispatchEvent(new Event('focus'));
  });
  await scope.getByText('示例乙 · 本机 · 视觉资料已授权').waitFor();
  assert.match(await scope.innerText(), /辅助功能已授权 · 录屏已授权/);
  await toggle('屏幕感知').click();
  await check(true, false);
  await page.getByText('已授权 · 按需感知').waitFor();
  await shot('active');
  await page.evaluate(() => {
    Object.assign(window.host.screenModel, {readable:false, granted:false});
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByText('已开启 · 待数据授权').waitFor();
  assert.match(await scope.innerText(), /应用信息或电脑感知授权不足/);
  await button('管理数据授权').click();
  await page.getByText('当前数据范围', { exact:true }).waitFor();
  await button('电脑感知').click();
  await check(true, false);
  // A save may commit even if the system permission check fails. Retry must only read.
  await page.evaluate(() => { window.failAfterSave = true });
  await toggle('屏幕感知').click();
  await page.getByText(/暂时无法核对权限更改/).waitFor();
  await button('重试').click();
  await check(false, false);
  assert.deepEqual(await page.evaluate(() => window.calls.slice(-2).map(req => req.action)), ['save', 'read']);

  await page.setViewportSize({width:740, height:710});
  await page.emulateMedia({ colorScheme:'dark' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
    window.host.screenModel = {label:'LongModel'.repeat(10), destination:'unknown', vision:false, granted:false};
    window.host.screenCapture = false;
    window.dispatchEvent(new Event('focus'));
  });
  await scope.getByText(/去向待核对 · 授权待核对/).waitFor();
  assert.match(await scope.innerText(), /录屏未授权/);
  await shot('narrow-dark');
  for (const name of ['屏幕感知', '允许操作敏感场景']) {
    await page.locator('.pi-settings-search input').fill(name);
    const result = page.locator('.pref-result').filter({ hasText:name });
    await result.getByText('已关闭', { exact:true }).waitFor();
    await result.click();
    await check(false, false);
    await page.locator('[data-pref-anchor="'+name+'"].pref-search-highlight').waitFor();
  }
  await page.evaluate(() => {
    window.host.policy = {control:'interact', foreground:true, visual:true, mail:'read'};
    window.dispatchEvent(new Event('focus'));
  });
  await page.locator('.mac-option[data-pref-anchor="当前窗口截图"]').getByText('开启', {exact:true}).waitFor();
  assert.equal(await toggle('屏幕感知').isChecked(), false);
  assert.equal(await toggle('允许操作敏感场景').isChecked(), false);
  await toggle('允许操作敏感场景').click();
  await page.locator('.mac-preferences[aria-busy=false]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.host.policy),
    {control:'interact', foreground:true, visual:true, mail:'read', allowSensitive:true});
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual(calls.filter(req => req.action === 'save').map(req => req.patch),
    [{screenPerception:true}, {allowSensitive:true}, {screenPerception:false}, {allowSensitive:false}, {},
      {screenPerception:true}, {screenPerception:false}, {allowSensitive:true}]);
  assert.ok(calls.every(req => ['save','read','halt'].includes(req.action)));
  assert.deepEqual(errors, []);
  console.log('Passed: four combinations, both pages, pause, discovery, model and OS refresh, safe retry, narrow dark layout.');
} finally {
  await browser.close();
}
