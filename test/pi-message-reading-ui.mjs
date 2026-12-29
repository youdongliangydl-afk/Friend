// Offline component regression. No Electron profile, live messages or native clipboard.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';

const bundle = await build({
  bundle: true, write: false, outdir: 'virtual', platform: 'browser', jsx: 'automatic', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import './src/pi/renderer/app.css';
    import './src/pi/renderer/app-chat.css';
    import './src/pi/renderer/ordinary-shell.css';
    import './src/pi/renderer/assistant-shell.css';
    import './src/renderer/markdown-code.css';
    import './src/pi/renderer/work-air.css';
    import './src/pi/renderer/work-studio.css';
    import './src/pi/renderer/personal-air.css';
    import { Conversation } from './src/pi/renderer/Conversation';
    import { FilePreview } from './src/pi/renderer/FilePreview';
    const root = createRoot(document.querySelector('#root'));
    const position = {current:undefined};
    window.actions = [];
    window.friendPi = {act: async payload => actions.push(payload)};
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async text => actions.push(['copy',text])}});
    window.mount = (messages, personal = false) => {
      const view = {
        session: {id:'owner',kind:personal?'assistant':'chat',workspace:'/project',status:'idle'},
        messages, pending:[], queue:[], delta:'', tools:[],
      };
      const open = (path, id, line) => {
        actions.push(['open',path,id,line]);
        createRootIfNeeded().render(<FilePreview sessionId="owner" path={path} issueLine={line}
          prefs={{wrapFiles:true}} text={Array.from({length:2500},(_,i)=>'line '+(i+1)).join('\\n')}/>);
      };
      root.render(<div className={'pi-app' + (personal?' pi-assistant-page':'')} data-workspace-mode={personal?'personal':'work'}>
        <div className={personal?'pi-manager-chat':'pi-ordinary-chat'}>
          <Conversation key={String(personal)} readingMemory={personal ? undefined : position} view={view} act={async()=>({})} personalMainChat={personal}
            onQuote={(m,text)=>actions.push(['quote',m.id,text])} onOpenFile={open} onOpenUrl={()=>{}} />
        </div>
      </div>);
    };
    let preview;
    function createRootIfNeeded() { return preview ??= createRoot(document.querySelector('#file')); }
  ` },
});
const browser = await chromium.launch({channel:'chrome',headless:true,
  args:['--disable-background-networking','--disable-sync','--disable-component-update']});
try {
  const page = await browser.newPage({offline:true, viewport:{width:1050,height:665}});
  const errors = [];
  page.on('pageerror', err => { errors.push(err.message); console.error(err.message); });
  page.setDefaultTimeout(3500);
  await page.route('http://fixture.invalid/', route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><html lang="zh-CN"><div id="root"></div><div id="file"></div></html>'}));
  await page.goto('http://fixture.invalid/');
  await page.addStyleTag({content: bundle.outputFiles.find(f => f.path.endsWith('.css')).text +
    '#root .pi-app{display:block;height:100vh}#root :is(.pi-ordinary-chat,.pi-manager-chat){display:flex;flex-direction:column;height:100%}#file{position:fixed;top:0;right:0;max-height:35vh;overflow:auto;pointer-events:none}'});
  const svg = 'data:image/svg+xml;base64,' + readFileSync('build/icon.svg').toString('base64');
  await page.addScriptTag({content:bundle.outputFiles.find(f => f.path.endsWith('.js')).text.replaceAll('./friend.svg', svg)});
  const filler = '本段用于检查阅读位置是否随排版改变。'.repeat(26);
  const snippet = 'a {\n  color: currentColor;\n  margin: 0;\n}\n';
  const report = ['## 核对记录','只引用这句话，其余文字留在原文。',filler,'## 改动依据',
    '```css src/style.css:9-12 {11}\n' + snippet + '```',filler,'## 待确认',filler,'## 小结',filler,filler].join('\n\n');
  const messages = [{id:'q',role:'user',at:1,text:'请解释这里的变更。'}, {id:'answer',role:'assistant',at:2,text:report}];
  const mount = (messages,personal=false) => page.evaluate(([m,p]) => window.mount(m,p),[messages,personal]);
  const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const panel = page.locator('.pi-chat-scroll');
  const button = name => page.getByRole('button',{name,exact:true});
  const lastAction = () => page.evaluate(() => actions.at(-1));
  const top = () => panel.evaluate(el => el.scrollTop);
  const shot = async name => {
    if (process.env.FRIEND_READING_OUTPUT) await page.screenshot({path:process.env.FRIEND_READING_OUTPUT + '/' + name + '.png'});
  };
  await mount(messages);
  await panel.waitFor();
  await panel.evaluate(el => {el.scrollTop = 0;});
  await frame();
  const assistant = page.locator('#msg-answer');
  const controls = assistant.locator('.pi-message-actions');
  await assistant.locator('h2').first().hover();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-answer .pi-message-actions')).opacity === '1');
  await page.mouse.move(1,1);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-answer .pi-message-actions')).opacity === '0');
  await controls.locator('button').first().focus();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#msg-answer .pi-message-actions')).opacity === '1');
  await page.locator('.pi-report-chapters p').first().evaluate(el => {
    const selection = getSelection();
    selection.setBaseAndExtent(el.firstChild,0,el.firstChild,6);
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  });
  const toolbar = page.getByRole('group',{name:'选中文字操作'});
  await toolbar.waitFor();
  await shot('selection');
  await toolbar.getByText('复制').click();
  assert.deepEqual(await lastAction(),['copy','只引用这句话']);
  await toolbar.getByText('引用').click();
  assert.deepEqual(await lastAction(),['quote','answer','只引用这句话']);
  await page.locator('.pi-report-chapters p').first().evaluate(el => {
    getSelection().setBaseAndExtent(el.firstChild,1,el.firstChild,6);
    el.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
  });
  await toolbar.getByRole('button',{name:'反馈'}).click();
  await page.getByLabel('反馈内容').fill('需要重新核对这里的数字。');
  await button('提交反馈').click();
  assert.deepEqual(await lastAction(),{type:'replyFeedback',id:'owner',messageId:'answer',note:'需要重新核对这里的数字。'});
  await page.getByText('已保存到本机').waitFor();
  await button('完成').click();
  await button('小结').click();
  await frame();
  const chapterFour = await top();
  assert.ok(chapterFour > 0);
  await button('改动依据').click();
  await frame();
  const heading = await assistant.locator('h2').nth(1).boundingBox();
  assert.ok(heading.y < 45 && heading.y >= 0, JSON.stringify(heading));
  await shot('chapter');
  await button('复制第 9–12 行').click();
  assert.deepEqual(await lastAction(),['copy',snippet]);
  await button('定位原文件第 11 行').focus();
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.line), '10');
  for (const n of [11,9,11]) {
    await button('定位原文件第 '+n+' 行').click();
    assert.deepEqual(await lastAction(),['open','src/style.css','answer',n]);
    const target = page.locator('#file .work-issue-line[data-n="'+n+'"]');
    await target.waitFor();
    assert.equal((await target.textContent()).trim(), 'line '+n);
  }
  await page.evaluate(() => {
    document.querySelector('#file').hidden = true;
    getSelection().removeAllRanges();
  });
  await button('小结').click();
  await frame();
  await mount(messages,true);
  await page.locator('.pi-manager-chat').waitFor();
  await mount(messages);
  await page.locator('.pi-ordinary-chat').waitFor();
  await frame();
  assert.equal(await top(),chapterFour);
  await page.setViewportSize({width:760,height:665});
  await frame();
  const reflow = await assistant.locator('h2').nth(3).boundingBox();
  assert.ok(reflow.y >= 0 && reflow.y < 45, JSON.stringify(reflow));
  await page.setViewportSize({width:1050,height:665});
  await frame();
  const before = await top();
  await mount([...messages,...[3,4].map(i => ({role:'assistant',id:'new'+i,at:i,text:'测试新回复 '+i}))]);
  const jump = page.locator('.pi-jump-latest.has-new');
  await jump.waitFor();
  assert.equal(await top(), before);
  assert.equal(await jump.innerText().then(t=>t.replace(/\s+/g,'')),'↓2');
  assert.ok((await jump.boundingBox()).x > 955);
  await jump.click();
  await button('返回上次阅读位置').click();
  await frame();
  assert.equal(await top(), before);
  assert.equal(await jump.count(),0);
  await page.setViewportSize({width:395,height:670});
  await mount(messages,true);
  await page.locator('.pi-manager-chat').waitFor();
  await panel.evaluate(el => {el.scrollTop = 0;});
  await frame();
  assert.equal(await panel.evaluate(el => el.scrollWidth === el.clientWidth), true);
  assert.equal(await page.getByRole('button',{name:/定位原文件/}).count(),0);
  await shot('narrow');
  await button('收起目录').click();
  assert.equal(await button('改动依据').count(),0);
  await button('展开目录').click();
  assert.equal(await button('改动依据').count(),1);
  assert.deepEqual(errors,[]);
  console.log('PASS offline chat interactions', browser.version());
} finally {
  await browser.close();
}
