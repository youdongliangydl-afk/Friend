import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { StoredSession } from '../src/pi/catalog';
import type { Action, Message } from '../src/pi/shared';
import type { FromWorker, ToWorker } from '../src/pi/wire';
import type { DeliveryWorkflow } from '../src/pi/delivery-workflow';
import type { Assignment } from '../src/pi/manager';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { archiveDeliveryVersion, captureDeliveryVersion, recordDeliveryCheck } from '../src/pi/delivery-evidence';

type Send = Extract<Action, { type: 'send' }>;
type Input = Extract<ToWorker, { type: 'send' }>;
type Created = { taskId: string; sessionId: string; verification: { taskId: string; sessionId: string } };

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
  const close = async () => {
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
        id: entryId, entryId, role: 'user', text: cmd.text, at: Date.now(), taskOrigin: cmd.taskOrigin,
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
  const create = () => call('task_create', {
    title: '报表导出', goal: '实现报表导出', deliverables: ['PDF', 'Excel'],
  }).then((result) => {
    assert.ok('verification' in result && result.verification, 'A paired delivery is required');
    return result as Created;
  });
  async function paired() {
    const requestId = request();
    consume(owner.id, requestId);
    const selected = await create();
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
    writeFileSync(join(workspace, path), bytes);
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
  return { base, workspace, call, host, manager, owner, workflow, records, request, create, paired, adopt, tool, input, send, consume, finish,
    receive, addTool, artifact, inspect, approve, reject, reports, reviewWake, ordinaryPair };
}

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

test('A09 a later restore request wins even if an earlier scope request is acknowledged afterward', async (t) => {
  const f = fixture(t);
  const { builder, checker } = await f.paired();
  f.adopt(builder);
  f.adopt(checker);
  const first = f.send(builder.sessionId, '这版只做 PDF');
  const second = f.send(checker.sessionId, '这版恢复两种');
  f.consume(checker.sessionId, second);
  f.consume(builder.sessionId, first);
  assert.deepEqual(f.workflow.row(builder)?.required, ['PDF', 'Excel']);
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
  f.consume(child.sessionId);
  assert.equal(f.manager.canPublishProject(f.host.catalog.get(child.sessionId),true),true);
  writeFileSync(join(parent.workspace,'contract.json'),'{"altered":true}');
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
