import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { createPiTools } from '../src/pi/tools';
import { publicSession } from '../src/pi/catalog';
import { prepareTransfer, currentTransfer } from '../src/pi/project-transfer';
import { isAppliedFileChange, isPriorFileSnapshot } from '../src/pi/renderer/workbench-diff-model';

type Step = { name: string; args: Record<string, unknown> } | string;

async function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-move-')));
  const [a,b,c] = ['source', 'destination', 'another'].map(part => {
    const path = join(base, part);
    mkdirSync(path);
    writeFileSync(join(path, 'note.txt'), part);
    return path;
  });
  const profile = join(base, 'profile');
  const worker = join(base, 'worker.mjs');
  writeFileSync(worker, `import 'tsx/esm'; await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`);
  const steps: Step[] = [];
  const requests: { system: string; previous: boolean }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, messages, tools } = JSON.parse(body);
    requests.push({system: messages[0].content, previous: !!tools?.find((tool: {function:{name:string}}) =>
      tool.function.name === 'read')?.function?.parameters.properties.project});
    const step = steps.shift() ?? 'complete';
    const reply = typeof step === 'string' ? {content: step} : {
      tool_calls: [{index:0, id:'op-' + requests.length, type:'function',
        function:{ name:step.name, arguments:JSON.stringify(step.args) }}],
    };
    res.writeHead(200, { 'content-type':'text/event-stream' });
    for (const part of [{delta:{role:'assistant',...reply},finish_reason:null},
      {delta:{},finish_reason: typeof step === 'string' ? 'stop' : 'tool_calls'}])
      res.write('data: ' + JSON.stringify({ id:'response', model, choices:[{ index:0, ...part }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  function start() {
    const host = new PiHost(profile, worker, {
      get: () => ({ profiles:[{id:'local',active:true,model:'fixture',baseUrl,locked:false}],
        permission:'ask', defaultMode:'steer', webProvider:'duckduckgo',webConfigured:false }),
      model: () => ({ model:'fixture', baseUrl, apiKey:'fixture-only' }),
      web: () => ({ provider:'duckduckgo' }),
    }, () => {});
    const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
    return {host, coordinator};
  }
  let instance = start();
  const close = async () => { instance.coordinator.close(); await instance.host.close(); };
  t.after(async () => {
    await close();
    server.closeAllConnections();
    server.close();
    rmSync(base, { recursive:true, force:true });
  });
  const id = instance.host.create({workspace:a, title:'Original conversation'}).id;
  const ordinary = instance.host.create({workspace:b}).id;
  const view = (session = id) => instance.host.view(session);
  const move = (workspace: string, retain = true, check = () => {}) =>
    instance.host.switchProject(id, {workspace, temporary:false, ...(retain && {retainSource:true})}, check);
  const send = (session:string, ...actions:Step[]) => {
    steps.push(...actions);
    instance.host.send({ type:'send', id:session, text:'Use this thread. Request ' + requests.length });
  };
  const wait = async (pending: boolean, session = id) => {
    for (let i = 0; i < 500; i++) {
      const state = instance.host.catalog.get(session);
      if (state.status === 'failed' || state.status === 'interrupted') assert.fail(state.error ?? state.status);
      if (pending ? instance.host.pending(session).length > 0 : state.status === 'idle') return;
      await delay(35);
    }
    assert.fail(JSON.stringify({pending, state: view(session).session.status, last: view(session).messages.at(-1)}));
  };
  return {
    get host() { return instance.host; }, get coordinator() { return instance.coordinator; },
    id, ordinary, a, b, c, profile, requests, view, move, send, wait,
    async restart() { await close(); instance = start(); },
  };
}

const previous = { project:'previous', path:'note.txt' };
const read = { name:'read', args:previous };
const current = { name:'read', args:{path:'note.txt'} };
const previousOf = (session: object) => Reflect.get(session,'previousWorkspace');

test('moving a Work thread keeps its Pi history and cwd, separates equal relative names, and asks for each old write', async t => {
  const f = await fixture(t);
  f.send(f.id, 'original answer');
  await f.wait(false);
  const first = f.host.catalog.get(f.id).piSessionId;
  const count = f.requests.length;
  await f.move(f.b);
  assert.equal(f.requests.length, count);
  assert.equal(f.host.catalog.get(f.id).piSessionId, first);
  assert.equal(f.view().session.workspace, f.b);
  assert.equal(previousOf(f.view().session), f.a);
  assert.equal(f.view().messages.at(-1)?.text, 'original answer');
  assert.equal(f.view().messages.at(-1)?.priorWorkspace, true);
  assert.equal(readFileSync(join(f.a, 'note.txt'),'utf8'), 'source');
  assert.equal(readFileSync(join(f.b, 'note.txt'),'utf8'), 'destination');
  f.send(f.id, read, current, { name:'write', args:{path:'made.txt', content:'proof', project:'previous'} },
    { name:'write', args:{path:'made.txt', content:'proof'} }, 'created');
  await f.wait(true);
  const prior = f.view().pending[0];
  assert.equal(f.coordinator.snapshot().sessions.find(s => s.id === f.id)?.workActivity, '待批准原项目写入');
  assert.equal(f.host.catalog.get(f.id).workActivity, undefined);
  assert.equal(prior.target, join(f.a,'made.txt'));
  assert.equal(Reflect.get(prior,'previousProject'),true);
  assert.equal(f.requests[count].previous, true);
  assert.ok(f.requests[count].system.includes(f.b));
  assert.ok(f.requests[count].system.includes(f.a));
  assert.throws(() => f.host.answer(f.id,prior.id,true,'user',true),/逐次/);
  assert.throws(() => f.host.answer(f.id,prior.id,true,'policy'),/逐次/);
  assert.equal(existsSync(prior.target),false);
  f.host.answer(f.id,prior.id,true);
  await f.wait(true);
  const second = f.view().pending[0];
  assert.equal(second.target, join(f.b,'made.txt'));
  assert.equal(Reflect.get(second,'previousProject'),undefined);
  assert.equal(readFileSync(prior.target,'utf8'),'proof');
  assert.equal(existsSync(second.target),false);
  f.host.answer(f.id,second.id,true,'user',true);
  await f.wait(false);
  assert.equal(f.coordinator.snapshot().sessions.find(s => s.id === f.id)?.workActivity, undefined);
  assert.equal(readFileSync(second.target,'utf8'),'proof');
  const reads = f.view().messages.filter(m => m.tool === 'read');
  assert.deepEqual(reads.map(m => JSON.parse(m.text).content), ['source','destination']);
  assert.equal(reads[0].priorWorkspace,true);
  const writes = f.view().messages.filter(m => m.tool === 'write');
  assert.equal(isPriorFileSnapshot(writes[0]),true);
  assert.equal(isAppliedFileChange(writes[1]),true);
  f.send(f.id, {name:'write',args:{project:'previous',path:'not-written.txt',content:'draft'}}, 'finished');
  await f.wait(true);
  f.host.answer(f.id, f.view().pending[0].id, false);
  await f.wait(false);
  assert.equal(existsSync(join(f.a,'not-written.txt')),false);
  assert.equal(existsSync(join(f.b,'not-written.txt')),false);
  await f.restart();
  assert.equal(f.host.catalog.get(f.id).piSessionId,first);
  assert.equal(previousOf(f.view().session),f.a);
  assert.equal(f.view().messages.filter(m => m.tool === 'write')[0].priorWorkspace,true);
  f.host.update(f.id,{permission:'allPermissions'});
  f.send(f.id, { name:'edit',args:{...previous,oldText:'source',newText:'edited'} },
    { name:'edit',args:{path:'note.txt',oldText:'destination',newText:'new'} }, 'edited');
  await f.wait(true);
  const edit = f.view().pending[0];
  assert.equal(edit.target, join(f.a,'note.txt'));
  assert.equal(edit.before,'source');
  f.host.answer(f.id,edit.id,true);
  await f.wait(false);
  assert.equal(readFileSync(edit.target,'utf8'),'edited');
  assert.equal(readFileSync(join(f.b,'note.txt'),'utf8'),'new');
});

test('project grants stay with one thread, rotate to the last two directories, and clear on an ordinary switch', async t => {
  const f = await fixture(t);
  await f.move(f.b);
  f.send(f.id,read, {name:'run_shell', args:{command:'pwd'}}, 'source read');
  await f.wait(true);
  const shell = f.view().pending[0];
  assert.equal(shell.tool, 'run_shell');
  assert.equal(shell.target, f.b);
  f.host.answer(f.id, shell.id, true);
  await f.wait(false);
  const output = f.view().messages.findLast(m => m.tool === 'run_shell');
  assert.equal(JSON.parse(output!.text).output.trim(), f.b);
  const fork = await f.host.fork(f.id);
  for (const other of [fork,f.ordinary]) {
    assert.equal(previousOf(f.view(other).session),undefined);
    const count = f.requests.length;
    f.send(other,read,'other');
    await f.wait(false, other);
    assert.equal(f.requests[count].previous,false);
    assert.equal(f.view(other).messages.findLast(m => m.tool === 'read')?.error,true);
  }
  await f.move(f.c);
  assert.equal(previousOf(f.view().session),f.b);
  f.send(f.id,read,current,'rotated');
  await f.wait(false);
  assert.deepEqual(f.view().messages.filter(m => m.tool === 'read').slice(-2).map(m=>JSON.parse(m.text).content),
    ['destination','another']);
  await f.move(f.a,false);
  assert.equal(previousOf(f.view().session),undefined);
  assert.equal(f.host.catalog.get(f.id).projectTransfer,undefined);
  f.send(f.id,read,'revoked');
  await f.wait(false);
  assert.equal(f.view().messages.findLast(m => m.tool === 'read')?.error,true);
});

test('only independent ordinary roots may retain an adjacent project, with no changes on a stale move', async t => {
  const f = await fixture(t);
  const s = f.host.catalog.get(f.id);
  for (const patch of [{temporary:true}, {archived:true}, {parentId:'sibling'}, {takeover:true},
    {taskId:'managed'}, {managed:true}, {delegationRoot:f.a}, {isChild:true}, {privateAssignmentHistory:true as const},
    {detachedAssignment:true as const}, {kind:'assistant' as const}, {kind:'task' as const}, {readFiles:['note.txt']}]) {
    assert.throws(() => prepareTransfer({...s,...patch}, f.b, f.profile));
  }
  const child = join(f.a,'sub');
  const personal = join(f.profile + ' Projects', 'owner', 'assistant');
  mkdirSync(child);
  mkdirSync(personal,{recursive:true});
  for (const invalid of [f.a, child, f.profile, personal, join(f.a,'..')]) {
    await assert.rejects(f.move(invalid));
    assert.equal(f.host.catalog.get(f.id).workspace,f.a);
  }
  let checks = 0;
  await assert.rejects(f.move(f.b,true,() => {
    if (++checks === 2) {
      renameSync(f.a, f.a + '-original');
      mkdirSync(f.a);
    }
  }));
  assert.equal(f.host.catalog.get(f.id).workspace,f.a);
  assert.equal(f.host.catalog.get(f.id).projectTransfer,undefined);
  assert.equal(f.requests.length,0);
});

test('previous selector supports bounded file discovery, never inherited session authority or arbitrary paths', async t => {
  const f = await fixture(t);
  await f.move(f.b);
  const s = f.host.catalog.get(f.id);
  const transfer = currentTransfer(s)!;
  assert.ok(transfer);
  assert.equal(currentTransfer({...s, id:f.ordinary}), undefined);
  assert.equal(currentTransfer({...s, kind:'task', taskId:'adopted'}), undefined);
  assert.equal(currentTransfer({...s, parentId:f.ordinary}), undefined);
  assert.equal('projectTransfer' in publicSession(s),false);
  const tools = createPiTools({workspace:f.b, projectTransfer:transfer, authorize:async()=>assert.fail('unexpected proposal')});
  const call = async (name:string, input:Record<string,unknown>) => {
    const tool = tools.find(tool=>tool.name===name)!;
    const result = await tool.execute('test-'+name, input, undefined, undefined, undefined as never);
    return { text:(result.content[0] as {text:string}).text, error:result.isError };
  };
  const listing = await call('list', {project:'previous'});
  assert.equal(JSON.parse(listing.text).entries[0].path,'note.txt');
  const found = await call('grep',{project:'previous',query:'source'});
  assert.equal(JSON.parse(found.text).matches[0].text,'source');
  assert.equal(JSON.parse((await call('read',previous)).text).content,'source');
  symlinkSync(f.c,join(f.a,'link'));
  for (const path of ['../another/note.txt', join(f.c,'note.txt'), 'link/note.txt']) {
    assert.equal((await call('read',{project:'previous',path})).error,true);
    assert.equal((await call('write',{project:'previous',path,content:'invalid'})).error,true);
  }
  assert.equal((await call('read',{project:f.c,path:'note.txt'})).error,true);
  assert.equal((await call('run_shell',{project:'previous',command:'pwd'})).error,true);
  assert.equal(readFileSync(join(f.c,'note.txt'),'utf8'),'another');
  renameSync(f.a, f.a + '-former');
  mkdirSync(f.a);
  writeFileSync(join(f.a,'note.txt'),'replacement');
  assert.equal(previousOf(publicSession(s)),undefined);
  assert.equal((await call('read',previous)).error,true);
  assert.equal(JSON.parse((await call('read',current.args)).text).content,'destination');
});

test('a replaced source directory invalidates a live proposal, and a new current folder is not silently accepted', async t => {
  const f = await fixture(t);
  await f.move(f.b);
  f.send(f.id,{name:'write',args:{project:'previous',path:'approval.txt',content:'approved version'}}, 'refused');
  await f.wait(true);
  const ticket = f.view().pending[0];
  renameSync(f.a, f.a + '-original');
  mkdirSync(f.a);
  assert.throws(()=>f.host.answer(f.id,ticket.id,true));
  f.host.answer(f.id,ticket.id,false);
  await f.wait(false);
  for (const path of [f.a, f.a + '-original', f.b]) assert.equal(existsSync(join(path,'approval.txt')),false);
  await f.restart();
  assert.equal(previousOf(f.view().session),undefined);
  f.send(f.id,read, 'nothing read');
  await f.wait(false);
  assert.equal(f.view().messages.findLast(m=>m.tool==='read')?.error,true);
  renameSync(f.b, f.b + '-original');
  mkdirSync(f.b);
  assert.throws(()=>f.send(f.id,current), /当前项目已变化/);
});

test('cold reconciliation verifies each receipt inside its own directory and never substitutes the current file', async t => {
  const f = await fixture(t);
  await f.move(f.b);
  f.send(f.id,{name:'write',args:{project:'previous',path:'proof.txt',content:'verified'}},'done');
  await f.wait(true);
  f.host.answer(f.id,f.view().pending[0].id,true);
  await f.wait(false);
  const row = () => f.host.catalog.db.prepare('SELECT state FROM pi_tool_effects WHERE sid=? AND tool=?').get(f.id,'write')!;
  const unknown = () => f.host.catalog.db.prepare("UPDATE pi_tool_effects SET state='unknown', receipt=NULL WHERE sid=?").run(f.id);
  assert.equal(row().state, 'done');
  unknown();
  await f.restart();
  f.host.reconcileToolEffects();
  assert.equal(row().state,'done');
  unknown();
  renameSync(join(f.a,'proof.txt'),join(f.b,'proof.txt'));
  f.host.reconcileToolEffects();
  assert.equal(row().state,'unknown');
  assert.equal(existsSync(join(f.a,'proof.txt')),false);
  assert.equal(readFileSync(join(f.b,'proof.txt'),'utf8'),'verified');
});

test('a project drop consumes the pin only on a committed transfer, and the unpin survives restart', async t => {
  const f = await fixture(t);
  await f.host.update(f.id, { pinned: true });
  await assert.rejects(f.move(f.b, true, () => { throw Error('stale'); }));
  assert.equal(f.view().session.pinned, true);
  assert.equal(f.view().session.workspace, f.a);
  await f.move(f.b);
  assert.equal(f.view().session.pinned, false);
  assert.equal(f.view().session.workspace, f.b);
  assert.equal(f.view().session.permission, 'ask');
  assert.equal(previousOf(f.view().session), f.a);
  await f.restart();
  assert.equal(f.view().session.pinned, false);
  assert.equal(f.view().session.workspace, f.b);
  await f.host.update(f.id, { pinned: true });
  await f.move(f.c, false);
  assert.equal(f.view().session.pinned, true);
  assert.equal(previousOf(f.view().session), undefined);
  assert.equal(f.requests.length, 0);
});
