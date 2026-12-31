import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { conversationSubmission, insertConversation, retainConversationTags } from '../src/pi/renderer/conversation-draft';
import { conversationEditor } from '../src/pi/renderer/conversation-editor';

test('Personal edits only preserve unchanged reference ranges, even next to identical ordinary text', () => {
  const owner = 'inline';
  const source = { id: 'a', title: '报名', version: '1', project: '读书会', updated: 1 };
  const first = insertConversation(owner, '报名', 2, 2, { source, origin: 'mention' }, true);
  const second = insertConversation(owner, first.value, 0, 0, { source: {...source, id:'b'}, origin:'link' }, true);
  const projection = conversationEditor(owner, second.value, true);
  assert.equal(projection.text, '报名 · 2报名报名');
  assert.equal(projection.write('报名' + projection.text, 2), '报名' + second.value);
  assert.equal(projection.write(projection.text + '报名', projection.text.length + 2), second.value + '报名');
  assert.equal(projection.write('报名 · 2报名', 6), '@〔报名 · 2〕@〔报名〕');
  assert.equal(projection.write('报名 · 2报名', 8), '@〔报名 · 2〕报名');
  assert.equal(projection.write('报名 · 2报名报改名', 10), '@〔报名 · 2〕报名报改名');
  const plain = projection.text + '请核对';
  assert.equal(projection.write(plain, plain.length, plain), plain);
  const sent = conversationSubmission(owner, second.value);
  assert.equal(sent.text, '〔会话1〕报名〔会话2〕');
  assert.deepEqual(sent.conversationRefs?.map(ref => ref.id), ['b', 'a']);
  assert.equal(conversationEditor(owner, second.value, false).text, second.value);
  retainConversationTags(owner, '');
  assert.throws(() => conversationSubmission(owner, second.value), /无权访问/);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_INLINE_EVIDENCE;

test('Personal composer projects titles in place with @, paste, IME, selection, switch, removal and revocation', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer', timeout: 60_000,
}, async t => {
  const fixture = await build({
    bundle: true, write: false, outdir: 'virtual', platform: 'browser', jsx: 'automatic', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { Conversation } from './Conversation';
      import { Composer } from './Composer';
      import './app.css';
      import './app-chat.css';
      import './assistant-shell.css';
      import './friend-brand.css';
      import './personal-air.css';
      import './personal-evolution.css';
      import './personal-receipts.css';
      const noop = () => {};
      const settings = {permission:'ask', defaultMode:'steer', profiles:[{id:'demo',model:'示例模型',active:true}]};
      const messages = [
        {id:'q',role:'user',text:'周六读书会还有什么需要确认？',at:1},
        {id:'a',role:'assistant',text:'人数和场地还需要核对。上次讨论时，活动室只有 24 个座位。',at:2}
      ];
      const sources = ['读书会报名统计','场地安排'].map((title, i) => ({
        id:'ref'+i, title, version:'v'+i, project:'读书会', updated:1
      }));
      window.sent = [];
      window.friendPi = {
        async unavailableDraftFiles(){ return []; },
        async prepareSession(){},
        async conversationSources(){ return [...sources]; },
        changed(){ return noop; },
        companionChanged(callback){
          window.revoke = () => {sources.pop();callback()};
          window.changes = () => {sources[1] = {...sources[1],version:'v2'};callback()};
          return noop;
        },
        async conversationPreview(owner){
          if (owner !== 'work') throw Error('Personal must not request a transcript');
          return [{role:'user',text:'一条可核对原文'}];
        },
      };
      const drafts = {one: {text:''}, two: {text:'另一条草稿'}, work: {text:''}};
      function App() {
        const [id, select] = useState('one');
        const [, refresh] = useState(0);
        window.select = select;
        const buffer = drafts[id];
        window.buffer = buffer;
        const setDraft = value => {buffer.text = value; refresh(n=>n+1)};
        const personal = id !== 'work';
        const session = {id,kind:personal?'assistant':'chat',status:'idle',workspace:'/sample',model:'示例模型',profileId:'demo',permission:'ask'};
        const view = {session,messages,pending:[],queue:[],delta:'',tools:[]};
        return <div className="pi-app pi-assistant-page" data-workspace-mode="personal" style={{display:'block',minWidth:0}}>
          <main className="pi-main-layout"><div className="pi-chat-area pi-manager-chat" data-visible-session={id} style={{height:'100vh'}}>
            <Conversation view={view} personalMainChat act={noop} onQuote={noop} onOpenFile={noop} onOpenUrl={noop}/>
            <Composer key={id} view={view} settings={settings} draft={buffer.text} draftEditor={buffer} setDraft={setDraft}
              focusVersion={1} attachments={[]} setAttachments={noop} personalMain={personal}
              personalConversationReferences={personal} onOpenConversation={personal ? undefined : noop}
              act={noop} onSettings={noop} onQuoteChange={noop}
              onSend={async (text,mode,files,wait,refs)=>{window.sent.push({text,refs});setDraft('')}}/>
          </div></main>
        </div>;
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--disable-component-update',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--use-mock-keychain',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline:true, serviceWorkers:'block', deviceScaleFactor:2, viewport:{width:780,height:450} });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(3500);
  await page.route('https://composer.invalid/', route => route.fulfill({
    contentType:'text/html', body:'<!doctype html><div id="root"></div>',
  }));
  await page.route('https://composer.invalid/friend.svg', route => route.fulfill({path:'build/icon.svg',contentType:'image/svg+xml'}));
  await page.goto('https://composer.invalid/');
  await page.addStyleTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const field = page.getByRole('textbox', { name:'输入消息' });
  const titles = page.locator('.pi-conversation-title');
  const frame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const setRange = (start: number, end=start) => field.evaluate((el: HTMLTextAreaElement, [a,b]) => el.setSelectionRange(a,b), [start,end]);
  const position = () => field.evaluate((el: HTMLTextAreaElement) => el.selectionStart);
  const paste = async (id:string) => {
    await field.evaluate((node, id) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'friend://conversation/' + id);
      node.dispatchEvent(new ClipboardEvent('paste', {clipboardData, bubbles:true, cancelable:true}));
    }, id);
    await frame();
  };
  const sent = () => page.evaluate(() => Reflect.get(window, 'sent'));
  const select = async (id:string) => {
    await page.evaluate(id => Reflect.get(window,'select')(id), id);
    await frame();
  };
  await field.fill('请对照@报名');
  await page.getByRole('option', {name:'读书会报名统计'}).waitFor();
  await field.press('Enter');
  await titles.first().waitFor();
  await frame();
  assert.equal(await field.inputValue(), '请对照读书会报名统计');
  assert.equal(await position(), 10);
  await page.keyboard.insertText('和，看看还差多少个座位。');
  await setRange(11);
  await paste('ref1');
  const expected = '请对照读书会报名统计和场地安排，看看还差多少个座位。';
  assert.equal(await field.inputValue(), expected);
  assert.equal(await position(), 15);
  assert.deepEqual(await titles.allTextContents(), ['读书会报名统计','场地安排']);
  assert.equal(await page.locator('.pi-conversation-tag, .pi-conversation-scope, .pi-reference-review').count(), 0);
  assert.deepEqual(await sent(), []);
  assert.equal(await titles.first().evaluate(el => getComputedStyle(el).textDecorationLine), 'underline');
  if (evidence) {
    mkdirSync(evidence,{recursive:true});
    await page.screenshot({path:join(evidence,'personal-inline.png'),caret:'hide'});
  }
  await select('two');
  assert.equal(await field.inputValue(), '另一条草稿');
  assert.equal(await titles.count(), 0);
  await select('one');
  assert.equal(await field.inputValue(), expected);
  assert.equal(await position(), 15);
  const cdp = await page.context().newCDPSession(page);
  await setRange(0);
  await cdp.send('Input.imeSetComposition', {text:'xian', selectionStart:4, selectionEnd:4});
  await field.dispatchEvent('keydown',{key:'Enter',isComposing:true});
  assert.deepEqual(await sent(), []);
  await cdp.send('Input.insertText', {text:'先'});
  assert.equal(await field.inputValue(), '先' + expected);
  await setRange(0, 1);
  await field.press('Backspace');
  assert.equal(await field.inputValue(), expected);
  await field.press('Enter');
  await frame();
  assert.deepEqual(await sent(), [{text:'请对照〔会话1〕和〔会话2〕，看看还差多少个座位。',refs:[
    {id:'ref0',version:'v0'},{id:'ref1',version:'v1'},
  ]}]);
  assert.equal(await field.inputValue(), '');
  await paste('ref1');
  await field.press('Enter');
  await page.getByText(/引用只提供资料/).waitFor();
  await field.press('Backspace');
  await frame();
  assert.equal(await field.inputValue(), '');
  await field.fill('比较');
  await paste('ref0');
  await setRange(2);
  await field.press('Delete');
  await frame();
  assert.equal(await field.inputValue(), '比较');
  await paste('ref0');
  await field.fill('比较读书会报名统计的数字');
  assert.equal(await titles.count(), 0);
  await field.fill('周六活动安排。'.repeat(50) + '\n');
  await paste('ref1');
  await field.press('End');
  await frame();
  const geometry = await field.evaluate((el:HTMLTextAreaElement) => {
    const mirror = el.nextElementSibling!;
    return { scroll: el.scrollTop, delta:Math.abs(el.scrollTop - mirror.scrollTop),
      height:Math.abs(el.scrollHeight - mirror.scrollHeight), width:Math.abs(el.clientWidth - mirror.clientWidth) };
  });
  assert.ok(geometry.scroll > 0 && geometry.delta <= 1 && geometry.height <= 1 && geometry.width <= 1, JSON.stringify(geometry));
  await field.fill('比较');
  await paste('ref1');
  await page.evaluate(() => Reflect.get(window,'changes')());
  await page.locator('.pi-conversation-title[data-invalid]').waitFor();
  await setRange(2, 6);
  await paste('ref1');
  assert.equal(await field.inputValue(), '比较场地安排');
  assert.equal(await titles.first().getAttribute('data-invalid'), null);
  await field.press('Enter');
  await frame();
  assert.deepEqual((await sent())[1], {text:'比较〔会话1〕',refs:[{id:'ref1',version:'v2'}]});
  await field.fill('核对');
  await paste('ref1');
  await page.evaluate(() => Reflect.get(window,'revoke')());
  await page.locator('.pi-conversation-title[data-invalid]').waitFor();
  await field.press('Enter');
  await page.getByText(/无权访问/).waitFor();
  assert.equal((await sent()).length, 2);
  await select('work');
  await field.fill('另请概括');
  await paste('ref0');
  assert.equal(await field.inputValue(), '另请概括@〔读书会报名统计〕 ');
  await page.getByRole('button', {name:/检查完整会话/}).click();
  const dialog = page.getByRole('dialog', {name:'本次引用'});
  await dialog.getByRole('button',{name:'核对原文'}).click();
  await dialog.getByText('一条可核对原文').waitFor();
  await dialog.getByRole('button',{name:'移除'}).click();
  assert.equal(await field.inputValue(), '另请概括');
  assert.deepEqual(errors, []);
});
