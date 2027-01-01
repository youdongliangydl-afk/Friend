// Signed, hidden, disposable 032 candidate only. No real account, model or network.
// FRIEND_TEST_CANDIDATE=/absolute/.../Friend-Pi-<tag>/Contents/MacOS/Friend-Pi-<tag>
// FRIEND_TEST_TAG=<tag> FRIEND_TEST_SIGNING=ad-hoc|local-certificate node test/pi-032-bots-desktop.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, repo, textOf } from './pi-desktop-fixture.mjs';

const executable = process.env.FRIEND_TEST_CANDIDATE;
const tag = process.env.FRIEND_TEST_TAG;
const signing = process.env.FRIEND_TEST_SIGNING;
assert(executable && tag && ['ad-hoc', 'local-certificate'].includes(signing), '必须指定候选可执行文件、标签和签名模式');
assert(!process.env.FRIEND_PI_TEST_KEEP_PROFILE, '不得保留临时测试资料');
const appPath = resolve(executable, '../../..');
assert(appPath.endsWith('.app') && basename(executable).startsWith('Friend-Pi-'), '仅接受唯一身份的隔离候选');
const verification = execFileSync(process.execPath, [join(repo, 'test/pi-package-candidate-verify.mjs'), appPath, tag, signing], {encoding:'utf8'});
const identity = JSON.parse(verification);
assert.equal(basename(executable), identity.productName);
const base = join(repo, '../qa/desktop');
mkdirSync(base, {recursive:true});
const out = mkdtempSync(join(base, 'run-'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { started:new Date().toISOString(), identity, appPath, executable, signing,
  executableSha256:sha(readFileSync(executable)), scriptSha256:sha(readFileSync(import.meta.filename)),
  basis:'签名隔离候选、隐藏窗口、合成资料、本机回环 SSE；非真实模型验收', cases:[], requests:[], screenshots:[] };
const save = () => writeFileSync(join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
let botIds = [], responseIndex = 0;
const handoffGate=deferred();
const pageHtml = time => `<main><header><span class="badge">春日相聚 · 24 人</span><h1>春日读书会</h1><p class="muted">在书页之间，聊聊最近打动你的故事。</p></header><section class="card"><h2>活动信息</h2><p><strong>时间</strong>　4 月 18 日 ${time}</p><p><strong>地点</strong>　青桐书店</p><p><strong>费用</strong>　每人 25 元，含茶点</p></section><section class="card"><h2>报名须知</h2><p>请准备你的称呼、联系方式和想分享的一本书。</p><p class="muted">名额 24 人，期待和你见面。</p></section></main>`;
const server = await fixture((body) => {
  const prompt = body.messages.map(textOf).find(text => /阶段：(discussion|question|planning|execution|revision)/.test(text));
  assert(prompt, '模型请求缺少阶段标记');
  const stage = prompt.match(/阶段：(discussion|question|planning|execution|revision)/)[1];
  const marker = '本组上下文（JSON）\n';
  assert(prompt.includes(marker), '模型请求缺少组上下文');
  const context = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length));
  const index = responseIndex++;
  let result;
  if (stage === 'discussion') {
    const lines = ['青桐书店 4 月 18 日可以办读书会，先算 20 人与 24 人两种方案。','20 人收入 500 元，场地 360 加茶点 200，差 60 元。','24 人时收入 600 元，正好覆盖 360 元场地与 240 元茶点。'];
    result = {text:lines[index % lines.length]};
  } else if (stage === 'question') {
    result = {text:'24 人时收入 600 元，刚好覆盖费用。'};
  } else if (stage === 'planning') {
    result = {text:'建议选 24 人，阿衡先核算，小禾再制作报名页。', decision:{question:'报名人数选多少？',
      options:[{title:'24 人',detail:'收支各 600 元'}, {title:'20 人',detail:'差 60 元'}], jobs:[
        {botId:botIds[1],task:'制作春日读书会费用表',format:'xlsx'},
        {botId:botIds[2],task:'根据共享费用表制作春日读书会报名页',format:'html'}]}};
  } else if (stage === 'execution') {
    if (context.job?.format === 'xlsx') result = {text:'费用表已完成，请小禾据此制作报名页。', files:[{name:'费用表.xlsx',format:'xlsx',rows:[['项目','金额'],['场地',360],['茶点',240],['合计',600],['报名费收入',600]]}]};
    else if (context.job?.format === 'html') {
      const receipt=context.shared.find(f=>f.name==='费用表.xlsx');
      assert(receipt && receipt.id && receipt.version===1 && receipt.handoff && JSON.stringify(receipt.rows).includes('360') && JSON.stringify(receipt.rows).includes('600'), '页面制作没有收到正确版本与内容');
      result = {text:'报名页已完成。', files:[{name:'报名页.html',format:'html',text:pageHtml('15:00')}]};
    } else throw Error('未知执行任务');
  } else if (stage === 'revision') {
    result = {text:'已将报名页改为 14:00。', files:[{name:'报名页.html',format:'html',text:pageHtml('14:00')}]};
  } else throw Error('未知测试阶段');
  report.requests.push({stage, index, context, messages:body.messages, response:result});
  save();
  return stage==='execution' && context.job?.format==='html' ? {content:JSON.stringify(result), hold:handoffGate.promise} : JSON.stringify(result);
});
const client = await isolatedApp(server, executable, {hidden:true,profileName:identity.productName});
let app, page;
const btn = (name, root=page) => root.getByRole('button',{name,exact:true}).filter({visible:true});
const snapshot = () => page.evaluate(async () => (await window.friendPi.bots({type:'snapshot'})).state);
const group = async id => (await snapshot()).groups.find(item => item.id === id);
const shot = async name => { const file=join(out,name+'.png'); await page.screenshot({path:file,scale:'css',animations:'disabled'}); report.screenshots.push({name,sha256:sha(readFileSync(file))}); save(); };
const hidden = async () => {
  const actual = await app.evaluate(({app,BrowserWindow}) => ({pid:process.pid, profile:app.getPath('userData'),
    executable:app.getPath('exe'), name:app.getName(), packaged:app.isPackaged,
    windows:BrowserWindow.getAllWindows().map(w=>({visible:w.isVisible(),focused:w.isFocused()}))}));
  assert.equal(actual.profile,client.data); assert.equal(basename(actual.profile),identity.productName);
  assert(actual.packaged && actual.windows.every(w=>!w.visible&&!w.focused));
  report.runtime = actual; save();
};
const run = async (id, fn) => { const item={id, passed:false}; report.cases.push(item); save();
  try { await fn(item); item.passed=true; } catch(e) { item.error=String(e.stack||e); await shot('failed-'+id).catch(()=>{}); throw e; } finally { save(); } };
const launch = async () => { ({app,page}=await client.launch()); await page.setViewportSize({width:1330,height:865}); await hidden(); };
const expectGroup = async (id,predicate,why) => eventually(async()=>predicate(await group(id)),why,60000);
const filesUnder = dir => { try {return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?filesUnder(join(dir,e.name)):[join(dir,e.name)]);} catch {return [];} };
try {
  await launch();
  const reference = join(client.workspace, '合成活动资料.txt');
  writeFileSync(reference, '仅本组授权后可用：青桐书店合成参考资料 ALDER-032。\n');
  await app.evaluate(({dialog}, file) => { dialog.showOpenDialog = async () => ({canceled:false, filePaths:[file]}); }, reference);
  await run('create', async entry => {
    const greeting=page.getByRole('dialog',{name:'你好，怎么称呼你？'});
    await greeting.waitFor(); await btn('跳过',greeting).click(); await greeting.waitFor({state:'hidden'});
    await btn('Bots').click();
    const side=page.locator('aside.bots-sidebar'), memory=btn('记忆',side), settings=btn('设置',side);
    const [s,m,t]=await Promise.all([side.boundingBox(),memory.boundingBox(),settings.boundingBox()]);
    assert(s && m && t && m.x>=s.x && t.x>=s.x && m.x+m.width<=s.x+s.width && t.x+t.width<=s.x+s.width && (m.x+m.width<=t.x || t.x+t.width<=m.x || m.y+m.height<=t.y || t.y+t.height<=m.y),'侧栏底部按钮溢出或重叠');
    await shot('01-entry');
    for (const [name,duty,avatar] of [['小满','活动策划','橙色 · 日程'],['阿衡','费用核算','绿色 · 表格'],['小禾','页面设计','紫色 · 创作']]) {
      await btn('新建 Bot').click(); await page.getByLabel('名字',{exact:true}).fill(name);
      await page.getByLabel('职责',{exact:true}).fill(duty); await page.getByRole('radio',{name:avatar,exact:true}).check();
      if (name === '小满') { await btn('添加文件').click(); await page.getByText('合成活动资料.txt').first().waitFor(); }
      await shot('02-create-bot-'+name); await btn('仅创建').click();
    }
    const state=await snapshot(); botIds=['小满','阿衡','小禾'].map(name=>state.bots.find(b=>b.name===name)?.id);
    assert(botIds.every(Boolean) && new Set(botIds).size===3); assert.equal(new Set(state.bots.map(b=>b.color)).size,3); entry.bots=botIds;
    const createGroup = async (name, grant) => {
      await btn('新建讨论组').click(); await page.getByLabel('讨论组名称').fill(name);
      for (const member of ['小满','阿衡','小禾']) await page.getByRole('checkbox',{name:member,exact:true}).check();
      const referenceGrant=page.getByRole('checkbox',{name:'允许 小满 在本组使用参考资料',exact:true});
      assert.equal(await referenceGrant.isChecked(),false, '参考资料默认不应授权');
      if (grant) await referenceGrant.check();
      await page.getByLabel('第一条消息').fill('筹备 4 月 18 日青桐书店春日读书会，比较 20 人与 24 人：场地 360 元，茶点每人 10 元，报名费每人 25 元。');
      if (grant) await shot('03-create-group'); await btn('创建并发起讨论').click();
      await eventually(async()=> (await snapshot()).groups.some(g=>g.name===name), '讨论组未创建');
      const id=(await snapshot()).groups.find(g=>g.name===name).id;
      await expectGroup(id,g=>g && g.messages.filter(m=>m.botId).length>=2 && g.status==='deciding' && !!g.decision,'讨论未完成');
      return id;
    };
    entry.deniedGroupId=await createGroup('春日读书会未授权对照',false);
    assert(report.requests.filter(r=>r.context.group.id===entry.deniedGroupId).every(r=>!JSON.stringify(r.context.references).includes('ALDER-032')), '未授权资料进入模型请求');
    entry.groupId=await createGroup('春日读书会',true);
    assert(report.requests.some(r=>r.context.group.id===entry.groupId && r.context.speaker.id===botIds[0] && JSON.stringify(r.context.references).includes('ALDER-032')), '已授权资料未到对应 Bot');
    await shot('04-discussion');
  });
  // The remaining UI steps are intentionally strict: missing controls or incomplete work fail visibly.
  await run('discussion-and-delivery', async entry => {
    const id=report.cases[0].groupId; const editor=page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true});
    await expectGroup(id,g=>g?.status==='deciding' && !!g.decision,'没有可供拍板的方案');
    await editor.fill('@阿衡 24 人的收支如何？'); await btn('发送').click();
    await expectGroup(id,g=>g?.status==='deciding' && g.messages.some(m=>m.text.includes('刚好覆盖费用')),'没有回应追问或返回待决定'); await shot('05-at-reply');
    const memberMenu=page.locator('summary[aria-label="讨论组成员 · 3 个 Bot"]');
    await memberMenu.click();
    const refGrant=page.getByRole('checkbox',{name:'允许 小满 在本组使用参考资料',exact:true});
    assert(await refGrant.isChecked()); await shot('05-reference-allowed'); await refGrant.uncheck();
    await eventually(async()=>!(await group(id)).referenceBotIds?.includes(botIds[0]),'参考资料未撤销');
    await shot('05-reference-revoked'); await memberMenu.click();
    const cutoff=report.requests.length;
    await editor.fill('@小满 撤销资料后，请再确认这个安排。'); await btn('发送').click();
    await expectGroup(id,g=>g?.status==='idle' && report.requests.length>cutoff,'撤销后的追问未结束');
    assert(report.requests.slice(cutoff).filter(r=>r.context.speaker.id===botIds[0]).length>0);
    assert(report.requests.slice(cutoff).every(r=>!JSON.stringify(r.context.references).includes('ALDER-032')),'撤销后资料仍发送');
    await editor.fill('请依据现在的信息重新讨论人数选择和分工。'); await btn('发送').click();
    await expectGroup(id,g=>g?.status==='deciding' && !!g.decision,'撤销后未重新生成待决定方案'); await shot('05-decision');
    const before=await group(id); assert(before.messages.some(m=>m.text.includes('24 人的收支如何')));
    await page.getByRole('radio',{name:/24 人/}).check(); await btn('确认并开始执行').click();
    await expectGroup(id,g=>g?.status==='executing' && g.jobs?.some(j=>j.format==='xlsx' && j.state==='done') && g.jobs?.some(j=>j.format==='html' && j.state==='running') && report.requests.some(r=>r.stage==='execution' && r.context.job?.format==='html'), '未出现接力执行状态');
    await shot('06-handoff-progress'); handoffGate.resolve();
    await expectGroup(id,g=>g?.status==='idle' && g.files.some(f=>f.name==='报名页.html') && g.files.some(f=>f.name==='费用表.xlsx'), '未交付两份文件');
    const done=await group(id); assert(done.jobs?.every(j=>j.state==='done'));
    const html=done.files.find(f=>f.name==='报名页.html'); const xlsx=done.files.find(f=>f.name==='费用表.xlsx');
    entry.files=[html,xlsx]; await shot('06-files');
    await btn(`预览 ${xlsx.name} · 第 ${xlsx.version} 版`).click();
    const sheet=page.getByRole('table',{name:xlsx.name}); await sheet.getByText('360',{exact:true}).waitFor(); await sheet.getByText('600',{exact:true}).first().waitFor(); await shot('07-sheet');
    await btn(html.name).click();
    await page.frameLocator('iframe[title="报名页.html"]').getByText('青桐书店').waitFor(); await shot('07-preview');
    await btn('在群里改').click(); await editor.fill('@小禾 把报名页时间改为 14:00。'); await btn('发送').click();
    await expectGroup(id,g=>g?.status==='idle' && g.files.filter(f=>f.name==='报名页.html').length>=2,'续改未保留旧版');
    const revised=await group(id); const versions=revised.files.filter(f=>f.name==='报名页.html').sort((a,b)=>a.version-b.version);
    assert.equal(versions[0].id,html.id); assert.equal(versions.at(-1).basedOn,html.id); assert(versions.at(-1).version>html.version);
    const handoff=report.requests.find(r=>r.stage==='execution' && r.context.job?.format==='html').context.shared.find(f=>f.name==='费用表.xlsx');
    assert.equal(handoff.id,xlsx.id); assert.equal(handoff.version,xlsx.version);
    const target=report.requests.findLast(r=>r.stage==='revision').context.target;
    assert.equal(target.id,html.id); assert.equal(target.version,html.version); assert(target.text.includes('青桐书店'));  entry.versions=versions;
    const oldPreview=await page.evaluate(async ({id,file})=>(await window.friendPi.bots({type:'preview',groupId:id,fileId:file})).preview,{id,file:html.id});
    const newPreview=await page.evaluate(async ({id,file})=>(await window.friendPi.bots({type:'preview',groupId:id,fileId:file})).preview,{id,file:versions.at(-1).id});
    assert(oldPreview.text.includes('15:00') && !oldPreview.text.includes('14:00') && newPreview.text.includes('14:00'));
    await btn(`预览 ${html.name} · 第 ${versions.at(-1).version} 版`).click();
    const htmlFrame=page.frameLocator('iframe[title="报名页.html"]');
    await htmlFrame.getByText('14:00').waitFor(); await shot('08-preview-v2');
    await page.getByLabel('文件版本').selectOption(html.id);
    await htmlFrame.getByText('15:00').waitFor(); await shot('08-preview-v1');
    await btn('关闭群文件').click();
    const physical=filesUnder(join(client.data,'bots-work'));
    const matching = f => physical.filter(p=>sha(readFileSync(p))===f.digest);
    const actualHtml=matching(html), actualXlsx=matching(xlsx), revisedHtml=matching(versions.at(-1));
    assert(actualHtml.length && actualXlsx.length && revisedHtml.length,'无法从独立存储核对产物摘要');
    const artifacts=join(out,'artifacts'); mkdirSync(artifacts);
    for (const [source,name,file] of [[actualXlsx[0],'费用表.xlsx',xlsx],[actualHtml[0],'报名页-v1.html',html],[revisedHtml[0],'报名页-v2.html',versions.at(-1)]]) {
      const dest=join(artifacts,name); copyFileSync(source,dest); assert.equal(sha(readFileSync(dest)),file.digest);
    }
    entry.artifacts=['费用表.xlsx','报名页-v1.html','报名页-v2.html'].map(name=>({name,sha256:sha(readFileSync(join(artifacts,name)))}));
    const bytes=readFileSync(actualXlsx[0]); assert.equal(bytes.subarray(0,2).toString(),'PK');
    const xml=execFileSync('/usr/bin/unzip',['-p',actualXlsx[0],'xl/worksheets/sheet1.xml'],{encoding:'utf8'});
    assert(xml.includes('360') && xml.includes('600'),'表格数据不符');
    entry.physical={html:actualHtml.map(p=>p.replace(client.data,'<profile>')),xlsx:actualXlsx.map(p=>p.replace(client.data,'<profile>'))};
    await shot('08-revision');
    const otherId=report.cases[0].deniedGroupId;
    await page.locator('[data-room-id="'+otherId+'"]').click();
    const crossCutoff=report.requests.length;
    await editor.fill('@小满 这组目前有哪些材料？'); await btn('发送').click();
    await expectGroup(otherId,g=>g?.status==='deciding' && report.requests.length>crossCutoff,'跨组追问未结束');
    const cross=report.requests.slice(crossCutoff); assert(cross.some(r=>r.context.speaker.id===botIds[0]));
    assert(cross.every(r=>r.context.group.id===otherId && !r.context.shared.length && !r.context.target &&
      !JSON.stringify(r.context.conversation).includes('把报名页时间改为 14:00')),'其他讨论组内容泄露');
    await page.locator('[data-room-id="'+id+'"]').click();
    entry.crossGroupCalls=cross.length;
  });
  await run('memory', async entry => {
    const id=report.cases[0].groupId; const historyBefore=await group(id);
    await btn('记忆').click();
    await btn('用户记忆').click();
    const workGrant=page.getByRole('switch',{name:'Work',exact:true});
    const initialGrant=await workGrant.getAttribute('aria-checked');
    await workGrant.click(); await eventually(async()=>await workGrant.getAttribute('aria-checked')!==initialGrant,'使用范围未更新');
    await workGrant.click(); await eventually(async()=>await workGrant.getAttribute('aria-checked')===initialGrant,'使用范围未恢复');
    const cases=[['用户记忆',null,'展示偏好','简洁','卡片'],['Bot 记忆','切换 Bot','活动经验','优先确认人数','先确认场地'],['讨论组记忆','切换讨论组','已定场地','B 厅','B 厅 14:00']];
    for (const [scope,selector,title,oldValue,newValue] of cases) {
      await btn(scope).click(); if(selector) await page.getByLabel(selector).selectOption(selector==='切换 Bot'?botIds[0]:id);
      await btn('新增记忆').click(); await page.getByLabel('标题',{exact:true}).fill(title); await page.getByLabel('内容',{exact:true}).fill(oldValue); await btn('保存').click();
      await btn(`修改 ${title}`).click(); await page.getByLabel('改为').fill(newValue); await btn('保存').click();
      await page.getByText(newValue,{exact:true}).first().waitFor(); await shot('memory-'+scope);
      await btn(`删除 ${title}`).click(); await btn(`撤销删除 ${title}`).click();
      await page.getByText(newValue,{exact:true}).first().waitFor();
    }
    const state=await snapshot(); entry.items=state.memories.items;
    for(const [scope,,title,,value] of cases) assert(entry.items.some(m=>m.title===title && m.value===value && !m.deleted));
    assert.equal(new Set(entry.items.filter(m=>cases.some(c=>c[2]===m.title)).map(m=>m.scope)).size,3);
    await btn('Bot 记忆').click(); await page.getByLabel('切换 Bot').selectOption(botIds[1]);
    assert.equal(await page.getByText('活动经验',{exact:true}).count(),0,'其他 Bot 看到了私有记忆');
    await btn('讨论组记忆').click(); await page.getByLabel('切换讨论组').selectOption(report.cases[0].deniedGroupId);
    assert.equal(await page.getByText('已定场地',{exact:true}).count(),0,'其他组看到了私有记忆');
    const historyAfter=await group(id); assert.deepEqual(historyAfter.messages,historyBefore.messages); assert.deepEqual(historyAfter.files,historyBefore.files);
  });
  await run('restart-and-work', async entry => {
    const id=report.cases[0].groupId; const before=await snapshot(); await client.closeWindow(); await launch();
    const after=await snapshot(); assert.deepEqual(JSON.parse(JSON.stringify(after)),JSON.parse(JSON.stringify(before)),'重启后 Bots 状态发生变化');
    await btn('Work Agent').click(); await shot('09-work');
    const ordinary=await page.evaluate(()=>window.friendPi.snapshot());
    assert(!JSON.stringify(ordinary).includes(id) && botIds.every(bot=>!JSON.stringify(ordinary).includes(bot)), '隐藏项目泄露进 Work');
    entry.groupId=id;
  });
} catch(error) { report.error=String(error.stack||error); }
finally {
  handoffGate.resolve();
  await hidden().catch(e=>{report.hiddenError=String(e)});
  await client.close().catch(e=>{report.closeError=String(e)}); await server.close();
  report.server={requests:server.requests.length,blocked:server.blocked,errors:server.errors};
  report.finished=new Date().toISOString(); report.passed=report.cases.length===4 && report.cases.every(c=>c.passed) && !report.error && !report.hiddenError && !report.closeError && !server.blocked.length && !server.errors.length;
  save(); console.log(JSON.stringify({out,passed:report.passed,cases:report.cases.map(c=>[c.id,c.passed])}));
  if(!report.passed) process.exitCode=1;
}
