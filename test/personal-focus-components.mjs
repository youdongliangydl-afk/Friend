// Component-only browser interaction tests. No app preload or IPC.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const {values}=parseArgs({options:{out:{type:'string'}}});
assert.ok(values.out);
const out=resolve(values.out);
mkdirSync(out,{recursive:true});
const {outputFiles}=await build({
  bundle:true,write:false,jsx:'automatic',platform:'browser',outdir:'fixture',
  stdin:{loader:'tsx',resolveDir:resolve(import.meta.dirname,'../src/pi/renderer'),contents:`
    import {createRoot} from 'react-dom/client';
    import {MatterRail} from './MatterRail';
    import {FreefallControls,FreefallMessageSlot} from './FreefallControls';
    import {DeliveryPane} from './DeliveryPane';
    import './freefall.css';
    import './delivery-reader.css';
    const events=window.log=[];
    const root=createRoot(document.querySelector('main'));
    const job=(id)=>({id,topic:'周报',status:'done',sessionId:'session-'+id,matterId:'ledger',files:[
      {path:'月报.txt',version:'copy-'+id,sessionId:'session-'+id,runId:'run-'+id,at:3,snapshotAvailable:true}
    ]});
    const tasks=[job('a'),job('b')];
    const noop=()=>{};
    const group={id:'ledger',key:'matter:ledger',tasks};
    const render=(reverse=false,numbered=false)=>{
      const reports=new Map(tasks.map((task,i)=>[task.id,[{task,status:'done',
        runId:'run-'+task.id,deliveryVersion:numbered?i+3:undefined,files:task.files}]]));
      root.render(<MatterRail tab="matters" groups={[group]} decisions={[]} reference={group.key} reports={reports}
        reportTimes={new Map([['a',reverse?9:1],['b',5]])} setTab={noop} expanded={false}
        browseKey={group.key} onQuote={()=>events.push('illegal quote')} onClose={noop} onExpand={noop}
        onOpenReport={(id,_,v)=>events.push(['report',id,v??null])}
        onFile={(task,file,id)=>events.push(['file',task.id,id,file.version])}/>);
    };
    window.sequence=render;
    render();
    const messages=[{role:'user',text:'相同的话',id:'original'},{role:'user',text:'相同的话',id:'more-recent'}];
    const request={token:'local-token',entryId:'original',phase:'confirm',app:'文稿',bundle:'test.app',title:'项目',
      action:'输入一行',input:'一句话'};
    window.friendPi={deliveryView:async()=>({documents:[]}),doroMac:async arg=>events.push(arg.action)};
    window.viewCase=(phase='confirm',reader=true)=>{
      const close=()=>window.viewCase(phase,false);
      const call={active:true,state:{mode:'listening'},revealChat:close};
      root.render(<div className="pi-manager-chat" style={{position:'relative',width:480,height:500}}>
        <FreefallControls ownerId="owner" messages={messages} call={call} activity={{...request,phase}}/>
        <div className="pi-chat-scroll">{messages.map(m=><div key={m.id}>{m.text}<FreefallMessageSlot message={m}/></div>)}</div>
        <div data-freefall-dock="" />
        {reader&&<DeliveryPane entry={{reportId:'receipt',taskId:'a',runId:'r'}} card={{task:tasks[0]}} close={close}
          onPreview={noop} readOnly={true} voiceBar={<div>通话中</div>}/>}
      </div>);
    };
  `}
});
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--disable-background-networking','--use-mock-keychain']});
const proof={errors:[],blocked:[],checks:[],events:[]};
try{
  const page=await browser.newPage({viewport:{width:860,height:680}});
  page.setDefaultTimeout(6000);
  page.on('pageerror',e=>proof.errors.push(String(e)));
  await page.route('**/*',r=>{proof.blocked.push(r.request().resourceType());return r.abort()});
  await page.setContent('<main></main>');
  for(const file of outputFiles)if(file.path.endsWith('.css'))await page.addStyleTag({content:file.text});
  await page.addScriptTag({content:outputFiles.find(file=>file.path.endsWith('.js')).text});
  const row=page.locator('.pa-edition').first();
  for(const [reverse,numbered,key] of [[false,false,'b'],[true,false,'a'],[false,true,'b']]){
    await page.evaluate(([reverse,numbered])=>window.sequence(reverse,numbered),[reverse,numbered]);
    await page.waitForFunction(([key,numbered])=>{
      const top=document.querySelector('.pa-edition .pa-report');
      return top?.dataset.reportId===key&&top.innerText.includes(numbered?'第 4 版':'汇报 2');
    },[key,numbered]);
    await row.locator('.pa-file').click();
    await row.locator('.pa-report').click();
    const events=await page.evaluate(()=>window.log.splice(0));
    assert.deepEqual(events,[['file',key,key,'copy-'+key],['report',key,numbered?4:null]]);
    proof.events.push(events);
  }
  proof.checks.push('P05 no version / reordered / explicit version retain distinct file and report targets, no quote');
  await page.evaluate(()=>window.viewCase());
  const dialog=page.locator('dialog[open]');
  await dialog.locator('.ff-reminder button').first().click();
  await dialog.waitFor({state:'detached'});
  const panel=page.locator('.pa-freefall');
  assert.equal(await panel.evaluate(el=>el.parentElement.dataset.freefallMessage),'original');
  assert.equal(await panel.count(),1);
  assert.deepEqual(await page.evaluate(()=>window.log),[]);
  proof.checks.push('P01 reader to older exact message with duplicate text, no consent');
  await page.evaluate(()=>window.viewCase('active'));
  await dialog.locator('.pa-freefall[data-phase="active"]').waitFor();
  await dialog.getByText('停止操作',{exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.log),['freefallStop']);
  proof.checks.push('P02 stop stays reachable inside modal reader');
  assert.deepEqual(proof.errors,[]);
  assert.deepEqual(proof.blocked,[]);
  proof.passed=true;
}finally{
  writeFileSync(join(out,'components.json'),JSON.stringify(proof,null,2));
  console.log(proof);
  await browser.close();
}
