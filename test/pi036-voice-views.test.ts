import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;

test('036 Personal views observe the same live call and separate hiding from hang-up', {skip: !executablePath}, async () => {
  const {outputFiles} = buildSync({
    stdin:{contents:`
      import {createRoot} from 'react-dom/client';
      import {useRef, useState} from 'react';
      import {usePersonalVoice,VoiceButton,VoiceBar} from './PersonalVoice';
      import {mountCompanionWindow} from './CompanionWindow';
      if(!crypto.randomUUID) crypto.randomUUID=()=>String(Math.random());
      Object.defineProperty(navigator,'onLine',{value:true});
      Object.defineProperty(document,'hidden',{get:()=>!!window.hiddenForTest});
      Object.defineProperty(window,'localStorage',{value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}});
      const requests=window.requests=[];
      const view=window.overlayView={open:true,generation:1,owner:'owner',draft:'',messages:[],shortcut:'Alt+Space'};
      const ipc={
        voiceEvent(fn){window.signal=fn;return ()=>{window.signal=undefined}},
        async personalVoice(request){requests.push(request);return {}},
      };
      if(window.overlay){
        window.friendCompanionWindow={...ipc,
          onChange(fn){window.refresh=fn;return ()=>{}},
          async command(request){
            requests.push({command:request.op});
            if(request.op==='close'){
              view.open=false;
              view.generation++;
              window.refresh();
            }
            return {view:structuredClone(view)};
          }
        };
        mountCompanionWindow();
      }else{
        window.friendPi=ipc;
        function Main(){
          const [scopeKey,setScopeKey]=useState('');
          window.setScopeKey=setScopeKey;
          window.scopeKeyForTest=scopeKey;
          const call=usePersonalVoice({owner:'owner',scopeKey,scope:()=>({}),reader:useRef(null),
            toDraft:()=>false,settings:()=>{}});
          return <><VoiceBar call={call}/><VoiceButton call={call} disabled={false}/></>;
        }
        createRoot(document.querySelector('#root')).render(<Main/>);
      }
    `,resolveDir:process.cwd()+'/src/pi/renderer',loader:'tsx'},
    bundle:true,write:false,jsx:'automatic',format:'iife',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"'},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:[
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]});
  try {
    const context=await browser.newContext({offline:true,serviceWorkers:'block'});
    const main=await context.newPage();
    const overlay=await context.newPage();
    const errors:string[]=[];
    for(const page of [main,overlay]){
      page.on('pageerror',error=>errors.push(error.message));
      page.setDefaultTimeout(5000);
      await page.setContent('<div id="root"></div>');
      await page.evaluate(isOverlay=>{Reflect.set(window,'overlay',isOverlay)},page===overlay);
      await page.addScriptTag({content:outputFiles[0].text});
      await page.waitForFunction("requests.some(request=>request.op==='observe')");
    }
    const observer=(page:typeof main)=>page.evaluate<string>("requests.filter(r=>r.op==='observe').at(-1).token");
    const mainTicket=await observer(main);
    const overlayTicket=await observer(overlay);
    assert.notEqual(mainTicket,overlayTicket);
    const identity={ownerId:'owner',token:'shared-call'};
    const joined={...identity,type:'joined',startedAt:Date.now()-98_000,reference:{taskId:'report'},invitation:false};
    const interim={...identity,type:'state',mode:'transcribing',label:'正在听',subtitle:'这是前半句'};
    const signal=(page:typeof main,event:object)=>page.evaluate(payload=>Reflect.get(window,'signal')(payload),event);
    const readTime=(page:typeof main)=>page.locator('time').innerText();
    await signal(main,{...joined,observer:mainTicket});
    await signal(main,interim);
    await main.getByText('这是前半句').waitFor();
    await signal(overlay,{...joined,observer:mainTicket});
    await signal(overlay,interim);
    await overlay.getByLabel('悬浮窗草稿').waitFor();
    await signal(overlay,{...joined,observer:overlayTicket});
    await signal(overlay,interim);
    await overlay.getByText('这是前半句').waitFor();
    const seconds=(label:string)=>label.split(':').map(Number).reduce((minutes,next)=>minutes*60+next,0);
    assert(Math.abs(seconds(await readTime(main))-seconds(await readTime(overlay)))<2);
    assert(seconds(await readTime(overlay))>=98);
    await overlay.getByRole('button',{name:'静音'}).click();
    assert(await overlay.evaluate(ticket=>Reflect.get(window,'requests').some((request:Record<string,unknown>)=>
      request.op==='mute'&&request.token==='shared-call'&&request.observer===ticket&&request.generation===1),overlayTicket));
    for(const page of [overlay,main]){
      await signal(page,{...interim,mode:'muted',label:'静音',subtitle:undefined});
      await page.getByRole('button',{name:'恢复通话'}).waitFor();
    }
    await overlay.getByRole('button',{name:'打开主窗口'}).click();
    await overlay.waitForFunction("requests.some(r=>r.command==='openMain')");
    await overlay.getByRole('button',{name:'恢复通话'}).waitFor();
    assert.equal(await overlay.evaluate("requests.some(r=>r.op==='detach')"),false);
    await overlay.evaluate("overlayView.privacyRevision=1;overlayView.operation={phase:'private',token:'private'};refresh()");
    await overlay.getByText('已暂停 · 私密场景').waitFor();
    await overlay.evaluate("overlayView.operation=undefined;refresh()");
    await overlay.getByText('通话已暂停').waitFor();
    await main.getByRole('button',{name:'恢复通话'}).click();
    assert(await main.evaluate(ticket=>Reflect.get(window,'requests').some((request:Record<string,unknown>)=>
      request.op==='resume'&&request.token==='shared-call'&&request.observer===ticket),mainTicket));
    for (const page of [overlay,main])
      await signal(page,{...interim,mode:'listening',label:'我在听',subtitle:undefined});
    await overlay.getByRole('button',{name:'静音'}).waitFor({timeout:2500});
    assert.equal(await overlay.getByText('通话已暂停').count(),0);
    await main.evaluate("setScopeKey('fresh scope')");
    await main.waitForFunction("window.scopeKeyForTest==='fresh scope'");
    assert.equal(await main.evaluate("requests.some(r=>r.op==='context')"),false);
    await overlay.keyboard.press('Escape');
    await overlay.waitForFunction("requests.some(r=>r.op==='detach'&&r.generation===1)");
    await overlay.evaluate("overlayView.open=true;overlayView.generation++;refresh()");
    await overlay.waitForFunction("requests.filter(r=>r.op==='observe').length===2");
    const reopenedTicket=await observer(overlay);
    assert.notEqual(reopenedTicket,overlayTicket);
    await signal(overlay,{...joined,observer:overlayTicket});
    await signal(overlay,interim);
    await overlay.getByLabel('悬浮窗草稿').waitFor();
    await signal(overlay,{...joined,observer:reopenedTicket});
    await signal(overlay,interim);
    await overlay.getByText('这是前半句').waitFor();
    assert.equal(await overlay.evaluate("requests.some(r=>r.op==='close')"),false);
    const waiting={...interim,mode:'waiting',label:'等你确认',subtitle:undefined};
    const approval={...identity,type:'approval',approval:{
      id:'delete-36',label:'永久删除 36 份文件？',target:'旧版导出',confirmLabel:'永久删除',
    }};
    for(const page of [main,overlay]){
      await signal(page,waiting);
      await signal(page,approval);
      await page.getByText(approval.approval.label).waitFor();
    }
    await overlay.getByRole('button',{name:'取消',exact:true}).click();
    assert(await overlay.evaluate("requests.some(r=>r.op==='approval'&&r.token==='shared-call'&&r.approvalId==='delete-36'&&r.decision==='deny')"));
    for(const page of [main,overlay]){
      await signal(page,{...identity,type:'approval'});
      await page.getByText(approval.approval.label).waitFor({state:'hidden'});
    }
    await main.getByRole('button',{name:'结束通话'}).click();
    assert(await main.evaluate("requests.some(r=>r.op==='finish'&&r.token==='shared-call')"));
    for(const page of [main,overlay]){
      await signal(page,{...interim,mode:'ended',label:'通话结束',subtitle:undefined});
    }
    await main.getByText('通话结束').waitFor();
    await overlay.getByLabel('悬浮窗草稿').waitFor();
    for(const page of [main,overlay]) assert.equal(await page.evaluate("requests.filter(r=>r.op==='start').length"),0);
    assert.deepEqual(errors,[]);
  } finally {
    await browser.close();
  }
});
