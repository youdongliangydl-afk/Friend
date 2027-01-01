import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

// Isolated production React components, entirely local IPC substitutes.
// No Friend instance, account, real microphone, host file or service.
const executablePath = process.env.FRIEND_STYLE_BROWSER;
function fixture() {
  const source = `
    import {createRoot} from 'react-dom/client';
    import {useRef, useState} from 'react';
    import {usePersonalVoice,VoiceButton,VoiceBar} from './PersonalVoice';
    import {WorkSpeech,WorkDeliveryWarnings} from './WorkSpeech';
    import {WorkIssueFocus} from './WorkIssueFocus';
    import {useWorkCall} from './useWorkCall';
    import {returnToDraft} from './VoicePrompt';
    import {DeliveryPane} from './DeliveryPane';
    import {Composer} from './Composer';
    const root = createRoot(document.querySelector('#root'));
    // The renderer tests its connectivity indicator. Network traffic remains
    // disabled in the browser context for the whole scenario.
    Object.defineProperty(navigator,'onLine',{value:true});
    let next=0; if(!crypto.randomUUID) crypto.randomUUID=()=>'fixture-'+(++next);
    const requests=window.requests=[];
    const bridge=window.friendPi={
      voiceEvent(f){window.personalEvent=f;return ()=>{}},
      workVoiceEvent(f){window.workEvent=f;return ()=>{}},
      async personalVoice(r){requests.push(r);return {}},
      async workVoice(r){requests.push(r);if(r.op==='recheck')return 'received';if(r.op==='verify'&&window.rejectEdit)throw Error('blocked')},
      async read(){return {hash:'new',text:'different',path:'page.html'}},
      async deliveryView(){return new Promise(resolve=>window.complete=resolve)}
    };
    const fileRef={path:'memo.pdf',version:'binary',sessionId:'session'};
    const session={id:'test',kind:'chat',title:'图形修改',workspace:'/sample',status:'running'};
    const card={task:{id:'job',sessionId:'session',files:[]},status:'done',runId:'run',files:[]};
    const entry={reportId:'report',taskId:'job',runId:'run',file:fileRef,page:2};
    function Personal(){
      const input=useRef(null);
      const call=usePersonalVoice({owner:'owner',scopeKey:'ref',scope:()=>({taskId:'job',fileRef}),reader:useRef(null),toDraft:()=>false});
      window.p=call;
      return <div className="pi-manager-chat">
        <div className="pi-compose-wrap">
          <VoiceBar call={call} prompt={{input,model:'selected-model',draft:true,attachments:2,
            reference:{id:'ref',title:'memo.pdf',file:true,meta:'第 3 版 · 刚看到第 2 页'}}}/>
          <textarea defaultValue="草稿保留" ref={input}/>
          <VoiceButton call={call} disabled={false}/>
        </div>
      </div>;
    }
    function Work(){
      const [status,setStatus]=useState('running');
      const model=useWorkCall({...session,status},false);
      window.finishJob=()=>setStatus('idle');
      window.w=model;
      const input=useRef(null);
      return <div className="pi-content" data-work-studio="">
        <button onClick={()=>model.ask('conversation')}>持续</button>
        <button onClick={()=>model.ask('steer')}>单次</button>
        <WorkDeliveryWarnings model={model} pending={()=>false}/>
        <WorkSpeech model={model} context="chat" onCancel={()=>returnToDraft(input.current)}/>
        <textarea defaultValue="工作原稿" ref={input}/>
      </div>;
    }
    function Queue(){
      const model=useWorkCall(session,false);
      const settings={profiles:[{id:'profile',active:true,model:'local',baseUrl:'',locked:false}],
        permission:'ask',defaultMode:'steer',webProvider:'',webConfigured:false};
      const id='work-voice-10000000-0000-4000-a000-000000000001';
      const [queue,update]=useState([{id,mode:'steer',text:'【语音转写】只调整目录间距',status:'queued',attachments:[],revision:3}]);
      const act=async r=>{
        if(r.type==='queueEdit'){
          requests.push(r);
          update(r.op==='remove'?[]:[{...queue[0],text:r.text,revision:4}]);
        }
      };
      const view={session:{...session,model:'local',profileId:'profile',permission:'ask'},pending:[],messages:[],queue,tools:[],delta:''};
      return <div className="pi-content" data-work-studio=""><Composer compactWork view={view} workCall={model} settings={settings}
        draft="工作原稿" focusVersion={0} attachments={[]} setDraft={()=>{}} setAttachments={()=>{}} act={act}
        onSend={async()=>{}} onQuoteChange={()=>{}} onSettings={()=>{}}/></div>;
    }
    function Reading({table}){
      const [closed,close]=useState(false);
      const voiceBar=<VoiceBar call={{...window.p,active:true,focus:false,state:{mode:'listening',label:'我在听'}}} floating/>;
      const source={...entry,file:undefined,page:undefined,source:{path:'groups.csv',version:'s'}};
      return closed ? 'closed' : <DeliveryPane card={card} voiceBar={voiceBar} readOnly
        entry={table?source:entry} onReady={value=>window.ready=value} close={()=>close(true)} onPreview={()=>{}}/>;
    }
    function Focus(){
      const [focus,choose]=useState('choose');
      window.choose=choose;
      const edit={id:'edit',role:'tool',tool:'edit',file:'page.html',outcome:'ok',applied:true,
        text:'ok',after:'<button>OK</button>',hash:'old',afterHash:'old'};
      const row={id:'run',role:'tool',tool:'run_tests',error:true,outcome:'error',
        text:JSON.stringify({expected:'9px',actual:'2px',file:'page.html',line:1,
          viewport:{width:300,height:400},boundingBox:{x:20,y:20,width:150,height:40}})};
      const voice={call:{scope:'conversation'},signal:{mode:'listening'},checkId:'check'};
      return <section className="work-issue">
        <WorkIssueFocus key={focus} voice={voice} view={{session,messages:[edit,row],pending:[]}} row={row}
          locate={{checkId:'check',target:{view:focus}}} back={()=>{}} open={(...args)=>window.opened=args}
          compare={()=>'old current comparison'} region={()=>'old region'}/>
      </section>;
    }
    window.show=scene=>root.render(scene==='queue'?<Queue/>:scene==='work'?<Work/>:scene==='focus'?<Focus/>:
      scene==='personal'?<Personal/>:<Reading key={scene} table={scene==='table'}/>);
    window.show('personal');
  `;
  const path='src/pi/renderer';
  const scripts=buildSync({
    stdin:{contents:source,resolveDir:process.cwd()+'/'+path,loader:'tsx'}, bundle:true,write:false,jsx:'automatic',
    format:'iife',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
  });
  const styles=['delivery-reader','personal-voice','work-focus','voice-work','voice-reading','voice-prompt']
    .map(name=>readFileSync(path+'/'+name+'.css','utf8')).join('\n');
  return {js:scripts.outputFiles[0].text,styles};
}

if(executablePath)test('voice prompts, review, read-only checks and narrow captions use only bound simulated events',async()=>{
  const {js,styles}=fixture();
  const browser=await chromium.launch({executablePath,headless:true,args:[
    '--disable-background-networking','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND'
  ]});
  try {
    const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:640,height:520}});
    const errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>errors.push(r.url()));
    page.setDefaultTimeout(5000);
    await page.setContent('<style>*{box-sizing:border-box}body{margin:0}#root,.pi-manager-chat{width:100%;height:100vh;position:relative}'+styles+'</style><div id="root"></div>');
    await page.evaluate("Object.defineProperty(window,'localStorage',{value:{getItem:()=>null,setItem:()=>{},removeItem:()=>{}}});void 0");
    await page.addScriptTag({content:js});
    const state=(script:string)=>page.evaluate(script);
    const click=async(name:string)=>page.getByRole('button',{name,exact:true}).click();
    const frame=()=>page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    await click('语音通话');
    const notice=page.locator('.pv-notice');
    assert.doesNotMatch(await notice.innerText(),/留在输入框|Esc 返回|在本机转写|挂断后/);
    assert.match(await notice.innerText(),/第 3 版 · 刚看到第 2 页/);
    assert.match(await notice.innerText(),/selected-model/);
    assert.equal(await state('document.activeElement.textContent'),'取消');
    assert.equal(await page.locator('.pv-dial').count(),0);
    await page.keyboard.press('Escape');
    await frame();
    assert.equal(await state('document.activeElement.value'),'草稿保留');
    assert.equal(await state("requests.filter(x=>x.op!=='observe').length"),0);
    await click('语音通话');
    await click('不带引用');
    await click('开始通话');
    assert.deepEqual(await state('requests.at(-1).reference'),{});
    await state("window.keys=requests.at(-1);personalEvent({...keys,type:'state',mode:'transcribing',label:'正在听你说',subtitle:'这里是一段连续语音。'.repeat(55)+'到最后一句'})");
    await state('p.setFocus(true)');
    const caption=page.locator('.pv-caption');
    await page.getByText('正在听你说').waitFor();
    await frame();
    const atEnd=()=>caption.evaluate(n=>n.scrollHeight-n.scrollTop-n.clientHeight<3);
    assert.equal(await atEnd(),true);
    await click('↑ 查看前文');
    assert.equal(await atEnd(),false);
    await click('跟随最新一句');
    await frame();
    assert.equal(await atEnd(),true);
    await state("personalEvent({...keys,type:'state',mode:'speaking',label:'助理在说',subtitle:'这次一共两千零四十件，接下来核实退款。'})");
    await page.getByText('2,040 件').waitFor();
    assert.equal(await page.locator('.pv-sentence').count(),2);
    await state("p.setFocus(false);window.approvals=(id,n)=>({type:'approval',approval:{id,label:'永久删除 '+n+' 份文件？',target:'旧版导出',confirmLabel:'永久删除'}})");
    await state("personalEvent({...keys,...approvals('stale',66),token:'other-call'});personalEvent({...keys,type:'manual',text:'允许'})");
    assert.equal(await page.locator('.voice-approval').count(),0);
    assert.equal(await state("requests.filter(x=>x.op==='approval').length"),0);
    await state("personalEvent({...keys,...approvals('revision-36',36)})");
    await page.getByText('永久删除 36 份文件？').waitFor();
    await page.setViewportSize({width:320,height:500});
    await frame();
    assert.equal(await page.locator('.voice-approval').evaluate(n=>n.scrollWidth > n.clientWidth),false);
    const evidence=process.env.FRIEND_VOICE_UI_EVIDENCE;
    if (evidence) await page.locator('.pv-bar').screenshot({path:evidence+'/main-approval-36.png'});
    await state("personalEvent({...keys,type:'approval'});personalEvent({...keys,...approvals('revision-12',12)})");
    await page.getByText('永久删除 12 份文件？').waitFor();
    assert.equal(await page.getByText('永久删除 36 份文件？').count(),0);
    assert.equal(await state("requests.filter(x=>x.op==='approval').length"),0);
    if (evidence) await page.locator('.pv-bar').screenshot({path:evidence+'/main-approval-12.png'});
    await click('永久删除');
    await frame();
    assert.equal(await page.getByRole('button',{name:'永久删除',exact:true}).isDisabled(),true);
    assert.deepEqual(await state("requests.filter(x=>x.op==='approval').map(x=>[x.approvalId,x.decision])"),[['revision-12','allow']]);
    await state("personalEvent({...keys,type:'approval'});personalEvent({...keys,type:'state',mode:'speaking',label:'助理在说',subtitle:'已删除 12 份文件。'})");
    await page.getByText('已删除 12 份文件。').waitFor();
    assert.equal(await page.getByRole('button',{name:'转为文字草稿'}).count(),0);
    if (evidence) await page.locator('.pv-bar').screenshot({path:evidence+'/main-receipt-12.png'});
    await page.setViewportSize({width:640,height:520});
    await state("personalEvent({...keys,type:'state',mode:'ended',label:'已挂断'})");
    await click('语音通话');
    assert.equal(await state("requests.filter(x=>x.op==='start').length"),1);
    await click('开始通话');
    assert.equal(await state('requests.at(-1).reference.fileRef.version'),'binary');
    await state("show('reading')");
    await page.getByText('正在打开memo.pdf 的第 2 页').waitFor();
    assert.equal(await state('window.ready'),undefined);
    await page.getByRole('dialog', {name:'交付预览'})
      .locator('.pv-opening').getByRole('button', {name:'取消', exact:true}).click();
    await state("complete({documents:[{role:'result',path:'memo.pdf',version:'binary',pageCount:3}]})");
    await frame();
    assert.notEqual(await state('window.ready'),true);
    await state("window.complete=null;show('table')");
    await page.waitForFunction('!!window.complete');
    await state("complete({documents:[{role:'source',path:'groups.csv',version:'s',complete:true,rows:[...Array.from({length:24},(_,i)=>({row:i+1,cells:['记录'+i,'45']})),{row:25,cells:['合计','1234']}]}]})");
    const foot=page.locator('.pv-source-total');
    await foot.waitFor();
    const bottom=()=>foot.evaluate(n=>n.getBoundingClientRect().bottom);
    const before=await bottom();
    assert.ok(before<=await page.locator('.pv-float').evaluate(n=>n.getBoundingClientRect().top));
    assert.ok(await page.locator('.fr-table-scroll').evaluate(n=>{n.scrollTop=140;return n.scrollTop>0}));
    assert.equal(await bottom(),before);
    await state("show('work')");
    await click('持续');
    assert.equal(await state('document.activeElement.textContent'),'取消');
    await page.keyboard.press('Escape');
    await frame();
    assert.equal(await state('document.activeElement.value'),'工作原稿');
    await click('单次');
    await state('finishJob()');
    await page.getByText(/本轮任务已结束/).waitFor();
    assert.equal(await page.locator('.wf-consent').count(),0);
    assert.equal(await state("requests.filter(x=>x.op==='start').length"),2);
    await click('持续');
    await click('开始通话');
    await state("window.owner=requests.at(-1);workEvent({...owner,type:'review',text:'保留标题，只调整日期格式。',highlights:['只调整日期格式'],turnId:'t'})");
    await page.getByText('只调整日期格式').waitFor();
    await click('编辑');
    const editor=page.getByLabel('核对语音调整');
    await state('window.rejectEdit=true');
    await editor.fill('调整这里。');
    await click('完成编辑');
    assert.ok(await page.getByText('发送调整').isDisabled());
    await click('编辑');
    await state('window.rejectEdit=false');
    await editor.fill('只调整日期格式。');
    await click('完成编辑');
    await click('发送调整');
    await state("workEvent({...owner,type:'receipt',status:'unknown',turnId:'t',requestId:'synthetic-handle'})");
    await page.getByText('接收状态未知', {exact:true}).waitFor();
    assert.equal(await page.getByText('synthetic-handle').isVisible(),false);
    await click('重新核对');
    await page.getByText('工作会话已收到').waitFor();
    assert.deepEqual(await state("requests.filter(x=>['submit','recheck'].includes(x.op)).map(x=>x.op)"),['submit','recheck']);
    assert.equal(await page.locator('textarea').inputValue(),'工作原稿');
    await state("show('queue')");
    const queued=page.locator('.wf-queued');
    await frame();
    assert.deepEqual(errors,[]);
    await queued.waitFor();
    assert.equal(await page.locator('.pi-queue-heading').count(),0);
    assert.match(await queued.innerText(),/已排队，等待工作会话确认/);
    assert.doesNotMatch(await queued.innerText(),/即时纠偏|语音转写/);
    await queued.getByText('编辑').click();
    const editing=page.getByLabel('编辑待处理消息');
    assert.equal(await editing.inputValue(),'只调整目录间距');
    await editing.fill('只调整页脚边距');
    await queued.getByText('保存').click();
    await queued.getByText('只调整页脚边距').waitFor();
    assert.deepEqual(await state("requests.filter(x=>x.op==='checkEdit').map(x=>[x.text,x.revision])"),[['只调整页脚边距',3]]);
    await queued.getByText('撤回').click();
    await queued.waitFor({state:'detached'});
    assert.deepEqual(await state("requests.filter(r=>r.type==='queueEdit').map(r=>[r.op,r.revision,r.text||''])"),
      [['edit',3,'【语音转写】只调整页脚边距'],['remove',4,'']]);
    await state("show('focus')");
    await page.getByRole('button', { name: /看代码/ }).waitFor();
    await page.getByRole('button', { name: /看按钮/ }).waitFor();
    assert.equal(await page.getByText(/可以直接说/).count(), 0);
    await state("choose('code')");
    await page.getByRole('heading', { name: '文件或行号已变更' }).waitFor();
    assert.equal(await page.getByText('old current comparison').count(),0);
    await click('查看当前文件');
    assert.deepEqual(await state('opened'),['page.html']);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
});
