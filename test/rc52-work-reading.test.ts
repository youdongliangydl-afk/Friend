import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { chromium } from 'playwright-core';

// Mount the production React component and hook with only synthetic, read-only
// IPC. No desktop build, user profile, server or application window is involved.
function fixtureScript() {
  const library = (path: string) => readFileSync('node_modules/' + path, 'utf8');
  const source = (path: string) => transformSync(readFileSync('src/' + path, 'utf8'), {
    format:'cjs', loader:'tsx', jsx:'automatic', target:'es2023',
  }).code;
  const modules: Record<string,string> = {
    react: library('react/cjs/react.production.js'),
    'react/jsx-runtime': library('react/cjs/react-jsx-runtime.production.js'),
    'react-dom': library('react-dom/cjs/react-dom.production.js'),
    scheduler: library('scheduler/cjs/scheduler.production.js'),
    'react-dom/client': library('react-dom/cjs/react-dom-client.production.js'),
    '../../renderer/Icons': source('renderer/Icons.tsx'),
    './assistant-desk': '', // Personal search is not involved in reading Work.
    './personal-matter-view': source('pi/renderer/personal-matter-view.ts'),
    './shortcuts': source('pi/shortcuts.ts'),
    './model-proxy-url': source('pi/model-proxy-url.ts'),
    '../preferences': source('pi/preferences.ts'),
    './assistant-work-model': source('pi/renderer/assistant-work-model.ts'),
    './use-assistant-work': source('pi/renderer/use-assistant-work.ts'),
    './AssistantWorkProject': source('pi/renderer/AssistantWorkProject.tsx'),
  };
  const js = Object.entries(modules).map(([name,body]) =>
    'modules[' + JSON.stringify(name) + '] = (module, exports, require) => {\n' + body + '\n};').join('\n');
  return `
    const modules = {}, loaded = {};
    ${js}
    function require(name) {
      if (!loaded[name]) {
        const m = loaded[name] = { exports: {} };
        modules[name](m,m.exports,require);
      }
      return loaded[name].exports;
    }
    const React = require('react'), {createRoot} = require('react-dom/client');
    const {AssistantWorkProject,useAssistantWork} = require('./AssistantWorkProject');
    const root = createRoot(document.querySelector('#root'));
    const doc = {path:'records.csv',version:'v1',role:'source'};
    const execution = {taskId:'t',sessionId:'s',title:'本次核对',updated:3,
      statusLabel:'已完成',runs:[],files:[doc]};
    const item = {id:'m',title:'活动',updated:4,statusLabel:'已完成',executionCount:1,executions:[execution]};
    const messages = Array.from({length:35},(_,i)=>({id:'m'+i,role:'assistant',at:i+1,text:'记录 '+i}));
    const rows = Array.from({length:182},(_,i)=>({row:i+1,cells:['原表第'+(i+1)+'行',...Array.from({length:24},(_,j)=>String(j))]}));
    let update=1;
    window.checks=0;
    window.allowed=true;
    window.friendPi = {
      async assistantWork(q) {
        if(q.op==='list') {
          if(window.hold) await new Promise(ok=>window.release=ok);
          return structuredClone({ownerId:'a',projectId:'p',items:window.allowed?[item]:[]});
        }
        if(!window.allowed) throw Error('denied');
        if(q.op==='detail') return structuredClone({item,executions:item.executions});
        if(q.op==='thread') return {sessionId:'s',title:execution.title,messages,truncated:false};
        if(q.op==='savedFile') {
          window.checks++;
          if(q.version!==doc.version||window.denyFile) throw Error('denied');
          return {sessionId:'s',path:doc.path,version:doc.version,kind:'text',text:'',rows,truncated:false};
        }
        throw Error('write is not available');
      }
    };
    function App({snapshot}) {
      const c=useAssistantWork(snapshot);
      React.useEffect(()=>{ if(c.index && !c.target) c.open(); },[c.index]);
      return React.createElement(AssistantWorkProject,{controller:c,onSearch:()=>{}});
    }
    window.advance = (version) => {
      if(version) doc.version=version;
      root.render(React.createElement(App,{snapshot:{assistantId:'a',settings:{},
        sessions:[{id:'a',kind:'assistant'}],tasks:[{id:'other',updated:++update}],matters:[]}}));
    };
    window.advance();
  `;
}

const executablePath = process.env.FRIEND_STYLE_BROWSER;
if (executablePath) test('unrelated Work updates preserve the original file and reading position only after renewed authorization',
  async () => {
    const browser = await chromium.launch({executablePath,headless:true,
      args:['--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
      const page = await browser.newPage({offline:true, serviceWorkers:'block', viewport:{width:1140,height:680}});
      page.setDefaultTimeout(2400);
      const errors:string[] = [];
      page.on('pageerror',e => errors.push(e.message));
      const css=readFileSync('src/pi/renderer/assistant-work-project.css','utf8');
      await page.setContent('<style>*{box-sizing:border-box}body{margin:0}.pi-content{height:100vh;display:flex;flex-direction:column}.pi-titlebar{display:flex}' + css + '</style><div id="root"></div>');
      await page.addScriptTag({content:fixtureScript()});
      assert.deepEqual(errors, []);
      await page.locator('[data-work-item]').click();
      const thread=page.locator('.pi-assistant-work-thread');
      const file=page.locator('[data-work-file="source"]');
      const table=page.locator('.pi-assistant-work-table');
      const dialog=page.locator('.pi-assistant-work-preview');
      const rows=page.locator('.pi-assistant-work-table tr');
      const frame=()=>page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      const read=async()=>[await thread.evaluate(e=>e.scrollTop),await table.evaluate(e=>e.scrollTop),await table.evaluate(e=>e.scrollLeft),await rows.count()];
      await thread.evaluate(e=>e.scrollTop=535);
      await file.click();
      await page.getByText('显示更多行').click();
      await table.evaluate(e=>{e.scrollTop=4400;e.scrollLeft=165;});
      await frame();
      const before=await read();
      assert.equal(before[3],182);
      assert(before[0]>0 && before[1]>0 && before[2]>0, JSON.stringify(before));
      await page.evaluate('window.hold=true;window.advance()');
      await page.waitForFunction('!!window.release');
      assert.equal(await rows.count(),0,'stale contents must not remain visible');
      assert.equal(await thread.count(),0);
      await page.evaluate('window.hold=false;window.release()');
      await file.waitFor();
      await frame();
      assert.equal(await dialog.count(),1,'a live read-only preview must survive a progress-only refresh');
      await table.waitFor();
      assert.deepEqual(await read(),before);
      await page.evaluate('window.dispatchEvent(new Event("focus"))');
      await page.waitForFunction('window.checks===3');
      await table.waitFor();
      assert.deepEqual(await read(),before);
      await page.evaluate('window.advance("v2")');
      await file.waitFor();
      await frame();
      assert.equal(await dialog.count(),0,'do not replace the selected version with a newer namesake');
      await file.click();
      await table.waitFor();
      await page.evaluate('window.allowed=false;window.advance()');
      await page.getByText('暂时无法查看这件事').waitFor();
      assert.equal(await dialog.count(),0);
      assert.equal(await thread.count(),0);
      await page.evaluate('window.allowed=true;window.advance()');
      await file.waitFor();
      assert.equal(await dialog.count(),0,'an expired selection must not silently reopen after regrant');
      assert.equal(await thread.evaluate(e=>e.scrollTop),0);
      await file.click();
      await table.waitFor();
      await page.getByRole('button',{name:'关闭预览'}).click();
      await page.evaluate('window.advance()');
      await file.waitFor();
      await frame();
      assert.equal(await dialog.count(),0,'an explicit close persists');
      await file.click();
      await table.waitFor();
      await page.evaluate('window.denyFile=true;window.advance()');
      await page.getByText('暂时无法查看这个版本').waitFor();
      assert.equal(await dialog.count(),0,'file-only denial must clear the old preview');
      assert.equal(await thread.count(),1,'an authorized conversation remains readable');
      await page.evaluate('window.denyFile=false;window.advance()');
      await file.waitFor();
      await frame();
      assert.equal(await dialog.count(),0,'a rejected version does not reopen on subsequent refresh');
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
