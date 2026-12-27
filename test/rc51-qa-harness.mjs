// Real, hidden Electron only. Synthetic data, loopback SSE and a separate profile per run.
// FRIEND_PI_TEST_OUTPUT must point at a new evidence directory. Pass --preview explicitly
// for a source build, or FRIEND_TEST_CANDIDATE + FRIEND_QA_BINDING for a signed package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, realpathSync, copyFileSync } from 'node:fs';
import { dirname, basename, join, resolve, isAbsolute, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const digest = path => sha256(readFileSync(path));
const inside = (base,path) => { const rel=relative(base,path); return rel && !isAbsolute(rel) && !rel.startsWith('..'); };
export async function run(name, reply, scenario) {
  const preview=process.argv.includes('--preview'), exe=process.env.FRIEND_TEST_CANDIDATE;
  const slot=process.env.FRIEND_PI_TEST_OUTPUT;
  assert.ok(isAbsolute(slot??''),'FRIEND_PI_TEST_OUTPUT must be an absolute, unused path');
  assert.ok(!process.argv.includes('--live'));
  if (preview) assert.ok(!exe && !process.env.FRIEND_QA_BINDING,'Preview cannot use an app binding');
  else assert.ok(exe && isAbsolute(exe) && process.env.FRIEND_QA_BINDING,'Provide a verified build and executable');
  mkdirSync(slot,{mode:0o700});
  const out=realpathSync(slot), manifest=resolve(exe?dirname(exe):repo,exe?'../Resources/app/dist-pi/build-info.json':'dist-pi/build-info.json');
  const proof={name,preview,fixture:true,realService:false,started:new Date().toISOString(),checks:[],failures:[],events:[],screens:[],launches:[],interruptions:[],errors:[],out};
  const save=(label,obj)=>writeFileSync(join(out,label+'.json'),JSON.stringify(obj,null,2)+'\n',{mode:0o600});
  const persist=()=>save('result',proof);
  let endpoint,client,owner,page,app;
  const q={out,proof,save,delay,persist,get page(){return page},get app(){return app},get owner(){return owner},
    get service(){return endpoint},get client(){return client}};
  const check=(label,ok,data={})=>{
    (ok?proof.checks:proof.failures).push({label,data,at:Date.now()});
    console.log(ok?'OK':'FAIL',label);
    persist();
    return !!ok;
  };
  async function wait(predicate,why,ms=12000){
    const start=Date.now();
    do{
      if(endpoint.errors.length) throw Error('Local model fixture rejected a call: '+endpoint.errors.at(-1));
      const value=await predicate();
      if(value)return value;
      await delay(90);
    }while(Date.now()-start<ms);
    throw Error('Timeout: '+why);
  }
  const visible=(selector,root=page)=>root.locator(selector).filter({visible:true});
  const btn=(name,root=page)=>root.getByRole('button',{name,exact:true}).filter({visible:true}).first();
  const input=()=>page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
  const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
  const view=()=>page.evaluate(id=>window.friendPi.view(id),owner);
  const decisions=()=>page.evaluate(async ownerId=>(await window.friendPi.personalTasks({op:'decisions',ownerId})).decisions,owner);
  const state=async()=>{
    const [s,v,d]=await Promise.all([snap(),view(),decisions()]);
    const db=new DatabaseSync(join(client.data,'friend-pi.sqlite'),{readOnly:true});
    try{
      return {at:Date.now(),owner,requests:endpoint.requests.length,
        decisions:d.map(x=>({kind:x.kind,matterId:x.matterId,title:x.title,paths:x.paths,id:x.id,state:x.state,steps:x.blockedSteps?.length})),
        tasks:s.tasks.map(t=>({id:t.id,matterId:t.matterId,session:t.sessionId,title:t.title,topic:t.topic,status:t.status,takeover:!!t.takeover,runs:t.runs.map(r=>r.id)})),
        matters:s.matters?.map(x=>({id:x.id,title:x.title})),status:v.session.status,
        reports:v.messages.filter(m=>m.personalDelivery).map(m=>({id:m.id,report:m.personalDelivery.id,items:m.personalDelivery.items?.map(i=>({id:i.taskId,run:i.runId,files:i.files?.map(f=>[f.path,f.version])}))})),
        messages:v.messages.filter(m=>m.role!=='tool').map(m=>({id:m.id,role:m.role,text:m.text?.slice(0,240),ref:m.taskReference?.id,files:m.materials?.length})),
        effects:db.prepare('SELECT tool,state FROM pi_tool_effects').all(),
        stored:db.prepare('SELECT COUNT(*) AS n FROM pi_personal_delivery_reports').get().n};
    }finally{db.close()}
  };
  async function capture(label,{screen=true}={}){
    const s=await state();
    save(label,s);
    if(screen)await shot(label);
    return s;
  }
  async function shot(label){
    await page.mouse.move(2,2);
    await delay(220);
    const path=join(out,label+'.png');
    await page.screenshot({path,animations:'allow',scale:'css',timeout:5000});
    proof.screens.push({label,sha256:digest(path),at:Date.now()});persist();
  }
  async function drop(paths,target=input()){
    const session=await page.context().newCDPSession(page);
    try{
      await session.send('Input.setInterceptDrags',{enabled:true});
      for(const file of paths)assert.ok(inside(out,realpathSync(file))||inside(client.workspace,realpathSync(file)));
      await target.scrollIntoViewIfNeeded();
      const box=await target.boundingBox();assert.ok(box);
      const args={x:box.x+box.width/2,y:box.y+box.height/2,data:{items:[],files:paths,dragOperationsMask:1}};
      for(const type of ['dragEnter','dragOver','drop'])await session.send('Input.dispatchDragEvent',{...args,type});
    } finally {
      await session.send('Input.setInterceptDrags',{enabled:false}).catch(()=>{});
      await session.detach();
    }
  }
  async function send(text,after){
    if(text!==undefined)await input().fill(text);
    const count=endpoint.requests.length;
    await visible('.pi-send-button').first().click();
    if(after!=='submitted')await wait(()=>endpoint.requests.length>count,'message reached local fixture');
    if(after && after!=='submitted')await idle(after);
  }
  async function idle(fragment=''){
    await wait(async()=>{
      const v=await view();
      return v.session.status==='idle'&&(!fragment||v.messages.some(m=>m.role==='assistant'&&m.text?.includes(fragment)&&!m.running));
    },'Personal idle '+fragment,20000);
    await delay(150);
  }
  async function isolate(){
    const live=await app.evaluate(({BrowserWindow})=>({alerts:globalThis.qaInterruptions,windows:BrowserWindow.getAllWindows().map(w=>[w.isVisible(),w.isFocused()])}));
    if(live.alerts.length)proof.interruptions.push(...live.alerts);
    check('隐藏窗口与无系统打扰 · '+proof.launches.length,live.windows.length===1&&live.windows.every(w=>w.every(v=>!v))&&!live.alerts.length,live);
  }
  async function launch(){
    if(app){await isolate();await client.closeWindow();app=page=undefined}
    ({app,page}=await client.launch());
    page.on('pageerror',e=>proof.errors.push(e.message));
    page.on('dialog',async d=>{proof.interruptions.push(d.type());await d.dismiss().catch(()=>{})});
    page.setDefaultTimeout(4600);
    const bound=await app.evaluate(({app,BrowserWindow,Notification,dialog},path)=>{
      globalThis.qaInterruptions=[];
      app.on('browser-window-created',()=>globalThis.qaInterruptions.push('extra-window'));
      Notification.prototype.show=function(){globalThis.qaInterruptions.push('notification')};
      dialog.showMessageBox=async()=>{globalThis.qaInterruptions.push('native-prompt');return {response:-1}};
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
      return {exe:app.getPath('exe'),pid:process.pid,userData:app.getPath('userData'),packaged:app.isPackaged,hidden:BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused())};
    },q.project);
    proof.launches.push(bound);
    assert.ok(bound.hidden && bound.userData===client.data && bound.pid===app.process().pid && bound.packaged===!preview);
    if(exe)assert.equal(realpathSync(bound.exe),realpathSync(exe));
    assert.ok(inside(client.root,client.data)&&inside(client.root,client.workspace));
    await page.setViewportSize({width:1390,height:890});
    await page.emulateMedia({colorScheme:'light'});
    await btn(/^Personal Agent/).click({timeout:11500});
    if(await btn('主对话').isVisible())await btn('主对话').click();
    await input().waitFor({timeout:10000});
    const id=(await snap()).assistantId;
    assert.ok(id);
    if(owner)assert.equal(id,owner);
    owner=id;persist();
  }
  async function attempt(label,fn){
    const before=proof.failures.length;
    try{await fn();return before===proof.failures.length}
    catch(e){check(label,false,{message:e.message?.slice(0,460),stack:e.stack?.split('\n').slice(0,5)});
      await shot('issue-'+proof.failures.length).catch(()=>{});
      return false}
  }
  Object.assign(q,{check,wait,visible,btn,input,snap,view,decisions,state,capture,shot,drop,send,idle,launch,attempt});
  try{
    const build=read(manifest);
    await verifySource(repo,build);
    for(const [path,hash] of Object.entries(build.files)) assert.equal(digest(join(dirname(manifest),path)),hash,path);
    proof.build={manifest,manifestSha256:digest(manifest),sourceSha256:build.sourceSha256,commit:build.commit,files:Object.keys(build.files).length};
    if(exe){
      const binding=read(process.env.FRIEND_QA_BINDING);
      assert.equal(binding.sourceSha256,build.sourceSha256);assert.equal(binding.manifestSha256,digest(manifest));
      assert.equal(realpathSync(binding.executable),realpathSync(exe));
      assert.equal(realpathSync(binding.application),realpathSync(resolve(dirname(exe),'../..')));
      assert.equal(basename(exe),build.productName);
      if (basename(exe) === 'Friend') {
        // Only the verified local staging tree, never the installed app.
        assert.equal(build.bundleId, 'dev.friend.desktop.pi');
        assert.equal(build.signingMode, 'local-certificate');
        assert.equal(binding.commit,build.commit);
        assert.equal(build.dirty,false);
        assert.equal(realpathSync(exe),join(repo,'out-pi','Friend-darwin-'+process.arch,'Friend.app','Contents','MacOS','Friend'));
        assert.equal(digest(exe),binding.executableSha256);
      } else assert.match(basename(exe),/^Friend-Pi-[a-z0-9-]+$/i);
      execFileSync('/usr/bin/codesign',['--verify','--deep','--strict',binding.application]);
      proof.build.signature='verified';
    }
    proof.scripts={};
    for(const file of readdirSync(import.meta.dirname).filter(n=>/^rc51-qa.*\.mjs$/.test(n)||n==='pi-desktop-fixture.mjs')){
      proof.scripts[file]=digest(join(import.meta.dirname,file));
      copyFileSync(join(import.meta.dirname,file),join(out,file));
    }
    endpoint=await fixture(async(body,seq)=>{
      const op={seq,at:Date.now(),lastRole:body.messages.at(-1)?.role};
      proof.events.push(op);
      const result=await reply(q,body,seq,op);
      op.response=typeof result==='string'?'answer':result.tool?.name??'content';
      persist();return result;
    });
    client=await isolatedApp(endpoint,exe,{hidden:true});
    proof.profile=client.root;
    q.project=join(client.workspace,'周末放映');mkdirSync(q.project);
    await launch();await scenario(q);
  }catch(e){
    proof.failures.push({label:'scenario',error:String(e.stack).slice(0,1450)});
    console.error(e.stack);
    if(page){
      await shot('last-error').catch(()=>{});
      await state().then(v=>save('last-state',v)).catch(()=>{});
      await page.locator('body').innerText({timeout:700}).then(t=>save('last-window',t.slice(0,6500))).catch(()=>{});
    }
  }finally{
    if(app)await isolate().catch(e=>proof.errors.push(e.message));
    await client?.close().catch(e=>proof.errors.push(e.message));
    await endpoint?.close();
    if(endpoint){
      proof.errors.push(...endpoint.errors);
      proof.blocked=endpoint.blocked.map(({method,url})=>({method,origin:url?.split('?')[0]?.slice(0,96)}));
    }
    proof.passed=!proof.failures.length&&!proof.interruptions.length&&!proof.errors.length&&!proof.blocked?.length&&proof.checks.length>0;
    proof.ended=new Date().toISOString();persist();
    console.log(name,proof.passed?'PASS':'FAIL',proof.checks.length,proof.failures.length,out);
    if(!proof.passed)process.exitCode=1;
  }
}
