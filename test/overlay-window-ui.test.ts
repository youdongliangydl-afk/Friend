import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

const executablePath = process.env.FRIEND_STYLE_BROWSER;
const renderer = process.cwd() + '/src/pi/renderer';

test('one-line overlay expands, transcribes on release and hides private content until manual resume', {skip: !executablePath}, async () => {
  const {outputFiles} = buildSync({
    stdin:{contents:`
      import { mountCompanionWindow } from './CompanionWindow';
      Object.defineProperty(navigator,'onLine',{value:true});
      if (!crypto.randomUUID) crypto.randomUUID=()=>String(Math.random());
      const view=window.state={open:true, generation:1, owner:'synthetic', draft:'', messages:[
        {id:'old',role:'user',text:'历史消息不可见'}],shortcut:'Alt+Space',privacyRevision:0};
      const events=window.events=[];
      let resolve;
      window.friendCompanionWindow={
        onChange(cb){window.refresh=cb; return ()=>{}},
        voiceEvent(cb){window.signal=cb; return ()=>{}},
        async command(a){
          if(a.op==='draft') {view.draft=a.text;view.dictationIds=a.dictationIds}
          if(a.op==='send')window.sent=a;
          if(a.op==='remove') view.reference=undefined;
          if(a.op==='resize') window.bounds=a;
          if(a.op==='pasteImage') view.attachments=[{id:'image',title:'粘贴图片.png'}];
          events.push(a.op); return {view:structuredClone(view)};
        },
        async dictate(a){
          events.push(a.action);
          if(a.action==='start')return new Promise(r=>resolve=r);
          resolve({text:'本机合成转写',dictationId:'11111111-1111-4111-8111-111111111111'});return {};
        },
        async personalVoice(a){
          if(a.op==='start'&&window.rejectStart)throw Error('请在当前窗口重试');
          events.push(a.op==='approval'?['decision',a.approvalId,a.decision]:'call:'+a.op);
          const mode=({start:'listening',mute:'muted',resume:'listening',finish:'ended',close:'ended'})[a.op];
          if(mode)window.signal(window.last={ownerId:a.ownerId,token:a.token,type:'state',mode,label:'测试通话'});
          return {};
        }
      };
      mountCompanionWindow();
    `,resolveDir:renderer,loader:'tsx'}, bundle:true,write:false,jsx:'automatic',format:'iife',
    loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
  });
  const browser=await chromium.launch({executablePath,headless:true,args:[
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]});
  try {
    const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:720,height:650}});
    page.setDefaultTimeout(3500);
    const errors:string[]=[];
    page.on('pageerror',error=>errors.push(error.message));
    const styles=['doro-voice','overlay-reference','companion-window','voice-prompt'].map(name=>readFileSync(renderer+'/'+name+'.css','utf8')).join('\n');
    await page.route('https://overlay.test/friend.svg',route=>route.fulfill({path:'build/icon.svg',contentType:'image/svg+xml'}));
    await page.setContent('<base href="https://overlay.test/"><style>'+styles+'</style><div id="root"></div>');
    await page.evaluate("Object.defineProperty(window,'localStorage',{value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}});void 0");
    await page.addScriptTag({content:outputFiles[0].text});
    const button=(name:string)=>page.getByRole('button',{name,exact:true});
    const text=page.getByLabel('悬浮窗草稿');
    const panel=page.locator('main');
    await text.waitFor();
    await page.waitForFunction('window.bounds?.height>0');
    await page.locator('.pi-brand-mark').evaluate(n=>(n as HTMLImageElement).decode());
    const height=await page.evaluate<number>('bounds.height');
    assert(height <= 76);
    assert.doesNotMatch(await panel.innerText(),/历史消息/);
    const grip=panel.locator('.companion-overlay-grip');
    async function checkEditorDrag(width:number,hasAlert:boolean) {
      await page.setViewportSize({width,height:650});
      const row=panel.locator('.companion-overlay-line');
      const rect=await grip.boundingBox();
      assert.ok(rect);
      assert.deepEqual(rect,{x:0,y:0,width,height:hasAlert?40:13});
      assert.equal((await row.boundingBox())!.y,rect.height);
      assert.equal((await panel.boundingBox())!.height,hasAlert?95:68);
      assert.equal(await grip.locator('button,textarea,input,a,summary,[tabindex]').count(),0);
      assert(await grip.evaluate(n=>{
        const points=[[innerWidth/2,2],[12,10],[innerWidth-12,10]];
        if(n.firstElementChild)points.push([4,23],[39,22],[innerWidth-4,23],[innerWidth/2,36]);
        return points.every(([x,y])=>{
          const el=document.elementFromPoint(x,y);
          return el&&n.contains(el)&&getComputedStyle(el).getPropertyValue('-webkit-app-region')==='drag';
        });
      }));
      const hits=await row.locator('textarea,button').evaluateAll(nodes=>nodes.map(n=>{
        const r=n.getBoundingClientRect();
        return getComputedStyle(n).getPropertyValue('-webkit-app-region')!=='drag'&&
          n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))&&n.getAttribute('aria-label');
      }));
      assert.deepEqual(hits,['打开主窗口','添加资料或选择工作方式','悬浮窗草稿','语音输入','发给个人助理','在主窗口继续编辑','收起悬浮窗']);
    }
    for(const width of [720,395])await checkEditorDrag(width,false);
    await page.evaluate('window.rejectStart=true');
    await button('添加资料或选择工作方式').click();
    await button('持续通话…').click();
    assert.equal(await grip.count(),0);
    await button('开始通话').click();
    await grip.getByRole('alert').filter({hasText:'请在当前窗口重试'}).waitFor();
    for(const width of [395,720])await checkEditorDrag(width,true);
    await text.fill('可以拖选这行文字');
    const input=await text.boundingBox();
    assert.ok(input);
    await page.mouse.move(input.x+1,input.y+12);
    await page.mouse.down();
    await page.mouse.move(input.x+84,input.y+12,{steps:5});
    await page.mouse.up();
    assert(await text.evaluate(n=>n instanceof HTMLTextAreaElement&&n.selectionEnd>n.selectionStart));
    await page.evaluate('window.rejectStart=false');
    await button('打开主窗口').click();
    await page.waitForFunction("events.includes('openMain')");
    await checkEditorDrag(720,false);
    await text.fill('起草一份\n内部周报');
    await page.waitForFunction('bounds.height>'+height);
    await page.evaluate("state.reference={id:'ref',title:'文稿',kind:'window',excerpt:'第一句。展开才看得到。'};refresh()");
    await page.getByText('第一句。',{exact:true}).waitFor();
    assert.doesNotMatch(await panel.innerText(),/展开才看得到/);
    await page.getByTitle('文稿').click();
    assert.match(await panel.innerText(),/展开才看得到/);
    await button('移除本次引用').click();
    await text.evaluate(node=>{
      const transfer=new DataTransfer();
      transfer.items.add(new File(['synthetic'],'test.png',{type:'image/png'}));
      node.dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,bubbles:true,cancelable:true}));
    });
    await page.getByText('粘贴图片.png').waitFor();
    await button('语音输入').click();
    assert.equal(await page.evaluate("events.includes('start')"),false);
    await button('按住听写').hover();
    await page.mouse.down();
    await page.waitForFunction("events.includes('start')");
    assert.equal(await page.evaluate("events.includes('stop')"),false);
    await page.mouse.up();
    await page.waitForFunction("state.draft.includes('本机合成转写')");
    assert.equal(await text.inputValue(),'起草一份\n内部周报\n【语音转写】本机合成转写');
    assert.equal(await page.evaluate("events.includes('send')"),false);
    assert.deepEqual(await page.evaluate('state.dictationIds'),['11111111-1111-4111-8111-111111111111']);
    await button('语音输入').click();
    await button('持续通话…').click();
    assert.equal(await page.evaluate("events.includes('call:start')"),false);
    await button('开始通话').click();
    const call=page.getByRole('region',{name:'持续语音'});
    await call.waitFor();
    assert.equal(await grip.count(),0);
    const checkPanel=async(width:number,height:number)=>{
      await page.setViewportSize({width,height});
      await page.waitForFunction("bounds.layout==='voice' && bounds.height === document.querySelector('.companion-overlay-call').getBoundingClientRect().height");
      const rect=await call.boundingBox();
      assert.ok(rect);
      assert.deepEqual(rect,await panel.boundingBox());
      assert.deepEqual([rect.x,rect.y,rect.width],[0,0,width]);
      const controls=call.locator('.companion-overlay-call-controls');
      assert.equal(await controls.evaluate(n=>getComputedStyle(n).getPropertyValue('-webkit-app-region')),'drag');
      assert(await controls.evaluate(n=>n.scrollWidth<=n.clientWidth));
      assert(await controls.locator('time').isVisible());
      assert(await controls.locator('.companion-overlay-meter').isVisible());
      assert.deepEqual(await controls.locator('button').evaluateAll(nodes=>nodes.map(n=>
        getComputedStyle(n).getPropertyValue('-webkit-app-region'))),['no-drag','no-drag']);
      assert.equal(await panel.getByRole('button',{name:/挂断并打字|打开主窗口|收起悬浮窗|打断播报/}).count(),0);
      assert.equal(await panel.locator('.companion-overlay-held-draft').count(),0);
      assert.equal(await panel.evaluate(n=>n.scrollWidth>n.clientWidth),false);
    };
    await checkPanel(535,580);
    assert((await panel.boundingBox())!.height<60);
    assert.equal(await panel.locator('button').count(),2);
    await page.evaluate("signal({...last,mode:'speaking',label:'助理在说',subtitle:'已核对 12 份文件。'})");
    await call.getByText('已核对 12 份文件。').waitFor();
    await checkPanel(320,300);
    assert.equal(await panel.locator('button').count(),2);
    await page.evaluate("signal({...last,mode:'transcribing',label:'正在听你说',subtitle:'确认。'})");
    await page.evaluate(`signal({...last,type:'approval',approval:{id:'long',label:'永久删除 36 份文件？',
      target:'旧版导出',confirmLabel:'永久删除',targets:Array.from({length:36},(_,i)=>'旧版导出/'+'季度'.repeat(18)+(i+1)+'.csv')}})`);
    const details=call.locator('summary');
    await details.click();
    for(const width of [535,428,356,320,267]){
      await checkPanel(width,248);
      const list=call.locator('ul');
      assert.equal(await list.locator('li').count(),36);
      assert(await list.evaluate(n=>n.scrollWidth<=n.clientWidth&&n.scrollHeight>n.clientHeight));
      await list.locator('li').last().scrollIntoViewIfNeeded();
      await button('永久删除').scrollIntoViewIfNeeded();
      for(const action of ['永久删除','取消']){
        assert(await button(action).evaluate(n=>{
          const r=n.getBoundingClientRect();
          return r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight&&n.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }));
      }
    }
    await details.click();
    await page.evaluate("signal({...last,type:'approval'});signal(last)");
    await page.setViewportSize({width:360,height:580});
    await page.evaluate("window.approve=(id, n)=>signal({...last,type:'approval',approval:{id,label:'永久删除 '+n+' 份文件？',target:'旧版导出',detail:'不能恢复',confirmLabel:'永久删除'}});approve('r36',36)");
    await page.getByText('永久删除 36 份文件？').waitFor();
    assert.equal(await page.locator('.voice-approval').evaluate(n=>n.scrollWidth > n.clientWidth),false);
    const evidence=process.env.FRIEND_VOICE_UI_EVIDENCE;
    if (evidence) await panel.screenshot({path:evidence+'/overlay-approval-36.png'});
    await page.evaluate("signal({...last,type:'manual',text:'允许'});approve('r12',12)");
    await page.getByText('永久删除 12 份文件？').waitFor();
    assert.equal(await page.getByText('永久删除 36 份文件？').count(),0);
    assert.deepEqual(await page.evaluate("events.filter(Array.isArray)"),[]);
    await page.getByRole('region',{name:'永久删除 12 份文件？'}).getByRole('button',{name:'取消'}).click();
    assert.deepEqual(await page.evaluate("events.filter(Array.isArray)"),[['decision','r12','deny']]);
    await page.evaluate("signal({...last,type:'approval'});signal({...last,type:'manual'});signal({...last,type:'state',mode:'listening',subtitle:'已取消'})");
    await page.getByText('已取消').waitFor();
    if (evidence) await panel.screenshot({path:evidence+'/overlay-denied.png'});
    await page.evaluate("signal({...last,subtitle:''})");
    const hang=await button('挂断').boundingBox();
    await button('静音').click();
    await button('恢复通话').waitFor();
    assert.deepEqual(await button('挂断').boundingBox(),hang);
    await button('恢复通话').click();
    await page.evaluate("state.privacyRevision++;state.operation={phase:'private',token:'x'};signal({...last,mode:'muted'});refresh()");
    await page.getByText('已暂停 · 私密场景').waitFor();
    assert.equal(await panel.locator('button').count(),1);
    assert.doesNotMatch(await panel.innerText(),/本机合成转写|通话|文稿/);
    await page.evaluate('state.operation=undefined;refresh()');
    await page.getByText('通话已暂停').waitFor();
    assert.equal(await page.evaluate("events.filter(e=>e==='call:resume').length"),1);
    await button('恢复通话').click();
    await button('挂断').click();
    assert.equal(await page.evaluate("events.filter(e=>e==='call:finish').length"),1);
    await text.waitFor();
    await button('打开主窗口').waitFor();
    await button('收起悬浮窗').waitFor();
    await page.waitForFunction("bounds.layout==='editor'");
    assert.match(await text.inputValue(),/本机合成转写/);
    await page.evaluate("state.operation={phase:'active',app:'文稿',title:'详细内容',token:'active'};refresh()");
    const status=page.getByRole('button',{name:/正在操作/});
    await status.waitFor();
    assert.doesNotMatch(await panel.innerText(),/详细内容/);
    await status.click();
    assert.match(await panel.innerText(),/详细内容/);
    assert.doesNotMatch(await panel.innerText(),/接手键盘或鼠标即可停止/);
    await button('我来接手').click();
    assert.equal(await page.evaluate("events.includes('stopOperation')"),true);
    await page.evaluate("state.operation=undefined;state.generation++;refresh()");
    await text.waitFor();
    await text.fill('改成修订后的草稿');
    await page.waitForFunction("state.draft==='改成修订后的草稿'");
    assert.equal(await page.evaluate("events.includes('send')"),false);
    await button('发给个人助理').click();
    assert.deepEqual(await page.evaluate('[sent.text,sent.dictationIds]'),['改成修订后的草稿',['11111111-1111-4111-8111-111111111111']]);
    await text.fill('');
    await text.fill('【语音转写】手动输入');
    await button('发给个人助理').click();
    assert.equal(await page.evaluate("'dictationIds' in sent"),false);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
