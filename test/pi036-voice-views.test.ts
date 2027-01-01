import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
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
        voiceWindowVisibility(fn){window.nativeVisibility=fn;return ()=>{window.nativeVisibility=undefined}},
        async personalVoice(request){
          requests.push(request);
          if(request.op==='observe'&&window.locked)throw Error('通话已变化');
          if(request.op==='approval'&&window.respond)return window.respond();
          return {};
        },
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
        window.mainRenders=0;
        window.meterPaints=0;
        const clear=CanvasRenderingContext2D.prototype.clearRect;
        CanvasRenderingContext2D.prototype.clearRect=function(...args){
          if(this.canvas.classList.contains('pv-wave'))window.meterPaints++;
          return clear.apply(this,args);
        };
        function Main(){
          window.mainRenders++;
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
    await overlay.getByRole('button',{name:'打开主窗口'}).click();
    await overlay.waitForFunction("requests.some(r=>r.command==='openMain')");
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
    assert.equal(await overlay.getByRole('button',{name:/打开主窗口|收起悬浮窗|挂断并打字/}).count(),0);
    await main.bringToFront();
    await main.getByRole('button',{name:'恢复通话'}).waitFor();
    await overlay.getByRole('button',{name:'恢复通话'}).waitFor();
    assert.equal(await overlay.evaluate("requests.filter(r=>r.command==='openMain').length"),1);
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
    // Legacy layout kept the changing digits on the same raster surface as
    // the approval card. Observe Chromium's actual layer tree on two ticks.
    await main.addStyleTag({content:readFileSync('src/pi/renderer/personal-voice.css','utf8')});
    const cdp=await context.newCDPSession(main);
    type Layer = {backendNodeId?:number; drawsContent:boolean; width:number; height:number; paintCount:number};
    let layers:Layer[]=[];
    cdp.on('LayerTree.layerTreeDidChange',event=>{if(event.layers)layers=event.layers;});
    await cdp.send('LayerTree.enable');
    const {root}=await cdp.send('DOM.getDocument');
    const {nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:'.pv-row > time'});
    const {node}=await cdp.send('DOM.describeNode',{nodeId});
    const clockLayer=()=>layers.find(layer=>layer.drawsContent&&layer.backendNodeId===node.backendNodeId);
    const nextTick=async()=>{
      const label=await readTime(main);
      await main.waitForFunction(t=>document.querySelector('time')?.textContent!==t,label);
      await main.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
    };
    await nextTick();
    await nextTick();
    const activity=()=>main.evaluate('[mainRenders,meterPaints]') as Promise<number[]>;
    const idle=await activity();
    const layer=clockLayer();
    assert.ok(layer,'time must update on its own surface');
    const rect=await main.locator('.pv-row > time').boundingBox();
    assert.ok(rect&&layer.width>0&&layer.height>0&&Math.abs(layer.width-rect.width)<=1&&Math.abs(layer.height-rect.height)<=1);
    await nextTick();
    assert.ok((clockLayer()?.paintCount??0)>layer.paintCount,'the clock layer must actually repaint');
    await cdp.detach();
    assert.deepEqual(await activity(),idle,'a silent approval tick should update only its clock');
    await signal(main,{...identity,type:'level',level:.6});
    await main.waitForFunction('meterPaints>'+idle[1]);
    assert.equal((await activity())[0],idle[0]);
    await overlay.getByRole('button',{name:'取消',exact:true}).click();
    assert(await overlay.evaluate("requests.some(r=>r.op==='approval'&&r.token==='shared-call'&&r.approvalId==='delete-36'&&r.decision==='deny')"));
    for(const page of [main,overlay]){
      await signal(page,{...identity,type:'approval'});
      await page.getByText(approval.approval.label).waitFor({state:'hidden'});
    }
    // A click can lose to the same spoken decision before the final transcript,
    // or return after the decision card has gone. Neither owns the call caption.
    for(const page of [main,overlay]){
      await page.bringToFront();
      const caption=page.locator(page===main?'.pv-caption':'.companion-overlay-caption');
      const accept=page.getByRole('button',{name:'永久删除',exact:true});
      const finish={...identity,type:'approval',settledId:'host-36'};
      const result={...interim,mode:'speaking',label:'助理在说',subtitle:'已永久删除 36 份旧版导出。'};
      const show=async(id:string)=>{
        await signal(page,{...approval,approval:{...approval.approval,id,pendingId:'host-36'}});
        await signal(page,{...interim,subtitle:'允许。'});
        await accept.waitFor();
      };
      await show('settling');
      await page.evaluate("window.respond=()=>Promise.reject(Error('操作已变化'))");
      await accept.click();
      await page.waitForFunction("requests.some(r=>r.approvalId==='settling')");
      await signal(page,finish);
      await signal(page,result);
      await accept.waitFor({state:'hidden'});
      await caption.waitFor();
      assert.match(await caption.innerText(),/已永久删除/);
      assert.equal(await page.getByText('操作已变化',{exact:true}).count(),0);

      await show('busy');
      await page.evaluate("window.respond=()=>({approvalBusy:true})");
      await accept.click();
      assert.equal(await accept.isEnabled(),true);
      assert.match(await caption.innerText(),/允许/);
      assert.equal(await page.getByText('操作已变化',{exact:true}).count(),0);

      await page.evaluate("window.respond=()=>new Promise((_,reject)=>window.rejectOld=reject)");
      await accept.click();
      await page.waitForFunction("typeof window.rejectOld==='function'");
      await signal(page,finish);
      await signal(page,result);
      await accept.waitFor({state:'hidden'});
      await page.evaluate("window.rejectOld(Error('操作已变化'))");
      await page.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
      assert.match(await caption.innerText(),/已永久删除/);
      assert.equal(await page.getByText('操作已变化',{exact:true}).count(),0);

      await show('current');
      await signal(page,waiting);
      await page.evaluate("window.respond=()=>Promise.reject(Error('当前操作不可用'))");
      await accept.click();
      await page.getByText('当前操作不可用',{exact:true}).waitFor();
      assert.equal(await accept.isEnabled(),true);
      await show('revision');
      await page.getByText('当前操作不可用',{exact:true}).waitFor({state:'hidden'});
      await signal(page,{...identity,type:'approval'});
      await signal(page,{...interim,mode:'listening',label:'我在听',subtitle:'操作已变化'});
      await caption.filter({hasText:'操作已变化'}).waitFor();
      await signal(page,{...interim,mode:'listening',label:'我在听',subtitle:undefined});
    }
    // A short receipt may finish before the next compositor frame. Both views
    // must still render the shared readback when the call is listening again.
    const receipt='已永久删除 12 份旧版导出。';
    await Promise.all([main,overlay].map(async page=>{
      await signal(page,{...interim,mode:'speaking',label:'助理在说',subtitle:receipt});
      await signal(page,{...interim,mode:'listening',label:'我在听',subtitle:receipt});
    }));
    for(const page of [main,overlay]){
      const caption=page.locator('.pv-caption').filter({hasText:receipt});
      await caption.waitFor();
      assert.equal(await caption.innerText(),receipt);
      assert.equal(await page.locator('.voice-approval').count(),0);
    }
    // QA14: BrowserWindow hides and restores, but Chromium reports visible
    // throughout. A previous registration must not survive either cycle.
    const native=(visible:boolean)=>main.evaluate(value=>Reflect.get(window,'nativeVisibility')?.(value),visible);
    const end=main.getByRole('button',{name:'结束通话'});
    const oldTickets=new Set([mainTicket]);
    let newest=mainTicket;
    for(let cycle=0;cycle<2;cycle++){
      await signal(main,{...waiting});
      await signal(main,approval);
      await main.getByText(approval.approval.label).waitFor();
      await native(false);
      await native(false);
      assert.equal(await main.evaluate('document.hidden'),false);
      await native(true);
      await native(true);
      const ticket=await observer(main);
      assert(!oldTickets.has(ticket),'restoring the native window requires a fresh observation');
      assert.equal(await main.evaluate("requests.filter(r=>r.op==='observe').length"),cycle+2);
      await signal(main,{...joined,observer:newest});
      await signal(main,interim);
      await end.waitFor({state:'hidden'});
      await main.getByText(approval.approval.label).waitFor({state:'hidden'});
      await signal(main,{...joined,observer:ticket});
      await signal(main,interim);
      await end.waitFor();
      await main.getByText('这是前半句').waitFor();
      newest=ticket;
      oldTickets.add(ticket);
    }
    await end.click();
    assert.deepEqual(await main.evaluate("requests.filter(r=>r.op==='finish').map(r=>r.observer)"),[newest]);
    assert(await main.evaluate("requests.some(r=>r.op==='finish'&&r.token==='shared-call')"));
    for(const page of [main,overlay]){
      await signal(page,{...interim,mode:'ended',label:'通话结束',subtitle:undefined});
    }
    await main.getByText('通话结束').waitFor();
    // No replay is sent if the other view hung up while this one was hidden.
    await signal(main,{...joined,observer:newest});
    await signal(main,waiting);
    await signal(main,approval);
    await main.getByText(approval.approval.label).waitFor();
    await native(false);
    await native(true);
    await signal(main,{...joined,observer:newest});
    await signal(main,waiting);
    await signal(main,approval);
    await end.waitFor({state:'hidden'});
    await main.getByText(approval.approval.label).waitFor({state:'hidden'});
    await overlay.getByLabel('悬浮窗草稿').waitFor();
    for(const page of [main,overlay]) assert.equal(await page.evaluate("requests.filter(r=>r.op==='start').length"),0);
    // A rejected restore during lock is not retried by unlocking the screen.
    // The user can start a new call immediately without switching views.
    await native(false);
    await main.evaluate('window.locked=true');
    await native(true);
    const refused=await observer(main);
    await main.evaluate('window.locked=false');
    assert.equal(await main.evaluate("requests.filter(r=>r.op==='start').length"),0);
    await main.getByRole('button',{name:'语音通话',exact:true}).click();
    await main.getByRole('button',{name:'开始通话',exact:true}).click();
    await main.waitForFunction("requests.filter(r=>r.op==='start').length===1");
    const newTicket=await observer(main);
    assert.notEqual(newTicket,refused);
    assert.equal(await main.evaluate("requests.find(r=>r.op==='start').observer"),newTicket);
    assert.deepEqual(errors,[]);
  } finally {
    await browser.close();
  }
});
