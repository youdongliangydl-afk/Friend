// Offline component-only replay. The default is server-side markup and
// callback tests. Only the explicit --capture path needs headless Chrome.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { capture:{type:'boolean'},out:{type:'string'} } });
const root = resolve(import.meta.dirname, '..');
if (!values.capture) {
  execFileSync(process.execPath, ['--import','tsx','--test','test/freefall-note-ui.test.ts'],
    {cwd:root,stdio:'inherit'});
  process.exit(0);
}
assert.ok(values.out,'Supply a fresh --out directory for isolated screenshots');
const out=resolve(values.out);
mkdirSync(out,{recursive:true});
const {build}=await import('esbuild');
const {chromium}=await import('playwright-core');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const {outputFiles,metafile}=await build({
  absWorkingDir:root,write:false,bundle:true,jsx:'automatic',platform:'browser',metafile:true,outdir:'fixture',
  stdin:{loader:'tsx',resolveDir:root,contents:`
    import {createRoot} from 'react-dom/client';
    import './src/pi/renderer/app.css';
    import './src/pi/renderer/app-chat.css';
    import './src/pi/renderer/assistant-shell.css';
    import './src/pi/renderer/appearance-palettes.css';
    import {FreefallFixture,installFreefallFixture} from './test/freefall-fixture';
    import './src/pi/renderer/freefall.css';
    import './src/pi/renderer/freefall-review.css';
    const log = window.log = [];
    const event = key => log.push(key);
    installFreefallFixture(event);
    createRoot(document.querySelector('main')).render(<FreefallFixture scene={window.scene} onEvent={event}/>);
  `},
});
const report={inputs:Object.keys(metafile.inputs).filter(k=>k.startsWith('src/')||k.startsWith('test/')),
  rendered:Object.fromEntries(outputFiles.map(f=>[f.path.split('/').pop(),hash(f.contents)])),errors:[],frames:[],passed:false};
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking','--use-mock-keychain']});
const frames=[
  ['Q103',614,'.pv-bar:has(.ff-call-request)'],['Q105',622,'.pa-freefall:has(.ff-takeover)'],
  ['Q106',620,'.pa-freefall:has(.ff-recheck)'],['Q107',532,'.pa-freefall:has(.ff-length)'],
];
try {
  for (const theme of ['light','dark']) for (const [scene,width,selector] of frames) {
    const size=theme==='light'?width:356;
    const page=await browser.newPage({ viewport:{width:size,height:720},deviceScaleFactor:2,
      reducedMotion:'reduce',colorScheme:theme,offline:true });
    page.setDefaultTimeout(6500);
    page.on('pageerror',err=>report.errors.push(err.message));
    await page.route('**/*',route=>{report.errors.push('unexpected request');return route.abort()});
    await page.setContent('<main class="pi-app pi-assistant-page" style="display:block;min-width:0;width:100%;height:100vh;background:var(--pi-paper)"></main>');
    await page.evaluate(({scene,theme})=>{
      window.scene=scene;
      document.documentElement.dataset.theme=theme;
      document.documentElement.dataset.appearanceStyle='neutral';
    },{scene,theme});
    for(const f of outputFiles) if(f.path.endsWith('.css'))await page.addStyleTag({content:f.text});
    await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text});
    const surface=page.locator(selector);
    const button=name=>page.getByRole('button',{name,exact:true});
    const events=()=>page.evaluate(()=>window.log);
    await surface.waitFor();
    await page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))});
    const geometry=await surface.evaluate(el=>({width:el.clientWidth,height:el.clientHeight,
      overflow:el.scrollWidth-el.clientWidth,copy:el.innerText.slice(0,110)}));
    assert.ok(geometry.overflow<=1,JSON.stringify(geometry));
    assert.deepEqual(await events(),[]);
    const filename=scene+(theme==='light'?'':'-dark')+'.png';
    const pixels=await surface.screenshot({path:join(out,filename),scale:'device',animations:'disabled'});
    let expected;
    if (scene==='Q103') {
      assert.match(geometry.copy,/已听到你的请求.*等你确认，尚未操作/s);
      await button('查看请求').click();
      await page.waitForFunction(()=>document.querySelector('.pi-chat-scroll').scrollTop>0);
      assert.deepEqual(await events(),[]);
      await button('取消').click();
      expected='stop';
    } else if(scene==='Q105') {
      assert.ok(!await page.locator('.ff-compact-permission').isVisible());
      assert.match(geometry.copy,/尚未停止.*通话中/s);
      await button('立即停止').click();
      expected='stop';
    } else if (scene==='Q106') {
      assert.match(geometry.copy,/原许可已结束.*活动日历.*向下滚动一页/s);
      assert.ok(await button('单独恢复通话').isVisible());
      if(theme==='light') {
        await button('仅允许本次').click();
        expected='allow-once';
      } else {
        await button('单独恢复通话').click();
        expected='resume';
      }
    } else {
      const body=surface.locator('.ff-preview bdi');
      const stats=await body.evaluate(el=>({length:Array.from(el.textContent).length,
        weight:getComputedStyle(el).fontWeight,lines:el.clientHeight/parseFloat(getComputedStyle(el).lineHeight)}));
      assert.deepEqual(stats,{length:800,weight:'400',lines:5});
      await button('跳到末尾').click();
      await button('跳到开头').waitFor();
      await body.press('Home');
      await button('跳到末尾').waitFor();
      await button('展开全文').click();
      assert.ok(await body.evaluate(el=>el.scrollHeight<=el.clientHeight+1));
      await button('收起全文').click();
      assert.deepEqual(await events(),[]);
      await button('允许后续操作').click();
      expected='allow-session';
    }
    assert.deepEqual(await events(),[expected]);
    report.frames.push({scene,theme,filename,sha256:hash(pixels),geometry,expected});
    await page.close();
  }
  assert.deepEqual(report.errors,[]);
  report.passed=true;
}finally{
  await browser.close();
  writeFileSync(join(out,'review.json'),JSON.stringify(report,null,2));
  console.log({passed:report.passed,frames:report.frames.length,errors:report.errors});
}
