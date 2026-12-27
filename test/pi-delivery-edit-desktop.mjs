// R1: all four changes are submitted from the real Work editor. The bridge
// is used for readback and replaying the requests of a second, stale window.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';
import { pdf, reportExcel } from './pi-delivery-samples.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright',String(Date.now())), 'delivery-edit');
if (existsSync(output)) throw Error('请使用新的验收目录，保留上次记录。');
mkdirSync(output,{ recursive:true, mode:0o700 });
const facts = {
  source:JSON.parse(readFileSync(join(repo,'dist-pi/build-info.json'),'utf8')).sourceSha256,
  passed:false, fixtureModel:true, liveModel:false, externalDelivery:false,
  checks:[], screens:[], errors:[], edits:[], reports:[], tests:[],
};
const sha = value => createHash('sha256').update(value).digest('hex');
const project = '报表助手';
const original = '给报表助手加 PDF 和 Excel 导出，做好告诉我';
const items = ['PDF','Excel'];
const draft = 'Excel formatter draft\n';
const excel = reportExcel();
const fix = '将第二页页脚上移到 31 点。';
const ids = {};
const trace = [];
const gates = new Map();
function gate(key) {
  if (!gates.has(key)) gates.set(key,deferred());
  return gates.get(key);
}
function pause(key,reply) {
  const waiting = gate(key);
  assert.ok(!waiting.reached,'重复进入 '+key);
  waiting.reached = true;
  return {...reply,hold:waiting.promise};
}
const quiet = '内部核对已完成。';
const model = await fixture((body,index) => {
  const input = lastUser(body);
  const personal = toolNames(body).includes('task_create');
  const calls = body.messages.slice(body.messages.findLastIndex(m => m.role === 'user')+1).filter(m => m.role === 'tool');
  const key = calls.at(-1)?.tool_call_id?.split('_')[0];
  const last = key && toolText(body).at(-1);
  let result;
  if (last) {
    try { result = JSON.parse(last); } catch { result = {error:last.slice(0,250)}; }
  }
  trace.push({index,personal,input:input.slice(0,190),key,version:result?.version,role:result?.role,
    status:result?.status,error:result?.error,change:result?.projectChange?.status});
  assert.ok(index < 100,'重复执行超出本场景预期');
  const call = (name,op,args) => tool(op,args,name+'_'+index);
  const progress = (name,args) => call(name,'delivery_progress',args);
  if (personal) {
    const marker = '[Friend 任务事件]';
    if (input.includes(marker)) {
      const events = JSON.parse(input.slice(input.indexOf(marker)+marker.length).trim());
      const tasks = events.filter(e => e.eventKind === 'review').map(e => e.taskId);
      if (key === 'inspect') {
        assert.equal(result.status,'review',last?.slice(0,250));
        assert.ok([ids.build,ids.check].includes(result.taskId));
        assert.ok(!result.delivery?.issues?.length,JSON.stringify(result.delivery?.issues));
        return call('accept','task_review',{taskId:result.taskId,runId:result.runId,verdict:'done',
          summary:result.taskId === ids.build ? '已核对两种导出文件。' : '独立测试已核对 PDF 和 Excel。'});
      }
      if (key === 'accept') assert.equal(result.status,'done',last?.slice(0,250));
      const next = tasks[calls.filter(m => m.tool_call_id.startsWith('accept_')).length];
      return next ? call('inspect','task_inspect',{taskId:next}) : quiet;
    }
    if (input.includes('生成长历史以验证汇报定位')) {
      return Array.from({length:60}, (_,i) => '后续消息第 '+(i+1)+' 行，和报表交付无关。').join('\n\n');
    }
    assert.ok(input.includes(original),'不应有第二次 Personal 交办');
    if (!key) return call('create','task_create',{title:'开发报表导出',topic:'报表导出',
      projectQuote:project,goal:'在已选项目生成两份报表。',agentMode:'standard',deliverables:items,
      verificationGoal:'收到本版候选后实跑项目测试，检查报表和页脚。'});
    assert.equal(key,'create');
    assert.ok(result.verification?.taskId && result.taskId,last?.slice(0,250));
    Object.assign(ids,{build:result.taskId,check:result.verification.taskId});
    return quiet;
  }
  assert.ok(toolNames(body).includes('delivery_progress'));
  if (!key) return progress('scope',{op:'status'});
  if (key === 'scope') {
    assert.ok(result.version,last?.slice(0,250));
    return progress('adopt',{op:'adopt',version:result.version,items:result.required,
      plan:(result.role === 'build' ? '生成' : '独立核验') + result.required.join('、')});
  }
  if (key === 'adopt') {
    const {version,role,required,excluded,priority,candidate} = result;
    assert.equal(result.status,'adopted',last?.slice(0,250));
    assert.deepEqual(required,version === 2 ? ['PDF'] : items);
    assert.deepEqual(excluded,version === 2 ? ['Excel'] : []);
    assert.deepEqual(priority,version === 4 ? ['PDF'] : []);
    if (version === 5) {
      assert.deepEqual(result.reworkItems,['PDF']);
      assert.ok(result.readOnlyPaths.includes('report.xlsx'));
    }
    if (version === 1 && role === 'build') return call('draft','write',{path:'excel-draft.txt',content:draft});
    if (version <= 3) return pause(role+version,{content:'已采用第 '+version+' 版。'});
    if (role === 'check') {
      if (!candidate) return '已准备本版测试，等待候选。';
      assert.deepEqual(candidate.map(f => f.path).sort(),['report.pdf','report.xlsx']);
      assert.equal(candidate.find(f => f.path === 'report.xlsx').sha256,sha(excel));
      assert.equal(candidate.find(f => f.path === 'report.pdf').sha256,sha(pdf(version === 4 ? 16 : 31)));
      return call('tests'+version,'run_tests',{});
    }
    if (version === 4) return call('writePdf','write',{path:'report.pdf',content:pdf(16)});
    assert.equal(version,5);
    // Attempt a real isolated command against the protected sibling. The
    // integration gate must reject its diff before the project file changes.
    return pause('protect',call('guard','run_shell',{command:'printf unexpected > report.xlsx'}));
  }
  if (key === 'draft') {
    assert.equal(result.status,'applied');
    return progress('stageDraft',{op:'submit',version:1,files:[{path:'excel-draft.txt',items:['Excel']}]});
  }
  if (key === 'stageDraft') {
    assert.equal(result.readyForCheck,false);
    return pause('build1',{content:'已暂存草稿。'});
  }
  if (key === 'writePdf') {
    assert.equal(result.status,'applied');
    return progress('stagePdf',{op:'submit',version:4,files:[{path:'report.pdf',items:['PDF']}]});
  }
  if (key === 'stagePdf') {
    assert.equal(result.readyForCheck,false);
    assert.deepEqual(result.missingFormats,['Excel']);
    return pause('excel',call('generate','run_shell',{command:'cp template.xlsx report.xlsx'}));
  }
  if (key === 'generate') {
    assert.equal(result.projectChange?.status,'integrated',last?.slice(0,250));
    return progress('submit',{op:'submit',version:4,files:[{path:'report.xlsx',items:['Excel']}]});
  }
  if (key === 'guard') {
    assert.equal(result.projectChange?.status,'conflict',last?.slice(0,250));
    assert.deepEqual(excelIdentity(),facts.originalExcel,'冲突后 Excel 原件不得被修改或替换');
    facts.blockedChange = result.projectChange.status;
    return call('revise','edit',{path:'report.pdf',oldText:'32 16 Td (Page 2)',newText:'32 31 Td (Page 2)'});
  }
  if (key === 'revise') {
    assert.equal(result.status,'applied',last?.slice(0,250));
    return progress('submit',{op:'submit',version:5,files:[{path:'report.pdf',items:['PDF']}]});
  }
  if (key === 'submit') {
    assert.equal(result.readyForCheck,true,last?.slice(0,250));
    return '报表已提交独立核验。';
  }
  if (key === 'tests4' || key === 'tests5') {
    assert.equal(result.status,'passed',last?.slice(0,250));
    return pause(key,{content:'已核对两个格式的实际文件。'});
  }
  throw Error('未预期的工具回执 '+key);
});

let isolated, page, app, owner, workspace, pair, stage;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const act = action => page.evaluate(a => window.friendPi.act(a),action);
const view = id => page.evaluate(s => window.friendPi.view(s),id);
const board = query => page.evaluate(q => window.friendPi.personalTasks(q),{ownerId:owner,...query});
const reports = async () => (await view(owner)).messages.filter(m => m.personalDelivery);
const visible = locator => locator.filter({visible:true}).first();
const button = name => visible(page.getByRole('button',{name,exact:true}));
// The accessible report name includes a localized timestamp after the version.
const reportButton = version => visible(page.locator('.pi-board-reports .pi-board-row')
  .filter({hasText:'查看交付汇报 · 第 '+version+' 版'}));
const editor = () => visible(page.getByRole('textbox',{name:'输入消息',exact:true}));
const live = async () => (await snapshot()).tasks.find(t => t.id === ids.build)?.deliveryProgress;
const file = path => readFileSync(join(workspace,path));
function excelIdentity() {
  const info = statSync(join(workspace,'report.xlsx'),{bigint:true});
  return {hash:sha(file('report.xlsx')),identity:[info.dev,info.ino,info.mtimeNs].join('-')};
}
const until = (predicate,message) => eventually(async () => {
  assert.deepEqual([...model.errors,...facts.errors],[]);
  return predicate();
},message,35000);
async function scene(label,action) {
  stage = label;
  await action();
  facts.checks.push(label);
}
async function capture(name) {
  await page.mouse.move(3,3);
  await page.screenshot({path:join(output,name+'.png'),scale:'css',animations:'disabled'});
  facts.screens.push(name+'.png');
}
async function launch() {
  ({app,page} = await isolated.launch());
  // Exercise the board, archive permission check and materialization. Stop
  // only the last OS handoff, just like pi-delivery-workflow-desktop.
  await app.evaluate(({shell}) => {
    globalThis.openedFiles = [];
    shell.openPath = async path => { globalThis.openedFiles.push(path); return ''; };
  });
  page.on('pageerror',error => facts.errors.push(String(error)));
  await page.setViewportSize({width:1280,height:900});
  await button('Work Agent').waitFor();
}
function readDB(read) {
  const db = new DatabaseSync(join(isolated.data,'friend-pi.sqlite'),{readOnly:true});
  try { return read(db); } finally { db.close(); }
}
const revisions = () => readDB(db => db.prepare('SELECT data FROM pi_delivery_revisions ORDER BY revision')
  .all().map(row => JSON.parse(row.data)));
const commandIds = () => readDB(db => db.prepare('SELECT id FROM commands WHERE sid IN (?,?) ORDER BY rowid')
  .all(pair.build.sessionId,pair.check.sessionId).map(row => row.id));
const archive = (entry,expected) => {
  const saved = readDB(db => db.prepare('SELECT path,sha256,bytes FROM verified_delivery_files WHERE session_id=? AND version=?')
    .get(pair.build.sessionId,entry.version));
  assert.equal(saved.path,entry.path);
  assert.equal(saved.sha256,sha(expected));
  assert.equal(sha(saved.bytes),sha(expected));
};

async function synchronized(version) {
  return until(async () => {
    const state = await snapshot();
    assert.equal(state.tasks.length,2,'不得另建开发或测试分工');
    for (const role of ['build','check']) {
      const member = state.tasks.find(t => t.id === pair[role].id);
      assert.equal(member?.sessionId,pair[role].sessionId);
      assert.equal(member.matterId,pair.build.matterId);
      const plan = member.deliveryProgress;
      if (plan?.version !== version || !plan.roles.every(r => r.state === 'adopted')) return;
      assert.equal(plan.id,pair.build.deliveryProgress.id);
      assert.deepEqual(plan.required,version === 2 ? ['PDF'] : items);
      assert.deepEqual(plan.excluded,version === 2 ? ['Excel'] : []);
      assert.deepEqual(plan.priority,version === 4 ? ['PDF'] : []);
      assert.deepEqual(plan.roles.map(r => r.role).sort(),['build','check']);
      for (const r of plan.roles) assert.ok(r.plan.includes(plan.required.join('、')));
    }
    if (version <= 3 && !['build','check'].every(role => gate(role+version).reached)) return;
    if (version === 4 && !gate('excel').reached) return;
    if (version === 5 && !gate('protect').reached) return;
    return state.tasks[0].deliveryProgress;
  },'两名成员没有分别采用第 '+version+' 版');
}

async function change(role,version,kind,selected,note) {
  const id = pair[role].sessionId;
  await visible(page.locator('[data-session-id="'+id+'"] > button[aria-current]')).click();
  await visible(page.locator('[data-visible-session="'+id+'"]')).waitFor();
  const form = visible(page.locator('.pi-work-delivery'));
  const summary = form.locator('summary');
  await summary.filter({hasText:'第 '+version+' 版'}).waitFor();
  if (!await form.evaluate(el => el.open)) await summary.click();
  const selector = form.getByRole('combobox',{name:'调整方式'});
  await selector.selectOption(kind);
  const pdfBox = form.getByRole('checkbox',{name:'PDF',exact:true});
  const excelBox = form.getByRole('checkbox',{name:/^Excel/});
  const submit = form.getByRole('button',{name:'提交调整'});
  assert.equal(await submit.isDisabled(),true,'无有效选择时不得提交');
  if (version === 1) {
    await editor().fill('保留这份未发送的草稿');
    await excelBox.uncheck();
  } else if (version === 2) {
    assert.equal(await excelBox.isChecked(),false);
    await form.getByRole('button',{name:'恢复全部'}).click();
  } else {
    await pdfBox.check();
    if (note) await form.getByRole('textbox',{name:'返工说明'}).fill(note);
  }
  assert.equal(await pdfBox.isChecked(),true);
  assert.equal(await excelBox.isChecked(),selected.includes('Excel'));
  assert.equal(await submit.isEnabled(),true);
  const text = await form.locator('.pi-work-delivery-options > span').innerText();
  assert.ok(text.includes('第 '+version+' 版'));
  if (note) assert.ok(text.includes(note));
  const link = (await snapshot()).workExecutions.find(w => w.sessionId === id);
  assert.equal(link.taskId,pair[role].id);
  const deliveryEdit = {id:pair.build.deliveryProgress.id,version,kind,items:selected,...(note && {note})};
  const stale = {type:'send',id,mode:'steer',workExecution:link,text,deliveryEdit};
  const before = commandIds();
  await capture('v'+version+'-'+kind);
  await submit.click();
  await until(() => commandIds().length > before.length,'点击调整没有送入主进程');
  if (version <= 3) {
    // Keep the peer in the prior model response until the worker with the
    // user entry has consumed it and the main process has queued the update.
    gate(role+version).resolve();
    const pending = await until(async () => {
      const plan = await live();
      return plan?.version === version+1 && plan;
    },'已提交的操作没有生效');
    const peer = role === 'build' ? 'check' : 'build';
    assert.equal(pending.roles.find(r => r.role === peer).state,'sent');
    gate(peer+version).resolve();
  }
  const plan = await synchronized(version+1);
  if (version === 1) assert.equal(await editor().inputValue(),'保留这份未发送的草稿');
  const rows = revisions();
  assert.equal(rows.length,version+1);
  const row = rows.at(-1);
  assert.equal(row.id,deliveryEdit.id);
  assert.equal(row.matter,pair.build.matterId);
  assert.equal(row.source.text,text);
  assert.equal(row.source.kind,kind);
  assert.equal(row.source.sessionId,id);
  assert.equal(row.delegationId,row.source.requestId);
  assert.equal(row.members.length,2);
  const receipts = [];
  for (const m of row.members) {
    assert.equal(m.sessionId,pair[m.role].sessionId);
    assert.equal(m.taskId,pair[m.role].id);
    assert.equal(m.state,'adopted');
    const receipt = readDB(db => db.prepare(`SELECT c.state, r.entry_id AS entryId FROM commands c
      JOIN pi_input_receipts r ON r.request_id=c.id AND r.sid=c.sid WHERE c.id=? AND c.sid=?`).get(m.commandId,m.sessionId));
    assert.equal(receipt?.state,'consumed');
    assert.equal(receipt.entryId,m.entryId);
    const messages = (await view(m.sessionId)).messages;
    const entry = messages.find(msg => msg.id === m.entryId);
    assert.equal(entry?.role,'user');
    if (m.role === role) {
      assert.equal(m.commandId,row.source.requestId);
      assert.equal(m.entryId,row.source.entryId);
      assert.equal(entry.taskOrigin,undefined);
      assert.equal(messages.filter(msg => msg.role === 'user' && !msg.taskOrigin && msg.text === text).length,1);
    } else {
      assert.equal(entry.taskOrigin,'assistant');
      assert.ok(entry.text.includes(text));
    }
    receipts.push({role:m.role,commandId:m.commandId,entryId:m.entryId,runId:m.runId,plan:m.plan});
  }
  // The exact same command is idempotent. A new command from the same
  // old form must be rejected, even though the Work token is still valid.
  const commands = commandIds();
  await act({...stale,requestId:row.source.requestId});
  await assert.rejects(act({...stale,requestId:randomUUID()}),/本版交付|已变化/);
  assert.deepEqual(commandIds(),commands);
  assert.deepEqual(revisions().map(r => r.source.requestId),rows.map(r => r.source.requestId));
  assert.equal((await reports()).length,version === 4 ? 1 : 0);
  assert.equal((await board({op:'decisionCount'})).count,0);
  facts.edits.push({version:row.version,source:row.source,required:plan.required,priority:plan.priority,
    excluded:plan.excluded,receipts,replayIgnored:true,staleRejected:true});
  return plan;
}

async function finishVersion(version) {
  const expectedCount = version === 4 ? 1 : 2;
  await until(() => gate('tests'+version).reached,'缺少本次独立测试');
  assert.equal((await reports()).length,expectedCount-1,'复验结束前不得发出终报');
  const messages = (await view(pair.check.sessionId)).messages;
  const tests = messages.filter(m => m.role === 'tool' && m.tool === 'run_tests' && !m.running);
  assert.equal(tests.length,expectedCount);
  const last = tests.at(-1);
  assert.equal(JSON.parse(last.text).status,'passed');
  assert.ok(last.projectTestVersion);
  if (version === 5) assert.notEqual(last.projectTestVersion,facts.tests[0].projectVersion);
  gate('tests'+version).resolve();
  const report = await until(async () => {
    const completed = await reports();
    assert.ok(completed.length <= expectedCount);
    return completed.length === expectedCount && completed.at(-1);
  },'本版未生成唯一终报');
  const current = revisions().at(-1);
  assert.equal(current.version,version);
  assert.equal(current.check.scope.version,version);
  assert.equal(current.check.projectVersion,last.projectTestVersion);
  assert.ok(current.check.receipts.some(r => r.id === last.id));
  assert.deepEqual(current.check.problems,[]);
  assert.ok(current.members.every(m => m.state === 'verified'));
  assert.equal(report.personalDelivery.delegationId,current.delegationId);
  assert.equal(report.personalDelivery.items.length,2);
  for (const item of report.personalDelivery.items) {
    assert.equal(item.delivery.version,version);
    assert.equal(item.delivery.id,current.id);
    assert.equal(item.taskId,ids[item.delivery.role]);
    assert.deepEqual(item.delivery.required,items);
    assert.deepEqual(item.delivery.priority,version === 4 ? ['PDF'] : []);
    assert.deepEqual(item.delivery.excluded,[]);
  }
  const files = report.personalDelivery.items.flatMap(item => item.files);
  assert.deepEqual(files.map(f => f.path).sort(),['report.pdf','report.xlsx']);
  for (const entry of files) {
    const expected = entry.path === 'report.pdf' ? pdf(version === 4 ? 16 : 31) : excel;
    assert.equal(entry.sha256,sha(expected));
    assert.equal(sha(file(entry.path)),entry.sha256);
    archive(entry,expected);
    writeFileSync(join(output,'v'+version+'-'+entry.path),file(entry.path));
  }
  const producer = report.personalDelivery.items.find(item => item.taskId === ids.build);
  const proof = producer.delivery.priorityProof;
  const finalPdf = producer.files.find(f => f.path === 'report.pdf');
  if (version === 4) {
    // An instruction alone is not evidence of an earlier usable file.
    assert.equal(current.priorityStage.otherSubmitted,true);
    assert.equal(proof.deliveryId,current.id);
    assert.equal(proof.version,version);
    assert.equal(proof.delegationId,current.delegationId);
    assert.notEqual(facts.earlyPdf.version,finalPdf.version);
    assert.deepEqual(proof.files,[{
      path:'report.pdf',items:['PDF'],stagedVersion:facts.earlyPdf.version,
      finalVersion:finalPdf.version,sha256:facts.earlyPdf.sha256,
    }]);
    assert.match(report.text,/已优先交付\s*PDF/);
    facts.priorityProof = proof;
  } else {
    assert.equal(proof,undefined);
    assert.doesNotMatch(report.text,/已优先交付/);
    assert.equal(current.revisionOf.version,4);
    assert.deepEqual(current.revisionOf.items,['PDF']);
    assert.deepEqual(current.revisionOf.unchanged.map(({path,items,sha256}) => ({path,items,sha256})),
      [{path:'report.xlsx',items:['Excel'],sha256:facts.originalExcel.hash}]);
    assert.deepEqual(current.check.pdfs.find(doc => doc.path === 'report.pdf').footerPages,[2]);
    const priorPdf = facts.reports[0].files.find(f => f.path === 'report.pdf');
    assert.notEqual(priorPdf.version,finalPdf.version);
    assert.notEqual(priorPdf.sha256,finalPdf.sha256);
    archive(priorPdf,pdf(16));
  }
  assert.equal(file('excel-draft.txt').toString(),draft);
  assert.equal((await view(owner)).messages.filter(m => m.role === 'assistant').length,expectedCount);
  const detail = await board({op:'detail',itemId:pair.build.matterId});
  assert.equal(detail.item.phase,'done');
  assert.equal(detail.reports.length,expectedCount);
  assert.equal(detail.reports.filter(r => r.id === report.id).length,1);
  facts.tests.push({version,id:last.id,projectVersion:last.projectTestVersion,checker:current.check.checker});
  facts.reports.push({id:report.id,version,delegationId:current.delegationId,files});
}

try {
  isolated = await isolatedApp(model,process.env.FRIEND_TEST_CANDIDATE,{hidden:true});
  workspace = join(isolated.root,project);
  mkdirSync(workspace);
  writeFileSync(join(workspace,'template.xlsx'),excel);
  writeFileSync(join(workspace,'package.json'),JSON.stringify({scripts:{
    test:"grep -a -q '/Count 2' report.pdf && grep -a -q 'Page 2' report.pdf && cmp template.xlsx report.xlsx",
  }}));
  await launch();
  await scene('A02 · Personal 一次交办，建立两个独立 Work 成员',async () => {
    await app.evaluate(({dialog},folder) => {
      dialog.showOpenDialog = async () => ({canceled:false,filePaths:[folder]});
    },workspace);
    await button('Personal Agent').click();
    await button('主对话').click();
    owner = await until(async () => (await snapshot()).assistantId,'缺少 Personal 入口');
    await button('委派项目').click();
    await button('选择项目文件夹').click();
    await until(async () => (await button('委派项目').getAttribute('title')) === workspace,'未选择合成项目');
    await editor().fill(original);
    await editor().press('Enter');
    const state = await until(async () => {
      const data = await snapshot();
      return ids.check && data.tasks.length === 2 && data;
    },'未建立真实开发和独立测试会话');
    pair = Object.fromEntries(['build','check'].map(role => [role,state.tasks.find(t => t.id === ids[role])]));
    assert.equal(pair.build.workspace,workspace);
    assert.equal(pair.check.workspace,workspace);
    assert.notEqual(pair.build.sessionId,pair.check.sessionId);
    assert.equal(pair.build.matterId,pair.check.matterId);
    await synchronized(1);
    facts.assignment = {owner,matter:pair.build.matterId,delivery:pair.build.deliveryProgress.id,
      tasks:ids,sessions:[pair.build.sessionId,pair.check.sessionId]};
    assert.equal((await reports()).length,0);
    await button('Work Agent').click();
  });
  await scene('A03/A05/A08 · 开发勾选只交 PDF，Excel 草稿留档，旧窗口失效',async () => {
    const plan = await change('build',1,'scope',['PDF']);
    assert.equal(file('excel-draft.txt').toString(),draft);
    assert.equal(plan.preserved.length,1);
    archive(plan.preserved[0],draft);
    facts.preserved = plan.preserved;
  });
  await scene('A09 · 独立测试会话恢复全部，原两条分工共同采用', async () => {
    const plan = await change('check',2,'scope',items);
    assert.deepEqual(plan.preserved,facts.preserved);
    assert.equal(file('excel-draft.txt').toString(),draft);
  });
  await scene('A04 · 优先交付 PDF，Excel 尚未提交时不结案',async () => {
    const plan = await change('build',3,'priority',['PDF']);
    assert.deepEqual(plan.partial.map(f => f.path),['report.pdf']);
    archive(plan.partial[0],pdf(16));
    assert.equal(existsSync(join(workspace,'report.xlsx')),false);
    await button('Personal Agent').click();
    await button('任务面板').click();
    await button('查看任务详情：报表导出').click();
    const progress = page.getByRole('region',{name:'本版交付与验收',exact:true});
    const early = progress.getByRole('button',{name:'查看阶段成果：report.pdf',exact:true});
    await early.waitFor();
    const [stage] = plan.partial;
    assert.deepEqual(stage.items,['PDF']);
    assert.equal(stage.sessionId,pair.build.sessionId);
    assert.deepEqual(plan.outstanding,['Excel']);
    assert.equal(plan.verified,undefined);
    assert.equal((await board({op:'detail',itemId:pair.build.matterId})).item.phase,'active');
    const status = await progress.innerText();
    assert.match(status,/优先要求\s*PDF/);
    assert.match(status,/尚缺\s*Excel/);
    assert.match(status,/阶段成果\s*·\s*待验收/);
    assert.doesNotMatch(status,/已优先交付/);
    assert.match(await early.innerText(),/report\.pdf.*PDF（优先项）/);
    await capture('v4-partial');
    await early.click();
    const opened = await until(() => app.evaluate(() => globalThis.openedFiles[0]),'阶段 PDF 未打开');
    const bytes = readFileSync(opened);
    assert.equal(sha(bytes),sha(pdf(16)));
    assert.equal(sha(bytes),sha(file('report.pdf')));
    writeFileSync(join(output,'v4-early-report.pdf'),bytes);
    facts.earlyPdf = {...stage,sha256:sha(bytes),outstanding:plan.outstanding};
    assert.equal(existsSync(join(workspace,'report.xlsx')),false);
    assert.equal((await reports()).length,0);
    assert.equal((await view(owner)).messages.filter(m => m.role === 'assistant').length,0);
    gate('excel').resolve();
  });
  await scene('A10/A14 · 两种文件通过集成版本复验，主对话与面板指向同一份终报',async () => {
    await finishVersion(4);
    await reportButton(4).click();
    await visible(page.locator('.pia-report-task')).waitFor();
    await visible(page.locator('[data-delivery-version="4"]')).waitFor();
    assert.equal(await page.locator('[data-delivery-version="4"]:visible').count(),1);
    assert.match(await visible(page.locator('[data-delivery-version="4"] [data-delivery-scope]')).innerText(),
      /已优先交付\s*PDF/);
    await capture('v4-report');
    facts.originalExcel = excelIdentity();
    await until(async () => (await live()).canReturn,'已发布版本没有返工入口');
    await button('Work Agent').click();
  });
  await scene('A13 · 仅退回 PDF，阻止覆盖 Excel，原事项复验并只发一份新版终报',async () => {
    const plan = await change('build',4,'rework',['PDF'],fix);
    assert.deepEqual(plan.revisionOf,{version:4,items:['PDF']});
    assert.equal(plan.verified,undefined);
    assert.equal(sha(file('report.pdf')),sha(pdf(16)));
    assert.deepEqual(excelIdentity(),facts.originalExcel);
    gate('protect').resolve();
    await finishVersion(5);
    assert.equal(facts.blockedChange,'conflict');
    assert.deepEqual(excelIdentity(),facts.originalExcel);
    assert.notEqual(facts.tests[0].checker.runId,facts.tests[1].checker.runId);
    assert.notEqual(facts.reports[0].delegationId,facts.reports[1].delegationId);
    assert.equal((await board({op:'decisionCount'})).count,0);
    assert.deepEqual(revisions().map(r => r.version),[1,2,3,4,5]);
    await button('Personal Agent').click();
    await button('主对话').click();
    await visible(page.locator('[data-delivery-version="5"]')).waitFor();
    assert.equal(await page.locator('[data-delivery-version="5"]:visible').count(),1);
    assert.doesNotMatch(await visible(page.locator('[data-delivery-version="5"] [data-delivery-scope]')).innerText(),
      /已优先交付|优先要求/);
    await capture('v5-report');
  });
  await scene('A08/A12 · 重启核对两版原件、终报编号和执行次数',async () => {
    const commands = commandIds();
    const requests = model.requests.length;
    await isolated.closeWindow();
    await launch();
    await button('Personal Agent').click();
    await button('任务面板').click();
    await button('查看任务详情：报表导出').click();
    await reportButton(4).waitFor();
    await reportButton(5).waitFor();
    await visible(page.locator('.pi-progress-history summary')).click();
    await capture('v5-history');
    assert.equal((await snapshot()).tasks.length,2);
    const history = await reports();
    assert.deepEqual(history.map(m => m.id),facts.reports.map(r => r.id));
    assert.deepEqual(history[0].personalDelivery.items.find(i => i.taskId === ids.build).delivery.priorityProof,
      facts.priorityProof);
    archive(facts.earlyPdf,pdf(16));
    const detail = await board({op:'detail',itemId:pair.build.matterId});
    assert.deepEqual(detail.reports.map(r => r.id).sort(),facts.reports.map(r => r.id).sort());
    for (const report of facts.reports) for (const entry of report.files) {
      const {sessionId,path,version} = entry;
      const opened = await board({op:'reportFile',itemId:pair.build.matterId,reportId:report.id,sessionId,path,version});
      assert.equal(opened.kind,'archive');
      archive(entry,path === 'report.xlsx' ? excel : pdf(report.version === 4 ? 16 : 31));
    }
    archive(facts.preserved[0],draft);
    assert.deepEqual(excelIdentity(),facts.originalExcel);
    assert.deepEqual(commandIds(),commands);
    assert.equal(model.requests.length,requests);
    facts.restarted = {commands:commands.length,requests,reportCount:detail.reports.length};
  });
  assert.deepEqual([...model.errors,...facts.errors],[]);
  await scene('U62 · 重启后从长历史末尾返回两版汇报，保留未发送草稿', async () => {
    await button('主对话').click();
    await editor().fill('生成长历史以验证汇报定位，只回复文本。');
    await editor().press('Enter');
    await until(async () => (await view(owner)).messages.at(-1)?.text?.includes('后续消息第 60 行') &&
      (await view(owner)).session.status === 'idle', '长历史未就绪');
    const draftText = '未发送的草稿，不能替换';
    await editor().fill(draftText);
    const requestsBefore = model.requests.length;
    const area = page.locator('.pi-manager-chat .pi-chat-scroll').first();
    const bounds = id => area.evaluate((box,id) => {
      const target=box.querySelector('[data-message-id="' + CSS.escape(id) + '"]');
      if (!target) return null;
      const {top,bottom}=target.getBoundingClientRect(), scroll=box.getBoundingClientRect();
      return {top:top-scroll.top, bottom:bottom-scroll.top, height:scroll.height, fromEnd:box.scrollHeight-box.clientHeight-box.scrollTop};
    },id);
    const target = facts.reports[0].id;
    await until(async () => (await bounds(target))?.bottom < 0, '首版应处于当前屏幕上方');
    facts.beforeJump = await bounds(target);
    await capture('u62-before');
    await button('任务面板').click();
    await button('查看任务详情：报表导出').click();
    await reportButton(4).scrollIntoViewIfNeeded();
    await capture('u62-choices');
    facts.jumps=[];
    for (const v of [4,5,4]) {
      const report = facts.reports.find(r=>r.version===v);
      await reportButton(v).click();
      await button('返回原事项').waitFor();
      await until(async () => {
        const r=await bounds(report.id);
        return r && r.top>=-1 && r.top<r.height/2 && r.fromEnd>r.height;
      }, '目标汇报没有进入视口 v'+v);
      const title = await page.locator('.pi-report-location').innerText();
      assert.match(title,new RegExp('第 '+v+' 版'));
      const name = 'u62-v'+v+'-'+facts.jumps.length+'.png';
      await page.screenshot({path:join(output,name),scale:'css',animations:'allow'});
      facts.screens.push(name);
      // Wait past the visual highlight, including post-mount resize / observer work.
      await page.waitForTimeout(2300);
      const r=await bounds(report.id);
      assert.ok(r && r.top>=-1 && r.top<r.height/2 && r.fromEnd>r.height,JSON.stringify(r));
      assert.equal(await editor().inputValue(),draftText);
      facts.jumps.push({version:v,id:report.id,...r});
      await button('返回原事项').click();
      await reportButton(v).waitFor();
    }
    await button('主对话').click();
    await page.locator('.pa-matter__open').filter({hasText:'报表导出'}).click();
    const timeline=page.locator('.pa-history .pa-report');
    assert.equal(await timeline.count(),2);
    for (const version of [5,4]) {
      const report=facts.reports.find(r=>r.version===version);
      const item=timeline.filter({hasText:'第 '+version+' 版'});
      assert.equal(await item.getAttribute('data-report-id'),report.id);
      await item.click();
      await until(async () => {
        const r=await bounds(report.id);
        return r && r.top>=-1 && r.top<r.height/2;
      }, '右栏版本跳转失败 v'+version);
      assert.equal(await item.getAttribute('aria-current'),'location');
      assert.equal(await editor().inputValue(),draftText);
      assert.equal(await page.locator('.pi-task-reference[data-following]').count(),1);
      if(version===4){
        await capture('timeline');
        await page.emulateMedia({colorScheme:'dark'});
        await page.waitForTimeout(320);
        await capture('timeline-dark');
      }
    }
    assert.equal(model.requests.length,requestsBefore);
  });
  facts.passed = true;
} catch (error) {
  facts.stage = stage;
  facts.error = String(error?.stack ?? error).slice(0,1800);
  if (page && !page.isClosed()) {
    facts.visible = (await page.locator('body').innerText().catch(() => '')).slice(0,2400);
    facts.progress = await live().catch(() => undefined);
    await capture('diagnostic').catch(() => {});
  }
  process.exitCode = 1;
} finally {
  for (const waiter of gates.values()) waiter.resolve();
  await isolated?.close().catch(error => facts.errors.push(String(error)));
  await model.close().catch(error => facts.errors.push(String(error)));
  facts.errors.push(...model.errors);
  if (facts.errors.length) { facts.passed = false; process.exitCode = 1; }
  writeFileSync(join(output,'result.json'),JSON.stringify(facts,null,2)+'\n');
  writeFileSync(join(output,'trace.json'),JSON.stringify(trace,null,2)+'\n');
  console.log(JSON.stringify({passed:facts.passed,checks:facts.checks,stage:facts.stage,error:facts.error,errors:facts.errors,output}));
}
