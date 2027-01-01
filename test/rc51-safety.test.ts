import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PiHost } from '../src/pi/host';
import { PersonalDecisionService, parseDecisionResponse } from '../src/pi/personal-decision-service';
import { supplyInputs } from '../src/pi/supply-files';
import { ApprovalImpact, approvalLabels } from '../src/pi/renderer/ApprovalImpact';
import { RunnerEffects } from '../src/pi/runner-effects';
import type { Pending, Settings } from '../src/pi/shared';
import { effectReceipt } from '../src/pi/tool-effect-contract';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';

function temp(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rc51-safety-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test('ambiguous selections, normalized aliases and changed missing slots cannot reuse a ready ticket', async () => {
  const ready = (attachments: string[]) => ({ kind: 'choice' as const, choiceId:'ready', attachments });
  for (const names of [['/one/a.csv', '/two/a.csv'], ['/one/é.csv', '/two/e\u0301.csv'], ['/one/A', '/two/a']])
    assert.throws(() => parseDecisionResponse(ready(names)));
  let path = 'a/source.csv', count = 0;
  const service = new PersonalDecisionService(owner => owner === 'me');
  const old = service.publish({
    ownerId:'me', key:'missing', title:'补齐资料', detail:'', allowInputFiles:true,
    current:() => true, choices:[{id:'ready',label:'继续'}], resolve:() => { count++; },
    impact:() => ({kind:'missing', paths:[path], inputProject:'/fixture', blockedSteps:[]}),
  })!;
  path = 'b/source.csv';
  const response = ready(['/source/source.csv']);
  await assert.rejects(service.resolve('me',old.id,old.token,response), /失效/);
  assert.equal(count, 0);
  const current = service.pending('me')[0];
  assert.notEqual(current.token, old.token);
  await service.resolve('me', current.id, current.token, response);
  await assert.rejects(service.resolve('me', current.id, current.token, response));
  assert.equal(count, 1);
});

test('an original survives name conflicts and an attachment swapped mid-batch rolls back only new inputs', t => {
  const root = temp(t), ws = join(root,'project');
  mkdirSync(ws);
  const sources = ['first.csv','second.csv'].map(name => join(root,name));
  for (const path of sources) writeFileSync(path,'new');
  const names = ['first.csv','second.csv'], first = join(ws,names[0]), second = join(ws,names[1]);
  const ok = () => true;
  writeFileSync(second, 'old');
  assert.throws(() => supplyInputs(ws, names, sources, ok, ok));
  assert.equal(readFileSync(second, 'utf8'), 'old');
  assert.equal(existsSync(first),false);
  renameSync(second,join(ws,'original.csv'));
  assert.throws(() => supplyInputs(ws, names, sources, ok, () => {
    if (existsSync(first)) {
      renameSync(sources[1],sources[1]+'.bak');
      writeFileSync(sources[1], 'new');
    }
    return true;
  }), /附件已变化/);
  assert.equal(existsSync(first) || existsSync(second), false);
  assert.equal(readFileSync(join(ws,'original.csv'),'utf8'), 'old');
  supplyInputs(ws, names, sources, ok, ok);
  const ino = lstatSync(first).ino;
  supplyInputs(ws, names, sources, ok, ok);
  assert.equal(lstatSync(first).ino, ino);
});

// No worker process or service. The real Pi tools, request/answer path, catalog,
// effect ledger and private temporary files run against synthetic transport.
function fixture(t: TestContext, kind: 'assistant'|'task'|'chat' = 'assistant') {
  const root = temp(t);
  const settings: Settings = { profiles:[], defaultMode:'steer', permission:kind==='chat' ? 'allPermissions' : 'ask',
    webProvider:'duckduckgo', webConfigured:false };
  const host = new PiHost(root, '', { get:() => settings, web:() => ({ provider:'duckduckgo' }),
    model:() => { throw Error('real models disabled'); } }, () => {});
  const owner = host.create({kind:'assistant'});
  const s = kind === 'assistant' ? owner : host.create({kind,...(kind === 'task' && {taskId:randomUUID()})});
  const delegated = randomUUID();
  let allowed = true;
  host.extension = {
    managed:session => session.kind !== 'chat',
    authorize:session => session.kind === 'chat' ? undefined : allowed,
    toolAuthority:session => session.taskId ?
      {taskId:session.taskId,authority:1,runId:'run',delegationId:delegated} : undefined,
    reviewUsageBinding:session => session.taskId ? { role:'work', taskId:session.taskId, owner:owner.id,
      runId:'run',delegationId:delegated } : undefined,
  };
  s.status = 'running';
  s.piSessionId = randomUUID();
  const runner = { userRequestId:'', tools:['mcp_call','edit','write','run_shell'], ready:true,
    revision:0, messages:[], pending:new Map<string,Pending>(), questionTimers:new Map(), effects:undefined as RunnerEffects|undefined };
  const turn = () => {
    runner.userRequestId = randomUUID();
    host.catalog.admit(s,{id:runner.userRequestId, mode:'steer', text:'fixture', attachments:[], status:'queued'});
    host.catalog.mark(runner.userRequestId,s.id,'consumed');
  };
  turn();
  const live = (host as unknown as {live: Map<string, typeof runner>}).live;
  live.set(s.id, runner);
  t.after(async () => { live.clear(); await host.close(); });
  const effects = runner.effects = new RunnerEffects(host,s,runner,lstatSync(s.workspace,{bigint:true}));
  const calls: unknown[] = [];
  const tools = createPiTools({
    workspace:s.workspace,
    effect: async cmd => effects.local(cmd,runner.revision),
    onReceipt: async receipt => {
      const effect = effectReceipt(receipt);
      if (effect) return effects.local({ phase:'receipt', ...effect },runner.revision);
    },
    authorize: (request, signal) => host.confirm(s.id, request, signal),
    mcp: {
      tools:async () => [{server:'fixture',tool:'submit',name:'fixture_submit',description:'local test',
        source:'global',exposure:'direct',readOnly:false,inputSchema:{type:'object'}}],
      call:async (_server,_tool,args) => { calls.push(args); return {text:'{"accepted":true}', images:0, isError:false}; },
    },
  });
  const run = async (tool:string, args:Record<string,unknown>) => {
    const outcome = await tools.find(item => item.name === tool)!.execute(randomUUID(),args,
      new AbortController().signal, undefined, undefined as never);
    return {receipt:outcome.details as PiToolReceipt, message:(outcome.content[0] as {text:string}).text};
  };
  const pending = async () => {
    for (let i = 0; i < 100; i++) {
      const req = host.view(owner.id).pending[0];
      if (req) return req;
      await new Promise(r => setTimeout(r,5));
    }
    throw Error('expected a single-use approval');
  };
  return {host,owner,s,run,pending,calls,turn,runner,revoke:() => {allowed = false;}};
}

const envelope = (body:string) => ({server:'fixture',tool:'submit',
  arguments:{recipient:'one@fixture.invalid',body}});

test('a Personal MCP cancellation records no dispatch, blocks a new call ID, and new content needs a new approval', async t => {
  const f = fixture(t);
  const search = await f.run('tool_search',{query:'*'});
  assert.equal(search.receipt.status,'ok');
  assert.match(search.message,/fixture_submit/);
  const initial = f.run('mcp_call',envelope('original attachment'));
  const old = await f.pending();
  const markup = renderToStaticMarkup(createElement(ApprovalImpact,{pending:old}));
  assert.match(markup,/one@fixture.invalid/);
  assert.match(markup,/original attachment/);
  assert.doesNotMatch(markup,/提交后可能无法撤回|送达以回执为准|approval-consequence/);
  const specific = renderToStaticMarkup(createElement(ApprovalImpact, {
    pending: { ...old, consequence: '附件将对收件人公开' },
  }));
  assert.match(specific,/one@fixture.invalid.*original attachment.*附件将对收件人公开/s);
  assert.equal(approvalLabels(old)?.cancel,'取消');
  assert.throws(() => f.host.answer(f.owner.id,old.id,true,'manager'));
  assert.throws(() => f.host.answer(f.owner.id,old.id,true,'user',true));
  f.host.answer(f.owner.id,old.id,false);
  assert.equal((await initial).receipt.status,'rejected');
  assert.equal((await f.run('mcp_call',envelope('bypass'))).receipt.status,'rejected');
  assert.equal(f.calls.length,0);
  assert.equal(f.host.catalog.unresolved(f.owner.id).length,0);
  f.turn();
  const updated = f.run('mcp_call',envelope('12'));
  const current = await f.pending();
  assert.notEqual(current.id,old.id);
  assert.throws(() => f.host.answer(f.owner.id,old.id,true));
  assert.equal(f.calls.length,0);
  f.host.answer(f.owner.id,current.id,true);
  assert.throws(() => f.host.answer(f.owner.id,current.id,true));
  const outcome = await updated;
  assert.equal(outcome.receipt.status,'ok');
  assert.match(outcome.message,/送达未确认/);
  assert.deepEqual(f.calls,[envelope('12').arguments]);
});

test('changing an in-flight MCP payload invalidates authorization before dispatch', async t => {
  const f = fixture(t);
  const args = envelope('draft A');
  const result = f.run('mcp_call',args);
  const card = await f.pending();
  args.arguments.body = 'draft B';
  f.host.answer(f.owner.id, card.id, true);
  assert.notEqual((await result).receipt.status,'ok');
  assert.deepEqual(f.calls,[]);
});

test('a delegated edit appears only in Personal and cancellation keeps the same original file', async t => {
  const f = fixture(t,'task');
  const file = join(f.s.workspace,'entry.txt');
  writeFileSync(file,'alpha');
  const ino = lstatSync(file).ino;
  const args = {path:'entry.txt',oldText:'alpha',newText:'beta'};
  const initial = f.run('edit',args);
  const card = await f.pending();
  assert.equal(card.before,'alpha');
  assert.equal(card.after,'beta');
  assert.equal(card.callId,undefined);
  assert.equal(f.host.view(f.s.id).pending.length,0);
  assert.equal(approvalLabels(card)?.confirm,'确认覆盖');
  assert.match(renderToStaticMarkup(createElement(ApprovalImpact,{pending:card})),/将覆盖现有文件.*entry.txt/s);
  assert.throws(() => f.host.answer(f.s.id,card.id,true));
  f.host.answer(f.owner.id,card.id,false);
  assert.equal((await initial).receipt.status,'rejected');
  assert.equal((await f.run('edit',args)).receipt.status,'rejected');
  assert.equal(readFileSync(file,'utf8'),'alpha');
  assert.equal(lstatSync(file).ino,ino);
  assert.equal(f.host.view(f.owner.id).pending.length,0);
});

test('revocation hides the preview and invalidates a stale confirmation', async t => {
  const f = fixture(t,'task');
  const file = join(f.s.workspace,'entry.txt');
  writeFileSync(file,'alpha');
  const result = f.run('edit',{path:'entry.txt',oldText:'alpha',newText:'beta'});
  const card = await f.pending();
  f.revoke();
  assert.equal(f.host.view(f.owner.id).pending.length,0);
  assert.throws(() => f.host.answer(f.owner.id,card.id,true));
  assert.equal(readFileSync(file,'utf8'),'alpha');
  assert.equal((await result).receipt.status,'superseded');
});

test('ordinary Work retains its configured authority and explicit Personal policy denial still wins', async t => {
  const ordinary = fixture(t,'chat');
  assert.equal((await ordinary.run('mcp_call',envelope('work'))).receipt.status,'ok');
  assert.equal(ordinary.calls.length,1);
  const denied = fixture(t);
  denied.revoke();
  assert.equal((await denied.run('mcp_call',envelope('blocked'))).receipt.status,'rejected');
  assert.equal(denied.calls.length,0);
  assert.equal(denied.host.view(denied.owner.id).pending.length,0);
});

test('cancelling one concurrent send withdraws other versions that are already awaiting approval', async t => {
  const f = fixture(t);
  const first = f.run('mcp_call',envelope('first'));
  const next = f.run('mcp_call',envelope('second'));
  await f.pending();
  const [a,b] = f.host.view(f.owner.id).pending;
  assert.ok(a && b);
  f.host.answer(f.owner.id,a.id,false);
  assert.throws(() => f.host.answer(f.owner.id,b.id,true));
  assert.equal((await first).receipt.status,'rejected');
  assert.equal((await next).receipt.status,'superseded');
  assert.equal(f.calls.length,0);
});

test('authorizing an old edit cannot replace a newly changed file, even at the identical destination', async t => {
  const f = fixture(t,'task');
  const file = join(f.s.workspace,'summary.txt');
  writeFileSync(file,'hello');
  const result = f.run('edit',{path:'summary.txt',oldText:'hello',newText:'new'});
  const card = await f.pending();
  writeFileSync(file,'another version');
  assert.throws(() => f.host.answer(f.owner.id,card.id,true), /已变化/);
  assert.equal((await result).receipt.status,'superseded');
  assert.equal(readFileSync(file,'utf8'),'another version');
});

test('a fresh owner decision authorizes just the reviewed file version', async t => {
  const f = fixture(t,'task');
  const file = join(f.s.workspace,'summary.txt');
  writeFileSync(file,'before');
  const result = f.run('edit',{path:'summary.txt',oldText:'before',newText:'after'});
  const card = await f.pending();
  f.host.answer(f.owner.id,card.id,true);
  assert.equal((await result).receipt.status,'ok');
  assert.equal(readFileSync(file,'utf8'),'after');
  assert.throws(() => f.host.answer(f.owner.id,card.id,true));
});
