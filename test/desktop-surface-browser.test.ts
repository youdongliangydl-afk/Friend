// Synthetic host projections. The renderer has no access to Electron, a
// display, audio capture, a model or the network in this test.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const evidence = process.env.FRIEND_SURFACE_EVIDENCE;
const renderer = process.cwd() + '/src/pi/renderer';

test('Personal and the overlay send distinct, scoped commands for viewing and operating', {skip: !executablePath}, async () => {
  const {outputFiles} = buildSync({
    stdin:{contents:`
      import {createRoot} from 'react-dom/client';
      import './app.css';
      import './app-chat.css';
      import './freefall.css';
      import './freefall-review.css';
      import { mountCompanionWindow } from './CompanionWindow';
      import { FreefallControls, FreefallMessageSlot, FreefallSessionDock } from './FreefallControls';
      const state={open:true, generation:8, owner:'synthetic', draft:'保留的草稿', messages:[], shortcut:'Alt+Space'};
      const events=window.events=[];
      window.friendCompanionWindow={
        onChange(cb){window.refresh=cb; return ()=>{}},
        voiceEvent(){return ()=>{}},
        async personalVoice(a){events.push([a.op,a.ownerId,a.generation]);return {};},
        async command(a){
          if(!['view','resize'].includes(a.op))events.push([a.op,a.token,a.generation]);
          return {view:structuredClone(state)};
        }
      };
      window.friendPi={async doroMac(a){events.push([a.action,a.token,!!a.allowSimilar]);return {}}};
      const grant={token:'g', app:'库存表', title:'盘点', actions:['核对数量'], expiresAt:Date.now()+90000, taskLabel:'清点库存'};
      const note={id:'note',role:'user'};
      const control={app:'库存表', title:'盘点', bundle:'dev.stock', token:'numbers', phase:'confirm',entryId:note.id,
         taskLabel:'清点库存',scopeLabel:'当前窗口 · 运算按键和读数',perception:'controls',expiresAt:grant.expiresAt,
         action:'运算按键',input:'18 × 28',similarAction:'运算按键和读数',allowOnce:true};
      const visual={...control,token:'image',perception:'region',perceptionOnly:true,
        scopeLabel:'盘点表 · 左 50，上 80 · 240 × 100',modelLabel:'图像分析模型 · 云端',
        perceptionRegion:{x:50,y:80,width:240,height:100,windowWidth:380,windowHeight:220}};
      const root=document.getElementById('root');
      const overlay=window.overlay;
      if(overlay) mountCompanionWindow();
      const main=overlay?null:createRoot(root);
      window.show=(what,changes={})=>{
        const activity=what==='grant'?undefined:{...(what==='look'?visual:control),...changes};
        if(overlay) {
          state.operation=activity;state.session=what==='grant'?grant:undefined;window.refresh();
        }else main.render(<div className="pi-manager-chat" style={{height:'100%',padding:14}}>
          {activity?<FreefallControls key={activity.token} ownerId="p" activity={activity} messages={[note]}/>
          :<FreefallSessionDock ownerId="p" grant={grant}/>}
          <div className="pi-chat-scroll" style={{overflow:'auto',minHeight:0,flex:1,paddingTop:22}}>
            <FreefallMessageSlot message={note}/>
          </div>
          <div data-freefall-dock=""/>
        </div>);
      };
    `,resolveDir:renderer,loader:'tsx'},bundle:true,write:false,jsx:'automatic',format:'iife',outdir:'fixtures',loader:{'.svg':'dataurl'},
    define:{'process.env.NODE_ENV':'"production"'},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:[
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]});
  try {
    if (evidence) mkdirSync(evidence,{recursive:true});
    for (const overlay of [false,true]) {
      const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:390,height:640}});
      page.setDefaultTimeout(6000);
      const errors:string[]=[];
      page.on('pageerror',error=>errors.push(error.message));
      await page.route('https://fixture.invalid/friend.svg',route=>route.fulfill({path:'build/icon.svg',contentType:'image/svg+xml'}));
      // The overlay registers a voice observer with crypto.randomUUID on mount.
      // Keep the document in an offline secure context, like the client.
      await page.route('https://fixture.invalid/',route=>route.fulfill({
        contentType:'text/html',
        body:'<div id="root" '+(overlay?'':'class="pi-app pi-assistant-page" style="display:block;height:100vh;min-width:0"')+'></div>',
      }));
      await page.goto('https://fixture.invalid/');
      await page.evaluate("Object.defineProperty(window,'localStorage',{value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}});window.overlay="+overlay);
      for(const file of outputFiles)if(file.path.endsWith('.css'))await page.addStyleTag({content:file.text});
      await page.addScriptTag({content:outputFiles.find(file=>file.path.endsWith('.js'))!.text});
      const show = (what:string,change:Record<string,unknown>={}) =>
        page.evaluate('window.show('+JSON.stringify(what)+','+JSON.stringify(change)+')');
      const button = (name:string) => page.getByRole('button',{name,exact:true});
      const events = () => page.evaluate('events.splice(0)');
      const panel = page.locator(overlay?'main':'.pa-freefall');
      const fit = async (stage:string) => {
        assert.ok(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
        if(overlay)assert.equal(await panel.locator('.companion-overlay-error').count(),0);
        if (overlay && stage==='once') {
          const area = panel.locator('.companion-operation-scope');
          assert.ok(await area.evaluate(node=>node.scrollHeight<=node.clientHeight+1));
          assert.ok(await panel.locator('img.pi-brand-mark').evaluate(el=>(el as HTMLImageElement).naturalWidth>0));
        }
        if(evidence)await panel.screenshot({path:join(evidence,(overlay?'overlay-':'chat-')+stage+'.png')});
      };
      if(overlay){
        await page.getByLabel('悬浮窗草稿').waitFor();
        assert.deepEqual(await events(),[['observe','synthetic',8]]);
      }
      await show('look');
      await button('允许看一次').waitFor();
      assert.match(await panel.innerText(),/局部画面[\s\S]*位置示意[\s\S]*图像分析模型 · 云端/);
      assert.equal(await button('仅允许本次').count(),0);
      await fit('once');
      assert.deepEqual(await events(),[]);
      await panel.getByRole('button',{name:'拒绝',exact:true}).click();
      assert.deepEqual(await events(),[overlay?['stopOperation','image',8]:['perceptionDeny','image',false]]);
      await show('look',{token:'new',modelLabel:''});
      await panel.getByRole(overlay?'status':'alert').filter({hasText:/^读取范围或去向不明$/u}).waitFor();
      const allowView = panel.getByRole('button',{name:'允许看一次',exact:true});
      if(overlay)assert.equal(await allowView.count(),0);
      else assert.equal(await allowView.isDisabled(),true);
      assert.deepEqual(await events(),[]);
      await fit('missing-model');
      await panel.getByRole('button',{name:'拒绝',exact:true}).click();
      assert.deepEqual(await events(),[overlay?['stopOperation','new',8]:['perceptionDeny','new',false]]);
      await show('look',{token:'next'});
      await panel.getByText('图像分析模型 · 云端').waitFor();
      await button('允许看一次').click();
      assert.deepEqual(await events(),[overlay?['allowPerception','next',8]:['perceptionAllow','next',false]]);
      await show('look',{token:'next',phase:'active',perception:'screen',scopeLabel:'仅目标所在显示器'});
      await button('停止感知').waitFor();
      if(overlay)await panel.getByRole('button',{name:/正在感知/}).click();
      await panel.getByText('图像分析模型 · 云端').waitFor();
      await fit('active');
      await button('停止感知').click();
      assert.deepEqual(await events(),[overlay?['stopOperation','next',8]:['perceptionStop','next',false]]);
      await show('control');
      await button('仅允许本次').waitFor();
      assert.ok((await panel.innerText()).includes('18 × 28'));
      await fit('control');
      if(overlay){
        assert.equal(await button('允许本次任务').count(),0);
        await button('仅允许本次').click();
        assert.deepEqual(await events(),[['allowOperation','numbers',8]]);
        await show('control',{token:'note',action:'在笔记末尾追加',allowOnce:false,input:'仅在主对话展示'});
        await panel.getByText('在笔记末尾追加').waitFor();
        assert.doesNotMatch(await panel.innerText(),/仅在主对话展示|请在主对话核对完整请求和范围|仅允许本次/);
        await button('回主对话核对').click();
        assert.deepEqual(await events(),[['reviewOperation','note',8]]);
        await page.keyboard.press('Escape');
        assert.deepEqual(await events(),[['stopOperation','note',8]]);
        assert.equal(await page.getByLabel('悬浮窗草稿').inputValue(),'保留的草稿');
        await show('control', {token:'ticket', app:'示例票务', title:'周末展览', action:'查看详情',
          scopeLabel:'本张票的入口', modelLabel:'本机模型', input:undefined,
          ticket:{stage:'review',label:'周六 14:00 入场券',canRemember:true}});
        const ticket = panel.getByRole('region', { name:'核对票务详情' });
        await ticket.waitFor();
        assert.match(await ticket.innerText(), /周六 14:00 入场券[\s\S]*示例票务[\s\S]*本机只读[\s\S]*本张票的入口[\s\S]*有效至/);
        assert.doesNotMatch(await ticket.innerText(), /允许查看详情？|按此范围允许/);
        await fit('ticket');
        const remember = ticket.getByRole('checkbox', { name:'本次通话可再看这张票' });
        assert.equal(await remember.isChecked(),false);
        assert.equal(await button('仅允许这一次').isEnabled(), true);
        await remember.check();
        await button('允许本次通话').click();
        assert.deepEqual(await events(),[['allowOperation','ticket',8]]);
      } else {
        await button('允许本次任务').click();
        assert.deepEqual(await events(),[['freefallAllow','numbers',true]]);
        await show('control',{phase:'stopped'});
        await panel.getByText('操作已停止',{exact:true}).waitFor();
      }
      await show('grant');
      await button('撤销授权').click();
      assert.deepEqual(await events(),[overlay?['revokeSession','g',8]:['freefallRevoke','g',false]]);
      assert.deepEqual(errors,[]);
      await page.close();
    }
  }finally{await browser.close();}
});
