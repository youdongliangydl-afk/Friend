import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// Exercise the production controls with isolated snapshots and a read-only fixture bridge.
// The host, real user profile, project files, terminal and schedule clock are never started.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('Work search, find, schedules and terminal overview keep their targets and keyboard behavior', async t => {
  const fixture = await build({
    write: false, bundle: true, outdir: 'output', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'settings-fixture',
      setup(b) {
        b.onResolve({ filter: /^\.\/SettingsPanel$/ }, () => ({ path: 'settings', namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: 'export const sections=[], searchableFields=[], shortcutFields=()=>[];',
        }));
      },
    }],
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import './app.css';
      import { GlobalSearch } from './GlobalSearch';
      import { WorkVisits } from './work-search';
      import { WorkNavigationActions } from './WorkNavigationActions';
      import { ScheduleDirectory } from './ScheduleDirectory';
      import { ConversationFinder } from './ConversationFinder';
      import { WorkTerminals } from './WorkTerminals';
      import { setTerminalLayout, terminalOwnerKey } from './work-terminal-layout';
      const visits = new WorkVisits();
      visits.remember('chat:2');
      visits.remember('chat:0');
      const listeners = new Set();
      window.friendPi = {
        terminal: async (id, op) => {
          if (op === 'start' || op === 'close') document.body.dataset.calls =
            (document.body.dataset.calls || '') + op + id + ',';
        },
        terminalEvent: listener => { listeners.add(listener); return () => listeners.delete(listener) },
        searchMessages:async () => ({hits:[],skipped:0}),
        list:async (id,dir) => dir ? ['资料/配置表.docx'] : ['资料/']
      };
      const sessions = ['核对流程','周报','定时小结','已暂停的会话','可供选择'].map((title,i) =>
        ({id:String(i),title,kind:'chat',workspace:'/test/project',updated:i,archived:false}));
      const schedules = sessions.slice(0,4).map(({id},i) => ({
        sessionId:id,config:{rule:{kind:'daily',time:'10:00'}}, description:'每天 10:00',
        enabled:i!==3, paused:i===3, next:(4-i)*86400000, missedCount:i===1?1:0, runs:[],
      }));
      const terminalTasks = sessions.slice(0,2).map(({id,title},i) => ({
        sessionId:id,sessionTitle:title,messageId:'m'+id,state:i?'approval':'running',
        startedAt:Date.now(),command:'echo sample',timeoutMs:30000,cwd:'project'
      }));
      const messages = Array.from({length:45}, (_,i) => ({id:String(i),role:'user',text:'检查第'+i+'项',at:i}));
      function Terminals() {
        const [slot,setSlot] = useState(null);
        const [index,change] = useState(0);
        const [valid,allow] = useState(true);
        const current = sessions[index];
        const [layouts, setLayouts] = useState(() => setTerminalLayout(new Map(), sessions[0], { visibility:'open' }));
        const open = (index) => {
          change(index);
          setLayouts(previous => setTerminalLayout(previous, sessions[index], { visibility:'open' }));
        };
        return <div style={{width:650}}>
          <button onClick={()=>open(0)}>会话甲</button>
          <button onClick={()=>open(1)}>会话乙</button>
          <button onClick={()=>allow(false)}>归档甲</button>
          <button onClick={()=>listeners.forEach(fn=>fn('0','data','local-only'))}>甲输出</button>
          <WorkTerminals sessions={valid?sessions:sessions.slice(1)} layouts={layouts}
            slot={slot} current={current} hidden={false} shortcut="" codeFont="system" codeSize={13}
            onHide={()=>{}} onClose={()=>{}}/>
          <div ref={setSlot} key={current.id} data-terminal-owner={terminalOwnerKey(current)} className="pi-work-terminal-slot"/>
        </div>
      }
      function App() {
        const [page,setPage] = useState('search');
        const [log,setLog] = useState('');
        const [items,change] = useState(schedules);
        const snapshot = { sessions,tasks:[],chatSchedules:items,terminalTasks,settings:{profiles:[]} };
        const close = () => setPage('');
        const choose = item => { setLog(JSON.stringify(item)); close() };
        if (page==='terminals') return <Terminals/>;
        return <>
          <button style={{position:'fixed',right:0,bottom:0}} onClick={()=>setPage('terminals')}>交互终端测试</button>
          {page==='search' && <GlobalSearch snapshot={snapshot} mode="work" start="all" visits={visits}
             onClose={close} onPick={choose} current={sessions[0]}/>}
          {page==='schedule' && <ScheduleDirectory snapshot={snapshot} act={async a => {
            setLog(a.op+':'+a.id);
            change(items.map(item => item.sessionId!==a.id ? item :
              {...item,paused:a.op==='pause',enabled:a.op==='resume'}));
          }} onClose={close} onOpen={choose} onNew={close}/>}
          <div data-workspace-mode="work" className="pi-app">
            <aside className="pi-sidebar" style={{width:204,paddingTop:90}}>
              <WorkNavigationActions snapshot={snapshot} selectedId="0" onSelect={choose}
                onSearch={()=>setPage('search')} onSchedules={()=>setPage('schedule')}
                onNew={()=>setPage('find')} hint={s=>s}/>
            </aside>
            <div className="pi-main-layout" style={{display:'flex',width:380}}>
              <div className="pi-chat-area" style={{width:380}}>
                {page==='find' && <ConversationFinder view={{session:sessions[0],messages}} onClose={close}
                   onRevealChat={()=>{}} onProjectMatch={()=>{}}/>}
                <div className="pi-scroll-shell"><div className="pi-chat-scroll" style={{overflow:'auto',height:180}}>
                  {messages.map(m=><div key={m.id} data-message-id={m.id}>
                    <div className="pi-message-body"><div className="pi-user-text">{m.text}</div></div>
                  </div>)}
                </div></div>
              </div>
            </div>
            <output>{log}</output>
          </div>
        </>;
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, viewport: { width: 760, height: 540 } });
  const errors: string[] = [];
  page.on('pageerror', error => { errors.push(error.message); });
  page.setDefaultTimeout(3500);
  await page.setContent('<div id="root"></div>');
  for (const asset of fixture.outputFiles) {
    if (asset.path.endsWith('.css')) await page.addStyleTag({ content: asset.text });
    else await page.addScriptTag({ content: asset.text });
  }
  const shot = async (name: string) => {
    if (process.env.FRIEND_STYLE_OUTPUT)
      await page.screenshot({ path: process.env.FRIEND_STYLE_OUTPUT + '/' + name + '.png' });
  };
  const query = page.locator('.pg-query input');
  await query.waitFor();
  assert.deepEqual(await page.locator('.pg-item .pg-content > span').allTextContents(), ['核对流程','定时小结']);
  assert.equal(await page.locator('.pg-group').innerText(), '最近访问');
  await shot('recent');
  await query.fill('配置表');
  await page.getByRole('tab', { name: '文件' }).click();
  await page.getByRole('option', { name: /配置表/ }).waitFor();
  await shot('files');
  await query.press('Enter');
  await page.getByText(/"type":"file"/).waitFor();
  assert.match(await page.locator('output').textContent() ?? '', /资料\/配置表.docx/);
  await page.locator('.work-find').click();
  await query.fill('定时');
  await page.getByRole('tab', { name: '命令' }).click();
  assert.equal(await page.getByRole('option').count(), 1);
  await query.press('Enter');
  await page.getByText(/"id":"schedule"/).waitFor();
  await page.locator('.work-navigation-tools > button').nth(2).click();
  const titles = page.locator('.pi-schedule-directory-row strong');
  await titles.first().waitFor();
  assert.deepEqual(await titles.allInnerTexts(), ['周报', '定时小结', '核对流程']);
  await shot('schedules');
  await page.getByRole('switch', { name: '定时小结' }).click();
  await page.getByText('pause:2').waitFor();
  assert.equal(await page.getByRole('switch', { name: '定时小结' }).getAttribute('aria-checked'), 'false');
  await page.getByRole('switch', { name: '定时小结' }).click();
  await page.getByText('resume:2').waitFor();
  await page.getByRole('button', { name: '新建定时' }).click();
  assert.deepEqual(await titles.allInnerTexts(), ['可供选择']);
  await titles.click();
  await page.locator('output').getByText('"4"').waitFor();
  const trigger = page.locator('.pi-terminal-overview-trigger');
  const dot = await trigger.locator('[data-running]').boundingBox();
  assert.ok(dot && dot.width === 6 && dot.height === 6);
  await trigger.click();
  const pop = page.getByRole('dialog', { name: '终端任务' });
  const a = await trigger.boundingBox(), b = await pop.boundingBox();
  assert.ok(a && b && b.width <= 350 && Math.abs(b.y - (a.y + a.height + 8)) <= 1);
  await shot('terminal');
  await pop.locator('[data-terminal-session="1"]').click();
  await page.locator('output').getByText('"1"').waitFor();
  await page.locator('.pi-new-chat').click();
  const local = page.locator('.pi-finder-top input');
  await local.fill('检查');
  await page.locator('.pi-finder-count').getByText('1 / 45', { exact: true }).waitFor();
  await local.press('Enter');
  await page.locator('.pi-finder-count').getByText('2 / 45', { exact: true }).waitFor();
  await local.press('Shift+Enter');
  await local.press('Shift+Enter');
  await page.locator('.pi-finder-count').getByText('45 / 45', { exact: true }).waitFor();
  await shot('finder');
  const view = page.locator('.pi-chat-scroll');
  const top = await view.evaluate(node => node.scrollTop);
  assert.ok(top > 0);
  await local.press('Escape');
  await local.waitFor({ state: 'detached' });
  assert.equal(await view.evaluate(node => node.scrollTop), top);
  await page.getByRole('button', { name: '交互终端测试' }).click();
  const calls = () => page.locator('body').getAttribute('data-calls');
  await page.locator('[data-terminal-owner]').locator('.pi-terminal[data-state=ready]').waitFor();
  await page.getByRole('button', { name: '会话乙' }).click();
  await page.locator('[data-terminal-owner]').locator('.pi-terminal[data-state=ready]').waitFor();
  await page.getByRole('button', { name: '甲输出' }).click();
  assert.equal(await page.getByText('local-only').count(), 0);
  await page.getByRole('button', { name: '会话甲' }).click();
  await page.locator('[data-terminal-owner]').locator('.xterm-rows').getByText('local-only').first().waitFor();
  assert.equal(await calls(), 'start0,start1,');
  await page.getByRole('button', { name: '会话乙' }).click();
  await page.getByRole('button', { name: '归档甲' }).click();
  await page.locator('body[data-calls="start0,start1,close0,"]').waitFor();
  assert.deepEqual(errors, []);
});
