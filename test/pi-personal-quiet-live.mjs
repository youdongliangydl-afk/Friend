// Opt-in round trip through the actual app and its environment provider.
// No local model server. A fresh, synthetic project and a new profile per run.
import assert from 'node:assert/strict';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eventually, isolatedApp, repo } from './pi-desktop-fixture.mjs';

assert.ok(process.argv[2] && !process.argv[2].startsWith('-') && process.argv.includes('--live'),
  'Usage: node test/pi-personal-quiet-live.mjs <packaged-executable> --live [--visible]');
const exe = realpathSync(resolve(process.argv[2]));
const dist = resolve(dirname(exe), '../Resources/app/dist-pi');
const build = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
assert.ok(build.sourceSha256 && build.productName === basename(exe));
const client = await isolatedApp(undefined, exe, { hidden: true, live: true });
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'quiet-live-' + Date.now()));
const proof = join(out, 'personal-quiet');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const started = Date.now();
const audit = {
  passed: false, started: new Date(started).toISOString(), sourceSha256: build.sourceSha256,
  product: build.productName, executable: exe, packaged: true, mockModel: false,
  configuredModel: process.env.FRIEND_MODEL, providerResponseModel: null,
  inputs: 0, alerts: [], decisions: 0, pending: 0, snapshots: [], runs: [],
};

try {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  mkdirSync(proof, { mode: 0o700 });
  const folder = join(client.root, '展会仓库');
  mkdirSync(folder);
  const rows = ['入库', '出库', '撤销', '入库', '出库'].map((kind, i) => ({
    id: randomUUID().slice(0, 8), kind, count: randomInt(2, 18) + (i === 0 ? 60 : 0),
  }));
  const input = JSON.stringify(rows, null, 2) + '\n';
  const expected = {
    in: rows[0].count + rows[3].count, out: rows[1].count + rows[4].count,
    balance: rows[0].count + rows[3].count - rows[1].count - rows[4].count,
  };
  const request = '请在展会仓库项目里核对 出入库.json，汇总入库数、出库数和结余。撤销记录不计，期初为零。' +
    '把结果写成 库存.json，只用 in、out、balance 三个键，值为整数。完成后告诉我结余。';
  const source = join(folder, '出入库.json');
  const result = join(folder, '库存.json');
  writeFileSync(source, input, {flag:'wx'});
  writeFileSync(join(proof,'input.json'),input);
  audit.inputSha256 = hash(input);
  audit.request = request;
  const {app,page} = await client.launch();
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const btn = name => page.getByRole('button', {name,exact:true}).filter({visible:true}).first();
  const shot = name => page.screenshot({path:join(proof,name+'.png'),animations:'disabled',scale:'css'});
  const identity = await app.evaluate(({app,dialog,Notification,BrowserWindow},folder) => {
    const main = BrowserWindow.getAllWindows()[0];
    globalThis.auditAlerts = [];
    let picked = false;
    dialog.showOpenDialog = async () => {
      if (picked) {
        globalThis.auditAlerts.push('unexpected-file-dialog');
        return { canceled: true, filePaths: [] };
      }
      picked = true;
      return {canceled:false,filePaths:[folder]};
    };
    // Record attempts before suppression, never assent to a dialog in the test.
    dialog.showMessageBox = async () => { globalThis.auditAlerts.push('messageBox'); return {response:-1}; };
    Notification.prototype.show = function() {globalThis.auditAlerts.push('notification')};
    return { exe:app.getPath('exe'), packaged:app.isPackaged, profile:app.getPath('userData'), pid:process.pid,
      window:main.id, renderer:main.webContents.getOSProcessId() };
  },folder);
  assert.equal(identity.exe,exe);
  assert.equal(identity.packaged,true);
  assert.equal(identity.profile,client.data);
  audit.identity = identity;
  await page.setViewportSize({width:1220,height:850});
  page.on('dialog', async (d) => {audit.alerts.push('page-dialog'); await d.dismiss()});
  await btn('Personal Agent').click();
  await btn('主对话').click();
  const ownerId = await eventually(async()=>(await state()).assistantId,'Personal 未就绪');
  const board = op=>page.evaluate(opts=>window.friendPi.personalTasks(opts),{op,ownerId});
  await btn('委派项目').click();
  await btn('选择项目文件夹').click();
  await eventually(async()=>(await btn('委派项目').getAttribute('title'))===folder,'项目没有生效');
  const box = page.getByRole('textbox',{name:'输入消息',exact:true}).filter({visible:true}).first();
  await box.fill(request);
  await shot('request');
  audit.window = await app.evaluate(({BrowserWindow},visible) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (visible) win.showInactive();
    win.on('focus',()=>globalThis.auditAlerts.push('focus'));
    for (const method of ['show','focus','flashFrame','requestAttention']) {
      if (typeof win[method]!=='function') continue;
      const original=win[method].bind(win);
      win[method]=(...args)=>{
        if (method!=='flashFrame'||args[0]) globalThis.auditAlerts.push(method);
        return original(...args);
      };
    }
    return {visible:win.isVisible(),focused:win.isFocused()};
  },process.argv.includes('--visible'));
  if (process.argv.includes('--visible')) assert.equal(audit.window.visible,true);
  await page.evaluate(()=>{
    const seen=window.__quietDisturbances=new Set();
    const inspect=()=>{
      const nodes=document.querySelectorAll('[role="alertdialog"],[role="dialog"],[role="alert"],[aria-modal=true],.pi-toast,.pi-personal-pending,.pi-message-error');
      for(const node of nodes) if(node.getClientRects().length)
        seen.add(node.getAttribute('role')||node.className||'dialog');
    };
    new MutationObserver(inspect).observe(document.body,{attributes:true,childList:true,subtree:true,characterData:true});
  });
  await box.press('Enter');
  audit.inputs++;
  let last,reported,failedAt;
  const errorClass = (value='') => {
    if (!value) return;
    // No upstream messages, credentials, or provider response bodies in this audit.
    const known = value.match(/(?:\b[45]\d\d\b|ETIMEDOUT|ECONNRESET|fetch failed|connection error|context length|timeout|timed out|quota|限流|额度|输出达到上限|上次工作未完成|任务引用|认证|无效|不可用|权限|失败|超时)/iu);
    return {kind:known?.[0]??'other',sha:hash(value)};
  };
  const completed = await eventually(async()=>{
    const snap = await state(), chat = await view(ownerId);
    const {count} = await board('decisionCount');
    const pending = snap.tasks.flatMap(t=>t.pending??[]).length + (chat.pending??[]).length;
    // The SDK stores a diagnostic entry for each transport failure. Do not
    // miscount a collapsed, empty retry as a reply. Fail any visible error.
    const raw = chat.messages.filter(m=>m.role==='assistant');
    const answers = raw.filter(m=>!m.emptyFailure);
    const visible = await page.evaluate(()=>({
      replies:[...document.querySelectorAll('.pi-message-assistant')].filter(n=>n.getClientRects().length).length,
      alerts:[...window.__quietDisturbances],
    }));
    audit.dom = visible;
    const reports = answers.filter(m=>m.personalDelivery);
    const status = {owner:chat.session.status,error:errorClass(chat.session.error),
      tasks:snap.tasks.map(t=>t.status),pausedReview:snap.tasks.some(t=>t.reviewInterrupted),pending,count,
      reports:reports.length,answers:answers.length,raw:raw.length,visible:visible.replies};
    if (last !== JSON.stringify(status)) {
      audit.snapshots.push({at:Date.now()-started,...status});
      writeFileSync(join(proof,'state.json'),JSON.stringify(audit,null,2)+'\n',{mode:0o600});
      last=JSON.stringify(status);
    }
    audit.decisions = Math.max(audit.decisions,count);
    audit.pending = Math.max(audit.pending,pending);
    audit.osAttempts = await app.evaluate(()=>globalThis.auditAlerts);
    if (chat.session.status==='failed') failedAt??=Date.now();
    else failedAt=undefined;
    if (audit.osAttempts.length || count || pending || audit.alerts.length || visible.alerts.length || visible.replies>1 ||
        answers.length!==reports.length || reports.length>1 || (failedAt&&Date.now()-failedAt>7000)) {
      audit.workerStates=await Promise.all(snap.tasks.map(async t=>{
        const task = await view(t.sessionId);
        return {id:t.id,ownerStatus:t.status,error:errorClass(task.session.error),
          tools:task.messages.filter(m=>m.role==='tool').map(m=>({tool:m.tool,error:m.error,applied:m.applied}))};
      }));
      await shot('attention');
      throw Error('unexpected interruption or failure');
    }
    if (reports.length && snap.tasks.every(t=>t.status==='done') && chat.session.status==='idle') {
      reported ??=Date.now();
      if(Date.now()-reported>=2200)return {snap,report:reports[0]};
    }
    await delay(200);
    return false;
  },'未完成单次自动交付',220_000);
  const {report,snap} = completed;
  assert.equal(audit.dom.replies,1);
  audit.reportId = report.id;
  audit.report = report.text;
  audit.runs = snap.tasks.map(t=>({taskId:t.id,session:t.sessionId,runs:t.runs.length,status:t.status}));
  const files = report.personalDelivery.items.flatMap(i=>i.files);
  const file = files.find(f=>f.path==='库存.json');
  assert.ok(file?.version && file.snapshotAvailable);
  assert.ok(snap.tasks.some(t=>t.sessionId===file.sessionId && t.files.some(f=>f.version===file.version)));
  const output = readFileSync(result);
  audit.outputSha256=hash(output);
  audit.version=file.version;
  if(file.sha256)assert.equal(file.sha256,audit.outputSha256);
  assert.deepEqual(JSON.parse(output.toString('utf8').replace(/^\uFEFF/,'')),expected);
  assert.match(report.text,new RegExp('(?:^|[^0-9])'+expected.balance+'(?:$|[^0-9])'));
  assert.equal(readFileSync(source,'utf8'),input);
  assert.deepEqual(readdirSync(folder).sort(),['出入库.json','库存.json'].sort());
  writeFileSync(join(proof,'output.json'),output);
  await shot('delivered');
  audit.board = await board('list');
  assert.equal(audit.board.items.length,1);
  assert.equal(audit.board.items[0].phase,'done');
  audit.lastWindow = await app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];
    return {visible:win.isVisible(),focused:win.isFocused()};
  });
  await client.closeWindow();
  const next = await client.launch();
  await eventually(async()=> (await next.page.evaluate(()=>window.friendPi.snapshot())).assistantId===ownerId,
    '重启助理未恢复');
  await delay(1700);
  audit.afterRestart = await next.page.evaluate(async(owner)=>{
    const chat = await window.friendPi.view(owner);
    return chat.messages.filter(m=>m.role==='assistant'&&!m.emptyFailure).map(m=>m.personalDelivery?.id);
  },ownerId);
  assert.deepEqual(audit.afterRestart,[report.id]);
  audit.passed=true;
} catch(error) {
  audit.error=error.name;
  audit.location=String(error.stack).split('\n').find(line=>line.includes('pi-personal-quiet-live.mjs:'))?.split('mjs:').pop();
  process.exitCode=1;
} finally {
  await client.close();
  audit.elapsedMs=Date.now()-started;
  writeFileSync(join(proof,'result.json'),JSON.stringify(audit,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({passed:audit.passed,elapsedMs:audit.elapsedMs,source:audit.sourceSha256,proof}));
}
