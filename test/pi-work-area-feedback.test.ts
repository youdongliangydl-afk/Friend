import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { chromium, type Page } from 'playwright-core';
import { areaBox, areaPoint, areaReference, currentArea, rememberPreview, reselectArea, savedPreview,
  type AreaEdit } from '../src/pi/renderer/work-area-model';
import { pinnedStaticPage } from '../src/pi/renderer/static-work-page';

const edit: AreaEdit = {
  viewportWidth: 390, viewportHeight: 600, scrollX: 0, scrollY: 400, hash: 'version1', comment: '请上移按钮。',
  selected: { scrollX: 0, scrollY: 260, x: 10, y: 475, width: 360, height: 70 },
};
test('preview coordinates are CSS pixels at the selected width, in any drag direction and scale', () => {
  const rect = { left: 32, top: 48, width: 195, height: 300 };
  const a = areaPoint(rect, edit, 217, 320.5);
  const b = areaPoint(rect, edit, 37, 285.5);
  assert.deepEqual(areaBox(a, b, edit.selected!), edit.selected);
  assert.deepEqual(areaBox(b, a, edit.selected!), edit.selected);
  assert.deepEqual(areaPoint(rect, edit, 999, -55), { x: 390, y: 0 });
  assert.equal(areaBox(a, { x: a.x - 1, y: 2 }, edit), undefined);
  assert.equal(areaBox(a, a, edit), undefined);
});
test('the selected viewport stays attached to its own session, workspace, file and version', () => {
  const key = JSON.stringify(['session', '/project', 'a.html']);
  rememberPreview(key, { mode: 'phone', width: 390, area: edit });
  const restored = savedPreview(key).area!;
  assert.equal(restored.scrollY, 260);
  for (const other of [['other', '/project', 'a.html'], ['session', '/another', 'a.html'], ['session', '/project', 'b.html']])
    assert.equal(savedPreview(JSON.stringify(other)).area, undefined);
  const ref = areaReference(edit, 'session', '/project', 'a.html')!;
  assert.equal(ref.scrollY, 260);
  assert.equal(ref.comment, edit.comment);
  const stale = currentArea(restored, 'version2');
  assert.equal(stale.selected, undefined);
  assert.equal(stale.comment, edit.comment);
  assert.equal(areaReference(stale, 'session', '/project', 'a.html'), undefined);
  assert.equal(currentArea(stale, 'version1').selected, undefined);
  const replacing = reselectArea({ ...ref, id: 'item' }, 'version3');
  assert.equal(replacing.hash, 'version3');
  assert.equal(replacing.id, 'item');
  assert.equal(replacing.selected, undefined);
  assert.equal(replacing.comment, ref.comment);
  assert.equal(areaReference({ ...edit, comment: ' ' }, 'session', '/project', 'a.html'), undefined);
});
test('a scroll offset can only insert a bounded CSS number into an already static page', () => {
  const source = '<head><meta content="default-src none"></head><body>测试</body>';
  const pinned = pinnedStaticPage(source, Infinity, 'oops' as unknown as number);
  assert.match(pinned, /top:0px!important;left:0px/);
  assert.doesNotMatch(pinned, /oops|Infinity|script|url\(/);
  assert.match(pinned, /default-src none/);
});

const executablePath = process.env.FRIEND_STYLE_BROWSER;
function fixture() {
  return buildSync({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { WorkPagePreview } from './src/pi/renderer/WorkPagePreview';
      import { checkPageAreas } from './src/pi/renderer/page-area-reference';
      const root = createRoot(document.querySelector('#root'));
      const path = 'public/signup.html';
      window.version = 1; window.quoted = []; window.whole = []; window.reads = 0;
      const source = n => '<style>body{margin:0}main{height:1800px}footer{position:fixed;bottom:0;height:36px;width:100%;background:#f6f2e8}button{margin-top:370px;width:100%;background:#984b34;color:white;height:64px}</style>'
        + '<main>报名表 (' + n + ')<button onclick="alert(1)">报名参加</button></main><footer>山间读书会</footer>'
        + '<iframe src="https://blocked.invalid/"></iframe><script>alert(2)</script>';
      window.friendPi = {
        async read(id,p,workspace) {
          window.reads++;
          if (workspace !== '/project' || p !== path) throw Error('unscoped');
          return {path:p, text:source(window.version), hash:'v' + window.version};
        },
        async workFileHash() { return 'v' + window.version; }
      };
      window.mount = (id='s', compare=false, request=undefined) => {
        const session = {id,kind:'chat',workspace:'/project'};
        const messages = compare ? [{id:'write1',role:'tool',tool:'edit',file:path,applied:true,
          before:source(1), beforeHash:'v1',after:source(window.version),afterHash:'v'+window.version,hash:'v'+window.version}] : [];
        root.render(<WorkPagePreview initial={path} view={{session, messages}}
          onContinue={s => window.whole.push(s)} onSource={()=>{}} onSelect={()=>{}}
          areaToReselect={request} onReselectHandled={()=>window.mount(id)}
          onQuoteArea={async ref=>{
            await checkPageAreas(session, [ref], window.friendPi);
            window.quoted.push(ref);return true;
          }}/>);
      };
      window.mount();
    ` },
    bundle: true, write: false, platform: 'browser', jsx: 'automatic', target: 'es2023',
    loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text;
}
async function drag(page:Page) {
  const overlay = page.locator('.work-area-overlay');
  // The selection panel can shrink the available viewport. Wait for its
  // ResizeObserver and layout before recording absolute pointer coordinates.
  await overlay.hover({trial:true});
  const rect = await overlay.boundingBox();
  assert.ok(rect);
  await page.mouse.move(rect.x + rect.width * 0.08, rect.y + rect.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * 0.92, rect.y + rect.height * 0.54, { steps: 4 });
  await page.mouse.up();
}
if (executablePath) test('static preview only, scaled feedback, scroll, return, invalidation, same-width comparison and whole-page quote',
  async () => {
    const browser = await chromium.launch({ executablePath, headless:true });
    try {
      const page = await browser.newPage({offline:true,viewport:{width:790,height:680}});
      page.setDefaultTimeout(3000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      const net: string[] = [];
      await page.route('**/*', route => { net.push(route.request().url()); return route.abort(); });
      await page.route('https://preview.invalid/', route => route.fulfill({contentType:'text/html',body:'<!doctype html>'}));
      await page.goto('https://preview.invalid/');
      const styles = ['work-studio','work-polish','work-preview-controls','work-area-feedback'].map(n =>
        readFileSync('src/pi/renderer/' + n + '.css','utf8')).join('\n');
      await page.setContent(`<style>*{box-sizing:border-box}body{margin:0;font:14px system-ui;--pi-brand:#2462df;
        --pi-paper:white;--pi-surface:#f6f9fc;--pi-line:#d4dfec;--pi-ink:#1b354b;--pi-secondary:#476484;
        --work-tint:#ecf4ff;--work-action:#2462df;--work-on-action:white}#root{height:100vh;display:flex}
        ${styles}</style><div class="pi-app" data-workspace-mode="work"><div class="pi-content" data-work-studio id="root"></div></div>`);
      await page.addScriptTag({ content:fixture() });
      const byName = (name:string) => page.getByRole('button',{name,exact:true});
      const pick = byName('框选反馈');
      const frame = page.frameLocator('iframe');
      const text = page.getByRole('textbox',{name:'修改意见'});
      const position = () => frame.locator('main').evaluate(() =>
        [innerWidth,innerHeight,scrollY,document.querySelector('footer')!.getBoundingClientRect().bottom]);
      await pick.click();
      assert.equal(await page.locator('iframe').getAttribute('sandbox'), '');
      assert.equal(await frame.locator('script,iframe,[onclick]').count(), 0);
      const layer = page.locator('.work-area-overlay');
      await layer.hover();
      await page.evaluate("window.originalFrame=document.querySelector('iframe')");
      await page.mouse.wheel(0, 225);
      await page.waitForFunction("document.querySelector('iframe').srcdoc.includes('top:225px')");
      assert.equal(await page.evaluate("window.originalFrame.isConnected"),false,
        'a new offset must not navigate the current opaque iframe');
      await page.waitForTimeout(125);
      const before = await position();
      assert.equal(before[0],390);
      assert.equal(before[2],225);
      assert.equal(before[3],before[1]);
      await drag(page);
      await text.fill('手机端的报名按钮被底栏挡住了，请向上移。');
      await layer.hover();
      await page.evaluate(`
        window.mounts = 0;
        const layer = document.querySelector('.work-area-overlay');
        window.trace = new MutationObserver(rows => rows.forEach(row => {
          for(const node of row.addedNodes) if(node.tagName === 'IFRAME') window.mounts++;
        }));
        window.trace.observe(layer.parentElement,{childList:true});
        for (const deltaY of [40, 12, 68]) layer.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY}));
      `);
      await page.waitForFunction("document.querySelector('iframe').srcdoc.includes('top:345px')");
      assert.equal(await page.evaluate('window.trace.disconnect();window.mounts'),1);
      await page.evaluate("window.mount('other')");
      await layer.waitFor({state:'detached'});
      await page.evaluate('window.mount()');
      await text.waitFor();
      assert.match(await text.inputValue(), /请向上移/);
      assert.deepEqual(await position(),before);
      await page.setViewportSize({width:430,height:720});
      await page.waitForTimeout(90);
      assert.deepEqual(await position(),before);
      assert.ok(await page.locator('.work-page').evaluate(el=>el.scrollWidth <= el.clientWidth));
      if(process.env.FRIEND_AREA_EVIDENCE) await page.screenshot({path:process.env.FRIEND_AREA_EVIDENCE+'-narrow.png'});
      await page.setViewportSize({width:790,height:680});
      await page.waitForTimeout(90);
      if(process.env.FRIEND_AREA_EVIDENCE) await page.screenshot({path:process.env.FRIEND_AREA_EVIDENCE+'-wide.png'});
      await page.evaluate('window.version=2');
      await byName('加入草稿').click();
      await byName('重新框选').waitFor();
      assert.equal(await page.locator('.work-area-rect').count(),0);
      assert.equal(await page.evaluate('window.quoted.length'),0);
      assert.match(await text.inputValue(), /请向上移/);
      await byName('重新框选').click();
      assert.ok(await byName('加入草稿').isDisabled());
      await drag(page);
      await byName('加入草稿').click();
      await layer.waitFor({state:'detached'});
      assert.deepEqual(await page.evaluate('window.quoted.map(r=>[r.sessionId,r.path,r.viewportWidth,r.hash,r.scrollY])'),
        [['s','public/signup.html',390,'v2',225]]);
      // Reopening the draft in an already-mounted preview must navigate once.
      // Chromium may otherwise leave the just-created sandbox without layout.
      await page.evaluate(`
        window.version=3; window.reads=0; window.navigations=[];
        window.observer = new MutationObserver(records=>{
          for (const r of records) if (r.oldValue) window.navigations.push(r.oldValue.includes('scroll-snap-type'));
        });
        window.observer.observe(document.querySelector('#root'),{attributes:true,attributeFilter:['srcdoc'],attributeOldValue:true,subtree:true});
        window.mount('s',false,{...window.quoted[0],id:'old'});
      `);
      await frame.getByText('报名表 (3)').waitFor();
      assert.deepEqual(await page.evaluate('window.observer.disconnect(); [window.reads,window.navigations]'),[1,[]]);
      await drag(page);
      await byName('加入草稿').click();
      await layer.waitFor({state:'detached'});
      assert.deepEqual(await page.evaluate('window.quoted.map(r=>[r.id??null,r.hash])'),[[null,'v2'],['old','v3']]);
      await pick.click();
      await drag(page);
      await byName('取消框选').click();
      assert.equal(await page.evaluate('window.quoted.length'),2);
      await byName('预览操作').click();
      await byName('引用到对话').click();
      assert.equal(await page.evaluate('window.whole.length'),1);
      await page.evaluate("window.mount('s',true)");
      await frame.getByText('修改前',{exact:true}).click();
      assert.equal(await frame.locator('.fr-view-0').evaluate(() => innerWidth),390);
      await frame.getByText('修改后',{exact:true}).click();
      assert.equal(await frame.locator('.fr-view-1').evaluate(() => innerWidth),390);
      // The current-document action is not available inside a historical comparison.
      assert.equal(await pick.count(),0);
      await byName('预览方式').click();
      await page.getByRole('option',{name:'适应宽度',exact:true}).click();
      const fitWidth = await frame.locator('main').evaluate(() => innerWidth);
      assert.ok(fitWidth>390);
      await pick.click();
      await drag(page);
      await text.fill('核对宽屏');
      await byName('加入草稿').click();
      await layer.waitFor({state:'detached'});
      assert.equal(await page.evaluate('window.quoted[2].viewportWidth'),fitWidth);
      assert.equal(await frame.locator('.fr-view-1').evaluate(() => innerWidth),fitWidth);
      await byName('预览方式').click();
      await page.getByRole('option',{name:'手机预览',exact:true}).click();
      await page.getByLabel('网页预览宽度').selectOption('375');
      await pick.click();
      await drag(page);
      await text.fill('刷新前的意见');
      await page.evaluate('window.version=4');
      await byName('预览操作').click();
      await byName('重新读取预览').click();
      await byName('重新框选').waitFor();
      assert.equal(await text.inputValue(),'刷新前的意见');
      assert.equal(await page.locator('.work-area-rect').count(),0);
      await page.evaluate('window.version=3');
      await byName('预览操作').click();
      await byName('重新读取预览').click();
      await frame.getByText('报名表 (3)').waitFor();
      await byName('重新框选').waitFor();
      assert.equal(await frame.locator('main').evaluate(() => innerWidth),375);
      assert.equal(await page.evaluate('window.quoted.length'),3);
      await byName('取消框选').click();
      assert.deepEqual(net,[]);
      assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
  });
