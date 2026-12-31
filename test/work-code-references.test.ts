import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { codePath, codeSlice, referenceLines, withCodeReferences, type CodeReference } from '../src/pi/renderer/code-references';

const owner = { id: 'one', workspace: '/one' };
const item: CodeReference = { id: 'piece', owner: owner.id, workspace: owner.workspace, path: 'src/join.ts',
  revision: 'v1', first: 23, last: 25, text: '\tif (count >= capacity) {\r\n    return false;\r\n  }' };

test('code slices use exact UTF-16 endpoints, including identical lines, CRLF, trailing whitespace and partial selections', () => {
  const repeated = '🎨🎨\r\n  same\r\n  same\r\n别带上';
  const start = repeated.lastIndexOf('  same');
  assert.deepEqual(codeSlice(repeated, start, start + 8), { text: '  same\r\n', first: 3, last: 3 });
  assert.deepEqual(codeSlice(repeated, start + 3, start + 5), { text: 'am', first: 3, last: 3 });
  assert.deepEqual(codeSlice('a\rb\nc\r\nd', 2, 8), { text: 'b\nc\r\nd', first: 2, last: 4 });
  assert.deepEqual(codeSlice('  a   \n ', 0, 6), { text: '  a   ', first: 1, last: 1 });
  for (const [a,b] of [[0,0], [2,1], [-1,1], [0,9], [1.5,2], [0,2]]) assert.equal(codeSlice('  a', a, b), undefined);
});

test('code references retain only the captured content, bracket fences, check project scope and reject oversized sends', () => {
  assert.equal(referenceLines(item), '23–25');
  assert.equal(referenceLines({...item, last: 23}), '23');
  assert.equal(withCodeReferences(owner, '原文', []), '原文');
  const fence = String.fromCharCode(96).repeat(3);
  assert.equal(withCodeReferences(owner, '为什么？', [item]), '为什么？\n\n引用代码 src/join.ts:23–25\n' + fence + '\n' + item.text + '\n' + fence);
  const body = '  ' + fence + '\n@〔仅文本〕\n' + fence + '  ';
  const result = withCodeReferences(owner, '', [{...item, text:body}]);
  assert.ok(result.endsWith(fence + String.fromCharCode(96) + '\n' + body + '\n' + fence + String.fromCharCode(96)));
  assert.ok(!result.includes(owner.workspace));
  assert.throws(() => withCodeReferences(owner, 'x'.repeat(180_000), [item]), /过长/);
  for (const patch of [{ owner:'two' }, { workspace:'/two' }, {revision:''}, {path:'../other.ts'}]) {
    assert.throws(() => withCodeReferences(owner, '看看', [item, {...item,...patch}]), /重新引用代码/);
  }
  for (const path of ['../tmp', './a', '/etc/x', 'src/../other.ts', 'src/./b', 'src//a', 'C:\\file', '~/.r', '.git/config', 'a\nb']) {
    assert.equal(codePath(path), false, path);
  }
  assert.equal(codePath('路径/aa b.ts'), true);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('Work selects source into the active draft, previews a frozen slice, handles changes and sends explicitly', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to a Chromium executable',
}, async t => {
  const source = '重复\r\n'.repeat(22) + item.text + ' // 不含尾注\r\n其他行\r\n';
  const fixture = await build({
    bundle:true, write:false, outdir:'virtual', platform:'browser', jsx:'automatic', minify:true,
    define:{'process.env.NODE_ENV':'"production"'},
    stdin:{ resolveDir:process.cwd() + '/src/pi/renderer', loader:'tsx', contents:`
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {Workbench} from './Workbench';
      import {Composer} from './Composer';
      import {desktopPrefs} from '../preferences';
      import {useCodeDraft} from './code-references';
      import './app.css';
      import './app-chat.css';
      import './ordinary-shell.css';
      import './work-studio.css';
      import './work-desk.css';
      const source = ${JSON.stringify(source)};
      const noop = () => {};
      const prefs = desktopPrefs();
      const path = 'src/join.ts';
      const settings = {permission:'ask',defaultMode:'steer',profiles:[{id:'test',model:'test',active:true}]};
      const calls = window.calls = {sent:[], reads:[], checks:[], version:'v1'};
      window.friendPi = {
        async list(){return ['whole.ts'];},
        async unavailableDraftFiles(){return [];},
        async prepareSession(){},
        async read(id, requested, workspace){
          calls.reads.push([id, requested, workspace]);
          const text = requested === 'large.ts' ? 'prefix same\\nsame\\n' + 'x\\n'.repeat(2100) : source;
          return {path:requested, text, hash:'v1'};
        },
        async workFileHash(id, file, workspace){
          calls.checks.push([id, file, workspace]);
          if (!calls.version) throw Error('removed');
          return calls.version;
        },
      };
      function Fixture(){
        const [id, setId] = useState('one');
        const [dir, setDir] = useState('/one');
        const [which, show] = useState('current');
        const [drafts, setDrafts] = useState({one:'原有问题',two:'另一个草稿'});
        const [attached, attach] = useState([]);
        const [focus, setFocus] = useState(0);
        const sessions = ['one','two'].map(id => ({id,kind:'chat',status:'idle',workspace:dir,
          title:id,model:'test',profileId:'test',permission:'ask'}));
        const session = sessions.find(s => s.id === id);
        const codeDraft = useCodeDraft(session, sessions);
        const view = {session, messages:which==='history'?[{id:'record',role:'tool',at:1,file:path,
          applied:true,after:'历史文件内容',text:''}]:[], queue:[],pending:[],delta:'',tools:[]};
        const setDraft = text => setDrafts(old=>({...old,[id]:text}));
        const version = which==='history'?'record':undefined;
        return <div className="pi-app" data-workspace-mode="work" style={{display:'grid',gridTemplateColumns:'1fr 1fr'}}>
          <div className="pi-chat-area pi-ordinary-chat" style={{justifyContent:'end',minWidth:0}}>
            <nav><button onClick={()=>setId(id==='one'?'two':'one')}>换会话</button>
              <button onClick={()=>setDir(dir==='/one'?'/new':'/one')}>换项目</button>
              <button onClick={()=>show('history')}>历史</button>
              <button onClick={()=>show('large')}>大文件</button>
              <button onClick={()=>show('current')}>当前文件</button></nav>
            <Composer key={id+dir} compactWork workRoot view={view} settings={settings} draft={drafts[id]}
              codeDraft={codeDraft} setDraft={setDraft} attachments={attached} setAttachments={attach}
              focusVersion={focus} act={noop} onSettings={noop} onQuoteChange={noop}
              onSend={async (body, mode, files, waitSummary, refs, project)=>{
                calls.sent.push({id,body,mode,files,project});
                if(calls.fail)throw Error('模拟失败');
                if(calls.hold)await new Promise(resolve=>{calls.resume=resolve});
                setDraft(''); attach([]);
              }}/>
          </div>
          <Workbench key={id+dir+which} view={view} navigate={noop} prefs={prefs} memory={{}}
            studio={{openTerminal:noop,terminalHidden:true,preview:noop,quoteCode:item=>{
              codeDraft.add(item); setFocus(n=>n+1);
            }}} tree={{visible:false,folders:new Set()}}
            selection={{tab:'files',path:which==='large'?'large.ts':path,messageId:version}}/>
        </div>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
    ` },
  });
  const browser = await chromium.launch({executablePath, headless:true, args:[
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]});
  t.after(()=>browser.close());
  const page = await browser.newPage({offline:true, serviceWorkers:'block', viewport:{width:1280,height:820}});
  const errors:string[] = [];
  page.on('pageerror', e => { errors.push(e.message); });
  page.setDefaultTimeout(4500);
  await page.route('https://snippet.invalid/', r => r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}));
  await page.goto('https://snippet.invalid/');
  await page.addStyleTag({content:fixture.outputFiles.find(f=>f.path.endsWith('.css'))!.text});
  await page.addScriptTag({content:fixture.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  const field = page.getByRole('textbox',{name:'输入消息'});
  const code = page.locator('pre.file-source');
  const chips = page.locator('.pi-code-reference');
  const quote = button('引用到会话');
  const preview = page.getByRole('region',{name:'引用原文'});
  const sent = () => page.evaluate(() => (window as any).calls.sent);
  const frame = () => page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const select = async (first:number, start:number, last:number, end:number) => {
    await code.evaluate((el,[first,start,last,end]) => {
      const a = (el.querySelector('[data-n="'+first+'"]') ?? el).firstChild!;
      const b = (el.querySelector('[data-n="'+last+'"]') ?? el).firstChild!;
      document.getSelection()!.setBaseAndExtent(b,end,a,start);
    },[first,start,last,end]);
    await frame();
  };
  await code.waitFor();
  assert.deepEqual(errors,[]);
  assert.equal(await quote.count(),0);
  assert.equal(await code.textContent(),source);
  await code.evaluate(el => {
    const outside = document.querySelector('.file-reading-tools')!;
    document.getSelection()!.setBaseAndExtent(outside,0,el,1);
  });
  await frame();
  assert.equal(await quote.count(),0);
  await select(5,0,5,2);
  await quote.waitFor();
  await page.evaluate(() => document.getSelection()!.removeAllRanges());
  await quote.waitFor({state:'detached'});
  await select(23,0,25,3);
  const evidence = process.env.FRIEND_REFERENCE_EVIDENCE;
  await quote.waitFor();
  assert.ok(await quote.evaluate(el => {
    const selection = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
    const box = el.getBoundingClientRect();
    return box.top >= selection.bottom || box.bottom <= selection.top || box.left >= selection.right || box.right <= selection.left;
  }), 'action must not cover the three selected lines');
  if (evidence) await page.screenshot({path:evidence+'-selection.png'});
  await quote.click();
  const chip = button('src/join.ts:23–25');
  await chip.waitFor();
  assert.equal(await field.inputValue(),'原有问题');
  assert.deepEqual(await sent(),[]);
  assert.equal(await quote.count(),0);
  await chip.click();
  assert.equal(await preview.locator('pre').textContent(),item.text);
  assert.equal(await preview.locator('[aria-hidden=true]').last().textContent(),'23\n24\n25');
  await button('关闭引用预览').click();
  assert.equal(await preview.count(),0);
  await button('换会话').click();
  assert.equal(await chips.count(),0);
  assert.equal(await field.inputValue(),'另一个草稿');
  await button('换会话').click();
  await chip.waitFor();
  await page.evaluate(() => { (window as any).calls.version = 'v2'; });
  await chip.click();
  await page.getByText('文件已更新，引用的是原片段').waitFor();
  if (evidence) await page.screenshot({path:evidence+'-preview.png'});
  assert.equal(await preview.locator('pre').textContent(),item.text);
  await button('关闭引用预览').click();
  await select(15,0,15,2);
  await quote.click();
  await button('移除代码引用 src/join.ts:15').click();
  assert.equal(await chips.count(),1);
  assert.equal(await field.inputValue(),'原有问题');
  await field.fill('原有问题 @whole');
  await page.getByRole('option',{name:'whole.ts'}).click();
  await page.locator('.pi-draft-chip[title="whole.ts"]').waitFor();
  assert.deepEqual(await sent(),[]);
  await page.evaluate(() => { (window as any).calls.fail=true; });
  await button('发送').click();
  await page.getByText('模拟失败').waitFor();
  assert.equal(await chips.count(),1);
  await page.evaluate(() => { (window as any).calls.fail=false; (window as any).calls.hold=true; });
  await field.press('Enter');
  await page.waitForFunction(() => !!(window as any).calls.resume);
  await select(24,4,24,10);
  await quote.click();
  await button('src/join.ts:24').waitFor();
  await page.evaluate(() => (window as any).calls.resume());
  await chip.waitFor({state:'detached'});
  assert.equal(await chips.count(),1);
  const outgoing = {id:'one', mode:'steer', files:['whole.ts'], project:'/one',
    body:withCodeReferences(owner,'原有问题',[item])};
  assert.deepEqual(await sent(),[outgoing,outgoing]);
  await button('src/join.ts:24').click();
  assert.equal(await preview.locator('pre').textContent(),'return');
  await button('关闭引用预览').click();
  await button('换项目').click();
  assert.equal(await chips.count(),0);
  await button('换项目').click();
  assert.equal(await chips.count(),0);
  await button('历史').click();
  await page.getByText('历史文件内容').waitFor();
  await select(1,0,1,2);
  assert.equal(await quote.count(),0);
  await button('大文件').click();
  await code.waitFor();
  assert.equal(await code.locator('.pi-code-line').count(),0);
  await select(0,12,0,16);
  await quote.click();
  await button('large.ts:2').click();
  assert.equal(await preview.locator('pre').textContent(),'same');
  await page.evaluate(() => {
    (window as any).calls.version = undefined;
    window.dispatchEvent(new Event('focus'));
  });
  await page.getByText('无法核对文件，引用的是原片段').waitFor();
  assert.equal(await preview.locator('pre').textContent(),'same');
  const calls = await page.evaluate(() => (window as any).calls);
  assert.ok(calls.checks.every(([id, ,workspace]:string[])=>id==='one' && workspace==='/one'));
  assert.equal(calls.sent.length,2);
  assert.deepEqual(errors,[]);
});
