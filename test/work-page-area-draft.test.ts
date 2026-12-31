import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { addPageArea, checkPageAreas, matchesArea, type PageAreaReference } from '../src/pi/renderer/page-area-reference';
import { withWorkReferences } from '../src/pi/renderer/code-references';

const owner = { id: 'one', workspace: '/one' };
const area: PageAreaReference = {
  sessionId: owner.id, workspace: owner.workspace, path: 'public/signup.html', hash: 'a'.repeat(64),
  viewportWidth: 390, viewportHeight: 600, scrollX: 0, scrollY: 204.5,
  x: 20, y: 520, width: 350, height: 50, comment: '按钮被挡住了，请上移。',
};

test('Only a current selection inside this project HTML viewport can enter the draft or be sent', async () => {
  const checks: string[][] = [];
  let version = area.hash;
  const bridge = { async workFileHash(...args: string[]) {
    checks.push(args);
    if (!version) throw Error('ENOENT /private/project');
    return version;
  } };
  for (const patch of [
    { sessionId: 'two' }, { workspace: '/other' }, { hash: '' }, { path: '../a.html' },
    { path: 'x.js' }, { path: 'https://example.com/a.html' }, { path: '.git/a.html' },
    { x: 41 }, { y: 551 }, { x: -1 }, { width: 0 }, { height: NaN }, { viewportWidth: Infinity },
    { scrollX: -1 }, { scrollY: NaN }, { comment: ' ' }, { comment: '哦'.repeat(4001) },
  ]) {
    const bad = { ...area, ...patch };
    assert.equal(matchesArea(owner, bad), false);
    assert.throws(() => addPageArea(owner, '原草稿', bad), /重新框选/u);
    await assert.rejects(checkPageAreas(owner, [bad], bridge), /重新框选/u);
  }
  assert.deepEqual(checks, []);
  await checkPageAreas(owner, [area, { ...area, y: 510 }], bridge);
  assert.deepEqual(checks, [[owner.id, area.path, owner.workspace]]);
  const { item } = addPageArea(owner, '', area);
  version = 'updated';
  await assert.rejects(checkPageAreas(owner, [item], bridge), /文件已更新，请重新框选/u);
  version = area.hash;
  await assert.rejects(checkPageAreas(owner, [item], bridge), /文件已更新，请重新框选/u);
  const replacement = addPageArea(owner, area.comment, item, item).item;
  version = '';
  await assert.rejects(checkPageAreas(owner, [replacement], bridge), { message: '无法核对文件，请重新打开预览。' });
  version = area.hash;
  await checkPageAreas(owner, [replacement], bridge);
  assert.equal(checks.length, 5);
});

test('Reselect replaces only that reference and retains the editable message, including newer edits', () => {
  const first = addPageArea(owner, '已有草稿', area);
  assert.equal(first.text, '已有草稿\n' + area.comment);
  const moved = { ...first.item, hash: 'b'.repeat(64), y: 470 };
  const again = addPageArea(owner, first.text, moved, first.item);
  assert.equal(again.text, first.text);
  assert.notEqual(again.item.id, first.item.id);
  assert.equal(again.item.y, 470);
  assert.throws(() => addPageArea(owner, first.text, moved), /重新框选/u);
  assert.throws(() => addPageArea(owner, first.text, moved, again.item), /重新框选/u);
  assert.throws(() => addPageArea(owner, first.text, { ...moved, path: 'x.html' }, first.item), /重新框选/u);
  const edit = { ...moved, comment: '调整间距' };
  assert.equal(addPageArea(owner, first.text + '\n其他问题', edit, first.item).text, '已有草稿\n调整间距\n其他问题');
  assert.equal(addPageArea(owner, '已有草稿\n已在草稿中重写', moved, first.item).text, '已有草稿\n已在草稿中重写');
  assert.equal(addPageArea(owner, '已有草稿\n已在草稿中重写', edit, first.item).text, '已有草稿\n已在草稿中重写\n调整间距');
  assert.throws(() => addPageArea(owner, 'x'.repeat(180_000), area), /草稿过长/u);
});

test('The outgoing message includes the edited text, viewport and location, with no screenshot, HTML or absolute path', () => {
  const { item } = addPageArea(owner, '', area);
  const code = { id: 'c', owner: owner.id, workspace: owner.workspace, path: area.path,
    revision: 'old', first: 10, last: 10, text: 'button' };
  assert.equal(withWorkReferences(owner, '编辑后的意见', [item, code]),
    '编辑后的意见\n\n引用代码 public/signup.html:10\n```\nbutton\n```\n\n网页预览区域「public/signup.html」（版本 aaaaaaaaaaaa）\n' +
    '视口 390 × 600 px，滚动偏移 (0, 204.5)，视口内左上角 (20, 520)，大小 350 × 50 px');
  assert.throws(() => withWorkReferences({ ...owner, id: 'two' }, '核对', [item]), /重新框选/u);
  assert.throws(() => withWorkReferences(owner, 'x'.repeat(179_990), [item]), /过长/u);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
test('Composer parks page areas per session, blocks stale or racing sends, and only clears acknowledged references', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER to a Chromium executable',
}, async t => {
  const fixture = await build({
    bundle: true, write: false, outdir: 'virtual', platform: 'browser', jsx: 'automatic', minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: process.cwd() + '/src/pi/renderer', loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {useState} from 'react';
      import {Composer} from './Composer';
      import {useCodeDraft} from './code-references';
      import {checkPageAreas} from './page-area-reference';
      import './app.css';
      import './app-chat.css';
      import './ordinary-shell.css';
      const area = ${JSON.stringify(area)};
      const settings = {permission:'ask',defaultMode:'steer',profiles:[{id:'test',model:'test',active:true}]};
      const calls = window.calls = {sent:[],version:area.hash};
      window.friendPi = {
        async unavailableDraftFiles(){return [];}, async prepareSession(){},
        async workFileHash(){
          if(calls.wait) await new Promise(resolve=>{calls.resume=resolve});
          return calls.version;
        },
      };
      const noop = ()=>{};
      function Fixture() {
        const [id, setId] = useState('one');
        const [dir, setDir] = useState('/one');
        const [drafts, change] = useState({one:'已有草稿',two:'另一个草稿'});
        const [notice,setNotice] = useState('');
        const sessions = ['one','two'].map(id => ({id,kind:'chat',status:'idle',workspace:dir,
          title:id,model:'test',profileId:'test',permission:'ask'}));
        const session = sessions.find(s=>s.id===id);
        const refs = useCodeDraft(session,sessions);
        const setDraft = text => change(old=>({...old,[id]:text}));
        async function add(target) {
          try {
            await checkPageAreas(session,[target],window.friendPi);
            setDraft(refs.addArea(target,drafts[id]));
            setNotice('');
          } catch(e) { setNotice(e.message); }
        }
        const view = {session,messages:[],queue:[],pending:[],delta:'',tools:[]};
        return <div className="pi-app" data-workspace-mode="work"><div className="pi-chat-area pi-ordinary-chat">
          <nav>
            <button onClick={()=>add(area)}>加入草稿</button>
            <button onClick={()=>setId(id==='one'?'two':'one')}>换会话</button>
            <button onClick={()=>setDir(dir==='/one'?'/other':'/one')}>换项目</button>
            <button onClick={()=>setDraft('用户的新输入')}>改草稿</button>
            <output>{notice}</output>
          </nav>
          <Composer key={id+dir} compactWork workRoot view={view} settings={settings} draft={drafts[id]}
            codeDraft={refs} setDraft={setDraft} attachments={[]} setAttachments={noop}
            focusVersion={0} act={noop} onSettings={noop} onQuoteChange={noop}
            onReselectArea={item=>add({...item,hash:calls.version,y:470})}
            onSend={async (body,mode,files,waitSummary,other,project)=>{
              calls.sent.push({id,body,project});
              if(calls.fail)throw Error('模拟失败');
              setDraft('');
            }}/>
        </div></div>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true, args: [
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ] });
  t.after(() => browser.close());
  const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 980, height: 720 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(4500);
  await page.route('https://area.invalid/', r => r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'}));
  await page.goto('https://area.invalid/');
  await page.addStyleTag({ content: fixture.outputFiles.find(f=>f.path.endsWith('.css'))!.text });
  await page.addScriptTag({ content: fixture.outputFiles.find(f=>f.path.endsWith('.js'))!.text });
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  const field = page.getByRole('textbox',{name:'输入消息'});
  const chip = button('public/signup.html · 390 px 预览区域');
  const message = '已有草稿\n' + area.comment;
  const sent = () => page.evaluate(() => (window as any).calls.sent);
  const patch = (values: Record<string, unknown>) => page.evaluate(v => { Object.assign((window as any).calls,v); }, values);
  await patch({version:'new'});
  await button('加入草稿').click();
  await page.locator('output').getByText('文件已更新，请重新框选。').waitFor();
  assert.equal(await field.inputValue(),'已有草稿');
  assert.equal(await chip.count(),0);
  await patch({version:area.hash});
  await button('加入草稿').click();
  await chip.waitFor();
  assert.equal(await field.inputValue(),message);
  await button('换会话').click();
  assert.equal(await field.inputValue(),'另一个草稿');
  assert.equal(await chip.count(),0);
  await button('换会话').click();
  await chip.waitFor();
  await patch({version:'new'});
  await field.press('Enter');
  await page.locator('.pi-code-reference [role=alert]').getByText('文件已更新，请重新框选。').waitFor();
  assert.equal(await field.inputValue(),message);
  assert.deepEqual(await sent(),[]);
  await button('重新框选').click();
  await page.locator('.pi-code-reference [role=alert]').waitFor({state:'detached'});
  assert.equal(await field.inputValue(),message);
  await patch({wait:true});
  await button('发送').click();
  await page.waitForFunction(() => !!(window as any).calls.resume);
  await button('改草稿').click();
  await page.evaluate(() => { const c = (window as any).calls; c.wait=false; c.resume(); });
  await page.getByText('草稿已变化，请核对后再发送。').waitFor();
  assert.deepEqual(await sent(),[]);
  assert.equal(await field.inputValue(),'用户的新输入');
  await patch({fail:true});
  await button('发送').click();
  await page.getByText('模拟失败').waitFor();
  await chip.waitFor();
  await patch({fail:false});
  await button('发送').click();
  await chip.waitFor({state:'detached'});
  const expected = { id:'one',project:'/one',body:withWorkReferences(owner,'用户的新输入',
    [addPageArea(owner,'',{...area,y:470,hash:'new'}).item]) };
  assert.deepEqual(await sent(),[expected,expected]);
  await patch({version:area.hash});
  await button('加入草稿').click();
  await button('移除预览区域 public/signup.html').click();
  assert.equal(await chip.count(),0);
  assert.equal(await field.inputValue(),area.comment);
  await button('加入草稿').click();
  await chip.waitFor();
  await button('换项目').click();
  assert.equal(await chip.count(),0);
  await button('换项目').click();
  assert.equal(await chip.count(),0);
  assert.equal((await sent()).length,2);
  assert.deepEqual(errors,[]);
});
