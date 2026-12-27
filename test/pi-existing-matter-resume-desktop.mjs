// Real isolated Electron/IPC/history. Only the model and native folder selection use fixtures.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { deferred, eventually, fixture, isolatedApp, repo, textOf, tool, userTexts } from './pi-desktop-fixture.mjs';

const probe = process.argv.includes('--observe');
const named = process.argv.includes('--named');
const beforeAnswer = probe ? 3 : 2;
const waiting = '人数可以稍后再定。';
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo,'output','playwright'),
  named ? 'existing-matter-named' : probe ? 'existing-matter-observation' : 'existing-matter-resume');
if (existsSync(output)) throw Error('Choose an unused evidence directory.');
mkdirSync(output,{recursive:true,mode:0o700});
const proof = {
  fixtureModel:true, liveModel:false, realClient:true, isolatedProfile:true, hiddenWindow:true,
  passed:false, checks:[], screenshots:[], errors:[], launches:[], modelRequests:[], popups:[],
};

const title = '本周活动安排', goal = '核对这周的活动安排。';
const prompt = named ? '请在合成会务项目中帮我确定这周的活动安排，核对场地数量后告诉我。' :
  '帮我确定这周的活动安排，核对场地数量后告诉我。';
const question = '人数按哪一档？', options = ['十人','二十人'], answer = options[1];
const final = '按二十人档估算，建议安排两场活动。';
const callId = 'existing_matter_question';
const releaseFinal = deferred();
let endpoint, client, app, page, owner, matterId, workspace;
let stage = 'verify frozen build', confirmationStarted = false;
const shown = (locator) => locator.filter({visible:true});
const button = (name,scope=page) => shown(scope.getByRole('button',{name,exact:true})).first();
const editor = () => shown(page.getByRole('textbox',{name:'输入消息',exact:true})).first();
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = () => page.evaluate(id => window.friendPi.view(id),owner);
const board = (request) => page.evaluate(input => window.friendPi.personalTasks(input),{...request,ownerId:owner});
const until = (predicate,why) => eventually(async () => {
  assert.deepEqual(proof.errors,[]);
  assert.deepEqual(endpoint.errors,[]);
  return predicate();
},why,25_000);

function modelReply(body,index) {
  assert.ok(matterId,'opening the matter must not invoke the model');
  assert.ok((index < beforeAnswer && !confirmationStarted) || (index===beforeAnswer && confirmationStarted),'a restart or stale decision started an extra turn');
  const users = userTexts(body);
  assert.equal(users.at(-1),index===beforeAnswer ? answer : prompt);
  const contexts = users.filter(text => text.startsWith('Friend 当前记录。'))
    .map(text => JSON.parse(text.slice(text.indexOf('{'))));
  const latest = contexts.at(-1);
  assert.ok(latest?.selectedMatter,'the real request lacks a matter binding');
  const matter = latest.selectedMatter;
  assert.equal(matter.matterId,matterId);
  assert.equal(matter.title,title);
  assert.equal(matter.goal,goal);
  assert.deepEqual(matter.references,[]);
  assert.deepEqual(matter.projects,[workspace]);
  assert.equal(latest.projectForNewTasks,workspace);
  assert.equal(latest.projectFileRoute,undefined,'this is a business question without a named source file');
  const replies = contexts.filter(context=>Object.hasOwn(context,'panelReply'));
  if (index < beforeAnswer) {
    assert.deepEqual(replies,[]);
    if (index===beforeAnswer-1) {
      assert.equal(body.messages.at(-1).tool_call_id,callId);
      assert.ok(!confirmationStarted);
      return waiting;
    }
    if (probe && index===0) return tool('list_capabilities',{},'read_catalog');
    if (probe) {
      const last = body.messages.at(-1);
      assert.equal(last.role,'tool');
      assert.equal(last.tool_call_id,'read_catalog');
      assert.match(JSON.stringify(last.content),/\[\]/);
      proof.checks.push('提问前只查看能力目录，未运行任何已保存的能力');
    }
    if (named) {
      assert.equal(latest.selectedProject?.path,workspace);
      proof.checks.push('包含「项目」后缀的唯一已选目录没有触发第二次项目选择');
    } else assert.equal(latest.selectedProject,undefined,'the single matter project should be the only project authority');
    assert.equal(latest.defaultProject,undefined);
    proof.modelRequests.push({stage:'initial',matterId,project:workspace});
    return tool('ask_user',{question,options},callId);
  }
  assert.equal(latest.selectedProject?.path ?? latest.projectForNewTasks,workspace);
  assert.deepEqual(replies.map(context=>context.panelReply.answer),[answer]);
  assert.equal(latest.panelReply.question,question);
  assert.ok(!body.messages.some(message=>message.role==='tool' && message.tool_call_id===callId && textOf(message)===answer));
  proof.modelRequests.push({stage:'confirmed continuation',matterId,project:workspace,answer});
  return {content:final,hold:releaseFinal.promise};
}

async function capture(name) {
  const file = name + '.png';
  await page.screenshot({path:join(output,file),animations:'disabled',scale:'css'});
  proof.screenshots.push(file);
}

async function launch() {
  ({app,page} = await client.launch());
  page.on('pageerror',error=>proof.errors.push(error.message));
  page.on('dialog',dialog=>{
    proof.popups.push('browser dialog: '+dialog.type());
    void dialog.dismiss().catch(()=>{});
  });
  await page.setViewportSize({width:1230,height:840});
  const identity = await app.evaluate(({app,BrowserWindow})=>({
    pid:process.pid, executable:app.getPath('exe'), profile:app.getPath('userData'),
    packaged:app.isPackaged, product:app.getName(), windows:BrowserWindow.getAllWindows().length,
  }));
  assert.equal(identity.profile,client.data);
  assert.equal(identity.windows,1);
  proof.launches.push(identity);
}

async function startPopupMonitor() {
  await app.evaluate(({app,dialog,Notification})=>{
    globalThis.existingMatterPopups=[];
    app.on('browser-window-created',()=>globalThis.existingMatterPopups.push('additional window'));
    // Count every attempt and suppress native alerts in this disposable acceptance run.
    dialog.showMessageBox=async()=>{
      globalThis.existingMatterPopups.push('showMessageBox');
      return {response:-1,checkboxChecked:false};
    };
    if (Notification?.prototype.show)
      Notification.prototype.show=function(){globalThis.existingMatterPopups.push('notification');};
  });
  await page.evaluate(()=>{
    window.existingMatterSurfaces=[];
    const inspect = () => {
      for (const element of document.querySelectorAll('.pi-pending-card,dialog[open],[role="dialog"],[role="alertdialog"]')) {
        if (!element.getClientRects().length) continue;
        const label=element.className.toString()+' '+element.textContent.trim().slice(0,150);
        if (!window.existingMatterSurfaces.includes(label)) window.existingMatterSurfaces.push(label);
      }
    };
    new MutationObserver(inspect).observe(document.body,{subtree:true,childList:true,attributes:true});
    inspect();
  });
}

async function assertQuiet() {
  const renderer = await page.evaluate(()=>window.existingMatterSurfaces);
  const native = await app.evaluate(()=>globalThis.existingMatterPopups);
  proof.popups.push(...renderer,...native);
  assert.deepEqual(proof.popups,[]);
}

async function reopen() {
  const oldPage = page, oldIdentity = proof.launches.at(-1);
  await assertQuiet();
  await client.closeWindow();
  await until(()=>oldPage.isClosed(),'the previous window did not close');
  await launch();
  const identity = proof.launches.at(-1);
  assert.notEqual(identity.pid,oldIdentity.pid);
  assert.equal(identity.profile,oldIdentity.profile);
  assert.equal(identity.executable,oldIdentity.executable);
  await startPopupMonitor();
  assert.equal(await until(async()=>(await snap()).assistantId,'未恢复同一助理'),owner);
  await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
  await button('主对话').click();
  await editor().waitFor();
}

async function idleWithoutWork(count) {
  const deadline=Date.now()+500;
  await until(async()=>{
    const state=await snap();
    const session=state.sessions.find(item=>item.id===owner);
    assert.ok(session && !['starting','running'].includes(session.status));
    assert.equal(session.delegationRoot,undefined);
    assert.equal(state.tasks.length,0);
    assert.equal(endpoint.requests.length,count+beforeAnswer-1);
    return Date.now()>=deadline;
  },'the quiet restart observation did not complete');
}

async function readDecision() {
  const {decisions}=await board({op:'decisions'});
  assert.equal(decisions.length,1);
  const [decision]=decisions;
  assert.equal(decision.matterId,matterId);
  assert.equal(decision.title,question);
  assert.deepEqual(decision.choices.map(choice=>choice.label),options);
  return decision;
}

const rejectOld = (decision) => assert.rejects(()=>board({op:'resolveDecision',decisionId:decision.id,token:decision.token,
  response:{kind:'choice',choiceId:decision.choices[0].id}}),/失效|已处理|过期/u);
const pending = () => page.getByRole('region',{name:'待我处理 1',exact:true});

try {
  const executable = process.env.FRIEND_TEST_CANDIDATE && realpathSync(process.env.FRIEND_TEST_CANDIDATE);
  const target = executable ? resolve(dirname(executable),'../Resources/app/dist-pi') : join(repo,'dist-pi');
  const build = JSON.parse(readFileSync(join(target,'build-info.json'),'utf8'));
  proof.commit=build.commit;
  proof.sourceSha256=build.sourceSha256;
  proof.product=build.productName;
  const expectedCommit = process.env.FRIEND_PI_TEST_COMMIT;
  if (expectedCommit) assert.ok(build.commit?.startsWith(expectedCommit),'candidate is not based on the requested commit');
  await verifySource(repo,build);
  for (const [file,hash] of Object.entries(build.files)) assert.equal(sha256(readFileSync(join(target,file))),hash,file);
  endpoint=await fixture(modelReply);
  client=await isolatedApp(endpoint,executable,{hidden:true});
  workspace=join(client.root,'合成会务项目');
  mkdirSync(workspace);
  const sentinel=join(workspace,'保留原件.txt');
  writeFileSync(sentinel,'独立验收用原件\n');
  const sentinelHash=sha256(readFileSync(sentinel));

  stage='create and reference a filed matter';
  await launch();
  if (executable) assert.equal(realpathSync(proof.launches[0].executable),executable);
  assert.equal(proof.launches[0].packaged,!!executable);
  await app.evaluate(({dialog},path)=>{
    dialog.showOpenDialog=async(_window,options)=>{
      if(options?.title!=='关联本地项目') throw Error('unexpected native folder selection');
      return {canceled:false,filePaths:[path]};
    };
  },workspace);
  await button('Personal Agent').click();
  await button('任务面板').click();
  owner=await until(async()=>(await snap()).assistantId,'Personal 助理未创建');
  const list=page.getByRole('region',{name:'任务面板',exact:true});
  await button('新建事项',list).click();
  const form=page.getByRole('dialog',{name:'新建事项',exact:true});
  await form.getByLabel('事项名称').fill(title);
  await form.getByLabel('事项目标').fill(goal);
  await button('添加文件夹',form).click();
  await form.getByLabel('已关联项目').getByText('合成会务项目',{exact:true}).waitFor();
  await button('新建事项',form).click();
  await form.waitFor({state:'hidden'});
  const item=await until(async()=>(await snap()).matters?.find(entry=>entry.title===title),'未读取到已建档事项');
  matterId=item.id;
  assert.deepEqual(item.projects,[workspace]);
  assert.deepEqual(item.references,[]);
  assert.equal((await view()).session.delegationRoot,undefined);
  assert.equal(endpoint.requests.length,0);
  assert.equal((await snap()).tasks.length,0);

  await button('主对话').click();
  await button('当前会话操作').click();
  await button('助理工作台（高级功能）').click();
  const desk=page.locator('.pi-assistant-desk-slot');
  await button('事项操作：'+title,desk).click();
  await page.getByRole('menuitem',{name:'详情',exact:true}).click();
  const detail=desk.getByRole('region',{name:'事项详情',exact:true});
  await button('引用整个事项',detail).click();
  await button('关闭我的事项',desk).click();
  await desk.waitFor({state:'hidden'});
  await page.getByText('引用整个事项 · '+title,{exact:true}).waitFor();
  assert.equal(await button('委派项目').getAttribute('aria-description'),'每项任务使用独立临时项目');
  proof.matterId=matterId;
  proof.checks.push('用界面仅建档并引用已有的单一项目事项，Personal 未设置默认委派项目');
  await capture('01-reference');

  stage='quiet question before dispatch';
  await startPopupMonitor();
  await editor().fill(prompt);
  await editor().press('Enter');
  await until(async()=> (await board({op:'decisionCount'})).count===1,'派工前问题未进入面板');
  await button('Personal Agent · 待我处理 1').waitFor();
  await page.locator('.pa-matter__progress').filter({hasText:question}).waitFor();
  await shown(page.getByText(waiting,{exact:true})).first().waitFor();
  assert.equal(await shown(page.getByText('等待你的回复',{exact:true})).count(),0);
  assert.equal(await shown(pending()).count(),0);
  assert.equal((await snap()).tasks.length,0);
  assert.equal(endpoint.requests.length,beforeAnswer);
  const originalDecision=await readDecision();
  const [originalMessage]=(await view()).messages.filter(message=>message.role==='user');
  assert.equal(originalMessage?.text,prompt);
  assert.equal(originalMessage.taskReference?.id,matterId);
  await capture('02-quiet-chat');

  stage='restore without executing';
  await reopen();
  await until(async()=> (await board({op:'decisionCount'})).count===1,'退出后原问题未恢复');
  await button('Personal Agent · 待我处理 1').waitFor();
  await page.locator('.pa-matter__progress').filter({hasText:question}).waitFor();
  await shown(page.getByText(waiting,{exact:true})).first().waitFor();
  assert.equal(await button('恢复执行').count(),0);
  const restored=await readDecision();
  assert.deepEqual(restored.choices,originalDecision.choices);
  assert.notEqual(restored.token,originalDecision.token);
  assert.equal(restored.chatReply,'answer');
  assert.equal(restored.detail,originalDecision.detail);
  await rejectOld(originalDecision);
  await idleWithoutWork(1);
  proof.checks.push('新进程保留原事项待答及选项，旧决定失效，重启未触发主模型或分工');

  stage='confirm once and keep the original conversation';
  await button('Personal Agent · 待我处理 1').click();
  const decisionRow=pending().getByRole('listitem').filter({hasText:question});
  await decisionRow.getByRole('radio',{name:answer,exact:true}).check();
  await idleWithoutWork(1);
  await capture('03-restored-decision');
  confirmationStarted=true;
  await button('提交决定',decisionRow).click();
  await until(async()=> (await board({op:'decisionCount'})).count===0,'面板决定未结清');
  await until(()=>proof.modelRequests.length===2,'已确认答复未进入绑定原事项的真实请求');
  await rejectOld(restored);
  releaseFinal.resolve();
  await button('主对话').click();
  await shown(page.getByText(final,{exact:true})).first().waitFor();
  const finished=await until(async()=>{
    const current=await view();
    return current.session.status==='idle' && current;
  },'续接未结束');
  const [notice,reply]=finished.messages.filter(message=>message.role==='assistant'&&message.text?.trim());
  assert.equal(notice?.text,waiting);
  const submitted=finished.messages.filter(m=>m.role==='user').at(-1);
  assert.equal(submitted.text,answer);
  assert.equal(submitted.taskReference?.id,matterId);
  assert.equal(reply?.text,final);
  assert.deepEqual(finished.messages.filter(message=>message.role==='user').map(message=>message.id),[originalMessage.id,submitted.id]);
  assert.deepEqual(finished.messages.filter(message=>message.role==='assistant'&&message.text?.trim()).map(message=>message.id),[notice.id,reply.id]);
  proof.messageIds={original:originalMessage.id,final:reply.id};

  stage='verify restart after completion';
  await reopen();
  await shown(page.getByText(final,{exact:true})).first().waitFor();
  assert.equal(await shown(page.getByText(final,{exact:true})).count(),1);
  assert.equal(await shown(page.getByText(prompt,{exact:true})).count(),1);
  const reloaded=await view();
  assert.deepEqual(reloaded.messages.filter(message=>message.role==='user').map(message=>message.id),[originalMessage.id,submitted.id]);
  assert.deepEqual(reloaded.messages.filter(message=>message.role==='assistant'&&message.text?.trim()).map(message=>message.id),[notice.id,reply.id]);
  assert.deepEqual((await board({op:'decisions'})).decisions,[]);
  assert.deepEqual(await board({op:'decisionCount'}),{count:0});
  await rejectOld(originalDecision);
  await rejectOld(restored);
  await idleWithoutWork(2);
  assert.deepEqual((await snap()).matters.map(entry=>[entry.id,entry.projects]),[[matterId,[workspace]]]);
  assert.deepEqual(readdirSync(workspace),['保留原件.txt']);
  assert.equal(sha256(readFileSync(sentinel)),sentinelHash);
  await assertQuiet();
  proof.mainModelCalls=endpoint.requests.length;
  proof.auxiliaryCalls={titles:endpoint.titles.length,suggestions:endpoint.suggestions.length,
    reviews:endpoint.reviews.length,visualReviews:endpoint.visualReviews.length};
  proof.checks.push('面板只提交一次，原交办和答复分开传递，再次重启保留同一终答与原项目文件');
  await capture('04-persisted-answer');
  proof.passed=true;
} catch (error) {
  process.exitCode=1;
  proof.failedAt=stage;
  proof.error=String(error.stack??error).slice(0,2200);
  if (page && !page.isClosed()) {
    proof.visible=(await page.locator('body').innerText().catch(()=>'' )).slice(0,1300);
    await capture('diagnostic').catch(()=>{});
  }
} finally {
  releaseFinal.resolve();
  await client?.close().catch(()=>{});
  await endpoint?.close().catch(()=>{});
  proof.fixtureErrors=endpoint?.errors ?? [];
  writeFileSync(join(output,'result.json'),JSON.stringify(proof,null,2)+'\n');
  console.log(JSON.stringify({passed:proof.passed,checks:proof.checks,failedAt:proof.failedAt,error:proof.error}));
}
