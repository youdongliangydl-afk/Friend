import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import {
  claimTerminalLaunch, pruneTerminalLayouts, readTerminalExit, setTerminalLayout, terminalLayout,
  type TerminalLayouts,
} from '../src/pi/renderer/work-terminal-layout';

const alpha = { id: 'a', workspace: '/synthetic/alpha' };
const beta = { id: 'b', workspace: '/synthetic/beta' };

test('terminal layout keeps independent placement, bounds and dimensions per conversation and directory', () => {
  let layouts: TerminalLayouts = new Map();
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'open', placement: 'right', rightWidth: 61 });
  layouts = setTerminalLayout(layouts, beta, { visibility: 'open', bottomHeight: 800 });
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'hidden' });
  assert.equal(terminalLayout(layouts, alpha).rightWidth, 61);
  assert.equal(terminalLayout(layouts, alpha).placement, 'right');
  assert.equal(terminalLayout(layouts, alpha).visibility, 'hidden');
  assert.equal(terminalLayout(layouts, alpha).bottomHeight, 235);
  assert.equal(terminalLayout(layouts, beta).visibility, 'open');
  assert.equal(terminalLayout(layouts, beta).bottomHeight, 480);
  const moved = { ...beta, workspace: '/synthetic/worktree' };
  assert.equal(terminalLayout(layouts, moved).visibility, 'closed');
  assert.equal(pruneTerminalLayouts(layouts, [alpha, moved]).size, 1);
});

test('restoring a hidden layout does not grant a new shell start; an explicit reopen after closing does', () => {
  let layouts = setTerminalLayout(new Map(), alpha, { visibility: 'open' });
  const launch = terminalLayout(layouts, alpha).launch;
  assert.equal(claimTerminalLaunch(launch), true);
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'hidden', placement: 'right', rightWidth: 58 });
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'open' });
  assert.equal(terminalLayout(layouts, alpha).launch, launch);
  assert.equal(claimTerminalLaunch(terminalLayout(layouts, alpha).launch), false);
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'closed' });
  layouts = setTerminalLayout(layouts, alpha, { visibility: 'open' });
  assert.equal(terminalLayout(layouts, alpha).rightWidth, 58);
  assert.equal(claimTerminalLaunch(terminalLayout(layouts, alpha).launch), true);
});

test('only a numeric or explicitly closed exit event confirms that the terminal ended', () => {
  assert.deepEqual(readTerminalExit('0'), { state: 'exited', detail: '退出码 0' });
  assert.deepEqual(readTerminalExit('137'), { state: 'exited', detail: '退出码 137' });
  assert.deepEqual(readTerminalExit('已关闭'), { state: 'exited', detail: '' });
  assert.deepEqual(readTerminalExit('终端关闭失败，请重试关闭'), { state: 'error', detail: '进程状态未知' });
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('same xterm and output on return, chat focus retained, explicit restart has no command replay', {
  skip: !executablePath,
}, async t => {
  const fixture = await build({
    bundle: true, write: false, outdir: 'output', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import './app.css';
      import './studio-home.css';
      import './terminal-tasks-overview.css';
      import { WorkTerminals } from './WorkTerminals';
      import { setTerminalLayout, terminalLayout, terminalOwnerKey } from './work-terminal-layout';

      const sessions = ${JSON.stringify([alpha, beta])}.map(session => ({...session, kind:'chat'}));
      const listeners = new Set();
      window.calls = [];
      window.emit = (...args) => listeners.forEach(listener => listener(...args));
      window.friendPi = {
        terminal: async (id, op, data) => {
          window.calls.push({id, op, ...(data !== undefined && { data })});
          if (op === 'close') window.emit(id,'exit','已关闭');
        },
        terminalEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      };
      function Fixture() {
        const [current, select] = useState(sessions[0]);
        const [slot, setSlot] = useState(null);
        const [layouts, setLayouts] = useState(new Map());
        const [focusRequest, focusTerminal] = useState();
        const [mounted, mount] = useState(true);
        const layout = terminalLayout(layouts, current);
        const change = next => setLayouts(previous => setTerminalLayout(previous, current, next));
        const hide = () => change({visibility:'hidden'});
        const choose = owner => {
          focusTerminal(undefined);
          select(owner);
          document.querySelector('textarea').focus();
        };
        const key = terminalOwnerKey(current);
        const position = layout.placement;
        const port = layout.visibility === 'closed' ? null : <div ref={setSlot} key={key + position}
          data-terminal-owner={key} className={position === 'right' ? 'pi-work-terminal-slot' : 'wc-bottom-terminal'} />;
        return <div style={{ padding:12, height:'95vh', display:'flex', flexDirection:'column' }}>
          <nav style={{display:'flex', gap:8}}>
            <button onClick={()=>choose(sessions[0])}>手机报名页</button>
            <button onClick={()=>choose(sessions[1])}>数据导出</button>
            <button onClick={() => { change({visibility:'open'}); focusTerminal({}); }}>打开终端</button>
            <button onClick={()=>mount(!mounted)}>模拟重挂载</button>
            <button onClick={()=>change({rightWidth:61})}>右侧宽度 61%</button>
          </nav>
          <div style={{ display:'flex', flex:1, minHeight:0, background:'#fafafa', paddingTop:16 }}>
            <div style={{ flex:1, minWidth:0, display:'flex', flexDirection:'column' }}>
              <h2 style={{margin:0}}>{current.id==='a'?'手机报名页':'数据导出'}</h2>
              <p style={{flex:1}}>开发服务器正在运行。</p>
              <textarea aria-label="输入消息" style={{resize:'none'}}/>
              {position === 'bottom' && port}
            </div>
            {position === 'right' && layout.visibility === 'open' &&
              <aside style={{display:'flex', flexDirection:'column', width:(layout.rightWidth ?? 50) + '%'}}>{port}</aside>}
          </div>
          {mounted && <WorkTerminals sessions={sessions} layouts={layouts} current={current} slot={slot}
            focusRequest={focusRequest} hidden={layout.visibility!=='open'} shortcut=""
            onHide={hide} onMove={()=>change({placement:position==='bottom'?'right':'bottom'})}
            onClose={owner=>setLayouts(previous=>setTerminalLayout(previous, owner, {visibility:'closed'}))}
            onResizeBottom={bottomHeight=>change({bottomHeight})} codeFont="system" codeSize={13}/>}
        </div>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 900, height: 700 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.setContent('<div id="root"></div>');
  for (const asset of fixture.outputFiles) {
    if (asset.path.endsWith('.css')) await page.addStyleTag({ content: asset.text });
    else await page.addScriptTag({ content: asset.text });
  }
  const shot = async (name: string) => {
    if (process.env.FRIEND_STYLE_OUTPUT)
      await page.screenshot({ path: process.env.FRIEND_STYLE_OUTPUT + '/W08-10-' + name + '.png' });
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const terminal = page.getByRole('region', { name: '会话终端' });
  const chat = page.getByRole('textbox', { name: '输入消息' });
  const state = terminal.getByRole('status');
  const operations = () => page.evaluate(() => (window as any).calls.filter((call: any) => call.op !== 'resize'));

  await button('打开终端').click();
  await terminal.and(page.locator('[data-state=ready]')).waitFor();
  await page.waitForFunction(() => !!document.activeElement?.closest('.xterm'));
  assert.equal(await state.count(), 0);
  assert.equal(await terminal.getByRole('button', { name: '关闭终端' }).count(), 0);
  await page.keyboard.type('x');
  const xterm = await terminal.locator('.xterm').elementHandle();
  const defaultHeight = (await terminal.boundingBox())!.height;
  await terminal.getByRole('separator').press('ArrowUp');
  const height = (await terminal.boundingBox())!.height;
  assert.equal(height, defaultHeight + 24);
  await terminal.getByRole('button', { name: '右侧显示' }).click();
  await button('右侧宽度 61%').click();
  const width = (await terminal.boundingBox())!.width;

  await button('数据导出').click();
  await terminal.waitFor({ state: 'detached' });
  await page.evaluate(() => (window as any).emit('a', 'data', 'dev server ready\r\n'));
  await button('手机报名页').click();
  await terminal.and(page.locator('[data-state=ready]')).waitFor();
  await terminal.locator('.xterm-rows').getByText('dev server ready').waitFor();
  assert.equal((await terminal.boundingBox())!.width, width);
  assert.equal(await xterm!.evaluate(node => node.isConnected), true);
  assert.equal(await chat.evaluate(node => document.activeElement === node), true);
  await page.keyboard.type('继续检查');
  assert.equal(await chat.inputValue(), '继续检查');
  await shot('right-return');
  await terminal.getByRole('button', { name: '底部显示' }).click();
  assert.equal((await terminal.boundingBox())!.height, height);
  await terminal.getByRole('button', { name: '隐藏终端' }).click();
  await button('数据导出').click();
  await button('手机报名页').click();
  await terminal.waitFor({ state: 'hidden' });

  await button('打开终端').click();
  await page.evaluate(() => (window as any).emit('a', 'exit', '0'));
  await button('数据导出').click();
  await button('手机报名页').click();
  await state.getByText('已退出 · 退出码 0').waitFor();
  assert.deepEqual(await operations(), [{ id: 'a', op: 'start' }, { id: 'a', op: 'write', data: 'x' }]);
  await shot('exited');
  await terminal.getByRole('button', { name: '重新启动' }).click();
  await terminal.and(page.locator('[data-state=ready]')).waitFor();
  await page.evaluate(() => (window as any).emit('a', 'exit', '终端关闭失败，请重试关闭'));
  await state.getByText('连接失败').waitFor();
  await terminal.getByRole('alert').getByText('进程状态未知').waitFor();
  await shot('connection-unknown');
  await page.setViewportSize({ width: 510, height: 520 });
  const buttonsFit = await terminal.locator('.pi-terminal-header').evaluate(header => header.scrollWidth <= header.clientWidth);
  assert.equal(buttonsFit, true);
  await terminal.getByRole('button', { name: '重新启动' }).click();
  await terminal.getByRole('button', { name: '取消' }).click();
  assert.deepEqual(await operations(), [
    { id: 'a', op: 'start' }, { id: 'a', op: 'write', data: 'x' }, { id: 'a', op: 'start' },
  ]);
  await button('模拟重挂载').click();
  await terminal.waitFor({ state: 'detached' });
  await button('模拟重挂载').click();
  await state.getByText('连接失败').waitFor();
  assert.equal((await operations()).filter((call: { op: string }) => call.op === 'start').length, 2);
  assert.deepEqual(errors, []);
});
