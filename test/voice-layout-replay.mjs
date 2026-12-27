// Run from a development checkout with its Electron dependency and dist-pi.
// node test/voice-layout-replay.mjs --out /path/to/isolated/evidence [--dist /path/to/dist-pi]
// --baseline records pre-fix geometry for comparison. It is not a release gate.
import fs from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {injectTestAudio, injectTestWindow} from './personal-focus-fixture.mjs';
import {brief, ledger as input} from './voice-layout-sample.mjs';
import {repo, isolatedApp, fixture, tool, lastUser, toolNames, toolText} from './pi-desktop-fixture.mjs';

const {values} = parseArgs({options:{out:{type:'string'}, dist:{type:'string'}, baseline:{type:'boolean'}}});
assert.ok(values.out && !process.env.FRIEND_TEST_CANDIDATE,'Pass --out and use isolated development Electron only');
const root = resolve(values.out);
fs.mkdirSync(root,{recursive:true});
const out=fs.mkdtempSync(join(root, values.baseline?'before-':'after-'));
const write=(name,o)=>fs.writeFileSync(join(out,name+'.json'),JSON.stringify(o,null,2));
const sha=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const source=resolve(values.dist || join(repo,'dist-pi'));
const temp=fs.mkdtempSync(join(tmpdir(),'friend-voice-layout-'));
process.on('exit',()=>fs.rmSync(temp,{recursive:true,force:true}));
const sandbox=join(temp,'dist-pi'),entry=join(sandbox,'main.cjs'),asset=n=>join(source,n);
assert.ok(fs.lstatSync(asset('main.cjs')).isFile(),'Plain unlinked test entry required');
fs.cpSync(source,sandbox,{recursive:true});
fs.symlinkSync(join(repo,'node_modules'),join(temp,'node_modules'),'dir');
// Only this test copy replaces the audio/visibility boundary. Production
// renderer, preload, storage, permission gates, voice service and workers run.
let main=fs.readFileSync(entry,'utf8');
const patch=(x,y)=>{assert.equal(main.split(x).length,2,x);main=main.replace(x,y)};
main=injectTestWindow(injectTestAudio(main));
// Hold the first completed page read until the loading frame is captured.
// Both checks of the active desk and the original response remain intact.
const delivery = main.match(/const \w+ = await coordinator\.manager\.deliveryView\((\w+)\);/);
assert.ok(delivery,'delivery read boundary missing');
patch(delivery[0],delivery[0]+`
if (${delivery[1]}.preview?.page===2 && !globalThis.voiceFixture.readGate) {
  const gate=globalThis.voiceFixture.readGate=Promise.withResolvers();
  await Promise.race([gate.promise,new Promise(resolve=>setTimeout(resolve,10000))]);
}`);
fs.writeFileSync(entry,main);
const {productName,commit}=JSON.parse(fs.readFileSync(asset('build-info.json'),'utf8'));
const proof={productName,commit,deviceStub:true,packaged:false,baseline:!!values.baseline, isolated:true,realMicrophone:false,realModel:false,main:sha(asset('main.cjs')),copy:sha(entry),
  replay:sha(import.meta.filename),sample:sha(join(repo,'test/voice-layout-sample.mjs')),
  renderer:sha(asset('renderer.js')),css:sha(asset('renderer.css')),preload:sha(asset('preload.cjs')),checks:[],events:[],errors:[],screens:[]};
const assets=fs.readdirSync(source).filter(n=>/\.(?:m?js|css|html|cjs)$/.test(n));
for(const n of assets)if(n!=='main.cjs') assert.equal(sha(asset(n)),sha(join(sandbox,n)),n);
write('assets',Object.fromEntries(assets.map(n=>[n,sha(asset(n))])));
console.log('SLOT',out);
const check=(name,ok,details={})=>{proof.checks.push({name,ok:!!ok,details});write('result',proof);assert.ok(ok,name+' '+JSON.stringify(details));console.log('OK',name)};
const later=ms=>new Promise(r=>setTimeout(r,ms));
const original=brief(), revised=brief(true);
let applied=false, originalTask, revision=false;
const submit=Promise.withResolvers(), prepare=Promise.withResolvers(), edit=Promise.withResolvers();
const modelSummary='首周净成交一千一百八十单，接下来我想先说说退款。';
const endpoint=await fixture(async(body,n)=>{
 const user=lastUser(body);const prev=body.messages.at(-1);const name=prev.role==='tool'?prev.tool_call_id:'';
 proof.events.push({n,name});
 const command=(key,arg)=>tool(key,arg,'v_'+key+'_'+n);
 if(user.includes('[Friend 任务事件]')){
  const batch=JSON.parse(user.split('[Friend 任务事件]').at(-1).trim());
  if(!name)return command('task_inspect',{taskId:batch[0].taskId});
  const r=JSON.parse(toolText(body).at(-1));
  if(name.startsWith('v_task_inspect'))return command('task_review',{verdict:'done',taskId:r.taskId,runId:r.runId,summary:revision?'另存了新版，首页先讲建议，保留了原版和后两页。':modelSummary});
  return '已核实。';
 }
 if(!toolNames(body).includes('task_create')){
    await (revision ? edit : prepare).promise;
    if(revision){
      if(!name)return command('write',{path:'简报新版.pdf',content:revised});
      return '已按原授权另存首页修订稿。';
    }
    if(!name)return command('read',{path:'表格.csv'});
    const res=JSON.parse(toolText(body).at(-1));
    if(name.startsWith('v_read')){
      assert.equal(res.content,input);
      return command('write',{path:'简报.pdf',content:original});
    }
    assert.equal(res.status,'applied');applied=true;
    return '已经核对表格并生成三页简报。';
 }
 if(user.includes('首页先讲建议')){
   if(!name)return command('task_inspect',{taskId:originalTask});
   if(name.startsWith('v_task_inspect')){
      revision=true;
      return command('task_continue',{taskId:originalTask,text:'首页改为建议，另存 简报新版.pdf。保留原件以及后两页。',noTerminal:true});
   }
   return '我会保留原文件，只修改首页。';
 }
 if(user.includes('本周简报')&&!name){await submit.promise;return command('task_create',{title:'演示复核',topic:'业务周会',goal:'读取 表格.csv，生成三页报告到 简报.pdf。',outputPaths:['简报.pdf'],noTerminal:true})}
 if(name)return '好，只看净成交。我去核对订单和反馈。';
 throw Error('Unexpected turn in the voice fixture');
});
const client=await isolatedApp(endpoint,undefined,{hidden:true,profileName:productName});
let page,app,owner;
const state=()=>page.evaluate(id=>window.friendPi.view(id),owner);
const snapshot=()=>page.evaluate(()=>window.friendPi.snapshot());
const btn=name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
const box=()=>page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
const wait=async(fn,reason,ms=12000)=>{const t=Date.now();while(Date.now()-t<ms){if(await fn())return;if(endpoint.errors.length)throw Error(endpoint.errors.at(-1));await later(70)}throw Error(reason)};
const snap=async(label,delay=200)=>{
 await later(delay);
 const file=join(out,label+'.png');
 await page.screenshot({path:file,scale:'css'});
 const layout=await page.evaluate(()=>{
   const sel=['.pi-manager-chat','.pi-compose-wrap','.pv-bar','.pv-caption','.pv-actions','.pv-check','.pa-rail','.fr-reader[open]',
    '.pv-row','.pv-doc-top','.pv-float','.fr-page','.fr-paper','.pv-pdf-page','.pv-focus .pv-interrupt-hint','.pv-focus',
    '.fr-files select','.fr-navigation','.pv-doc-options','.pv-end','.pv-extract','.pv-large'];
   const bounds=Object.fromEntries(sel.map(k=>{
     const el=[...document.querySelectorAll(k)].find(x=>x.getClientRects().length);
     if(!el)return [k,null];
     const r=el.getBoundingClientRect();
     return [k,{x:r.x,y:r.y,w:r.width,h:r.height,overflow:el.scrollWidth-el.clientWidth,scroll:el.scrollHeight-el.clientHeight}];
   }));
   const {appearancePeriod,appearanceStyle}=document.documentElement.dataset;
   const paper=document.querySelector('.fr-reader[open] .fr-page'), rows=Array.from(paper?.querySelectorAll('.fr-grid tbody tr')??[]);
   const last=rows.at(-1),cell=last?.querySelector('td');
   const table=last&&cell?{
     rowCount:rows.length, rowHeight:last.getBoundingClientRect().height,
     fontSize:getComputedStyle(cell).fontSize,lastBottom:last.getBoundingClientRect().bottom,
     bottom:paper.getBoundingClientRect().bottom, firstVisible:rows.findIndex(r=>r.getBoundingClientRect().top>=paper.getBoundingClientRect().top),
     visible:rows.filter(r=>r.getBoundingClientRect().bottom<=paper.getBoundingClientRect().bottom+.5).length,
     scroll:paper.scrollHeight-paper.clientHeight,
     navigationHeight:document.querySelector('.fr-reader .pv-doc-top')?.getBoundingClientRect().height,
     callTop:document.querySelector('.fr-reader .pv-float')?.getBoundingClientRect().top
   }:undefined;
   return {table,width:innerWidth,height:innerHeight,period:appearancePeriod,style:appearanceStyle,
     mode:document.querySelector('.pv-bar')?.dataset.voice,caption:document.querySelector('.pv-caption')?.innerText,bounds};
 });
 proof.screens.push({label,hash:sha(file),layout});write('result',proof);
 console.log('FRAME',label,layout.period,layout.style,layout.mode,layout.caption?.slice(0,32));
};
let eId=0;
const fake=async e=>{
 const n=++eId;
 for(let retry=0;retry<3;retry++){
   try{return await app.evaluate((_,{n,e})=>{
    const f=globalThis.voiceFixture;
    if(f.last!==n){f.last=n;f.offer(e)}
   },{n,e})}catch(err){if(!String(err).includes('context was destroyed')||retry===2)throw err;await later(200)}
 }
};
const facts=()=>app.evaluate(()=>{const {tts,count,stops,closed}=globalThis.voiceFixture;return {tts,count,stops,closed}});
const mode=()=>page.locator('.pv-bar').filter({visible:true}).first().getAttribute('data-voice',{timeout:1200}).catch(()=>null);
let nonce=0;
const partial=async text=>{
 await fake({type:'speech'});await fake({type:'level',level:.73});
 await fake({type:'partial',text});
};
const final=(text,id='u'+(++nonce))=>fake({type:'final',id,text});
const speak=async text=>{await partial(text);await later(100);await final(text)};
const picture=async n=>{
 await page.locator('.fr-reader[open] [data-page-number="'+n+'"]').waitFor({timeout:23000});
 await page.locator('.pv-pdf-page').waitFor({timeout:18000});
 await wait(()=>page.locator('.pv-pdf-page').evaluate(img=>img.complete&&img.naturalWidth>600),'page bitmap');
};
const applyTheme=async(style,period)=>{
 await page.emulateMedia({colorScheme:period});
 await page.evaluate(style=>window.friendPi.act({type:'settings',patch:{desktop:{theme:'system',lightPalette:style,darkPalette:style}}}),style);
 await wait(()=>page.evaluate(([s,p])=>{
   const d=document.documentElement.dataset;
   return d.appearanceStyle===s&&d.appearancePeriod===p;
 },[style,period]),'appearance '+style+' '+period);
};
const open=async()=>{
 await btn('语音通话').click();if(await btn('开始通话').isVisible())await btn('开始通话').click();
};
try{
 ({page,app}=await client.launch(entry));
 page.on('pageerror',e=>proof.errors.push(e.message));page.setDefaultTimeout(5800);
 await page.setViewportSize({width:1440,height:900});
 await page.emulateMedia({colorScheme:'light'});
 await btn('Personal Agent').click({timeout:18000});
 if(await btn('主对话').isVisible())await btn('主对话').click();
 await box().waitFor();owner=(await snapshot()).assistantId;
 check('真实隐藏客户端、隔离资料目录',!!owner&&await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().every(w=>!w.isVisible())));
 await applyTheme('blue','light');await page.mouse.move(3,3);
 const work=join(client.workspace,'新品上市');fs.mkdirSync(work);
 fs.writeFileSync(join(work,'表格.csv'),input);
 await app.evaluate(({dialog},path)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})},work);
 await page.locator('.pi-assignment-project').first().click();
 await page.getByRole('button',{name:/选择.*文件夹/}).first().click();
 await wait(async()=>(await state()).session.delegationRoot===work,'choose project');
 const draft='保留这句未发送的草稿。';await box().fill(draft);
 await open();await wait(async()=>await mode()==='listening','audio started');
 // 01. Correct a partial utterance; hold the worker while the reply is visible.
 await partial('先看销售……');await snap('01-01');
 await final('先看销售。');await snap('01-02');
 await partial('等一下，只看退款后的数字。');await snap('01-03');
 check('改口前不启动工作',endpoint.requests.length===0);
 const correction='等一下，只看退款后的数字。读取 表格.csv，制作本周简报，交付 简报.pdf。';
 await final(correction,'correction');await final(correction,'correction');await snap('01-04');
 await wait(async()=>await mode()==='waiting' && endpoint.requests.length>0,'submitted turn',18000);
 await snap('01-05');submit.resolve();
 await wait(async()=>(await snapshot()).tasks.some(t=>t.status==='running'),'work started',18000);await snap('01-06');
 const users=(await state()).messages.filter(m=>m.role==='user');
 check('只有纠正后的整句进入主会话，任务只创建一次',users.length===1&&users[0].text.includes('退款后')&&!users[0].text.includes('先看销售')&&(await snapshot()).tasks.length===1);
 prepare.resolve();
 await wait(async()=>(await state()).messages.some(m=>m.personalDelivery),'three-page delivery',30000);
 const report=(await state()).messages.find(m=>m.personalDelivery).personalDelivery;
 check('授权项目生成可核对简报',applied&&fs.readFileSync(join(work,'简报.pdf'),'utf8')===original&&report.items[0].files[0].path==='简报.pdf');
 const pin=report.items[0];originalTask=pin.taskId;
 const req={reportId:report.id,taskId:pin.taskId,runId:pin.runId};
 const docs=await page.evaluate(req=>window.friendPi.deliveryView(req),req);
 check('三个原页及源表都有回执',docs.documents.some(d=>d.role==='result'&&d.pageCount===3)&&docs.documents.some(d=>d.path==='表格.csv'&&d.role==='source'));

 // 05. Open a real page by voice without asking the model to re-execute.
 await wait(async()=>await mode()==='speaking','spoken report');
 await btn('专注模式').click();
 await page.locator('.pv-focus').waitFor();await snap('05-01');
 const before=await facts(),requests=endpoint.requests.length;
 const pageRequest='第二页打开，我看看。';
 await partial(pageRequest);await snap('05-02');
 await page.locator('.pa-rail__tabs').getByRole('button',{name:'文件',exact:true}).click();
 await final(pageRequest);
 await page.locator('.fr-reader[open]').waitFor({timeout:23000});
 await wait(()=>app.evaluate(()=>!!globalThis.voiceFixture.readGate),'second page returned');
 await snap('05-03');
 await app.evaluate(()=>globalThis.voiceFixture.readGate.resolve());
 await picture(2);await snap('05-04',30);
 await wait(async()=>await mode()==='listening','page ready');await snap('05-05',740);
 check('插话先停播，翻页未派新任务',endpoint.requests.length===requests&&(await facts()).stops===before.stops+1);
 check('第 2 页可读，语音浮条只有一个',await page.locator('.fr-reader .pv-float').count()===1&&await page.locator('.fr-reader').textContent().then(s=>s.includes('Orders and refunds')));

 // 06. Inspect the recorded source, return to the report, and save a separate revision.
 const sourceRequest='这八十单退款，打开原表看看。';
 await partial(sourceRequest);await snap('06-01');await final(sourceRequest);
 const sourceReady=()=>wait(async()=> (await page.locator('.fr-reader').innerText()).includes('全额退款'),'read source',20000);
 await sourceReady();await snap('06-02');
 check('按已读回执展示来源，查阅不触发执行',endpoint.requests.length===requests&&(await page.locator('.fr-reader').innerText()).includes('1180'));
 const revisionRequest='回到简报，首页先讲建议。原版留着。';
 await partial(revisionRequest);await snap('06-03');await final(revisionRequest);
 await wait(async()=> (await state()).messages.some(m=>m.role==='user'&&m.text.includes('首页先讲建议')),'compound sent',19000);
 await picture(1);await snap('06-04');
 check('返回原简报后再提交修改', (await page.locator('.fr-reader').textContent()).includes('Week one in review')&&!fs.existsSync(join(work,'简报新版.pdf')));
 edit.resolve();
 await wait(async()=>fs.existsSync(join(work,'简报新版.pdf')),'new version',22000);
 await wait(async()=> (await state()).messages.filter(m=>m.personalDelivery).length>=2,'second report',26000);
 const verifyFiles=()=>fs.readFileSync(join(work,'简报新版.pdf'),'utf8')===revised&&fs.readFileSync(join(work,'简报.pdf'),'utf8')===original&&fs.readFileSync(join(work,'表格.csv'),'utf8')===input;
 check('另存新文件，源表与原版不变，新版只改首页',verifyFiles()&&original.split('5 0 obj')[1].split('xref')[0]===revised.split('5 0 obj')[1].split('xref')[0]);
 const back=async()=>{await speak('回到主对话。');await wait(async()=>!(await page.locator('.fr-reader').count()),'back to conversation')};
 const preview=name=>page.locator('[data-file-path="'+name+'"][data-delivery-preview]').filter({visible:true}).last();
 const railFile=name=>page.locator('.pa-file').filter({hasText:name}).first();
 await railFile('简报新版.pdf').waitFor();
 await wait(async()=>await mode()==='speaking','spoken revision');
 check('完成另存时仍能看原简报',(await page.locator('.fr-reader').textContent()).includes('Week one in review'));
 await railFile('简报新版.pdf').click();
 await picture(1);await snap('06-05');
 check('原版不会自动被替换，主动查看新版可见首页建议',(await page.locator('.fr-reader').textContent()).includes('Check the base dimensions first'));
 await railFile('简报.pdf').click();await picture(1);
 check('右栏原版可独立打开',(await page.locator('.fr-reader').textContent()).includes('Week one in review'));
 await railFile('简报新版.pdf').click();await picture(1);
 await wait(async()=>(await page.locator('.fr-reader').textContent()).includes('Check the base dimensions first'),'new first page');
 await app.evaluate(()=>globalThis.voiceFixture.device.stopSpeaking());
 await wait(async()=>await mode()==='listening','revised report finished');
 await snap('06-06',420);
 await back();await snap('both-receipts');
 check('两次交付可回看，仍在同一通话',await preview('简报.pdf').isVisible()&&await preview('简报新版.pdf').isVisible()&&(await facts()).count===1);
 const day=proof.screens.filter(s=>/^\d{2}-/.test(s.label)).map(s=>s.layout);
 check('01、05、06 全部 17 个分镜均为 1440 × 900 日间清透蓝',day.length===17&&day.every(l=>l.width===1440&&l.height===900&&l.period==='light'&&l.style==='blue'));
 const tasks=(await snapshot()).tasks.length,turns=(await state()).messages.filter(m=>m.role==='user').length;

 // Dedicated runs after the complete day flow. Do not carry a forced dark theme into 06.
 await preview('简报.pdf').click();await picture(1);
 await btn('下一页').click();await picture(2);
 await applyTheme('blue','dark');await snap('night-pdf');
 await applyTheme('blue','light');await page.setViewportSize({width:1030,height:750});await snap('narrow-pdf');
 await page.setViewportSize({width:640,height:520});await snap('minimum-pdf');
 await page.locator('.pv-extract summary').click();await snap('minimum-extract');
 await page.locator('.pv-extract summary').click();
 await btn('核对数字').click();await snap('minimum-audit');
 await btn('预览').click();await picture(2);
 await speak(sourceRequest);await sourceReady();await snap('minimum-source');
 await page.setViewportSize({width:1030,height:750});await snap('narrow-source');
 await applyTheme('blue','dark');await snap('narrow-night-source');
 if(!values.baseline){
   const metrics=await page.evaluate(()=>{
     const stage=document.querySelector('.fr-reader[open] .fr-page');
     const head=document.querySelector('.pv-source-tools');
     const rows=[...stage.querySelectorAll('.fr-grid tbody tr')];
     const box=stage.getBoundingClientRect(), last=rows.at(-1).getBoundingClientRect();
     const controls=document.querySelector('.pv-float').getBoundingClientRect();
     return {rows:rows.length,last:last.bottom,visible:box.bottom,toolbar:head?.getBoundingClientRect().height,
       fontSize:getComputedStyle(rows.at(-1).querySelector('td')).fontSize,height:last.height,caption:controls.top,overflow:stage.scrollHeight-stage.clientHeight};
   });
   check('P06 深色窄窗原表单排、合计完整、通话条不遮挡',metrics.toolbar<=56&&metrics.rows===9&&metrics.height>=50&&metrics.fontSize==='13px'&&
     metrics.last<=metrics.visible&&metrics.visible<metrics.caption&&metrics.overflow===0,metrics);
   const zoom = factor=>app.evaluate(({BrowserWindow},factor)=>{
     const web=BrowserWindow.getAllWindows()[0].webContents;
     web.setZoomFactor(factor);return web.getZoomFactor();
   },factor);
   const applied=await zoom(1.2);
   await snap('zoom-source');
   const zoomed=proof.screens.at(-1).layout;
   check('P06 放大后资料可滚动，结束按钮可见',Math.abs(applied-1.2)<.01&&
     zoomed.table.lastBottom-zoomed.table.scroll<=zoomed.table.bottom+1&&await btn('结束通话').isVisible(),{applied});
   await zoom(1);await snap('restored-source');
   const list=page.locator('.fr-reader [aria-label="查看交付及来源"]');
   const originalIndex=await list.inputValue();
   const labels=await list.locator('option').evaluateAll(options=>options.map(o=>({value:o.value,text:o.textContent})));
   const reportFile=labels.find(o=>o.text.includes('简报.pdf'));
   check('P06 文件选择保留原简报与来源',!!reportFile&&labels.some(o=>o.value===originalIndex&&o.text.includes('表格.csv')),{labels});
   await list.selectOption(reportFile.value);await picture(1);await snap('switched-to-brief');
   await list.selectOption(originalIndex);await sourceReady();
   await btn('核对数字').click();await page.locator('.fr-audit').waitFor();
   await btn('预览').click();await sourceReady();await snap('restored-after-audit');
   check('P06 回原表与核对未发送新要求',verifyFiles()&&(await state()).messages.filter(m=>m.role==='user').length===turns);
 }
 await page.setViewportSize({width:1440,height:900});await snap('night-source');
 for(const style of ['neutral','sand','jade']){
   for(const period of ['light','dark']){
     await applyTheme(style,period);await snap(style+'-'+period);
   }
 }
 const appearance=proof.screens.filter(({label})=>/^(?:neutral|sand|jade)-|^(?:night|narrow)-source$/.test(label));
 check('四种配色均能跟随日夜切换',appearance.length===8&&appearance.every(({label,layout:l})=>{
   const [name,period]=label.split('-');
   return period==='source'?l.style==='blue'&&l.period===(name==='night'?'dark':'light'):l.style===name&&l.period===period;
 }));
 await applyTheme('neutral','light');
 if(!values.baseline)await btn('专注模式').click();
 else {await back();await btn('专注模式').click()}
 await page.locator('.pv-focus').waitFor();await snap('focus-idle');
 await page.setViewportSize({width:910,height:640});
 await partial('这一段保持完整。'.repeat(16));await snap('focus-long');
 await page.setViewportSize({width:640,height:520});await snap('minimum-focus');
 await btn('收起专注').click();
 await btn('静音').click();await btn('恢复通话').waitFor();await snap('narrow-muted');
 await btn('恢复通话').click();await wait(async()=>await mode()==='listening','resume');
 check('查看和切换外观不派新任务、不写文件、不丢草稿',verifyFiles()&&(await snapshot()).tasks.length===tasks&&(await state()).messages.filter(m=>m.role==='user').length===turns&&await box().inputValue()===draft);
 await btn('结束通话').click();await later(350);
 check('结束同一通话且没有真实设备连接',(await facts()).count===1&&(await facts()).closed===1);
 check('无外部连接、脚本异常或本地接口错误',!endpoint.blocked.length&&!endpoint.errors.length&&!proof.errors.length);
 if(!values.baseline)geometry(proof.screens);
 proof.passed=true;
}catch(e){proof.errors.push(String(e.stack).replaceAll(repo,'<worktree>'));console.error(e.stack);if(page)await snap('failure').catch(()=>{});process.exitCode=1}
finally{
 submit.resolve();prepare.resolve();edit.resolve();
 if(app)proof.devices=await facts().catch(()=>null);
 proof.requests=endpoint.requests.length;proof.blocked=endpoint.blocked.length;proof.endpointErrors=endpoint.errors;
 write('result',proof);
 await client.close().catch(()=>{});await endpoint.close().catch(()=>{});
 console.log('END',proof.checks.length,!!proof.passed);
}

function geometry(screens){
 const fits=(el,w,h)=>el&&el.x>=-.5&&el.y>=-.5&&el.x+el.w<=w+.5&&el.y+el.h<=h+.5;
 const off=[],overlap=[],gaps=[],truncated=[];
 for(const {label,layout:{width,height,bounds:b}} of screens){
  for(const k of ['.pv-end','.pv-actions','.pv-caption','.pv-doc-top','.pv-pdf-page','.pv-float','.pv-focus','.fr-page']){
    if(b[k]&&!(k==='.pv-pdf-page'&&label==='minimum-extract')&&!fits(b[k],width,height))off.push([label,k]);
  }
  const bar=b['.pv-float'], doc=b['.fr-page'], ctrl=b['.pv-actions'], hint=b['.pv-focus .pv-interrupt-hint'];
  if(bar&&doc){
    const space=bar.y-doc.y-doc.h;
    if(b['.pv-pdf-page']&&label!=='minimum-extract'&&(doc.scroll>1||doc.overflow>1||b['.pv-pdf-page'].h<100))truncated.push(label);
    const reader=b['.fr-reader[open]'];
    const bottom=reader.y+reader.h-bar.h-bar.y;
    if(space<6||space>18||bar.overflow>1||(label!=='05-03'&&!b['.pv-doc-top'])||bottom<8||bottom>21)gaps.push([label,space,bar.overflow,bottom]);
  }
  if(hint&&ctrl){
    const space=ctrl.y-hint.y-hint.h;
    const bottom=height-ctrl.y-ctrl.h;
    if(space<12||space>56||bottom<12||bottom>55)gaps.push([label,space,bottom]);
  }
  const cap=b['.pv-caption'];
  if(ctrl&&cap&&Math.min(ctrl.x+ctrl.w,cap.x+cap.w)>Math.max(ctrl.x,cap.x)+1&&Math.min(ctrl.y+ctrl.h,cap.y+cap.h)>Math.max(ctrl.y,cap.y)+1)overlap.push(label);
 }
 check('整窗容得下预览、字幕及结束按钮',!off.length,{off});
 check('浮条距内容 6–18 px、距下缘 8–21 px，专注操作距下缘 12–55 px',!gaps.length,{gaps});
 check('操作与字幕不相互遮挡',!overlap.length,{overlap});
 check('完整 PDF 默认可见，展开提取文本时可以滚动',!truncated.length&&screens.find(s=>s.label==='minimum-extract').layout.bounds['.fr-page'].scroll>0,{truncated});
}
