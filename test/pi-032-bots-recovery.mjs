// Signed desktop IPC exercise. Only a synthetic profile and loopback SSE are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, toolNames } from './pi-desktop-fixture.mjs';

const { FRIEND_TEST_CANDIDATE: exe, FRIEND_TEST_TAG: tag, FRIEND_TEST_SIGNING: mode } = process.env;
assert(exe && tag && mode && tag !== '--release' && !process.env.FRIEND_PI_TEST_KEEP_PROFILE);
const identity = JSON.parse(execFileSync(process.execPath, [join(repo,'test/pi-package-candidate-verify.mjs'),
  resolve(exe,'../../..'), tag, mode], {encoding:'utf8'}));
assert.equal(basename(exe), identity.productName);
const log = join(mkdtempSync(join(repo, '../qa/recovery-')), 'result.json');
const records = [];
const report = { identity, actions:[], requests:records, passed:false, start:new Date() };
const mark = action => {
  if (action) report.actions.push(action);
  writeFileSync(log, JSON.stringify(report, null, 2)+'\n');
};
const pending = deferred();
const marker = '032_PRIVATE_USER_PREFERENCE';
const workbook = JSON.stringify({text:'完成', files:[{name:'费用.txt',format:'txt',text:'24 人，收支各 600 元'}]});
const server = await fixture((body, n) => {
  const context = JSON.parse(lastUser(body).split('本组上下文（JSON）\n').at(-1));
  assert.deepEqual(toolNames(body), []);
  const phase = lastUser(body).split('\n')[0].split('：')[1];
  records.push({phase, speaker:context.speaker.id, memory:context.memory.includes(marker)});
  mark();
  switch (n) {
    case 0:
      assert.deepEqual(context.assignees,[context.speaker.id]);
      return JSON.stringify({text:'按 24 人计算。',decision:{question:'按多少人计算？',
        options:[{title:'24 人',detail:'收支平衡'}],jobs:[{botId:context.speaker.id,task:'做费用清单',format:'txt'}]}});
    case 1: return {hold:pending.promise,content:workbook};
    case 2: return JSON.stringify({text:'格式有误',files:[{name:'费用.md',format:'md',text:'错误格式'}]});
    case 3: return workbook;
    case 4: case 6: return {hold:pending.promise,content:JSON.stringify({text:'迟到回执'})};
    case 5: return JSON.stringify({text:'继续完成'});
    default: throw Error('未经预期的派发 '+n);
  }
});
const client = await isolatedApp(server, exe, {hidden:true,profileName:identity.productName});
try {
  const {page,app} = await client.launch();
  const runtime = await app.evaluate(({app,BrowserWindow})=>({
    packed:app.isPackaged, profile:app.getPath('userData'), hidden:BrowserWindow.getAllWindows().every(w=>!w.isVisible()&&!w.isFocused()),
  }));
  assert(runtime.hidden && runtime.packed && runtime.profile===client.data);
  report.runtime=runtime;
  const act = action => page.evaluate(a=>window.friendPi.bots(a), action);
  const bot = async name => (await act({type:'createBot',name,color:'#587bad',duty:'预算核对'})).id;
  const owner = await bot('阿衡');
  const groupId=(await act({type:'createGroup',name:'预算讨论',members:[owner,await bot('小禾')]})).id;
  const group=async()=> (await act({type:'snapshot'})).state.groups.find(g=>g.id===groupId);
  const command=(type, extra={})=>act({type,groupId,...extra});
  const status=target=>eventually(async()=>{const g=await group();return g.status===target && g;},target,30000);
  const waitFor=n=>eventually(()=>records[n], 'missing model dispatch '+n,30000);
  const aborted=n=>eventually(()=>server.requests[n]?.abortedAt, 'request not aborted '+n);
  await command('message',{text:'@阿衡 做一份费用清单'});
  const offer = await status('deciding');
  assert.equal(offer.files.length,0);
  assert.equal(offer.decision.jobs[0].botId,owner);
  const decide=()=>command('decide',{decisionId:offer.decision.id,option:0});
  await decide();
  await waitFor(1);
  await assert.rejects(decide(), /方案已变化/);
  assert.equal(records.length,2);
  mark('点名交办并只确认一次');
  await command('pause');
  await aborted(1);
  assert.equal((await status('paused')).files.length,0);
  mark('暂停中断模型流，未交付');
  await command('resume');
  const failed=await status('failed');
  assert.equal(failed.files.length,0);
  assert.match(failed.error,/指定的交付格式/);
  report.firstError=failed.error;
  await command('resume');
  const done=await status('idle');
  assert.equal(done.files.length,1);
  assert.deepEqual(done.jobs.map(job=>job.state),['done']);
  assert.equal(done.messages.filter(m=>m.fileIds).length,1);
  assert.equal(records.length,4);
  mark('错误格式不发布，重试仅交付一个版本');
  const file=done.files[0], target=join(client.workspace, file.name);
  const save=()=>command('export',{fileId:file.id});
  await app.evaluate(({dialog})=>{dialog.showSaveDialog=async()=>({canceled:true});});
  assert.equal((await save()).exported,false);
  assert(!existsSync(target));
  await app.evaluate(({dialog},filePath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath});},target);
  assert.equal((await save()).exported,true);
  assert.equal(createHash('sha256').update(readFileSync(target)).digest('hex'),file.digest);
  writeFileSync(target,'保留已有内容');
  await assert.rejects(save(),/同名文件/);
  assert.equal(readFileSync(target,'utf8'),'保留已有内容');
  mark('模拟选择保存位置，实际落盘并核对摘要，取消不写入，同名不覆盖');
  await act({type:'remember',scope:'user',owner:'self',title:'偏好',value:marker});
  const grant=allowed=>act({type:'grantMemory',entry:'bots',allowed});
  await grant(true);
  await command('message',{text:'@阿衡 按我的习惯核对'});
  assert.equal((await waitFor(4)).memory,true);
  await grant(false);
  await aborted(4);
  await status('paused');
  await command('resume');
  assert.equal((await waitFor(5)).memory,false);
  assert.equal((await status('idle')).messages.at(-1).text,'继续完成');
  mark('执行中撤回本人的记忆许可，已重读范围');
  await command('message',{text:'@阿衡 再核对一次'});
  await waitFor(6);
  await command('stop');
  await aborted(6);
  pending.resolve();
  await assert.rejects(command('resume'), /无需继续/);
  const final=await status('idle');
  assert.equal(final.files.length,1);
  assert(!final.messages.some(m=>m.text==='迟到回执'));
  assert.equal(records.length,7);
  assert(records.every(r=>r.speaker===owner));
  assert.equal(server.requests.length,7);
  assert.deepEqual(server.errors,[]);
  assert.deepEqual(server.blocked,[]);
  mark('停止取消余下执行，迟到结果不入组');
  report.passed=true;
} catch(error) {
  report.error=error.stack;
  process.exitCode=1;
} finally {
  pending.resolve();
  await client.close();
  await server.close();
  report.finished=new Date();
  report.aborted=server.requests.flatMap((request,i)=>request.abortedAt?[i]:[]);
  report.errors=server.errors;
  mark();
  console.log(log,report.passed,report.error??'');
}
