// Standalone, isolated renderer check. Uses the real Work modules and synthetic View data,
// no Electron preload, test runner, terminal, account, filesystem bridge or network access.
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = process.argv[2] && resolve(process.argv[2]);
const root = fileURLToPath(new URL('..', import.meta.url));
if (dir) await mkdir(dir, {recursive:true});
const result = await build({
  stdin:{resolveDir:root, loader:'tsx', contents:`
    import {createRoot} from 'react-dom/client';
    import {WorkIssuePanel} from './src/pi/renderer/WorkIssuePanel';
    import {WorkTools} from './src/pi/renderer/WorkTools';
    import {FilePreview} from './src/pi/renderer/FilePreview';
    import './src/pi/renderer/work-air.css';
    import './src/pi/renderer/work-studio.css';
    import './src/pi/renderer/work-polish.css';
    const root = createRoot(document.querySelector('#app'));
    window.actions = [];
    window.fixture = (messages, session={},unresolved=[]) => {
      const view = {session:{id:'project',kind:'chat',workspace:'/project',...session},messages,pending:[],queue:[],tools:[],unresolved};
      const render = (path?,line?) => root.render(<>
        <WorkTools active extra={()=>{throw Error('unexpected tool')}} view={view} current={{tab:path?'files':'checks'}} terminal={false}
          toggleTerminal={()=>{throw Error('unexpected terminal')}} open={k=>k==='checks'&&render()} />
        <section className="work-diagnostics">
        {path ? <FilePreview sessionId="project" path={path} issueLine={line}
          prefs={{wrapFiles:true}} text={Array.from({length:60},(_,i)=>'export const entry'+(i+1)+' = true;').join('\\n')}/>
        : <WorkIssuePanel view={view}
          onLocate={(path,line)=>{actions.push(['locate',path,line]);render(path,line)}}
          onTrace={m=>actions.push(['trace',m.id])}
          onContinue={s=>actions.push(['continue',s])}/>}
        </section>
      </>);
      render();
    }
  `},
  bundle:true, write:false, outdir:'virtual', platform:'browser', jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},
});
const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text;
const css=result.outputFiles.find(f=>f.path.endsWith('.css')).text;
const b=await chromium.launch({channel:'chrome',headless:true});
const errors=[], evidence={browser:b.version(),mode:'Isolated offline React components · synthetic receipts',screens:[],errors};
try{
  const page=await b.newPage({offline:true,viewport:{width:510,height:700},reducedMotion:'reduce'});
  page.setDefaultTimeout(4000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>errors.push('unexpected request '+r.url().slice(0,40)));
  await page.setContent('<!DOCTYPE html><html lang="zh-CN"><style>body{margin:0;font:14px -apple-system,"PingFang SC",sans-serif}*{box-sizing:border-box}#app{display:flex;flex-direction:column;height:100vh}.work-nav{min-height:42px}button{font:inherit}</style><div class="pi-app" data-workspace-mode="work"><div id="app" class="pi-content" data-work-studio></div></div></html>');
  await page.addStyleTag({content:css});
  await page.addScriptTag({content:js});
  const mount=async(messages,session,unresolved)=>page.evaluate(([m,s,u])=>window.fixture(m,s,u),[messages,session,unresolved]);
  const screen=async name=>{
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    const size=await page.locator('.work-diagnostics').evaluate(el=>({panel:el.clientWidth,content:el.scrollWidth,height:el.scrollHeight}));
    assert.equal(size.panel,size.content);
    evidence.screens.push({name,...size});
    if(dir) await page.screenshot({path:join(dir,name+'.png')});
  };
  const click=async action=>page.locator('[data-issue-action="'+action+'"]').first().click();
  const user={id:'user',role:'user',at:10000,text:'保留桌面版，只调整手机端。'};
  const run={id:'test',role:'tool',tool:'run_tests',at:Date.UTC(2026,0,7,2,8),error:true,outcome:'error'};
  const failure=output=>({...run,text:JSON.stringify({output,status:'failed',exitCode:1})});
  const trace='FAIL tests/mobile.spec.ts:27\n at render (src/Signup.tsx:42:5)\n';
  const entry=failure(trace+JSON.stringify({viewport:{width:390,height:844},boundingBox:{x:24,y:780,width:342,height:44},expected:'44px',actual:'26px'})+'\nLog text not for drafts <button>FAKE</button>');
  await mount([user,entry]);
  await page.locator('.wi-region svg').waitFor();
  assert.equal(await page.locator('.wi-region svg').getAttribute('viewBox'),'0 0 390 844');
  assert.equal(await page.locator('[data-issue-action=locate]').count(),2);
  assert.ok((await page.locator('.wi-request').innerText()).includes('只调整手机端'));
  assert.equal(await page.locator('.wi-values b').last().textContent(),'26px');
  await screen('01-region');
  assert.deepEqual(await page.evaluate(()=>window.actions),[]);
  assert.equal(await page.locator('.wi-more pre').isVisible(),false);
  await page.locator('.wi-more summary').click();
  assert(await page.locator('.wi-more pre').isVisible());
  await click('trace');await page.locator('.wi-more summary').click();await click('continue');
  const actions=await page.evaluate(()=>window.actions);
  assert.equal(actions.length,2);assert.deepEqual(actions[0],['trace','test']);
  assert.equal(actions[1][0],'continue');assert.match(actions[1][1],/src\/Signup.tsx.*42/);
  assert.doesNotMatch(actions[1][1],/FAKE|Log text|viewport|390|<button>/);
  await page.locator('[data-issue-action=locate]').last().click();
  await page.locator('[data-n="42"].work-issue-line').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.actions.at(-1)),['locate','src/Signup.tsx',42]);
  await screen('02-located');
  await page.locator('[data-work-tool=checks]').click();
  await page.locator('.wi-region').waitFor();
  await page.setViewportSize({width:320,height:730});
  await page.locator('.work-diagnostics').evaluate(el=>el.scrollTop=0);
  await page.evaluate(()=>document.documentElement.style.colorScheme='dark');
  await screen('03-dark-narrow');
  await mount([user,failure(trace+'Expected: 48px\nReceived: 34px')]);
  await page.locator('.wi-region').waitFor({state:'detached'});
  assert.equal(await page.locator('.wi-values b').first().textContent(),'48px');
  await screen('04-no-coordinates');
  await mount([user,entry],{},[{target:'run_tests',id:'wait',at:10500}]);
  await page.getByText(/会话中仍有待核实/).waitFor();
  assert.equal(await page.locator('[data-issue-action=continue]').count(),0);
  assert.equal(await page.locator('[data-issue-action=locate]').count(),2);
  await screen('04b-unresolved');
  await mount([user,failure('FAIL src/'+('very-long-'.repeat(14))+'component.ts:88')]);
  await page.getByText(/very-long/).first().waitFor();
  await screen('04c-long-path');
  const onlyLine=failure('src/Button.tsx(14,4): error TS2322: invalid');
  await mount([user,onlyLine]);await page.getByText('TS2322',{exact:true}).waitFor();
  assert.equal(await page.locator('.wi-values, .wi-region').count(),0);await screen('05-code');
  await mount([user,failure('private/keys.json:123\n../../elsewhere.ts:55\n<script>bad()</script>')]);
  await page.locator('.wi-related').waitFor({state:'detached'});
  const exposed=await page.locator('.work-issue').innerText();
  assert.doesNotMatch(exposed,/keys.json|elsewhere|<script>|bad\(/);
  await page.setViewportSize({width:510,height:700});
  const done={...run,id:'second',error:false,outcome:'ok',text:JSON.stringify({status:'passed',output:'ok',exitCode:0})};
  await mount([user,entry,done]);await page.locator('[data-issue-status=passed]').waitFor();
  assert.equal(await page.locator('.wi-region, [data-issue-action=continue]').count(),0);
  await screen('06-retest');
  await page.getByLabel('切换检查记录').selectOption({index:1});
  await page.locator('.wi-history').waitFor();
  assert.equal(await page.locator('[data-issue-action=continue]').count(),0);
  await mount([user,entry],{managed:true});
  await page.locator('.wi-empty').waitFor();
  assert.doesNotMatch(await page.locator('.work-issue').innerText(),/手机|Signup|26px/);
  await mount([user,{...entry,priorWorkspace:true}],{id:'next',workspace:'/other'});
  await page.getByText('还没有检查记录').waitFor();await screen('07-empty');
  assert.equal(await page.evaluate(()=>window.actions.length),3);
  assert.deepEqual(errors,[]);evidence.passed=true;
}finally{
  if(dir) await writeFile(join(dir,'ui.json'),JSON.stringify(evidence,null,2)+'\n');
  console.log(JSON.stringify(evidence));await b.close();
}
