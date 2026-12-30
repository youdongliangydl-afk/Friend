import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath=process.env.FRIEND_STYLE_BROWSER;
test('account editor restores its exact trigger, dialogs stay modal and bulk selection excludes denied models', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer',
  timeout: 60_000,
},async t=>{
  const bundle=await build({
    bundle:true,platform:'browser',format:'iife',jsx:'automatic',write:false,outdir:'out',
    stdin:{resolveDir:process.cwd()+'/src/pi/renderer',loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {AccountServices} from './AccountServices';
      import {FirstConnection} from './FirstConnection';
      const catalog=Array.from({length:16},(_,i)=>({
        id:'fixture-'+i,denied:i===2,
        ...(i===15?{contextWindow:65536,maxOutputTokens:8192,reasoningEffortLevels:['low','high'],supportsImages:true}:{}),
      }));
      const account={company:'custom',accountId:'local',label:'测试网关',baseUrl:'https://fixture.invalid',
        api:'openai-completions',provider:'custom',method:'key',state:'active',region:'本机',profiles:[],catalog};
      const settings={profiles:[],modelAccounts:{services:[account],defaults:{}}};
      window.actions=[];
      window.friendPi={act:async a=>{
        window.actions.push(a.op);
        if(a.op==='manage')return {account,catalog};
        if(a.op==='catalog')return {catalog:catalog.map(x=>({...x,denied:false}))};
        throw Error('Unexpected request');
      }};
      const root=createRoot(document.querySelector('main'));
      window.firstRun=()=>root.render(<FirstConnection settings={{...settings,modelAccounts:{services:[],defaults:{}}}} onDone={async()=>{}}/>);
      root.render(<AccountServices settings={settings}/>);
    `},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--use-mock-keychain']});
  t.after(()=>browser.close());
  const p=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:900,height:680}});
  p.setDefaultTimeout(6000);
  const errors:string[]=[];
  p.on('pageerror',e=>errors.push(e.message));
  // A local, intercepted secure origin provides the same crypto API as the desktop renderer.
  await p.route('https://fixture.invalid/',r=>r.fulfill({contentType:'text/html; charset=utf-8',
    body:'<button>设置后退</button><main></main><button>关闭设置</button>'}));
  await p.goto('https://fixture.invalid/');

  await p.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.css'))!.text});
  await p.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
  const button=(name:string)=>p.getByRole('button',{name,exact:true});
  await p.locator('.ma-tile').click();
  await button('更换账号').click();
  const dialog=p.getByRole('alertdialog');
  const focused=()=>p.evaluate(()=>document.activeElement?.textContent);
  assert.equal(await focused(),'取消');
  for(const [key,label]of [['Tab','继续换号'],['Tab','取消'],['Shift+Tab','继续换号'],['Shift+Tab','取消']]){
    await p.keyboard.press(key);
    assert.equal(await focused(),label);
    assert.ok(await dialog.evaluate(el=>el.contains(document.activeElement)));
  }
  await p.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  assert.equal(await focused(),'更换账号');
  assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),[]);
  await button('管理模型').click();
  await p.waitForTimeout(100);
  assert.deepEqual(errors,[]);
  const last=p.locator('.ma-item').last().getByRole('button',{name:'编辑',exact:true});
  for(const action of ['escape','tab','back']){
    await last.focus();await p.keyboard.press('Enter');
    await p.locator('.account-editor').waitFor();
    assert.ok(await p.locator('.account-editor input:focus').count());
    if(action==='escape'){
      const editor=p.locator('.account-editor');
      assert.equal(await editor.getByRole('spinbutton',{name:'上下文窗口',exact:true}).inputValue(),'65536');
      assert.equal(await editor.getByRole('spinbutton',{name:'最大输出',exact:true}).inputValue(),'8192');
      for(const name of ['推理等级','图片附件']){
        assert.equal(await editor.getByRole('group',{name,exact:true}).count(),1);
      }
      assert.doesNotMatch(await editor.innerText(),/服务商目录|手动设置|会话默认/);
    }
    if(action==='tab')await p.keyboard.press('Tab');
    if(action==='back')await button('返回').click();
    else await p.keyboard.press('Escape');
    await last.waitFor();assert.ok(await last.evaluate(el=>el===document.activeElement));
  }
  await button('全选').click();
  const checked=()=>p.locator('.ma-list input:checked').count();
  assert.equal(await checked(),15);
  assert.ok(await p.locator('.ma-list input').nth(2).isDisabled());
  await button('取消全选').click();assert.equal(await checked(),0);
  const draft=p.locator('.ma-list input').first();
  await draft.check();
  assert.equal(await checked(),1);
  await button('查看原因').click();assert.match(await dialog.innerText(),/fixture-2.*暂不可用.*刷新目录/);
  await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  assert.equal(await focused(),'查看原因');
  assert.ok(await draft.isChecked());
  assert.equal(await checked(),1);
  assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),['manage']);
  await draft.uncheck();
  await button('查看原因').click();
  await dialog.getByRole('button',{name:'刷新目录'}).click();
  await button('查看原因').waitFor({state:'hidden'});
  await button('全选').click();assert.equal(await checked(),16);
  const filter=p.getByRole('searchbox');
  await filter.fill('fixture-15');await button('取消全选筛选结果').click();
  await filter.fill('');assert.equal(await checked(),15);
  assert.deepEqual(errors,[]);
  assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),['manage','catalog']);

  // Start the actual first-connection flow. Enter must never leave the page focused on BODY.
  await p.evaluate(()=>Reflect.get(window,'firstRun')());
  const openai=p.locator('.ma-tiles button').filter({hasText:'OpenAI'}).first();
  await openai.waitFor();
  // Unmounting the previous managed catalog cancels its open draft exactly once.
  await p.waitForFunction(()=>Reflect.get(window,'actions').includes('cancel'));
  assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),['manage','catalog','cancel']);
  const isFocused=(el:typeof openai)=>el.evaluate(node=>node===document.activeElement);
  for(const [width,height] of [[1312,880],[900,680],[720,544]]){
    await p.setViewportSize({width,height});
    for(const step of ['direct','tab','nested']){
      await openai.focus();
      await p.keyboard.press('Enter');
      const plan=p.locator('.ma-body button').filter({hasText:'使用 ChatGPT 套餐'}).first();
      await plan.waitFor();
      assert.ok(await isFocused(plan));
      if(step==='tab')await p.keyboard.press('Tab');
      if(step==='nested'){
        await p.keyboard.press('Enter');
        await button('前往浏览器授权').waitFor();
        assert.ok(await isFocused(button('返回')));
        await p.keyboard.press('Escape');
        await plan.waitFor();
        assert.ok(await isFocused(plan));
      }
      await p.keyboard.press('Escape');await openai.waitFor();
      assert.ok(await isFocused(openai),width+' '+step);
    }
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),['manage','catalog','cancel']);
});

test('removing the default effort keeps Escape in the editor and preserves the model selection', {
  skip: !executablePath && 'set FRIEND_STYLE_BROWSER for the isolated renderer',
  timeout:60_000,
}, async t=>{
  const bundle=await build({
    bundle:true,platform:'browser',format:'iife',jsx:'automatic',write:false,outdir:'out',
    stdin:{resolveDir:process.cwd()+'/src/pi/renderer',loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {AccountServices} from './AccountServices';
      const catalog=[
        {id:'qa-work-v2',contextWindow:10000,maxOutputTokens:1000,reasoningEffortLevels:['low','medium','high','max'],supportsImages:true},
        {id:'qa-personal-v2',contextWindow:8192,maxOutputTokens:2048},
        {id:'local-blocked',denied:true},
      ];
      const account={company:'custom',accountId:'local',label:'测试网关',baseUrl:'https://fixture.invalid',
        api:'openai-completions',provider:'custom',method:'key',state:'active',region:'本机',profiles:[],catalog};
      const settings={profiles:[],modelAccounts:{services:[account],defaults:{}}};
      window.actions=[];
      window.friendPi={act:async a=>{
        window.actions.push(a.op);
        if(a.op==='manage')return {account,catalog};
        throw Error('Unexpected request');
      }};
      document.addEventListener('keydown',e=>{if(e.key==='Escape')document.body.dataset.escaped='true'});
      createRoot(document.querySelector('main')).render(<AccountServices settings={settings}/>);
    `},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:['--disable-background-networking','--use-mock-keychain']});
  t.after(()=>browser.close());
  for(const [width,height] of [[1312,880],[900,680],[720,544]]){
    const p=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width,height}});
    p.setDefaultTimeout(6000);
    await p.route('https://fixture.invalid/',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:'<main></main>'}));
    await p.goto('https://fixture.invalid/');
    await p.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.css'))!.text});
    await p.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
    const button=(name:string)=>p.getByRole('button',{name,exact:true});
    await p.locator('.ma-tile').click();
    await button('管理模型').click();
    const first=p.locator('.ma-list input[type=checkbox]').first();
    await first.check();
    const edit=p.locator('[data-ma-trigger="edit:qa-work-v2"]');
    const mode=p.locator('.account-editor select').filter({has:p.locator('option[value=effort]')});
    const level=p.locator('.account-editor label').filter({has:p.getByText('默认等级',{exact:true})}).locator('select');
    const open=async()=>{
      await edit.focus();await p.keyboard.press('Enter');await mode.waitFor();
    };
    const back=async()=>{
      await edit.waitFor();
      assert.ok(await edit.evaluate(el=>el===document.activeElement));
      assert.ok(await first.isChecked());
      assert.equal(await p.locator('.ma-list input:checked').count(),1);
      assert.equal(await p.locator('body').getAttribute('data-escaped'),null);
      assert.deepEqual(await p.evaluate(()=>Reflect.get(window,'actions')),['manage']);
    };
    for(const save of [false,true]){
      await open();
      assert.equal(await mode.inputValue(),'effort');
      assert.equal(await level.inputValue(),'medium');
      await level.focus();await level.selectOption('');
      await level.waitFor({state:'detached'});
      assert.equal(await mode.inputValue(),'default');
      const focused=await mode.evaluate(el=>el===document.activeElement);
      if(save)await button('保存型号').click();
      else await p.keyboard.press('Escape');
      const state=await p.evaluate(()=>({width:innerWidth,escaped:document.body.dataset.escaped,tag:document.activeElement?.tagName}));
      t.diagnostic(JSON.stringify({save,focused,...state}));
      assert.ok(focused,'The remaining reasoning method must own focus');
      await back();
    }
    await open();
    assert.equal(await mode.inputValue(),'default');
    assert.equal(await level.count(),0);
    await mode.selectOption('effort');
    await level.focus();await level.selectOption('high');
    assert.ok(await level.evaluate(el=>el===document.activeElement));
    await p.keyboard.press('Escape');await back();
    await open();
    await mode.selectOption('effort');
    await level.focus();await level.selectOption('max');
    assert.ok(await level.evaluate(el=>el===document.activeElement));
    await level.selectOption('');
    assert.ok(await mode.evaluate(el=>el===document.activeElement));
    await p.keyboard.press('Escape');await back();

    await open();
    await mode.selectOption('effort');
    const chips=p.locator('.ae-chip.ae-selected');
    const additions=p.locator('.ae-chip:not(.ae-selected)');
    await chips.last().focus();await p.keyboard.press('Enter');
    assert.ok(await chips.last().evaluate(el=>el===document.activeElement));
    await additions.first().focus();await p.keyboard.press('Enter');
    assert.ok(await level.evaluate(el=>el===document.activeElement));
    assert.equal(await chips.count(),4);
    await chips.first().focus();
    for(const left of [3,2,1,0]){
      await p.keyboard.press('Enter');
      assert.equal(await chips.count(),left);
      const target=left ? chips.first() : mode;
      assert.ok(await target.evaluate(el=>el===document.activeElement));
    }
    assert.equal(await mode.inputValue(),'default');
    assert.equal(await level.count(),0);
    await p.keyboard.press('Escape');await back();
    await p.close();
  }
});
