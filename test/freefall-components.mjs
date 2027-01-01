// Isolated rendering only. There is no application preload, device, permission or model.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const out = values.out;
if (out) mkdirSync(out, { recursive: true });
const { outputFiles } = await build({
  bundle:true, write:false, jsx:'automatic', platform:'browser', outdir:'fixture',
  stdin:{ loader:'tsx', resolveDir:resolve(import.meta.dirname, '../src/pi/renderer'), contents:`
    import { createRoot } from 'react-dom/client';
    import './app.css';
    import './app-chat.css';
    import './settings-panel.css';
    import './personal-voice.css';
    import './freefall.css';
    import './freefall-review.css';
    import { FreefallControls, FreefallMessageSlot, FreefallSessionDock } from './FreefallControls';
    import { DoroMacSettings } from './DoroMacSettings';
    import { ComputerPauseHint } from './ComputerPauseHint';
    const root = createRoot(document.querySelector('main'));
    const calls = window.calls = [];
    const note = { id:'u', role:'user' };
    const grant = { token:'grant-id', title:'调查表', app:'记事簿', actions:['输入文字'] };
    const state = { policy:{control:'off',mail:'off',visual:false}, sharedDesktop:false, freefallReady:true,
      inputPosting:false, inputMonitoring:true, accessibility:true, screenCapture:false, paused:false };
    window.friendPi = { doroMac:async arg => {
      calls.push([arg.action,arg.allowSimilar??false]);
      if (arg.action === 'halt') state.paused = true;
      else if (arg.action === 'save') {
        Object.assign(state.policy, arg.patch);
        if (!Object.keys(arg.patch).length) state.paused = false;
      }
      return {...state};
    }};
    window.settings = () => root.render(<div className="pref-scroll" style={{height:'100%'}}>
      <DoroMacSettings ownerId="p" /></div>);
    window.hint = draft => root.render(<div className="pi-manager-chat">
      <ComputerPauseHint draft={draft} open={() => calls.push(['settings'])}/><textarea readOnly value={draft}/></div>);
    window.review = (mode,phase='confirm',long=false,token='token') => {
      const active = !['ended','none'].includes(mode);
      const call = {active, state:{mode,label:'通话已结束',subtitle:mode==='transcribing'?'我来接手。':''},
        call:key=>calls.push([key]), revealChat:()=>window.review('waiting',phase,long,token)};
      const activity = {...grant,token,phase,entryId:note.id,voice:active,bundle:'dev.notes',
        similarAction:'输入文字',action:'输入一行',input:long?'观察'.repeat(399)+'结论':'加一行记录',rechecked:mode==='muted'};
      root.render(<div className="pi-manager-chat" style={{display:'flex',flexDirection:'column',height:'100%',padding:12}}>
        {phase==='active'&&<FreefallSessionDock ownerId="p" grant={grant}/>}
        <FreefallControls key={token} ownerId="p" activity={activity} call={call} messages={[note]}/>
        <div className="pi-chat-scroll" style={{flex:1,overflow:'auto'}}>
          <div style={{height:850}}/>
          <FreefallMessageSlot message={note}/>
        </div>
        <button className="pi-jump-latest" aria-label="回到最新消息" onClick={()=>calls.push(['latest'])}>↓</button>
        {mode==='focus'?<div data-freefall-focus=""/>:<div data-freefall-dock=""/>}
        {active&&mode!=='focus'&&<section className="pv-bar" data-voice={mode}>
          <div className="pv-row">通话中</div><div data-freefall-status=""/>
        </section>}
        {mode==='ended'&&<div className="pv-note">通话已结束</div>}
      </div>);
    };
  `},
});
const browser = await chromium.launch({ headless:true, executablePath:process.env.CHROME_PATH ||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args:['--disable-background-networking','--use-mock-keychain'] });
const errors = [], checks = [];
try {
  const page = await browser.newPage({ viewport:{ width:700,height:620 } });
  page.setDefaultTimeout(6000);
  await page.route('**/*', route=>{errors.push('network');return route.abort()});
  page.on('pageerror', e=>errors.push(e.message));
  await page.setContent('<main class="pi-app pi-assistant-page" style="display:block;height:100vh;min-width:0;background:var(--pi-paper)"></main>');
  for (const file of outputFiles) if (file.path.endsWith('.css')) await page.addStyleTag({ content:file.text });
  await page.addScriptTag({ content:outputFiles.find(file=>file.path.endsWith('.js')).text });
  const shot = async name => {if (out) await page.screenshot({path:join(out,name+'.png')})};
  const btn = name => page.getByRole('button',{name,exact:true});
  const calls = () => page.evaluate(()=>window.calls.splice(0));
  const see = (mode,phase,long,token) => page.evaluate(args=>window.review(...args),[mode,phase,long,token]);
  await page.evaluate(()=>window.settings());
  await btn('暂停电脑操作').waitFor();
  assert.match(await page.locator('.ff-system').innerText(),/未授权/);
  await shot('settings');
  await btn('Freefall 前台操作').click();
  assert.match(await page.locator('.mac-option-body:visible').innerText(),/同时开启窗口操作/);
  assert.doesNotMatch(await page.locator('.mac-option-body:visible').innerText(),/首次需确认|接手键鼠/);
  assert.ok(await page.getByRole('switch',{name:'Freefall 前台操作'}).isEnabled());
  await shot('settings-foreground');
  await page.setViewportSize({width:360,height:620});
  await btn('系统权限').click();
  assert.equal((await page.locator('.ff-system').innerText()).match(/键鼠控制未授权/g)?.length,1);
  assert.doesNotMatch(await page.locator('.mac-option-body:visible').innerText(),/请在.*隐私与安全性/);
  assert.ok(await btn('刷新权限').isVisible());
  assert.ok(await btn('在访达中显示待授权应用').isVisible());
  assert.ok(await page.locator('.mac-option-body:visible').evaluate(n=>n.scrollWidth<=n.clientWidth+1));
  await shot('settings-system-narrow');
  await btn('系统权限').click();
  await page.setViewportSize({width:700,height:620});
  await page.locator('.pref-scroll').evaluate(e=>{e.scrollTop=e.scrollHeight});
  assert.ok((await btn('暂停电脑操作').boundingBox()).y<80);
  await btn('暂停电脑操作').click();
  await btn('解除暂停').waitFor();
  assert.match(await page.locator('.ff-header').innerText(),/电脑操作已暂停/);
  await shot('paused');
  await btn('解除暂停').click();
  await btn('暂停电脑操作').waitFor();
  assert.deepEqual(await calls(),[['read',false],['halt',false],['save',false]]);
  checks.push('settings, sticky pause, all off, no permissions');
  for (const [draft,visible] of [['如何在记事簿输入文字？',false],['打开原表',false],['请在记事簿里输入下周计划。',true]]) {
    await page.evaluate(draft=>window.hint(draft),draft);
    await page.waitForFunction(d=>document.querySelector('textarea')?.value===d,draft);
    assert.equal(await btn('查看设置').isVisible(),visible);
  }
  await btn('查看设置').click();
  assert.equal(await page.locator('textarea').inputValue(),'请在记事簿里输入下周计划。');
  assert.deepEqual(await calls(),[['settings']]);
  checks.push('draft preserved and questions not interrupted');
  await see('waiting');
  await btn('查看请求').click();
  assert.equal(await page.getByRole('checkbox').count(),0);
  assert.ok(await btn('允许后续操作').isEnabled());
  assert.equal(await page.locator('.pa-freefall-allow').count(),1);
  assert.doesNotMatch(await page.locator('.pa-freefall').innerText(),/两分钟/);
  await shot('waiting');
  await see('focus');
  await btn('回原句核对').waitFor();
  assert.match(await page.locator('.ff-reminder').innerText(),/调查表.*\s.*加一行记录/);
  await btn('回原句核对').click();
  await btn('查看请求').waitFor();
  assert.deepEqual(await calls(),[]);
  await btn('仅允许本次').click();
  assert.deepEqual(await calls(),[['freefallAllow',false]]);
  checks.push('request, focus, original message, explicit single use');
  await see('transcribing','active');
  await btn('立即停止').waitFor();
  assert.match(await page.locator('.ff-state').innerText(),/正在操作/);
  assert.deepEqual(await calls(),[]);
  await shot('partial');
  await btn('立即停止').click();
  assert.deepEqual(await calls(),[['freefallStop',false]]);
  await see('listening','stopping');
  await page.locator('[data-phase=stopping]').waitFor();
  assert.doesNotMatch(await page.locator('.ff-state').innerText(),/已交还/);
  await see('listening','stopped');
  await page.locator('[data-phase=stopped]').waitFor();
  assert.match(await page.locator('.ff-state').innerText(),/操作已停止/);
  assert.ok(await page.locator('.pv-bar').isVisible());
  checks.push('partial, stop, stopping, confirmed receipt, call continues');
  await see('muted','confirm',false,'recheck');
  await page.locator('[data-phase=confirm] .ff-call-privacy').scrollIntoViewIfNeeded();
  await btn('恢复通话').waitFor();
  await shot('recheck');
  await btn('允许后续操作').click();
  assert.deepEqual(await calls(),[['freefallAllow',true]]);
  await see('listening','active',false,'recheck');
  await page.getByRole('button',{name:/^撤销授权/}).click();
  assert.deepEqual(await calls(),[['freefallRevoke',false]]);
  await see('listening','stopped',false,'recheck');
  await page.locator('[data-phase=stopped]').waitFor();
  checks.push('rechecked grant does not unmute, explicit revoke');
  for (const [width,theme] of [[560,'light'],[392,'dark']]) {
    await page.setViewportSize({width,height:650});
    await page.evaluate(theme=>{ document.documentElement.dataset.theme=theme; },theme);
    await see('ended','confirm',true,theme);
    const field = page.locator('.ff-preview bdi');
    await field.waitFor();
    await page.locator('.pi-chat-scroll').evaluate(el=>{el.scrollTop=0});
    await btn('回到原句核对').waitFor();
    assert.match(await page.locator('.ff-reminder').innerText(),/输入 800 字/);
    await shot('return-'+theme);
    await btn('回到最新消息').click();
    await btn('回到原句核对').click();
    await page.locator('.ff-reminder').waitFor({state:'hidden'});
    assert.deepEqual(await calls(),[['latest']]);
    const lines=()=>field.evaluate(el=>el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
    assert.equal(await lines(),5);
    assert.equal(await field.evaluate(el=>getComputedStyle(el).fontWeight),'400');
    assert.equal((await field.innerText()).length,800);
    await shot('long-'+theme);
    await btn('跳到末尾').click();
    await btn('跳到开头').waitFor();
    assert.ok(await field.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<2));
    await field.press('Home');
    await btn('跳到末尾').waitFor();
    await btn('展开全文').click();
    assert.ok(await lines()>5);
    await btn('收起全文').click();
    assert.equal(await lines(),5);
    assert.ok(await btn('允许后续操作').isEnabled());
    assert.equal(await page.locator('.pa-freefall').evaluate(e=>e.scrollWidth<=e.clientWidth+1),true);
    assert.deepEqual(await calls(),[]);
    await btn('取消').click();
    assert.deepEqual(await calls(),[['freefallStop',false]]);
    checks.push(theme+' five complete lines, end, Home, expand, collapse, no implicit grant');
  }
  assert.deepEqual(errors,[]);
} finally {
  console.log({checks,errors});
  if (out) writeFileSync(join(out,'components.json'), JSON.stringify({checks,errors},null,2));
  await browser.close();
}
