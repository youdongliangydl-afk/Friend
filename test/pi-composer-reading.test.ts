import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

// Mount the same reading lane, native popover and editor. A DOM shim cannot
// reproduce Chromium clamping scrollTop during an intermediate layout.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('expanding and closing a long draft preserves the current paragraph and offset', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to a Chromium executable',
}, async t => {
  const fixture = await build({
    bundle: true, write: false, outdir: 'virtual', platform: 'browser', jsx: 'automatic', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { useState } from 'react';
      import { Conversation } from './Conversation';
      import { Composer } from './Composer';
      import { DraftBuffer } from './draft-buffer';
      import { WorkspaceReading } from './workspace-reading';
      import './app.css';
      import './app-chat.css';
      import './ordinary-shell.css';
      import './work-studio.css';
      const noop = () => {};
      const reading = new WorkspaceReading();
      const settings = {permission:'ask', defaultMode:'steer', profiles:[{id:'test',model:'test',active:true}]};
      const article = Array.from({length:55}, (_,i) =>
        'QA near '+(i+1)+' ≈ 合成对照位置样例，逐段检查正文的实际偏移和草稿保持。').join('\\n\\n');
      const messages = [{id:'q',role:'user',text:'你好，请列出55段。',at:1},
        {id:'a',role:'assistant',text:article,at:2}];
      window.friendPi = {
        async unavailableDraftFiles(){ return []; },
        async attachmentImage(){ return document.createElement('canvas').toDataURL(); },
        async prepareSession(){},
      };
      function App() {
        const [id, select] = useState('one');
        const [, refresh] = useState(0);
        const [buffers] = useState(() => Object.fromEntries(['one','two'].map(name => [
          name, new DraftBuffer({saveDraft:async (_, draft)=>({...draft,revision:draft.revision+1})},
            name, {update:noop,cache:noop,error:e=>{throw e}}, undefined,
            {draft:name==='one'?'':'另一会话',revision:0,attachments:[],missing:0}),
        ])));
        const buffer = buffers[id];
        const setDraft = value => {buffer.edit(value); refresh(n => n+1)};
        const [attachments, setAttachments] = useState([]);
        const session = {id,kind:'chat',status:'idle',workspace:'/sample',model:'test',profileId:'test',permission:'ask'};
        const view = {session,messages,pending:[],queue:[],delta:'',tools:[]};
        return <div className="pi-app" data-workspace-mode="work">
          <aside>
            <button onClick={()=>select(id==='one'?'two':'one')}>切换会话</button>
            <button onClick={()=>setAttachments(['a.png','b.png','fixture.txt'])}>合成附件</button>
          </aside>
          <div className="pi-chat-area pi-ordinary-chat" data-visible-session={id}>
            <Conversation view={view} act={noop} onQuote={noop} onOpenFile={noop} onOpenUrl={noop}
              readingMemory={reading.forSession(id)}/>
            <Composer key={id} view={view} settings={settings} draft={buffer.text} draftEditor={buffer} setDraft={setDraft} focusVersion={1}
              attachments={id==='one'?attachments:[]} setAttachments={setAttachments} compactWork workRoot
              act={noop} onNewProject={noop} onSettings={noop} onQuoteChange={noop}
              onSend={()=>{throw Error('unexpected send')}}/>
          </div>
        </div>;
      }
      createRoot(document.querySelector('#root')).render(<App/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(3500);
  await page.route('https://composer.invalid/', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><div id="root"></div>',
  }));
  await page.goto('https://composer.invalid/');
  await page.addStyleTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: fixture.outputFiles.find(f => f.path.endsWith('.js'))!.text });
  const field = page.getByRole('textbox', { name: '输入消息' });
  const panel = page.locator('.pi-chat-scroll');
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const frame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const read = () => panel.evaluate(s => {
    const y = s.getBoundingClientRect().top;
    const p = [...s.querySelectorAll('p')].find(el => el.innerText.startsWith('QA near') && el.getBoundingClientRect().top > y)!;
    return { top: s.scrollTop, max: s.scrollHeight - s.clientHeight, anchor: p.innerText, offset: p.getBoundingClientRect().top - y };
  });
  const long = '草稿起点。' + '请保留春汛记录的完整顺序和原来阅读的位置。'.repeat(48) + '草稿终点。';
  // Editing position and the transcript are two independent scroll surfaces.
  // An unchanged selection alone does not prove the line is still visible.
  const expectEnd = async () => {
    const actual = await field.evaluate((el: HTMLTextAreaElement) => ({
      start: el.selectionStart, end: el.selectionEnd, focused: document.activeElement === el,
      distance: el.scrollHeight - el.clientHeight - el.scrollTop,
    }));
    assert.deepEqual(actual, { start: long.length, end: long.length, focused: true, distance: 0 });
  };
  assert.equal(long.length, 1018);
  await field.fill(long);
  for (const files of [false, true]) {
    if (files) {
      await click('合成附件');
      await page.locator('.pi-draft-thumb img').nth(1).waitFor();
    }
    for (const [width, height] of [[1312, 880], [1280, 800], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      await frame();
      for (const [distance, button] of [[60, false], [0, false], [180, false], [180, true]] as const) {
        await panel.evaluate((s, d) => { s.scrollTop = s.scrollHeight - s.clientHeight - d; }, distance);
        await frame();
        const before = await read();
        assert.equal(before.max - before.top, distance);
        await click('展开编辑');
        assert.deepEqual(await read(), before);
        await expectEnd();
        if (button) await click('收回');
        else await page.keyboard.press('Escape');
        await frame();
        assert.deepEqual(await read(), before, JSON.stringify({ files, width, distance, button }));
        assert.equal(await field.inputValue(), long);
        await expectEnd();
        assert.deepEqual(await page.locator('.pi-draft-chip').evaluateAll(nodes => nodes.map(n => n.getAttribute('title'))),
          files ? ['a.png','b.png','fixture.txt'] : []);
      }
    }
  }
  // The reader can move while the non-modal editor is open. Closing must
  // respect that movement instead of restoring a snapshot from opening time.
  const original = await read();
  await click('展开编辑');
  const area = (await panel.boundingBox())!;
  await page.mouse.move(area.x + 8, area.y + 24);
  await page.mouse.wheel(0, 120);
  await page.waitForFunction(top => document.querySelector('.pi-chat-scroll')!.scrollTop > top, original.top);
  await frame();
  const moved = await read();
  await click('收回');
  await frame();
  assert.deepEqual(await read(), moved);

  await click('展开编辑');
  await click('切换会话');
  await frame();
  assert.equal(await field.inputValue(), '另一会话');
  const other = await read();
  assert.equal(other.top, other.max);
  await click('切换会话');
  await frame();
  assert.deepEqual(await read(), moved);
  assert.equal(await field.inputValue(), long);

  // A real edit must still resize the collapsed composer. The visible line
  // stays put whenever it is in range of the new scroll limit.
  await panel.evaluate(s => { s.scrollTop = 105; });
  await frame();
  const middle = await read();
  await click('展开编辑');
  await field.fill('短稿');
  await page.keyboard.press('Escape');
  await frame();
  const shorter = await read();
  assert.ok(shorter.max < middle.max);
  assert.deepEqual(shorter, { ...middle, max: shorter.max });
  assert.equal(await field.inputValue(), '短稿');
  await field.fill(long);
  await frame();
  assert.deepEqual(await read(), middle);
  // The active edge, rather than the furthest endpoint or the end of the
  // draft, must remain visible when the user moves or edits inside the popup.
  const lines = Array.from({length: 50}, (_, i) => '第' + (i + 1) + '行').join('\n');
  await field.fill(lines);
  await frame();
  const anchor = await read();
  const line = (n: number) => lines.indexOf('第' + n + '行');
  const selection = () => field.evaluate((el: HTMLTextAreaElement) => ({
    start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection, focused: document.activeElement === el,
    top: el.scrollTop, height: el.clientHeight, line: parseFloat(getComputedStyle(el).lineHeight),
  }));
  for (const direction of ['backward', 'forward'] as const) {
    await click('展开编辑');
    const start = line(13), end = line(36);
    await field.evaluate((el: HTMLTextAreaElement, r) => {
      el.setSelectionRange(r.start, r.end, r.direction);
      el.scrollTop = r.direction === 'backward' ? el.scrollHeight : 0;
    }, { start, end, direction });
    await click('收回');
    await frame();
    const s = await selection();
    assert.deepEqual([s.start, s.end, s.direction, s.focused], [start, end, direction, true]);
    const row = direction === 'backward' ? 13 : 36;
    assert.ok(s.top <= (row - 1) * s.line + 1 && s.top + s.height >= row * s.line - 1, JSON.stringify(s));
    assert.deepEqual(await read(), anchor);
  }
  await click('展开编辑');
  const position = line(24);
  await field.evaluate((el: HTMLTextAreaElement, index) => el.setSelectionRange(index, index), position);
  await page.keyboard.insertText('改');
  await page.keyboard.press('Escape');
  await frame();
  const edited = await selection();
  assert.equal(edited.start, position + 1);
  assert.equal(edited.end, edited.start);
  assert.ok(edited.top <= 23 * edited.line + 1 && edited.top + edited.height >= 24 * edited.line - 1);
  assert.equal(await field.inputValue(), lines.slice(0, position) + '改' + lines.slice(position));
  assert.deepEqual(await read(), anchor);
  // Remount the keyed textarea with two identical drafts at different edit
  // locations. Insert directly after switching, without clicking the field.
  const switchBack = async () => { await click('切换会话'); await frame(); };
  await switchBack();
  await switchBack();
  const resumed = await selection();
  assert.deepEqual([resumed.start, resumed.end, resumed.top], [edited.start, edited.end, edited.top]);
  await field.fill('WA-杉-2');
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(6, 6));
  await switchBack();
  await field.fill('WA-杉-2');
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 4, 'backward'));
  await switchBack();
  assert.equal((await selection()).start, 6);
  await page.keyboard.insertText('X');
  assert.equal(await field.inputValue(), 'WA-杉-2X');
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 5, 'forward'));
  await switchBack();
  const backward = await selection();
  assert.deepEqual([backward.start, backward.end, backward.direction], [1, 4, 'backward']);
  await page.keyboard.insertText('B');
  assert.equal(await field.inputValue(), 'WB-2');
  await switchBack();
  const forward = await selection();
  assert.deepEqual([forward.start, forward.end, forward.direction], [2, 5, 'forward']);
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));
  await frame();
  await page.keyboard.insertText('Y');
  assert.equal(await field.inputValue(), 'WYA-杉-2X');
  await field.fill('');
  await switchBack();
  assert.equal(await field.inputValue(), 'WB-2');
  await switchBack();
  assert.equal((await selection()).start, 0);
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(errors, []);
});
