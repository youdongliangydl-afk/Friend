import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { PiHost } from '../src/pi/host';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { copyCleanupRequest, hasOlderPersonalCopies, PersonalFileCopies } from '../src/pi/personal-file-copies';
import { DecisionCards } from '../src/pi/renderer/PersonalDecisionList';
import { PersonalFileApproval } from '../src/pi/renderer/PersonalFileApproval';
import { RunnerEffects } from '../src/pi/runner-effects';
import type { Pending, Settings } from '../src/pi/shared';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { effectReceipt } from '../src/pi/tool-effect-contract';
import { createPiTools, type PiToolReceipt } from '../src/pi/tools';

const fail = () => assert.fail('只读展示不能执行操作');
const read = (filename: string) => readFileSync(filename,'utf8');

// Real Pi tools, host-issued owner approvals, file effects and catalog.
// The transport, project authority, and local OS trash are controlled doubles.
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'personal-copy-')));
  const settings: Settings = { profiles:[], defaultMode:'steer', permission:'ask',
    webProvider:'duckduckgo', webConfigured:false };
  const host = new PiHost(root,'',{ get:() => settings, web:() => ({provider:'duckduckgo'}), model:fail },() => {});
  const owner = host.create({kind:'assistant'});
  const s = host.create({kind:'task',taskId:randomUUID()});
  const delegationId = randomUUID();
  const policy = { write:true, active:true, path:true };
  host.extension = {
    managed:() => true,
    authorize:(_s, req) => policy.active && (req.tool !== 'write' || policy.write),
    canPublishProject:(_s,_changed,paths,fromFile) => !!paths?.length && !!fromFile && policy.path,
    toolAuthority:session => session.taskId ?
      {taskId:session.taskId,authority:1,runId:'run',delegationId} : undefined,
    reviewUsageBinding:session => session.taskId ?
      {role:'work',taskId:session.taskId,owner:owner.id,runId:'run',delegationId} : undefined,
  };
  s.status = 'running';
  s.piSessionId = randomUUID();
  const runner = { userRequestId:'', tools:['edit','write'], ready:true, revision:0,
    messages:[], pending:new Map<string,Pending>(), questionTimers:new Map(), effects:undefined as RunnerEffects|undefined };
  const live = (host as unknown as {live: Map<string, typeof runner>}).live;
  live.set(s.id,runner);
  t.after(async () => { live.clear(); await host.close(); rmSync(root,{recursive:true,force:true}); });
  const effects = runner.effects = new RunnerEffects(host,s,runner,lstatSync(s.workspace,{bigint:true}));
  const tools = createPiTools({
    workspace:s.workspace,
    effect:async cmd => effects.local(cmd,runner.revision),
    onReceipt:async receipt => {
      const effect = effectReceipt(receipt);
      if (effect) return effects.local({phase:'receipt', ...effect},runner.revision);
    },
    authorize:(request,signal) => host.confirm(s.id,request,signal),
  });
  const path = '读书会/报名表.csv', file = join(s.workspace,path);
  mkdirSync(join(s.workspace,'读书会'));
  writeFileSync(file,'原始版\n');
  const propose = async (content='第二版') => {
    runner.userRequestId = randomUUID();
    host.catalog.admit(s,{id:runner.userRequestId, mode:'steer', text:'更新报名表', attachments:[], status:'queued'});
    host.catalog.mark(runner.userRequestId,s.id,'consumed');
    const done = tools.find(tool => tool.name === 'edit')!.execute(randomUUID(),
      { path,oldText:'原始版',newText:content }, new AbortController().signal,undefined,undefined as never);
    for (let i = 0; i < 100; i++) {
      const request = host.view(owner.id).pending[0];
      if (request) return { request, finish:async () => (await done).details as PiToolReceipt };
      await new Promise(r => setTimeout(r,5));
    }
    throw Error('没有收到原文件审批');
  };
  const save = async (text:string) => {
    const { request, finish } = await propose(text);
    const path = request.personalFile?.destination;
    assert.ok(path);
    const result = await host.savePersonalCopy(owner.id,request.id);
    assert.equal((await finish()).status,'superseded');
    assert.ok(result.message.includes(path));
    assert.match(result.message,/已另存至/);
    assert.equal(read(path),text + '\n');
    return path;
  };
  const service = new PersonalDecisionService(id => id === owner.id);
  const moved: string[] = [];
  const context = () => ({
    owner:owner.id, workspace:s.workspace, localRoot:root, request:randomUUID(),
    allowed:(sid:string) => sid === s.id && policy.active,
    trash:async (target:string) => { moved.push(target); renameSync(target,join(root,'模拟废纸篓')); },
  });
  const offer = (change:Partial<ReturnType<typeof context>> = {}) =>
    new PersonalFileCopies(host.catalog.db).offerTrash(service,{...context(),...change});
  const pending = () => service.pending(owner.id)[0];
  const choose = (choiceId:string, ticket = pending()) =>
    service.resolve(owner.id,ticket.id,ticket.token,{kind:'choice',choiceId});
  return { host, owner, s, file, policy, propose, save, service, offer, moved, pending, choose, root, context };
}

test('Personal reviews the sibling name first, with independent approval and an exact staged write receipt',async t => {
  const { host, owner, s, file, propose } = fixture(t);
  const {request, finish} = await propose();
  const copy = request.personalFile?.destination;
  assert.ok(copy);
  assert.equal(copy,join(s.workspace,'读书会/报名表 - 副本.csv'));
  assert.equal(existsSync(copy),false);
  const html = render(h(PersonalFileApproval,{pending:request,sessionId:owner.id,act:fail,replaced:false}));
  assert.match(html,/报名表.csv.*读书会\/.*最后修改.*原始版.*第二版.*对比全文.*无法撤销.*报名表 - 副本.csv.*另存副本.*覆盖原文件.*取消/s);
  assert.doesNotMatch(html,/>确认覆盖原文件<|>确认另存副本<|移到废纸篓|始终允许/);
  await assert.rejects(host.savePersonalCopy(s.id,request.id));
  const action = host.savePersonalCopy(owner.id,request.id);
  assert.throws(() => host.answer(owner.id,request.id,true));
  await assert.rejects(host.savePersonalCopy(owner.id,request.id));
  const result = await action;
  assert.match(result.message,/已另存至/);
  assert.equal((await finish()).status,'superseded');
  await assert.rejects(host.savePersonalCopy(owner.id,request.id));
  assert.throws(() => host.answer(owner.id,request.id,true));
  assert.equal(read(file),'原始版\n');
  assert.equal(read(copy),'第二版\n');
  const entries = host.catalog.db.prepare('SELECT tool,state FROM pi_tool_effects WHERE sid=? ORDER BY ordinal').all(s.id);
  assert.deepEqual(entries.map(e => [e.tool,e.state]),[['edit','declined'],['write','done']]);
  assert.equal(host.catalog.unresolved(s.id).length,0);
});

test('same-name race cannot overwrite or silently pick another sibling, cancellation preserves both files',async t => {
  const { host, owner, file, propose } = fixture(t);
  const { request,finish } = await propose();
  const copy = request.personalFile!.destination!;
  writeFileSync(copy,'用户同名文件');
  await assert.rejects(host.savePersonalCopy(owner.id,request.id),/同名文件/);
  host.answer(owner.id,request.id,false);
  assert.equal((await finish()).status,'rejected');
  assert.equal(read(file),'原始版\n');
  assert.equal(read(copy),'用户同名文件');
  assert.equal(existsSync(copy.replace('副本','副本 2')),false);
});

test('source replacement with identical bytes, revoked create, and path restrictions cannot authorize a copy',async t => {
  const {host,owner,file,policy,propose} = fixture(t);
  policy.path = false;
  const restricted = await propose();
  assert.equal(restricted.request.personalFile?.destination,undefined);
  await assert.rejects(host.savePersonalCopy(owner.id,restricted.request.id));
  host.answer(owner.id,restricted.request.id,false);
  assert.equal((await restricted.finish()).status,'rejected');
  policy.path = true;
  const {request,finish} = await propose();
  policy.write = false;
  await assert.rejects(host.savePersonalCopy(owner.id,request.id));
  policy.write = true;
  renameSync(file,file+'.original');
  writeFileSync(file,'原始版\n');
  await assert.rejects(host.savePersonalCopy(owner.id,request.id));
  assert.equal((await finish()).status,'superseded');
  assert.equal(existsSync(request.personalFile!.destination!),false);
  assert.equal(read(file),'原始版\n');
});

test('only recorded older siblings can be chosen, never the original, the latest copy or an arbitrary filename',async t => {
  const { file,save,offer,service,pending,choose,owner,moved,root } = fixture(t);
  assert.equal(copyCleanupRequest('请清理旧副本',false),'review');
  for (const text of ['不要清理旧副本','清理旧副本了吗？','删除原文件','永久删除副本','删除共享副本'])
    assert.equal(copyCleanupRequest(text,false),undefined);
  const unrelated = file+'.旧副本';
  writeFileSync(unrelated,'其他文件');
  const old = await save('1');
  assert.throws(() => offer(),/没有可移到废纸篓/);
  const older = await save('2'), latest = await save('3');
  assert.equal(offer().count,2);
  const ticket = pending();
  const html = render(h(DecisionCards,{decisions:[ticket],submit:fail}));
  assert.match(html,/选择一个旧副本.*旧副本.*字节.*可恢复.*disabled="">移到废纸篓.*取消/s);
  assert.doesNotMatch(html,/checked=|永久删除|旧副本预览/);
  assert.deepEqual(ticket.choices.map(c => c.label),[older,old]);
  assert.equal(ticket.chatReply,undefined);
  assert.deepEqual(moved,[]);
  await assert.rejects(choose(latest,ticket));
  await assert.rejects(service.resolve('other',ticket.id,ticket.token,{kind:'reject'}));
  const choice = ticket.choices[1];
  const moving = choose(choice.id,ticket);
  await assert.rejects(choose(choice.id,ticket));
  assert.match((await moving).message!,/移到本机废纸篓/);
  await assert.rejects(choose(choice.id,ticket));
  assert.deepEqual(moved,[old]);
  assert.equal(existsSync(old),false);
  assert.equal(read(join(root,'模拟废纸篓')),'1\n');
  assert.deepEqual([file,older,latest,unrelated].map(read),['原始版\n','2\n','3\n','其他文件']);
  assert.equal(service.pending(owner.id).length,0);
});

test('cancellation, unavailable trash, changed grants and symlink replacement cannot remove a file',async t => {
  const {file,save,offer,pending,choose,service,owner,policy,moved,root} = fixture(t);
  const old = await save('旧'), latest = await save('最新');
  assert.throws(() => offer({localRoot:join(root,'不匹配')}),/没有可移到废纸篓/);
  offer();
  const ticket = pending();
  const html = render(h(DecisionCards,{decisions:[ticket],submit:fail}));
  assert.match(html,/报名表 - 副本.csv.*读书会\/.*字节.*预览.*旧.*本机废纸篓 · 可恢复.*取消/s);
  await service.resolve(owner.id,ticket.id,ticket.token,{kind:'reject'});
  assert.deepEqual(moved,[]);
  offer({trash:async () => { throw Error('模拟废纸篓不可用'); }});
  const result = await choose(pending().choices[0].id);
  assert.match(result.message!,/移到废纸篓失败/);
  assert.equal(read(old),'旧\n');
  offer();
  const stale = pending();
  policy.active = false;
  await assert.rejects(choose(stale.choices[0].id,stale));
  policy.active = true;
  offer();
  const altered = pending();
  renameSync(old,old+'.保留');
  symlinkSync(file,old);
  await assert.rejects(choose(altered.choices[0].id,altered));
  assert.deepEqual(moved,[]);
  assert.deepEqual([file,latest,old+'.保留'].map(read),['原始版\n','最新\n','旧\n']);
});

test('authorized single-copy cleanup moves one recorded older file and refuses replay after rebuilding the service', async t => {
  const { host, owner, s, file, save, service, context, moved, root } = fixture(t);
  const old = await save('旧'), latest = await save('最新');
  const request = context();
  const action = (session: string, path: string) => session === s.id && join(s.workspace,path) === old;
  const first = new PersonalFileCopies(host.catalog.db);
  const start = first.cleanup(service,request,action);
  await assert.rejects(new PersonalFileCopies(host.catalog.db).cleanup(service,request,action),/已受理/);
  const result = await start;
  assert.equal(result.status,'moved');
  assert.equal(service.pending(owner.id).length,0);
  assert.deepEqual(moved,[old]);
  assert.equal(existsSync(old),false);
  assert.equal(read(join(root,'模拟废纸篓')),'旧\n');
  assert.deepEqual([file,latest].map(read),['原始版\n','最新\n']);
});

test('automatic cleanup requires a direct, reversible instruction for the older copy', () => {
  for (const phrase of ['请把旧副本移到废纸篓。', '这个旧副本放进废纸篓吧', '【语音转写】把这份旧副本移到本机废纸篓']) {
    assert.equal(copyCleanupRequest(phrase, false), 'trashSingle', phrase);
    assert.equal(copyCleanupRequest(phrase, true), undefined, phrase);
  }
  for (const phrase of ['请清理旧副本', '他让我把旧副本移到废纸篓', '可以把旧副本移到废纸篓吗？',
    '不要把旧副本移到废纸篓', '把重要文件和旧副本移到废纸篓', '把旧副本永久删除']) {
    assert.notEqual(copyCleanupRequest(phrase, false), 'trashSingle', phrase);
  }
});

test('cleanup keeps strict or ambiguous decisions and checks authorization again before trash', async t => {
  const { host, owner, save, service, context, moved, policy } = fixture(t);
  await save('第一版');
  await save('第二版');
  const copies = new PersonalFileCopies(host.catalog.db);
  const strict = await copies.cleanup(service,context(),() => false);
  assert.deepEqual(strict,{status:'waitingForUser',count:1});
  const ticket = service.pending(owner.id)[0];
  await service.resolve(owner.id,ticket.id,ticket.token,{kind:'reject'});
  await assert.rejects(copies.cleanup(service,context(),() => { policy.active = false; return true; }),/授权已变化/);
  assert.deepEqual(moved,[]);
  policy.active = true;
  await save('第三版');
  const multiple = await copies.cleanup(service,context(),() => assert.fail('multiple copies require a selection'));
  assert.deepEqual(multiple,{status:'waitingForUser',count:2});
  assert.deepEqual(moved,[]);
});

async function savedCopies(t: TestContext) {
  const { fixture: evolution } = await import('./evolution-fixture');
  const f = evolution(t);
  const {host, manager, workspace, owner} = f;
  const original = join(workspace,'名单.csv');
  writeFileSync(original,'原始版');
  const moved:string[] = [];
  manager.setPersonalTrash(f.base,async absolute => { moved.push(absolute); renameSync(absolute,join(f.base,'模拟废纸篓')); });
  const tools = manager.tools(owner);
  assert.equal(tools.some(tool => tool.name === 'personal_review_copies'),true);
  const paths: string[] = [];
  for (const text of ['第一次修订','第二次修订']) {
    const goal = '将「名单.csv」里的原始版改成' + text + '。';
    f.user(goal);
    await f.call('task_create',{title:text, topic:'报名', goal, noTerminal:true});
    f.finish();
    const task = [...f.records.values()].at(-1)!;
    f.consume(task.sessionId);
    const session = host.catalog.get(task.sessionId);
    session.piSessionId = randomUUID();
    const runner = Reflect.get(host,'live').get(session.id);
    runner.tools = ['write','edit'];
    const effects = runner.effects = new RunnerEffects(host,session,runner,lstatSync(workspace,{bigint:true}));
    const tool = createPiTools({
      workspace, effect:async cmd => effects.local(cmd,runner.revision),
      onReceipt:async receipt => {
        const effect = effectReceipt(receipt);
        if (effect) return effects.local({phase:'receipt', ...effect},runner.revision);
      },
      authorize:(request, signal) => host.confirm(session.id,request,signal),
    }).find(tool => tool.name === 'edit')!;
    const done = tool.execute(randomUUID(),{path:'名单.csv',oldText:'原始版',newText:text},new AbortController().signal,
      undefined,undefined as never);
    await new Promise(resolve => setImmediate(resolve));
    const request = host.view(owner.id).pending[0];
    assert.ok(request?.personalFile?.destination);
    paths.push(request.personalFile.destination);
    await host.savePersonalCopy(owner.id,request.id);
    assert.equal(((await done).details as PiToolReceipt).status,'superseded');
    f.finish(session.id,'已保存副本。');
  }
  return {...f, original, paths, moved};
}

test('the real Personal manager accepts cleanup from an explicit current message only and rechecks the source grant', async t => {
  const f = await savedCopies(t);
  const {host, manager, workspace, owner, original, paths, moved} = f;
  const instruction = '请清理旧副本。';
  f.user(instruction);
  await assert.rejects(f.call('personal_review_copies',{instruction:'清理'}));
  assert.equal(f.pending().filter(d => d.kind === 'trash').length,0);
  await f.call('personal_review_copies',{instruction});
  const ticket = f.pending().find(d => d.kind === 'trash')!;
  assert.equal(ticket.choices.length,1);
  assert.equal(ticket.choices[0].label,paths[0]);
  assert.deepEqual(moved,[]);
  f.finish();
  manager.setProjectAccess({candidates:() => [], permitted:() => false});
  await assert.rejects(f.decisions.resolve(owner.id,ticket.id,ticket.token,
    { kind:'choice', choiceId:ticket.choices[0].id }));
  assert.deepEqual(moved,[]);
  assert.deepEqual([original,...paths].map(read),['原始版','第一次修订','第二次修订']);
  manager.setProjectAccess({candidates:() => [], permitted:(id,path) => id === owner.id && path === workspace});
  await assert.rejects(f.decisions.resolve(owner.id,ticket.id,ticket.token,
    {kind:'choice',choiceId:ticket.choices[0].id}));
  const explicit = '请把旧副本移到废纸篓。';
  f.user(explicit);
  await f.call('personal_review_copies',{instruction:explicit});
  const changed = f.pending().find(d => d.kind === 'trash')!;
  const old = host.catalog.get([...f.records.values()][0].sessionId);
  old.effectEpoch = (old.effectEpoch ?? 0) + 1;
  await assert.rejects(f.decisions.resolve(owner.id,changed.id,changed.token,
    {kind:'choice',choiceId:changed.choices[0].id}));
  assert.deepEqual(moved,[]);
  f.finish();
  owner.permission = 'allPermissions';
  old.permission = 'allPermissions';
  f.user(explicit);
  const receipt = await f.call('personal_review_copies',{instruction:explicit});
  assert.equal(f.pending().filter(item => item.kind === 'trash').length,0);
  assert.ok(receipt && typeof receipt === 'object' && 'status' in receipt && 'message' in receipt);
  assert.equal(receipt.status,'moved');
  assert.match(String(receipt.message),/移到本机废纸篓/);
  await assert.rejects(f.call('personal_review_copies',{instruction:explicit}));
  f.finish();
  assert.deepEqual(moved,[paths[0]]);
  assert.deepEqual([original,paths[1]].map(read),['原始版','第二次修订']);
});

test('non-Personal project confirmations without a Personal ticket preserve explicit Work decisions', async t => {
  const { host,s,file } = fixture(t);
  s.permission = 'ask';
  s.takeover = true;
  host.extension = {managed:() => false};
  for (const value of [false,true]) {
    const result = host.confirm(s.id,{tool:'project_publish', title:'核对文件', detail:'', target:file,
      risk:'write', before:'原始版\n', after:'更改后\n'},new AbortController().signal);
    const [pending] = host.pending(s.id);
    assert.ok(pending && !pending.personalFile);
    host.answer(s.id,pending.id,value);
    assert.equal(await result,value);
  }
});

test('Personal publication leaves create-only batches on the original gate and reviews each existing path once', async t => {
  const {host,s,owner} = fixture(t);
  const {effectSpec} = await import('../src/pi/tool-effect-contract');
  const runner = Reflect.get(host,'live').get(s.id);
  const outgoing: unknown[] = [];
  Object.assign(runner,{ready:false,outgoing,protectedProject:s.workspace,remotes:new Map(),
    tools:['write','run_shell'],userRequestId:randomUUID()});
  host.catalog.admit(s,{id:runner.userRequestId,mode:'steer',text:'修改两份文件',attachments:[],status:'queued'});
  host.catalog.mark(runner.userRequestId,s.id,'consumed');
  host.extension.protectProject = () => true;
  host.extension.canPublishProject = () => true;
  const receive = Reflect.get(host,'receive').bind(host,s,runner);
  receive({type:'projectCommit',id:'new',revision:0,changed:true,paths:['新建.txt','新增.txt']});
  assert.deepEqual(outgoing.splice(0),[{type:'answer',id:'new',value:true}]);
  assert.equal(host.pending(s.id).length,0);
  const effects = runner.effects as RunnerEffects;
  const spec = effectSpec('run_shell',randomUUID(),{command:'synthetic'});
  const reservation = effects.local({phase:'reserve',...spec},0);
  assert.ok(reservation.kind === 'reserved');
  const approved: Pending = { id:randomUUID(), kind:'approval', tool:'run_shell', callId:spec.callId,
    title:'模拟命令', risk:'execute', detail:'' };
  host.catalog.record(s.id,approved,'user',true,effects.approval(approved,true));
  const replacements = ['a.txt','b.txt'].map(path => ({ path,before:'旧',after:'新' }));
  for (const {path,before} of replacements) writeFileSync(join(s.workspace,path),before);
  receive({type:'projectCommit',id:'batch',revision:0,changed:true,paths:['a.txt','b.txt','c.txt'],
    review:{operationId:reservation.operationId,replacements}});
  for (const {path} of replacements) {
    const [request] = host.view(owner.id).pending;
    assert.equal(request.target,join(s.workspace,path));
    assert.ok(request.personalFile);
    assert.deepEqual(outgoing,[]);
    host.answer(owner.id,request.id,true);
    await new Promise(r => setImmediate(r));
  }
  assert.deepEqual(outgoing,[{type:'answer',id:'batch',value:true}]);
});

test('037 old-copy cleanup never infers a voice request or an authorization from phrasing', () => {
  const direct = '请把旧副本移到废纸篓。';
  const command = {kind:'task', route:'fileCopies'} as const;
  assert.equal(copyCleanupRequest(direct, false), 'trashSingle');
  assert.equal(copyCleanupRequest(direct, true), undefined);
  assert.equal(copyCleanupRequest(direct, true, {kind:'query'}), undefined);
  assert.equal(copyCleanupRequest(direct, true, {kind:'task', route:'agent', args:{op:'trashSingle'}}), undefined);
  for (const args of [{}, {op:'purge'}, {op:'trashSingle', path:'例.csv'}, {op:'trashSingle', grant:true}])
    assert.equal(copyCleanupRequest(direct, true, {...command, args}), undefined);
  assert.equal(copyCleanupRequest(direct, true, {...command, args:{op:'review'}}), 'review');
  assert.equal(copyCleanupRequest('前回你留的那份，挪去本机能恢复的垃圾箱吧。', true,
    {...command, kind:'revise', args:{op:'trashSingle'}}), 'trashSingle');
});

test('037 only an active, bound voice request can move the single recorded older copy once', async t => {
  const f = await savedCopies(t);
  const {host, manager, owner, original, paths, moved} = f;
  const call = randomUUID();
  manager.currentVoiceCall = id => id === owner.id ? call : undefined;
  const spoken = (utterance: string, intent: VoiceDispatch) => {
    const requestId = 'voice-' + randomUUID();
    const text = '【语音转写】' + utterance;
    manager.voiceInput({ownerId:owner.id, requestId, text, closing:false, reference:{}, intent});
    assert.equal(f.consume(owner.id).id, requestId);
    return () => f.call('personal_review_copies', {instruction:text});
  };
  const plan = {kind:'task', route:'fileCopies', args:{op:'trashSingle'}} as const;
  const exact = '请把旧副本移到废纸篓。';
  const rejected = spoken(exact, {kind:'task', route:'agent'});
  await assert.rejects(rejected());
  assert.deepEqual(moved, []);
  f.finish();
  const request = '你上次替我另存的那份旧的，扔进本机能恢复的垃圾箱，新的留着。';
  const strict = spoken(request, plan);
  await assert.rejects(f.call('personal_review_copies', {instruction:request}));
  assert.deepEqual(await strict(), {status:'waitingForUser', count:1});
  const ticket = f.pending().find(d => d.kind === 'trash')!;
  assert.equal(ticket.choices[0].label, paths[0]);
  await f.decisions.resolve(owner.id, ticket.id, ticket.token, {kind:'reject'});
  f.finish();
  owner.permission = 'allPermissions';
  const source = host.catalog.get([...f.records.values()][0].sessionId);
  source.permission = 'allPermissions';
  const review = spoken(exact, {...plan, args:{op:'review'}});
  assert.deepEqual(await review(), {status:'waitingForUser', count:1});
  const waiting = f.pending().find(d => d.kind === 'trash')!;
  await f.decisions.resolve(owner.id, waiting.id, waiting.token, {kind:'reject'});
  assert.deepEqual(moved, []);
  f.finish();
  const submit = spoken(request, plan);
  const result = await submit();
  assert.ok(result && typeof result === 'object' && 'status' in result && result.status === 'moved');
  await assert.rejects(submit());
  f.finish();
  assert.deepEqual(moved, [paths[0]]);
  assert.deepEqual([original, paths[1], join(f.base,'模拟废纸篓')].map(read), ['原始版','第二次修订','第一次修订']);
});

test('037 a fresh call needs no copy table and exposes cleanup only for the owner with older receipts', async t => {
  const {host, owner, save, s} = fixture(t);
  const db = host.catalog.db;
  assert.equal(hasOlderPersonalCopies(db, owner.id), false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_personal_copies'").get(), undefined);
  await save('一');
  assert.equal(hasOlderPersonalCopies(db, owner.id), false);
  await save('二');
  assert.equal(hasOlderPersonalCopies(db, owner.id), true);
  assert.equal(hasOlderPersonalCopies(db, s.id), false);
});
