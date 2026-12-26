// Real Electron, real Pi worker processes, real workspace writes and tests. Only model replies and
// the user's folder chooser are fixtures. The test never opens a user's settings or sends messages.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

import { reportExcel, pdf } from './pi-delivery-samples.mjs';
import { renderPdf } from './fixtures/friend-delivery/changes/pdf-export.mjs';

const ambiguous=process.argv.includes('--ambiguous');
const feature=process.argv.includes('--feature');
const demo=join(repo,'test/fixtures/friend-delivery');
const sample=(path)=>readFileSync(join(demo,path),'utf8');
const orders=JSON.parse(sample('initial/orders.json'));

const conflict = process.argv.includes('--conflict');
const priority = process.argv.includes('--priority');
const restart = process.argv.includes('--restart-sent') ? 'sent' :
  process.argv.includes('--restart-adopted') ? 'adopted' : undefined;
const requireBoth = priority;
const excelBytes = reportExcel();
const excelPath = 'report.xlsx';
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright'),
  'joint-delivery' + (ambiguous ? '-ambiguous' : feature ? '-feature' : conflict ? '-conflict' : priority ? '-priority' : restart ? '-restart-'+restart : ''));
mkdirSync(output, {recursive:true});
const name = '报表助手';
const title = '开发报表导出';
const original = '给报表助手加 PDF 和 Excel 导出，做好告诉我';
const change = priority ? '先把 PDF 做出来' : '这版只做 PDF';
const fix = '第二页页脚位置太低，请再修一下';
const processText = '这是模拟模型发出的过程消息，不应出现在主对话。';
const holdBuild = deferred(), holdTest = deferred(), holdCheck = deferred(), buildV2 = deferred();
const addExcel = deferred();
const pending = [holdBuild,holdTest,holdCheck,buildV2,addExcel];
const ids = {};
const events = [];
const facts = {
  source: JSON.parse(readFileSync(join(repo,'dist-pi/build-info.json'),'utf8')).sourceSha256,
  passed:false, fixtureModel:true, externalDelivery:false, conflict, priority, feature, checks:[], screens:[], errors:[],
};
const sha = (input) => createHash('sha256').update(input).digest('hex');
const draft = 'Excel formatter draft\n';
const draftPath = conflict ? 'common-export.ts' : 'excel-draft.txt';
const path = 'report.pdf';

const versionA = feature ? renderPdf(orders,16) : pdf(16);
const versionB = feature ? renderPdf(orders,31) : pdf(31);
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const model = await fixture((body,index) => {
  const input = lastUser(body);
  const tools = toolNames(body);
  const calls = body.messages.slice(body.messages.findLastIndex((m) => m.role === 'user')+1)
    .filter((m) => m.role === 'tool');
  const receipt = parse(toolText(body).at(-1));
  const last = calls.at(-1)?.tool_call_id ?? '';
  const call = (key,op,args) => tool(op,args,key+'_'+index);
  const personal = tools.includes('task_create');
  events.push({ index, who:personal ? 'Personal' : 'Work', input:input.slice(0,185), last,
    result: last && (receipt?.status ?? receipt?.role ?? toolText(body).at(-1)?.slice(0,220)) });
  assert.ok(index < 110, 'unexpected repeat');
  if (personal) {
    if (input.includes('[Friend 任务事件]')) {
      const ids = [...new Set([...input.matchAll(/"taskId":"([^"]+)"/g)].map((match) => match[1]))];
      if (last.startsWith('inspect_') || last.startsWith('readPage_')) {
        if (receipt?.status !== 'review' || receipt?.delivery?.issues?.length) {
          facts.errors.push('不可验收的自动复核 ' + JSON.stringify(receipt?.delivery?.issues ?? toolText(body).at(-1)?.slice(0,150)));
          return processText;
        }
        if (feature && receipt.title===title) {
          const exact = receipt.deliveryFiles.find((file)=>file.path===path);
          assert.ok(exact?.version);
          if (last.startsWith('inspect_'))
            return call('readPage','task_inspect',{taskId:receipt.taskId,version:exact.version,pdfPage:2});
          const {version,sha256,preview}=receipt.archivedFile;
          assert.equal(version,exact.version);
          assert.equal(sha256,sha(facts.first ? versionB : versionA));
          assert.equal(preview.kind,'pdf');
          assert.equal(preview.pageCount,2);
          assert.equal(preview.pagesOmitted,1);
          const [page] = preview.pages;
          assert.equal(page.page,2);
          assert.match(page.text,/Page subtotal/);
          assert.equal(page.textTruncated,false);
          assert.equal(page.linesTruncated,false);
          assert.deepEqual(page.bottomLines,[{text:'Page 2',baselineFromBottom:facts.first?31:16,withinCrop:true}]);
          (facts.pdfReadback ??= []).push({version,sha256,page:page.page,bottomLines:page.bottomLines});
        }
        return call('accept','task_review',{taskId:receipt.taskId,runId:receipt.runId,verdict:'done',
          summary:feature ? (receipt.title===title?'报表助手可以将订单导出为 PDF，CSV 仍可用。':'已复核订单、分页、页脚和金额计算。') :
            receipt.title===title?'已核对当前 PDF 成果。':'已核对真实项目测试与 PDF 页脚。'});
      }
      if (last.startsWith('accept_') && receipt?.status !== 'done') {
        facts.errors.push('验收被拒绝 ' + toolText(body).at(-1)?.slice(0,230));
        return processText;
      }
      const next = ids[calls.filter((m) => m.tool_call_id.startsWith('accept_')).length];
      return next ? call('inspect','task_inspect',{taskId:next}) : processText;
    }
    if (input.includes(fix)) {
      if (!last) return call('rework','task_continue',{taskId:ids.build,text:fix});
      return processText;
    }
    if (input.includes(original)) {
      if (!last) return call('pair','task_create',{title,topic:'报表导出',goal:'在已选项目完成本轮导出并交回文件。',
        projectQuote:name, agentMode:'standard', deliverables:['PDF','Excel'],
        verificationGoal:'独立测试本版导出，在核对交付前执行项目的测试脚本。'});
      if (receipt?.verification) {
        Object.assign(ids,{build:receipt.taskId,check:receipt.verification.taskId});
      } else facts.errors.push('未真实派出开发和测试 ' + toolText(body).at(-1)?.slice(0,250));
      return processText;
    }
    return '仅回答当轮问题。';
  }
  if (!tools.includes('delivery_progress')) return '独立的无关会话。';
  if (!last) return call('scope','delivery_progress',{op:'status'});
  if (last.startsWith('scope_')) {
    if (!receipt?.version) { facts.errors.push('读不到本版范围 ' + toolText(body).at(-1)?.slice(0,160)); return '未取得范围。'; }
    const plan = (receipt.role === 'check' ? '独立测试 ' : '开发 ') + receipt.required.join('、') +
      (receipt.candidate ? '，检查文件内容和第二页页脚' : '，保留原有改动');
    return call('adopt','delivery_progress',{op:'adopt',version:receipt.version,items:receipt.required,plan});
  }
  if (last.startsWith('adopt_')) {
    if (!receipt?.version) { facts.errors.push('采用失败 '+toolText(body).at(-1)?.slice(0,150));return '未采用。'; }
    if (receipt.role === 'check') {
      if (receipt.candidate) return call('check','run_tests',{});
      if (receipt.version === 1) return {hold:holdTest.promise,content:'第一版准备完毕，旧 Excel 结果不能用于新版。'};
      if (feature && receipt.version===2) return call('testSource','write',{
        path:'pdf.test.mjs',content:sample('changes/pdf.test.mjs'),
      });
      return '已将独立测试计划更新为 '+receipt.required.join('、')+'，等待本版文件。';
    }
    if (receipt.version === 1) return call('draft','write',{path:draftPath,content:draft});
    if (receipt.blocked) return '保留现场，等待面板决定。';
    if (feature) {
      if (receipt.version===2) return {...call('implement','write',{
        path:'pdf-export.mjs',content:sample('changes/pdf-export.mjs'),
      }),hold:buildV2.promise};
      return call('adjust','edit',{path:'pdf-export.mjs',oldText:'footer=16',newText:'footer=31'});
    }
    if (conflict && receipt.version === 2) {
      assert.ok(receipt.readOnlyPaths.includes(draftPath));
      return call('guardedEdit','edit',{path:draftPath,oldText:'formatter',newText:'modified'});
    }
    if (receipt.version === 2) return {...call('pdf','write',{path,content:versionA}),hold:buildV2.promise};
    return call('edit','edit',{path,oldText:'32 16 Td (Page 2)',newText:'32 31 Td (Page 2)'});
  }
  if (last.startsWith('testSource_')) {
    assert.equal(receipt?.status,'applied');
    return '新测试检查实际输出、订单变化及未启用 Excel。';
  }
  if (last.startsWith('implement_')) {
    assert.equal(receipt?.status,'applied');
    return call('register','edit',{path:'report.mjs',oldText:"const formats = new Map([['csv',csv]]);",
      newText:"import { renderPdf } from './pdf-export.mjs';\nconst formats = new Map([['csv',csv],['pdf',renderPdf]]);"});
  }
  if (last.startsWith('register_') || last.startsWith('adjust_')) {
    assert.equal(receipt?.status,'applied',toolText(body).at(-1));
    return call(last.startsWith('register_')?'render2':'render3','run_shell',{command:'node report.mjs pdf'});
  }
  if (last.startsWith('render2_') || last.startsWith('render3_')) {
    assert.equal(receipt?.exitCode,0,toolText(body).at(-1)?.slice(0,500));
    assert.equal(receipt?.projectChange?.status,'integrated');
    assert.ok(receipt.output.includes('4 orders exported'));
    (facts.executed ??= []).push({command:receipt.command,version:receipt.projectChange.integratedVersion,
      exitCode:receipt.exitCode,paths:receipt.projectChange.changes.map((entry)=>entry.path)});
    return call('submit','delivery_progress',{op:'submit',version:last.startsWith('render2_')?2:3,files:[{path,items:['PDF']}]});
  }
  if (last.startsWith('guardedEdit_')) {
    assert.notEqual(receipt?.status,'applied');
    return call('guardedShell','run_shell',{command:'printf unexpected >> common-export.ts'});
  }
  if (last.startsWith('guardedShell_')) {
    assert.equal(receipt?.projectChange?.status,'conflict',toolText(body).at(-1));
    assert.equal(readFileSync(join(workspace,draftPath),'utf8'),draft);
    facts.protected={original:sha(draft),blockedEdit:true,blockedShell:true};
    return {...call('pdf','write',{path,content:versionA}),hold:buildV2.promise};
  }
  if (last.startsWith('draft_')) {
    if (!conflict) return call('draftSubmit','delivery_progress',{op:'submit',version:1,files:[{path:draftPath,items:['Excel']}]});
    return {hold:holdBuild.promise,content:'已保留共用改动。'};
  }
  if (last.startsWith('draftSubmit_')) return {hold:holdBuild.promise,content:'已保留 Excel 的工作。'};
  if (last.startsWith('pdf_') || last.startsWith('edit_'))
    return call('submit','delivery_progress',{op:'submit',version:last.startsWith('edit_')?3:2,files:[{path,items:['PDF']}]});
  if (last.startsWith('submit_') && requireBoth) {
    assert.equal(receipt?.readyForCheck,false);
    const version = receipt.version;
    assert.equal(receipt.required.includes('Excel'),true);
    if (version===3) return call('generate','verify_deliverable',{path:excelPath,expectedSha256:sha(excelBytes),requiredText:'124'});
    return {...call('generate','run_shell',{command:'cp template.xlsx report.xlsx'}),hold:addExcel.promise};
  }
  if (last.startsWith('generate_')) {
    const rev = calls.some((entry) => entry.tool_call_id?.startsWith('edit_')) ? 3 : 2;
    return call('finishExcel','delivery_progress',{op:'submit',version:rev,files:[{path:excelPath,items:['Excel']}]});
  }
  if (last.startsWith('submit_') || last.startsWith('finishExcel_')) {
    if (!receipt?.readyForCheck) facts.errors.push('提交失败 '+toolText(body).at(-1)?.slice(0,200));
    return '开发已按当前版要求交回报表。';
  }
  if (last.startsWith('check_')) {
    if (receipt?.status !== 'passed') facts.errors.push('实际测试未通过 '+toolText(body).at(-1)?.slice(0,400));
    return {hold:holdCheck.promise,content:'独立检查已完成，以本轮工具回执为准。'};
  }
  return '本轮结束。';
});
const isolated = await isolatedApp(model,process.env.FRIEND_TEST_CANDIDATE,{hidden:true});
const workspace = join(isolated.root,'演示项目',name), other = join(isolated.root,'同名对照',name);
for (const dir of [workspace,other]) mkdirSync(dir,{recursive:true});
if (requireBoth) writeFileSync(join(workspace,'template.xlsx'),excelBytes);
if (feature) cpSync(join(demo,'initial'),workspace,{recursive:true});
else writeFileSync(join(workspace,'package.json'),JSON.stringify({scripts:{
  test:"test -s report.pdf && grep -a -q '/Count 2' report.pdf && grep -a -q 'Page 2' report.pdf" + (requireBoth ? ' && cmp template.xlsx report.xlsx' : ''),
}}));
writeFileSync(join(other,'untouched.txt'),'other');
let page,app,owner,login,build,test,stage;
const snap=()=>page.evaluate(()=>window.friendPi.snapshot());
const act=(arg)=>page.evaluate((a)=>window.friendPi.act(a),arg);
const view=(id)=>page.evaluate((s)=>window.friendPi.view(s),id);
const board=(arg)=>page.evaluate((q)=>window.friendPi.personalTasks(q),{ownerId:owner,...arg});
const reports=async()=> (await view(owner)).messages.filter((m)=>m.personalDelivery);
const visible=(locator)=>locator.filter({visible:true}).first();
const button=(name)=>visible(page.getByRole('button',{name,exact:true}));
const editor=()=>visible(page.getByRole('textbox',{name:'输入消息',exact:true}));
const row=(id)=>visible(page.locator('[data-session-id="'+id+'"] > button[aria-current]'));
const live=async()=> (await snap()).tasks.find((t)=>t.id===build?.id)?.deliveryProgress;
const capture=async(name)=>{await page.mouse.move(4,4);await page.screenshot({path:join(output,name+'.png'),scale:'css',animations:'disabled'});facts.screens.push(name+'.png');};
const until=(check,what,timeout=25000)=>eventually(async()=>{
  if(model.errors.length || facts.errors.length) throw Error([...model.errors,...facts.errors].join('\n'));
  return check();
},what,timeout);
async function launch() {
  ({app,page}=await isolated.launch());
  page.on('pageerror',error=>facts.errors.push(String(error)));
  const identity=await app.evaluate(({app,shell})=>{
    globalThis.openedFiles=[];
    shell.openPath = async (file) => { globalThis.openedFiles.push(file);return ''; };
    return {name:app.getName(),executable:app.getPath('exe'),appPath:app.getAppPath(),profile:app.getPath('userData')};
  });
  if(process.env.FRIEND_TEST_CANDIDATE) assert.equal(identity.executable,process.env.FRIEND_TEST_CANDIDATE);
  (facts.launches ??= []).push(identity);
  await page.setViewportSize({width:1260,height:870});
  await button('Work Agent').waitFor();
}
async function openFile(label,expected) {
  const before=await app.evaluate(()=>globalThis.openedFiles.length);
  await button(label).click();
  const actual=await until(()=>app.evaluate((_,n)=>globalThis.openedFiles[n],before),'未生成可打开的固定版本 '+label);
  assert.equal(sha(readFileSync(actual)),sha(expected));
  (facts.opened ??= []).push({label,sha256:sha(expected)});
}
async function say(text) {
  await editor().fill(text);
  await editor().press('Enter');
  await eventually(async()=>await editor().inputValue()==='','消息没有提交。');
}
function record(label) { facts.checks.push(label); }
async function stageOf(label,fn) { stage=label; await fn(); record(label); }
async function untouched() {
  if (feature) assert.equal(readFileSync(join(workspace,'login.html'),'utf8'),sample('initial/login.html'));
  assert.deepEqual(readdirSync(other),['untouched.txt']);
  assert.equal(readFileSync(join(other,'untouched.txt'),'utf8'),'other');
  assert.equal((await view(login)).messages.length,0);
  assert.equal((await snap()).tasks.length,2);
}
try {
  await launch();
  await stageOf('A01 · 两个同名项目，只派到本人选择的目录',async()=>{
    await button('Work Agent').click();
    await app.evaluate(({dialog},paths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[paths.shift()]});},[other,workspace,workspace]);
    await act({type:'new',choose:true,fromWork:true,title:'同名未授权项目'});
    login=(await act({type:'new',choose:true,fromWork:true,title:'修登录页'})).id;
    await button('Personal Agent').click();
    await button('主对话').click();
    owner=await eventually(async()=>(await snap()).assistantId,'主助理没有创建');
    if (feature) {
      await button('委派项目').click();
      await button('选择项目文件夹').click();
      await until(async()=> (await button('委派项目').getAttribute('title'))===workspace,'主对话没有切换到所选真实项目。');
      const label=button('委派项目').getByText(name,{exact:true});
      await label.waitFor({state:'visible'});
      assert.ok(await label.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'所选项目名称不应被遮住。');
      await editor().fill(original);
      await capture('00-主对话交办');
      await editor().press('Enter');
    } else await act({type:'assignmentProject',id:owner});
    if (!ambiguous && !feature) await say(original);
    else if (ambiguous) {
      await act({type:'createMatter',id:owner,requestId:randomUUID(),projects:[other,workspace],
        title:'报表导出',goal:original,files:[],dispatch:true});
      await until(async()=> (await board({op:'decisionCount'})).count===1,'同名的可选项目没有产生唯一的决定');
      assert.equal((await snap()).tasks.length,0);
      assert.equal(events.length,0);
      const before=(await board({op:'decisions'})).decisions[0];
      assert.deepEqual(before.choices.map((item)=>item.detail).sort(),[other,workspace].sort());
      await isolated.closeWindow();
      await launch();
      await button('Personal Agent · 待我处理 1').click();
      await page.getByText('选择委派项目 · '+name,{exact:true}).waitFor();
      assert.equal((await snap()).tasks.length,0);
      assert.equal(events.length,0);
      const selected=page.locator('label.pi-board-decision-option').filter({hasText:workspace}).getByRole('radio');
      await selected.check();
      await capture('00-同名目录选择');
      await button('提交决定').click();
      await until(async()=> (await board({op:'decisionCount'})).count===0,'项目选择没有生效。');
      await assert.rejects(board({op:'resolveDecision',decisionId:before.id,token:before.token,response:{kind:'reject'}}));
      record('A01/A12 · 两个同名项目都获准时先等选择，重启保留原委托，选择后自动续做一次');
    }
    const state=await until(async()=>{const s=await snap();return s.tasks.length===2&&ids.check&&s;},'未建立两个分工。');
    build=state.tasks.find((t)=>t.id===ids.build);
    test=state.tasks.find((t)=>t.id===ids.check);
    assert.equal(build.workspace,workspace);
    assert.equal(test.workspace,workspace);
    assert.equal(build.matterId,test.matterId);
    assert.notEqual(build.sessionId,test.sessionId);
    await until(()=>events.some((e)=>e.last.startsWith(conflict?'draft_':'draftSubmit_')),'缺少真实半成品。');
    await until(async()=>(await live()).roles.every((m)=>m.state==='adopted'),'两条分工没有同时启动。');
    await untouched();
    assert.equal((await view(owner)).messages.filter((m)=>m.role==='assistant').length,0);
    assert.equal((await board({op:'decisionCount'})).count,0);
    facts.assignments={build:build.id,test:test.id,developer:build.sessionId,checker:test.sessionId,matter:build.matterId};
  });
  await stageOf('A02–A03 · 从 Work 原执行会话改向，未接管或复制历史',async()=>{
    await button('Work Agent').click();
    await row(build.sessionId).click();
    await row(test.sessionId).waitFor();
    await visible(page.locator('[data-visible-session="'+build.sessionId+'"]')).waitFor();
    if (feature) {
      await visible(page.getByText(/第 1 版 · 开发/)).waitFor();
      const hints=await page.locator('.pi-project-hint:visible').allTextContents();
      assert.deepEqual(hints.sort(),['同名对照','演示项目']);
      assert.ok(await row(build.sessionId).locator('.pi-label').evaluate(el=>el.scrollWidth<=el.clientWidth+1),
        '开发会话名称不应被跟进状态挤掉。');
      const incoming=(await view(build.sessionId)).messages.find((m)=>m.role==='user'&&m.taskOrigin==='assistant');
      assert.ok(incoming);
      assert.doesNotMatch(incoming.text,/delivery_progress|"required"|"role"/);
      const start=model.requests.find(({body})=>lastUser(body)===incoming.text);
      assert.ok(start?.body.messages.some((m)=>m.role==='user'&&JSON.stringify(m.content).includes('先用 delivery_progress')),
        '执行模型应收到独立的协调参数。');
      record('A02 · 所选项目清晰可见，Work 显示分工与版本，协调参数只随模型上下文传递');
    }
    await say(change);
    holdBuild.resolve();
    const pending=await until(async()=>{const status=await live();return status?.version===2&&status;},'未识别真实插话。');
    assert.deepEqual(pending.required,requireBoth ? ['PDF','Excel']:['PDF']);
    assert.deepEqual(pending.excluded,requireBoth?[]:['Excel']);
    assert.deepEqual(pending.priority,priority?['PDF']:[]);
    assert.ok(!['adopted','verified'].includes(pending.roles.find((m)=>m.role==='check').state));
    assert.equal((await view(build.sessionId)).messages.filter((m)=>m.role==='user'&&!m.taskOrigin&&m.text===change).length,1);
    facts.waiting=pending;
    await capture('01-Work插话');
  });
  await stageOf(priority?'A04 · 优先交付 PDF，保留 Excel 的任务和验收':conflict?'A06/A15/A16 · 共享代码只出现一个决定，面板办理后续做':'A05/A08 · 保留半成品，测试方离线时不宣称已同步',async()=>{
    assert.equal(readFileSync(join(workspace,draftPath),'utf8'),draft);
    assert.equal((await board({op:'decisionCount'})).count,conflict?1:0);
    assert.equal((await reports()).length,0);
    await button(conflict ? 'Personal Agent · 待我处理 1' : 'Personal Agent').click();
    if (!conflict) await button('任务面板').click();
    if (conflict) {
      const cards=await board({op:'decisions'});
      assert.equal(cards.decisions.length,1);
      const request=cards.decisions[0];
      await visible(page.getByText('确认共用改动的处理方式',{exact:true})).waitFor();
      await capture('02-单项决定');
      await visible(page.getByRole('radio',{name:/保留共用部分/})).check();
      await button('提交决定').click();
      await until(async()=>!(await board({op:'decisionCount'})).count,'决定未生效');
      await assert.rejects(board({op:'resolveDecision',decisionId:request.id,token:request.token,response:{kind:'reject'}}));
    } else if (!priority) {
      assert.deepEqual((await live()).retained,[draftPath]);
    }
    await button('查看任务详情：报表导出').click();
    await page.getByRole('region',{name:'任务详情',exact:true}).waitFor();
    await visible(page.getByText('本版交付 ' + (requireBoth?'PDF、Excel':'PDF'),{exact:true})).waitFor();
    const progress=page.getByRole('region',{name:'本版交付与验收'});
    if (!priority) {
      await visible(progress.getByText('Excel 已移出本版，已有工作保留。',{exact:true})).waitFor();
      await button('查看保留副本：'+draftPath).click();
      assert.equal(await page.locator('.pi-board-snapshot-text').textContent(),draft);
      await button('关闭快照').click();
    }
    await capture('03-等待测试采用');
    if (restart==='sent') {
      const state=await until(async()=>{
        const status=await live();
        return status.roles.find((r)=>r.role==='build').state==='adopted' && status;
      },'开发尚未采用，无法执行已发未收的恢复检查。');
      assert.equal(state.roles.find((r)=>r.role==='check').state,'sent');
      return;
    }
    holdTest.resolve();
    await until(async()=>{const status=await live();return status?.roles.every((m)=>m.state==='adopted');},'测试方未明确采用新范围。');
    const status=await live();
    assert.match(status.roles.find((m)=>m.role==='check').plan,/PDF/);
    assert.equal(status.roles.find((m)=>m.role==='check').plan.includes('Excel'),requireBoth);
    assert.equal((await reports()).length,0);
    await untouched();
    if (restart==='adopted') return;
    if(feature) await until(()=>events.some((entry)=>entry.last.startsWith('testSource_')),'测试会话没有写入真实测试。');
    buildV2.resolve();
    if (priority) {
      await until(async()=> (await live()).partial?.some((p)=>p.path===path),'未提交优先的 PDF');
      await openFile('查看阶段成果：'+path,versionA);
      assert.equal((await reports()).length,0);
      assert.ok(!readdirSync(workspace).includes(excelPath));
      assert.equal((await board({op:'detail',itemId:build.matterId})).item.phase,'active');
      await capture('03b-PDF可取仍待Excel');
      addExcel.resolve();
    }
  });
  if (restart) {
    await stageOf('A12 · '+(restart==='sent'?'等待收件':'已采用未交付')+'时重启，不猜结果或重复执行',async()=>{
      const workerIds = [build.sessionId,test.sessionId];
      const records=()=>{
        const db=new DatabaseSync(join(isolated.data,'friend-pi.sqlite'),{readOnly:true});
        try {
          const commands=db.prepare('SELECT sid,id,state FROM commands WHERE sid IN (?,?) ORDER BY rowid').all(...workerIds);
          const rows=db.prepare('SELECT data FROM pi_delivery_revisions ORDER BY revision').all().map((r)=>JSON.parse(r.data));
          return {commands,rows:rows.map((r)=>({version:r.version,members:r.members.map(({role,commandId,runId,state})=>({role,commandId,runId,state}))}))};
        } finally { db.close(); }
      };
      const prior=records();
      assert.equal(prior.rows.length,2);
      assert.equal(prior.rows[1].members.find((m)=>m.role==='check').state,restart);
      await isolated.closeWindow();
      holdTest.resolve();
      buildV2.resolve();
      await launch();
      const restored=await until(async()=>{
        const state=await live();
        const tester=state?.roles.find((r)=>r.role==='check');
        return tester?.state===(restart==='sent'?'unknown':'adopted') && state;
      },'重启后缺少最后可证实的投递状态。');
      assert.equal(restored.version,2);
      assert.equal(restored.verified,undefined);
      assert.deepEqual(restored.required,['PDF']);
      await button('Personal Agent').click();
      await button('任务面板').click();
      await button('查看任务详情：报表导出').click();
      await page.getByRole('region',{name:'本版交付与验收'}).waitFor();
      if (restart==='sent') await page.getByText('结果待核对',{exact:true}).waitFor();
      await capture('04-重启恢复');
      const after=records();
      assert.deepEqual(after.commands.map(({id})=>id),prior.commands.map(({id})=>id));
      assert.deepEqual(after.rows[1].members.map(({runId})=>runId),prior.rows[1].members.map(({runId})=>runId));
      assert.equal(after.rows.length,2);
      assert.equal((await reports()).length,0);
      assert.equal(readdirSync(workspace).includes(path),false);
      assert.equal(readFileSync(join(workspace,draftPath),'utf8'),draft);
      await untouched();
      facts.recovery={prior,after,restored};
    });
  } else {
    await stageOf('A10/A14 · 实跑项目测试和 PDF 读页，再向 Personal 交付一次',async()=>{
      await until(()=>events.some((e)=>e.last.startsWith('check_')),'独立测试尚未实际执行。');
      assert.equal((await reports()).length,0);
      const tester=await view(test.sessionId);
      const toolResult=tester.messages.findLast((m)=>m.role==='tool'&&m.tool==='run_tests'&&!m.running);
      assert.ok(toolResult?.projectTestVersion);
      assert.equal(JSON.parse(toolResult.text).status,'passed');
      facts.testReceipt={id:toolResult.id,projectVersion:toolResult.projectTestVersion};
      if (feature) {
        const regression=JSON.parse(toolResult.text);
        assert.match(regression.output,/tests 5/);
        assert.match(regression.output,/pass 5/);
        assert.equal(facts.executed.length,1);
        assert.deepEqual(facts.executed[0].paths,[path]);
        assert.equal(facts.executed[0].version,toolResult.projectTestVersion);
        facts.regression=regression.output.split('\n').filter((line)=>/^(?:✔|ℹ)/.test(line));
      }
      holdCheck.resolve();
      await until(async()=> (await reports()).length===1,'未收到唯一的终报。',35000);
      const report=(await reports())[0];
      assert.equal(report.personalDelivery.items.length,2);
      assert.match(report.text,/第 2 版已交付 PDF/);
      if (conflict) assert.equal(facts.protected?.original,sha(draft));
      assert.match(report.text,/PDF 共 2 页/);
      if (priority) {
        assert.match(report.text,/优先交付 PDF/);
        assert.doesNotMatch(report.text,/本次不交付 Excel/);
        assert.equal(sha(readFileSync(join(workspace,excelPath))),sha(excelBytes));
        assert.equal(report.personalDelivery.items.flatMap((item)=>item.files).find((file)=>file.path===excelPath)?.sha256,sha(excelBytes));
        writeFileSync(join(output,excelPath),excelBytes);
      } else assert.match(report.text,/本次不交付 Excel/);
      const originalFile=report.personalDelivery.items.flatMap((item)=>item.files).find((file)=>file.path===path);
      assert.match(originalFile?.version,/^delivery-/);
      assert.equal(originalFile.sha256,sha(versionA));
      assert.equal(readFileSync(join(workspace,path),'utf8'),versionA);
      assert.equal(readFileSync(join(workspace,draftPath),'utf8'),draft);
      const detail=await board({op:'detail',itemId:build.matterId});
      assert.equal(detail.item.phase,'done');
      assert.equal(detail.reports[0].id,report.id);
      assert.equal((await view(owner)).messages.filter((m)=>m.role==='assistant').length,1);
      facts.first={message:report.id,version:originalFile.version,sha256:originalFile.sha256,progress:await live()};
      writeFileSync(join(output,'report-v2.pdf'),readFileSync(join(workspace,path)));
      await visible(page.getByRole('button',{name:/^查看交付汇报/})).click();
      await visible(page.locator('.pia-report-task')).waitFor();
      await page.locator('.pia-report-file').filter({hasText:'交付第 2 版'}).first().waitFor();
      await capture('04-唯一终报');
      await untouched();
    });
    await stageOf('A13 · 沿原事项返工，旧文件和旧汇报仍可核对',async()=>{
      await say(fix);
      await until(async()=> (await reports()).length===2,'没有按原事项给出新版交付。',35000);
      const messages=await reports();
      const history=(await board({op:'detail',itemId:build.matterId})).reports;
      assert.equal(history.length,2);
      assert.equal(messages[0].id,facts.first.message);
      assert.equal(readFileSync(join(workspace,path),'utf8'),versionB);
      assert.deepEqual((await live()).required,requireBoth?['PDF','Excel']:['PDF']);
      assert.equal((await live()).version,3);
      assert.equal(messages[1].personalDelivery.items.find((r)=>r.taskId===build.id).files.find((file)=>file.path===path).sha256,sha(versionB));
      const old=await board({op:'reportFile',itemId:build.matterId,reportId:facts.first.message,sessionId:build.sessionId,path,version:facts.first.version});
      assert.equal(old.kind,'archive');
      facts.second={message:messages[1].id,sha256:sha(versionB),history};
      writeFileSync(join(output,'report-v3.pdf'),readFileSync(join(workspace,path)));
      if (feature) {
        assert.equal(facts.executed.length,2);
        assert.equal(facts.pdfReadback.length,2);
        assert.notEqual(facts.pdfReadback[0].version,facts.pdfReadback[1].version);
        record('A10 · 主助理两次按归档版本读取 PDF 第二页，页脚基线从 16 上移至 31');
        const tests=(await view(test.sessionId)).messages.filter((m)=>m.tool==='run_tests' && m.projectTestVersion);
        assert.equal(tests.length,2);
        assert.equal(facts.executed[1].version,tests[1].projectTestVersion);
        assert.notEqual(facts.executed[0].version,facts.executed[1].version);
        assert.equal(readFileSync(join(workspace,'pdf-export.mjs'),'utf8'),sample('changes/pdf-export.mjs').replace('footer=16','footer=31'));
        assert.equal(readFileSync(join(workspace,'pdf.test.mjs'),'utf8'),sample('changes/pdf.test.mjs'));
        cpSync(workspace,join(output,'verified-project'),{recursive:true});
        record('R3 · 实际修改项目源码、独立编写回归并两次运行导出程序，每版通过 5 条业务测试');
      }
      await untouched();
    });
    await stageOf('A12 · 退出再打开，报告、实际归档和派工次数保持一致',async()=>{
      await isolated.closeWindow();
      const dbFile = readdirSync(isolated.data).find((name)=>name.endsWith('.sqlite'));
      assert.ok(dbFile);
      const db = new DatabaseSync(join(isolated.data,dbFile),{readOnly:true});
      try {
        const files = db.prepare('SELECT version,bytes FROM verified_delivery_files WHERE session_id=? AND path=?').all(build.sessionId,path);
        assert.deepEqual([...new Set(files.map((entry)=>sha(entry.bytes)))].sort(),[sha(versionA),sha(versionB)].sort());
        assert.equal(files.length,requireBoth ? 4 : 2);
        const versions = db.prepare('SELECT data FROM pi_delivery_revisions ORDER BY revision').all().map(({data})=>JSON.parse(data));
        assert.equal(versions.length,3);
        facts.versions=versions.map((item)=>({version:item.version,source:item.source,required:item.required,excluded:item.excluded,
          roles:item.members.map(({role,commandId,entryId,runId,state,plan})=>({role,commandId,entryId,runId,state,plan})),
          check:item.check&&{receipts:item.check.receipts,pdfs:item.check.pdfs,problems:item.check.problems}}));
        assert.deepEqual(versions[2].check.pdfs[0].footerPages,[2]);
      } finally { db.close(); }
      await launch();
      await untouched();
      assert.deepEqual((await reports()).map((m)=>m.id),[facts.first.message,facts.second.message]);
      await button('Personal Agent').click();
      await button('任务面板').click();
      await button('查看任务详情：报表导出').click();
      await page.getByRole('region',{name:'任务详情',exact:true}).waitFor();
      await capture('05-重启后版本');
      await openFile('打开第 2 版成果：'+path,versionA);
      await openFile('打开第 3 版成果：'+path,versionB);
      if (requireBoth) await openFile('打开第 2 版成果：'+excelPath,excelBytes);
      await page.locator('.pi-progress-history summary').click();
      await visible(page.getByText(ambiguous ? '请处理事项「报表导出」。 '+original : original,{exact:true})).waitFor();
      await app.evaluate(({nativeTheme})=>{nativeTheme.themeSource='dark';});
      await page.emulateMedia({colorScheme:'dark'});
      await page.setViewportSize({width:730,height:820});
      await page.locator('.pi-board-detail h2').scrollIntoViewIfNeeded();
      await until(()=>page.evaluate(()=>window.matchMedia('(prefers-color-scheme: dark)').matches),'深色模式未开启');
      assert.equal(await page.locator('.pi-board').evaluate((el)=>el.scrollWidth<=el.clientWidth),true);
      await capture('06-窄屏深色版本记录');
    });
  }
  assert.deepEqual(model.errors,[]);
  assert.deepEqual(facts.errors,[]);
  facts.passed=true;
} catch(error) {
  facts.stage=stage;
  facts.error=String(error?.stack ?? error).slice(0,1800);
  facts.modelErrors=model.errors;
  if(page&&!page.isClosed()){
    facts.visible=(await page.locator('body').innerText().catch(()=>'' )).slice(0,2400);
    facts.tasks=(await snap().catch(()=>({tasks:[]}))).tasks.map(({title,status,summary,deliveryProgress})=>({title,status,summary,deliveryProgress}));
    await capture('diagnostic').catch(()=>{});
  }
  process.exitCode=1;
} finally {
  for (const waiter of pending) waiter.resolve();
  await isolated.close().catch(()=>{});
  await model.close().catch(()=>{});
  writeFileSync(join(output,'result.json'),JSON.stringify(facts,null,2)+'\n');
  writeFileSync(join(output,'trace.json'),JSON.stringify(events,null,2)+'\n');
  console.log(JSON.stringify({passed:facts.passed,checks:facts.checks,stage:facts.stage,error:facts.error,errors:facts.errors}));
}
