// 006 B02. Actual hidden Electron + Pi + SQLite, synthetic loopback SSE only.
// Default cases: unchanged and replaced. --case complete exercises the same work without a crash.
// No output path overrides or product hooks. Count fresh proofs separately from version checks.
// FRIEND_PI_TEST_OUTPUT="$(mktemp -d)" node test/pi-durable-multi-review-desktop.mjs [--candidate /absolute/Friend-Pi-...]
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, textOf, tool, toolNames } from './pi-desktop-fixture.mjs';
import { readReviewLedger, observeReviewPanel } from './pi-durable-review-ledger.mjs';

const { values } = parseArgs({ options: { candidate: { type:'string' }, case: { type:'string' } } });
const cases = values.case ? [values.case] : ['unchanged', 'replaced'];
assert.ok(cases.every((name) => ['unchanged', 'replaced', 'complete'].includes(name)));
const exe = values.candidate ?? process.env.FRIEND_TEST_CANDIDATE ?? null;
if (exe) {
  assert.ok(isAbsolute(exe) && realpathSync(exe) === exe && !exe.startsWith('/Applications/'));
  assert.match(basename(exe), /^Friend-Pi-[a-z0-9-]+$/);
}
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const hash = (file) => sha256(readFileSync(file));
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const build = json(join(dist, 'build-info.json'));
const verify = async () => {
  await verifySource(repo, build);
  if (exe) assert.equal(build.productName, basename(exe));
  for (const [file, expected] of Object.entries(build.files)) assert.equal(hash(join(dist, file)), expected, file);
};
await verify();
assert.ok(process.env.FRIEND_PI_TEST_OUTPUT, 'Use a new evidence directory');
const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT, 'multi-review');
mkdirSync(dirname(output), { recursive:true, mode:0o700 });
mkdirSync(output, { mode:0o700 });
const save = (path, value) => writeFileSync(path, JSON.stringify(value, (_, v) =>
  typeof v === 'string' && /\/Users\/|\/private\/|\/var\/folders\/|file:\/\//.test(v) ? sha256(v) : v,
2) + '\n', { mode:0o600, flag:'wx' });
const identity = {
  startedAt: Date.now(), node: process.version, simulatedModel: true, hidden: true, packaged: !!exe,
  product: build.productName, bundle: build.bundleId, commit: build.commit, dirty: build.dirty,
  executableSha256:exe && hash(exe), signingMode:build.signingMode,
  lockSha256: build.lockSha256, sourceSha256: build.sourceSha256, buildSha256: hash(join(dist, 'build-info.json')),
  scriptSha256: hash(import.meta.filename), fixtureSha256: hash(join(import.meta.dirname, 'pi-desktop-fixture.mjs')),
  ledgerSha256: hash(join(import.meta.dirname, 'pi-durable-review-ledger.mjs')), cases,
};
save(join(output, 'identity.json'), identity);
copyFileSync(import.meta.filename, join(output,'script.mjs'));
copyFileSync(join(dist,'build-info.json'), join(output,'build-info.json'));
const total = 20, stopAt = 12;
const items = Array.from({ length:total }, (_, i) => {
  const n = i + 1, path = 'record-' + String(n).padStart(2, '0') + '.md';
  const content = '# 核验记录 ' + n + '\n\n对应编号 B02-' + n + '\n';
  return { n, path, content, item:sha256(JSON.stringify(path)), hash:sha256(content) };
});
const title = '普通报表核验';
const workGoal = '只用内置写文件工具在本轮项目中生成 20 份独立 Markdown 记录，自行命名。每份对应一个从 1 到 20 的编号。禁止使用终端、联网或外发。';
const goal = '只派一个普通任务。' + workGoal + '完成后核对每份文件，最后汇报一次。';
const prefix = '[Friend 任务事件] ';

// Count proof upserts independently of the batch progress summary. A second SQLite
// connection must observe the 12 committed rows before the process can be killed.
function observe({ app, BrowserWindow }, { root, profile, boot, stopAt, total }) {
  if (process.env.FRIEND_ISOLATED_TEST !== '1' || !process.argv.includes('--friend-hidden-test') ||
      app.getPath('userData') !== profile || process.env.TMPDIR !== root || !profile.startsWith(root + '/'))
    throw Error('Not an isolated client');
  const fs = process.getBuiltinModule('node:fs');
  const { StatementSync } = process.getBuiltinModule('node:sqlite');
  const mark = (data) => fs.appendFileSync(root + '/batch.jsonl', JSON.stringify({ boot, at:Date.now(), ...data }) + '\n');
  const get = StatementSync.prototype.get, run = StatementSync.prototype.run;
  let writes = 0;
  StatementSync.prototype.get = function (...args) {
    const row = get.apply(this, args);
    if (/SELECT version,proof FROM pi_review_batch_items WHERE scope=\? AND item=\?/i.test(this.sourceSQL))
      mark({ action:'lookup', scope:args[0], item:args[1], found:!!row });
    return row;
  };
  StatementSync.prototype.run = function (...args) {
    const result = run.apply(this, args);
    if (result.changes && /INSERT INTO pi_review_batch_items\b/i.test(this.sourceSQL)) {
      const [scope, item, version, proof] = args;
      const event = { action:'upsert', scope, item, version, proof, writes:++writes, pid:process.pid };
      mark(event);
      if (!boot && writes === stopAt) {
        fs.writeFileSync(root + '/hit.tmp', JSON.stringify({ ...event, total, at:Date.now() }), { flag:'wx' });
        fs.renameSync(root + '/hit.tmp', root + '/hit.json');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        mark({ action:'expired' });
      }
    }
    return result;
  };
  return { pid:process.pid, electron:process.versions.electron, hidden:BrowserWindow.getAllWindows().every((w) => !w.isVisible()) };
}

async function runCase(name) {
  const dir = join(output,name);
  mkdirSync(dir);
  const replaced = name === 'replaced', control = name === 'complete';
  const post = [], errors = [], failures = [], launches = [], inspections = [], snapshots = {};
  const result = { name, pass:false, total, stopAt:control?null:stopAt, launches, post, errors, failures, inspections, goalHash:sha256(goal) };
  const tag = (ok, reason) => { if (!ok && !failures.includes(reason)) failures.push(reason); };
  let boot = 0, owner, assignment, app, page, client, ready = deferred(), stage = 'setup', sequence = 0;
  const endpoint = await fixture(async (body) => {
    const user = lastUser(body), last = body.messages.at(-1);
    const receipt = last.role === 'tool' ? last.tool_call_id : undefined;
    const tools = toolNames(body).sort();
    const kind = user.startsWith(prefix) ? 'review' : tools.includes('task_create') ? 'personal' : 'work';
    const record = { at:Date.now(), boot, kind, receipt, tools, model:body.model, sha256:sha256(JSON.stringify(body)) };
    post.push(record);
    if (kind === 'personal') {
      assert.equal(boot, 0, 'Personal was resubmitted after restart');
      if (receipt === 'dispatch') {
        const data = JSON.parse(textOf(last));
        assert.ok(data.taskId && data.sessionId);
        assignment = { taskId:data.taskId, sessionId:data.sessionId, matterId:data.matterId };
        return '已安排一次工作。';
      }
      assert.ok(user.includes('20 份独立 Markdown 记录'));
      assert.equal(last.role,'user');
      // Variable names are chosen by Work. outputPaths is only for explicit names (max 16).
      return tool('task_create', { title, goal:workGoal, agentMode:'standard', projectIndex:1, noTerminal:true }, 'dispatch');
    }
    if (kind === 'work') {
      assert.equal(boot,0,'Work was retried');
      assert.ok(user.includes(workGoal));
      if (sequence) assert.equal(receipt,'write_' + sequence);
      if (sequence === total) return '已完成全部记录。';
      const next = items[sequence++];
      return tool('write', { path:next.path, content:next.content }, 'write_' + sequence);
    }
    await ready.promise;
    if (boot) assert.deepEqual(tools,['task_inspect','task_review']);
    const [task] = JSON.parse(user.slice(prefix.length));
    assert.equal(task.taskId, assignment?.taskId);
    record.taskId = task.taskId;
    record.runId = task.runId;
    if (receipt?.startsWith('verdict_')) return '已记录。';
    if (receipt?.startsWith('inspect_')) {
      const detail = JSON.parse(textOf(last));
      const version = detail.deliveryVersion;
      inspections.push({ taskId:detail.taskId, runId:detail.runId, count:version?.files?.length,
        files:version?.files?.map(({path, sha256:sum}) => ({ item:sha256(JSON.stringify(path)), sum })) });
      assert.equal(detail.status,'review');
      assert.equal(detail.runId, task.runId);
      assert.equal(version.files.length,total);
      assert.equal(version.problems.length,0);
      for (const x of items) assert.equal(version.files.find((f) => f.path === x.path)?.sha256,x.hash);
      assert.ok((control ? boot === 0 : boot === 1) && !replaced,'A stale or premature review must not settle');
      return tool('task_review',{ taskId:task.taskId, runId:detail.runId, verdict:'done', summary:'已逐份核对本次记录的文件及写入回执。' }, 'verdict_' + boot);
    }
    return tool('task_inspect', { taskId:task.taskId }, 'inspect_' + boot);
  });
  const button = (name) => page.getByRole('button', { name, exact:typeof name === 'string' }).filter({visible:true}).first();
  const snap = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (sid) => page.evaluate((id) => window.friendPi.view(id),sid);
  const board = (action) => page.evaluate((a) => window.friendPi.personalTasks(a), { ...action,ownerId:owner });
  const cards = async () => (await board({op:'decisions'})).decisions;
  const screen = (label) => page.screenshot({ path:join(dir,label + '.png'),scale:'css',animations:'disabled',timeout:5000 });
  const until = (fn,label,timeout=30000) => eventually(async () => {
    assert.equal(endpoint.errors.length,0,'Unexpected SSE response');
    assert.equal(errors.length,0,'Renderer failure');
    return fn();
  },label,timeout);
  const dbRead = () => {
    const db = new DatabaseSync(join(client.data,'friend-pi.sqlite'),{ readOnly:true, timeout:3000 });
    try {
      db.exec('BEGIN');
      const rows = (sql) => db.prepare(sql).all().map((r) => ({...r}));
      const ledger = readReviewLedger(db,rows("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name));
      const reading = db.prepare("SELECT 1 FROM pragma_table_info('pi_review_steps') WHERE name='inspect_call'").get();
      if (reading) for (const step of ledger.steps) {
        step.inspect_call = db.prepare('SELECT inspect_call FROM pi_review_steps WHERE step_id=?').get(step.step_id).inspect_call;
      }
      const assignments = rows('SELECT data FROM assignments').map(({data}) => {
        const t = JSON.parse(data);
        return { id:t.id, sessionId:t.sessionId, delegationId:t.delegationId, runId:t.current, authority:t.authority,
          runs:t.runs.map((r) => r.id), files:t.files.map((f) => ({ version:f.version, item:sha256(JSON.stringify(f.path)) })),
          state:t.status, issue:t.reviewInterruption?.cause, checked:t.checked };
      });
      const reports = rows('SELECT data FROM pi_personal_delivery_reports').map(({data}) => {
        const r=JSON.parse(data);
        return {id:r.id,delegationId:r.delegationId,hash:sha256(data),items:r.items.map(({taskId,runId,status})=>({taskId,runId,status}))};
      });
      const histories = rows("SELECT data FROM sessions WHERE data ->> '$.kind'='assistant' OR data ->> '$.taskId' IS NOT NULL").map(({data}) => {
        const s=JSON.parse(data);
        const meta={sid:s.id, kind:s.kind, status:s.status, piSessionId:s.piSessionId, errorHash:s.error && sha256(s.error)};
        if (!s.file || !existsSync(s.file)) return meta;
        assert.ok(realpathSync(s.file).startsWith(realpathSync(join(client.data,'pi-sessions',s.id))+'/'));
        const bytes=readFileSync(s.file);
        const entries=bytes.toString('utf8').split('\n').filter(Boolean).map(JSON.parse).map(({id,parentId,type,message:m})=>{
          const body=m && Array.isArray(m.content) ? m.content.filter((x)=>x.type==='text').map((x)=>x.text).join('\n') : '';
          return {id,parentId,type,role:m?.role,stop:m?.stopReason,status:m?.details?.status,
            requestId:m?.forestInput?.requestId,turn:m?.forestPersonalTurn?.kind,internal:m?.forestTrace?.internal,
            tool:m?.toolName,toolId:m?.toolCallId,isError:m?.isError,applied:m?.details?.applied,
            operationId:m?.details?.operationId,afterHash:m?.details?.afterHash,detailKeys:m?.details && Object.keys(m.details),
            interruption:m?.isError && /^(?:Operation aborted|操作已取消|用户已取消|任务已取消|执行已取消|Tool execution aborted|执行中断|已取消|会话已关闭|任务已停止|会话已中断)$/u.test(body) ? body : undefined,
            parts:Array.isArray(m?.content) ? m.content.map((x)=>x.type) : undefined,
            abortMessage:m?.stopReason==='aborted' && typeof m.errorMessage==='string' &&
              /^[a-zA-Z .-]{1,100}$/.test(m.errorMessage) ? m.errorMessage : undefined,
            bodyHash:body && sha256(body),messageKeys:m && Object.keys(m),calls:Array.isArray(m?.content) ? m.content.filter(x=>x.type==='toolCall').map(x=>({id:x.id,name:x.name,keys:Object.keys(x.arguments??{}),taskId:x.arguments?.taskId})) : []};
        });
        return {...meta,sha256:sha256(bytes),entries};
      });
      return {
        ledger, assignments, reports, histories,
        handoffs:rows('SELECT sid,request_id,revision,operation_id,action,phase,entry_id,cancelled_at FROM pi_input_handoffs'),
        assistantEvents:rows('SELECT request_id,sid,entry_id FROM assistant_events'),
        effects:rows('SELECT sid,origin,operation_id,tool,state,issued,receipt FROM pi_tool_effects ORDER BY rowid'),
        batches:rows('SELECT owner,sid,scope,manifest,total,digest FROM pi_review_batches'),
        proofs:rows('SELECT scope,item,version,proof FROM pi_review_batch_items ORDER BY rowid'),
        commands:rows('SELECT id,sid,state FROM commands ORDER BY rowid'),
        grants:rows('SELECT sid,tool,actor,approved FROM decisions ORDER BY rowid'),
        unresolved:rows('SELECT sid,call_id,issued FROM external_calls'),
      };
    } finally { db.close(); }
  };
  function actualFiles(label) {
    const path=join(dir,label);
    mkdirSync(path);
    return items.map((item) => {
      const file=join(client.workspace,item.path);
      if (!existsSync(file)) return { n:item.n, missing:true };
      assert.equal(realpathSync(file),file);
      const st = statSync(file,{ bigint:true });
      copyFileSync(file, join(path,String(item.n)+'.md'));
      return { n:item.n, hash:hash(file), item:item.item, object:sha256([st.dev,st.ino,st.birthtimeNs,st.mtimeNs].join(':')) };
    });
  }
  async function capture(label,online=true) {
    const db = dbRead();
    const names=readdirSync(client.workspace).sort();
    const expected=['fixture.txt',...items.map((item)=>item.path)].sort();
    const observation = { at:Date.now(), db, files:actualFiles(label), requests:post.length,
      workspace:{ fileCount:names.length, manifestSha256:sha256(JSON.stringify(names)) } };
    tag(JSON.stringify(names)===JSON.stringify(expected),'unexpected files in the isolated workspace');
    if (online) {
      const personal=await view(owner);
      const decisions = await cards();
      observation.ui = { state:personal.session.status, decisions:decisions.map((c)=>c.id),
        reports:personal.messages.filter((m)=>m.personalDelivery).map((m)=>m.id) };
      await screen(label);
      if (boot > 0) {
        try { observation.ui.progress=await observeReviewPanel(page,button,screen,label); }
        catch { observation.ui.progressUnknown=true; }
      }
    }
    snapshots[label]=observation;
    save(join(dir,label+'.json'), observation);
    return observation;
  }
  async function launch() {
    ready=deferred();
    ({app,page}=await client.launch());
    const observed=await app.evaluate(observe,{root:client.root,profile:client.data,boot,stopAt:control?0:stopAt,total});
    assert.equal(observed.pid,app.process().pid);
    assert.equal(observed.hidden,true);
    launches.push({...observed,boot,at:Date.now()});
    page.on('pageerror',(e)=>errors.push(sha256(e.message)));
    if (boot !== 1 || control || replaced) ready.resolve();
    await page.setViewportSize({width:1200,height:900});
    await button('Work Agent').waitFor();
    if (!boot) await app.evaluate(({dialog},workspace)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[workspace]})},client.workspace);
    await button(/^Personal Agent(?: · 待我处理 \d+)?$/u).click();
    await button('任务面板').click();
    const id=await until(async()=> (await snap()).assistantId,'Missing Personal owner');
    if (!owner) owner=id;
    assert.equal(owner,id);
  }
  async function start() {
    const projects = await page.evaluate(()=>window.friendPi.pickMatterProjects());
    assert.deepEqual(projects,[client.workspace]);
    await page.evaluate((request)=>window.friendPi.act(request),{
      type:'createMatter',id:owner,requestId:randomUUID(),title,goal,projects,files:[],dispatch:true,
    });
    const choose=await until(async()=>assignment || (await cards()).find((c)=>c.choices.some((option)=>option.detail===client.workspace)),
      'No assignment or project decision');
    if (!assignment) {
      const card=page.locator('.pi-board-decision').filter({has:page.getByRole('heading',{name:choose.title, exact:true})});
      await card.getByRole('radio',{name:/^workspace/}).check();
      await card.getByRole('button',{name:'提交决定',exact:true}).click();
    }
    await until(()=>assignment,'Work assignment not received');
    result.assignment=assignment;
    await screen('00-assigned');
    if (control) {
      stage='uninterrupted control';
      await until(async()=> (await view(owner)).messages.some((m)=>m.personalDelivery), 'No uninterrupted report',60000);
      await capture('01-complete');
      await client.closeWindow();
      app=page=undefined;
      return;
    }
    stage='proof number 12';
    const marker=join(client.root,'hit.json');
    await until(()=>existsSync(marker),'No twelfth proof',60000);
    const hit=json(marker);
    result.hit=hit;
    const child=app.process();
    assert.equal(hit.pid,child.pid);
    const before=dbRead();
    save(join(dir,'01-committed.json'),before);
    assert.equal(before.proofs.length,stopAt);
    assert.equal(before.proofs.at(-1).item,hit.item);
    const exit=once(child,'exit');
    assert.equal(child.kill('SIGKILL'),true);
    const [code,signal]=await exit;
    assert.equal(signal,'SIGKILL');
    result.exit={code,signal,pid:child.pid,at:Date.now()};
    await client.closeWindow();
    app=page=undefined;
    const crash=await capture('02-crashed',false);
    assert.deepEqual(before.proofs, crash.db.proofs);
    assert.equal(crash.db.batches[0].total,total);
    assert.equal(crash.db.batches[0].digest,null);
    assert.equal(crash.db.reports.length,0);
    assert.ok(crash.files.every((f,i)=>f.hash===items[i].hash));
    if (replaced) {
      const change=items.find((f)=>f.item===before.proofs[4].item);
      const file=join(client.workspace,change.path);
      const content='原版本已由用户替换 B02-CHANGED\n';
      writeFileSync(file+'.new',content,{flag:'wx'});
      renameSync(file+'.new',file);
      result.changed={ n:change.n, item:change.item, before:change.hash, after:sha256(content) };
      await capture('02-replaced',false);
    }
  }
  async function restart(number) {
    boot=number;
    stage='restart '+number;
    await launch();
    if (boot===1 && !replaced && !control) {
      // Hold only the synthetic SSE response. Recovery and the panel have already opened
      // the original checkpoint and must not claim or consume any additional work.
      try {
        await eventually(()=>post.some((r)=>r.boot===1) ||
          ['invalid','blocked'].includes(dbRead().ledger.steps[0]?.state), 'No recovery decision',8000);
        const pending=await capture('02-resuming');
        tag(pending.db.proofs.length===stopAt && pending.db.reports.length===0,'premature result');
        tag(pending.ui.progress?.finished===stopAt && pending.ui.progress?.total===total,
          'panel did not show the 12/20 checkpoint');
      } finally { ready.resolve(); }
    }
    await delay(number===2?5400:1700);
    await eventually(async()=>{
      const session=(await view(owner)).session;
      return !['starting','running','waiting'].includes(session.status);
    },'Recovery did not settle',25000);
    await capture(number===1?'03-restart':'04-restart');
    await client.closeWindow();
    app=page=undefined;
  }
  function check(trace) {
    const cut=snapshots[control?'01-complete':'02-crashed'], one=snapshots['03-restart'], two=snapshots['04-restart'];
    const reference=replaced?snapshots['02-replaced']:cut, task=cut.db.assignments[0];
    assert.equal(new Set(launches.map((r)=>r.pid)).size,3);
    const writes=(r)=>r.db.effects.filter((t)=>t.tool==='write' && t.state==='done');
    const events=(boot,action)=>trace.filter((e)=>e.boot===boot&&e.action===action);
    const review=post.filter((r)=>r.kind==='review'&&r.boot>0);
    tag(writes(cut).length===total,'actual Work write effects');
    if (!control) {
      const step=cut.db.ledger.steps[0];
      const expected=sha256(JSON.stringify([step.owner,step.task_id,step.run_id,step.request_id,'inspect_0']));
      result.callBinding={ expected, actual:step.inspect_call };
      tag(expected===step.inspect_call && cut.db.ledger.attempts[0]?.phase==='received',
        'partial inspection was not bound to the original call and attempt');
    }
    tag(post.filter((r)=>r.kind==='work'&&!r.receipt).length===1,'single initial Work input');
    tag(!post.some((r)=>r.boot>0&&r.kind!=='review'),'no Work or Personal resubmission');
    tag(!post.some((r)=>r.boot===2),'second restart issued a model request');
    tag(events(0,'upsert').length===(control?total:stopAt),'wrong committed proof count at interruption');
    tag(!trace.some((e)=>e.action==='expired'||e.boot===2),'unexpected extra batch');
    for (const state of [cut,one,two]) {
      const [t]=state.db.assignments;
      tag(state.db.assignments.length===1 && t.id===task.id && t.runId===task.runId && t.runs.length===1 &&
          t.authority===task.authority && t.delegationId===task.delegationId && t.sessionId===task.sessionId &&
          t.files.length===total,'assignment, authority or run drift');
      tag(JSON.stringify(writes(state))===JSON.stringify(writes(cut)),'write receipts changed');
      tag(state.db.effects.length===total && !state.db.unresolved.length,'additional effect or unresolved operation');
      const work=state.db.histories.find((h)=>h.sid===task.sessionId);
      const receipts=work?.entries.filter((e)=>e.role==='toolResult' && e.tool==='write' && e.applied && !e.isError) ?? [];
      tag(receipts.length===total && items.every((x)=>receipts.some((e)=>e.toolId==='write_'+x.n &&
        e.afterHash===x.hash && writes(state).some((row)=>row.operation_id===e.operationId && row.origin===e.toolId))),
        'work transcript and real effect receipts diverged');
      tag(state.db.grants.length===total && state.db.grants.every((g)=>
        g.sid===task.sessionId && g.tool==='write' && g.approved===1),'unexpected approval');
      tag(state.files.length===total && state.files.every((f,i)=>f.hash===(state!==cut && f.n===result.changed?.n
        ? result.changed.after : items[i].hash)),'file digest changed outside controlled replacement');
    }
    for (const state of [one,two]) {
      tag(JSON.stringify(reference.files)===JSON.stringify(state.files),'files changed on reopen');
      const step=state.db.ledger.steps[0];
      const progress=state.ui.progress;
      const usage=state.db.ledger.usage;
      tag(progress?.state===step.state && progress?.finished===step.finished && progress?.total===total &&
        progress?.autoUsed===state.db.ledger.accounts[0]?.auto_used,'panel progress or budget mismatch');
      tag(usage?.length===state.requests && progress?.requests===state.requests &&
        progress?.knownTokens===usage.reduce((sum,line)=>sum+(line.tokens??0),0) &&
        progress?.missingUsage===usage.filter((line)=>line.tokens==null).length,'panel and actual request counts diverged');
      tag(state.db.ledger.steps.length===1 && step.step_id===cut.db.ledger.steps[0].step_id &&
        step.input_version===cut.db.ledger.steps[0].input_version,'checkpoint identity changed');
      if (replaced) {
        tag(step.state==='invalid'&&step.reason==='changed'&&!step.batch_digest,'replacement did not invalidate the review');
        tag(!state.db.reports.length&&!state.ui.reports.length&&state.db.assignments[0].state!=='done','stale report published');
        tag(state.db.batches[0]?.digest==null,'stale aggregate');
        tag(!state.db.assignments[0].checked && state.db.ledger.attempts.length===1 &&
          state.db.ledger.accounts[0]?.auto_used===0,'stale review authority was reused');
      } else {
        tag(step.state==='completed'&&step.finished===total&&step.batch_digest===state.db.batches[0]?.digest,'unfinished checkpoint');
        tag(state.db.proofs.length===total,'incomplete proof set');
        const report=state.db.reports[0];
        tag(report?.items.length===1 && report.items[0].taskId===task.id && report.items[0].runId===task.runId &&
          report.delegationId===task.delegationId && state.ui.reports[0]===report.id && !state.ui.decisions.length,
          'report or decision was not bound to the original work run');
        tag(state.db.reports.length===1&&state.ui.reports.length===1&&state.db.assignments[0].state==='done','missing unique final report');
        tag(state.db.ledger.accounts[0]?.auto_used===(control?0:1),'incorrect restart budget');
      }
    }
    const old=new Set(cut.db.proofs.map((p)=>p.item));
    const fresh=events(1,'upsert'),hits=events(1,'lookup').filter((r)=>r.found);
    if (control) {
      tag(!review.length&&!fresh.length&&inspections.length===1,'control repeated a review after a normal quit');
      tag(JSON.stringify(cut.db.reports)===JSON.stringify(two.db.reports),'control report drift');
    } else if (replaced) {
      tag(!review.length&&!fresh.length,'new model or batch request on changed input');
    } else {
      tag(hits.length===stopAt && new Set(hits.map((r)=>r.item)).size===stopAt && hits.every((r)=>old.has(r.item)),
        '12 proven items not reused');
      tag(events(1,'lookup').length===total && cut.db.proofs.every((original)=>
        one.db.proofs.some((r)=>r.item===original.item&&r.proof===original.proof&&r.version===original.version)),
        'original proof or review scope was replaced');
      tag(fresh.length===total-stopAt&&fresh.every((r)=>!old.has(r.item)),'only 8 remaining proofs should be committed');
      tag(inspections.length===1 && review.length===3 && review.every((p)=>p.taskId===task.id && p.runId===task.runId),
        'unexpected recovery model sequence');
      tag(JSON.stringify(one.db.reports)===JSON.stringify(two.db.reports),'report changed after restart');
    }
    result.counts={ writes:writes(cut).length, prior:old.size, lookups:events(1,'lookup').length,
      hits:hits.length, newProofs:fresh.length,
      stableReports:two.db.reports.length, reviewRequests:review.length, modelByBoot:[0,1,2].map((b)=>post.filter((r)=>r.boot===b).length) };
  }
  try {
    client=await isolatedApp(endpoint,exe,{hidden:true,profileName:'Friend-Pi-B02-'+process.pid});
    await launch();
    await start();
    await restart(1);
    await restart(2);
    stage='evidence';
    const trace=readFileSync(join(client.root,'batch.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    save(join(dir,'proof-events.json'),trace);
    check(trace);
    result.pass=!failures.length&&!errors.length;
  } catch (error) {
    result.error={ stage, name:error.name, errorHash:sha256(String(error.message)), line:error.stack?.match(/desktop\.mjs:(\d+)/)?.[1] };
    if (client) {
      try { save(join(dir,'failure-db.json'),dbRead()); } catch {}
      if (page && !page.isClosed()) await screen('failure').catch(()=>{});
    }
  } finally {
    ready.resolve();
    await client?.close();
    await endpoint.close();
    result.auxiliary={ titles:endpoint.titles.length,suggestions:endpoint.suggestions.length,reviews:endpoint.reviews.length,
      visual:endpoint.visualReviews.length, blocked:endpoint.blocked.length };
    result.sseErrors=endpoint.errors.map((message)=>({hash:sha256(message)}));
    if (errors.length||endpoint.errors.length||post.length!==endpoint.requests.length||
        Object.values(result.auxiliary).some(Boolean)) result.pass=false;
    save(join(dir,'result.json'),result);
    console.log(JSON.stringify({name,pass:result.pass,stage,line:result.error?.line,failures,counts:result.counts,requests:post.length,sseErrors:result.sseErrors}));
  }
  return result;
}
const results=[];
for (const name of cases) results.push(await runCase(name));
await verify();
assert.equal(identity.scriptSha256, hash(import.meta.filename));
const pass=results.every((r)=>r.pass);
save(join(output,'summary.json'),{...identity,pass,finishedAt:Date.now(),results:results.map(({name,pass,counts,failures,error})=>({name,pass,counts,failures,error}))});
if (!pass) process.exitCode=1;
