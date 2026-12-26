// A15–A17. Two independent matters pick different directories with the same basename.
// Real hidden Electron windows, project files, IPC and persistence. Only the chooser and model are fixtures.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText, userTexts } from './pi-desktop-fixture.mjs';

const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright'), 'multiple-project-decisions');
if (existsSync(out)) throw Error('Choose an unused evidence directory.');
mkdirSync(out, { recursive:true, mode:0o700 });
const proof = {
  passed:false, fixtureModel:true, liveModel:false, hiddenWindow:true, isolatedProfile:true, realClient:true,
  counts:[], checks:[], screens:[], launches:[], errors:[], popups:[], actions:[], deliveries:[],
};
const file = 'receipt.txt';
const jobs = ['一月','二月'].map((month, i) => ({
  title:month+'报表', goal:`请在报表助手项目里写入 ${file}，内容为「${month}交付」。`,
  text:month+'交付', parent:i ? '乙' : '甲',
}));
const [jan, feb] = jobs;
let client, app, page, owner, endpoint, projects, selected;
let stage = '核对候选';
const button = (name, scope=page) => scope.getByRole('button',{ name,exact:true }).filter({visible:true}).first();
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const board = (request) => page.evaluate(value => window.friendPi.personalTasks(value),{ ownerId:owner,...request });
const cards = async () => (await board({ op:'decisions' })).decisions;
const badge = count => button('Personal Agent'+(count ? ' · 待我处理 '+count : ''));
const row = job => page.locator('.pi-board-decision').filter({ hasText:job.title });
const until = (read, why) => eventually(async () => {
  assert.deepEqual(proof.errors,[]);
  assert.deepEqual(endpoint.errors,[]);
  return read();
},why,25_000);

function reply(body, index) {
  assert.ok(selected, '选择目录前不得派工');
  const job = selected;
  const input = lastUser(body);
  const last = body.messages.at(-1);
  const previous = last.role==='tool' ? last.tool_call_id.split('_')[0] : undefined;
  const call = (name,args) => {
    proof.actions.push({ matter:job.title, tool:name });
    return tool(name, args, name.replace('task_', '')+'_'+index);
  };
  if (toolNames(body).includes('task_create')) {
    const marker = '[Friend 任务事件]';
    if (input.includes(marker)) {
      const event = JSON.parse(input.slice(input.indexOf(marker)+marker.length).trim())
        .find(item=>item.eventKind==='review');
      assert.ok(event?.taskId);
      if (!previous) return call('task_inspect',{ taskId:event.taskId });
      const result = JSON.parse(toolText(body).at(-1));
      assert.equal(result.taskId,event.taskId);
      if (previous==='inspect') {
        assert.equal(result.status,'review');
        assert.ok(result.deliveryFiles.some(item=>item.path===file && item.snapshotAvailable));
        return call('task_review',{ taskId:event.taskId, runId:result.runId, verdict:'done', summary:job.title+'回执已核对。' });
      }
      assert.equal(previous,'review');
      assert.equal(result.status,'done');
      return '已核对当前交付。';
    }
    assert.ok(input.includes(job.goal));
    if (previous==='create') return '已登记。';
    assert.equal(previous,undefined);
    const context = userTexts(body).findLast(text=>text.startsWith('Friend 当前记录。'));
    const binding = JSON.parse(context.slice(context.indexOf('{')));
    assert.equal(binding.selectedMatter.matterId,job.id);
    assert.deepEqual(binding.selectedMatter.projects,projects);
    assert.equal(binding.selectedProject.path,job.path);
    // No model-provided path or index. The user's selection alone must choose the directory.
    return call('task_create',{ title:job.title+'回执', goal:job.goal, outputPaths:[file], noTerminal:true });
  }
  assert.ok(input.includes(job.goal),'Work 收到错误的事项目标');
  if (!previous) return call('write',{ path:file, content:job.text });
  assert.equal(previous,'write');
  return '已写入回执。';
}

async function launch() {
  ({app,page}=await client.launch());
  page.on('pageerror',error=>proof.errors.push(error.message));
  page.on('dialog',dialog=>{proof.popups.push(dialog.type()); void dialog.dismiss().catch(()=>{});});
  await page.setViewportSize({ width:1250, height:900 });
  const identity = await app.evaluate(({app,BrowserWindow,dialog,Notification},paths)=>{
    globalThis.unexpectedNotifications=[];
    dialog.showOpenDialog=async(_window,options)=>{
      if (options?.title!=='关联本地项目') throw Error('unexpected folder selector');
      return {canceled:false,filePaths:paths};
    };
    if (Notification?.prototype.show) Notification.prototype.show=function(){
      globalThis.unexpectedNotifications.push('notification');
    };
    dialog.showMessageBox=async()=>{
      globalThis.unexpectedNotifications.push('message box');
      return {response:-1,checkboxChecked:false};
    };
    return {pid:process.pid, executable:app.getPath('exe'), profile:app.getPath('userData'), packaged:app.isPackaged,
      visibility:BrowserWindow.getAllWindows().map(win=>win.isVisible())};
  },projects);
  assert.equal(identity.profile,client.data);
  assert.deepEqual(identity.visibility,[false]);
  assert.equal(identity.packaged,!!process.env.FRIEND_TEST_CANDIDATE);
  proof.launches.push(identity);
}
async function capture(name) {
  await page.screenshot({path:join(out,name+'.png'),scale:'css',animations:'disabled'});
  proof.screens.push(name+'.png');
}
async function assertQuiet() {
  proof.popups.push(...await app.evaluate(()=>globalThis.unexpectedNotifications));
  assert.deepEqual(proof.popups,[]);
  assert.equal(await page.locator('.pi-pending-card,dialog[open],[role="alertdialog"]').filter({visible:true}).count(),0);
}

async function create(job) {
  await button('新建事项',page.locator('.pi-board')).click();
  const editor=page.getByRole('dialog',{name:'新建事项',exact:true});
  await editor.getByLabel('事项名称').fill(job.title);
  await editor.getByLabel('事项目标').fill(job.goal);
  await button('添加文件夹',editor).click();
  for (const path of projects) await editor.getByLabel('已关联项目').getByText(path,{exact:true}).waitFor();
  await button('交给助理',editor).click();
  await editor.waitFor({state:'hidden'});
  const matter=await until(async()=> (await snapshot()).matters.find(item=>item.title===job.title),'事项未建档');
  assert.deepEqual(matter.projects,projects);
  job.id=matter.id;
}

async function checkPending(expected) {
  const count=expected.length;
  await until(async()=> (await board({op:'decisionCount'})).count===count,'后台待处理数量应为 '+count);
  await badge(count).waitFor();
  if (count) await page.getByRole('region',{name:'待我处理 '+count,exact:true}).waitFor();
  await until(async()=> (await page.locator('.pi-board-decision').count())===count,'面板卡片计数与入口不符');
  const pending=await cards();
  assert.deepEqual(pending.map(item=>item.matterId).sort(),expected.map(job=>job.id).sort());
  for (const job of expected) {
    assert.equal(await row(job).count(),1);
    const choice=pending.find(item=>item.matterId===job.id);
    assert.equal(choice.state,'pending');
    assert.deepEqual(choice.choices.map(entry=>entry.detail).sort(),[...projects].sort());
    assert.equal(await button('提交决定',row(job)).isDisabled(),true);
  }
  await assertQuiet();
  proof.counts.push(count);
  return pending;
}

async function rejectStale(card) {
  await assert.rejects(board({op:'resolveDecision',decisionId:card.id,token:card.token,
    response:{kind:'choice',choiceId:card.choices[0].id}}),/失效/);
}

async function answer(job,remaining) {
  const current=(await cards()).find(entry=>entry.matterId===job.id);
  await row(job).locator('label').filter({hasText:job.path}).getByRole('radio').check();
  assert.equal((await board({op:'decisionCount'})).count,remaining.length+1);
  selected=job;
  await button('提交决定',row(job)).click();
  const pending=await checkPending(remaining);
  await rejectStale(current);
  const task=await until(async()=>{
    const item=(await snapshot()).tasks.find(entry=>entry.matterId===job.id);
    if (item?.status==='failed') throw Error(item.summary);
    return item?.status==='done' && item;
  },'工作未完成');
  assert.equal(task.workspace,job.path);
  assert.equal(readFileSync(join(job.path,file),'utf8'),job.text);
  await until(async()=>{
    const view=await page.evaluate(id=>window.friendPi.view(id),owner);
    const reports=view.messages.filter(message=>message.personalDelivery?.items.some(item=>item.taskId===task.id));
    return view.session.status==='idle' && reports.length===1;
  },'未收到唯一终报');
  const completed=page.getByRole('region',{name:'已完成',exact:true});
  await button('查看任务详情：'+job.title,completed).getByText('已完成',{exact:true}).waitFor();
  assert.deepEqual(proof.actions.filter(item=>item.matter===job.title).map(item=>item.tool),
    ['task_create','write','task_inspect','task_review']);
  proof.deliveries.push({matter:job.title,taskId:task.id,sessionId:task.sessionId,
    project:job.parent,sha256:sha256(readFileSync(join(job.path,file)))});
  selected=undefined;
  for (const other of remaining) assert.deepEqual(readdirSync(other.path),[]);
  return pending;
}

try {
  const executable=process.env.FRIEND_TEST_CANDIDATE && realpathSync(process.env.FRIEND_TEST_CANDIDATE);
  const target=executable ? resolve(dirname(executable),'../Resources/app/dist-pi') : join(repo,'dist-pi');
  const build=JSON.parse(readFileSync(join(target,'build-info.json'),'utf8'));
  proof.commit=build.commit;
  proof.sourceSha256=build.sourceSha256;
  await verifySource(repo,build);
  for (const [path,digest] of Object.entries(build.files)) assert.equal(sha256(readFileSync(join(target,path))),digest);
  endpoint=await fixture(reply);
  client=await isolatedApp(endpoint,executable,{hidden:true});
  projects=jobs.map(job=>{
    job.path=join(client.root,job.parent,'报表助手');
    mkdirSync(job.path,{recursive:true});
    return job.path;
  });
  stage='两项交办';
  await launch();
  await button('Personal Agent').click();
  await button('任务面板').click();
  owner=await until(async()=> (await snapshot()).assistantId,'助理未就绪');
  await create(jan);
  await badge(1).waitFor();
  await create(feb);
  const old=await checkPending(jobs);
  assert.equal(endpoint.requests.length,0);
  assert.equal((await snapshot()).tasks.length,0);
  await capture('01-two-matters');
  proof.checks.push('两件独立事项各有一张带事项名的目录选择，入口和面板均为 2，选择前没有派工');

  stage='重启与旧卡检查';
  await client.closeWindow();
  await launch();
  assert.notEqual(proof.launches[0].pid,proof.launches[1].pid);
  assert.equal(proof.launches[0].executable,proof.launches[1].executable);
  assert.equal(await until(async()=> (await snapshot()).assistantId,'重启后助理未就绪'),owner);
  await badge(2).click();
  const restored=await checkPending(jobs);
  for (const card of old) {
    assert.notEqual(card.token,restored.find(item=>item.matterId===card.matterId).token);
    await rejectStale(card);
  }
  assert.equal(endpoint.requests.length,0);
  assert.equal((await snapshot()).tasks.length,0);
  await capture('02-restored');
  proof.checks.push('重启后仍是两个待办，旧卡均失效，未重发委托');

  stage='先选二月';
  const [left]=await answer(feb,[jan]);
  assert.equal(left.token,restored.find(card=>card.matterId===jan.id).token);
  assert.equal((await snapshot()).tasks.length,1);
  await capture('03-february');
  proof.checks.push('先为二月选乙目录，原一月卡保留，甲目录为空，二月独立交付一次');

  stage='再选一月';
  await answer(jan,[]);
  const tasks=(await snapshot()).tasks;
  assert.equal(tasks.length,2);
  assert.equal(new Set(tasks.map(task=>task.sessionId)).size,2);
  for (const job of jobs) {
    assert.deepEqual(readdirSync(job.path),[file]);
    assert.equal(readFileSync(join(job.path,file),'utf8'),job.text);
  }
  assert.deepEqual(proof.counts,[2,2,1,0]);
  assert.deepEqual(await cards(),[]);
  await assertQuiet();
  await capture('04-complete');
  proof.checks.push('再为一月选甲目录，两份同名文件内容按事项分开，旧决定不能重交');
  assert.deepEqual(endpoint.errors,[]);
  assert.deepEqual(proof.errors,[]);
  proof.passed=true;
} catch (error) {
  proof.failedAt=stage;
  proof.error=String(error?.stack||error).slice(0,2200);
  if (page && !page.isClosed()) await capture('90-stopped').catch(()=>{});
  console.error(stage,proof.error,endpoint?.errors?.slice(-1));
  process.exitCode=1;
} finally {
  await client?.close();
  await endpoint?.close();
  proof.requests=endpoint?.requests.length;
  writeFileSync(join(out,'result.json'),JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify({passed:proof.passed,counts:proof.counts,requests:proof.requests}));
}
