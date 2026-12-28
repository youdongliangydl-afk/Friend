// node test/personal-focus-desktop.mjs --out /tmp/results [--dist /path/to/dist-pi]
// A hidden development Electron process runs the actual renderer and host.
// Only synthetic model, microphone, foreground window and visibility signals.
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { repo, fixture, isolatedApp, tool, toolText, deferred } from './pi-desktop-fixture.mjs';
import { injectTestAudio, injectTestWindow } from './personal-focus-fixture.mjs';

const { values } = parseArgs({ options: { out:{type:'string'}, dist:{type:'string'} } });
assert.ok(values.out && !process.env.FRIEND_TEST_CANDIDATE && !process.env.FRIEND_QA_BINDING);
const folder = resolve(values.out);
fs.mkdirSync(folder, {recursive:true});
const out = fs.mkdtempSync(join(folder, 'personal-'));
console.log('SLOT', out);
const dist = resolve(values.dist || join(repo,'dist-pi'));
const temp = fs.mkdtempSync(join(tmpdir(),'friend-controls-'));
process.on('exit',()=>fs.rmSync(temp,{force:true,recursive:true}));
const sandbox = join(temp,'dist-pi'), entry = join(sandbox,'main.cjs');
const sha = path => createHash('sha256').update(fs.readFileSync(path)).digest('hex');
const manifest = JSON.parse(fs.readFileSync(join(dist,'build-info.json'),'utf8'));
assert.ok(fs.lstatSync(join(dist,'main.cjs')).isFile());
fs.cpSync(dist,sandbox,{recursive:true});
fs.symlinkSync(join(repo,'node_modules'),join(temp,'node_modules'),'dir');
const assets = {};
for(const file of Object.keys(manifest.files)){
  const hash = assets[file] = sha(join(dist,file));
  assert.equal(manifest.files[file],hash,file);
  assert.equal(hash,sha(join(sandbox,file)),file);
}
const main=injectTestWindow(injectTestAudio(fs.readFileSync(entry,'utf8')));
fs.writeFileSync(entry,main);
const proof={productName:manifest.productName,commit:manifest.commit,treeDigest:manifest.sourceSha256,
  app:'dev Electron',packaged:false,model:'local fixture',microphone:false,nativeInput:false,assets,
  mainCopy:sha(entry),script:sha(import.meta.filename),checks:[],errors:[],frames:[]};
const persist=()=>fs.writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2));
const check=(description,ok,data={})=>{
  proof.checks.push({description,ok:!!ok,data});persist();assert.ok(ok,description);console.log('OK',description);
};
let turn;
const endpoint=await fixture(async(body,n)=>{
  const previous=body.messages.at(-1), name=previous.role==='tool'?previous.tool_call_id:'';
  const next=(label,key,args)=>tool(key,args,'phase_'+label+'_'+n);
  if(!turn)throw Error('unexpected model request');
  if(turn.question)return '把光标放在空白行，输入备忘内容就好。';
  if(!name)return next('find','mac_apps',{query:turn.name});
  const result=toolText(body).at(-1) || '';
  turn.last=result.slice(-300);
  if(name.startsWith('phase_find'))return next('open','mac_inspect',{bundleId:turn.bundleId});
  if(name.startsWith('phase_open')&&result.includes('synthetic-document')){
    turn.opened=true;
    await turn.gate.promise;
  }
  return '本次操作已结束。请先核对窗口内容。';
});
const client=await isolatedApp(endpoint,undefined,{hidden:true,profileName:manifest.productName});
let page,app,owner;
const btn=name=>page.getByRole('button',{name,exact:true}).filter({visible:true}).first();
const textbox=()=>page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
const phase=name=>page.locator('.pa-freefall[data-phase="'+name+'"]').filter({visible:true});
const snapshot=()=>page.evaluate(()=>window.friendPi.snapshot());
const reading=()=>page.evaluate(id=>window.friendPi.view(id),owner);
const device=()=>app.evaluate(()=>({desk:globalThis.testDesk,count:globalThis.voiceFixture.count,closed:globalThis.voiceFixture.closed}));
const audio=e=>app.evaluate((_,signal)=>globalThis.voiceFixture.offer(signal),e);
let seq=0;
const partial=async text=>{await audio({type:'speech'});await audio({type:'partial',text});await audio({type:'level',level:.74})};
const final=text=>audio({type:'final',text,id:'mock-'+(++seq)});
const speak=async text=>{await partial(text);await final(text)};
const wait=async(fn,why)=>{
  const start=Date.now();
  while(Date.now()-start<18000){
    if(endpoint.errors.length)throw Error(endpoint.errors.at(-1));
    if(await fn())return;
    await sleep(80);
  }
  throw Error(why+' '+(turn?.last || ''));
};
const settle=()=>wait(async()=>(await reading()).session.status==='idle','session idle');
const select=async(name,bundleId,title,mode)=>{
  turn={name,bundleId,title,question:mode==='question',gate:deferred()};
  await app.evaluate((_,data)=>{globalThis.testDesk={...data,calls:[],sent:0,active:false}}, {name,bundleId,title,protected:mode==='private'});
};
const shot=async label=>{
  await sleep(260);
  await page.mouse.move(3,3);
  const layout=await page.evaluate(()=>{
    const sel=['.pi-manager-chat','.pa-freefall','.ff-action','.ff-target','.pa-freefall-allow','.pa-freefall-actions',
      '.ff-reminder','.pv-bar','.pv-caption','.pv-actions','.pv-end','.pi-composer','.pi-send-button','.pa-rail'];
    const bounds=Object.fromEntries(sel.map(k=>{
      const el=[...document.querySelectorAll(k)].find(x=>x.getClientRects().length);
      if(!el)return [k,null];
      const {x,y,width,height}=el.getBoundingClientRect();
      return [k,{x,y,width,height,overflow:el.scrollWidth-el.clientWidth}];
    }));
    const {appearanceStyle,appearancePeriod}=document.documentElement.dataset;
    return {width:innerWidth,height:innerHeight,appearanceStyle,appearancePeriod,bounds,
      phase:document.querySelector('.pa-freefall')?.dataset.phase,mode:document.querySelector('.pv-bar')?.dataset.voice};
  });
  const file=join(out,label+'.png');
  await page.screenshot({path:file,scale:'css'});
  proof.frames.push({label,sha:sha(file),layout});persist();
};
const grant=async()=>{
  await phase('confirm').waitFor();
  const grant=(await snapshot()).freefallActivity;
  const current=await reading();
  const bound=current.messages.filter(m=>m.role==='user'&&(m.id===grant.entryId || m.entryId===grant.entryId));
  const anchored=await phase('confirm').evaluate(el=>el.parentElement.dataset.freefallMessage);
  check('确认仅挂在同一条真实用户消息下',bound.length===1&&bound[0].id===anchored&&await page.locator('.pa-freefall').count()===1);
  return grant;
};
const memo='请在文本编辑里输入明日备忘。',calendar='请在 Safari 的活动日历里向下滚动一页。';
const appMemo=['文本编辑','com.apple.TextEdit','周一安排.txt'];
const ready=async()=>{
  await select('Safari','com.apple.Safari','活动日历','private');
  await speak(calendar);
  await grant();
  await btn('仅允许本次').click();
  await phase('private').waitFor();
  await btn('恢复通话').waitFor();
};
try {
  ({page,app}=await client.launch(entry));
  page.on('pageerror',e=>proof.errors.push(e.message));page.setDefaultTimeout(18000);
  await page.setViewportSize({width:1376,height:870});await page.emulateMedia({colorScheme:'light'});
  await btn('Personal Agent').click();
  if(await btn('主对话').isVisible())await btn('主对话').click();
  await textbox().waitFor();
  owner=(await snapshot()).assistantId;
  check('隐藏 Electron 和隔离配置',owner&&await app.evaluate(({BrowserWindow,app},data)=>
    app.getPath('userData')===data&&BrowserWindow.getAllWindows().every(w=>!w.isVisible()),client.data));
  await page.evaluate(ownerId=>window.friendPi.doroMac({ownerId,action:'save',patch:{control:'interact',foreground:true}}),owner);
  await btn('语音通话').click();
  if(await btn('开始通话').isVisible())await btn('开始通话').click();
  await page.locator('.pv-bar[data-voice=listening]').waitFor();
  await select(...appMemo,'question');
  await speak('怎么在文本编辑里加一行备忘？');
  await page.locator('.pv-bar[data-voice=speaking]').waitFor();await settle();
  await app.evaluate(()=>globalThis.voiceFixture.device.stopSpeaking());
  await shot('P01-question');
  check('问方法不触发操作',!(await snapshot()).freefallActivity&&!(await device()).desk.calls.includes('inspect'));
  await select(...appMemo);
  await speak(memo);
  const first=await grant();
  const details=await phase('confirm').innerText();
  check('授权前只查本地身份，展示真实动作、窗口、文字和范围',first.voice&&first.title===appMemo[2]&&first.input==='明日备忘'&&
    details.includes(first.input)&&await phase('confirm').locator('.ff-target strong').getAttribute('title')===first.bundle&&details.includes(first.title)&&details.includes('本会话')&&
    await btn('仅允许本次').isEnabled()&&await btn('允许后续操作').isEnabled()&&!(await snapshot()).freefallSession&&
    !(await device()).desk.calls.some(x=>['inspect','foregroundInput'].includes(x)));
  await shot('P01-confirm');
  check('短文本不显示字数或滚动提示',!await page.locator('.ff-length').count());
  await btn('专注模式').click();
  await page.locator('.pv-focus .ff-reminder').waitFor();
  await shot('P01-focus-reminder');
  await page.locator('.pv-focus .ff-reminder button').first().click();
  await page.locator('.pv-focus').waitFor({state:'detached'});
  check('从专注回到原请求，不额外读取窗口',(await snapshot()).freefallActivity.token===first.token&&
    !(await device()).desk.calls.includes('inspect'));
  await btn('允许后续操作').click();await phase('active').waitFor();
  check('已点按后才允许同窗同类操作，随时可撤销',(await snapshot()).freefallSession?.title===appMemo[2]&&await btn('撤销授权').isVisible());
  await wait(()=>turn.opened,'inspect after consent');await shot('P02-active');
  await partial('我来接手。');await shot('P02-partial');
  check('片段不视作停止确认',await phase('active').count()===1);
  const calls=endpoint.requests.length;
  await final('我来接手。');await phase('stopped').waitFor();
  await shot('P02-stopped');
  check('有可信已停信号，继续通话且接手不转模型',endpoint.requests.length===calls&&
    (await snapshot()).freefallActivity.phase==='stopped'&&!(await snapshot()).freefallSession&&!(await device()).desk.sent&&!!await btn('结束通话').isVisible());
  turn.gate.resolve();await settle();
  if(await btn('知道了').isVisible())await btn('知道了').click();
  const draft='稍后再核对，保留这句。';
  await textbox().fill(draft);
  await ready();
  await shot('P03-private');
  const blocked=(await snapshot()).freefallActivity;
  check('真实受保护标记导致可信静音，待本人接手',blocked.phase==='private'&&blocked.muted&&
    (await device()).closed===1&&await textbox().inputValue()===draft&&!await page.locator('.pa-freefall-allow').isVisible());
  await btn('已处理，核对窗口').click();
  const again=await grant();await shot('P03-recheck');
  check('重新核对不恢复收音、不重放且更新凭据',again.token!==blocked.token&&again.rechecked&&again.title==='活动日历'&&
    (await device()).count===1&&await btn('恢复通话').isVisible()&&!(await device()).desk.sent);
  await btn('到此为止').click();await settle();await btn('恢复通话').click();
  await page.locator('.pv-bar[data-voice=listening]').waitFor();
  check('本人独立恢复通话，原草稿保留',(await device()).count===2&&await textbox().inputValue()===draft);
  await ready();
  await app.evaluate(()=>{globalThis.testDesk.changed=true});
  await btn('已处理，核对窗口').click();await phase('changed').waitFor();
  await shot('P03-changed');
  check('换窗不能继续，旧许可失效',!await page.locator('.pa-freefall-allow').isVisible()&&!await btn('已处理，核对窗口').isVisible()&&
    !(await device()).desk.sent&&await btn('恢复通话').isVisible());
  await btn('知道了').click();await settle();
  await btn('结束通话').click();
  await wait(async()=>!await btn('结束通话').isVisible(),'call finished');
  await page.setViewportSize({width:800,height:650});
  let priorToken;
  for(const scheme of ['light','dark']){
    await page.emulateMedia({colorScheme:scheme});
    await select(...appMemo);
    const prefix=scheme==='light'?'晨会纪要开头':'周末活动开头';
    const suffix=scheme==='light'?'末尾核对晨会场地':'末尾核对物料数量';
    const body=Array.from({length:80},(_,i)=>'第'+(i+1)+'项核对当天的活动场地和材料清单').join('、');
    const longText=prefix+body.slice(0,800-prefix.length-suffix.length)+suffix;
    const suffixName=scheme==='light'?'':'-dark';
    await textbox().fill('请在文本编辑里输入「'+longText+'」。');
    await page.locator('.pi-manager-chat .pi-send-button').filter({visible:true}).first().click();
    const typed=await grant();await shot('P01-text-long'+suffixName);
    check('非语音输入仍绑定同一条消息并且未截断',!typed.voice&&typed.input===longText);
    const text=phase('confirm').locator('.ff-action bdi');
    const hint=phase('confirm').locator('.ff-length');
    const bounds=()=>text.evaluate((el,[prefix,suffix])=>{
      const content=el.firstChild, value=el.textContent, box=el.getBoundingClientRect();
      function visible(a,b){
        const range=document.createRange();
        range.setStart(content,a);range.setEnd(content,b);
        const rect=range.getBoundingClientRect();
        return rect.top>=box.top-1&&rect.bottom<=box.bottom+1;
      }
      const lineHeight=parseFloat(getComputedStyle(el).lineHeight);
      return {period:document.documentElement.dataset.appearancePeriod,chars:Array.from(value).length,
        lines:box.height/lineHeight,viewport:box.height,lineHeight,
        start:value.startsWith(prefix)&&visible(0,prefix.length),
        end:value.endsWith(suffix)&&visible(value.length-suffix.length,value.length),
        scroll:el.scrollTop,remaining:el.scrollHeight-el.clientHeight-el.scrollTop};
    },[prefix,suffix]);
    await hint.waitFor();
    const initial=await bounds();
    check(scheme+' 五行原文可跳到末尾和展开，保持常规字重',initial.lines===5&&
      await btn('跳到末尾').isVisible()&&await btn('展开全文').isVisible()&&
      await text.evaluate(el=>getComputedStyle(el).fontWeight==='400'));
    check(scheme+' 新申请从开头显示完整字数，滚动不作为允许条件',typed.token!==priorToken&&initial.start&&
      initial.period===scheme&&initial.scroll===0&&initial.chars===800&&!initial.end&&
      Math.abs(initial.lines-Math.round(initial.lines))<.01&&
      (await hint.innerText()).includes('800 字')&&await btn('允许后续操作').isEnabled(),initial);
    priorToken=typed.token;
    const scroll=page.locator('.pi-manager-chat .pi-chat-scroll').first();
    await scroll.evaluate(e=>{e.scrollTop=0});
    await page.locator('.ff-reminder').waitFor();
    await shot('P01-return'+suffixName);
    await page.locator('.ff-reminder button').first().click();
    const reachable=()=>phase('confirm').evaluate(el=>{
      const scroll=el.closest('.pi-chat-scroll').getBoundingClientRect();
      const button=el.querySelector('.pa-freefall-allow').getBoundingClientRect();
      return button.top>=scroll.top&&button.bottom<=scroll.bottom+1;
    });
    await wait(reachable,'reachable');
    await sleep(700);
    await shot('P01-located'+suffixName);
    check('回到原句后等待滚动与布局稳定，授权仍在消息视口内',await reachable()&&
      !await page.locator('.ff-reminder').isVisible()&&!(await device()).desk.calls.includes('inspect'));
    await text.focus();
    await text.press('End');
    await wait(async()=>(await bounds()).end&&(await hint.innerText()).includes('已到末尾'),'keyboard reaches end');
    const end=await bounds();
    await shot('P01-key-end'+suffixName);
    check(scheme+' 键盘到末尾可见真实尾句，未授予权限',end.remaining<=1&&end.end&&!end.start&&
      (await snapshot()).freefallActivity.phase==='confirm'&&await btn('允许后续操作').isEnabled(),end);
    await text.press('Home');
    await wait(async()=>(await bounds()).start&&(await hint.innerText()).includes('向下滚动'),'keyboard returns');
    await text.hover();await page.mouse.wheel(0,170);
    await wait(async()=>(await hint.innerText()).includes('上下滚动'),'wheel moves');
    await shot('P01-wheel-mid'+suffixName);
    await text.hover();await page.mouse.wheel(0,6000);
    await wait(async()=>(await bounds()).end&&(await hint.innerText()).includes('已到末尾'),'wheel reaches end');
    const wheel=await bounds();
    await shot('P01-wheel-end'+suffixName);
    check(scheme+' 滚轮到末尾只更新位置，不触发授权',wheel.end&&wheel.remaining<=1&&await reachable()&&
      (await snapshot()).freefallActivity.phase==='confirm'&&!(await device()).desk.calls.includes('inspect'),wheel);
    await btn('取消').click();await settle();
    check('滚动返回原句，取消没有投递',!(await device()).desk.sent&&!(await device()).desk.calls.includes('inspect'));
  }
  check('无脚本或本地接口异常',!endpoint.blocked.length&&!endpoint.errors.length&&!proof.errors.length);
  proof.passed=true;
} catch(e) {
  proof.errors.push(String(e.stack).replaceAll(repo,'<checkout>'));
  console.error(e.message,turn?.last);
  if(page)await shot('failure').catch(()=>{});
  process.exitCode=1;
} finally {
  turn?.gate.resolve();
  if(app)proof.device=await device().catch(()=>null);
  proof.requests=endpoint.requests.length;proof.blocked=endpoint.blocked.length;persist();
  await client.close().catch(()=>{});await endpoint.close().catch(()=>{});
}
