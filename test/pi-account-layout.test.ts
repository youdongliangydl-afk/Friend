import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { build, type BuildOptions } from 'esbuild';
import { chromium, type Locator, type Page } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const output = process.env.FRIEND_STYLE_OUTPUT;

// Load the complete renderer CSS in production order. Importing only the account
// component misses the surrounding preferences form rules that caused the bug.
async function bundle() {
  const options: BuildOptions = {
    bundle: true, write: false, outdir: 'out', platform: 'browser', target: 'chrome138',
    jsx: 'automatic', minify: true,
    define: { 'process.env.NODE_ENV': '"production"', __FRIEND_VERSION__: '"local"', __PI_VERSION__: '"local"' },
    loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.svg': 'dataurl' },
  };
  const full = await build({ ...options, entryPoints: { renderer: 'src/pi/renderer/main.tsx' }, format: 'esm', splitting: true });
  const fixture = await build({ ...options, format: 'iife', stdin: {
    loader: 'tsx', resolveDir: join(process.cwd(), 'src/pi/renderer'), contents: `
      import {createRoot} from 'react-dom/client';
      import {SettingsPanel} from './SettingsPanel';
      import {FirstConnection} from './FirstConnection';
      const catalog=Array.from({length:12},(_,i)=>({id:'sample-'+i,denied:i===1}));
      const account={company:'custom',accountId:'local',label:'本机目录',baseUrl:'https://fixture.invalid',
        api:'openai-completions',provider:'custom',method:'key',state:'active',region:'本机',profiles:[],catalog};
      const settings={permission:'ask',defaultMode:'steer',
        // Only manual profiles expose a menu visibility switch in the service overview.
        profiles:[{id:'manual',model:'fixture',provider:'custom',baseUrl:'https://manual.invalid/v1',api:'openai-completions'}],
        webProvider:'duckduckgo',webConfigured:false,
        modelAccounts:{services:[account],defaults:{}}};
      const act=async a=>{
        if(a.op==='manage')return {account,catalog};
        if(a.op==='cancel')return {};
        throw Error('Unexpected action '+a.op);
      };
      const noop=()=>{};
      window.friendPi={act,loginItem:async()=> 'off'};
      const root=createRoot(document.getElementById('root'));
      let serial=0;
      window.show=view=>root.render(view==='first'
        ? <FirstConnection key={++serial} settings={settings} onDone={noop}/>
        : <SettingsPanel key={++serial} settings={settings} sessions={[]} target={view} act={act}
            onOpenPersonal={noop} onOpenSession={noop} onStartAgent={noop} onSkillDraft={noop} onClose={noop}/>);
    `,
  }});
  return {
    css: full.outputFiles!.find(f=>f.path.endsWith('/renderer.css'))!.text,
    js: fixture.outputFiles!.find(f=>f.path.endsWith('.js'))!.text,
  };
}

async function sizes(inputs: Locator) {
  return inputs.evaluateAll(nodes => nodes.map(el => {
    const {width,height}=el.getBoundingClientRect();
    return [width,height];
  }));
}
async function verifyForm(stack: Locator) {
  const submit=stack.getByRole('button',{name:'获取模型'});
  await submit.scrollIntoViewIfNeeded();
  assert.ok(await submit.evaluate(el=>{
    const rect=el.getBoundingClientRect();
    const scroll=el.closest('.pref-scroll') ?? el.closest('.ma-body')!;
    const clip=scroll.getBoundingClientRect();
    return el.scrollWidth<=el.clientWidth+1 && rect.bottom<=clip.bottom+1 && rect.top>=clip.top-1 &&
      scroll.scrollWidth<=scroll.clientWidth+1;
  }),'submit must be reachable inside the scrollable form');
}
async function shot(page: Page, name: string) {
  if (output) await page.screenshot({path:join(output, name+'.png'), animations:'disabled'});
}

test('model forms in the actual settings window and first connection', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for layout tests', timeout: 90_000,
}, async t => {
  const {css,js} = await bundle();
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--use-mock-keychain']});
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:1312,height:880}});
  p.setDefaultTimeout(4000);
  const errors:string[]=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('https://fixture.invalid/',route=>route.fulfill({contentType:'text/html; charset=utf-8',
    body:'<!doctype html><html lang="zh-CN" data-appearance-style="air" data-appearance-period="light"><body><div id="root"></div></body></html>'}));
  await p.goto('https://fixture.invalid/');
  await p.addStyleTag({content:css});
  await p.addScriptTag({content:js});
  const show=async(view:string)=>p.evaluate(async v=>{
    Reflect.get(window,'show')(v);
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  },view);
  const button=(name:string|RegExp)=>p.getByRole('button',{name,exact:typeof name==='string'});
  const stack=p.locator('.ma-root');
  const open=async(first:boolean)=>{
    await show(first?'first':'model');
    if(!first)await button(/添加服务/).click();
    await stack.locator('.ma-tiles').waitFor();
  };
  for(const first of [false,true]){
    for(const [width,height] of [[1312,880],[900,680],[720,544]]){
      await t.test((first?'first':'settings')+' '+width,async()=>{
        await p.setViewportSize({width,height});
        await p.emulateMedia({colorScheme:width===900?'dark':'light'});
        await open(first);
        const tile=button(/MiniMax/);
        await tile.focus();
        await p.keyboard.press('Enter');
        const back=stack.getByRole('button',{name:'返回',exact:true});
        const radios=stack.getByRole('radio');
        await radios.first().waitFor();
        const dimensions=await sizes(radios);
        const top=await back.evaluate(el=>{
          const rect=el.getBoundingClientRect(),style=getComputedStyle(el);
          const scroll=el.closest('.pref-scroll')?.getBoundingClientRect().top??0;
          return rect.top-scroll-parseFloat(style.outlineWidth)-parseFloat(style.outlineOffset);
        });
        const rows=await stack.locator('.mmx-choice').evaluateAll(labels=>labels.map(label=>{
          const rect=label.getBoundingClientRect(),text=label.querySelector('span')!.getBoundingClientRect();
          return {height:rect.height,text:text.width,inside:text.right<=rect.right+1};
        }));
        t.diagnostic(JSON.stringify({width,first,dimensions,top,rows}));
        await shot(p,(first?'first':'settings')+'-'+width);
        assert.deepEqual(dimensions,Array(4).fill([16,16]));
        assert.ok(rows.every(r=>r.inside&&r.text>=38&&r.height<=90));
        assert.ok(top>=0,'back focus ring clipped');
        assert.ok(await back.evaluate(el=>el===document.activeElement));
        const submit = button('继续浏览器授权');
        await submit.scrollIntoViewIfNeeded();
        assert.ok(await submit.evaluate(el=>{
          const r=el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
        }));
        await radios.first().focus();await p.keyboard.press('ArrowRight');
        assert.ok(await p.getByRole('radio',{name:'国际站'}).isChecked());
        await radios.last().check();
        await button('设置标准 API').click();
        await stack.locator('input[type=password]').waitFor();
        await verifyForm(stack);
        await p.keyboard.press('Escape');await radios.first().waitFor();
        await p.keyboard.press('Escape');await tile.waitFor();
        assert.ok(await tile.evaluate(el=>el===document.activeElement));
      });
    }
  }
  await t.test('preferences keep the segmented follow-up radios and the original switch size',async()=>{
    await show('general');
    const choices=p.locator('.pi-followup-choices input[type=radio]');
    await choices.first().waitFor();
    const toggle=p.locator('.pi-settings-panel .pref-switch:visible').first();
    t.diagnostic(JSON.stringify({followUp:await sizes(choices),toggle:await sizes(toggle)}));
    assert.deepEqual(await sizes(toggle),[[35,20]]);
    // Compact settings hide native inputs and draw the segments on their labels.
    assert.deepEqual(await sizes(choices),[[1,1],[1,1]]);
    assert.deepEqual(await choices.evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el).opacity)),['0','0']);
    assert.ok(await choices.first().isChecked());
    const segments=p.locator('.pi-followup-choices label');
    assert.equal(await segments.count(),2);
    for(const segment of await segments.all()){
      await segment.scrollIntoViewIfNeeded();
      assert.ok(await segment.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.width>=28 && r.height>=20 && el.scrollWidth<=el.clientWidth+1 &&
          el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      }));
    }
  });
  await t.test('model catalog preserves checkbox size, selection and disabled rows',async()=>{
    await show('model');
    const toggle=stack.locator('.pref-switch');
    assert.deepEqual(await sizes(toggle),[[35,20]]);
    await button(/本机目录/).click();
    await button('管理模型').click();
    const check=stack.locator('.ma-list input[type=checkbox]');
    await check.first().waitFor();
    t.diagnostic(JSON.stringify({catalog:await sizes(check.first())}));
    assert.deepEqual(await sizes(check),Array(12).fill([16,16]));
    await check.first().focus();await p.keyboard.press('Space');
    assert.ok(await check.first().isChecked());
    assert.ok(await check.nth(1).isDisabled());
    await button('下一步').scrollIntoViewIfNeeded();
    assert.ok(await button('下一步').isEnabled());
  });
  for(const first of [false,true]){
    await t.test('all API forms and custom address disclosure, '+(first?'first':'settings'),async()=>{
      await open(first);
      for(const company of ['OpenAI','DeepSeek','智谱 GLM','Kimi','火山方舟','自定义连接']){
        const tile=stack.locator('.ma-tile').filter({hasText:company}).first();
        await tile.click();
        if(company==='OpenAI')await button(/使用 API Key/).click();
        const endpoint=stack.locator('input[type=url]');
        await endpoint.waitFor();
        assert.ok(await endpoint.evaluate(el=>el.getBoundingClientRect().width>100));
        if(company==='自定义连接'){
          await endpoint.fill('https://gateway.invalid/v1');
          const agree=stack.getByRole('checkbox');
          await agree.waitFor();
          assert.deepEqual(await sizes(agree),[[16,16]]);
          await agree.check();
          assert.ok(await agree.isChecked());
          await button('添加请求头').click();
          await shot(p,first?'custom-first':'custom-settings');
        }
        await verifyForm(stack);
        await stack.getByRole('button',{name:'返回',exact:true}).click();
        if(company==='OpenAI')await stack.getByRole('button',{name:'返回',exact:true}).click();
        await tile.waitFor();
      }
    });
  }
  assert.deepEqual(errors,[]);
});
