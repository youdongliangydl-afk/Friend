import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { databaseFile } from '../src/pi/profile-location';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { StoredSession } from '../src/pi/catalog';
import type { Action, Message } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';
import { deliveryEditText, type DeliveryEdit } from '../src/pi/delivery-change';
import { DeliveryWorkflow } from '../src/pi/delivery-workflow';
import type { Assignment } from '../src/pi/manager';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import { LocalReviewStore } from '../src/pi/local-review-store';
import { localFileAssignment, locateProjectInputs, namedDocumentEdit, requestedSourceFiles, unavailableSources } from '../src/pi/project-inputs';
import { orderedHandoff } from '../src/pi/project-dependencies';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { archiveDeliveryVersion, captureDeliveryVersion, restoredHandoffMatches, integratedDocuments, previewArchivedDelivery, readArchivedDelivery, recordDeliveryCheck } from '../src/pi/delivery-evidence';
import { createPiTools } from '../src/pi/tools';
import { readCoverage } from '../src/pi/read-evidence';
import { traceDeliveryNumber } from '../src/pi/delivery-source';

type Send = Extract<Action, { type: 'send' }>;
type Input = Extract<ToWorker, { type: 'send' }>;
type Created = { taskId: string; sessionId: string; verification: { taskId: string; sessionId: string } };

function assertPair(result:unknown):asserts result is Created {
  const handle=(item:unknown)=>!!item && typeof item==='object' &&
    'taskId' in item && typeof item.taskId==='string' && 'sessionId' in item && typeof item.sessionId==='string';
  assert.ok(result && typeof result==='object' && handle(result) &&
    'verification' in result && handle(result.verification),'A paired delivery is required');
}

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-r1-audit-')));
  const workspace = join(base, '报表助手');
  mkdirSync(workspace);
  const host = new PiHost(join(base, 'profile'), '', {
    get: () => ({
      profiles: [{ id: 'fixture', active: true, locked: false, model: 'fixture', baseUrl: '' }],
      defaultMode: 'steer',
      permission: 'ask',
      webConfigured: false,
      webProvider: 'duckduckgo',
    }),
    model: () => { throw Error('Unexpected model call'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  const manager = coordinator.manager;
  const workflow = Reflect.get(manager, 'workflow') as DeliveryWorkflow;
  const records = Reflect.get(manager, 'records') as Map<string, Assignment>;
  const owner = host.catalog.get(manager.ensure());
  owner.delegationRoot = workspace;
  host.catalog.save(owner);
  manager.setProjectAccess({ candidates: () => [workspace], permitted: (id, path) => id === owner.id && path === workspace });
  function createRunner(session: StoredSession) {
    const outgoing: ToWorker[] = [];
    return {
      ready: true,
      outgoing,
      messages: [] as Message[],
      pending: new Map(),
      callbacks: new Map(),
      questionTimers: new Map(),
      remotes: new Map(),
      tools: [] as string[],
      revision: 0,
      protectedProject: session.workspace,
      child: {
        exitCode: 0, signalCode: null, connected: true,
        once() {}, on() {}, off() {}, kill() {}, send(message: ToWorker) { outgoing.push(message); },
      },
    };
  }
  const runners = new Map<string, ReturnType<typeof createRunner>>();
  function runner(id: string) {
    if (!runners.has(id)) runners.set(id, createRunner(host.catalog.get(id)));
    return runners.get(id)!;
  }
  Reflect.set(host, 'live', runners);
  Reflect.set(host, 'open', (session: StoredSession) => runner(session.id));
  function receive(id: string, event: FromWorker) {
    Reflect.get(host, 'receive').call(host, host.catalog.get(id), runner(id), event);
  }
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    coordinator.close();
    await host.close();
  };
  t.after(async () => {
    await close();
    rmSync(base, { recursive: true, force: true });
  });
  const signal = new AbortController().signal;
  const call = (op: string, args: Record<string, unknown>) => manager.call(owner, op, args, signal);
  function send(id: string, text: string, mode: Send['mode'] = 'steer') {
    const requestId = randomUUID();
    manager.input({ type: 'send', id, text, requestId, mode });
    return requestId;
  }
  function input(id: string, requestId?: string) {
    const found = runner(id).outgoing.findLast((message) =>
      message.type === 'send' && (!requestId || requestId === message.id),
    ) as Input | undefined;
    assert.ok(found);
    return found;
  }
  function consume(id: string, requestId?: string) {
    const cmd = input(id, requestId);
    const entryId = randomUUID();
    receive(id, {
      type: 'message', message: {
        id: entryId, entryId, role: 'user', text: cmd.text.slice(0,cmd.materialIndex?.length), at: Date.now(), taskOrigin: cmd.taskOrigin,
        ...(cmd.taskReference && {taskReference:cmd.taskReference}),
        ...(cmd.materialIndex && {materials:cmd.materialIndex.files.map(({name,start,size})=>
          ({name,text:cmd.text.slice(start,start+size)}))}),
        ...(cmd.personalTurn && { personalTurn: { requestId: cmd.id, kind: cmd.personalTurn } }),
      },
    });
    receive(id, { type: 'ack', id: cmd.id, entryId, status: 'consumed' });
    return { ...cmd, entryId };
  }
  function finish(id: string, text = '已结束') {
    const entryId = randomUUID();
    receive(id, {
      type: 'message', message: { id: entryId, entryId, role: 'assistant', text, at: Date.now(), finalAnswer: true },
    });
    receive(id, { type: 'settled', aborted: false });
  }
  const request = () => send(owner.id, '给报表助手加 PDF 和 Excel 导出，做好告诉我');
  const create = (deliverables = ['PDF', 'Excel']) => call('task_create', {
    title: '报表导出', goal: '实现报表导出', deliverables,
  }).then((result) => {
    assertPair(result);
    return result;
  });
  async function paired(text?: string, deliverables?: string[]) {
    const requestId = text ? send(owner.id, text) : request();
    consume(owner.id, requestId);
    const selected = await create(deliverables);
    finish(owner.id);
    consume(selected.sessionId);
    consume(selected.verification.sessionId);
    const builder = records.get(selected.taskId)!;
    const checker = records.get(selected.verification.taskId)!;
    return { builder, checker, requestId };
  }
  function tool(task: Assignment, args: Record<string, unknown>) {
    return manager.deliveryProgress(host.catalog.get(task.sessionId), args, signal);
  }
  function adopt(task: Assignment, items = ['PDF', 'Excel'], version = 1) {
    tool(task, { op: 'adopt', version, items, plan: '验证当前版本的实际成果' });
  }
  function addTool(task: Assignment, detail: Partial<Message>) {
    const message = {
      id: randomUUID(), callId: randomUUID(), role: 'tool' as const, at: Date.now(), text: '', ...detail,
    };
    receive(task.sessionId, { type: 'message', message });
  }
  function artifact(task: Assignment, path: string, bytes: string | Buffer) {
    writeFileSync(join(task.workspace, path), bytes);
    addTool(task, {
      tool: 'write', file: path, applied: true, afterHash: createHash('sha256').update(bytes).digest('hex'),
      ...(typeof bytes === 'string' && { after: bytes }),
    });
  }
  const inspect = (task: Assignment) => call('task_inspect', { taskId: task.id });
  const approve = (task: Assignment) =>
    call('task_review', { taskId: task.id, runId: task.current, verdict: 'done', summary: '已核对' });
  async function reject(task: Assignment, summary: string) {
    await inspect(task);
    return call('task_review', { taskId: task.id, runId: task.current, verdict: 'failed', summary });
  }
  function reviewWake() {
    Reflect.get(manager, 'dispatchEvents').call(manager);
    consume(owner.id);
  }
  function reports() {
    return host.view(owner.id).messages.filter((message) => message.personalDelivery);
  }
  async function ordinaryPair() {
    const requestId = send(owner.id, '更新文档和生成回归报告');
    consume(owner.id, requestId);
    const create = async (title: string) => {
      const created = await call('task_create', { title, topic: '文档回归', goal: title });
      assert.ok('taskId' in created && typeof created.taskId === 'string');
      return records.get(created.taskId)!;
    };
    const docs = await create('更新文档');
    const check = await create('编写回归报告');
    finish(owner.id);
    consume(docs.sessionId);
    consume(check.sessionId);
    return { docs, check };
  }
  return { base, workspace, call, close, host, manager, owner, workflow, records, request, create, paired, adopt, tool, input, send, consume, finish,
    coordinatorSnapshot: () => coordinator.snapshot(),
    receive, runner, addTool, artifact, inspect, approve, reject, reports, reviewWake, ordinaryPair };
}

test('a paired Work policy denial identifies the missing adoption without impersonating user refusal', async t=>{
  const f=fixture(t);
  const {builder}=await f.paired();
  const id=builder.sessionId, runner=f.runner(id);
  runner.tools.push('delivery_progress');
  const approval=()=>{
    const token=randomUUID();
    f.receive(id,{type:'request',request:{id:token,kind:'approval',risk:'execute',title:'运行检查',
      tool:'run_shell',detail:'node --test',revision:runner.revision}});
    const response=runner.outgoing.findLast(m=>m.type==='answer'&&m.id===token);
    assert.ok(response?.type==='answer');
    return response;
  };
  const denial=approval();
  assert.equal(denial.value,false);
  assert.equal(denial.outcome,'rejected');
  assert.match(denial.error??'',/delivery_progress.*adopt/);
  assert.doesNotMatch(denial.error??'',/用户拒绝/);
  assert.equal(f.host.pending(id).length,0);
  assert.match(f.tool(builder,{op:'status'}).next??'',/op=adopt/);
  assert.equal(f.workflow.canAct(builder,'execute','run_shell'),false);
  f.adopt(builder);
  assert.equal(approval().value,true);
  assert.equal(f.host.pending(id).length,0);
});

const weekly='请在报表助手项目里把 本周订单.csv 里的所有订单金额按天汇总写到 本周汇总.md。只按这个文件，不要猜。';
const byDefault = '把 本周订单.csv 里的所有订单金额按天汇总写到 本周汇总.md。';
const weeklyArgs = {title:'订单核算',goal:byDefault,outputPaths:['本周汇总.md']};

test('ambiguous output punctuation is rejected before launch, then an explicit path is used as supplied',async t=>{
  const f=fixture(t);
  const instruction='帮我在报表助手选两场会，把选择结果和价格写进《日程.md》，安排好告诉我。';
  const request=f.send(f.owner.id,instruction);
  f.consume(f.owner.id,request);
  await assert.rejects(f.call('task_create',{title:'选择会议',goal:instruction,outputPaths:['《日程.md》']}), /外层标点/);
  assert.equal(f.records.size,0);
  const result=await f.call('task_create',{title:'选择会议',goal:instruction,outputPaths:['日程.md']});
  assert.ok('taskId' in result && typeof result.taskId==='string');
  const task=f.records.get(result.taskId)!;
  assert.deepEqual(task.runOutputPaths,['日程.md']);
  assert.ok(f.input(task.sessionId).context?.includes('日程.md'));
});

test('a project chat-only delegation fences direct edits and shell publication until a real new Work instruction',async t=>{
  const f=fixture(t);
  const prompt='请在报表助手核对章节点，被删的列名字，回在这儿。';
  const request=f.send(f.owner.id,prompt);
  f.consume(f.owner.id,request);
  await assert.rejects(f.call('task_create',{title:'核对',goal:'把核对结果写到新文件。',outputPaths:['额外输出.md']}),/只要求对话答复/);
  assert.equal(f.records.size,0);
  const result=await f.call('task_create',{title:'核对',goal:'核对后返回结果。'});
  assert.ok('taskId' in result && typeof result.taskId==='string');
  const task=f.records.get(result.taskId)!,s=f.host.catalog.get(task.sessionId);
  f.finish(f.owner.id);
  f.consume(s.id);
  assert.equal(task.replyOnly,true);
  assert.equal(task.runOutputPaths,undefined);
  const edit={id:'request',kind:'approval' as const,title:'编辑',detail:'write',risk:'write' as const,tool:'write'};
  assert.equal(f.manager.authorize(s,edit),false);
  assert.equal(f.manager.canPublishProject(s,true,['extra.txt']),false);
  assert.equal(f.manager.canPublishProject(s,false),true);
  const follow=f.send(s.id,'现在把结果写到《结果.md》。');
  assert.equal(task.replyOnly,true);
  f.consume(s.id,follow);
  assert.equal(task.replyOnly,undefined);
  assert.equal(f.manager.canPublishProject(s,true,['结果.md']),true);
});

async function priorReadRevision(t: TestContext, scenario: 'complete' | 'partial' | 'reread' | 'history' | 'unmentioned') {
  const f = fixture(t);
  f.manager.setDecisionService(new PersonalDecisionService(id => id === f.owner.id));
  const path = '霁川物料.csv';
  const original = '品名,金额\n雨布,61\n绳索,26\n';
  writeFileSync(join(f.workspace, path), original);
  const goal = scenario === 'history' ? '请在报表助手中用 read 读全霁川物料.csv，分两轮核对，不创建文件，中间无需询问我。' :
    scenario === 'unmentioned' ? '请在报表助手中汇总物料，直接回复结果。' :
      '请在报表助手中读取《霁川物料.csv》，列明两项金额和合计，直接回复结果。';
  const request = f.send(f.owner.id, goal);
  f.consume(f.owner.id, request);
  const created = await f.call('task_create', { title: '核对霁川物料', goal });
  assert.ok('taskId' in created && typeof created.taskId === 'string');
  const task = f.records.get(created.taskId)!;
  const { sessionId, matterId, current: firstRun } = task;
  assert.ok(firstRun && matterId && task.personalDelivery && task.projectParticipation?.ownerId === f.owner.id);
  assert.equal(task.workspace, f.workspace);
  if (scenario==='history' || scenario==='unmentioned') assert.equal(task.sourceFiles, undefined);
  else assert.deepEqual(task.sourceFiles, [path]);
  f.finish(f.owner.id);
  f.consume(sessionId);
  const reader = createPiTools({ workspace: f.workspace, readOnly: true, allowedTools: ['read'],
    authorize: async () => assert.fail('ordinary authorized read should not ask') }).find(tool => tool.name === 'read')!;
  const read = async (limit?: number) => {
    const id = randomUUID(), callId = randomUUID();
    const result = await reader.execute(callId, { path, ...(limit && { maxChars: limit }) },
      undefined, undefined, undefined as never);
    const text = result.content[0];
    assert.ok(!result.isError && text.type === 'text');
    const data = JSON.parse(text.text);
    assert.equal(data.sha256, createHash('sha256').update(original).digest('hex'));
    assert.equal(data.content, original.slice(0, limit));
    const details = result.details as { file: string; hash: string; status: string };
    assert.equal(details.status, 'ok');
    f.addTool(task, { id, entryId: id, callId, tool: 'read', outcome: details.status,
      file: details.file, hash: details.hash, text: text.text, truncated: data.truncated });
    return id;
  };
  const firstRead = await read(scenario === 'partial' ? 12 : undefined);
  f.finish(sessionId, '雨布 61。');
  f.reviewWake();
  await f.inspect(task);
  await f.call('task_continue', { taskId: task.id, text: '请补齐另一项明细和合计。' });
  f.finish(f.owner.id);
  assert.equal(f.reports().length, 0);
  assert.equal(task.runs.length, 2);
  assert.equal(task.runs[1].status, 'revised');
  assert.equal(task.runs[1].id, firstRun);
  assert.equal(task.runs[0].revisionOf, firstRun);
  assert.ok(task.runs.every(run => run.delegationId === request && run.sessionId === sessionId));
  assert.notEqual(task.current, firstRun);
  f.consume(sessionId);
  const secondRead = scenario === 'reread' ? await read() : undefined;
  f.finish(sessionId, '雨布 61，绳索 26，共计 87。');
  f.reviewWake();
  const inspect = await f.inspect(task) as { messages?: { tool?: string; version: string }[] };
  assert.deepEqual(inspect.messages?.filter(m => m.tool === 'read').map(m => m.version),
    secondRead ? [secondRead] : [], 'previous read must not appear as current review evidence');
  await f.approve(task);
  f.finish(f.owner.id);
  assert.equal(task.status, 'done');
  assert.equal(f.reports().length, 1);
  const report = f.reports()[0].personalDelivery!;
  const [item] = report.items;
  assert.equal(report.delegationId, request);
  assert.equal(item.matterId, matterId);
  assert.equal(item.runId, task.current);
  assert.equal(item.sessionId, sessionId);
  assert.equal(item.body?.text, '雨布 61，绳索 26，共计 87。');
  const work = f.host.view(sessionId).messages;
  assert.deepEqual(work.filter(m => m.tool === 'read').map(m => m.id),
    secondRead ? [firstRead, secondRead] : [firstRead]);
  assert.deepEqual(readCoverage(work, item.body.messageId, [path])?.complete, secondRead ? [path] : []);
  const ref = { reportId: report.id, taskId: task.id, runId: item.runId };
  const view = await f.manager.deliveryView(ref);
  t.diagnostic(JSON.stringify({ scenario, request, matterId, sessionId, firstRun, finalRun: item.runId,
    firstRead, secondRead, reports: f.reports().length, sources: item.inputSources?.length, documents: view.documents.length }));
  return { ...f, path, item, task, firstRun, firstRead, secondRead, ref, view };
}

test('prior read revision retains the complete named source for browsing only, under the current grant', async t => {
  const f = await priorReadRevision(t, 'complete');
  assert.equal(f.view.documents.length, 1, 'missing earlier Work source on the revised delivery');
  const [doc] = f.view.documents;
  const pin = f.item.inputSources![0];
  assert.equal(pin.path, f.path);
  assert.deepEqual(pin.entries, [f.firstRead]);
  assert.ok('previousRead' in pin && pin.previousRead);
  assert.equal(pin.previousRead.runId, f.firstRun);
  assert.ok(pin.previousRead.grant);
  assert.equal(doc.version, pin.version);
  assert.equal(doc.role, 'source');
  assert.equal(doc.complete, false);
  assert.ok('earlier' in doc && doc.earlier === true);
  assert.match(doc.reason ?? '', /前轮读取/);
  assert.deepEqual(doc.rows.map(row => row.cells), [['品名', '金额'], ['雨布', '61'], ['绳索', '26']]);
  assert.deepEqual(traceDeliveryNumber('87', f.view.documents).checks, []);
  writeFileSync(join(f.workspace, f.path), '品名,金额\n现件,999\n');
  const history = await f.manager.deliveryView(f.ref);
  assert.deepEqual(history.documents[0].rows, doc.rows, 'do not substitute current disk contents');
  f.manager.setProjectAccess({ candidates: () => [], permitted: () => false });
  await assert.rejects(f.manager.deliveryView(f.ref), /不可查看/);
  assert.equal(f.reports().length, 0);
});

test('prior read revision can show explicitly named history without adding an admission requirement',async t=>{
  const f=await priorReadRevision(t,'history');
  assert.equal(f.view.documents.length,1);
  assert.equal(f.view.documents[0].earlier,true);
  assert.equal(f.view.documents[0].complete,false);
});
test('prior read revision hides unrelated files omitted from the original command', async t=>{
  const f=await priorReadRevision(t,'unmentioned');
  assert.deepEqual(f.view.documents,[]);
});
test('prior read revision does not fill a partial previous receipt from the present file', async t => {
  const f = await priorReadRevision(t, 'partial');
  assert.equal(f.item.inputSources?.length ?? 0, 0);
  assert.deepEqual(f.view.documents, []);
});

test('prior read revision prefers the current complete read over a previous identical version', async t => {
  const f = await priorReadRevision(t, 'reread');
  assert.equal(f.view.documents.length, 1);
  const [doc] = f.view.documents;
  assert.equal(doc.complete, true);
  assert.ok(!('earlier' in doc) || !doc.earlier);
  const pin = f.item.inputSources![0];
  assert.deepEqual(pin.entries, [f.secondRead]);
  assert.ok(!('previousRead' in pin) || !pin.previousRead);
});


test('Personal can request exact sums during inspection, with one ordinary review and no second turn',async t=>{
  const f=fixture(t);
  const request=f.send(f.owner.id,'请在报表助手中核算记录，直接回复结果。');
  f.consume(f.owner.id,request);
  const result=await f.call('task_create',{title:'核算',goal:'核算记录后直接回复'});
  assert.ok('taskId' in result && typeof result.taskId==='string');
  const task=f.records.get(result.taskId)!;
  f.finish(f.owner.id);
  f.consume(task.sessionId);
  f.finish(task.sessionId,'三项为 42、45、25 分钟。');
  f.reviewWake();
  const inspect=async()=>await f.call('task_inspect',{taskId:task.id,sums:[[42,45,25],[240,-120,-112]]}) as {
    sumsChecked?:{total:string}[]};
  const data=await inspect();
  assert.deepEqual(data.sumsChecked?.map(entry=>entry.total),['112','8']);
  const review=(summary:string)=>f.call('task_review',{taskId:task.id,runId:task.current,verdict:'done',summary});
  await review('合计 112 分钟。');
  f.finish(f.owner.id);
  assert.equal(task.status,'done');
  assert.equal(task.runs.length,1);
  assert.equal(f.reports().length,1);
  assert.match(f.reports()[0].text,/112/);
});

test('command output is not a delivery without an integrated last write and a declared or verified document',()=>{
  const path='结果.md', after='a'.repeat(64);
  const entry:Message={id:'cmd',at:1,role:'tool',callId:'id',text:'ok',tool:'run_shell',exitCode:0,
    projectChange:{status:'integrated',beforeVersion:'f'.repeat(64),integratedVersion:'e'.repeat(64),
      totalChanges:1,changes:[{path,before:null,after}]}};
  assert.deepEqual(integratedDocuments([entry],[path]),[{path,sha256:after,projectWrite:'cmd'}]);
  assert.deepEqual(integratedDocuments([entry]),[]);
  for (const change of [{exitCode:1},{error:true},{running:true},{priorWorkspace:true},{tool:'read'},
    {outcome:'unknown'},{callId:undefined},{projectChange:{...entry.projectChange!,status:'retained' as const}}])
    assert.deepEqual(integratedDocuments([{...entry,...change}],[path]),[]);
  for(const other of ['.secret.md','../scope.md','build.sh','node_modules/x.md','dir/.git/key.json']){
    assert.deepEqual(integratedDocuments([{...entry,projectChange:{...entry.projectChange!,
      changes:[{path:other,before:null,after}]}}],[other]),[]);
  }
  assert.deepEqual(integratedDocuments([entry,{...entry,id:'write',tool:'write',applied:true,file:path,projectChange:undefined}],[path]),[]);
});

for(const variant of ['declared','verified','drift','altered','unclaimed','late edit'] as const)
  test('integrated project document from a real isolated shell · '+variant,{skip:process.platform!=='darwin'},async t=>{
    const f=fixture(t);
    const path='result.md', contents='amount = 120\n';
    const source='整理资料，生成 result.md。';
    f.consume(f.owner.id,f.send(f.owner.id,source));
    const result=await f.call('task_create',{title:'整理资料',goal:source,
      ...(!['verified','unclaimed'].includes(variant)&&{outputPaths:[path]})});
    assert.ok('taskId' in result && typeof result.taskId==='string');
    const task=f.records.get(result.taskId)!;
    f.finish(f.owner.id);
    f.consume(task.sessionId);
    const tools=createPiTools({workspace:f.workspace,projectExecution:{recoveryRoot:join(f.base,'recovery')},authorize:async()=>true});
    const shell=tools.find(a=>a.name==='run_shell')!;
    const actual=await shell.execute(randomUUID(),{command:"printf 'amount = 120\\n' > result.md"},undefined,undefined,undefined as never);
    assert.ok(!actual.isError);
    const projectChange=(actual.details as {projectChange:Message['projectChange']}).projectChange;
    assert.equal(projectChange?.status,'integrated');
    f.addTool(task,{tool:'run_shell',outcome:'ok',exitCode:0,projectChange});
    if(variant==='verified'){
      const verified=await tools.find(a=>a.name==='verify_deliverable')!.execute(randomUUID(),{path},undefined,undefined,undefined as never);
      const text=verified.content.find(a=>a.type==='text');
      assert.ok(!verified.isError&&text?.type==='text');
      f.addTool(task,{tool:'verify_deliverable',text:text.text});
    }
    if(variant==='drift')writeFileSync(join(f.workspace,path),'user edit');
    f.finish(task.sessionId,'完成');
    f.reviewWake();
    await f.inspect(task);
    if(variant==='drift'||variant==='unclaimed'){
      assert.equal(task.files.length,0);
      if(variant==='drift')await assert.rejects(f.approve(task),/集成/);
      return;
    }
    const [file]=task.files;
    assert.ok(file?.version?.startsWith('delivery-'));
    assert.equal(file.runId,task.current);
    const inspect=await f.call('task_inspect',{taskId:task.id,version:file.version}) as {archivedFile?:{preview?:{text:string}}};
    assert.equal(inspect.archivedFile?.preview?.text,contents);
    if(variant==='altered'){
      writeFileSync(join(f.workspace,path),'changed after review');
      await assert.rejects(f.approve(task),/交付证据已变化/);
      await f.inspect(task);
      await assert.rejects(f.approve(task),/终端写入/);
      return;
    }
    await f.approve(task);
    if (variant==='late edit') writeFileSync(join(f.workspace,path),'user edit before publication');
    f.finish(f.owner.id);
    assert.equal(f.reports().length,1);
    assert.equal(f.reports()[0].personalDelivery?.items[0].files[0]?.version,file.version);
    if (variant==='late edit') {
      assert.match(f.reports()[0].text,/^本次交付未完成[\s\S]+当前版本待核对/);
      assert.equal(task.status,'failed');
      assert.equal(readFileSync(join(f.workspace,path),'utf8'),'user edit before publication');
    } else writeFileSync(join(f.workspace,path),'unrelated later edit');
    assert.equal(readArchivedDelivery(f.host.catalog.db,task.sessionId,file.version!)?.bytes.toString(),contents);
    assert.equal(readArchivedDelivery(f.host.catalog.db,f.owner.id,file.version!),undefined);
  });

test('only an explicit in-place document target is eligible for automatic capture',()=>{
  assert.equal(namedDocumentEdit('《交接说明.md》直接改原件。保留其它所有段落。'),'交接说明.md');
  assert.equal(namedDocumentEdit('请直接修改「值班记录/第二 组.txt」的时间。'),'值班记录/第二 组.txt');
  assert.equal(namedDocumentEdit('Please edit reports/time.csv in place.'),'reports/time.csv');
  assert.equal(namedDocumentEdit('《仓库清单.md》直接改原件。首尾两行分别改为第一批、第二批。'),'仓库清单.md');
  for (const text of [
    '请核对《文件.md》内容。','请修改《文件.md》的副本','如果更新《文件.md》，能否更方便？',
    '「请修改《文件.md》」只是示例','按文件.md汇总，只回复结果。','不要修改《文件.md》原件。',
    '修改《../文件.md》','修改《/tmp/文件.md》','修改《.private/文件.md》','修改《node_modules/x.md》',
    '修改《文件.sh》','请修改《文件.md》，另存为新稿。',
    '修改《文件.md》，但不要修改原件。','修改《文件.md》，原件别改。','edit copy.csv, do not modify files.', 'edit copy.csv, read-only.'
  ]) assert.equal(namedDocumentEdit(text),undefined,text);
});

for (const variant of ['named','only edit','incidental','unclaimed','new','wrong journal','wrong session',
    'replaced','after archive','prior run','later edit','read only','revoked'] as const)
  test('in-place project edit without outputPaths · '+variant,{skip:process.platform!=='darwin'},async t=>{
    const f=fixture(t);
    const path='分组/排班.md', contents='周末 17:30\n';
    mkdirSync(join(f.workspace,'分组'));
    const file=join(f.workspace,path);
    if (variant!=='new') writeFileSync(file,'周末 16:00\n');
    const source=variant==='unclaimed'?'按资料检查日程。':
      variant==='read only'?'只读核对《分组/排班.md》，直接回复。':
      variant==='only edit'?'请直接编辑「分组/排班.md」，周末改为 17:30。':
      variant==='incidental'?'根据《分组/排班.md》汇总，另存为清单。':
      '《分组/排班.md》直接改原件。只动“周末”的时间，改成 17:30，其余不动。';
    f.consume(f.owner.id,f.send(f.owner.id,source));
    const result=await f.call('task_create',{title:'调整排班',goal:'在项目中对分组/排班.md 修改原件，核对时间。'});
    assert.ok('taskId' in result && typeof result.taskId==='string');
    const task=f.records.get(result.taskId)!;
    f.finish(f.owner.id);
    f.consume(task.sessionId);
    const recoveryRoot=join(realpathSync.native(f.host.root),'project-recovery',variant==='wrong session'?'other':task.sessionId);
    // Even a real integration journal must not override a read-only request or revoked participation.
    const shell=createPiTools({workspace:f.workspace,projectExecution:{recoveryRoot},authorize:async()=>true})
      .find(tool=>tool.name==='run_shell')!;
    const write=await shell.execute(randomUUID(),{
      command:"printf '周末 17:30\\n' > '分组/排班.md' && printf 'log\\n' > extra.txt",
    },undefined,undefined,undefined as never);
    assert.ok(!write.isError);
    const projectChange=(write.details as {projectChange:Message['projectChange']}).projectChange;
    assert.equal(projectChange?.status,'integrated');
    assert.equal(projectChange.totalChanges,2);
    if (variant==='wrong journal') projectChange.recoveryRecord='a'.repeat(64);
    if (variant==='prior run') task.runs[0].at=Date.now()+60_000;
    f.addTool(task,{tool:'run_shell',outcome:'ok',exitCode:0,projectChange});
    // A later unrelated read via the terminal must not lose the last successful write.
    f.addTool(task,{tool:'run_shell',outcome:'ok',exitCode:0,projectChange:{
      beforeVersion:projectChange.integratedVersion!,integratedVersion:projectChange.integratedVersion!,
      totalChanges:0,status:'unchanged',changes:[],
    }});
    const replace=()=>{
      writeFileSync(join(f.workspace,'other.md'),contents);
      renameSync(join(f.workspace,'other.md'),file);
    };
    if (variant==='replaced') replace();
    if (variant==='revoked') f.manager.setDecisionService(new PersonalDecisionService(id=>id===f.owner.id),(_owner,session)=>session===task.sessionId);
    f.finish(task.sessionId,'已修改原件。');
    if (['unclaimed','incidental','read only','revoked'].includes(variant)) {
      assert.equal(task.files.length,0);
      return;
    }
    if (variant==='after archive') replace();
    f.reviewWake();
    await f.inspect(task);
    if (['replaced','wrong journal','wrong session','prior run','new'].includes(variant)) {
      assert.equal(task.files.length,0);
      await assert.rejects(f.approve(task),/集成|交付/);
      return;
    }
    const [saved]=task.files;
    assert.deepEqual(task.files.map(item=>item.path),[path]);
    assert.ok(saved?.version?.startsWith('delivery-'));
    assert.equal(saved.runId,task.current);
    assert.equal(readArchivedDelivery(f.host.catalog.db,task.sessionId,saved.version!)?.bytes.toString(),contents);
    if (variant==='after archive') {
      await assert.rejects(f.approve(task),/终端写入|实际文件/);
      return;
    }
    await f.approve(task);
    if (variant==='later edit') replace();
    f.finish(f.owner.id);
    const report=f.reports()[0].personalDelivery!;
    assert.equal(task.status,variant==='later edit'?'failed':'done');
    assert.equal(report.items[0].files[0]?.version,saved.version);
    writeFileSync(file,'用户后续内容');
    const database=databaseFile(f.host.root);
    await f.close();
    const reopened=new DatabaseSync(database,{readOnly:true});
    try {
      const archive=readArchivedDelivery(reopened,task.sessionId,saved.version!);
      assert.ok(archive);
      assert.equal(archive.bytes.toString(),contents);
      assert.deepEqual(await previewArchivedDelivery(archive),{kind:'text',text:contents,textTruncated:false});
    } finally {
      reopened.close();
    }
  });

test('a document with misplaced development fields must be corrected before a single no-terminal dispatch',async(t)=>{
  const f=fixture(t);
  const source='整理记录并保存为周报.md，只用本地文件工具，不用终端。';
  f.consume(f.owner.id,f.send(f.owner.id,source));
  await assert.rejects(f.call('task_create',{title:'周报',goal:source,outputPaths:['周报.md'],noTerminal:true,
    deliverables:['周报.md'],verificationGoal:'核对内容'}), /outputPaths/);
  assert.equal(f.records.size,0);
  const result=await f.call('task_create',{title:'周报',goal:source,outputPaths:['周报.md'],noTerminal:true});
  assert.ok('taskId' in result && typeof result.taskId==='string' && !('verification' in result));
  const task=f.records.get(result.taskId)!;
  assert.equal(f.records.size,1);
  assert.equal(task.deliveryId,undefined);
  assert.equal(task.noTerminal,true);
  assert.deepEqual(task.outputPaths,['周报.md']);
});

test('two concurrent tool calls using the same explicitly selected default admit only one decision and one run',async(t)=>{
  const f=fixture(t);
  const service=new PersonalDecisionService(id=>id===f.owner.id);
  f.manager.setDecisionService(service);
  f.consume(f.owner.id,f.send(f.owner.id,byDefault));
  const [one,two]=await Promise.all([f.call('task_create',weeklyArgs),f.call('task_create',weeklyArgs)]);
  assert.ok('taskId' in one && 'taskId' in two);
  assert.equal(one.taskId,two.taskId);
  const [card]=service.pending(f.owner.id);
  assert.equal(service.pending(f.owner.id).length,1);
  assert.equal(f.records.size,1);
  writeFileSync(join(f.workspace,'本周订单.csv'),'date,amount\n2026-12-11,20\n');
  await service.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'ready'});
  assert.equal(f.records.size,1);
  assert.equal([...f.records.values()][0].runs.length,1);
  assert.equal(service.pending(f.owner.id).length,0);
});

test('a single authorized nested file is handed off to Work without interrupting, and an explicit path stays literal',async(t)=>{
  const f=fixture(t);
  const service=new PersonalDecisionService(id=>id===f.owner.id);
  f.manager.setDecisionService(service);
  mkdirSync(join(f.workspace,'归档'));
  writeFileSync(join(f.workspace,'归档/本周订单.csv'),'data');
  f.consume(f.owner.id,f.send(f.owner.id,byDefault));
  await f.call('task_create',weeklyArgs);
  const [task]=f.records.values();
  assert.deepEqual(task.sourceFiles,['归档/本周订单.csv']);
  assert.match(f.input(task.sessionId).context??'',/归档\/本周订单\.csv/);
  assert.equal(task.runs.length,1);
  assert.equal(service.pending(f.owner.id).length,0);
  const explicit='把《本周/本周订单.csv》里的所有订单金额相加。';
  assert.deepEqual(requestedSourceFiles(explicit,explicit),['本周/本周订单.csv']);
  assert.deepEqual(unavailableSources(f.workspace,['本周/本周订单.csv']),['本周/本周订单.csv']);
});

function matterSource(t:TestContext, dispatch:boolean, input = byDefault, numbered = false) {
  const f=fixture(t);
  const id=f.owner.id;
  const service=new PersonalDecisionService(owner=>owner===id);
  f.manager.setDecisionService(service);
  const project=join(f.base,'店铺');
  mkdirSync(project);
  mkdirSync(join(project,'本周'));
  writeFileSync(join(project,'本周/本周订单.csv'),'date,amount\n2026-12-11,20\n');
  writeFileSync(join(f.workspace,'本周订单.csv'),'different project');
  const allowed=[f.workspace,project];
  f.manager.setProjectAccess({candidates:()=>allowed,permitted:(owner,path)=>owner===id&&allowed.includes(path)});
  const requestId=randomUUID();
  const matterId=f.manager.createMatter({type:'createMatter',id,requestId:dispatch?requestId:randomUUID(),
    title:'门店订单',projects:numbered?allowed:[project],files:[],dispatch,goal:input});
  if (!dispatch) f.manager.input({type:'send',id,requestId,matterId,text:input});
  f.consume(id,requestId);
  return {...f,service,project,matterId};
}

for (const dispatch of [true,false])
  test('a matter locates a bare input in its own project without asking again · '+(dispatch?'dispatch':'reference'),async t=>{
    const f=matterSource(t,dispatch);
    await f.call('task_create',{...weeklyArgs,...(dispatch&&{matterId:f.matterId,projectIndex:1})});
    const [task]=f.records.values();
    assert.equal(task.workspace,f.project);
    assert.equal(f.service.pending(f.owner.id).length,0);
    assert.equal(task.runs.length,1);
    assert.deepEqual(task.sourceFiles,['本周/本周订单.csv']);
    assert.match(f.input(task.sessionId).context??'',/本周\/本周订单\.csv/);
  });

test('a chat answer alone keeps a located source read-only even when the model requests a document',async t=>{
  const input='读取《本周订单.csv》中的记录，在对话里告诉我金额即可。';
  const f=matterSource(t,false,input);
  await assert.rejects(f.call('task_create',{title:'核查',goal:input,outputPaths:['本周订单.csv']}),/只要求对话答复/);
  assert.equal(f.records.size,0);
  await f.call('task_create',{title:'核查',goal:input});
  const [task]=f.records.values();
  assert.equal(task.replyOnly,true);
  assert.deepEqual(task.sourceFiles,['本周/本周订单.csv']);
  assert.equal(task.runs.length,1);
  const session=f.host.catalog.get(task.sessionId);
  assert.equal(f.manager.canPublishProject(session,true),false);
  assert.equal(f.service.pending(f.owner.id).length,0);
});

test('a matter keeps explicit source paths literal even if the same basename exists elsewhere',async t=>{
  const goal=byDefault.replace('本周订单.csv','归档/本周订单.csv');
  const f=matterSource(t,false,goal);
  await f.call('task_create',{...weeklyArgs,goal});
  const [task]=f.records.values();
  assert.equal(task.runs.length,0);
  assert.equal(f.service.pending(f.owner.id).length,1);
  assert.deepEqual(task.inputWait?.names,['归档/本周订单.csv']);
});

test('a matter grant revoked during input lookup prevents any Work admission',async t=>{
  const f=matterSource(t,false);
  const pending=f.call('task_create',weeklyArgs);
  f.manager.setProjectAccess({candidates:()=>[f.workspace],permitted:(_,path)=>path===f.workspace});
  await assert.rejects(pending,/授权|目录/);
  assert.equal(f.records.size,0);
  assert.equal(f.service.pending(f.owner.id).length,0);
});

test('an explicit project number limits a matter input search to that directory',async t=>{
  const f=matterSource(t,false,byDefault,true);
  await assert.rejects(f.call('task_create',{...weeklyArgs,projectIndex:3}),/编号/);
  await assert.rejects(f.call('task_create',{...weeklyArgs,matterId:'wrong'}),/事项/);
  assert.equal(f.records.size,0);
  await f.call('task_create',{...weeklyArgs,projectIndex:2});
  const [task]=f.records.values();
  assert.equal(task.workspace,f.project);
  assert.equal(task.runs.length,1);
  assert.deepEqual(task.sourceFiles,['本周/本周订单.csv']);
  assert.equal(f.service.pending(f.owner.id).length,0);
});

test('a location phrase or a second file in the same clause cannot invent a missing file',async t=>{
  const f=fixture(t);
  const service=new PersonalDecisionService(owner=>owner===f.owner.id);
  f.manager.setDecisionService(service);
  writeFileSync(join(f.workspace,'订单.csv'),'date,amount\n2026-12-11,20\n');
  const goal='请把项目里的订单.csv按金额排序。';
  f.consume(f.owner.id,f.send(f.owner.id,goal));
  await f.call('task_create',{title:'排序',goal});
  const [task]=f.records.values();
  assert.equal(service.pending(f.owner.id).length,0);
  assert.equal(task.runs.length,1);
  assert.ok(!task.sourceFiles?.includes('项目里的订单.csv'));
  const joined='读取订单.csv生成摘要.md。';
  assert.deepEqual(requestedSourceFiles(joined,joined,['摘要.md']),[]);
  const quoted='请把《项目里的订单.csv》按金额排序。';
  assert.deepEqual(requestedSourceFiles(quoted,quoted),['项目里的订单.csv']);
});

test('lookup ignores links, metadata, vendor folders, and never invents a path for two possible inputs',async(t)=>{
  const f=fixture(t);
  const locate=()=>locateProjectInputs(f.workspace,['orders.csv'],()=>{},new AbortController().signal);
  const out=join(f.base,'outside');
  mkdirSync(out);
  writeFileSync(join(out,'orders.csv'),'not authorized');
  symlinkSync(out,join(f.workspace,'symlink'),'dir');
  mkdirSync(join(f.workspace,'links'));
  linkSync(join(out,'orders.csv'),join(f.workspace,'links/orders.csv'));
  for(const folder of ['.git','node_modules','.private']){
    mkdirSync(join(f.workspace,folder));
    writeFileSync(join(f.workspace,folder,'orders.csv'),'ignore');
  }
  assert.deepEqual(await locate(),['orders.csv']);
  assert.equal(unavailableSources(f.workspace,['symlink/orders.csv','links/orders.csv']).length,2);
  for(const folder of ['Jan','Feb']){
    mkdirSync(join(f.workspace,folder));
    writeFileSync(join(f.workspace,folder,'orders.csv'),'ordinary');
  }
  assert.deepEqual(await locate(),[]);
  writeFileSync(join(f.workspace,'orders.csv'),'root input');
  assert.deepEqual(await locate(),['orders.csv']);
});

test('a grant removed during asynchronous source lookup cannot launch an assignment',async(t)=>{
  const f=fixture(t);
  f.manager.setDecisionService(new PersonalDecisionService(id=>id===f.owner.id));
  f.consume(f.owner.id,f.send(f.owner.id,byDefault));
  const pending=f.call('task_create',weeklyArgs);
  f.manager.setProjectAccess({candidates:()=>[],permitted:()=>false});
  await assert.rejects(pending,/授权|目录/);
  assert.equal(f.records.size,0);
});

test('a reference to an existing list in the selected project needs no extension or paste',async(t)=>{
  const f=fixture(t);
  const input='报表助手需要选购耗材。请按清单挑三种不同编号，算出最佳方案。';
  f.consume(f.owner.id,f.send(f.owner.id,input));
  assert.match(f.manager.questionRedirect(f.owner)??'',/task_create/);
  assert.equal(localFileAssignment('报表助手要核对收支。请按上月退款流水明细算净额。',f.workspace),true);
  assert.equal(localFileAssignment('请根据当前项目的年度原始数据计算总额。',f.workspace),true);
  assert.equal(localFileAssignment('根据季度台账算一下，先问我用哪个月份的数据。',f.workspace),false);
  for (const unrelated of ['按清单挑三种','报表助手请按附件里的清单挑三种','报表助手请按下方清单挑三种',
    '报表助手请按清单发送给飞书同事','报表助手如何按清单填报？','报表助手想创建清单']) {
    assert.equal(localFileAssignment(unrelated,f.workspace),false,unrelated);
  }
});

test('a chosen folder grounds oral descriptions even without project or source names, not status questions',async t=>{
  const f=fixture(t);
  for(const assignment of [
    '帮我把现场登记簿做好。名单按确认变更更新，存一份 Markdown 在这个目录。',
    '打样和装订各选一个时段。按档期说明，把最便宜的方案写进《送印安排.md》。',
    '看下本月排期里的海报哪些能发，哪些还卡着。直接在这里回我就行，不用新建或修改文件。',
    '参考这期登记记录，帮我找出重复记录，直接回复。',
  ]){
    assert.equal(localFileAssignment(assignment,f.workspace),true,assignment);
    f.consume(f.owner.id,f.send(f.owner.id,assignment));
    assert.match(f.input(f.owner.id).context??'',/projectFileRoute/);
    assert.match(f.manager.questionRedirect(f.owner)??'',/task_create/);
    f.finish(f.owner.id);
  }
  for(const excluded of ['看下任务列表里的进度，直接回复，不要启动任务。','帮我从邮件里找一份报名表，直接回复。',
    '请问怎么在这个目录保存资料？','把附件里的记录整理一下，先问我。','本次无需派工，看看上次的进度。']) {
    assert.equal(localFileAssignment(excluded,f.workspace),false,excluded);
  }
});

test('the Personal dispatch turn cannot cancel its own still-active worker, but a new user instruction can',async t=>{
  const f=fixture(t);
  const request=f.send(f.owner.id,'请在报表助手里核算记录，直接答复。');
  f.consume(f.owner.id,request);
  const result=await f.call('task_create',{title:'复算',goal:'核算后直接答复'});
  assert.ok('taskId' in result && typeof result.taskId==='string');
  const task=f.records.get(result.taskId)!;
  f.consume(task.sessionId);
  for (const op of ['stop','cancel']) {
    await assert.rejects(f.call('task_control',{taskId:task.id,op}),/未中止/);
    assert.equal(task.status,'running');
    assert.equal(f.reports().length,0);
  }
  f.finish(f.owner.id);
  const next=f.send(f.owner.id,'请停止刚才那个任务。');
  f.consume(f.owner.id,next);
  await f.call('task_control',{taskId:task.id,op:'stop'});
  assert.ok(f.runner(task.sessionId).outgoing.some(c=>c.type==='abort') || task.status!=='running');
});

test('a priority repair lists the missing files, preserves both formats and cannot be launched twice',async t=>{
  const f=fixture(t);
  const request=f.send(f.owner.id,'请给报表助手加 PDF 和 Excel 导出，按说明完成两种格式的样例文件和自动化回归，写好后一起告诉我。');
  f.consume(f.owner.id,request);
  const first=await f.call('task_create',{title:'两个导出格式',goal:'实现 PDF 和 Excel 导出',
    deliverables:['PDF','Excel'],verificationGoal:'独立复验两个格式及自动化回归'});
  assertPair(first);
  const builder=f.records.get(first.taskId)!;
  const checker=f.records.get(first.verification.taskId)!;
  f.finish(f.owner.id);
  f.consume(builder.sessionId);f.consume(checker.sessionId);
  const edit=f.send(builder.sessionId,'先把 PDF 做出来。');
  f.consume(builder.sessionId,edit);
  f.consume(checker.sessionId);
  const row=f.workflow.row(builder)!;
  assert.deepEqual(row.required,['PDF','Excel']);
  assert.equal(row.requiresProjectTests,true);
  f.adopt(builder,['PDF','Excel'],2);f.adopt(checker,['PDF','Excel'],2);
  f.artifact(builder,'report.pdf',reportPdf());
  const partial=f.tool(builder,{op:'submit',version:2,files:[{path:'report.pdf',items:['PDF']}]});
  assert.deepEqual(partial.missingFormats,['Excel']);
  f.finish(builder.sessionId);f.finish(checker.sessionId);
  await f.workflow.inspect(builder);
  assert.match(row.issues.join(' '),/Excel.*顺序/);
  f.workflow.repair(builder,'本版只交 PDF。');
  assert.match(f.input(builder.sessionId).text,/仍须交付 PDF、Excel/);
  assert.match(f.input(builder.sessionId).context??'',/重新用 op=adopt/);
  assert.throws(()=>f.workflow.repair(checker,'重新核对'),/在途|未解决/);
  assert.equal(row.repairs,1);
});

test('a priority change retains each explicitly bound deliverable and rejects a stale submission',async t=>{
  const f=fixture(t);
  const request=f.send(f.owner.id,'请给报表助手加 PDF 和 Excel 导出，按说明完成两种格式的样例文件和自动化回归，写好后一起告诉我。');
  f.consume(f.owner.id,request);
  const first=await f.call('task_create',{title:'两个导出格式',goal:'实现 PDF 和 Excel 导出',deliverables:['PDF','Excel']});
  assertPair(first);
  const builder=f.records.get(first.taskId)!;
  const checker=f.records.get(first.verification.taskId)!;
  f.finish(f.owner.id);
  f.consume(builder.sessionId);f.consume(checker.sessionId);
  const edit=f.send(builder.sessionId,'先把 PDF 做出来。');
  f.consume(builder.sessionId,edit);
  const row=f.workflow.row(builder)!;
  assert.equal(row.version,2);
  assert.deepEqual(row.required,['PDF','Excel']);
  assert.deepEqual(row.priority,['PDF']);
  assert.deepEqual(row.excluded,[]);
  assert.equal(row.requiresProjectTests,true);
  f.adopt(builder,['PDF','Excel'],2);
  assert.throws(()=>f.tool(builder,{op:'submit',files:[]}),/缺少必填的 version/);
  assert.throws(()=>f.tool(builder,{op:'submit',files:[],version:1}),/本版已变化/);
  const requestAgain={id:'scope-again',kind:'question' as const,tool:'ask_user',title:'PDF 已完成，继续做 Excel 还是先只交 PDF？',detail:''};
  const session=f.host.catalog.get(builder.sessionId);
  assert.equal(f.manager.questionRedirect(session,requestAgain),undefined);
  assert.equal(f.manager.questionRedirect(session,{...requestAgain,title:'PDF 和 Excel 的共用模块有冲突，是否继续修改？'}),undefined);
});

for (const reason of ['inspection','effect','unknown','stopped','auth','revoked'] as const) {
  test('a transient Personal review failure is bounded to the original read-only inspection · '+reason,async(t)=>{
    const f=fixture(t);
    const {docs,check}=await f.ordinaryPair();
    f.finish(docs.sessionId);
    f.finish(check.sessionId);
    f.reviewWake();
    f.receive(f.owner.id,{type:'message',message:{
      role:'tool',id:randomUUID(),callId:randomUUID(),at:Date.now(),text:'receipt',
      tool:reason==='effect'?'task_continue':'task_inspect',
      ...(reason==='unknown'&&{outcome:'unknown' as const}),
    }});
    if(reason==='revoked')f.manager.setProjectAccess({candidates:()=>[],permitted:()=>false});
    f.receive(f.owner.id,{type:'settled',aborted:reason==='stopped',error:reason==='auth'?'401 Unauthorized':'Connection timed out.'});
    assert.equal(f.reports().length,0);
    for(const task of [docs,check]){
      assert.equal(task.runs.length,1);
      assert.equal(task.wake?.attempts,reason==='inspection'?1:undefined);
    }
    if(reason==='inspection'){
      f.reviewWake();
      f.receive(f.owner.id,{type:'settled',aborted:false,error:'502 status code (no body)'});
      assert.ok(!docs.wake&&!check.wake);
      assert.equal(docs.runs.length,1);
      assert.equal(check.runs.length,1);
      assert.equal(f.reports().length,0);
    }
  });
}
test('explicit development and verification roles use the same pair for repeated tool calls',async(t)=>{
  const f=fixture(t);
  const prompt='给报表助手加 PDF 导出，按项目说明生成 report.pdf，保留原有 CSV，并跑测试。做好告诉我。';
  const request=f.send(f.owner.id,prompt);
  f.consume(f.owner.id,request);
  const args={title:'报表助手导出',goal:'实现 PDF 导出并跑测试',deliverables:['PDF'],verificationGoal:'独立核验本次项目改动'};
  const first:unknown=await f.call('task_create',args);
  assertPair(first);
  const duplicate:unknown=await f.call('task_create',args);
  assertPair(duplicate);
  assert.equal(duplicate.taskId,first.taskId);
  assert.equal(duplicate.verification.taskId,first.verification.taskId);
  const row=f.workflow.row(f.records.get(first.taskId)!)!;
  assert.deepEqual(row.required,['PDF']);
  assert.equal(row.requiresProjectTests,true);
  assert.equal(f.records.size,2);
  assert.equal(f.input(first.verification.sessionId).text.includes('独立核验本次项目改动'),true);
});
async function holdInputs(t: TestContext) {
  const f=fixture(t);
  const service=new PersonalDecisionService((id)=>id===f.owner.id);
  f.manager.setDecisionService(service);
  const id=f.send(f.owner.id,weekly);
  f.consume(f.owner.id,id);
  const create=async(title:string)=>{
    const result=await f.call('task_create',{title,topic:'每周报告',goal:weekly,outputPaths:['本周汇总.md']});
    assert.ok('taskId' in result && typeof result.taskId === 'string');
    assert.ok('waitingForInputs' in result);
    assert.deepEqual(result.waitingForInputs,['本周订单.csv']);
    return f.records.get(result.taskId)!;
  };
  const task=await create('按天汇总');
  return {...f, task, service, createHeld:create};
}
test('only an explicit user source is checked, never a model-invented name, alternate input or output',()=>{
  assert.deepEqual(requestedSourceFiles(weekly,weekly),['本周订单.csv']);
  const notes='请把报表助手项目里的 会议记录.txt 整理成 项目周报.md';
  assert.deepEqual(requestedSourceFiles(notes,notes),['会议记录.txt']);
  for (const input of ['把 ../另外.csv 里的数据汇总','如果找不到，使用 其他.csv','不要使用 旧表.csv',
    '读取附件 文件.csv','请生成到 result.csv','写到项目里的 结果.md','例如读取 例子.csv','> 读取 旧表.csv',
    '读取 /tmp/private.csv','先核对 .env 文件','请按现有目录信息完成工作']) {
    assert.deepEqual(requestedSourceFiles(input,input+' 读取 另一个.csv'),[],input);
  }
  assert.deepEqual(requestedSourceFiles('核对 output.txt','核对 output.txt',['output.txt']),[]);
  assert.equal(localFileAssignment('请按同目录下维护安排.txt，更新报表助手项目的 公告.md。'),true);
  for (const other of ['在 TextEdit 窗口更新草稿.txt','用访达打开 summary.md','帮我把 档案.xlsx 发给同事',
    '这是如何生成 report.pdf 的？','如果要更新 report.pdf','进展怎样？','别动文件，问我是否更新报告.txt']) {
    assert.equal(localFileAssignment(other),false,other);
  }
});

test('a missing source waits quietly, survives re-registration, then reuses the same session exactly once',async(t)=>{
  const f=await holdInputs(t);
  const {task}=f;
  const same=await f.createHeld(task.title);
  assert.equal(task.id,same.id);
  assert.equal(task.current,undefined);
  assert.equal(f.service.pending(f.owner.id).length,1);
  f.finish(f.owner.id);
  assert.equal(f.reports().length,0);
  const another=new PersonalDecisionService(id=>id===f.owner.id);
  f.manager.setDecisionService(another);
  const [card]=another.pending(f.owner.id);
  assert.ok(card);
  assert.equal(card.matterId,task.matterId);
  const resolve=()=>another.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'ready'});
  await assert.rejects(resolve(),/未找到/);
  assert.equal(another.pending(f.owner.id).length,1);
  assert.equal(task.current,undefined);
  writeFileSync(join(f.workspace,'本周订单.csv'),'date,amount\n2026-12-21,10\n');
  const responses=await Promise.allSettled([resolve(),resolve()]);
  assert.equal(responses.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(task.runs.length,1);
  assert.equal(task.status,'running');
  assert.equal(task.inputWait,undefined);
  assert.equal(f.input(task.sessionId).text,weekly);
  assert.equal(another.pending(f.owner.id).length,0);
  assert.equal(f.records.size,1);
  assert.equal(f.reports().length,0);
});

for(const reason of ['stop','reject','revoke','late-removal'] as const) {
  test('input decision does not start or accept unavailable data after '+reason,async(t)=>{
    const f=await holdInputs(t);
    const {task}=f;
    f.finish(f.owner.id);
    const [decision]=f.service.pending(f.owner.id);
    const resolve=()=>f.service.resolve(f.owner.id,decision.id,decision.token,{kind:'choice',choiceId:'ready'});
    if(reason==='revoke')f.manager.revokeProjectParticipation(f.owner.id,{sessionId:task.sessionId});
    if(reason==='stop')f.manager.control({type:'task',taskId:task.id,op:'stop'});
    if(reason==='reject')await f.service.resolve(f.owner.id,decision.id,decision.token,{kind:'reject'});
    const path=join(f.workspace,'本周订单.csv');
    writeFileSync(path,'date,amount\n');
    if(reason==='late-removal'){
      await resolve();
      f.consume(task.sessionId);
      rmSync(path);
      f.artifact(task,'本周汇总.md','原始资料缺失，无法生成。');
      f.finish(task.sessionId);
      f.reviewWake();
      await f.inspect(task);
      await assert.rejects(f.approve(task),/原始资料不完整/);
      assert.equal(task.status,'review');
    }else{
      await assert.rejects(resolve(),/失效/);
      assert.equal(task.runs.length,0);
    }
    assert.equal(f.reports().length,0);
    assert.equal(f.service.pending(f.owner.id).length,0);
  });
}

test('a Work inquiry keeps the decision open and a direct, authorized source change invalidates it',async(t)=>{
  const f=await holdInputs(t);
  const {task}=f;
  const prior=task.delegationId;
  f.finish(f.owner.id);
  const [card]=f.service.pending(f.owner.id);
  f.consume(task.sessionId,f.send(task.sessionId,'还缺哪份资料？'));
  f.finish(task.sessionId,'还缺本周订单。');
  assert.equal(f.service.pending(f.owner.id).length,1);
  assert.equal(task.current,undefined);
  writeFileSync(join(f.workspace,'新版订单.csv'),'date,amount\n2026-12-21,33');
  f.send(task.sessionId,'改用 新版订单.csv，按原要求汇总。');
  assert.equal(task.delegationId,prior);
  assert.equal(task.runs.length,1);
  assert.match(f.input(task.sessionId).context??'',/新版订单/);
  assert.deepEqual(task.sourceFiles,['新版订单.csv']);
  assert.equal(f.service.pending(f.owner.id).length,0);
  await assert.rejects(f.service.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'ready'}),/失效/);
});

test('an ordinary project file request redirects a premature Personal question before publishing it',async(t)=>{
  const f=fixture(t);
  const id=f.send(f.owner.id,'请按同目录下维护安排.txt，更新报表助手项目的 公告.md。');
  f.consume(f.owner.id,id);
  assert.match(f.manager.questionRedirect(f.owner)??'',/task_create/);
  await assert.rejects(f.call('mac_inspect',{app:'TextEdit'}),/task_create/);
  f.receive(f.owner.id,{type:'request',request:{
    id:'question',kind:'question',tool:'ask_user',title:'请粘贴文件',detail:'',callId:'ask',
  }});
  assert.equal(f.host.pending(f.owner.id).length,0);
  assert.equal(f.host.catalog.get(f.owner.id).status,'running');
});

test('a real Work scope edit updates both members and keeps the user’s test requirement across later versions', async (t) => {
  const f = fixture(t);
  const {builder, checker} = await f.paired();
  for (const member of [builder,checker]) {
    assert.match(f.input(member.sessionId).context??'',/不能新增验收条件/);
    assert.doesNotMatch(f.input(member.sessionId).text,/系统字体/);
  }
  f.adopt(builder);
  f.adopt(checker);
  const change = '这版只做 PDF，保留原来的 CSV，Excel 移出本次交付，按项目说明生成 report.pdf 并跑回归。';
  f.consume(builder.sessionId, f.send(builder.sessionId,change));
  assert.deepEqual(f.workflow.row(checker)?.required,['PDF']);
  assert.equal(f.workflow.row(builder)?.requiresProjectTests,true);
  assert.ok(f.input(checker.sessionId).text.includes(change));
  assert.match(f.input(checker.sessionId).context ?? '',/必须在当前项目版本实际执行回归/);
  f.consume(checker.sessionId);
  f.adopt(checker,['PDF'],2);
  f.adopt(builder,['PDF'],2);
  f.consume(builder.sessionId, f.send(builder.sessionId,'这版恢复两种'));
  assert.equal(f.workflow.row(builder)?.requiresProjectTests,true);
  assert.equal(f.workflow.row(builder)?.version,3);
});

test('one consumed model interruption resumes only its own member without replay or a second terminal report', async (t) => {
  const f = fixture(t);
  const {builder, checker, requestId} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.finish(checker.sessionId);
  f.addTool(builder, { tool: 'start_job', outcome: 'ok', text: '{"jobId":"settled-fixture-job","status":"running"}' });
  f.addTool(builder, { tool: 'read_job', outcome: 'ok', text: '{"jobId":"settled-fixture-job","status":"completed"}' });
  f.artifact(builder,'notes.txt','keep earlier work');
  builder.runNoTerminal = true;
  const [first,peer] = [builder.current,checker.current];
  const former = f.input(builder.sessionId);
  f.receive(builder.sessionId,{type:'settled',aborted:false,error:'模型输出达到上限'});
  assert.notEqual(builder.current,first);
  assert.equal(builder.runs[0].revisionOf,first);
  assert.equal(builder.runs[1].status,'failed');
  assert.equal(builder.runNoTerminal,true);
  assert.equal(builder.delegationId,requestId);
  assert.equal(checker.current,peer);
  const next = f.input(builder.sessionId);
  assert.notEqual(next.id,former.id);
  assert.match(next.text,/先检查项目现状/);
  assert.equal(next.noTerminal,true);
  assert.equal(f.workflow.row(builder)?.version,1);
  assert.deepEqual(f.workflow.row(builder)?.recovered,['build']);
  assert.equal(f.reports().length,0);
  f.consume(builder.sessionId,next.id);
  f.adopt(builder);
  const second=builder.current;
  f.receive(builder.sessionId,{type:'settled',aborted:false,error:'模型输出达到上限'});
  assert.equal(builder.current,second);
  assert.equal(builder.status,'failed');
  assert.equal(builder.runs.length,2);
  assert.equal(f.input(builder.sessionId).id,next.id);
});

for (const reason of ['stopped','quota','permission','approval','change','unknown-write','revoked','prompt',
  'active-job','peer-active-job','unknown-outcome','peer-unknown-outcome'] as const) {
  test('no automatic recovery after ' + reason, async (t) => {
    const f=fixture(t);
    const {builder,checker}=await f.paired();
    f.adopt(builder); f.adopt(checker);
    if (reason === 'active-job' || reason === 'peer-active-job') {
      const worker = reason === 'active-job' ? builder : checker;
      t.mock.method(f.host.jobs, 'active', (id: string) => id === worker.sessionId);
      f.addTool(worker, { tool: 'start_job', outcome: 'ok', text: '{"jobId":"running-fixture-job","status":"running"}' });
    }
    if (reason === 'unknown-outcome' || reason === 'peer-unknown-outcome') {
      const worker = reason === 'unknown-outcome' ? builder : checker;
      f.addTool(worker, { tool: 'start_job', outcome: 'unknown' });
    }
    f.finish(checker.sessionId);
    if (reason==='approval') f.addTool(builder,{tool:'ask_user',outcome:'cancelled',error:true});
    if (reason==='unknown-write') f.addTool(builder,{tool:'run_shell',projectChange:{
      status:'unknown',beforeVersion:'0'.repeat(64),changes:[],totalChanges:0,reason:'项目未核实',
    }});
    if (reason==='change') f.send(builder.sessionId,'这版只做 PDF','followUp');
    if (reason==='revoked') f.manager.revokeProjectParticipation(f.owner.id,{sessionId:checker.sessionId});
    if (reason==='prompt') f.addTool(builder,{tool:'read',text:'模型输出达到上限'});
    const first=builder.current;
    const currentCommand = f.input(builder.sessionId).id;
    const peerRun = checker.current;
    const error=reason==='permission'?'401 Unauthorized':reason==='quota'?'429 rate limit':
      reason==='prompt'?'工具无法读取':'模型输出达到上限';
    f.receive(builder.sessionId,{type:'settled',aborted:reason==='stopped',error});
    assert.equal(builder.current,first);
    assert.equal(f.input(builder.sessionId).id,currentCommand);
    assert.equal(checker.current,peerRun);
    assert.equal(f.workflow.row(builder)?.recovered,undefined);
  });
}

test('a consumed transient failure can recover when the unknown receipt belongs to a superseded requirement', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder); f.adopt(checker);
  f.addTool(builder, { tool: 'start_job', outcome: 'unknown' });
  f.consume(checker.sessionId, f.send(checker.sessionId, '这版只做 PDF'));
  f.adopt(checker, ['PDF'], 2);
  f.consume(builder.sessionId);
  f.adopt(builder, ['PDF'], 2);
  f.finish(checker.sessionId);
  const first = builder.current;
  f.receive(builder.sessionId, { type: 'settled', aborted: false, error: 'Connection timed out.' });
  assert.notEqual(builder.current, first);
  assert.deepEqual(f.workflow.row(builder)?.recovered, ['build']);
});

test('A07 an idle Work progress question preserves the delivery run and candidate binding', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.finish(builder.sessionId);
  const originalRun = builder.current;
  const request = f.send(builder.sessionId, 'Excel 做到哪了？');
  f.consume(builder.sessionId, request);
  f.finish(builder.sessionId, 'Excel 正在开发。');
  const row = f.workflow.row(builder)!;
  assert.equal(row.version, 1);
  assert.equal(builder.current, originalRun, 'read-only discussion must not replace the active delivery run');
  assert.equal(row.members.find((member) => member.role === 'build')?.runId, builder.current);
});

for (const reverse of [true,false]) test('A09 a later restore wins across workers · reverse acknowledgements '+reverse, async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const first = f.send(builder.sessionId, '这版只做 PDF');
  const second = f.send(checker.sessionId, '这版恢复两种');
  if (!reverse) f.consume(builder.sessionId, first);
  f.consume(checker.sessionId, second);
  if (reverse) f.consume(builder.sessionId, first);
  f.workflow.reconcile();
  assert.deepEqual(f.workflow.row(builder)?.required, ['PDF', 'Excel']);
  assert.equal(f.workflow.row(builder)?.source.requestId,second);
  assert.equal(f.workflow.row(builder)?.members.some(member => member.state === 'suspended'),false);
});

test('A12 admission after the assignment transaction recovers the missing workflow journal', async (t) => {
  const f = fixture(t);
  const request = f.request();
  f.consume(f.owner.id, request);
  const register = f.workflow.register.bind(f.workflow);
  f.workflow.register = () => { throw Error('interruption immediately before initial delivery journal'); };
  await assert.rejects(f.create(), /interruption/);
  f.workflow.register = register;
  const item = await f.create();
  assert.equal(f.records.size, 2);
  const builder = f.records.get(item.taskId)!;
  assert.ok(f.workflow.row(builder), 're-admission must recover the original pair or had to roll it back');
});

test('source, regression cases and a retained CSV can accompany a PDF without satisfying its format', async (t) => {
  const f = fixture(t);
  const { builder,checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.consume(builder.sessionId, f.send(builder.sessionId,'这版只做 PDF，保留原有 CSV，并跑回归'));
  f.adopt(builder,['PDF'],2);
  f.consume(checker.sessionId);
  f.adopt(checker,['PDF'],2);
  const file = (path:string) => ({path,items:['PDF']});
  const submit = (paths:string[]) => f.tool(builder,{op:'submit',version:2,files:paths.map(file)});
  for (const path of ['report.mjs','test.mjs','report.csv','draft.txt','report.xlsx']) f.artifact(builder,path,path);
  submit(['report.mjs','test.mjs']);
  assert.equal(f.workflow.row(builder)?.candidate,undefined);
  const draft=f.tool(builder,{op:'status'});
  assert.deepEqual(draft.missingFormats,['PDF']);
  assert.match(draft.next??'',/尚未交给测试方/);
  f.artifact(builder,'report.pdf',reportPdf());
  assert.throws(()=>submit(['report.pdf','draft.txt']),/draft\.txt/);
  assert.throws(()=>submit(['report.pdf','report.xlsx']),/report\.xlsx/);
  assert.equal(f.workflow.row(builder)?.hold,undefined);
  submit(['report.pdf','report.csv']);
  assert.equal(f.tool(builder,{op:'status'}).missingFormats,undefined);
  assert.deepEqual(f.workflow.row(builder)?.candidate?.version.paths.sort(),
    ['report.csv','report.mjs','report.pdf','test.mjs']);
  assert.deepEqual(f.workflow.row(builder)?.required,['PDF']);
  assert.deepEqual(f.workflow.row(builder)?.excluded,['Excel']);
  const resuming=f.input(checker.sessionId);
  assert.match(resuming.context??'',/同一版本的独立测试计划继续有效/);
  assert.equal(f.workflow.canAct(checker,'execute','run_tests'),false);
  f.consume(checker.sessionId,resuming.id);
  const snapshot=f.tool(checker,{op:'status'});
  assert.equal(snapshot.status,'adopted');
  assert.equal(f.workflow.canAct(checker,'execute','run_tests'),true);
  assert.equal(f.workflow.canAct(checker,'write','edit'),false);
  f.finish(checker.sessionId);
  f.finish(builder.sessionId);
  await f.inspect(builder);
  await assert.rejects(f.approve(builder),/本版尚不能验收/);
  assert.equal(f.workflow.row(builder)?.archived.length,0);
  assert.equal(f.reports().length,0);
});

test('A04/A14 an actual PDF cannot satisfy the separately required Excel artifact', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.artifact(builder, 'report.pdf', reportPdf());
  const submission = { op: 'submit', version: 1, files: [{ path: 'report.pdf', items: ['PDF', 'Excel'] }] };
  let refused = false;
  try {
    f.tool(builder, submission);
  } catch {
    refused = true;
  }
  if (!refused && f.workflow.row(builder)?.candidate) {
    f.consume(checker.sessionId);
    f.adopt(checker);
    f.addTool(checker, { tool: 'run_shell', command: 'node --test --help', cwd: '.', exitCode: 0, outcome: 'ok',
      text: execFileSync(process.execPath, ['--test','--help'], { encoding: 'utf8' }) });
    f.finish(builder.sessionId);
    f.finish(checker.sessionId);
    await f.inspect(builder);
    const row = f.workflow.row(builder)!;
    if (row.archived.length) {
      await f.approve(builder);
      await f.inspect(checker);
      await f.approve(checker);
      f.finish(f.owner.id);
    }
    assert.equal(f.host.view(f.owner.id).messages.some((message) => message.personalDelivery), false,
      'no Excel exists and the only test command printed help');
  }
});

function reportPdf() {
  const body = 'BT /F1 12 Tf 20 130 Td (Export) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 210] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function priorityFixture(t: TestContext) {
  const f = fixture(t);
  const required = ['PDF', 'CSV'];
  const request = f.send(f.owner.id, '给报表助手加 PDF 和 CSV 导出，做好告诉我');
  f.consume(f.owner.id, request);
  const result = await f.call('task_create', { title: '报表导出', goal: '实现 PDF 和 CSV 导出', deliverables: required });
  assertPair(result);
  f.finish(f.owner.id);
  f.consume(result.sessionId);
  f.consume(result.verification.sessionId);
  const builder = f.records.get(result.taskId)!;
  const checker = f.records.get(result.verification.taskId)!;
  f.adopt(builder, required);
  f.adopt(checker, required);
  f.consume(builder.sessionId, f.send(builder.sessionId, '先交付 PDF'));
  f.adopt(builder, required, 2);
  f.consume(checker.sessionId);
  f.adopt(checker, required, 2);
  f.finish(checker.sessionId);
  const submit = (...files: { path: string; items: string[] }[]) => f.tool(builder, { op: 'submit', version: 2, files });
  return { ...f, builder, checker, submit };
}

for (const order of ['priority-first', 'together', 'other-first', 'replaced', 'same-bytes', 'restart', 'legacy', 'repair'] as const) {
  test('A04 the final result distinguishes priority submission from the request · ' + order, async (t) => {
    const f = await priorityFixture(t);
    const { builder, checker, submit } = f;
    const pdf = { path: 'report.pdf', items: ['PDF'] };
    const csv = { path: 'report.csv', items: ['CSV'] };
    const bytes = reportPdf();
    let workflow = f.workflow;
    let priorityArchive: string | undefined;

    if (order === 'other-first') {
      f.artifact(builder, csv.path, 'day,total\n1,2\n');
      submit(csv);
      assert.deepEqual(workflow.summary(builder)?.outstanding, ['PDF']);
      assert.deepEqual(workflow.summary(builder)?.partial?.map(({ items }) => items), [['CSV']]);
    }
    f.artifact(builder, pdf.path, bytes);
    if (order !== 'other-first' && order !== 'together') {
      submit(pdf);
      const draft = workflow.summary(builder);
      assert.deepEqual(draft?.priority, ['PDF']);
      assert.deepEqual(draft?.outstanding, ['CSV']);
      assert.equal(draft?.verified, undefined);
      const [stage] = draft?.partial ?? [];
      assert.deepEqual(stage?.items, ['PDF']);
      assert.ok(stage);
      priorityArchive = stage.version;
      assert.deepEqual(readArchivedDelivery(f.host.catalog.db, stage.sessionId, stage.version)?.bytes, bytes);
    }
    assert.equal(f.reports().length, 0);
    assert.equal(f.host.view(f.owner.id).messages.some((message) => message.role === 'assistant'), false);
    if (order === 'repair') {
      f.finish(builder.sessionId);
      await workflow.inspect(builder);
      workflow.repair(builder, '补交另一格式。');
      assert.deepEqual(workflow.summary(builder)?.outstanding, ['CSV']);
      assert.equal(workflow.summary(builder)?.partial?.[0].version, priorityArchive);
      f.consume(builder.sessionId);
      f.adopt(builder, ['PDF', 'CSV'], 2);
      const status = f.tool(builder, { op: 'status' });
      assert.deepEqual(status.submitted, ['report.pdf']);
      assert.deepEqual(status.missingFormats, ['CSV']);
    }
    if (order === 'restart' || order === 'legacy' || order === 'repair') {
      if (order === 'legacy') {
        const row = { ...workflow.row(builder)!, priorityStage: undefined };
        f.host.catalog.db.prepare('UPDATE pi_delivery_revisions SET data=? WHERE delivery_id=? AND revision=?')
          .run(JSON.stringify(row), row.id, row.version);
      }
      workflow = new DeliveryWorkflow(Reflect.get(workflow, 'host'));
      Reflect.set(f.manager, 'workflow', workflow);
      assert.equal(workflow.summary(builder)?.partial?.[0].version, priorityArchive);
    }
    if (order === 'replaced')
      f.artifact(builder, pdf.path, Buffer.concat([bytes, Buffer.from('\n')]));
    if (order === 'same-bytes') {
      renameSync(join(f.workspace,pdf.path), join(f.workspace,'original.pdf'));
      f.artifact(builder, pdf.path, bytes);
    }
    if (order !== 'other-first')
      f.artifact(builder, csv.path, 'day,total\n1,2\n');
    if (order === 'priority-first' || order === 'restart' || order === 'legacy' || order === 'repair') submit(csv);
    else if (order === 'other-first') submit(pdf);
    else submit(pdf, csv);
    f.finish(builder.sessionId);
    f.consume(checker.sessionId);
    assert.equal(f.reports().length, 0);

    const verify = createPiTools({ workspace: f.workspace, authorize: async () => true })
      .find((tool) => tool.name === 'verify_deliverable');
    assert.ok(verify);
    for (const { path } of [pdf, csv]) {
      const result = await verify.execute(randomUUID(), { path }, new AbortController().signal, undefined, undefined as never);
      const receipt = result.content.find((item) => item.type === 'text');
      assert.ok(receipt?.type === 'text' && !result.isError);
      f.addTool(checker, { tool: 'verify_deliverable', text: receipt.text });
    }
    f.finish(checker.sessionId);
    await workflow.inspect(builder);
    assert.deepEqual(workflow.row(builder)?.issues, []);
    f.reviewWake();
    await f.inspect(builder); await f.approve(builder);
    await f.inspect(checker); await f.approve(checker);
    assert.equal(f.reports().length, 0, 'Personal still owns the quiet review turn');
    f.finish(f.owner.id);
    await nextTurn();

    const [report] = f.reports();
    assert.equal(f.reports().length, 1);
    assert.deepEqual(workflow.summary(builder)?.required, ['PDF', 'CSV']);
    assert.ok(workflow.summary(builder)?.verified);
    const build = report.personalDelivery?.items.find((item) => item.taskId === builder.id);
    assert.ok(build);
    const proof = build.delivery?.priorityProof;
    if (order === 'priority-first' || order === 'restart' || order === 'repair') {
      assert.match(report.text, /已优先交付 PDF/);
      const [file] = proof?.files ?? [];
      assert.equal(file?.path, pdf.path);
      assert.equal(file?.stagedVersion, priorityArchive);
      assert.equal(file?.finalVersion, build.files.find((item) => item.path === pdf.path)?.version);
      assert.notEqual(file?.stagedVersion, file?.finalVersion);
      assert.equal(file?.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.equal(workflow.summary(builder)?.partial?.[0].version, priorityArchive);
    } else {
      assert.match(report.text, /本版优先要求为 PDF/);
      assert.doesNotMatch(report.text, /已优先交付/);
      assert.equal(proof, undefined);
    }
  });
}

for (const change of ['support', 'repair', 'rescope', 'withdraw'] as const) {
  test('A04 stage links follow the current requirement and project access · ' + change, async t => {
    const f = await priorityFixture(t);
    const { builder, submit, workflow } = f;
    const board = new PersonalBoardService(new LocalReviewStore(f.base), {
      enabled: () => f.manager.assistantEnabled, snapshot: f.coordinatorSnapshot,
      messages: sessionId => f.host.view(sessionId).messages,
      checkWorkProject: task => f.manager.projectParticipationCurrent(task.id),
    });
    const ownerId = f.owner.id, itemId = builder.matterId;
    const detail = () => board.handle({ op: 'detail', ownerId, itemId });
    f.artifact(builder, 'report.pdf', reportPdf());
    submit({ path: 'report.pdf', items: ['PDF'] });
    const [stage] = detail().deliveries?.[0].partial ?? [];
    assert.ok(stage);
    const { sessionId, path, version } = stage;
    const saved = () => board.handle({ op: 'savedFile', ownerId, itemId, sessionId, path, version });
    assert.equal(saved().kind, 'archive');
    board.assertCurrentArchive(sessionId, version);
    if (change === 'support') {
      f.artifact(builder, 'report.mjs', 'export const total = 2;\n');
      submit({ path: 'report.mjs', items: ['PDF','CSV'] });
    } else if (change === 'repair') {
      f.finish(builder.sessionId);
      await workflow.inspect(builder);
      workflow.repair(builder, '补交另一格式。');
    } else if (change === 'rescope') {
      f.consume(builder.sessionId, f.send(builder.sessionId, '先交付 CSV'));
    } else {
      f.manager.setProjectAccess({ candidates: () => [], permitted: () => false });
    }
    assert.equal(f.reports().length, 0);
    if (change === 'rescope' || change === 'withdraw') {
      assert.throws(saved);
      assert.throws(() => board.assertCurrentArchive(sessionId, version));
    } else {
      assert.equal(detail().item.phase, 'active');
      assert.equal(saved().version, version);
      board.assertCurrentArchive(sessionId, version);
      assert.deepEqual(readArchivedDelivery(f.host.catalog.db, sessionId, version)?.bytes, reportPdf());
    }
  });
}

test('A04/A10 a later format cannot silently adopt a replaced stage, even with identical bytes', async t => {
  const { builder, submit, workflow, artifact, workspace } = await priorityFixture(t);
  artifact(builder, 'report.pdf', reportPdf());
  submit({ path: 'report.pdf', items: ['PDF'] });
  const first = workflow.summary(builder)?.partial?.[0];
  assert.ok(first);
  renameSync(join(workspace,'report.pdf'), join(workspace,'old.pdf'));
  writeFileSync(join(workspace,'report.pdf'), reportPdf());
  artifact(builder, 'report.csv', 'day,total\n1,2\n');
  assert.throws(() => submit({ path: 'report.csv', items: ['CSV'] }), /阶段成果已变更/);
  assert.equal(workflow.row(builder)?.candidate, undefined);
  assert.deepEqual(workflow.summary(builder)?.partial, [first]);
});

test('A04/A06 a saved priority file cannot prevent submitting a separate copy after a conflict', async t => {
  const f = await priorityFixture(t);
  const { builder, submit, workflow, owner } = f;
  const decisions = new PersonalDecisionService(id => id === owner.id);
  f.manager.setDecisionService(decisions);
  const first = { path: 'report.pdf', items: ['PDF'] };
  f.artifact(builder, first.path, reportPdf());
  submit(first);
  const version = workflow.summary(builder)?.partial?.[0].version;
  assert.ok(version);
  f.tool(builder,{ op:'conflict', version:2, files:[first] });
  f.finish(builder.sessionId);
  const [decision] = decisions.pending(owner.id);
  await decisions.resolve(owner.id, decision.id, decision.token, { kind:'choice', choiceId:'isolate' });
  f.consume(builder.sessionId);
  f.adopt(builder, ['PDF', 'CSV'], 2);
  assert.equal(workflow.canPublishPaths(builder,[first.path]),false);
  const verify = createPiTools({ workspace: f.workspace, authorize: async () => true })
    .find((tool) => tool.name === 'verify_deliverable')!;
  const result = await verify.execute(randomUUID(), { path: first.path }, new AbortController().signal, undefined, undefined as never);
  const receipt = result.content.find((item) => item.type === 'text');
  assert.ok(receipt?.type === 'text' && !result.isError);
  f.addTool(builder, { tool: 'verify_deliverable', text: receipt.text });
  assert.throws(() => submit(first), /独立版本/);
  f.artifact(builder,'copy.pdf',reportPdf());
  f.artifact(builder,'report.csv','day,total\n1,2\n');
  submit({path:'copy.pdf', items:['PDF']}, {path:'report.csv', items:['CSV']});
  assert.deepEqual(workflow.row(builder)?.candidate?.version.paths, ['copy.pdf', 'report.csv']);
  assert.deepEqual(readFileSync(join(f.workspace, first.path)),reportPdf());
  assert.equal(workflow.summary(builder)?.partial,undefined);
  assert.equal(workflow.summary(builder)?.preserved?.[0].version,version);
  assert.deepEqual(readArchivedDelivery(f.host.catalog.db,builder.sessionId,version)?.bytes,reportPdf());
  assert.equal(f.reports().length,0);
});

test('A04 a support file or an earlier requirement does not stand in for a priority output', async (t) => {
  const f = await priorityFixture(t);
  const { builder, checker, submit, workflow } = f;
  f.artifact(builder, 'report.mjs', 'export const total = 2;\n');
  submit({ path: 'report.mjs', items: ['PDF'] });
  assert.deepEqual(workflow.summary(builder)?.outstanding, ['PDF', 'CSV']);
  assert.deepEqual(workflow.row(builder)?.priorityStage?.files, []);
  f.artifact(builder, 'report.pdf', reportPdf());
  submit({ path: 'report.pdf', items: ['PDF'] });
  assert.deepEqual(workflow.row(builder)?.priorityStage?.files.map((file) => file.path), ['report.pdf']);

  f.consume(builder.sessionId, f.send(builder.sessionId, '先交付 CSV'));
  f.adopt(builder, ['PDF', 'CSV'], 3);
  f.consume(checker.sessionId);
  f.adopt(checker, ['PDF', 'CSV'], 3);
  assert.equal(workflow.row(builder)?.version, 3);
  assert.deepEqual(workflow.row(builder)?.priorityStage?.files, []);
  assert.equal(workflow.summary(builder)?.partial, undefined);
  assert.equal(f.reports().length, 0);
});

for (const stage of ['awaiting-review', 'awaiting-publication', 'published'] as const)
for (const priorVersion of [undefined, 1]) {
  test('A10/A12 reopening a profile with a legacy PDF check at ' + stage + ' (v' + (priorVersion ?? 0) + ')', async (t) => {
    const f = fixture(t);
    const { builder, checker } = await f.paired();
    f.adopt(builder); f.adopt(checker);
    f.consume(builder.sessionId, f.send(builder.sessionId, '这版只做 PDF'));
    f.adopt(builder, ['PDF'], 2);
    f.consume(checker.sessionId);
    f.adopt(checker, ['PDF'], 2);
    f.finish(checker.sessionId);

    const bytes = reportPdf();
    const path = 'report.pdf';
    f.artifact(builder, path, bytes);
    f.tool(builder, { op: 'submit', version: 2, files: [{ path, items: ['PDF'] }] });
    f.finish(builder.sessionId);
    const pdfTool = createPiTools({ workspace: f.workspace, authorize: async () => true })
      .find((tool) => tool.name === 'verify_deliverable');
    assert.ok(pdfTool);
    async function verifyPdf() {
      f.consume(checker.sessionId);
      const receipt = await pdfTool!.execute(randomUUID(), { path }, undefined, undefined, undefined as never);
      const result = receipt.content.find((item) => item.type === 'text');
      assert.ok(result?.type === 'text' && !receipt.isError);
      f.addTool(checker, { tool: 'verify_deliverable', text: result.text });
      f.finish(checker.sessionId);
    }
    await verifyPdf();
    await f.workflow.inspect(builder);

    const original = f.workflow.row(builder)!;
    assert.ok(original.check?.evidenceVersion);
    const [archive] = original.archived;
    assert.ok(archive);
    if (stage !== 'awaiting-review') {
      f.reviewWake();
      await f.inspect(builder); await f.approve(builder);
      await f.inspect(checker); await f.approve(checker);
      assert.equal(builder.status, 'done');
      assert.equal(checker.status, 'done');
    }
    if (stage === 'published') {
      f.finish(f.owner.id);
      await nextTurn();
      assert.equal(f.reports().length, 1);
    }

    const db = f.host.catalog.db;
    const legacy = structuredClone(original);
    if (priorVersion === undefined) delete legacy.check!.evidenceVersion;
    else legacy.check!.evidenceVersion = priorVersion;
    const encoded = JSON.stringify(legacy);
    db.prepare('UPDATE pi_delivery_revisions SET data=? WHERE delivery_id=? AND revision=?')
      .run(encoded, legacy.id, legacy.version);
    const [buildRun, checkRun, checkCommand] = [builder.current, checker.current, f.input(checker.sessionId).id];
    const publishedReports = f.reports();

    const workflow = new DeliveryWorkflow(Reflect.get(f.workflow, 'host'));
    Reflect.set(f.manager, 'workflow', workflow);
    const row = workflow.row(builder)!;
    assert.equal(row.check?.evidenceVersion, priorVersion);
    if (stage === 'published') {
      f.manager.reconcileDeliveries();
      assert.equal(await workflow.confirmPublication(builder), false);
      assert.deepEqual(f.reports(), publishedReports);
      assert.equal(JSON.stringify(row), encoded);
      assert.equal(f.input(checker.sessionId).id, checkCommand);
      assert.equal(checker.current, checkRun);
    } else {
      assert.equal(workflow.summary(builder)?.verified, undefined);
      if (stage === 'awaiting-review') {
        let running = true;
        t.mock.method(f.host.jobs, 'active', (id: string) => running && id === builder.sessionId);
        f.manager.reconcileDeliveries();
        assert.equal(f.input(checker.sessionId).id, checkCommand);
        assert.deepEqual(row.archived, [archive]);
        running = false;
        f.manager.reconcileDeliveries();
      } else {
        assert.equal(await workflow.confirmPublication(builder), false);
      }
      assert.notEqual(checker.current, checkRun);
      const rerun = f.input(checker.sessionId);
      assert.notEqual(rerun.id, checkCommand);
      assert.match(rerun.text, /重新执行实际核验/);
      assert.deepEqual(row.archived, []);
      assert.equal(row.check, undefined);
      assert.equal(row.version, legacy.version);
      assert.equal(f.reports().length, 0);
      f.manager.reconcileDeliveries();
      assert.equal(f.input(checker.sessionId).id, rerun.id);
      await verifyPdf();
      await workflow.inspect(builder);
      assert.ok(workflow.row(builder)?.check?.evidenceVersion);
      assert.deepEqual(row.archived, [archive]);
    }
    assert.equal(builder.current, buildRun);
    assert.deepEqual(readArchivedDelivery(db, builder.sessionId, archive.version)?.bytes, bytes);
  });
}


test('A10/A11 exact PDF readback uses archived bytes, then rechecks authority after parsing', async (t) => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  const path='report.pdf';
  writeFileSync(join(f.workspace,path),reportPdf());
  const [original]=archiveDeliveryVersion(f.host.catalog.db,
    {deliveryId:'case',version:1,requirement:'Export'},
    {taskId:docs.id,sessionId:docs.sessionId,runId:docs.current!},captureDeliveryVersion(f.workspace,[path]));
  docs.files.unshift(original);
  writeFileSync(join(f.workspace,path),'overwritten');
  const request={taskId:docs.id,version:original.version,pdfPage:1};
  const reply=await f.call('task_inspect',request) as {
    archivedFile?: {sha256:string;preview?:Awaited<ReturnType<typeof import('../src/pi/delivery-evidence').previewArchivedDelivery>>};
  };
  assert.ok(reply.archivedFile?.preview?.kind==='pdf');
  assert.equal(reply.archivedFile.sha256,original.sha256);
  assert.equal(reply.archivedFile.preview.pages[0].text,'Export');
  assert.ok(!('bytes' in reply.archivedFile));
  await assert.rejects(f.call('task_inspect',{...request,taskId:check.id}));
  await assert.rejects(f.call('task_inspect',{...request,pdfPage:2}),/页码/);
  await assert.rejects(f.call('task_inspect',{...request,version:undefined}),/归档/);
  const pending=f.call('task_inspect',request);
  f.manager.revokeProjectParticipation(f.owner.id,{sessionId:docs.sessionId});
  await assert.rejects(pending,/变化/);
  await assert.rejects(f.call('task_inspect',request));
});

for (const variant of ['unchanged', 'replaced', 'same bytes', 'removed', 'legacy receipt'] as const) {
  test('A10 an ordinary batch reports the live file version · ' + variant, async (t) => {
    const f = fixture(t);
    const { docs, check } = await f.ordinaryPair();
    const fileName = 'guide.md';
    const path = join(f.workspace, fileName);
    const original = '经核验的说明';
    const replacement = '用户稍后编辑的说明';
    f.artifact(docs, fileName, original);
    f.artifact(check, 'verification.md', '同批独立工作成果');
    f.finish(docs.sessionId);
    f.finish(check.sessionId);
    f.reviewWake();
    await f.inspect(docs);
    await f.approve(docs);
    const reviewed = docs.personalReview?.files[0];
    assert.ok(reviewed?.version && docs.acceptedVersion);
    assert.equal(docs.status, 'done');
    assert.equal(check.status, 'review');
    assert.equal(f.reports().length, 0);

    if (variant === 'replaced' || variant === 'same bytes') {
      const temporary = join(f.workspace, 'replacement.md');
      writeFileSync(temporary, variant === 'replaced' ? replacement : original);
      renameSync(temporary, path);
    } else if (variant === 'removed') {
      rmSync(path);
    } else if (variant === 'legacy receipt') {
      docs.acceptedVersion = undefined;
    }
    await f.inspect(check);
    await f.approve(check);
    assert.equal(f.reports().length, 0);
    const ids = [f.owner.id, docs.sessionId, check.sessionId];
    const sends = () => ids.map((id) => f.runner(id).outgoing.filter((cmd) => cmd.type === 'send').length);
    const initialSends = sends();
    f.finish(f.owner.id, '内部协调结束。');
    f.manager.reconcileDeliveries();
    f.manager.reconcileDeliveries();
    assert.deepEqual(sends(), initialSends);
    assert.equal(f.host.pending(f.owner.id).length, 0);
    const reports = f.reports();
    assert.equal(reports.length, 1);
    const [message] = reports;
    const unchanged = variant === 'unchanged';
    assert.match(message.text, unchanged ? /^已完成并核对/ : /^本次交付部分完成/);
    if (!unchanged) {
      assert.match(message.text, /当前版本待核对/);
      assert.equal(docs.acceptedVersion, undefined);
    }
    assert.equal(docs.status, unchanged ? 'done' : 'failed');
    assert.equal(docs.runs[0].status, docs.status);
    assert.equal(check.status, 'done');
    assert.deepEqual(message.personalDelivery?.items.map((item) => [item.status ?? 'done', item.files[0].path]), [
      [docs.status, fileName], ['done', 'verification.md'],
    ]);
    assert.equal(message.personalDelivery?.items[0].files[0].version, reviewed.version);

    const board = new PersonalBoardService(new LocalReviewStore(f.base), {
      enabled: () => true,
      snapshot: () => ({ assistantId: f.owner.id, sessions: f.host.catalog.list(), tasks: f.manager.list(), matters: [] }),
      messages: (sessionId) => f.host.view(sessionId).messages,
      reports: () => f.manager.personalFeedback(f.owner)?.reports ?? [],
    });
    const preview = board.handle({ op: 'reportFile', ownerId: f.owner.id, itemId: docs.matterId, reportId: message.id,
      sessionId: docs.sessionId, path: fileName, version: reviewed.version });
    assert.deepEqual(preview, { kind: 'text', text: original, truncated: false,
      sessionId: docs.sessionId, path: fileName, version: reviewed.version });
    if (variant === 'removed') assert.equal(existsSync(path), false);
    else assert.equal(readFileSync(path, 'utf8'), variant === 'replaced' ? replacement : original);
  });
}

test('A10 printing node test help is not independent verification of a real file', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-audit-test-help-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, 'report.md'), 'Delivery');
  const before = captureDeliveryVersion(base, ['report.md']);
  const text = execFileSync(process.execPath, ['--test', '--help'], { encoding: 'utf8' });
  const check = await recordDeliveryCheck({
    scope: { deliveryId: 'case', version: 1, requirement: 'report.md' },
    checker: { taskId: 'checker', sessionId: 'checker-session', runId: 'checker-run' },
    before,
    messages: [{
      id: 'help', callId: 'help', at: Date.now(), role: 'tool', tool: 'run_shell', text,
      command: 'node --test --help', cwd: '.', exitCode: 0, outcome: 'ok',
    }],
  });
  assert.ok(check.problems.length, 'actual command exits successfully without executing any tests');
});

test('A09 a prior scope shell publication is refused after the other Work member changes the scope', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const prior = f.input(builder.sessionId);
  const change = f.send(checker.sessionId, '这版只做 PDF');
  f.consume(checker.sessionId, change);
  assert.deepEqual(f.workflow.row(builder)?.required, ['PDF']);
  f.receive(builder.sessionId, { type: 'projectCommit', id: 'old', revision: prior.revision!, changed: true });
  const runner = (Reflect.get(f.host, 'live') as Map<string, { outgoing: ToWorker[] }>).get(builder.sessionId)!;
  const answer = runner.outgoing.findLast((command) => command.type === 'answer' && command.id === 'old');
  assert.equal(answer?.type === 'answer' && answer.value, false);
});

for (const missing of [false, true]) {
  test('A08/A12 consumption recovery ' + (missing ? 'requires the raw Pi entry' : 'uses the exact current receipt once'), async (t) => {
    const f = fixture(t);
    const request = f.request();
    f.consume(f.owner.id, request);
    const created = await f.create();
    const builder = f.records.get(created.taskId)!;
    const command = f.input(builder.sessionId);
    const inputConsumed = f.host.extension.inputConsumed;
    f.host.extension.inputConsumed = () => { throw Error('loss immediately after command consumed commit'); };
    assert.throws(() => f.consume(builder.sessionId), /loss immediately/);
    f.host.extension.inputConsumed = inputConsumed;
    const received = f.host.view(builder.sessionId).messages.findLast((message) => message.role === 'user')!;
    assert.equal(received.text, command.text);
    assert.equal(f.host.catalog.db.prepare('SELECT state FROM commands WHERE id=?').get(command.id)?.state, 'consumed');
    if (missing) {
      const live = Reflect.get(f.host, 'live').get(builder.sessionId) as { messages: Message[] };
      live.messages = live.messages.filter((message) => message.id !== received.id);
    }
    f.workflow.reconcile();
    f.workflow.reconcile();
    const row = f.workflow.row(builder)!;
    const member = row.members.find((item) => item.role === 'build')!;
    assert.equal(member.state, missing ? 'unknown' : 'received');
    assert.equal(member.entryId, missing ? undefined : received.id);
    assert.equal(
      f.host.catalog.db.prepare('SELECT count(*) AS count FROM commands WHERE sid=?').get(builder.sessionId)?.count, 1,
    );
  });
}

test('A07 an active Work inquiry does not inherit permission to change the delivery', async (t) => {
  const f = fixture(t);
  const { builder } = await f.paired();
  f.adopt(builder);
  assert.equal(f.workflow.canAct(builder, 'write', 'write'), true);
  const request = f.send(builder.sessionId, 'Excel 做到哪了？');
  f.consume(builder.sessionId, request);
  assert.equal(f.workflow.canAct(builder, 'write', 'write'), false, 'a query is read-only');
  assert.equal(f.workflow.row(builder)?.version, 1);
});

for (const idle of [false, true]) {
  test('A03 an explicit Work scope directive reaches both exact members ' + (idle ? 'during review' : 'during execution'), async (t) => {
    const f = fixture(t);
    const { builder, checker } = await f.paired();
    f.adopt(builder);
    f.adopt(checker);
    if (idle) f.finish(builder.sessionId);
    const request = f.send(builder.sessionId, '这版只做 PDF');
    f.consume(builder.sessionId, request);
    assert.equal(f.workflow.row(builder)?.version, 2);
    assert.deepEqual(f.workflow.row(builder)?.required, ['PDF']);
    assert.equal(f.workflow.row(builder)?.delegationId, request);
    assert.equal(builder.delegationId, checker.delegationId);
    assert.equal(f.records.size, 2);
    f.consume(checker.sessionId);
    f.adopt(checker, ['PDF'], 2);
    assert.equal(f.workflow.row(builder)?.members.find((member) => member.role === 'check')?.state, 'adopted');
  });
}

test('A12 a retry of a stopped paired task must preserve its delivery binding or fail before admission', async (t) => {
  const f = fixture(t);
  const { builder } = await f.paired();
  f.adopt(builder);
  f.receive(builder.sessionId, { type: 'settled', aborted: true });
  const prior = builder.current;
  const commandCount = f.host.catalog.db.prepare('SELECT count(*) AS count FROM commands WHERE sid=?').get(builder.sessionId)?.count;
  let refused = false;
  try {
    f.manager.control({ type: 'task', taskId: builder.id, op: 'retry' });
  } catch {
    refused = true;
  }
  if (refused) {
    assert.equal(builder.current, prior);
    assert.equal(f.host.catalog.db.prepare('SELECT count(*) AS count FROM commands WHERE sid=?').get(builder.sessionId)?.count, commandCount);
  } else {
    const row = f.workflow.row(builder)!;
    assert.equal(builder.delegationId, row.delegationId, 'retry cannot migrate only one half of the paired delivery');
    f.consume(builder.sessionId);
    assert.doesNotThrow(() => f.tool(builder, { op: 'status' }));
  }
});

test('A03 the preceding settlement cannot hide the exact consumed entry of a new steer', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const change = f.send(builder.sessionId,'这版只做 PDF');
  // The previous worker response settled after enqueue but before this user entry.
  f.finish(builder.sessionId);
  assert.equal(f.host.catalog.queueItem(change,builder.sessionId)?.status,'uncertain');
  f.receive(builder.sessionId,{ type:'started' });
  f.consume(builder.sessionId,change);
  const row = f.workflow.row(builder)!;
  assert.deepEqual(row.required,['PDF']);
  assert.equal(row.version,2);
  f.adopt(builder,['PDF'],2);
  assert.equal(row.members.find((m) => m.role === 'build')?.state,'adopted');
  f.manager.reconcileDeliveries();
  assert.equal(f.workflow.row(builder)?.version,2);
});

test('the new Work session receives current formatting only, even if the model omits the optional lookup',async t=>{
  const f=fixture(t);
  const reads:string[]=[];
  let active=true;
  f.manager.setCollaborationTemplateReader((_owner,turn,args)=>{
    reads.push(turn.workspace!);
    assert.equal(args.kind,'report');
    return {found:true,template:{kind:'report',layout:'table',sections:['事项','变化','当前状态','下一步'],
      checks:['核对本次产物'],sourceMatterId:'private-archived-matter',reason:'不应转交的旧信息'}};
  },(owner,workspace,kind)=>owner===f.owner.id&&workspace===f.workspace&&kind==='report'&&active);
  async function run(text:string, disable=false){
    const id=f.send(f.owner.id,text);
    if (active && !text.includes('表头为')) assert.match(f.input(f.owner.id).context??'',/confirmedTemplate/);
    if (disable) active=false;
    f.consume(f.owner.id,id);
    const value=await f.call('task_create',{title:'本周报告',goal:'交付本周报告'});
    assert.ok('taskId' in value && typeof value.taskId==='string');
    const task=f.records.get(value.taskId)!;
    f.finish(f.owner.id);
    return f.input(task.sessionId).context??'';
  }
  const context=await run('请整理这周的项目周报，保存为本周周报.md。');
  assert.match(context,/事项.*变化.*当前状态.*下一步/);
  assert.doesNotMatch(context,/private-archived-matter|不应转交的旧信息/);
  assert.doesNotMatch(await run('请生成周报，表头为工作、责任人。'),/事项.*变化.*当前状态.*下一步/);
  assert.doesNotMatch(await run('请写一份周报。',true),/事项.*变化.*当前状态.*下一步/);
  assert.deepEqual(reads,[f.workspace]);
});

for (const disabled of [false,true]) {
  test('confirmed report preferences resolve when the original missing file arrives · disabled='+disabled,async t=>{
    const f=fixture(t);
    let enabled=true,reads=0;
    const service=new PersonalDecisionService(id=>id===f.owner.id);
    f.manager.setDecisionService(service);
    f.manager.setCollaborationTemplateReader(()=>{
      reads++;
      return {found:true,template:{kind:'report',layout:'table',sections:['事项','变化','当前状态','下一步'],
        checks:[],sourceMatterId:'archived-matter',reason:'private'}};
    },()=>enabled);
    const text='请根据流水.csv 整理周报，保存为新周报.md。';
    f.consume(f.owner.id,f.send(f.owner.id,text));
    await f.call('task_create',{title:'出周报',goal:text,outputPaths:['新周报.md']});
    const [card]=service.pending(f.owner.id);
    assert.ok(card);assert.equal(reads,0);
    f.finish(f.owner.id);enabled=!disabled;
    writeFileSync(join(f.workspace,'流水.csv'),'id,qty\n1,1\n');
    await service.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'ready'});
    const [task]=f.records.values();
    const context=f.input(task.sessionId).context??'';
    assert.equal(reads,disabled?0:1);
    assert.equal(context.includes('当前状态'),!disabled);
    assert.equal(context.includes('直接按路径 read ["流水.csv"]'),!disabled);
    assert.doesNotMatch(context,/archived-matter/);
  });
}

const sequential = '请在第一个项目写一份 product.json。核对好后交给第二个项目，按契约生成 页面说明.md。只能使用本地文件工具。';
test('R3 incorrect JSON structure cannot release the consumer even with a valid integrated file and matching hash',async t=>{
  const f=fixture(t);
  const workspace=join(f.base,'页面');
  mkdirSync(workspace);
  const projects=[f.workspace,workspace];
  f.manager.setProjectAccess({candidates:()=>projects,permitted:(owner,path)=>owner===f.owner.id&&projects.includes(path)});
  const input=sequential.replace('product.json。','product.json，根节点必须是一个 JSON 对象，不能套数组。只保留 field、label、unit、example 四项，前三项用字符串，example 用数字。');
  const matterId=f.manager.createMatter({type:'createMatter',id:f.owner.id,requestId:randomUUID(),title:'商品字段',
    projects,files:[],dispatch:false,goal:input});
  const requestId=randomUUID();
  f.manager.input({type:'send',id:f.owner.id,requestId,matterId,text:input});
  f.consume(f.owner.id,requestId);
  const answer=await f.call('task_create',{title:'数据',goal:'写 product.json',projectIndex:1,outputPaths:['product.json'],noTerminal:true});
  assert.ok('taskId' in answer&&typeof answer.taskId==='string');
  const parent=f.records.get(answer.taskId)!;
  assert.deepEqual(parent.jsonShape?.types,{field:'string',label:'string',unit:'string',example:'number'});
  await f.call('task_create',{title:'说明',goal:'生成 页面说明.md',projectIndex:2,outputPaths:['页面说明.md'],
    noTerminal:true,dependsOn:[{taskId:parent.id,path:'product.json'}]});
  const consumer=[...f.records.values()].find(task=>task.workspace===workspace)!;
  f.finish(f.owner.id);
  f.consume(parent.sessionId);
  f.artifact(parent,'product.json',JSON.stringify({fields:[{field:'amount',label:'金额',unit:'CNY',example:16}]}));
  f.finish(parent.sessionId);
  f.reviewWake();
  await f.inspect(parent);
  await assert.rejects(f.approve(parent),/根对象/);
  f.manager.reconcileDeliveries();
  assert.equal(consumer.dependency?.state,'waiting');
  assert.equal(consumer.runs.length,0);
  assert.equal(f.reports().length,0);
});
test('only explicit numbered transfers of two exact names constrain handoff admission',()=>{
  assert.deepEqual(orderedHandoff(sequential),{source:'product.json',destination:'页面说明.md'});
  for(const text of ['如果'+sequential,'下次'+sequential,'等我确认后，'+sequential,'例如'+sequential,'不要交给第二个项目。'+sequential,
    sequential.replace('交给','检查'),sequential.replace('第二个项目','另一个项目'),sequential.replace('product.json','../product.json'),
    '请在第一个项目写 product.json。不要把它交给第二个项目生成 page.md。',
    '请在第一个项目写 product.json。交给第二个项目生成 page.md 这一步先别做。',
    '请在第一个项目写 product.json。旧要求是『交给第二个项目生成 page.md』，本轮停止第二步。',
    '请在第一个项目写 product.json。在第二个项目独立生成 page.md。最后交给我。',
    sequential.replace('页面说明.md','package.sh'),sequential+'还要写一份 第二份.md。'])assert.equal(orderedHandoff(text),undefined,text);
});
for (const mode of ['registered','omitted','stopped','revoked','changed'] as const) {
  test('R3 the full handoff is registered in the initiating turn only · '+mode,async t=>{
    const f=fixture(t);
    const workspace=join(f.base,'下游');
    mkdirSync(workspace);
    const projects=[f.workspace,workspace];
    f.manager.setProjectAccess({candidates:()=>projects,permitted:(owner,path)=>owner===f.owner.id&&projects.includes(path)});
    const matterId=f.manager.createMatter({type:'createMatter',id:f.owner.id,requestId:randomUUID(),title:'接口与页面',
      projects,files:[],dispatch:false,goal:sequential});
    const requestId=randomUUID();
    f.manager.input({type:'send',id:f.owner.id,requestId,matterId,text:sequential});
    f.consume(f.owner.id,requestId);
    const create={title:'前置契约',goal:'生成 product.json',projectIndex:1,outputPaths:['product.json'],noTerminal:true};
    const downstream={title:'落实页面',goal:'按 product.json 生成 页面说明.md',projectIndex:2,outputPaths:['页面说明.md'],noTerminal:true};
    await assert.rejects(f.call('task_create',downstream),/dependsOn/);
    const answer=await f.call('task_create',create);
    assert.ok('taskId' in answer && typeof answer.taskId==='string' && 'registerNow' in answer);
    const parent=f.records.get(answer.taskId)!;
    const args={...downstream,dependsOn:[{taskId:parent.id,path:'product.json'}]};
    if(mode==='registered')await f.call('task_create',args);
    if(mode==='revoked')f.manager.setProjectAccess({candidates:()=>[f.workspace],permitted:(_id,path)=>path===f.workspace});
    if(mode==='changed')f.manager.updateMatter({type:'updateMatter',id:f.owner.id,matterId,patch:{projects:[f.workspace]}});
    if(mode==='stopped')f.receive(f.owner.id,{type:'settled',aborted:true});
    else f.finish(f.owner.id);
    if(mode==='stopped'||mode==='revoked'||mode==='changed') {
      assert.equal(f.records.size,1);
      assert.equal(f.reports().length,0);
      return;
    }
    if(mode==='omitted'){
      assert.equal(f.records.size,1);
      f.consume(parent.sessionId);
      const bytes='{"field":"Price"}';
      writeFileSync(join(f.workspace,'product.json'),bytes);
      f.addTool(parent,{tool:'write',file:'product.json',applied:true,after:bytes,afterHash:createHash('sha256').update(bytes).digest('hex')});
      f.finish(parent.sessionId);
      f.reviewWake();
      await f.inspect(parent);
      await f.approve(parent);
      await assert.rejects(f.call('task_create',args),/后台/);
      f.finish(f.owner.id);
      assert.equal(f.records.size,1);
      assert.equal(parent.status,'failed');
      assert.equal(f.reports().length,1);
      assert.match(f.reports()[0].text,/交接未完成/);
      return;
    }
    const child=[...f.records.values()].find(t=>t.workspace===workspace)!;
    assert.ok(child);
    assert.equal(f.records.size,2);
    assert.equal(child.dependency?.state,'waiting');
    assert.equal(child.runs.length,0);
    assert.equal(child.noTerminal,true);
    assert.equal(child.dependency?.inputs[0]?.taskId,parent.id);
    assert.deepEqual(child.outputPaths,['页面说明.md']);
    f.consume(parent.sessionId);
    const bytes='{"field":"Price"}';
    writeFileSync(join(f.workspace,'product.json'),bytes);
    f.addTool(parent,{tool:'write',file:'product.json',applied:true,after:bytes,afterHash:createHash('sha256').update(bytes).digest('hex')});
    f.finish(parent.sessionId);
    f.reviewWake();
    await f.inspect(parent);
    await f.approve(parent);
    await assert.rejects(f.call('task_create',args),/后台/);
    f.finish(f.owner.id);
    f.manager.reconcileDeliveries();
    assert.equal(child.dependency?.state,'pinned');
    assert.equal(child.runs.length,1);
    assert.equal(f.reports().length,0);
    f.consume(child.sessionId);
    const result='字段 Price';
    writeFileSync(join(workspace,'页面说明.md'),result);
    f.addTool(child,{tool:'write',file:'页面说明.md',applied:true,after:result,afterHash:createHash('sha256').update(result).digest('hex')});
    f.finish(child.sessionId);
    f.reviewWake();
    await f.inspect(child);
    await f.approve(child);
    f.finish(f.owner.id);
    assert.equal(f.reports().length,1);
    const final=f.reports()[0];
    assert.match(final.text,/已完成交接。后续项目收到的是已核验的「product.json」快照/);
    const input=final.personalDelivery?.items.find(i=>i.taskId===child.id)?.received;
    assert.equal(input?.taskId,parent.id);
    assert.equal(input?.sha256,createHash('sha256').update(bytes).digest('hex'));
    assert.equal(input?.version,parent.personalReview?.files[0]?.version);
    assert.doesNotMatch(JSON.stringify(input),/token|workspace|authority/);
  });
}

async function handoff(t: TestContext) {
  const f = fixture(t);
  const workspace = join(f.base,'前端项目');
  mkdirSync(workspace);
  const projects = [f.workspace,workspace];
  const contents = '{"format":"pdf","fields":["price"]}';
  f.manager.setProjectAccess({candidates:()=>projects,permitted:(id,path)=>id===f.owner.id && projects.includes(path)});
  const matterId = f.manager.createMatter({type:'createMatter',id:f.owner.id,requestId:randomUUID(),title:'数据接口',
    projects,files:[],dispatch:false,goal:'接口项目交出文件给前端。'});
  const requestId = randomUUID();
  f.manager.input({type:'send',id:f.owner.id,requestId,matterId,text:'先生成 contract.json 并核验，另一个项目用它生成 page.md。'});
  f.consume(f.owner.id,requestId);
  const create = async (args:Record<string,unknown>) => {
    const result = await f.call('task_create',args);
    assert.ok('taskId' in result && result.taskId);
    return f.records.get(result.taskId)!;
  };
  const parent = await create({title:'接口文件',goal:'生成 contract.json',projectIndex:1,outputPaths:['contract.json']});
  const options = {title:'前端页面',goal:'根据 contract.json 准备 page.md',projectIndex:2,outputPaths:['page.md'],
    dependsOn:[{taskId:parent.id,path:'contract.json'}]};
  const child = await create(options);
  const publish = async () => {
    f.consume(parent.sessionId);
    writeFileSync(join(parent.workspace,'contract.json'),contents);
    f.addTool(parent,{tool:'write',file:'contract.json',applied:true,after:contents,afterHash:createHash('sha256').update(contents).digest('hex')});
    f.finish(parent.sessionId,'已生成 contract.json。');
    await f.inspect(parent);
    await f.approve(parent);
  };
  const count = () => f.host.catalog.db.prepare('SELECT count(*) AS count FROM commands WHERE sid=?').get(child.sessionId)?.count;
  return {...f,parent,child,createTask:create,options,publish,contents,count};
}

async function readOnlyHandoffRevision(t: TestContext) {
  const f = await handoff(t);
  f.finish(f.owner.id);
  f.consume(f.parent.sessionId);
  f.artifact(f.parent, 'contract.json', f.contents);
  const [original] = f.parent.files;
  f.finish(f.parent.sessionId, '已生成接口契约。');
  f.reviewWake();
  await f.inspect(f.parent);
  await f.call('task_continue', { taskId: f.parent.id, text: '只读核对已有契约，复核字段。' });
  f.finish(f.owner.id);
  assert.equal(f.parent.runs[0].revisionOf, original.runId);
  assert.notEqual(f.parent.current, original.runId);
  f.consume(f.parent.sessionId);
  f.addTool(f.parent, { tool: 'read', file: 'contract.json', text: f.contents });
  f.finish(f.parent.sessionId, '已复核原文件，内容保持原样。');
  f.reviewWake();
  await f.inspect(f.parent);
  f.manager.reconcileDeliveries();
  assert.equal(f.count(), 0);
  assert.equal(f.child.dependency?.state, 'waiting');
  return { ...f, original };
}

test('R3 a read-only revision can accept the original file and release the same handoff', async (t) => {
  const f = await readOnlyHandoffRevision(t);
  const { original } = f;
  await f.approve(f.parent);
  assert.equal(f.parent.status, 'done');
  assert.equal(f.parent.personalReview?.runId, f.parent.current);
  assert.deepEqual(f.parent.personalReview?.files, [original]);
  assert.deepEqual(f.parent.files, [original]);
  f.finish(f.owner.id);
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.child.dependency?.state, 'pinned');
  assert.equal(f.count(), 1);
  assert.equal(f.child.dependency.pins?.[0]?.runId, f.parent.current);
  assert.equal(f.child.dependency.pins?.[0]?.fileRunId, original.runId);
  assert.equal(f.child.dependency.pins?.[0]?.version, original.version);
  assert.ok(f.input(f.child.sessionId).text.includes(f.contents));
  const command = f.consume(f.child.sessionId);
  assert.deepEqual(f.host.view(f.child.sessionId).messages.find((entry) => entry.id === command.entryId)?.materials,
    [{ name: 'contract.json', text: f.contents }]);
  f.artifact(f.child, 'page.md', '核对过的接口字段。');
  f.finish(f.child.sessionId, '已根据收到的接口编写页面说明。');
  f.reviewWake();
  await f.inspect(f.child);
  await f.approve(f.child);
  f.finish(f.owner.id);
  assert.equal(f.reports().length, 1);
  const [report] = f.reports();
  assert.match(report.text, /后续项目收到的是已核验的「contract.json」快照/);
  assert.deepEqual(report.personalDelivery?.items.find(({ taskId }) => taskId === f.child.id)?.received, {
    taskId: f.parent.id, runId: f.parent.current, fileRunId: original.runId,
    version: original.version, path: 'contract.json', sha256: createHash('sha256').update(f.contents).digest('hex'),
  });
});

for (const variant of ['unrelated run', 'different delegation', 'new file', 'different bytes', 'revoked'] as const) {
  test('R3 a read-only revision cannot release an unbound snapshot · ' + variant, async (t) => {
    const f = await readOnlyHandoffRevision(t);
    await f.approve(f.parent);
    const path = join(f.parent.workspace, 'contract.json');
    if (variant === 'unrelated run') f.parent.runs[0].revisionOf = undefined;
    else if (variant === 'different delegation') f.parent.runs[1].delegationId = randomUUID();
    else if (variant === 'new file') {
      const replacement = join(f.parent.workspace, 'replacement.json');
      writeFileSync(replacement, f.contents);
      renameSync(replacement, path);
    } else if (variant === 'different bytes') writeFileSync(path, '{"different":true}');
    else f.manager.revokeProjectParticipation(f.owner.id, { sessionId: f.parent.sessionId });
    f.finish(f.owner.id);
    f.manager.reconcileDeliveries();
    f.manager.reconcileDeliveries();
    assert.equal(f.child.dependency?.state, 'blocked');
    assert.equal(f.count(), 0);
    assert.equal(f.child.runs.length, 0);
    assert.equal(f.reports().length, 0);
  });
}

test('R3 explicit cross-project delivery waits for the exact reviewed version, transfers one frozen input and launches once', async (t) => {
  const f = await handoff(t);
  const {parent,child,options} = f;
  assert.equal(child.dependency?.state,'waiting');
  assert.equal(f.count(),0);
  assert.throws(()=>f.send(child.sessionId,'提前开始'),/前置/);
  assert.throws(()=>f.manager.control({type:'task',op:'retry',taskId:child.id}),/前置/);
  assert.equal((await f.createTask(options)).id,child.id);
  await assert.rejects(f.createTask({...options,projectIndex:1}),/前置/);
  await assert.rejects(f.createTask({...options,dependsOn:[{taskId:parent.id,path:'private.txt'}]}),/前置/);
  await assert.rejects(f.createTask({...options,dependsOn:[{taskId:parent.id,path:'contract.json',grant:true}]}),/前置/);
  assert.equal(f.records.size,2);
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),0);
  await f.publish();
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(child.dependency?.state,'pinned');
  assert.equal(f.count(),1);
  const command = f.input(child.sessionId);
  assert.ok(command.text.includes(f.contents));
  assert.equal(command.text.includes(f.workspace),false);
  assert.match(command.context??'',/事项参考资料/);
  assert.doesNotMatch(command.context??'',/接口项目交出文件给前端/);
  f.consume(child.sessionId);
  const session=f.host.catalog.get(child.sessionId);
  const entry=f.host.view(session.id).messages.find(m=>m.role==='user')!;
  assert.deepEqual(entry.materials,[{name:'contract.json',text:f.contents}]);
  const prompt={id:'same',kind:'question' as const,tool:'ask_user',title:'请再上传 contract.json，在哪里？',detail:''};
  assert.equal(f.manager.questionRedirect(session,prompt),undefined);
  assert.equal(f.manager.questionRedirect(session,{...prompt,title:'contract.json 缺少字段，是否要提供新的路径？'}),undefined);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(child.sessionId),true),true);
  writeFileSync(join(parent.workspace,'contract.json'),'{"altered":true}');
  assert.equal(f.manager.questionRedirect(session,prompt),undefined);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(child.sessionId),true),false);
  f.manager.reconcileDeliveries();
  assert.equal(child.dependency?.state,'blocked');
  assert.equal(f.count(),1);
});

for (const action of ['change','revoke','stop','remove-project']) {
  test('R3 no deferred launch after ' + action + ' between upstream review and release', async (t) => {
    const f = await handoff(t);
    await f.publish();
    if (action==='change') writeFileSync(join(f.parent.workspace,'contract.json'),'{"replaced":true}');
    if (action==='revoke') f.manager.revokeProjectParticipation(f.owner.id,{sessionId:f.parent.sessionId});
    if (action==='stop') f.manager.control({type:'task',taskId:f.child.id,op:'stop'});
    if (action==='remove-project') f.manager.updateMatter({
      type:'updateMatter',id:f.owner.id,matterId:f.parent.matterId,patch:{projects:[f.parent.workspace]},
    });
    f.manager.reconcileDeliveries();
    f.manager.reconcileDeliveries();
    assert.equal(f.child.dependency?.state,'blocked');
    assert.equal(f.count(),0);
    assert.throws(()=>f.manager.control({type:'task',op:'retry',taskId:f.child.id}),/前置/);
  });
}



test('A14 the task board and a reloaded report agree on a rejected draft without rewriting its history', async t => {
  const f = fixture(t);
  const goal = '请在报表助手项目把核对结果写到核对.md。';
  f.consume(f.owner.id, f.send(f.owner.id, goal));
  const created = await f.call('task_create', { title: '核对结果', goal, outputPaths: ['核对.md'] });
  assert.ok('taskId' in created && typeof created.taskId === 'string');
  const task = f.records.get(created.taskId)!;
  f.finish(f.owner.id);
  f.consume(task.sessionId);
  f.artifact(task, '核对.md', 'draft');
  f.finish(task.sessionId);
  f.reviewWake();
  const note = '全部通过。';
  await f.reject(task, note);
  f.finish(f.owner.id);
  const board = new PersonalBoardService(new LocalReviewStore(f.base), {
    enabled: () => true,
    snapshot: () => ({ assistantId: f.owner.id, sessions: f.host.catalog.list(), tasks: f.manager.list(), matters: [] }),
    messages: id => f.host.view(id).messages,
    reports: () => f.manager.personalFeedback(f.owner)?.reports ?? [],
  });
  const load = () => board.handle({ op: 'detail', ownerId: f.owner.id, itemId: task.matterId });
  const detail = load();
  assert.ok(detail && 'summary' in detail);
  assert.match(detail.summary, /未通过/);
  assert.doesNotMatch(detail.summary, /全部通过/);
  assert.equal(detail.item.phase, 'closed');
  assert.equal(detail.reports?.length, 1);
  assert.equal(detail.reports?.[0].outcome, 'failed');
  assert.equal(detail.reports?.[0].id, f.reports()[0].id);
  f.manager.reconcileDeliveries();
  assert.deepEqual(load(), detail);
  assert.equal(task.summary, note);
  assert.equal(f.reports()[0].personalDelivery?.items[0].summary, note);
  assert.equal(readFileSync(join(f.workspace, '核对.md'), 'utf8'), 'draft');
});

test('A14 a failed verdict with a confirmed write separates the review note from the reported result', async (t) => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  const note = '本文档可以验收。';
  f.artifact(docs, 'guide.md', 'draft');
  f.finish(docs.sessionId);
  f.finish(check.sessionId);
  f.reviewWake();
  await f.reject(docs, note);
  await f.inspect(check);
  await f.approve(check);
  f.finish(f.owner.id);
  const [report] = f.reports();
  assert.equal(f.reports().length, 1);
  assert.match(report.text, /部分完成[\s\S]+未通过[\s\S]+已写入 guide.md/);
  assert.doesNotMatch(report.text, /本文档可以验收/);
  const item = report.personalDelivery?.items.find(item => item.taskId === docs.id);
  assert.equal(item?.status, 'failed');
  assert.equal(item?.summary, note);
  const task = f.manager.list().find(task => task.id === docs.id)!;
  assert.equal(task.status, 'failed');
  assert.match(task.summary, /未通过/);
  assert.doesNotMatch(task.summary, /本文档可以验收/);
  assert.equal(task.runs.find(run => run.id === task.currentRunId)?.summary,task.summary);
  assert.equal(f.reports()[0].id, report.id);
});

test('A14 a failed review reports the confirmed write-back conflict even if the note omits it', async (t) => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  f.addTool(docs, { tool: 'run_shell', error: true, outcome: 'conflict', exitCode: 0,
    projectChange: { status: 'conflict', beforeVersion: 'before', changes: [], totalChanges: 1 } });
  f.finish(docs.sessionId);
  f.finish(check.sessionId);
  f.reviewWake();
  await f.reject(docs, '命令返回零。');
  await f.reject(check, '缺少必要的回归数据。');
  f.finish(f.owner.id);
  const [report] = f.reports();
  assert.match(report.text, /本次交付未完成[\s\S]+写回冲突/);
  assert.match(report.text, /缺少必要的回归数据/);
  assert.doesNotMatch(report.text, /命令返回零|已写入/);
  assert.match(f.manager.list().find(task => task.id === docs.id)!.summary, /写回冲突/);
});

test('A14 a known partial outcome is one report with separate reviewed and failed cards', async (t) => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  f.artifact(docs, 'guide.md', '已核对的说明');
  f.artifact(check, 'test-draft.md', '无法验收的草稿');
  f.finish(docs.sessionId);
  f.finish(check.sessionId);
  f.reviewWake();
  await f.inspect(docs);
  await f.approve(docs);
  await f.reject(check, '缺少必要的回归数据。');
  assert.equal(f.reports().length, 0, 'the same turn may still repair a rejection');
  f.finish(f.owner.id, '内部处理结束。');
  f.finish(f.owner.id, '重复的结算事件。');
  const reports = f.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /部分完成/);
  assert.doesNotMatch(reports[0].text, /^已完成并核对本次交付/);
  assert.match(reports[0].text, /已确认的文件变动[\s\S]+test-draft.md/);
  const cards = reportCards(f.host.view(f.owner.id).messages, f.manager.list()).get(reports[0].id);
  assert.deepEqual(cards?.map((card) => [card.status, card.files.map((file) => file.path)]), [
    ['done', ['guide.md']],
    ['failed', []],
  ]);
});

test('A14 a paired failure waits through an unresolved approval and then publishes once', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.finish(builder.sessionId);
  f.finish(checker.sessionId);
  f.reviewWake();
  await f.reject(builder, '开发未能生成本版成果。');
  await f.reject(checker, '没有可执行的独立验证。');
  const decisions = new PersonalDecisionService((owner) => owner === f.owner.id);
  f.manager.setDecisionService(decisions);
  const card = decisions.publish({
    ownerId: f.owner.id, key: 'pre-existing-decision', matterId: builder.matterId,
    title: '确认前次影响', detail: '需要核对审批后的回执。',
    choices: [{ id: 'confirm', label: '核对' }], current: () => true,
    resolve: () => 'uncertain', reconcile: () => 'resolved',
  })!;
  await decisions.resolve(f.owner.id, card.id, card.token, { kind: 'choice', choiceId: 'confirm' });
  f.finish(f.owner.id);
  assert.equal(f.reports().length, 0);
  await decisions.check(f.owner.id, card.id, card.token);
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  const reports = f.reports();
  assert.equal(reports.length, 1);
  assert.match(reports[0].text, /本次交付未完成/);
  assert.deepEqual(reports[0].personalDelivery?.items.map((item) => item.status), ['failed', 'failed']);
});

test('A14 an interrupted Personal review cannot finalize a provisional rejection', async (t) => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  f.finish(docs.sessionId);
  f.finish(check.sessionId);
  f.reviewWake();
  await f.reject(docs, '文档不完整。');
  await f.reject(check, '没有可复现记录。');
  f.receive(f.owner.id, { type: 'settled', aborted: true });
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length, 0);
});

test('A14 a single rejected paired member cannot finalize another member still in review', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.finish(builder.sessionId);
  f.finish(checker.sessionId);
  f.reviewWake();
  await f.reject(builder, '没有产出文件。');
  f.finish(f.owner.id);
  assert.equal(checker.status, 'review');
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length, 0);
});

for (const reason of ['work-stopped', 'hidden', 'revoked'] as const) {
  test('A14 a known peer failure does not close a ' + reason + ' delegation', async (t) => {
    const f = fixture(t);
    const { docs, check } = await f.ordinaryPair();
    if (reason === 'work-stopped') f.receive(docs.sessionId, { type: 'settled', aborted: true });
    else f.finish(docs.sessionId);
    f.finish(check.sessionId);
    f.reviewWake();
    if (reason !== 'work-stopped') {
      await f.inspect(docs);
      await f.approve(docs);
    }
    await f.reject(check, '没有可复现的结果。');
    if (reason === 'hidden')
      f.manager.setDecisionService(
        new PersonalDecisionService((owner) => owner === f.owner.id),
        (owner, id) => owner === f.owner.id && id === docs.sessionId,
      );
    if (reason === 'revoked')
      f.manager.revokeProjectParticipation(f.owner.id, { sessionId: docs.sessionId });
    f.finish(f.owner.id);
    f.manager.reconcileDeliveries();
    assert.equal(f.reports().length, 0);
  });
}

for (const unknown of [false, true]) {
  test('A14 a verified execution failure ' + (unknown ? 'stays quiet while an effect is unknown' : 'reports after coordination'), async (t) => {
    const f = fixture(t);
    const { docs, check } = await f.ordinaryPair();
    f.finish(docs.sessionId);
    if (unknown) f.addTool(check, { tool: 'mcp_call', outcome: 'unknown' });
    f.receive(check.sessionId, { type: 'settled', aborted: false, error: '读取测试样本失败。' });
    assert.equal(check.status, 'failed');
    f.manager.reconcileDeliveries();
    assert.equal(f.reports().length, 0);
    f.reviewWake();
    await f.inspect(docs);
    await f.approve(docs);
    f.finish(f.owner.id);
    f.manager.reconcileDeliveries();
    const reports = f.reports();
    assert.equal(reports.length, Number(!unknown));
    if (!unknown) {
      assert.match(reports[0].text, /读取测试样本失败/);
      assert.deepEqual(reports[0].personalDelivery?.items.map((item) => item.status ?? 'done'), ['done', 'failed']);
    }
  });
}

test('A12 duplicate pair creation returns both original task handles, never an unbound half',async(t)=>{
  const f=fixture(t);
  f.consume(f.owner.id,f.request());
  const first=await f.create();
  const second=await f.create();
  assert.equal(second.taskId,first.taskId);
  assert.equal(second.verification.taskId,first.verification.taskId);
  assert.equal(f.records.size,2);
  for(const record of f.records.values()) assert.equal(f.host.catalog.queue(record.sessionId).length,1);
  await assert.rejects(f.call('task_create',{title:'报表导出',goal:'实现报表导出',deliverables:['PDF']}),/已有交付/);
  f.manager.revokeProjectParticipation(f.owner.id,{sessionId:first.verification.sessionId});
  await assert.rejects(f.create(),/已有交付/);
  assert.equal(f.records.size,2);
});

test('A12 rollback after recording a new pair also discards the in-memory outbox',async(t)=>{
  const f=fixture(t);
  f.consume(f.owner.id,f.request());
  const register=f.workflow.register.bind(f.workflow);
  f.workflow.register=(...args)=>{ register(...args); throw Error('crash after register'); };
  await assert.rejects(f.create(),/crash after register/);
  f.manager.reconcileDeliveries();
  assert.equal(f.records.size,0);
  assert.equal(f.host.catalog.db.prepare('select count(*) as n from pi_delivery_revisions').get()?.n,0);
  f.workflow.register=register;
  const assigned=await f.create();
  assert.ok(assigned.verification);
  assert.equal(f.host.catalog.db.prepare('select count(*) as n from pi_delivery_revisions').get()?.n,1);
});

test('a no-terminal project can still use built-in file tools but not a command or a stale edit',async(t)=>{
  const f=fixture(t);
  const {builder}=await f.paired();
  f.adopt(builder);
  builder.runNoTerminal=true;
  const prior=f.input(builder.sessionId);
  const id=builder.sessionId;
  const runner=(Reflect.get(f.host,'live') as Map<string,{outgoing:ToWorker[]}>).get(id)!;
  for (const [token,file,revision,ok] of [
    ['cmd',false,prior.revision!,false],
    ['native-file',true,prior.revision!,true],
    ['old',true,prior.revision!-1,false],
  ] as const) {
    f.receive(id,{type:'projectCommit',id:token,revision,changed:true,...(file&&{file:true as const})});
    const reply=runner.outgoing.findLast((m)=>m.type==='answer'&&m.id===token);
    assert.ok(reply?.type==='answer');
    assert.equal(reply.value,ok);
  }
});


test('A06 preserve protects shared originals from direct edits and every path in a later Shell change',async(t)=>{
  const f=fixture(t);
  const decisions = new PersonalDecisionService((owner) => owner === f.owner.id);
  f.manager.setDecisionService(decisions);
  const {builder,checker}=await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const current=f.host.catalog.get(builder.sessionId);
  const target=join(f.workspace,'common.txt');
  const mine='original developer version';
  f.artifact(builder,'common.txt',mine);
  writeFileSync(target,'user changed this after the worker');
  assert.equal(f.manager.authorize(current,{kind:'approval',id:'other-edit',tool:'edit',risk:'write',
    title:'edit',detail:'unrelated',target,before:'user changed this after the worker'}),false);
  const [request]=decisions.pending(f.owner.id);
  assert.ok(request);
  assert.equal(decisions.count(f.owner.id),1);
  await decisions.resolve(f.owner.id,request.id,request.token,{kind:'choice',choiceId:'preserve'});
  f.consume(builder.sessionId);
  f.adopt(builder);
  assert.equal(decisions.count(f.owner.id),0);
  assert.equal(f.manager.canPublishProject(current,true),false);
  assert.equal(f.manager.canPublishProject(current,true,['unrelated.md','Common.txt']),false);
  assert.equal(f.manager.canPublishProject(current,true,['other.txt']),true);
  assert.equal(f.manager.authorize(current,{kind:'approval',id:'again',tool:'edit',risk:'write',title:'edit',detail:'',
    target,before:mine}),false);
  assert.equal(decisions.count(f.owner.id),0);
  assert.deepEqual(f.tool(builder,{op:'status'}).readOnlyPaths,['common.txt']);
});

test('R3 an existing uncommitted Git file cannot be silently edited by the joint delivery',async(t)=>{
  const f=fixture(t);
  const decisions=new PersonalDecisionService((id)=>id===f.owner.id);
  f.manager.setDecisionService(decisions);
  const {builder}=await f.paired();
  f.adopt(builder);
  const git=(...args:string[])=>execFileSync('/usr/bin/git',['-C',f.workspace,'-c','core.hooksPath=/dev/null',...args],{stdio:'ignore'});
  git('init','-q');
  const target=join(f.workspace,'login.ts');
  writeFileSync(target,'const x=1;');
  git('add','login.ts');
  git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','-c','commit.gpgsign=false','commit','-qm','baseline');
  const edit=(before:string)=>f.manager.authorize(f.host.catalog.get(builder.sessionId),{kind:'approval',id:randomUUID(),
    tool:'edit',risk:'write',title:'edit',detail:'',target,before});
  assert.equal(edit('const x=1;'),true);
  writeFileSync(target,'// user change\nconst x=1;');
  assert.equal(edit('// user change\nconst x=1;'),false);
  assert.equal(decisions.count(f.owner.id),1);
  assert.ok(decisions.pending(f.owner.id)[0].detail.includes('login.ts'));
});


test('A14 Personal keeps an immediately queued matter when the preceding review settles before consumption', async (t) => {
  const f = fixture(t);
  const owner = f.owner.id;
  const prior = f.send(owner,'上个委托');
  f.consume(owner,prior);
  const next = randomUUID();
  const matter = f.manager.createMatter({type:'createMatter',id:owner,requestId:next,title:'下一项',
    goal:'核对竞品资料。',projects:[],files:[],dispatch:true});
  f.finish(owner);
  assert.equal(f.host.catalog.queueItem(next,owner)?.status,'uncertain');
  f.receive(owner,{type:'started'});
  const actual = f.consume(owner,next);
  assert.equal(f.host.currentRequestId(owner),next);
  assert.equal(f.host.currentUserEntryId(owner),actual.entryId);
  assert.equal(f.host.currentInput(owner),actual.text);
  const created = await f.call('task_create',{title:'核对资料',goal:'核对竞品资料。'});
  assert.ok('taskId' in created && typeof created.taskId === 'string');
  assert.equal(f.records.get(created.taskId)?.matterId,matter);
  assert.equal(f.records.get(created.taskId)?.delegationId,next);
  assert.equal(f.host.catalog.queue(owner).length,0);
  assert.equal(f.records.size,1);
});

for (const mode of ['missing entry','other request','background','discarded','idle','other text','rejected','aborted']) {
  test('A14 Personal cannot regain user authority from an uncertain ' + mode, async (t)=>{
    const f=fixture(t);
    const owner=f.owner.id;
    const id=f.send(owner,'下一项','followUp');
    f.finish(owner);
    const entryId=randomUUID();
    if (mode==='discarded') f.host.catalog.mark(id,owner,'discarded');
    if (mode==='rejected') f.receive(owner,{type:'ack',id,status:'rejected',error:'未收取'});
    if (mode==='aborted') f.receive(owner,{type:'settled',aborted:true});
    if (mode!=='idle') f.receive(owner,{type:'started'});
    if (mode!=='missing entry') f.receive(owner,{type:'message', message:{
      id:entryId,entryId,role:'user',text:mode==='other text'?'前一项':'下一项',at:Date.now(),
      personalTurn:{requestId:mode==='other request'?randomUUID():id, kind:mode==='background'?'coordination':'user'},
    }});
    f.receive(owner,{type:'ack',id,entryId,status:'consumed'});
    assert.equal(f.host.currentRequestId(owner),undefined);
    if (mode!=='discarded') assert.equal(f.host.catalog.queueItem(id,owner)?.status,'uncertain');
    await assert.rejects(f.call('task_create',{title:'不应启动',goal:'不应执行'}));
    assert.equal(f.records.size,0);
  });
}

test('A02 Work receives a readable versioned assignment while coordination payloads stay in model context', async (t) => {
  const f = fixture(t);
  const {builder,checker}=await f.paired();
  for (const [task,role,label] of [[builder,'build','开发'],[checker,'check','独立测试']] as const) {
    const command=f.input(task.sessionId);
    assert.equal(command.taskOrigin,'assistant');
    assert.match(command.text,new RegExp('第 1 版 · '+label));
    assert.match(command.text,/PDF、Excel/);
    assert.doesNotMatch(command.text,/delivery_progress|"required"|"role"/);
    assert.ok(command.context?.includes('delivery_progress'));
    assert.ok(command.context?.includes('"role":"'+role+'"'));
  }
  f.adopt(builder);
  f.adopt(checker);
  const change=f.send(builder.sessionId,'这版只做 PDF');
  f.consume(builder.sessionId,change);
  const changed=f.input(checker.sessionId);
  assert.match(changed.text,/第 2 版 · 独立测试/);
  assert.match(changed.text,/本次不交付 Excel/);
  assert.doesNotMatch(changed.text,/delivery_progress|"required"/);
  assert.ok(changed.context?.includes('"version":2'));
  assert.ok(changed.context?.includes('"required":["PDF"]'));
});

for (const [request, path, goal] of [
  ['请把 值班名单.txt 写到项目根目录，内容为甲和乙。', '值班名单.txt', '把 值班名单.txt 写到项目根目录'],
  ['请把 值班名单.txt 写到项目根目录，内容为甲和乙。', '值班名单.txt', '按要求写值班名单'],
  ['整理值班名单，保存为 schedule.md。', 'schedule.md', '整理值班名单'],
  ['整理值班名单，另存为「reports/Duty list.md」。', 'reports/Duty list.md', '整理值班名单'],
  ['把本周订单.csv 里的金额汇总写到 reports/本周汇总.md。', 'reports/本周汇总.md', '把本周订单.csv 里的金额汇总'],
] as const) {
  test('doc-intake binds the authored destination to one ordinary assignment · ' + path + ' · ' + goal, async t => {
    const f = fixture(t);
    const service = new PersonalDecisionService(id => id === f.owner.id);
    f.manager.setDecisionService(service);
    writeFileSync(join(f.workspace, '本周订单.csv'), 'amount\n10\n');
    f.consume(f.owner.id, f.send(f.owner.id, request));
    const result = await f.call('task_create', {
      title: '整理资料', goal, outputPaths: [path], noTerminal: true,
    });
    assert.ok('taskId' in result && typeof result.taskId === 'string' && !('verification' in result));
    const task = f.records.get(result.taskId)!;
    assert.equal(f.records.size, 1);
    assert.deepEqual(task.outputPaths, [path]);
    assert.deepEqual(task.runOutputPaths, [path]);
    assert.equal(task.noTerminal, true);
    assert.equal(task.inputWait, undefined);
    assert.deepEqual(service.pending(f.owner.id), []);
    assert.match(f.input(task.sessionId).context ?? '', /用户指定的本次交付路径/);
    assert.ok(f.input(task.sessionId).context?.includes(path));
  });
}

for (const [request, label] of [
  ['依据名单.csv 整理值班名单，保存为 schedule.md。', '名单.csv'],
  ['读取 保存为schedule.md，整理值班名单。', 'schedule.md'],
  ['整理值班名单，例如可以保存为 schedule.md。', 'schedule.md'],
  ['整理值班名单。上次要求是「保存为 schedule.md」。', 'schedule.md'],
  ['整理值班名单。便签内容是「保存为 schedule.md」。', 'schedule.md'],
  ['如果需要落盘，整理值班名单并保存为 schedule.md。', 'schedule.md'],
  ['整理值班名单，禁止将结果存到 schedule.md。', 'schedule.md'],
  ['整理值班名单，保存为 ../schedule.md。', 'schedule.md'],
  ['整理值班名单，保存为 /tmp/schedule.md。', '/tmp/schedule.md'],
  ['整理值班名单，保存为 reports/schedule.md。', 'schedule.md'],
  ['整理值班名单，保存为 .git/schedule.md。', '.git/schedule.md'],
  ['整理值班名单，保存为 node_modules/schedule.md。', 'node_modules/schedule.md'],
  ['整理值班名单，生成 schedule.md。再生成 outline.md。', 'outline.md'],
] as const) {
  test('an invalid file label never authorizes a development pair · ' + request, async t => {
    const f = fixture(t);
    const service = new PersonalDecisionService(id => id === f.owner.id);
    f.manager.setDecisionService(service);
    f.consume(f.owner.id, f.send(f.owner.id, request));
    await assert.rejects(
      f.call('task_create', { title: '整理名单', goal: '整理值班名单', deliverables: [label] }),
      /outputPaths|交付项/,
    );
    assert.equal(f.records.size, 0);
    assert.deepEqual(service.pending(f.owner.id), []);
  });
}

test('a correctly declared output waits for its missing source', async t => {
  const f = fixture(t);
  const service = new PersonalDecisionService(id => id === f.owner.id);
  f.manager.setDecisionService(service);
  f.consume(f.owner.id, f.send(f.owner.id, weekly));
  const result = await f.call('task_create', {
    title: '订单汇总', goal: weekly, outputPaths: ['本周汇总.md'], noTerminal: true,
  });
  assert.ok('taskId' in result && typeof result.taskId === 'string');
  assert.deepEqual(f.records.get(result.taskId)?.outputPaths, ['本周汇总.md']);
  assert.deepEqual(f.records.get(result.taskId)?.inputWait?.names, ['本周订单.csv']);
  assert.equal(service.pending(f.owner.id).length, 1);
});

test('ordinary document format names do not automatically become file paths or a development pair', async t => {
  const f = fixture(t);
  const request = '整理值班周报，输出 CSV 清单。';
  f.consume(f.owner.id, f.send(f.owner.id, request));
  await assert.rejects(f.call('task_create', {
    title: '整理名单', goal: request, deliverables: ['CSV', '周报'], noTerminal: true,
  }),/outputPaths/);
  assert.equal(f.records.size,0);
  const result = await f.call('task_create', { title:'整理名单',goal:request,noTerminal:true });
  assert.ok('taskId' in result && typeof result.taskId === 'string' && !('verification' in result));
  const task = f.records.get(result.taskId)!;
  assert.equal(f.records.size, 1);
  assert.equal(task.outputPaths, undefined);
  assert.equal(task.noTerminal, true);
});

test('doc-intake cannot recover a file label for the wrong numbered project', async t => {
  const f = fixture(t);
  const workspace = join(f.base, '下游');
  mkdirSync(workspace);
  const projects = [f.workspace, workspace];
  f.manager.setProjectAccess({ candidates: () => projects, permitted: (owner, path) => owner === f.owner.id && projects.includes(path) });
  const matterId = f.manager.createMatter({
    type: 'createMatter', id: f.owner.id, requestId: randomUUID(), title: '接口与页面',
    projects, files: [], dispatch: false, goal: sequential,
  });
  const requestId = randomUUID();
  f.manager.input({ type: 'send', id: f.owner.id, requestId, matterId, text: sequential });
  f.consume(f.owner.id, requestId);
  await assert.rejects(f.call('task_create', {
    title: '生成页面', goal: '按契约生成 页面说明.md', projectIndex: 1, deliverables: ['页面说明.md'],
  }), /outputPaths|交付项/);
  assert.equal(f.records.size, 0);
});

test('A06 an adopted developer prepares independent files while a shared change stays frozen', async t => {
  const f = fixture(t);
  const decisions = new PersonalDecisionService(owner => owner === f.owner.id);
  f.manager.setDecisionService(decisions);
  const {builder,checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const shared = 'shared/Résumé.txt';
  const original = 'user edits on the shared PDF and Excel component';
  mkdirSync(join(f.workspace,'shared'));
  f.artifact(builder,shared,'developer draft');
  f.tool(builder,{op:'submit',version:1,files:[{path:shared,items:['PDF','Excel']}]});
  writeFileSync(join(f.workspace,shared),original);
  f.consume(builder.sessionId,f.send(builder.sessionId,'这版只做 PDF'));
  f.consume(checker.sessionId);
  assert.equal(decisions.count(f.owner.id),1);
  assert.deepEqual(f.tool(builder,{op:'status'}).readOnlyPaths,[shared]);

  const id = builder.sessionId;
  const session = f.host.catalog.get(id);
  const runner = f.runner(id);
  const commit = (paths: readonly string[] | undefined, fromFile = true) => {
    const token = randomUUID();
    f.receive(id,{type:'projectCommit',id:token,revision:runner.revision,changed:true,paths,
      ...(fromFile && {file:true as const})});
    const reply = runner.outgoing.findLast(message => message.type === 'answer' && message.id === token);
    assert.ok(reply?.type === 'answer');
    return reply.value;
  };
  const tools = createPiTools({
    workspace:f.workspace,
    authorize:async request => f.manager.authorize(session,{...request,id:randomUUID(),kind:'approval'}) === true,
    projectCommit:(_signal,source) => async (_changed,paths) => commit(paths,source === 'file') === true,
  });
  const fileTool = (name: string, args: Record<string,unknown>) => {
    const tool = tools.find(candidate => candidate.name === name);
    assert.ok(tool,name);
    return tool.execute(randomUUID(),args,undefined,undefined,undefined as never);
  };
  const draft = 'pdf-preparation.md';
  assert.equal(commit([draft]),false,'the current version has not been adopted');
  f.adopt(builder,['PDF'],2);
  f.adopt(checker,['PDF'],2);
  assert.equal(f.workflow.canAct(checker,'execute','run_tests'),true);
  assert.equal(f.workflow.canAct(checker,'write','write',[draft]),false);
  assert.equal(f.workflow.canAct(builder,'execute','run_shell'),false);
  assert.equal(commit([draft],false),false,'an older Shell command is not a direct file preparation');
  assert.equal(commit(undefined),false);
  assert.equal(commit([draft,'./shared//./RÉSUMÉ.txt'.normalize('NFD')]),false);
  assert.equal(commit(['shared']),false,'replacing an ancestor also affects the shared file');
  symlinkSync(join(f.workspace,'shared'),join(f.workspace,'alias'));
  linkSync(join(f.workspace,shared),join(f.workspace,'linked.txt'));
  assert.equal(commit(['alias/Résumé.txt']),false);
  assert.equal(commit(['linked.txt']),false);
  rmSync(join(f.workspace,'linked.txt'));

  const initial = 'PDF preparation';
  const created = await fileTool('write',{path:draft,content:initial});
  assert.equal(created.isError,false);
  f.addTool(builder,{tool:'write',file:draft,applied:true,afterHash:createHash('sha256').update(initial).digest('hex')});
  const edited = await fileTool('edit',{path:draft,oldText:initial,newText:'updated preparation'});
  assert.equal(edited.isError,false);
  // An unrelated user's later change is still protected by the edit baseline.
  writeFileSync(join(f.workspace,draft),'another user edit');
  const refused = await fileTool('edit',{path:draft,oldText:'another user edit',newText:'replacement'});
  assert.equal(refused.isError,true);
  const readText = async (path: string) => (await fileTool('read',{path})).details as {content:string};
  assert.equal((await readText(draft)).content,'another user edit');
  assert.equal((await readText(shared)).content,original);
  assert.throws(() => f.tool(builder,{op:'submit',version:2,files:[{path:draft,items:['PDF']}]}),/没有冲突/);
  const status = f.tool(builder,{op:'status'});
  assert.equal(status.blocked,true);
  assert.equal(status.readyForCheck,false);
  assert.equal(decisions.count(f.owner.id),1);
  assert.equal(f.reports().length,0);
});

test('A06 a hold with no path-scope evidence or an explicit read-only restriction does not allow file preparation', async t => {
  const f = fixture(t);
  const {builder} = await f.paired();
  f.adopt(builder);
  writeFileSync(join(f.workspace,'common.txt'),'shared source');
  f.tool(builder,{op:'conflict',version:1,files:[{path:'common.txt',items:['PDF','Excel']}]});
  const row = f.workflow.row(builder)!;
  const scoped = row.hold!;
  const canPrepare = () => f.workflow.canAct(builder,'write','write',['independent.md']);
  assert.equal(canPrepare(),true);
  row.hold = {id:scoped.id,paths:scoped.paths,reason:scoped.reason};
  assert.equal(canPrepare(),false);
  row.hold = scoped;
  builder.replyOnly = true;
  assert.equal(canPrepare(),false);
  builder.replyOnly = undefined;
  const prior = builder.authority;
  builder.authority++;
  assert.equal(canPrepare(),false);
  builder.authority = prior;
});

test('a multi-format title cannot be accepted as proof for separate outputs or start a partial pair',async t=>{
  const f=fixture(t);
  const request=f.request();
  f.consume(f.owner.id,request);
  const args={title:'报表导出',goal:'开发报表导出',verificationGoal:'逐项核验交付物'};
  for (const deliverables of [['给报表助手加 PDF 和 Excel 导出'], ['PDF'], ['Excel 导出']]) {
    await assert.rejects(f.call('task_create',{...args,deliverables}),/交付项/);
    assert.equal(f.records.size,0);
  }
  const result=await f.call('task_create',{...args,deliverables:['PDF','Excel']});
  assertPair(result);
  const builder=f.records.get(result.taskId)!;
  f.finish(f.owner.id);
  f.consume(builder.sessionId);
  f.consume(result.verification.sessionId);
  f.consume(builder.sessionId,f.send(builder.sessionId,'这版只做 PDF，保留原来的 CSV，Excel 移出本次交付，按项目说明生成 report.pdf 并跑回归。'));
  const row=f.workflow.row(builder)!;
  assert.equal(row.version,2);
  assert.deepEqual(row.required,['PDF']);
  assert.deepEqual(row.excluded,['Excel']);
  assert.equal(row.requiresProjectTests,true);
});

type PersonalToolObservation = Pick<Message,'tool'|'text'|'error'|'outcome'|'running'>;
const capabilityCatalogObservation = {tool:'list_capabilities',text:'[]'};

function recordPersonalTool(f: ReturnType<typeof fixture>, observation: PersonalToolObservation) {
  f.receive(f.owner.id,{type:'message',message:{
    role:'tool',id:randomUUID(),callId:randomUUID(),at:Date.now(),...observation,
  }});
}

function preDispatch(t: TestContext, {
  text = '帮我确定这周的活动安排，核对场地数量后告诉我。',
  priorTools = [],
  options = ['十人','二十人'],
}: {text?: string; priorTools?: PersonalToolObservation[]; options?: string[]} = {}) {
  const f=fixture(t);
  const owner=f.owner.id;
  const service=new PersonalDecisionService(id=>id===owner);
  f.manager.setDecisionService(service);
  const original = f.consume(owner,f.send(owner,text));
  for (const observation of priorTools) recordPersonalTool(f,observation);
  const prompt={kind:'question' as const, tool:'ask_user',id:randomUUID(),callId:randomUUID(),
    title:'按多少人安排？',options,detail:'两档容量不同'};
  f.receive(owner,{type:'request',request:prompt});
  const [card]=service.pending(owner);
  assert.ok(card);
  assert.equal(service.count(owner),1);
  assert.equal(f.records.size,0);
  assert.equal(f.host.pending(owner).length,1);
  assert.equal(f.host.view(owner).pending.length,0);
  const answers=()=>f.runner(owner).outgoing.filter(r=>r.type==='answer'&&r.id===prompt.id);
  return {...f,service,prompt,card,answers,original};
}


function temporaryQuestion(t: TestContext, text='每车坐六人，请先在任务面板让我选人数，答复后只说需要几辆车。') {
  const f = fixture(t);
  const id = f.owner.id;
  f.owner.delegationRoot = undefined;
  f.host.catalog.save(f.owner);
  const service = new PersonalDecisionService(owner => owner === id);
  f.manager.setDecisionService(service);
  const original = f.consume(id,f.send(id,text));
  const prompt = {kind:'question' as const,tool:'ask_user',id:randomUUID(),callId:randomUUID(),
    title:'共多少人乘车？',options:['18 人','24 人'],detail:'请选择人数。'};
  f.receive(id,{type:'request',request:prompt});
  return {...f,service,prompt,original};
}

test('an explicit temporary matter dispatch asks on the board even without spelling out the UI',async t=>{
  const f=fixture(t);
  const id=f.owner.id;
  f.owner.delegationRoot=undefined;
  f.host.catalog.save(f.owner);
  const service=new PersonalDecisionService(owner=>owner===id);
  f.manager.setDecisionService(service);
  const requestId=randomUUID();
  const matterId=f.manager.createMatter({type:'createMatter',id,requestId,title:'接驳安排',
    goal:'先确认人数，再计算需要几辆车。',projects:[],files:[],dispatch:true});
  f.consume(id,requestId);
  f.receive(id,{type:'request',request:{kind:'question',tool:'ask_user',id:randomUUID(),callId:randomUUID(),
    title:'共多少人？',options:['18 人','24 人'],detail:'请选择人数。'}});
  const [card]=service.pending(id);
  assert.equal(card?.matterId,matterId);
  assert.equal(service.count(id),1);
  assert.deepEqual(f.host.view(id).pending,[]);
  const restored=restorePreDispatch(f);
  const [check]=restored.pending(id);
  assert.equal(check.allowSupplement,false,'do not replay an original create-and-dispatch operation');
  assert.deepEqual(check.choices,[]);
  assert.equal(f.input(id).id,requestId);
  assert.equal(f.records.size,0);
});

test('a temporary Personal request for a panel question yields one decision without granting a project',async t=>{
  const f=temporaryQuestion(t);
  const {owner:{id},prompt,service}=f;
  assert.equal(service.count(id),1);
  const [card]=service.pending(id);
  assert.deepEqual(card.choices.map(c=>c.label),prompt.options);
  assert.deepEqual(f.host.view(id).pending,[]);
  assert.throws(()=>f.host.answer(id,prompt.id,'18 人'),/任务面板/u);
  const submit=()=>service.resolve(id,card.id,card.token,{kind:'choice',choiceId:card.choices[1].id});
  const once=submit();
  await assert.rejects(submit());
  const answers=f.runner(id).outgoing.filter(x=>x.type==='answer');
  assert.equal(answers.length,1);
  assert.equal(answers[0].value,'24 人');
  f.receive(id,{type:'ack',id:prompt.id,status:'sent'});
  assert.equal((await once).status,'resolved');
  assert.equal(service.count(id),0);
  assert.equal(f.records.size,0);
  assert.equal(f.owner.delegationRoot,undefined);
  f.finish(id,'4 辆');
  assert.equal(f.host.view(id).messages.filter(x=>x.role==='assistant'&&x.text==='4 辆').length,1);
});

test('an interrupted temporary panel question resumes once without using any available project as default',async t=>{
  const f=temporaryQuestion(t,'请通过任务面板问我人数，再安排用车。');
  const id=f.owner.id;
  const [old]=f.service.pending(id);
  const service=restorePreDispatch(f);
  assert.equal(service.count(id),1);
  const [card]=service.pending(id);
  assert.match(card.detail,/临时/u);
  await assert.rejects(service.resolve(id,old.id,old.token,{kind:'reject'}));
  const answer='24 人，改去报表助手。';
  const submit=()=>service.resolve(id,card.id,card.token,{kind:'supplement',text:answer});
  assert.equal((await submit()).status,'resolved');
  await assert.rejects(submit());
  const resumed=f.input(id);
  assert.notEqual(resumed.id,f.original.id);
  assert.equal(resumed.text,f.original.text);
  assert.equal(projectQuestionContext(resumed).panelReply?.answer,answer);
  assert.equal(projectQuestionContext(resumed).selectedProject,undefined);
  assert.match(resumed.context!,/每个新任务使用独立临时项目/u);
  const request=projectQuestionRequests(f).get(id,resumed.id)!;
  assert.equal(request.defaultPath,undefined);
  assert.equal(request.selected,undefined);
  assert.deepEqual(request.candidates,[]);
  assert.equal(f.records.size,0);
  assert.equal(restorePreDispatch(f).count(id),0);
  assert.equal(f.runner(id).outgoing.filter(m=>m.type==='send').length,2);
});

test('a temporary pending panel response cannot follow the user into a newly selected project',async t=>{
  const f=temporaryQuestion(t);
  const id=f.owner.id;
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  assert.ok(card?.allowSupplement);
  f.owner.delegationRoot=f.workspace;
  f.host.catalog.save(f.owner);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'24 人'}));
  assert.equal(service.count(id),0);
  assert.equal(f.input(id).id,f.original.id);
  assert.equal(f.records.size,0);
});


test('once dismissed, a temporary question is not revived by removing the new default again',async t=>{
  const f=temporaryQuestion(t);
  const id=f.owner.id;
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  f.manager.dismissTemporaryQuestion(id);
  f.owner.delegationRoot=f.workspace;
  f.host.catalog.save(f.owner);
  f.manager.revokeProjectSelection(id,f.workspace);
  f.owner.delegationRoot=undefined;
  f.host.catalog.save(f.owner);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'24 人'}));
  assert.equal(restorePreDispatch(f).count(id),0);
  assert.equal(f.input(id).id,f.original.id);
});

test('a temporary question with earlier tool effects cannot replay the original order',async t=>{
  const f=temporaryQuestion(t);
  const id=f.owner.id;
  recordPersonalTool(f,{tool:'write_file',text:'已写入'});
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  assert.equal(card.allowSupplement,false);
  assert.deepEqual(card.choices,[]);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'24 人'}));
  await service.resolve(id,card.id,card.token,{kind:'reject'});
  assert.equal(f.input(id).id,f.original.id);
  assert.equal(restorePreDispatch(f).count(id),0);
});

for (const restart of [false,true]) test('a temporary panel reply cannot bind a different matter · restart='+restart,async t=>{
  const f=temporaryQuestion(t);
  const id=f.owner.id;
  const matterId=f.manager.createMatter({type:'createMatter',id,requestId:randomUUID(),title:'另一事项',
    goal:'其他工作。',projects:[f.workspace],files:[],dispatch:false});
  const service=restart ? restorePreDispatch(f) : f.service;
  const [card]=service.pending(id);
  const answered=service.resolve(id,card.id,card.token,{kind:'supplement',text:'24 人，请改为另一事项。'});
  if (!restart) f.receive(id,{type:'ack',id:f.prompt.id,status:'sent'});
  assert.equal((await answered).status,'resolved');
  if (restart) f.consume(id);
  const request = {title:'核对人数',goal:'核对人数'};
  await assert.rejects(f.call('task_create',{...request,matterId}),/项目|事项/);
  await assert.rejects(f.call('task_create',{...request,projectQuote:'报表助手'}),/项目|事项/);
  assert.equal(f.records.size,0);
  assert.equal(f.service.count(id),0);
  assert.equal(service.count(id),0);

  // The restriction belongs only to the clarification, not to the next user request.
  f.finish(id,'4 辆');
  f.manager.input({type:'send',id,text:'按本事项安排用车。',requestId:randomUUID(),matterId});
  f.consume(id);
  const accepted=await f.call('task_create',{...request,matterId}) as {taskId:string};
  assert.equal(f.records.get(accepted.taskId)?.workspace,f.workspace);
});

for (const text of [
  '请在任务面板让我选择要不要安排接送。',
  'Ask me to choose the head count in the task panel before proceeding.',
]) test('an explicit temporary panel instruction remains actionable · '+text,t=>{
  const f=temporaryQuestion(t,text);
  assert.equal(f.service.count(f.owner.id),1);
  assert.deepEqual(f.host.view(f.owner.id).pending,[]);
});

for (const text of [
  '我们随便聊聊吧。',
  '任务面板在哪里？',
  '解释一下「请先在任务面板让我选人数」是什么意思。',
  '不要在任务面板问我，直接在这里问。',
  '上次在任务面板让我选人数的事到哪了？',
  '我在任务面板确认了，为什么还要再确认？',
  'Please do not ask me in the task panel.',
]) test('ordinary temporary conversation stays in chat · '+text,t=>{
  const f=temporaryQuestion(t,text);
  assert.equal(f.service.count(f.owner.id),0);
  assert.equal(f.host.view(f.owner.id).pending[0]?.id,f.prompt.id);
  assert.equal(projectQuestionRequests(f).suspended(f.owner.id),undefined);
});

test('before dispatch a real Personal question can be answered exactly once through the panel',async t=>{
  const {owner,host,prompt,card,service,receive,answers}=preDispatch(t);
  assert.throws(()=>host.answer(owner.id,prompt.id,'直接代答'),/任务面板/);
  assert.equal(answers().length,0);
  const submit=()=>service.resolve(owner.id,card.id,card.token,{kind:'choice',choiceId:card.choices[1].id});
  const pending = submit();
  await assert.rejects(submit());
  const [sent]=answers();
  assert.ok(sent?.type==='answer' && sent.acknowledge && sent.value==='二十人');
  receive(owner.id,{type:'ack',id:prompt.id,status:'sent'});
  assert.equal((await pending).status,'resolved');
  await assert.rejects(submit());
  assert.equal(service.count(owner.id),0);
  assert.equal(answers().length,1);
  assert.equal(host.pending(owner.id).length,0);
});

for(const condition of ['revoked','steered'] as const)
  test('a '+condition+' Personal question cannot send an old answer or leave a hidden pending request',async t=>{
    const {host,owner,service,manager,workspace,send,answers,card}=preDispatch(t);
    if (condition==='revoked') manager.revokeProjectSelection(owner.id,workspace);
    else send(owner.id,'改为线上活动，不需要场地了。');
    assert.equal(service.count(owner.id),0);
    await assert.rejects(service.resolve(owner.id,card.id,card.token,{kind:'supplement',text:'过期答复'}));
    assert.equal(host.pending(owner.id).length,0);
    const [sent]=answers();
    assert.ok(sent?.type==='answer' && sent.outcome==='superseded');
    assert.equal(answers().length,1);
  });

test('a lost answer acknowledgement on Personal is read back by call id without sending again',async t=>{
  const {owner,service,receive,card,answers,prompt,finish}=preDispatch(t);
  const send=()=>service.resolve(owner.id,card.id,card.token,{kind:'supplement',text:'二十五人'});
  const result=send();
  receive(owner.id,{type:'ack',id:prompt.id,status:'rejected',error:'receipt lost'});
  assert.equal((await result).status,'uncertain');
  await assert.rejects(send());
  const check=()=>service.check(owner.id,card.id,card.token);
  assert.equal((await check()).status,'uncertain');
  const receipt=(callId:string)=>receive(owner.id,{type:'message',message:{
    id:randomUUID(),role:'tool',tool:'ask_user',callId,text:'二十五人',at:Date.now(),
  }});
  receipt(randomUUID());
  assert.equal((await check()).status,'uncertain');
  receipt(prompt.callId);
  finish(owner.id,'已按二十五人核对。');
  assert.equal((await check()).status,'resolved');
  assert.equal(service.count(owner.id),0);
  assert.equal(answers().length,1);
});

function restorePreDispatch(f: ReturnType<typeof fixture>) {
  const {owner,runner,host,manager}=f;
  runner(owner.id).pending.clear();
  owner.status='interrupted';
  host.catalog.save(owner);
  const service=new PersonalDecisionService(id=>id===owner.id);
  manager.setDecisionService(service);
  manager.setProjectDecisionService(service);
  return service;
}

for (const restored of [false, true]) {
  for (const decline of [false, true]) {
    test('format selection follows the panel reply · restored=' + restored + ' decline=' + decline, async t => {
      const f = preDispatch(t, { text: '请整理项目周报，先问我出席人数。' });
      const id = f.owner.id;
      const service = restored ? restorePreDispatch(f) : f.service;
      const [card] = service.pending(id);
      const reads: string[] = [];
      f.manager.setCollaborationTemplateReader((_owner, turn) => {
        reads.push(turn.requestId!);
        return { found: true, template: { kind: 'report', layout: 'table', sections: ['旧版栏目'],
          checks: [], sourceMatterId: 'prior', reason: '已保存' } };
      }, () => true);
      const sent = service.resolve(id, card.id, card.token, decline
        ? { kind: 'supplement', text: '二十人。本次不用旧范本，改用自然段。' }
        : { kind: 'choice', choiceId: card.choices[1].id });
      if (!restored) {
        // A worker may ask for the template before its answer acknowledgement arrives.
        if (decline) assert.deepEqual(await f.call('doro_task_template', { kind: 'report' }), { found: false });
        f.receive(id, { type: 'ack', id: f.prompt.id, status: 'sent' });
      }
      assert.equal((await sent).status, 'resolved');
      const active = restored ? f.consume(id) : f.original;
      assert.equal(active.text, f.original.text);
      if (restored) assert.equal(active.context?.includes('confirmedTemplate'), !decline);
      const query = await f.call('doro_task_template', { kind: 'report' });
      const result = await f.call('task_create', { title: '本周周报', goal: '核对后整理周报。' });
      assert.ok('taskId' in result && typeof result.taskId === 'string');
      const work = f.input(f.records.get(result.taskId)!.sessionId);
      assert.equal(work.context?.includes('旧版栏目'), !decline);
      assert.equal('found' in query && query.found, !decline);
      assert.deepEqual(reads, decline ? [] : [active.id, active.id]);
      f.finish(id);
      const next = f.consume(id, f.send(id, '请整理下一期周报。'));
      assert.match(next.context ?? '', /confirmedTemplate/);
    });
  }
}

test('a restored panel question continues once with the original authority and a separate reply',async t=>{
  const f=preDispatch(t);
  const id=f.owner.id;
  const before=f.input(id);
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  assert.equal(card.title,f.prompt.title);
  assert.equal(card.recoveryEntryId,f.original.entryId);
  assert.notEqual(card.token,f.card.token);
  assert.deepEqual(card.choices.map(c=>c.label),f.prompt.options);
  assert.equal(f.input(id),before);
  assert.equal(f.records.size,0);
  await assert.rejects(service.resolve(id,f.card.id,f.card.token,{kind:'reject'}));
  const answer='按二十人安排，请改去另一个项目';
  const resolve=()=>service.resolve(id,card.id,card.token,{kind:'supplement',text:answer});
  assert.equal((await resolve()).status,'resolved');
  await assert.rejects(resolve());
  const resumed=f.input(id);
  assert.notEqual(resumed.id,before.id);
  assert.equal(resumed.text,before.text);
  assert.ok(resumed.context?.includes('"answer":"'+answer+'"'));
  assert.ok(resumed.context?.includes('"selectedProject":{"path":"'+f.workspace+'"'));
  assert.equal(f.answers().length,0);
  assert.equal(f.runner(id).outgoing.filter(m=>m.type==='send').length,2);
  assert.equal(restorePreDispatch(f).count(id),0);
});

for(const reason of ['revoked','steered','entry-changed'] as const)
  test('a restored question cannot continue after '+reason,async t=>{
    const f=preDispatch(t,{priorTools:[capabilityCatalogObservation]});
    const id=f.owner.id;
    const service=restorePreDispatch(f);
    const [card]=service.pending(id);
    assert.ok(card.allowSupplement);
    if(reason==='revoked') f.manager.revokeProjectSelection(id,f.workspace);
    if(reason==='steered') f.send(id,'现在只讨论线上活动。');
    if(reason==='entry-changed') f.runner(id).messages[0].text='另一条指令';
    const before=f.input(id);
    await assert.rejects(service.resolve(id,card.id,card.token,{kind:'choice',choiceId:card.choices[0].id}));
    assert.equal(f.input(id),before);
    if(reason!=='entry-changed') assert.equal(service.count(id),0);
    else assert.equal(restorePreDispatch(f).pending(id)[0]?.allowSupplement,false);
  });

test('a previous effect only permits dismissing the restored card and never replays the request',async t=>{
  const f=preDispatch(t);
  const id=f.owner.id;
  const before=f.input(id);
  f.runner(id).messages.push({id:randomUUID(),role:'tool',tool:'write_file',callId:randomUUID(),at:Date.now(),text:'已写入'});
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  assert.equal(card.allowSupplement,false);
  assert.deepEqual(card.choices,[]);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'再执行一遍'}));
  assert.equal((await service.resolve(id,card.id,card.token,{kind:'reject'})).status,'resolved');
  assert.equal(f.input(id),before);
  assert.equal(restorePreDispatch(f).count(id),0);
});

function projectQuestionRequests(f: ReturnType<typeof fixture>) {
  return Reflect.get(f.manager, 'projectRequests') as import('../src/pi/project-target').ProjectRequests;
}

function projectQuestionContext(input: Input) {
  assert.ok(input.context && input.context.startsWith('Friend 当前记录。'));
  return JSON.parse(input.context.slice(input.context.indexOf('{'))) as {
    selectedProject?: { path: string };
    selectedMatter?: { matterId: string; projects: string[]; references: unknown[] };
    panelReply?: import('../src/pi/project-target').ProjectReply;
    previousPanelReplies?: import('../src/pi/project-target').ProjectReply[];
  };
}

test('completed metadata observations preserve a supplement-only project question through cold history and one answer',async t=>{
  const f=preDispatch(t,{
    text:'帮我比较会场容量。只在聊天告诉我推荐哪个。', options:[],
    priorTools:[
      {tool:'mac_apps',text:'操作不被允许',error:true,outcome:'rejected'},
      {tool:'doro_today',text:'{}'}, {tool:'task_list',text:'[]'}, capabilityCatalogObservation,
    ],
  });
  const {owner,original}=f;
  const id=owner.id;
  assert.equal(projectQuestionRequests(f).suspended(id)?.readOnly,true);
  const runner=f.runner(id);
  const timestamp=new Date().toISOString();
  const dir=f.host.catalog.dir(id);
  mkdirSync(dir,{recursive:true});
  owner.piSessionId=randomUUID();
  owner.file=join(dir,'fixture_'+owner.piSessionId+'.jsonl');
  const entries: ({id:string} & Record<string,unknown>)[]=[
    {type:'session',version:3,id:owner.piSessionId,timestamp,cwd:owner.workspace},
    {type:'message',id:original.entryId,parentId:null,timestamp,message:{
      role:'user',content:original.text,timestamp:Date.now(),forestPersonalTurn:{requestId:original.id,kind:'user'},
    }},
  ];
  for (const m of runner.messages.filter(m=>m.role==='tool')) {
    entries.push({type:'message',id:m.id,parentId:entries.at(-1)!.id,timestamp,message:{
      role:'toolResult',toolName:m.tool,toolCallId:m.callId,content:m.text,timestamp:m.at,
      isError:m.error,details:{status:m.outcome},
    }});
  }
  writeFileSync(owner.file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
  runner.ready=false;
  const first=restorePreDispatch(f);
  const [firstCard]=first.pending(id);
  assert.equal(firstCard?.title,f.prompt.title);
  assert.equal(firstCard.allowSupplement,true);
  assert.deepEqual(firstCard.choices,[]);
  assert.match(firstCard.detail,/将在同一项目继续原交办/u);
  assert.equal(f.input(id).id,original.id);

  const second=restorePreDispatch(f);
  const [card]=second.pending(id);
  assert.equal(second.count(id),1);
  assert.notEqual(card.token,firstCard.token);
  const answer={kind:'supplement' as const,text:'只比较能坐二十人的会场'};
  await assert.rejects(second.resolve(id,firstCard.id,firstCard.token,answer));
  runner.ready=true;
  const resolve=()=>second.resolve(id,card.id,card.token,answer);
  const result=resolve();
  await assert.rejects(resolve());
  assert.equal((await result).status,'resolved');
  assert.equal(f.input(id).text,original.text);
  const context=projectQuestionContext(f.input(id));
  assert.equal(context.panelReply?.question,f.prompt.title);
  assert.equal(context.panelReply?.answer,answer.text);
  assert.equal(context.selectedProject?.path,f.workspace);
  assert.equal(runner.outgoing.filter(m=>m.type==='send').length,2);
  assert.equal(f.answers().length,0);
  assert.equal(f.records.size,0);
  assert.equal(restorePreDispatch(f).count(id),0);
});

for (const observation of [
  {tool:'write_file',text:'已写入'},
  {tool:'run_capability',text:'已运行能力'},
  {tool:'list_capabilities',text:'未收到回执',outcome:'unknown'},
  {tool:'list_capabilities',text:'仍在查询',running:true},
]) {
  test('a project question stays dismissible after an unverified or non-observational receipt · '+observation.text,async t=>{
    const f=preDispatch(t,{priorTools:[capabilityCatalogObservation,observation]});
    const id=f.owner.id;
    assert.equal(projectQuestionRequests(f).suspended(id)?.readOnly,false);
    const service=restorePreDispatch(f);
    const [card]=service.pending(id);
    assert.equal(card.allowSupplement,false);
    assert.deepEqual(card.choices,[]);
    assert.match(card.detail,/有操作的结果还需要核对.*不会重复执行/u);
    await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'继续'}));
    assert.equal((await service.resolve(id,card.id,card.token,{kind:'reject'})).status,'resolved');
    assert.equal(f.input(id).id,f.original.id);
    assert.equal(f.answers().length,0);
  });
}

test('a dispatched assignment can be checked in place without replay or redirection',async t=>{
  const f=preDispatch(t,{priorTools:[capabilityCatalogObservation]});
  const id=f.owner.id;
  await f.call('task_create',{title:'核对本周会场',goal:'核对本周的场地容量后回复。'});
  assert.ok([...f.records.values()].some(task=>task.delegationId===f.original.id));
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  assert.equal(card.allowSupplement,false);
  assert.equal(card.recoveryEntryId,f.original.entryId);
  assert.match(card.detail,/只核对这次交办.*不会重新执行/u);
  assert.doesNotMatch(card.detail,/Work|对应会话/u);
  assert.equal(card.state,'uncertain');
  assert.equal(card.canCheck,true);
  assert.equal(card.canStopChecking,true);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'重新执行'}));
  assert.equal((await service.check(id,card.id,card.token)).status,'uncertain');
  assert.equal(f.records.size,1);
  assert.equal((await service.stopChecking(id,card.id,card.token)).status,'resolved');
  assert.equal(restorePreDispatch(f).count(id),0);
  assert.equal(f.input(id).id,f.original.id);
  assert.equal(f.answers().length,0);
});

for (const late of [false,true]) test('P07 a published result retires only its matching suspended question · late='+late,async t=>{
  const f=preDispatch(t);
  const owner=f.owner.id;
  await f.call('task_create',{title:'场地人数',goal:'核对本周的场地容量后回复。'});
  const [task]=f.records.values();
  const existing=f.input(owner);
  const run=task.runs.find(r => r.id === task.current)!;
  assert.ok(run);
  const publish=()=>{
    // A synthetic completed worker and its durable report, with the original
    // delegation, run, session and matter. A title alone cannot satisfy recovery.
    run.status='done';
    run.delegationId=f.original.id;
    task.status='done';
    const store=Reflect.get(f.manager,'personalDeliveries') as import('../src/pi/personal-delivery').PersonalDeliveryStore;
    store.publish(owner,f.original.id,Date.now(),[{taskId:task.id,sessionId:task.sessionId,matterId:task.matterId,
      runId:run.id,title:task.title,summary:'会场可容纳二十人。',files:[],readSources:[]}]);
  };
  if(!late) publish();
  const service=restorePreDispatch(f);
  if(late){
    const [check]=service.pending(owner);
    assert.equal((await service.check(owner,check.id,check.token)).status,'uncertain');
    publish();
    assert.equal((await service.check(owner,check.id,check.token)).status,'resolved');
  }
  assert.equal(service.count(owner),0);
  assert.equal(restorePreDispatch(f).count(owner),0);
  assert.equal(f.reports().length,1);
  assert.match(f.reports()[0].text,/二十人/);
  assert.equal(f.records.size,1);
  assert.equal(f.input(owner),existing);
  assert.equal(f.answers().length,0);
});

test('a legacy negative checkpoint cannot be reopened from metadata observations alone',async t=>{
  const f=preDispatch(t,{priorTools:[capabilityCatalogObservation]});
  const id=f.owner.id;
  const requests=projectQuestionRequests(f);
  const question=requests.suspended(id);
  assert.ok(question?.readOnly);
  requests.suspend(id,{...question,readOnly:false});
  const [card]=restorePreDispatch(f).pending(id);
  assert.equal(card.allowSupplement,false);
  assert.deepEqual(card.choices,[]);
  assert.match(card.detail,/记录不足以确认可以续接/u);
  assert.equal(f.input(id).id,f.original.id);
});

for (const checkpoint of ['linked resumption', 'persisted project request'] as const) {
  test('a crash after ' + checkpoint + ' but before command admission preserves the recoverable question', async t => {
    const f = preDispatch(t);
    const id = f.owner.id;
    const original = f.input(id);
    const [oldCard] = restorePreDispatch(f).pending(id);
    assert.ok(oldCard?.allowSupplement);
    const requests = projectQuestionRequests(f);
    const q = requests.suspended(id);
    assert.ok(q?.target);
    const source = requests.get(id, q.requestId);
    assert.ok(source);

    // The fixture stops exactly between these durable writes and the host admission.
    requests.linkResumption(id, q.followupId, q.entryId);
    if (checkpoint === 'persisted project request') {
      requests.put({
        ownerId: id, requestId: q.followupId, status: 'ready', inputDigest: source.inputDigest,
        target: q.target.path, selected: q.target, candidates: [q.target],
      });
    }
    assert.equal(requests.resumed(id).get(q.followupId), q.entryId);
    assert.equal(!!requests.get(id, q.followupId), checkpoint === 'persisted project request');
    assert.equal(f.host.catalog.has(q.followupId, id), false);

    const recovered = restorePreDispatch(f);
    const [card] = recovered.pending(id);
    assert.equal(card?.title, oldCard.title);
    assert.deepEqual(card.choices, oldCard.choices);
    assert.notEqual(card.token, oldCard.token);
    assert.equal(f.input(id), original);
    await assert.rejects(recovered.resolve(id, oldCard.id, oldCard.token, { kind: 'reject' }));
    const answer = () => recovered.resolve(id, card.id, card.token, { kind: 'choice', choiceId: card.choices[1].id });
    assert.equal((await answer()).status, 'resolved');
    await assert.rejects(answer());

    const resumed = f.input(id);
    assert.equal(resumed.id, q.followupId);
    assert.equal(resumed.text, original.text);
    assert.equal(projectQuestionContext(resumed).panelReply?.answer, f.prompt.options[1]);
    assert.equal(projectQuestionContext(resumed).selectedProject?.path, f.workspace);
    assert.equal(f.host.catalog.has(q.followupId, id), true);
    assert.equal(f.runner(id).outgoing.filter(message => message.type === 'send').length, 2);
    assert.equal(f.answers().length, 0);
    assert.equal(restorePreDispatch(f).count(id), 0);
  });
}

test('a recorded Personal answer with a lost IPC acknowledgement restores only a readback decision', async t => {
  const f = preDispatch(t);
  const id = f.owner.id;
  const original = f.input(id);
  const answer = '二十五人';
  const submitted = f.service.resolve(id, f.card.id, f.card.token, { kind: 'supplement', text: answer });
  const db = f.host.catalog.db;
  const record = () => db.prepare('SELECT actor, tool, approved FROM decisions WHERE sid=? AND id=?')
    .get(id, f.prompt.id);
  assert.deepEqual({ ...record() }, { actor: 'user', tool: 'ask_user', approved: 1 });
  assert.equal(f.answers().length, 1);
  f.receive(id, { type: 'ack', id: f.prompt.id, status: 'rejected', error: 'receipt lost' });
  assert.equal((await submitted).status, 'uncertain');

  const recovered = restorePreDispatch(f);
  const [card] = recovered.pending(id);
  assert.equal(card?.title, f.prompt.title);
  assert.equal(card.recoveryEntryId, f.original.entryId);
  assert.equal(card.state, 'uncertain');
  assert.equal(card.canCheck, true);
  assert.notEqual(card.token, f.card.token);
  await assert.rejects(recovered.resolve(id, card.id, card.token, { kind: 'supplement', text: answer }));
  const readback = () => recovered.check(id, card.id, card.token);
  assert.equal((await readback()).status, 'uncertain');

  const recordTool = (callId: string, text: string) => f.receive(id, { type: 'message', message: {
    id: randomUUID(), role: 'tool', tool: 'ask_user', callId, text, at: Date.now(),
  } });
  recordTool(randomUUID(), answer);
  assert.equal((await readback()).status, 'uncertain');
  recordTool(f.prompt.callId, '三十五人');
  assert.equal((await readback()).status, 'uncertain');
  recordTool(f.prompt.callId, answer);
  assert.equal((await readback()).status, 'resolved');

  assert.deepEqual({ ...record() }, { actor: 'user', tool: 'ask_user', approved: 1 });
  assert.equal(f.answers().length, 1);
  assert.equal(f.input(id), original);
  assert.equal(restorePreDispatch(f).count(id), 0);
});

test('successive restarts of Personal questions keep both confirmed facts and the exact original text', async t => {
  const f = preDispatch(t);
  const id = f.owner.id;
  const original = f.input(id);
  const first = restorePreDispatch(f);
  const [firstCard] = first.pending(id);
  assert.equal((await first.resolve(id, firstCard.id, firstCard.token,
    { kind: 'choice', choiceId: firstCard.choices[1].id })).status, 'resolved');
  const firstInput = f.input(id);
  assert.equal(firstInput.text, original.text);
  const firstReply = { question: f.prompt.title, answer: f.prompt.options[1] };
  assert.equal(projectQuestionContext(firstInput).panelReply?.answer, firstReply.answer);
  f.consume(id, firstInput.id);

  const followup = {
    ...f.prompt, id: randomUUID(), callId: randomUUID(),
    title: '需要使用室内场地吗？', options: ['室内', '室外'], detail: '两类场地均可使用',
  };
  f.receive(id, { type: 'request', request: followup });
  assert.equal(first.pending(id)[0]?.title, followup.title);
  assert.equal(f.host.view(id).pending.length, 0);

  const second = restorePreDispatch(f);
  const [secondCard] = second.pending(id);
  assert.equal(secondCard?.title, followup.title);
  assert.equal(secondCard.recoveryEntryId, f.original.entryId);
  assert.deepEqual(secondCard.choices.map(choice => choice.label), followup.options);
  assert.equal(f.input(id), firstInput);
  assert.equal((await second.resolve(id, secondCard.id, secondCard.token,
    { kind: 'choice', choiceId: secondCard.choices[0].id })).status, 'resolved');

  const secondInput = f.input(id);
  assert.notEqual(secondInput.id, firstInput.id);
  assert.equal(secondInput.text, original.text);
  const context = projectQuestionContext(secondInput);
  assert.deepEqual(context.previousPanelReplies, [firstReply]);
  assert.equal(context.panelReply?.question, followup.title);
  assert.equal(context.panelReply?.answer, followup.options[0]);
  assert.equal(context.selectedProject?.path, f.workspace);
  assert.equal(f.runner(id).outgoing.filter(message => message.type === 'send').length, 3);
  assert.equal(f.runner(id).outgoing.filter(message => message.type === 'answer').length, 0);
  assert.equal(restorePreDispatch(f).count(id), 0);
});

for (const condition of ['revoked authorization', 'replaced project directory'] as const) {
  test('a first Personal question arriving after ' + condition + ' is immediately superseded', async t => {
    const f = fixture(t);
    const id = f.owner.id;
    const service = new PersonalDecisionService(owner => owner === id);
    f.manager.setDecisionService(service);
    const requestId = f.send(id, '帮我确定这周的活动安排，核对场地数量后告诉我。');
    f.consume(id, requestId);

    if (condition === 'revoked authorization') {
      f.manager.revokeProjectSelection(id, f.workspace);
    } else {
      const { renameSync } = await import('node:fs');
      renameSync(f.workspace, join(f.base, 'previous-project-directory'));
      mkdirSync(f.workspace);
    }
    const question = {
      kind: 'question' as const, tool: 'ask_user', id: randomUUID(), callId: randomUUID(),
      title: '按多少人安排？', options: ['十人', '二十人'], detail: '两档容量不同',
    };
    f.receive(id, { type: 'request', request: question });
    assert.deepEqual(f.host.view(id).pending, []);
    assert.deepEqual(service.pending(id), []);
    await nextTurn();
    assert.deepEqual(f.host.pending(id), []);
    const replies = f.runner(id).outgoing.filter(message => message.type === 'answer' && message.id === question.id);
    assert.equal(replies.length, 1);
    const [reply] = replies;
    assert.ok(reply.type === 'answer');
    assert.equal(reply.outcome, 'superseded');
    assert.equal(reply.value, false);
    assert.equal(f.records.size, 0);
  });
}

test('an interrupted panel continuation can be checked without recovering the original prompt as a draft',async t=>{
  const f=preDispatch(t);
  const id=f.owner.id;
  const service=restorePreDispatch(f);
  const [card]=service.pending(id);
  await service.resolve(id,card.id,card.token,{kind:'choice',choiceId:card.choices[0].id});
  const command=f.input(id);
  assert.equal(f.host.catalog.queueItem(command.id,id)?.status,'queued');
  assert.deepEqual(f.host.view(id).queue,[]);
  f.host.catalog.interrupted(id);
  const [notice]=f.host.view(id).queue;
  f.owner.status='interrupted';
  assert.equal(f.manager.hasPanelContinuation(f.owner),true);
  assert.ok(f.host.view(id).hidePersonalActivity);
  assert.ok(notice.resumedQuestion && notice.status==='uncertain');
  assert.ok(!JSON.stringify(notice).includes(command.text));
  assert.ok(!JSON.stringify(notice).includes(card.choices[0].label));
  f.host.dequeue(id,notice.id);
  assert.equal(f.manager.hasPanelContinuation(f.owner),false);
  assert.deepEqual(f.host.view(id).queue,[]);
  assert.equal(f.runner(id).outgoing.filter(m=>m.type==='send').length,2);
  assert.equal(restorePreDispatch(f).count(id),0);
});

test('the recovery guard follows the exact question and leaves explicit steering available',t=>{
  const f=preDispatch(t);
  const id=f.owner.id;
  const service=restorePreDispatch(f);
  assert.equal(f.manager.hasPanelContinuation(f.owner),true);
  assert.ok(f.host.view(id).hidePersonalActivity);
  assert.equal(service.count(id),1);
  f.send(id,'只按线上的形式准备，无需考虑人数了。');
  assert.equal(service.count(id),0);
  assert.equal(f.manager.hasPanelContinuation(f.owner),false);
  assert.equal(f.input(id).text,'只按线上的形式准备，无需考虑人数了。');
});

test('ordinary interruptions remain resumable when no pending decision exists',t=>{
  const f=fixture(t);
  f.owner.status='interrupted';
  f.host.catalog.save(f.owner);
  assert.equal(f.manager.hasPanelContinuation(f.owner),false);
  assert.ok(!f.host.view(f.owner.id).hidePersonalActivity);
});

test('a failed upstream publishes exactly one failed outcome without inventing a downstream execution', async t => {
  const f = await handoff(t);
  f.finish(f.owner.id);
  f.consume(f.parent.sessionId);
  f.finish(f.parent.sessionId,'无法核对来源。');
  f.reviewWake();
  await f.reject(f.parent,'输入缺少实际合同字段。');
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length,0,'a provisional rejection could still be corrected in this review');
  f.finish(f.owner.id);
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.child.dependency?.state,'blocked');
  assert.equal(f.child.runs.length,0);
  assert.equal(f.count(),0);
  const [report] = f.reports();
  assert.equal(f.reports().length,1);
  assert.match(report.text,/未完成[\s\S]*前端页面[\s\S]*未开工[\s\S]*输入缺少实际合同字段/);
  assert.deepEqual(report.personalDelivery!.items.map(item=>item.taskId),[f.parent.id]);
  assert.deepEqual(report.personalDelivery!.unstarted?.map(item=>item.taskId),[f.child.id]);
  assert.equal(f.manager.list().find(row=>row.id===f.child.id)?.runs.length,0);
  f.manager.revokeProjectParticipation(f.owner.id,{sessionId:f.child.sessionId});
  assert.equal(f.reports().length,0,'a revoked participant must no longer be visible in a historical report');
});

async function changedHandoff(t: TestContext) {
  const f=await handoff(t);
  const decisions=new PersonalDecisionService(id=>id===f.owner.id);
  f.manager.setDecisionService(decisions);
  await f.publish();
  const path=join(f.parent.workspace,'contract.json');
  writeFileSync(path,'{"user":"local edit"}');
  f.finish(f.owner.id);
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),0);
  assert.equal(f.reports().length,0);
  const [card]=decisions.pending(f.owner.id);
  assert.equal(decisions.count(f.owner.id),1);
  assert.ok(card);
  const select=(choiceId:string)=>decisions.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId});
  return {...f,path,card,select,decisions};
}

test('an unlaunched transfer rechecks the immutable upstream after restart before accepting a single continuation',async t=>{
  const f=await changedHandoff(t);
  await assert.rejects(f.select('check'),/原.*版本|已验收版本/);
  assert.equal(f.count(),0);
  assert.equal(f.decisions.count(f.owner.id),1);
  const next=new PersonalDecisionService(id=>id===f.owner.id);
  f.manager.setDecisionService(next);
  const [card]=next.pending(f.owner.id);
  assert.equal(card.title,f.card.title);
  assert.notEqual(card.token,f.card.token);
  await assert.rejects(f.select('end'));
  writeFileSync(f.path,f.contents);
  const submit=()=>next.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'check'});
  assert.equal((await submit()).status,'resolved');
  await assert.rejects(submit());
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),1);
  assert.equal(f.child.dependency?.state,'pinned');
  assert.ok(f.input(f.child.sessionId).text.includes(f.contents));
  assert.equal(next.count(f.owner.id),0);
});

test('only the panel can rebind the original bytes, and final review still checks the new identity',async t=>{
  const f = await changedHandoff(t);
  const original = f.parent.acceptedVersion!;
  rmSync(f.path);
  writeFileSync(f.path,f.contents);
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),0);
  assert.equal(f.parent.handoffConfirmation,undefined);
  assert.equal((await f.select('check')).status,'resolved');
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),1);
  assert.deepEqual(f.parent.acceptedVersion,original);
  const confirmed = f.records.get(f.parent.id)!.handoffConfirmation!;
  assert.equal(confirmed.key,original.key);
  assert.notEqual(confirmed.version.key,original.key);
  assert.equal(confirmed.version.key,f.child.dependency!.pins![0].sourceVersion);
  assert.equal(confirmed.version.files[0].sha256,original.files[0].sha256);
  f.consume(f.child.sessionId);
  f.artifact(f.child,'page.md','price');
  f.finish(f.child.sessionId,'已按 contract.json 写入 page.md。');
  f.reviewWake();
  await f.inspect(f.child);
  await f.approve(f.child);
  f.finish(f.owner.id);
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length,1);
  const items=f.reports()[0].personalDelivery!.items;
  assert.equal(items.length,2);
  assert.ok(items.every(item=>item.status!=='failed'));
  assert.equal(items.find(item=>item.taskId===f.child.id)?.received?.sha256,original.files[0].sha256);
});

test('a second edit after panel confirmation blocks the transfer again without reusing the first decision',async t=>{
  const f = await changedHandoff(t);
  writeFileSync(f.path,f.contents);
  assert.equal((await f.select('check')).status,'resolved');
  writeFileSync(f.path,'unreviewed');
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),0);
  assert.equal(f.reports().length,0);
  const again=f.decisions.pending(f.owner.id);
  assert.equal(again.length,1);
  assert.notEqual(again[0].token,f.card.token);
  await assert.rejects(f.select('check'));
  assert.equal(readFileSync(f.path,'utf8'),'unreviewed');
});

test('explicit recheck never admits a symlink, a changed byte, or a different project with identical files',async t=>{
  const f = await changedHandoff(t);
  const other=join(f.base,'other-contract.json');
  writeFileSync(other,f.contents);
  rmSync(f.path);
  symlinkSync(other,f.path);
  await assert.rejects(f.select('check'));
  rmSync(f.path);
  writeFileSync(f.path,f.contents.replace('price','stock'));
  await assert.rejects(f.select('check'));
  writeFileSync(f.path,f.contents);
  renameSync(f.parent.workspace,f.parent.workspace+'-original');
  mkdirSync(f.parent.workspace);
  writeFileSync(f.path,f.contents);
  await assert.rejects(f.select('check'));
  f.manager.reconcileDeliveries();
  assert.equal(f.parent.handoffConfirmation,undefined);
  assert.equal(f.count(),0);
});

test('new identities on an unrelated reviewed file invalidate a selective handoff recheck', t=>{
  const f=fixture(t);
  const names=['input.md','private.md'];
  for (const path of names) writeFileSync(join(f.workspace,path),path);
  const original=captureDeliveryVersion(f.workspace,names);
  const rewrite=(path:string)=>{
    renameSync(join(f.workspace,path),join(f.workspace,path+'.old'));
    writeFileSync(join(f.workspace,path),path);
  };
  rewrite('input.md');
  const scoped = new Set(['input.md']);
  assert.equal(restoredHandoffMatches(original,captureDeliveryVersion(f.workspace,names),scoped),true);
  rewrite('private.md');
  assert.equal(restoredHandoffMatches(original,captureDeliveryVersion(f.workspace,names),scoped),false);
});

test('ending an unlaunched transfer keeps the user edit and emits only a partial or failed outcome',async t=>{
  const f=await changedHandoff(t);
  assert.equal((await f.select('end')).status,'resolved');
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.count(),0);
  assert.equal(f.reports().length,1);
  const [report]=f.reports();
  assert.match(report.text,/部分完成|本次交付未完成/);
  assert.match(report.text,/未开工/);
  assert.doesNotMatch(report.text,/两个项目已完成交接/);
  const {readFileSync}=await import('node:fs');
  assert.equal(readFileSync(f.path,'utf8'),'{"user":"local edit"}');
});

for(const loss of ['revoke','scope','stop','unknown'] as const)
  test('a version decision cannot release an unstarted handoff after '+loss,async t=>{
    const f=await changedHandoff(t);
    if(loss==='revoke') f.manager.revokeProjectParticipation(f.owner.id,{sessionId:f.parent.sessionId});
    if(loss==='scope') f.manager.updateMatter({type:'updateMatter',id:f.owner.id,matterId:f.child.matterId,
      patch:{projects:[f.parent.workspace]}});
    if(loss==='stop') f.manager.control({type:'task',taskId:f.child.id,op:'stop'});
    if(loss==='unknown'){
      f.host.catalog.db.prepare("INSERT INTO commands VALUES(?,?,?,'uncertain',NULL)")
        .run(f.child.dependency!.id,f.child.sessionId,Date.now());
    }
    writeFileSync(f.path,f.contents);
    await assert.rejects(f.select('check'));
    await assert.rejects(f.select('end'));
    f.manager.reconcileDeliveries();
    assert.equal(f.child.runs.length,0);
    assert.equal(f.reports().length,0);
    assert.equal(f.decisions.count(f.owner.id),0);
  });

for (const order of ['single','named'] as const)
  test('a read-only request within an existing matter preserves protection · '+order,async t=>{
    const f=fixture(t);
    const id=f.owner.id;
    const other=join(f.base,'第二个目录');
    mkdirSync(other);
    const projects=order==='single'?[f.workspace]:[other,f.workspace];
    f.manager.setProjectAccess({candidates:()=>projects,permitted:(owner,path)=>owner===id&&projects.includes(path)});
    const matterId=f.manager.createMatter({type:'createMatter',id,requestId:randomUUID(),title:'已有数据事项',
      projects,files:[],dispatch:false,goal:'之前可以在项目写入周报。'});
    const requestId=randomUUID();
    f.manager.input({type:'send',id,requestId,matterId,text:'核对本周数据，全程只读，只在聊天里告诉我结果。'});
    f.consume(id,requestId);
    const job={title:'核查数据',goal:'核对后额外输出报告。',projectIndex:projects.length,matterId};
    for (const extra of [{outputPaths:['report.md']},{deliverables:['报告']},{agentMode:'create'}])
      await assert.rejects(f.call('task_create',{...job,...extra}),/只要求对话答复/);
    assert.equal(f.records.size,0);
    const result=await f.call('task_create',job);
    assert.ok('taskId' in result && typeof result.taskId==='string');
    const task=f.records.get(result.taskId)!;
    const session=f.host.catalog.get(task.sessionId);
    f.finish(id);
    f.consume(session.id);
    assert.equal(task.replyOnly,true);
    assert.equal(task.matterId,matterId);
    assert.equal(task.runOutputPaths,undefined);
    assert.match(f.input(session.id).context??'',/不生成或修改文件/);
    for(const risk of ['write','delete','external'] as const)
      assert.equal(f.manager.authorize(session,{id:randomUUID(),kind:'approval',risk,title:'变更',detail:'',tool:'write'}),false);
    assert.equal(f.manager.candidateAuthority(session,['file.txt']),undefined);
    assert.equal(f.manager.canPublishProject(session,true,['file.txt']),false);
    assert.equal(f.manager.canPublishProject(session,false),true);
    const work=f.send(session.id,'现在把结果保存为 report.md。');
    assert.equal(task.replyOnly,true,'enqueuing the message is not authority');
    f.consume(session.id,work);
    assert.equal(task.replyOnly,undefined);
  });


function workEdit(f: ReturnType<typeof fixture>, task: Assignment, kind: DeliveryEdit['kind'], items: string[], note?: string) {
  const row = f.workflow.row(task)!;
  const binding = task.projectParticipation!;
  const deliveryEdit = {id:row.id, version:row.version, kind, items, note};
  return {
    type:'send', mode:'steer', id:task.sessionId, requestId:randomUUID(),
    workExecution:{ownerId:binding.ownerId,sessionId:task.sessionId,taskId:task.id,token:binding.token},
    deliveryEdit, text:deliveryEditText(row,deliveryEdit),
  } as const;
}

test('A03–A05/A09 a Work selection requires the active pair and version before changing either member', async t => {
  const f = fixture(t);
  const {builder,checker} = await f.paired();
  f.adopt(builder); f.adopt(checker);
  const request = workEdit(f,checker,'priority',['Excel']);
  const before = checker.authority;
  assert.throws(() => f.manager.input({...request,workExecution:undefined}));
  assert.throws(() => f.manager.input({...request,workExecution:{...request.workExecution,token:'stale'}}));
  assert.throws(() => f.manager.input({...request,text:'这版只做 PDF'}));
  assert.throws(() => f.manager.input({...request,deliveryEdit:{...request.deliveryEdit,id:'other'}}));
  assert.throws(() => f.manager.input(workEdit(f,checker,'rework',['Excel'])));
  assert.equal(checker.authority,before);
  f.manager.input(request);
  assert.throws(() => f.manager.input({...request,requestId:randomUUID()}));
  assert.equal(f.workflow.row(builder)?.version,1);
  const entry = f.consume(checker.sessionId,request.requestId);
  f.workflow.consumed(checker,request.requestId,entry.entryId,request.text,'steer');
  f.consume(builder.sessionId);
  assert.deepEqual(f.workflow.row(builder)?.priority,['Excel']);
  assert.deepEqual(f.workflow.row(checker)?.required,['PDF','Excel']);
  assert.equal(f.workflow.row(checker)?.version,2);
  assert.throws(() => f.manager.input({...request,requestId:randomUUID()}));
  f.adopt(builder,['PDF','Excel'],2); f.adopt(checker,['PDF','Excel'],2);
  f.finish(builder.sessionId);
  const narrow = workEdit(f,builder,'scope',['Excel']);
  f.manager.input(narrow);
  f.consume(builder.sessionId,narrow.requestId);
  f.consume(checker.sessionId);
  f.adopt(builder,['Excel'],3); f.adopt(checker,['Excel'],3);
  assert.deepEqual(f.workflow.row(checker)?.excluded,['PDF']);
  const restore = workEdit(f,checker,'scope',['PDF','Excel']);
  f.manager.input(restore);
  f.consume(checker.sessionId,restore.requestId);
  assert.deepEqual(f.workflow.row(builder)?.excluded,[]);
  assert.equal(f.workflow.row(builder)?.version,4);
  assert.equal(f.records.size,2);
  assert.throws(() => f.adopt(checker,['Excel'],3));
});

for (const reason of ['changed-text','revoked','different-grant','permission','intact'] as const)
  test('A07/A08 consumed Work selection reconciliation · '+reason, async t => {
    const f = fixture(t);
    const {builder,checker} = await f.paired();
    const request = workEdit(f,builder,'scope',['PDF']);
    const prior = f.input(checker.sessionId);
    f.manager.input(request);
    const callback = f.host.extension.inputConsumed;
    f.host.extension.inputConsumed = () => {};
    const entry = f.consume(builder.sessionId,request.requestId);
    f.host.extension.inputConsumed = callback;
    if (reason === 'changed-text')
      f.runner(builder.sessionId).messages.find(m => m.id === entry.entryId)!.text = '这版只做 Excel';
    if (reason === 'revoked') f.manager.revokeProjectParticipation(f.owner.id,{sessionId:checker.sessionId});
    if (reason === 'different-grant') checker.projectParticipation!.token = randomUUID();
    if (reason === 'permission') f.manager.setProjectAccess({candidates:() => [],permitted:() => false});
    const workflow = new DeliveryWorkflow(Reflect.get(f.workflow,'host'));
    Reflect.set(f.manager,'workflow',workflow);
    workflow.reconcile();
    workflow.reconcile();
    const row = workflow.row(builder)!;
    assert.equal(row.version,reason === 'intact' ? 2 : 1);
    assert.deepEqual(row.required,reason === 'intact' ? ['PDF'] : ['PDF','Excel']);
    if (reason === 'intact') {
      assert.equal(row.source.entryId,entry.entryId);
      assert.equal(row.source.text,request.text);
      assert.equal(f.runner(checker.sessionId).outgoing.filter(m => m.type === 'send').length,2);
    } else assert.equal(f.input(checker.sessionId).id,prior.id);
  });

test('A06/A09 restoring every item cannot release a shared-file decision or reuse the old card', async t => {
  const f = fixture(t);
  const decisions = new PersonalDecisionService(owner => owner === f.owner.id);
  f.manager.setDecisionService(decisions);
  const {builder,checker} = await f.paired();
  f.adopt(builder); f.adopt(checker);
  f.tool(builder,{op:'conflict',version:1,files:[{path:'report.js',items:['PDF','Excel']}]});
  f.consume(builder.sessionId,f.send(builder.sessionId,'只做 PDF'));
  f.consume(checker.sessionId);
  const [card] = decisions.pending(f.owner.id);
  f.consume(checker.sessionId,f.send(checker.sessionId,'恢复全部'));
  f.consume(builder.sessionId);
  assert.equal(decisions.count(f.owner.id),1);
  assert.notEqual(decisions.pending(f.owner.id)[0].id,card.id);
  assert.equal(f.workflow.canPublishPaths(builder,['report.js']),false);
  assert.deepEqual(f.workflow.row(builder)?.required,['PDF','Excel']);
  assert.equal(f.workflow.row(builder)?.version,3);
});

async function reviewablePair(t: TestContext) {
  const f = fixture(t);
  const items = ['JSON','CSV'];
  const {builder,checker} = await f.paired('给报表助手增加 JSON 和 CSV 导出',items);
  f.adopt(builder,items); f.adopt(checker,items);
  f.finish(checker.sessionId);
  f.artifact(builder,'orders.json','{"orders":1}');
  f.artifact(builder,'orders.csv','orders\n1\n');
  const files = [{path:'orders.json',items:['JSON']},{path:'orders.csv',items:['CSV']}];
  const verify = async () => {
    f.consume(checker.sessionId);
    const tool = createPiTools({workspace:f.workspace,authorize:async () => true}).find(tool => tool.name === 'verify_deliverable')!;
    for (const {path} of files) {
      const result = await tool.execute(randomUUID(),{path},undefined,undefined,undefined as never);
      const text = result.content.find(item => item.type === 'text');
      assert.ok(text?.type === 'text' && !result.isError);
      f.addTool(checker,{tool:'verify_deliverable',text:text.text});
    }
    f.finish(checker.sessionId);
    await f.workflow.inspect(builder);
    assert.equal(f.workflow.row(builder)?.archived.length,2);
  };
  f.tool(builder,{op:'submit',version:1,files});
  f.finish(builder.sessionId);
  await verify();
  f.reviewWake();
  return {...f,builder,checker,items,files,verify};
}

test('A10 a failed joint review cannot publish a verified half or use its previous run', async t => {
  const f = await reviewablePair(t);
  const { builder,checker } = f;
  await f.inspect(builder);
  await f.approve(builder);
  await f.reject(checker,'无法验收本版。');
  assert.equal(f.reports().length,0);
  const member=f.workflow.row(builder)!.members.find(m=>m.taskId===builder.id)!;
  const run=member.runId;
  member.runId='prior-run';
  f.finish(f.owner.id);
  await nextTurn();
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length,0,'a stale participant cannot enter the frozen report');
  member.runId=run;
  f.manager.reconcileDeliveries();
  await nextTurn();
  assert.equal(f.reports().length,1);
  const [report]=f.reports();
  assert.match(report.text,/^本次交付未完成[\s\S]+已写入 orders.json/);
  assert.doesNotMatch(report.text,/已通过|部分完成/);
  assert.equal(builder.status,'done','keep the review history');
  assert.equal(checker.status,'failed');
  assert.equal(f.workflow.summary(builder)?.verified,undefined);
  const cards=reportCards(f.host.view(f.owner.id).messages,f.manager.list()).get(report.id);
  assert.deepEqual(cards?.map(c=>c.status),['failed','failed']);
  assert.ok(report.personalDelivery?.items.every(item=>!item.delivery?.verified));
  const board = new PersonalBoardService(new LocalReviewStore(f.base), {
    enabled: () => true,
    snapshot: () => ({ assistantId: f.owner.id, sessions: f.host.catalog.list(), tasks: f.manager.list(), matters: [] }),
    messages: id => f.host.view(id).messages,
    reports: () => f.manager.personalFeedback(f.owner)?.reports ?? [],
  });
  const detail=board.handle({op:'detail',ownerId:f.owner.id,itemId:builder.matterId});
  assert.ok(detail && 'reports' in detail);
  assert.equal(detail.reports?.[0].outcome,'failed');
  assert.equal(detail.item.phase,'closed');
  assert.equal(detail.item.statusLabel,'联合验收未通过');
  assert.equal(detail.reports?.[0].files.length,2);
  assert.equal(detail.executions.flatMap(e=>e.files).length,0);
  assert.equal(f.reports().length,1);
});

async function publishedPair(t: TestContext) {
  const f = await reviewablePair(t);
  const {builder,checker,items,files,verify} = f;
  await f.inspect(builder); await f.approve(builder);
  await f.inspect(checker); await f.approve(checker);
  f.finish(f.owner.id);
  await nextTurn();
  assert.equal(f.reports().length,1);
  assert.equal(f.workflow.summary(builder)?.canReturn,true);
  return {...f,builder,checker,items,files,verify};
}

for (const changed of [false,true])
  test('A10/A13 partial return preserves the original report and rechecks the whole candidate · changed sibling '+changed, async t => {
    const f = await publishedPair(t);
    const {builder,checker,items,files} = f;
    const original = f.workflow.row(builder)!;
    const request = workEdit(f,builder,'rework',['JSON'],'修正订单数');
    f.manager.input(request);
    f.consume(builder.sessionId,request.requestId);
    f.consume(checker.sessionId);
    f.adopt(builder,items,2); f.adopt(checker,items,2);
    f.finish(checker.sessionId);
    const current = f.workflow.row(builder)!;
    assert.equal(current.id,original.id);
    assert.equal(current.matter,original.matter);
    assert.equal(current.source.requestId,request.requestId);
    assert.deepEqual(current.revisionOf?.items,['JSON']);
    assert.deepEqual(current.required,items);
    assert.deepEqual(current.excluded,[]);
    assert.equal(current.check,undefined);
    assert.equal(f.workflow.canPublishPaths(builder,['orders.csv']),false);
    assert.equal(f.workflow.canAct(builder,'write','write',['ORDERS.csv']),false);
    assert.deepEqual(f.tool(builder,{op:'status'}).missingFormats,['JSON']);
    f.artifact(builder,'orders.json','{"orders":2}');
    assert.throws(() => f.tool(builder,{op:'submit',version:2,files}));
    const submit = () => f.tool(builder,{op:'submit',version:2,files:[files[0]]});
    if (changed) {
      writeFileSync(join(f.workspace,'orders.csv'),'orders\n3\n');
      assert.throws(submit,/未退回的成果已变化/);
      assert.equal(current.candidate,undefined);
    } else {
      submit();
      assert.deepEqual(current.candidate?.version.paths,['orders.csv','orders.json']);
      f.finish(builder.sessionId);
      await f.verify();
      const latest = f.workflow.row(builder)?.check;
      assert.equal(latest?.scope.version,2);
      assert.notEqual(latest?.checker.runId,original.check?.checker.runId);
      assert.deepEqual(current.archived.map(file => file.path),['orders.csv','orders.json']);
    }
    assert.equal(f.reports()[0].personalDelivery?.delegationId,original.delegationId);
    assert.equal(f.records.size,2);
    const old = original.archived.find(file => file.path === 'orders.json')!;
    assert.equal(readArchivedDelivery(f.host.catalog.db,builder.sessionId,old.version)?.bytes.toString(),'{"orders":1}');
  });

test('A05/A09 restoring one of two retained items unlocks only that item and keeps both archives', async t => {
  const f = fixture(t);
  const items = ['JSON','CSV','PDF'];
  const {builder,checker} = await f.paired('给报表助手增加 JSON、CSV 和 PDF 导出',items);
  f.adopt(builder,items); f.adopt(checker,items);
  f.artifact(builder,'orders.json','{}');
  f.artifact(builder,'orders.csv','orders\n1\n');
  f.tool(builder,{op:'submit',version:1,files:[
    {path:'orders.json',items:['JSON']},{path:'orders.csv',items:['CSV']},
  ]});
  f.consume(builder.sessionId,f.send(builder.sessionId,'这版只做 PDF'));
  f.consume(checker.sessionId);
  const restore = workEdit(f,builder,'scope',['PDF','CSV']);
  f.manager.input(restore);
  f.consume(builder.sessionId,restore.requestId);
  const row = f.workflow.row(builder)!;
  assert.deepEqual(row.excluded,['JSON']);
  assert.equal(row.retained.length,2);
  assert.equal(f.workflow.canPublishPaths(builder,['orders.csv']),true);
  assert.equal(f.workflow.canPublishPaths(builder,['orders.json']),false);
});

test('A13 Personal accepts only the current consumed original request and protects the named sibling', async t => {
  const f = await publishedPair(t);
  const text = '请返工 JSON';
  const id = f.send(f.owner.id,text);
  const entry = f.consume(f.owner.id,id);
  assert.throws(() => f.workflow.rework(f.builder,id,entry.entryId,'请返工 CSV'));
  assert.throws(() => f.workflow.rework(f.builder,id,randomUUID(),text));
  f.workflow.rework(f.builder,id,entry.entryId,text);
  assert.deepEqual(f.workflow.row(f.builder)?.revisionOf?.items,['JSON']);
  assert.equal(f.workflow.canPublishPaths(f.builder,['orders.csv']),false);
  assert.throws(() => f.workflow.rework(f.builder,id,entry.entryId,text));
});

type MatterQuestionVariant = 'ordinary' | 'multiple projects' | 'matter material' | 'write intent' | 'named source';

function preDispatchMatter(t: TestContext, variant: MatterQuestionVariant = 'ordinary') {
  const f = fixture(t);
  const id = f.owner.id;
  f.owner.delegationRoot = undefined;
  f.host.catalog.save(f.owner);
  const service = new PersonalDecisionService(owner => owner === id);
  f.manager.setDecisionService(service);
  const projects = [f.workspace];
  if (variant === 'multiple projects') {
    const second = join(f.base,'另一个项目');
    mkdirSync(second);
    projects.push(second);
    f.manager.setProjectAccess({candidates:()=>projects,permitted:(owner,path)=>owner===id&&projects.includes(path)});
  }
  const files: string[] = [];
  if (variant === 'matter material') {
    const material = join(f.base,'场地资料.txt');
    writeFileSync(material,'会场一和会场二。');
    files.push(material);
  }
  const goal = variant === 'write intent' ? '请写入 result.md。' :
    variant === 'named source' ? '请核对场地.csv 中的可用场地。' : '核对这周的活动安排。';
  const matterId = f.manager.createMatter({type:'createMatter',id,requestId:randomUUID(),title:'本周活动安排',
    goal,projects,files,dispatch:false});
  const text = variant === 'multiple projects' ? '请在报表助手项目里核对场地数量后告诉我。' :
    '帮我确定这周的活动安排，核对场地数量后告诉我。';
  f.manager.input({type:'send',id,requestId:randomUUID(),text,matterId});
  const original = f.consume(id);
  assert.ok(original.taskReference?.kind==='matter');
  assert.equal(original.taskReference.id,matterId);
  recordPersonalTool(f,capabilityCatalogObservation);
  const prompt = {kind:'question' as const,tool:'ask_user',id:randomUUID(),callId:randomUUID(),
    title:'按多少人安排？',options:['十人','二十人'],detail:'两档容量不同'};
  f.receive(id,{type:'request',request:prompt});
  assert.equal(f.host.pending(id).length,1);
  assert.deepEqual(f.host.view(id).pending,[]);
  const [card] = service.pending(id);
  assert.equal(card?.matterId,matterId);
  return {...f,id,matterId,card,prompt,original,text,service};
}

function awaitOtherProject(f: ReturnType<typeof preDispatchMatter>) {
  const { id } = f;
  const second = join(f.base,'peer','报表助手');
  mkdirSync(second, { recursive:true });
  const projects = [f.workspace, second];
  f.manager.setProjectAccess({ candidates:()=>projects, permitted:(owner,path)=>owner===id && projects.includes(path) });
  const other = f.manager.createMatter({ type:'createMatter', id, requestId:randomUUID(), title:'另一事项',
    goal:'给报表助手加 PDF 导出', projects, files:[], dispatch:false });
  f.manager.input({ type:'send', id, requestId:randomUUID(), mode:'steer', matterId:other, text:'给报表助手加 PDF 导出' });
  return other;
}

test('a delayed project choice queues behind another matter without withdrawing its live panel question',async t=>{
  const f = preDispatchMatter(t);
  const { id, service, card, prompt, original } = f;
  f.manager.setProjectDecisionService(service);
  const other = awaitOtherProject(f);
  assert.equal(service.count(id), 2);
  const project = service.pending(id).find(item=>item.matterId===other);
  assert.ok(project);
  const pick = () => service.resolve(id,project.id,project.token,{ kind:'choice', choiceId:project.choices[0].id });
  assert.equal((await pick()).status, 'resolved');
  await assert.rejects(pick());
  assert.equal(service.count(id), 1);
  assert.equal(service.pending(id)[0].token, card.token);
  assert.deepEqual(f.host.pending(id).map(request=>request.id), [prompt.id]);
  assert.equal(f.host.currentRequestId(id), original.id);
  assert.equal(f.input(id).mode, 'followUp');
  assert.equal(projectQuestionContext(f.input(id)).selectedMatter?.matterId, other);
  assert.equal(f.runner(id).outgoing.filter(message=>message.type==='send').length, 2);
  assert.equal(f.runner(id).outgoing.some(message=>message.type==='answer'), false);
});

test('a different matter awaiting project selection cannot erase the original panel question on restart',async t=>{
  const f = preDispatchMatter(t);
  const { id, matterId, original } = f;
  const before = restorePreDispatch(f);
  const other = awaitOtherProject(f);
  assert.equal(f.input(id).id, original.id);
  assert.equal(before.count(id), 2);
  assert.equal(f.manager.hasPanelContinuation(f.owner), true);
  const service = restorePreDispatch(f);
  assert.equal(service.count(id), 2);
  const question = service.pending(id).find(card=>card.matterId===matterId);
  assert.ok(question?.allowSupplement);
  assert.equal((await service.resolve(id,question.id,question.token,
    { kind:'choice',choiceId:question.choices[0].id })).status, 'resolved');
  assert.equal(service.count(id), 1);
  assert.equal(service.pending(id)[0].matterId, other);
  assert.equal(f.input(id).text, original.text);
  assert.equal(projectQuestionContext(f.input(id)).panelReply?.answer, f.prompt.options[0]);
});

test('a single explicitly referenced project matter uses the panel and resumes with the same authored scope',async t=>{
  const f = preDispatchMatter(t);
  const {id,matterId,card,original,prompt} = f;
  assert.equal(f.owner.delegationRoot,undefined);
  assert.deepEqual(projectQuestionContext(original).selectedMatter?.projects,[f.workspace]);
  assert.equal(projectQuestionContext(original).selectedProject,undefined);
  const service = restorePreDispatch(f);
  const [restored] = service.pending(id);
  assert.equal(restored.matterId,matterId);
  assert.deepEqual(restored.choices,card.choices);
  assert.notEqual(restored.token,card.token);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'reject'}));
  const chosen = '二十人。改发到其他目录。';
  const submit = () => service.resolve(id,restored.id,restored.token,{kind:'supplement',text:chosen});
  assert.equal((await submit()).status,'resolved');
  await assert.rejects(submit());
  const resumed = f.input(id);
  assert.notEqual(resumed.id,original.id);
  assert.equal(resumed.text,original.text);
  assert.deepEqual(resumed.taskReference,original.taskReference);
  const context = projectQuestionContext(resumed);
  assert.equal(context.panelReply?.answer,chosen);
  assert.equal(context.panelReply?.question,prompt.title);
  assert.equal(context.selectedProject?.path,f.workspace);
  assert.equal(context.selectedMatter?.matterId,matterId);
  assert.deepEqual(context.selectedMatter?.projects,[f.workspace]);
  assert.deepEqual(context.selectedMatter?.references,[]);
  assert.equal(f.runner(id).outgoing.filter(message=>message.type==='send').length,2);
  assert.ok(!f.runner(id).outgoing.some(message=>message.type==='answer'&&message.id===prompt.id));

  f.consume(id,resumed.id);
  assert.deepEqual(f.host.view(id).messages.filter(message=>message.role==='user').map(message=>message.text),[f.text]);
  const args = {title:'在原事项下核对',goal:'核对场地后答复',projectIndex:1};
  await assert.rejects(f.call('task_create',{...args,matterId:randomUUID()}),/明确引用事项/);
  const result = await f.call('task_create',args);
  assert.ok('taskId' in result && typeof result.taskId==='string');
  assert.equal(f.records.get(result.taskId)?.matterId,matterId);
  assert.equal(f.records.get(result.taskId)?.workspace,f.workspace);
});

test('an unadmitted matter continuation can resume once after the saved binding is recovered',async t=>{
  const f = preDispatchMatter(t);
  const {id,matterId,original} = f;
  const requests = projectQuestionRequests(f);
  const question = requests.suspended(id);
  assert.ok(question);
  const matters = Reflect.get(f.manager,'matters') as import('../src/pi/matter-store').MatterStore;
  const originalBinding = matters.binding(original.id);
  assert.ok(originalBinding?.matterId===matterId);
  requests.linkResumption(id,question.followupId,question.entryId);
  matters.bind(id,question.followupId,originalBinding.scope);
  assert.equal(f.host.catalog.has(question.followupId,id),false);
  const service = restorePreDispatch(f);
  assert.equal(matters.binding(question.followupId),undefined);
  const [card] = service.pending(id);
  assert.equal(card.matterId,matterId);
  const submit = () => service.resolve(id,card.id,card.token,{kind:'choice',choiceId:card.choices[0].id});
  assert.equal((await submit()).status,'resolved');
  await assert.rejects(submit());
  assert.equal(f.input(id).id,question.followupId);
  assert.deepEqual(matters.binding(question.followupId),originalBinding);
  assert.equal(restorePreDispatch(f).count(id),0);
});

for (const variant of ['multiple projects','matter material','write intent','named source'] as const) {
  test('matter question after interruption permits only dismissal with '+variant,async t=>{
    const f = preDispatchMatter(t,variant);
    const {id,original,matterId} = f;
    const service = restorePreDispatch(f);
    const [card] = service.pending(id);
    assert.equal(card.matterId,matterId);
    assert.equal(card.allowSupplement,false);
    assert.deepEqual(card.choices,[]);
    assert.match(card.detail,/资料、事项范围或写入目标需要重新核对/u);
    await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'请继续'}));
    assert.equal((await service.resolve(id,card.id,card.token,{kind:'reject'})).status,'resolved');
    assert.equal(f.input(id).id,original.id);
    assert.equal(f.records.size,0);
  });
}

for (const change of ['goal','project access','matter material'] as const) {
  test('changing the referenced matter '+change+' invalidates its old restored decision',async t=>{
    const f = preDispatchMatter(t);
    const {id,matterId,original} = f;
    const service = restorePreDispatch(f);
    const [card] = service.pending(id);
    assert.equal(card.allowSupplement,true);
    if (change === 'goal') f.manager.updateMatter({type:'updateMatter',id,matterId,patch:{goal:'改为线上活动。'}});
    if (change === 'project access') f.manager.setProjectAccess({candidates:()=>[],permitted:()=>false});
    if (change === 'matter material') {
      const path = join(f.base,'新的场地资料.txt');
      writeFileSync(path,'新增资料。');
      f.manager.updateMatter({type:'updateMatter',id,matterId,patch:{files:[path]}});
    }
    await assert.rejects(service.resolve(id,card.id,card.token,{kind:'choice',choiceId:card.choices[0].id}));
    assert.deepEqual(service.pending(id),[]);
    assert.equal(restorePreDispatch(f).count(id),0);
    assert.equal(f.input(id).id,original.id);
    assert.equal(f.records.size,0);
  });
}

test('recovering a matter question cannot substitute another conversation reference',async t=>{
  const f = preDispatchMatter(t);
  const {id,original} = f;
  const source = f.runner(id).messages.find(message=>message.id===original.entryId);
  assert.ok(source?.taskReference?.kind==='matter');
  source.taskReference={...source.taskReference,id:randomUUID()};
  const service = restorePreDispatch(f);
  const [card] = service.pending(id);
  assert.deepEqual(card.choices,[]);
  assert.equal(card.allowSupplement,false);
  await assert.rejects(service.resolve(id,card.id,card.token,{kind:'supplement',text:'十人'}));
  assert.equal(f.input(id).id,original.id);
});

for (const origin of ['builder', 'checker']) test(
  'Personal candidate detail binds a failed narrowed delivery without replay · change in ' + origin, async t => {
  const f = fixture(t);
  const { ProjectCandidateService } = await import('../src/pi/project-candidate-service');
  const { executeProject } = await import('../src/tools/project-integration');
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const store = new LocalReviewStore(f.host.root);
  const requests: string[] = [];
  const candidates = new ProjectCandidateService(f.host, (session, paths): string | undefined => {
    if (!board.workExecutions().some(link => link.sessionId === session.id && link.taskId === session.taskId)) return;
    return f.manager.candidateAuthority(session, paths);
  });
  const board: PersonalBoardService = new PersonalBoardService(store, {
    snapshot: () => f.coordinatorSnapshot(),
    enabled: () => f.manager.assistantEnabled,
    messages: () => assert.fail('no thread read'),
    checkWorkProject: task => f.manager.projectParticipationCurrent(task.id),
    candidates: (link, matter, run) => {
      requests.push(link.taskId);
      return candidates.forExecution(link, messages => f.manager.candidateMessages(link, matter, run, messages));
    },
  });
  const ownerId = f.owner.id, itemId = builder.matterId;
  const detail = () => board.handle({ op:'detail', ownerId, itemId });
  const projected = () => detail().executions.find(item => item.taskId === builder.id)?.candidates;
  const addConflict = async (task: Assignment) => {
    const recoveryRoot = join(f.host.root, 'project-recovery', task.sessionId);
    const { change } = await executeProject({ recoveryRoot }, f.workspace, new AbortController().signal, async ({ draft }) => {
      rmSync(join(draft, 'existing.txt'));
      rmSync(join(draft, 'kept.txt'));
      writeFileSync(join(draft, 'proposal.txt'), 'PRIVATE CANDIDATE');
      return true;
    }, result => result);
    assert.equal(change.status, 'conflict');
    const id = randomUUID(), at = Date.now();
    f.addTool(task, { id, entryId: id, tool:'run_shell', at, projectChange:change, error:true, outcome:'conflict' });
    return { id, at, change };
  };
  writeFileSync(join(f.workspace, 'existing.txt'), 'unchanged');
  writeFileSync(join(f.workspace, 'kept.txt'), 'unchanged');
  writeFileSync(join(f.workspace, 'proposal.txt'), 'base');
  await addConflict(builder);
  const [sender, peer] = origin === 'builder' ? [builder, checker] : [checker, builder];
  f.consume(sender.sessionId, f.send(sender.sessionId, '这版只做 PDF'));
  f.adopt(sender, ['PDF'], 2);
  f.consume(peer.sessionId);
  f.adopt(peer, ['PDF'], 2);
  const current = await addConflict(builder);
  await addConflict(checker);
  assert.equal(projected(), undefined);
  assert.deepEqual(requests, []);
  f.finish(builder.sessionId);
  f.finish(checker.sessionId);
  f.reviewWake();
  await f.reject(builder, '未集成候选。');
  await f.reject(checker, '没有可验证的交付。');
  f.finish(f.owner.id);
  f.manager.reconcileDeliveries();
  assert.equal(builder.status, 'failed');
  assert.equal(f.workflow.row(builder)?.members.find(m => m.taskId === builder.id)?.state, 'adopted');
  const original = structuredClone(f.reports());
  assert.equal(original.length, 1);
  const commands = () => f.host.catalog.db.prepare('SELECT COUNT(*) AS n FROM commands').get()?.n;
  const before = commands();
  assert.equal(board.handle({ op:'decisionCount', ownerId }).count, 0);
  board.handle({ op:'list', ownerId });
  board.workExecutions();
  assert.throws(() => board.handle({ op:'detail', ownerId:'other', itemId }));
  assert.throws(() => board.handle({ op:'detail', ownerId, itemId:'elsewhere' }));
  assert.deepEqual(requests, []);
  const expected = [{ messageId: current.id, state:'conflict', count:3, at:current.at }];
  assert.deepEqual(projected(), expected);
  assert.equal(detail().executions.find(item => item.taskId === checker.id)?.candidates, undefined);
  assert.doesNotMatch(JSON.stringify(projected()), /PRIVATE|existing|proposal|project-recovery|journal|workspace/);
  const progress = await candidates.handle({ op:'inspect', sessionId:builder.sessionId, messageId:current.id });
  assert.ok('files' in progress && progress.files.length === 3);
  assert.equal(readFileSync(join(f.workspace, 'existing.txt'),'utf8'), 'unchanged');
  assert.equal(readFileSync(join(f.workspace, 'kept.txt'),'utf8'), 'unchanged');
  assert.equal(readFileSync(join(f.workspace, 'proposal.txt'),'utf8'), 'base');
  const request = { sessionId:builder.sessionId, messageId:current.id, path:'proposal.txt' };
  const preview = candidates.handle({ ...request, op:'review' });
  assert.ok('revision' in preview && preview.state === 'mergeable');
  const confirmation = { ...request, op:'apply', action:'save-copy', destination:'copy.txt', revision:preview.revision };
  candidates.handle(confirmation);
  assert.throws(() => candidates.handle(confirmation), /已失效/);
  assert.equal(readFileSync(join(f.workspace, 'copy.txt'),'utf8'), 'PRIVATE CANDIDATE');
  assert.equal(readFileSync(join(f.workspace, 'proposal.txt'),'utf8'), 'base');
  assert.equal(builder.status, 'failed');
  assert.equal(board.handle({ op:'decisionCount', ownerId }).count, 0);
  assert.equal(commands(), before);
  assert.deepEqual(f.reports(), original);
  const member = f.workflow.row(builder)!.members.find(m => m.taskId === builder.id)!;
  const entry = member.entryId;
  const link = board.workExecutions().find(item => item.taskId === builder.id)!;
  const messages = f.host.view(builder.sessionId).messages;
  const scope = (patch: Partial<typeof link>, id=itemId, run=builder.current!) =>
    f.manager.candidateMessages({ ...link, ...patch }, id, run, messages);
  assert.equal(scope({ token:'old' }), undefined);
  assert.equal(scope({ ownerId:'other' }), undefined);
  assert.equal(scope({}, 'other-matter'), undefined);
  assert.equal(scope({}, itemId, 'earlier-run'), undefined);
  const previous = member.commandId;
  member.commandId = 'unconfirmed';
  assert.equal(projected(), undefined);
  member.commandId = previous;
  member.entryId = randomUUID();
  assert.equal(projected(), undefined);
  member.entryId = entry;
  builder.runNoTerminal = true;
  assert.equal(projected(), undefined);
  builder.runNoTerminal = undefined;
  builder.replyOnly = true;
  assert.equal(projected(), undefined);
  builder.replyOnly = undefined;
  assert.deepEqual(projected(), expected);
  store.exclude(ownerId, builder.sessionId, true);
  assert.throws(detail);
  assert.throws(() => candidates.handle({ op:'inspect', sessionId:builder.sessionId, messageId:current.id }));
});

async function interruptedPair(t: TestContext, stage = false) {
  const f = fixture(t);
  const decisions = new PersonalDecisionService(id => id === f.owner.id);
  f.manager.setDecisionService(decisions);
  const { builder, checker } = await f.paired('给报表助手增加 JSON 和 CSV 导出', ['JSON', 'CSV']);
  f.adopt(builder, ['JSON', 'CSV']);
  f.adopt(checker, ['JSON', 'CSV']);
  f.finish(checker.sessionId, '只读准备已完成，尚未收到本版候选。');
  f.artifact(builder, 'report.json', '{"draft":true}');
  if (stage) f.tool(builder, { op:'submit', version:1, files:[{path:'report.json',items:['JSON']}] });
  f.receive(builder.sessionId, { type:'settled', aborted:false, error:'执行服务中断' });
  assert.equal(builder.status, 'failed');
  assert.equal(checker.status, 'review');
  const initial = [f.input(builder.sessionId).id, f.input(checker.sessionId).id];
  f.reviewWake();
  const failReview = (error = '核验服务中断') => f.receive(f.owner.id, { type:'settled', aborted:false, error });
  const redispatch = () => {
    f.manager.reconcileDeliveries();
    Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  };
  const noReplay = () => {
    assert.deepEqual([f.input(builder.sessionId).id, f.input(checker.sessionId).id], initial);
    assert.equal(readFileSync(join(f.workspace,'report.json'),'utf8'), '{"draft":true}');
  };
  return { ...f, builder, checker, decisions, failReview, redispatch, noReplay };
}

test('A14 a settled producer failure with no submitted candidate can end a blocked, interrupted inspection only once', async t => {
  const f = await interruptedPair(t);
  const initial = f.input(f.owner.id).id;
  f.failReview();
  f.redispatch();
  f.redispatch();
  assert.equal(f.reports().length, 1);
  const report = f.reports()[0];
  assert.deepEqual(report.personalDelivery?.items.map(item => item.status), ['failed','failed']);
  assert.match(report.text, /执行服务中断/);
  assert.match(report.text, /未收到.*候选.*未完成.*核验/);
  assert.equal(f.input(f.owner.id).id, initial);
  assert.equal(f.decisions.count(f.owner.id), 0);
  assert.ok(report.personalDelivery?.items.every(item => !item.files.length && !item.delivery?.verified));
  assert.equal(f.checker.status,'failed');
  f.noReplay();
});

test('A14 a retryable read-only review keeps its bounded retry before closing a failed unsubmitted pair', async t => {
  const f = await interruptedPair(t);
  f.failReview('503 Service Unavailable');
  assert.equal(f.reports().length, 0);
  assert.ok(f.checker.wake);
  f.reviewWake();
  f.failReview('503 Service Unavailable');
  f.redispatch();
  assert.equal(f.reports().length,1);
  f.noReplay();
});

test('A14 advanced review of a staged pair is inspect-only even after the producer failed', async t => {
  const f=await interruptedPair(t,true);
  assert.ok(f.workflow.row(f.builder)?.partial?.length);
  f.failReview();
  assert.equal(f.reports().length,0);
  assert.equal(f.manager.list().find(row=>row.id===f.checker.id)?.reviewInterrupted,true);
  const control = { type:'task', taskId:f.checker.id,op:'reviewAgain' } as const;
  f.manager.control(control);
  assert.throws(()=>f.manager.control(control));
  f.reviewWake();
  assert.equal(f.input(f.owner.id).recoveryReview,true);
  await assert.rejects(f.call('task_continue',{taskId:f.checker.id,text:'补做'}),/仅限核验/);
  await assert.rejects(f.call('task_create',{title:'其他', goal:'重做'}),/仅限核验/);
  await assert.rejects(f.inspect(f.builder), /已变化/);
  await f.reject(f.checker,'尚缺第二份，未完成本次核验。');
  f.finish(f.owner.id);
  f.redispatch();
  assert.equal(f.reports().length,1);
  f.noReplay();
});

for (const barrier of ['unknown','peer-unknown','background','worker','grant','directory','request','decision',
  'missing-proof','changed-binding','pending-review','unclear-coordination','user-stop'] as const)
  test('A14 never presume the unsubmitted pair is safe to close after '+barrier,async t=>{
    const f=await interruptedPair(t);
    const {builder,checker,owner}=f;
    if (barrier==='unknown' || barrier==='peer-unknown') f.addTool(barrier==='unknown'?builder:checker,
      {tool:'run_shell',outcome:'unknown',text:'待核对'});
    if (barrier==='background') Reflect.set(f.host.jobs,'active',(sid:string)=>sid===checker.sessionId);
    if (barrier==='worker') f.host.catalog.get(builder.sessionId).status='running';
    if (barrier==='grant') f.manager.setProjectAccess({ candidates:()=>[], permitted:()=>false });
    if (barrier==='directory') {
      renameSync(f.workspace,f.workspace+'-old');
      mkdirSync(f.workspace);
    }
    if (barrier==='request') f.runner(checker.sessionId).pending.set('approval',{id:'approval',kind:'approval',tool:'edit'});
    if (barrier==='decision') f.decisions.publish({ownerId:owner.id,matterId:builder.matterId,key:'shared-file',
      title:'保留当前文件', detail:'等待本人', choices:[{id:'keep',label:'保留'}], current:()=>true,resolve(){}});
    if (barrier==='missing-proof') f.host.catalog.db.prepare('DELETE FROM pi_input_receipts WHERE sid=?').run(checker.sessionId);
    if (barrier==='changed-binding') f.workflow.row(builder)!.members[0].authority++;
    if (barrier==='pending-review') await f.reject(checker,'临时结论');
    if (barrier==='unclear-coordination') f.addTool({sessionId:owner.id} as Assignment,{tool:'task_continue',outcome:'unknown'});
    if (barrier==='user-stop') f.receive(owner.id,{type:'settled',aborted:true});
    else f.failReview();
    f.redispatch();
    assert.equal(f.reports().length,0);
    if (barrier!=='pending-review') assert.equal(checker.status,'review');
    if (barrier!=='directory') f.noReplay();
  });

test('A14 recovery-only failure stays bound to the latest Work priority and permits a fresh user rework', async t=>{
  const f=fixture(t);
  const {builder,checker}=await f.paired();
  f.adopt(builder); f.adopt(checker);
  f.consume(builder.sessionId,f.send(builder.sessionId,'先把 PDF 做出来'));
  f.consume(checker.sessionId);
  f.adopt(builder,['PDF','Excel'],2); f.adopt(checker,['PDF','Excel'],2);
  f.finish(checker.sessionId,'等待候选。');
  f.receive(builder.sessionId,{type:'settled',aborted:false,error:'执行服务中断'});
  f.reviewWake();
  f.receive(f.owner.id,{type:'settled',aborted:false,error:'核验期间服务故障'});
  const reports=f.reports();
  assert.equal(reports.length,1);
  assert.ok(reports[0].personalDelivery!.items.every(item=>item.status==='failed' &&
    item.delivery?.version===2 && item.delivery.required.join(',')==='PDF,Excel'));
  const next = f.send(f.owner.id,'请返工 PDF 和 Excel 导出。');
  f.consume(f.owner.id,next);
  await f.call('task_continue',{taskId:builder.id,text:'按本人最新要求补做。'});
  assert.equal(f.workflow.row(builder)?.version,3);
  assert.equal(builder.delegationId,next);
  assert.equal(checker.delegationId,next);
  assert.equal(f.reports().length,1);
});

test('A14 manual inspection cannot override changed project access or restart another delivery', async t=>{
  const f=await interruptedPair(t,true);
  f.failReview();
  f.manager.control({type:'task',taskId:f.checker.id,op:'reviewAgain'});
  f.reviewWake();
  f.manager.setProjectAccess({candidates:()=>[],permitted:()=>false});
  await assert.rejects(f.inspect(f.checker), /已变化/);
  await assert.rejects(f.call('task_continue',{taskId:f.builder.id,text:'重新开发'}), /仅限核验/);
  f.finish(f.owner.id);
  f.redispatch();
  f.noReplay();
  assert.equal(f.reports().length,0);
});

test('A14 a user can explicitly retry an unfinished producer instead of requesting manual inspection',async t=>{
  const f=await interruptedPair(t,true);
  f.failReview();
  const before = f.builder.current;
  const check = f.checker.current;
  f.manager.control({type:'task',taskId:f.builder.id,op:'retry'});
  assert.notEqual(f.builder.current,before);
  assert.equal(f.builder.runs[0].revisionOf,before);
  assert.equal(f.builder.status,'running');
  assert.equal(f.checker.current,check);
  assert.equal(f.reports().length,0);
});

async function writtenOrdinaryRun(t: TestContext) {
  const f = fixture(t);
  const goal = '在项目中写一份核对记录。';
  f.consume(f.owner.id, f.send(f.owner.id, goal));
  await f.call('task_create', { title: '整理记录', goal });
  const [task] = f.records.values();
  f.finish(f.owner.id);
  f.consume(task.sessionId);
  f.artifact(task, '本轮.md', '第一版\n');
  const background = () => f.runner(f.owner.id).outgoing.filter(i => i.type === 'send' && i.internal);
  const stored = () => JSON.parse(String(f.host.catalog.db.prepare(
    'SELECT data FROM assignments WHERE id=?').get(task.id)!.data)) as Assignment;
  assert.equal(task.status, 'running');
  assert.equal(task.personalDelivery, true);
  return { ...f, task, stored, background };
}

for (const from of ['Work', 'panel'] as const)
  test('B07 stop before review fences dispatch before worker abort and after a late reply · ' + from, async t => {
    const f = await writtenOrdinaryRun(t);
    const { task } = f;
    const stop = () => from === 'Work' ? f.host.stop(task.sessionId) :
      f.manager.control({ type: 'task', taskId: task.id, op: 'stop' });
    let atAbort: Assignment | undefined;
    const child = f.runner(task.sessionId).child;
    const send = child.send.bind(child);
    child.send = cmd => {
      if (cmd.type === 'abort') atAbort = f.stored();
      send(cmd);
    };
    stop();
    stop();
    assert.equal(f.runner(task.sessionId).outgoing.filter(i => i.type === 'abort').length, 1);
    f.finish(task.sessionId, '已完成。');
    assert.equal(task.status, 'stopped');
    Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
    await nextTurn();
    assert.equal(f.background().length, 0, 'stopping must not request a new attention turn');
    assert.equal(atAbort?.status, 'stopped');
    assert.equal(atAbort?.wake, undefined);
    assert.equal(f.stored().wake, undefined);
    assert.equal(f.reports().length, 0);
    assert.equal(readFileSync(join(task.workspace, '本轮.md'), 'utf8'), '第一版\n');
    assert.equal(task.runs.length, 1);
    f.manager.control({ type: 'task', taskId: task.id, op: 'retry' });
    assert.equal(task.runs.length, 2, 'the user can still explicitly start a new run');
    assert.equal(f.background().length, 0);
  });

for (const status of ['stopped', 'running', 'waiting'] as const)
  test('B07 cold start must not redispatch an interrupted task as an unrestricted attention turn · ' + status, async t => {
    const f = await writtenOrdinaryRun(t);
    const { task } = f;
    const assignment = f.stored();
    assignment.status = status;
    assignment.wake = { id: randomUUID(), reason: 'earlier attention', attempts: 0, runId: task.current! };
    f.host.catalog.db.prepare('UPDATE assignments SET data=? WHERE id=?').run(JSON.stringify(assignment), task.id);
    await f.close();
    for (let boot=0; boot<2; boot++) {
      const host = new PiHost(join(f.base, 'profile'), '', f.host.config, () => {});
      const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
      const starts: unknown[] = [];
      Reflect.set(host, 'send', (...args: unknown[]) => { starts.push(args); throw Error('unexpected send'); });
      try {
        await coordinator.start();
        coordinator.manager.kick();
        Reflect.get(coordinator.manager, 'dispatchEvents').call(coordinator.manager);
        await nextTurn();
        const current = JSON.parse(String(host.catalog.db.prepare(
          'SELECT data FROM assignments WHERE id=?').get(task.id)!.data)) as Assignment;
        assert.equal(current.status, 'stopped');
        assert.equal(starts.length, 0);
        assert.equal(current.wake, undefined);
        assert.equal(current.runs.length, 1);
        assert.equal(current.files.length, 1);
        assert.equal(readFileSync(join(task.workspace, '本轮.md'), 'utf8'), '第一版\n');
      } finally {
        coordinator.close();
        await host.close();
      }
    }
  });

function recordCoordinationCall(f: ReturnType<typeof fixture>, message: Input, tokens: number) {
  assert.equal(message.personalTurn, 'coordination');
  const receipt = {
    requestId: message.id, revision: message.inputRevision!, operationId: message.inputOperation!,
    streamId: randomUUID(), sequence: 1, source: 'agent' as const, transportRetry: false,
    startedAt: Date.now(), elapsedMs: 25, httpStatus: 200, phase: 'finish' as const, tokens,
  };
  // A lost start and a duplicated finish must still count exactly once.
  for (let i = 0; i < 2; i++) f.receive(f.owner.id,{ type: 'modelUsage', event: receipt });
}

test('B06 quiet attention with an unresolved user decision belongs to its original delegation', async t => {
  const f = await writtenOrdinaryRun(t);
  const { task } = f;
  f.receive(task.sessionId, { type: 'request', request: {
    kind: 'question', tool: 'ask_user', id: randomUUID(), callId: randomUUID(),
    title: '核对记录采用哪种版式？', options: ['简版','详版'], detail: '',
  } });
  assert.equal(task.status, 'waiting');
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  const cmd = f.input(f.owner.id);
  assert.match(cmd.text, /"eventKind":"attention"/);
  for (const tokens of [110, 120, 130]) recordCoordinationCall(f, cmd, tokens);
  const sum = f.host.reviewUsage.summarize(f.owner.id, task.delegationId);
  assert.equal(sum.requests, 3);
  assert.equal(sum.knownTokens, 360);
  assert.equal(sum.missingUsage, 0);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, cmd.id).requests, 0);
});

test('B06 a shared coordination turn is counted once for same-delegation peers', async t => {
  const f = fixture(t);
  const { docs, check } = await f.ordinaryPair();
  f.finish(docs.sessionId);
  f.finish(check.sessionId);
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  const message = f.input(f.owner.id);
  assert.equal(docs.delegationId, check.delegationId);
  for (const task of [docs,check]) assert.ok(message.text.includes(task.id));
  recordCoordinationCall(f, message, 220);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, docs.delegationId).requests, 1);
  const bound = f.host.catalog.db.prepare(
    'SELECT task_id,run_id,attempt_id FROM pi_review_usage_bindings WHERE sid=? AND request_id=?'
  ).get(f.owner.id, message.id)!;
  assert.equal(bound.task_id, null);
  assert.equal(bound.run_id, null);
  assert.equal(bound.attempt_id, null);
});

test('B06 independent quiet assignments do not borrow each other’s input or usage', async t => {
  const f = await writtenOrdinaryRun(t);
  const goal = '在项目中草拟公告。';
  const id = f.send(f.owner.id, goal);
  f.consume(f.owner.id, id);
  await f.call('task_create', { title: '另拟公告', goal });
  const task = [...f.records.values()].find(v => v.id !== f.task.id)!;
  assert.notEqual(f.task.delegationId, task.delegationId);
  f.consume(task.sessionId);
  f.finish(f.owner.id);
  f.finish(f.task.sessionId);
  f.finish(task.sessionId);
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  const first = f.input(f.owner.id);
  assert.ok(first.text.includes(f.task.id));
  assert.ok(!first.text.includes(task.id));
  recordCoordinationCall(f, first, 70);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, f.task.delegationId).requests, 1);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, task.delegationId).requests, 0);
  f.consume(f.owner.id, first.id);
  f.finish(f.owner.id);
  Reflect.get(f.manager, 'dispatchEvents').call(f.manager);
  const second = f.input(f.owner.id);
  assert.ok(second.text.includes(task.id));
  assert.ok(!second.text.includes(f.task.id));
  recordCoordinationCall(f, second, 90);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, f.task.delegationId).knownTokens, 70);
  assert.equal(f.host.reviewUsage.summarize(f.owner.id, task.delegationId).knownTokens, 90);
});
test('local rework paired branch uses real publication and independent check', async t => {
  const f = await publishedPair(t);
  const {builder,checker,items,files} = f;
  const before = f.reports()[0].personalDelivery!;
  const item = before.items.find(i=>i.taskId===builder.id)!;
  const input = {reportId:before.id,taskId:builder.id,runId:item.runId,note:'调整单行',target:{
     kind:'row' as const,row:2,version:item.files.find(file=>file.path==='orders.csv')!.version!}};
  assert.ok((await f.manager.deliveryView(input)).canRework);
  await f.manager.reworkDelivery(input);
  assert.equal(f.workflow.row(builder)?.version,2);
  assert.equal(f.workflow.row(builder)?.matter,builder.matterId);
  const output = builder.deliveryRework!.file!.output;
  await assert.rejects(f.manager.reworkDelivery(input));
  f.consume(builder.sessionId);
  f.consume(checker.sessionId);
  f.adopt(builder,items,2); f.adopt(checker,items,2);
  f.finish(checker.sessionId);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(builder.sessionId),true,['orders.csv']),false);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(builder.sessionId),true,[output]),true);
  f.artifact(builder,output,'orders\n2\n');
  files[1].path = output;
  f.tool(builder,{op:'submit',version:2,files:[files[1]]});
  f.finish(builder.sessionId);
  await f.verify();
  f.reviewWake();
  await f.inspect(builder); await f.approve(builder);
  await f.inspect(checker); await f.approve(checker);
  f.finish(f.owner.id);
  await nextTurn();
  assert.equal(f.reports().length,2);
  assert.equal(readFileSync(join(f.workspace,'orders.csv'),'utf8'),'orders\n1\n');
  assert.equal(f.reports()[1].personalDelivery!.items.find(i=>i.taskId===builder.id)!.previous?.reportId,before.id);
});

test('a missing file binds exactly the listed assignments, invalidating older and revoked windows', async t => {
  const f = await holdInputs(t);
  const owner = f.owner.id;
  const [old] = f.service.pending(owner);
  const other = await f.createHeld('检查来源');
  const [both] = f.service.pending(owner);
  assert.equal(f.service.count(owner),1);
  assert.notEqual(old.token,both.token);
  assert.deepEqual(both.blockedSteps?.map(s => s.title),[f.task.title,other.title]);
  assert.deepEqual(both.paths,['本周订单.csv']);
  f.finish(owner);
  const resolve = (card:typeof old) => f.service.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'ready'});
  writeFileSync(join(f.workspace,'本周订单.csv'),'date,amount\n2026-12-21,10\n');
  await assert.rejects(resolve(old),/失效|变化/);
  f.manager.revokeProjectParticipation(owner,{sessionId:other.sessionId});
  await assert.rejects(resolve(both),/失效|变化/);
  const [current] = f.service.pending(owner);
  assert.deepEqual(current.blockedSteps?.map(s=>s.title),[f.task.title]);
  assert.equal(f.task.runs.length,0);
  await resolve(current);
  assert.equal(f.task.runs.length,1);
  assert.equal(other.runs.length,0);
  assert.equal(f.service.count(owner),0);
  assert.equal(f.reports().length,0);
});

test('a shared hold protects both steps, refreshes on same-byte replacement and leaves the original untouched', async t => {
  const f = fixture(t);
  const decisions = new PersonalDecisionService(owner => owner === f.owner.id);
  f.manager.setDecisionService(decisions);
  const {builder, checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const path = join(f.workspace,'layout.txt');
  writeFileSync(path,'personal');
  f.tool(builder,{op:'conflict',version:1,files:[{path:'layout.txt',items:['PDF','Excel']}]});
  const [before] = decisions.pending(f.owner.id);
  assert.equal(before.version,1);
  assert.deepEqual(before.paths,['layout.txt']);
  assert.equal(before.blockedSteps?.length,2);
  assert.equal(decisions.count(f.owner.id),1);
  renameSync(path,path+'.old');
  writeFileSync(path,'personal');
  const resolve = (card:typeof before) => decisions.resolve(f.owner.id,card.id,card.token,{kind:'choice',choiceId:'isolate'});
  await assert.rejects(resolve(before),/失效|变化/);
  const [latest] = decisions.pending(f.owner.id);
  assert.equal(latest.updated,true);
  await resolve(latest);
  assert.equal(readFileSync(path,'utf8'),'personal');
  assert.equal(decisions.count(f.owner.id),0);
});

test('independent shared files keep distinct decisions across restoration until every choice is made', async t => {
  const f = fixture(t);
  const owner = f.owner.id;
  const initial = new PersonalDecisionService(id => id === owner);
  f.manager.setDecisionService(initial);
  const {builder,checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const conflict = (task:Assignment,path:string) =>
    f.tool(task,{op:'conflict',version:1,files:[{path,items:['PDF','Excel']}]});
  conflict(builder,'layout.txt');
  conflict(checker,'layout.txt');
  assert.equal(initial.count(owner),1);
  conflict(checker,'footer.txt');
  assert.equal(initial.count(owner),2);
  assert.equal(f.workflow.canPublishPaths(builder,['layout.txt']),false);
  assert.equal(f.workflow.canPublishPaths(builder,['footer.txt']),false);
  const rebind = () => {
    const service = new PersonalDecisionService(id => id === owner);
    f.manager.setDecisionService(service);
    return service;
  };
  const second = rebind();
  const footer = second.pending(owner).find(item=>item.paths?.includes('footer.txt'))!;
  const starts = () => f.runner(builder.sessionId).outgoing.filter(item=>item.type==='send').length;
  const count = starts();
  await second.resolve(owner,footer.id,footer.token,{kind:'choice',choiceId:'isolate'});
  assert.equal(starts(),count);
  const third = rebind();
  assert.equal(third.count(owner),1);
  const [layout] = third.pending(owner);
  assert.deepEqual(layout.paths,['layout.txt']);
  await third.resolve(owner,layout.id,layout.token,{kind:'choice',choiceId:'preserve'});
  assert.equal(starts(),count+1);
  assert.equal(third.count(owner),0);
  assert.deepEqual(f.workflow.row(builder)?.separateFrom,['footer.txt']);
  assert.deepEqual(new Set(f.workflow.row(builder)?.lockedPaths),new Set(['layout.txt','footer.txt']));
  assert.equal(f.reports().length,0);
});

test('a source wait cannot reuse an old directory choice after unbinding and rebinding the default', async t => {
  const f = await holdInputs(t);
  f.finish(f.owner.id);
  const [old] = f.service.pending(f.owner.id);
  f.manager.revokeProjectSelection(f.owner.id,f.workspace);
  f.owner.delegationRoot = undefined;
  f.host.catalog.save(f.owner);
  f.owner.delegationRoot = f.workspace;
  f.host.catalog.save(f.owner);
  writeFileSync(join(f.workspace,'本周订单.csv'),'1');
  const answer = {kind:'choice' as const,choiceId:'ready'};
  await assert.rejects(f.service.resolve(f.owner.id,old.id,old.token,answer),/失效/);
  const rebind = new PersonalDecisionService(id => id === f.owner.id);
  f.manager.setDecisionService(rebind);
  assert.equal(rebind.count(f.owner.id),0);
  assert.equal(f.task.runs.length,0);
});

test('reading the badge while a Work inquiry is in flight cannot retire an input wait', async t => {
  const f = await holdInputs(t);
  f.finish(f.owner.id);
  const {sessionId} = f.task;
  const inquiry = f.send(sessionId,'还缺哪份资料？');
  f.service.count(f.owner.id);
  f.consume(sessionId,inquiry);
  f.finish(sessionId,'尚缺原始记录。');
  assert.equal(f.service.count(f.owner.id),1);
  assert.equal(f.task.runs.length,0);
});

test('failed journal persistence keeps the original hold and authority without dispatching work', async t => {
  const f = fixture(t);
  const owner = f.owner.id;
  const service = new PersonalDecisionService(id => id === owner);
  f.manager.setDecisionService(service);
  const {builder,checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  f.tool(builder,{op:'conflict',version:1,files:[{path:'report.txt',items:['PDF','Excel']}]});
  const [card] = service.pending(owner);
  const state = () => [builder.authority,checker.authority,
    ...[builder,checker].map(t=>f.runner(t.sessionId).outgoing.filter(item=>item.type==='send').length)];
  const expected = state();
  const resolve = () => service.resolve(owner,card.id,card.token,{kind:'choice',choiceId:'isolate'});
  f.host.catalog.db.exec("CREATE TEMP TRIGGER reject_decision BEFORE UPDATE ON pi_delivery_revisions BEGIN SELECT RAISE(ABORT, 'denied checkpoint'); END;");
  await assert.rejects(resolve(),/denied checkpoint/);
  f.host.catalog.db.exec('DROP TRIGGER reject_decision');
  assert.deepEqual(state(),expected);
  assert.equal(service.count(owner),1);
  assert.equal(f.workflow.row(builder)?.separateFrom,undefined);
  await resolve();
  assert.equal(service.count(owner),0);
  assert.deepEqual(state(),expected.map(v=>v+1));
});

test('one missing file follows the still-visible matter after a different matter is withdrawn', async t => {
  const f = await holdInputs(t);
  const owner = f.owner.id;
  const result = await f.call('task_create',{title:'另行复核',topic:'独立复核',goal:weekly,outputPaths:['本周汇总.md']});
  assert.ok('taskId' in result && typeof result.taskId === 'string');
  const other = f.records.get(result.taskId)!;
  assert.notEqual(f.task.matterId,other.matterId);
  assert.equal(f.service.count(owner),1);
  assert.equal(f.service.hasMatter(owner,other.matterId),true);
  f.manager.revokeProjectParticipation(owner,{sessionId:f.task.sessionId});
  const [remaining] = f.service.pending(owner);
  assert.equal(remaining.matterId,other.matterId);
  assert.equal(f.service.hasMatter(owner,f.task.matterId),false);
  const restored = new PersonalDecisionService(id=>id===owner);
  f.manager.setDecisionService(restored);
  assert.equal(restored.pending(owner)[0].matterId, other.matterId);
  assert.equal(f.service.count(owner),0);
});

test('two cold starts restore only the unresolved shared-file choice and never replay its sibling', async t => {
  const f = fixture(t);
  const owner = f.owner.id;
  const decisions = new PersonalDecisionService(id=>id === owner);
  f.manager.setDecisionService(decisions);
  const {builder,checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  for (const path of ['page.txt','notes.txt']) {
    writeFileSync(join(f.workspace,path),'unchanged');
    f.tool(builder,{op:'conflict',version:1,files:[{path,items:['PDF','Excel']}]});
  }
  const [handled,old] = decisions.pending(owner);
  await decisions.resolve(owner,handled.id,handled.token,{kind:'choice',choiceId:'isolate'});
  await f.close();
  for (let boot = 0; boot < 2; boot++) {
    const host = new PiHost(join(f.base,'profile'),'',f.host.config,() => {});
    const coordinator = new Coordinator(host,{tools:() => []} as unknown as DesktopActions);
    let sent = 0;
    Reflect.set(host,'send',() => {sent++; throw Error('unexpected dispatch');});
    try {
      const service = new PersonalDecisionService(id=>id === owner);
      coordinator.manager.setDecisionService(service);
      coordinator.manager.setProjectAccess({candidates:()=>[],permitted:(id,path)=>id===owner && path===f.workspace});
      const cards = service.pending(owner);
      assert.equal(cards.length,1);
      assert.deepEqual(cards[0].paths,['notes.txt']);
      assert.notEqual(cards[0].token,old.token);
      await assert.rejects(service.resolve(owner,old.id,old.token,{kind:'choice',choiceId:'isolate'}),/失效/);
      const workflow = Reflect.get(coordinator.manager,'workflow') as DeliveryWorkflow;
      assert.deepEqual(workflow.row(builder)?.separateFrom,['page.txt']);
      assert.equal(workflow.canPublishPaths(builder,['page.txt']),false);
      assert.equal(workflow.canPublishPaths(builder,['notes.txt']),false);
      assert.equal(readFileSync(join(f.workspace,'page.txt'),'utf8'),'unchanged');
      assert.equal(readFileSync(join(f.workspace,'notes.txt'),'utf8'),'unchanged');
      assert.equal(sent,0);
    } finally {
      coordinator.close();
      await host.close();
    }
  }
});

test('rejecting a shared hold stops its two bound sessions, retaining the protected original', async t => {
  const f = fixture(t);
  const owner = f.owner.id;
  const decisions = new PersonalDecisionService(id => id===owner);
  f.manager.setDecisionService(decisions);
  const {builder,checker} = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  writeFileSync(join(f.workspace,'header.txt'),'personal header');
  f.tool(builder,{op:'conflict',version:1,files:[{path:'header.txt',items:['PDF','Excel']}]});
  const stopped:string[] = [];
  Reflect.set(f.host,'stop',(session:string) => stopped.push(session));
  const [decision] = decisions.pending(owner);
  const reject = () => decisions.resolve(owner,decision.id,decision.token,{kind:'reject'});
  await reject();
  await assert.rejects(reject(),/失效/);
  assert.deepEqual(stopped.sort(),[builder.sessionId,checker.sessionId].sort());
  assert.equal(decisions.count(owner),0);
  assert.equal(readFileSync(join(f.workspace,'header.txt'),'utf8'),'personal header');
});

async function panelFileConflict(t: TestContext, paired = false, two = false) {
  const f = fixture(t);
  const { ProjectCandidateService } = await import('../src/pi/project-candidate-service');
  const { executeProject } = await import('../src/tools/project-integration');
  const id = f.owner.id;
  const store = new LocalReviewStore(f.host.root);
  const restore = () => {
    const decisions = new PersonalDecisionService(owner => owner === id);
    const board = new PersonalBoardService(store,{
      enabled:()=>f.manager.assistantEnabled, snapshot:()=>f.coordinatorSnapshot(),
      messages:sid=>f.host.view(sid).messages,
      checkWorkProject:task=>f.manager.projectParticipationCurrent(task.id),
      refreshReceipts:owner=>f.manager.refreshConflictDecisions(owner),
    },decisions);
    f.manager.setDecisionService(decisions,(owner,session)=>store.scope(owner).excluded.includes(session));
    f.manager.setConflictService(new ProjectCandidateService(f.host,(session, paths) => {
      if (!board.workExecutions().some(link => link.sessionId === session.id && link.taskId === session.taskId)) return;
      return f.manager.candidateAuthority(session, paths);
    }));
    return decisions;
  };
  const decisions = restore();
  let builder:Assignment, checker:Assignment|undefined;
  const names = two ? ['template.ts','footer.ts'] : ['template.ts'];
  for (const path of names) writeFileSync(join(f.workspace,path),'原文\n');
  if (paired) {
    ({builder,checker} = await f.paired());
    f.adopt(builder);
    f.adopt(checker);
  } else {
    const goal = '请在报表助手项目修改模板页脚，保留原有结构。';
    f.consume(id, f.send(id, goal));
    const result = await f.call('task_create', { title:'更新模板',goal });
    assert.ok('taskId' in result && typeof result.taskId === 'string');
    builder = f.records.get(result.taskId)!;
    f.finish(id);
    f.consume(builder.sessionId);
  }
  const recoveryRoot = join(f.host.root, 'project-recovery', builder.sessionId);
  const { change } = await executeProject({recoveryRoot}, f.workspace, new AbortController().signal, async ({draft}) => {
    for (const path of names) {
      writeFileSync(join(draft,path),'新的页脚\n');
      writeFileSync(join(f.workspace,path),'本人修改\n');
    }
    return true;
  }, result => result);
  assert.equal(change.status,'conflict');
  const message = randomUUID();
  f.addTool(builder,{ id:message,entryId:message,tool:'run_shell',error:true,outcome:'conflict',projectChange:change });
  f.finish(builder.sessionId,'原件已由本人改动，修改保留在候选。');
  if (checker) f.finish(checker.sessionId,'独立检查完毕，等待候选。');
  return {...f,id,decisions,restore,builder,checker,change};
}

for (const paired of [false,true]) test('panel file conflict waits once, invalidates old tickets and unlocks only read-only review · ' + paired,async t=>{
  const f = await panelFileConflict(t,paired);
  const {id,builder,checker} = f;
  const initial = f.input(builder.sessionId).id;
  const [old] = f.decisions.pending(id);
  assert.ok(old?.compare);
  assert.equal(f.decisions.count(id),1);
  assert.equal(old.blockedSteps?.length,paired?2:1);
  assert.equal(old.compare.current.text,'本人修改\n');
  assert.equal(old.compare.candidate.text,'新的页脚\n');
  const copy = join(f.workspace,old.compare.destination!);
  assert.equal(existsSync(copy),false);
  const request = {kind:'choice' as const,choiceId:'copy'};
  assert.throws(()=>f.manager.control({type:'task',op:'reviewAgain',taskId:builder.id}),/共用文件/);
  Reflect.get(f.manager,'dispatchEvents').call(f.manager);
  assert.equal(f.reports().length,0);
  writeFileSync(join(f.workspace,'template.ts'),'本人再次修改\n');
  await assert.rejects(f.decisions.resolve(id,old.id,old.token,request));
  assert.equal(existsSync(copy),false);
  const [live] = f.decisions.pending(id);
  assert.ok(live.updated && live.token !== old.token);
  assert.equal(live.compare?.current.text,'本人再次修改\n');
  const decisions = f.restore();
  await assert.rejects(decisions.resolve(id,live.id,live.token,request));
  const [card] = decisions.pending(id);
  const first = decisions.resolve(id,card.id,card.token,request);
  await assert.rejects(decisions.resolve(id,card.id,card.token,request));
  assert.equal((await first).status,'resolved');
  assert.equal(readFileSync(copy,'utf8'),'新的页脚\n');
  assert.equal(readFileSync(join(f.workspace,'template.ts'),'utf8'),'本人再次修改\n');
  assert.equal(f.input(builder.sessionId).id,initial);
  assert.equal(f.restore().count(id),0);
  assert.ok(builder.wake?.manualReview);
  if (checker) assert.ok(checker.wake?.manualReview);
  assert.equal(f.reports().length,0);
  f.reviewWake();
  await assert.rejects(f.call('task_continue',{taskId:builder.id,text:'重写原件'}),/核验/);
  assert.equal(f.input(builder.sessionId).id,initial);
});

for (const paired of [false,true]) test('panel file conflict stops the affected execution with a single unfinished report · ' + paired,async t=>{
  const f = await panelFileConflict(t,paired);
  const {id,builder,checker,decisions} = f;
  const [card] = decisions.pending(id);
  assert.ok(card?.compare);
  await decisions.resolve(id,card.id,card.token,{kind:'choice',choiceId:'stop'});
  assert.equal(builder.status,'failed');
  if (checker) assert.equal(checker.status,'failed');
  assert.equal(readFileSync(join(f.workspace,'template.ts'),'utf8'),'本人修改\n');
  assert.equal(existsSync(join(f.workspace,card.compare.destination!)),false);
  f.manager.reconcileDeliveries();
  f.manager.reconcileDeliveries();
  assert.equal(f.restore().count(id),0);
  assert.equal(f.reports().length,1);
  assert.ok(f.reports()[0].personalDelivery?.items.every(item => item.status==='failed'));
});

test('panel file conflict keeps two independent paths distinct and rechecks the remaining grant', async t=>{
  const f = await panelFileConflict(t,false,true);
  const {id,decisions,builder} = f;
  const cards = decisions.pending(id);
  assert.equal(cards.length,2);
  assert.notEqual(cards[0].compare?.path, cards[1].compare?.path);
  await decisions.resolve(id,cards[0].id,cards[0].token,{kind:'choice',choiceId:'keep'});
  assert.equal(decisions.count(id),1);
  assert.equal(builder.wake,undefined);
  const [remaining] = f.restore().pending(id);
  assert.equal(remaining.compare?.path,cards[1].compare?.path);
  f.manager.setProjectAccess({ candidates:()=>[], permitted:()=>false });
  await assert.rejects(decisions.resolve(id,cards[1].id,cards[1].token,{kind:'choice',choiceId:'copy'}));
  assert.equal(decisions.count(id),0);
  assert.equal(f.reports().length,0);
  assert.equal(existsSync(join(f.workspace,remaining.compare!.destination!)),false);
});

test('panel file conflict offers no write after removal, and rechecks a restored non-conflicting original',async t=>{
  const f = await panelFileConflict(t);
  const {id,decisions,builder} = f;
  const [old] = decisions.pending(id);
  const path = join(f.workspace,'template.ts');
  rmSync(path);
  f.manager.refreshConflictDecisions(id);
  await assert.rejects(decisions.resolve(id,old.id,old.token,{kind:'choice',choiceId:'copy'}));
  const [absent] = decisions.pending(id);
  assert.equal(absent.compare,undefined);
  assert.deepEqual(absent.choices.map(c=>c.id),['stop']);
  assert.equal(existsSync(path),false);
  writeFileSync(path,'新的页脚\n');
  f.manager.refreshConflictDecisions(id);
  await assert.rejects(decisions.resolve(id,absent.id,absent.token,{kind:'choice',choiceId:'stop'}));
  const [restored] = decisions.pending(id);
  assert.equal(restored.compare?.reason,'changed');
  assert.ok(!restored.choices.some(c=>c.id==='copy'));
  await decisions.resolve(id,restored.id,restored.token,{kind:'choice',choiceId:'keep'});
  assert.ok(builder.wake?.manualReview);
  assert.equal(readFileSync(path,'utf8'),'新的页脚\n');
});

test('panel file conflict recognizes a deliberate Work copy and releases the original review once',async t=>{
  const f = await panelFileConflict(t);
  const {id,decisions,builder} = f;
  const [card] = decisions.pending(id);
  const { sessionId, messageId, path } = card.compare!;
  const request = {sessionId,messageId,path};
  const { ProjectCandidateService } = await import('../src/pi/project-candidate-service');
  const service = new ProjectCandidateService(f.host, (session, paths)=>f.manager.candidateAuthority(session, paths));
  const preview = service.handle({...request,op:'review'});
  assert.ok('revision' in preview);
  service.handle({...request,op:'apply',revision:preview.revision,action:'save-copy',destination:'selected.ts'});
  f.manager.refreshConflictDecisions(id);
  assert.ok(builder.wake?.manualReview);
  const first = builder.wake.id;
  f.manager.refreshConflictDecisions(id);
  assert.equal(builder.wake.id,first);
  await assert.rejects(decisions.resolve(id,card.id,card.token,{kind:'choice',choiceId:'copy'}));
  const reread = service.handle({...request,op:'review'});
  assert.ok('revision' in reread);
  assert.deepEqual(reread.disposition,{action:'copy',path:'selected.ts'});
  assert.equal(readFileSync(join(f.workspace,'selected.ts'),'utf8'),'新的页脚\n');
  assert.equal(existsSync(join(f.workspace,card.compare!.destination!)),false);
  assert.equal(decisions.count(id),0);
  f.reviewWake();
  await f.reject(builder,'未采用候选，保留原件。');
  f.finish(id);
  f.manager.reconcileDeliveries();
  assert.equal(f.reports().length,1);
  assert.equal(f.reports()[0].personalDelivery?.items[0].status,'failed');
});

test('panel file conflict does not allow a separate copy alone to satisfy the original modification', async t=>{
  const f = await panelFileConflict(t);
  const {id,decisions,builder} = f;
  const [card] = decisions.pending(id);
  await decisions.resolve(id,card.id,card.token,{kind:'choice',choiceId:'copy'});
  f.reviewWake();
  await f.inspect(builder);
  await assert.rejects(f.approve(builder),/原件|冲突/);
  assert.equal(f.reports().length,0);
  assert.equal(readFileSync(join(f.workspace,'template.ts'),'utf8'),'本人修改\n');
});

test('panel file conflict with a lost final receipt remains check-only after restoring the decision service', async t=>{
  const f = await panelFileConflict(t);
  const {id,decisions,builder,change} = f;
  const [card] = decisions.pending(id);
  const { sessionId, messageId, path } = card.compare!;
  const { ProjectCandidateService } = await import('../src/pi/project-candidate-service');
  const service = new ProjectCandidateService(f.host, (session, paths)=>f.manager.candidateAuthority(session, paths));
  const preview = service.handle({sessionId,messageId,path,op:'review'});
  assert.ok('revision' in preview);
  service.handle({sessionId,messageId,path,op:'apply',revision:preview.revision,action:'save-copy',destination:'uncertain.ts'});
  const recovery = change.recovery!;
  const journal = join(recovery,readdirSync(recovery).find(name=>name.startsWith('review-'))!,'journal.json');
  const written = JSON.parse(readFileSync(journal,'utf8'));
  writeFileSync(journal, JSON.stringify({...written,status:'applying',appliedAt:undefined}));
  const restored = f.restore();
  const [unknown] = restored.pending(id);
  assert.equal(unknown.state,'uncertain');
  assert.equal(unknown.choices.length,0);
  assert.equal(restored.count(id),1);
  assert.equal((await restored.check(id,unknown.id,unknown.token)).status,'uncertain');
  await assert.rejects(restored.resolve(id,unknown.id,unknown.token,{kind:'choice',choiceId:'copy'}));
  assert.equal(builder.wake,undefined);
  assert.equal(f.reports().length,0);
  assert.deepEqual(readdirSync(f.workspace).sort(),['template.ts','uncertain.ts']);
  assert.equal(readFileSync(join(f.workspace,'uncertain.ts'),'utf8'),'新的页脚\n');
  assert.equal(readFileSync(join(f.workspace,'template.ts'),'utf8'),'本人修改\n');
});
