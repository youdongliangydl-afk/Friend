import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

// Exercise the production settings window with synthetic state only. No Electron or OS registration.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('Settings search, scoped roles, MCP paths and shortcut review in the local renderer', async () => {
  const contents = `
    import './app.css';
    import './ordinary-shell.css';
    import './appearance-palettes.css';
    import React,{useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {SettingsPanel} from './SettingsPanel';
    import {saveAgentProfile} from '../agent-profiles';
    window.friendPi = {loginItem:async()=>'unsupported', captureInfo:async()=>({copy:false,bytes:0,removableBytes:0})};
    window.actions = [];
    function Test() {
       const [settings,setSettings]=useState({
         permission:'allPermissions',defaultMode:'steer',profiles:[{id:'environment',model:'Fixture',active:true,locked:false,baseUrl:''}],webProvider:'duckduckgo',webConfigured:false,
         desktop:{nextSentence:true,nextStepCard:true,keepAlive:true}
       });
       const [view,setView]=useState({owner:'owner',prefs:{shortcut:'Alt+Space'}});
       return <><SettingsPanel
         settings={settings} sessions={[]} roleProjects={['/first/work','/second/work','/personal/project']}
         companionAvailable={true}
         companion={{view,run:async(command)=>{window.actions.push(command);const next={...view,prefs:{...view.prefs,...command.patch}};setView(next);return next;},onChat:()=>{}}}
         act={async action=>{
           window.actions.push(action);
           if(action.type==='settings' && action.patch.permission && window.failNextPermission){
             window.failNextPermission=false;
             throw new Error('无法保存 Friend 偏好设置');
           }
           if(action.type==='settings')setSettings({...settings,...action.patch,desktop:{...settings.desktop,...action.patch.desktop}});
           if(action.type==='agentProfile')setSettings({...settings,agents:saveAgentProfile(settings,action.agent)});
           return {};
         }}
         onClose={()=>{}} onStartAgent={()=>{}} onOpenSession={()=>{}} onOpenPersonal={()=>{}} onOpenCapabilitySession={()=>{}}
       /><div className="pi-app" inert>Friend</div></>
    }
    createRoot(document.getElementById('root')).render(<Test/>)
  `;
  const { outputFiles } = buildSync({
    stdin: { contents, loader: 'tsx', resolveDir: resolve('src/pi/renderer') },
    define: { 'process.env.NODE_ENV': '"production"', __FRIEND_VERSION__: '"test"', __PI_VERSION__: '"test"' },
    loader: { '.svg': 'dataurl' }, bundle: true, write: false, outdir: 'in-memory', jsx: 'automatic', platform: 'browser',
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: {width: 1280, height: 800} });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => route.abort());
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith('.css'))!.text });
    await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith('.js'))!.text });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const search = page.getByRole('combobox', { name: '搜索设置' });
    const count = async () => Number(await page.evaluate('window.actions.length'));
    const checkLayout = async () => {
      const element = page.locator('main .pref-scroll:visible');
      await element.waitFor();
      assert.equal(await element.evaluate(el => el.scrollWidth - el.clientWidth), 0);
    };

    await search.fill('建议');
    await checkLayout();
    assert.equal(await page.getByRole('switch').count(), 2);
    for (const name of ['下一句建议', '下一步建议卡片']) {
      await page.getByRole('switch', { name, exact: true }).click();
    }
    assert.equal(await count(), 2);
    await button('协作角色').click();
    await checkLayout();
    await button('Explore').click();
    await page.getByRole('combobox', { name: '适用项目' }).selectOption('/first/work');
    await button('保存角色').click();
    assert.match(await page.locator('.pref-agent-select').first().innerText(), /\/first\/work/);
    await page.getByRole('switch', { name: '探索' }).click();
    assert.equal(await page.evaluate('window.actions.at(-1).agent.disabled'), true);

    await button('MCP 工具').click();
    await checkLayout();
    assert.equal(await page.locator('.pi-settings-section[aria-label="MCP"] .pi-settings-section-heading').count(), 0);
    for (const [title, method] of [['本机服务', 'stdio'], ['远程服务', 'http']]) {
      await page.getByRole('button', { name: new RegExp(title) }).click();
      assert.equal(await page.getByRole('combobox', { name: '连接方式' }).inputValue(), method);
      await button('取消').click();
    }
    assert.equal(await count(), 4);
    await button('快捷键').click();
    await button('录入唤起悬浮窗快捷键').click();
    await page.keyboard.press('Meta+k');
    await page.getByRole('alert').filter({ hasText: 'Work 全局搜索' }).waitFor();
    await checkLayout();
    assert.equal(await count(), 4);
    await button('重新录入').click();
    await page.keyboard.press('Meta+Shift+l');
    await button('保存').click();
    assert.equal(await page.evaluate('window.actions.at(-1).patch.shortcut'), 'Shift+Command+L');
    await page.locator('#shortcut-newTask kbd').click();
    await page.keyboard.press('Meta+Shift+l');
    await page.getByRole('alert').filter({ hasText: '唤起悬浮窗' }).waitFor();
    await button('重新录入').click();
    await page.keyboard.press('Meta+Shift+u');
    assert.equal(await count(), 5);
    await button('保存快捷键').click();
    assert.deepEqual(await page.evaluate('window.actions.at(-1).patch.desktop.shortcuts.newTask'), ['Mod+Shift+KeyU']);

    await search.fill('会话内查找');
    await page.getByRole('option', { name: '会话内查找', exact: true }).click();
    await page.locator('main [data-pref-anchor="在当前会话中查找"].pref-search-highlight').waitFor();
    await page.locator('#shortcut-leftPanel kbd').click();
    await page.keyboard.press('Meta+k');
    await page.getByRole('alert').filter({ hasText: 'Work 全局搜索' }).waitFor();
    await page.keyboard.press('Escape');
    await button('录入唤起悬浮窗快捷键').click();
    await page.keyboard.press('Control+b');
    await page.getByRole('alert').filter({ hasText: '展开或收起侧栏' }).waitFor();
    await button('取消').click();
    assert.equal(await count(), 6);

    await search.fill('本机服务');
    await page.keyboard.press('Enter');
    await page.getByRole('combobox', { name: '连接方式' }).waitFor();
    for (const viewport of [{ width: 900, height: 680 }, { width: 1440, height: 900 }]) {
      await page.setViewportSize(viewport);
      for (const nav of ['对话与输入', 'MCP 工具', '协作角色', '快捷键']) {
        await button(nav).click();
        await checkLayout();
      }
    }
    await search.fill('自动执行');
    await page.getByRole('option', { name: '新会话默认权限', exact: true }).click();
    const permission = page.getByRole('combobox', { name: '新会话默认权限' });
    assert.deepEqual(await permission.locator('option').allTextContents(), ['自动执行', '智能审批', '逐项审批']);
    assert.equal(await permission.inputValue(), 'allPermissions');
    for (const width of [900, 1440]) {
      await page.setViewportSize({ width, height: 680 });
      await checkLayout();
      assert.equal(await permission.isVisible(), true);
    }
    await permission.selectOption('ask');
    assert.equal(await page.evaluate('window.actions.at(-1).patch.permission'), 'ask');
    assert.equal(await permission.inputValue(), 'ask');
    await page.evaluate('window.failNextPermission = true');
    await permission.selectOption('auto');
    await page.getByRole('alert').filter({ hasText: '无法保存 Friend 偏好设置' }).waitFor();
    assert.equal(await permission.inputValue(), 'ask');
    await permission.selectOption('auto');
    assert.equal(await permission.inputValue(), 'auto');
    assert.equal(await page.getByRole('alert').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
