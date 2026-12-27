import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiCatalog } from '../src/pi/catalog';
import { PersonalDeliveryStore } from '../src/pi/personal-delivery';
import { activeRework, parseRework, prepareRework, verifyReworkFile } from '../src/pi/delivery-rework';
import { captureDeliveryVersion } from '../src/pi/delivery-evidence';
import type { DeliveryDocument, DeliveryReworkInput } from '../src/pi/delivery-view-contract';
import type { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { projectCertificate } from '../src/pi/project-target';
import type { PiSchedule } from '../src/pi/schedule';
import type { Message, Session } from '../src/pi/shared';

const csv = '品名,数量\n水,2\n茶,4\n';
const revised = '品名,数量\n水,3\n茶,4\n';
const body = '开头🎧\r\n第二节\n末尾  ';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// Real assignment/receipt/report stores, with the transport stopped at Work admission.
async function setup(ctx: TestContext, kind: 'body' | 'file' = 'file', grantDefault = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-rework-')));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const profile = join(root,'profile');
  const { dev, ino } = statSync(workspace);
  let catalog = new PiCatalog(profile);
  const owner: Session = {
    id:'owner', kind:'assistant', title:'Personal', workspace, model:'fixture', status:'idle',
    created:1, updated:1, permission:'ask', pinned:false, archived:false,
  };
  const worker: Session = { ...owner, id:'worker', kind:'task', taskId:'task', temporary:false };
  // The persisted assignment explicitly names the default permission source.
  // Only the assistant owns this selection. Project discovery is a separate grant.
  if (grantDefault) owner.delegationRoot = workspace;
  catalog.save(owner);
  catalog.save(worker);
  const initial: Assignment = {
    id:'task', matterId:'matter', sessionId:worker.id, delegationId:'first', current:'run1',
    projectParticipation:{ownerId:owner.id, token:'grant', directory:{dev, ino}},
    projectSource:'default', projectCertificate:projectCertificate(workspace), personalDelivery:true,
    topic:'核对', title:'清单', goal:'汇总', workspace, summary:'', status:'review',
    authority:1, revisions:0, created:1, updated:2, takeover:false, files:[],
    runs:[{id:'run1',at:2,status:'review',sessionId:worker.id,delegationId:'first',summary:''}],
  };
  const signal = new AbortController().signal;
  const messages: Message[] = [];
  const outgoing: {id:string;requestId:string;text:string}[] = [];
  let permitted = true;
  catalog.db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
  catalog.db.prepare('INSERT INTO assignments VALUES(?,?)').run(initial.id,JSON.stringify(initial));
  const open = () => {
    const host = {
      catalog, root:profile, config:{desktop:()=>({assistantEnabled:true})},
      pending:()=>[], currentRequestId:()=>undefined, currentInput:()=>undefined,
      view:()=>({session:worker, messages, pending:[],tools:[]}), changed(){}, updatePersonalLastReply(){},
      send:(input:typeof outgoing[number])=>outgoing.push(input),
    } as unknown as PiHost;
    const manager = new Manager(host, {describe:()=>undefined} as unknown as PiSchedule);
    manager.setProjectAccess({ candidates:()=>[workspace],
      permitted:(id,path)=>permitted && owner.id === id && workspace === path });
    return manager;
  };
  let manager = open();
  const close = () => { manager.close(); catalog.close(); };
  ctx.after(()=>{ close(); rmSync(root,{recursive:true,force:true}); });
  const task = (): Assignment => Reflect.get(manager,'records').get(initial.id);
  const path = '清单.csv';
  const file = (name: string) => join(workspace,name);
  const records = () => manager.personalFeedback(owner)!.reports;
  function finish(value: string, output?: string) {
    const t = task();
    const command = outgoing.at(-1)?.requestId ?? 'original';
    const entry = randomUUID();
    const at = t.runs[0].at + 1;
    catalog.admit(worker,{id:command,text:'委托',attachments:[],mode:'steer',status:'queued'});
    assert.ok(catalog.mark(command,worker.id,'consumed',entry));
    messages.push({role:'user',id:entry,entryId:entry,at,taskOrigin:'assistant',text:'委托'});
    if (output) {
      writeFileSync(file(output),value);
      const write = randomUUID();
      const hash = sha(value);
      messages.push({id:write,entryId:write,role:'tool',at:at+1,tool:'write',file:output,applied:true,
        text:'已写入',after:value,afterHash:hash,hash});
      t.files.unshift({runId:t.current,sessionId:t.sessionId,version:write,path:output,at:at+1,snapshotAvailable:true});
    }
    const answer = randomUUID();
    messages.push({id:answer,entryId:answer,role:'assistant',at:at+2,text:output ? '已交付' : value,finalAnswer:true});
    t.status = t.runs[0].status = 'review';
    t.settledEvidence = JSON.stringify([t.current,'idle',answer,false]);
  }
  const accept = async () => {
    await manager.call(owner,'task_inspect',{taskId:initial.id},signal);
    await manager.call(owner,'task_review',{taskId:initial.id,runId:task().current,verdict:'done',summary:'已核对'},signal);
    manager.reconcileDeliveries();
  };
  finish(kind === 'body' ? body : csv, kind === 'body' ? undefined : path);
  await accept();
  // The negative case represents an old on-disk receipt with no current grant.
  const first = grantDefault ? records()[0] : new PersonalDeliveryStore(catalog.db).reports(owner.id)[0];
  const item = first.items[0];
  const ref = {reportId:first.id,taskId:item.taskId,runId:item.runId};
  const start = body.indexOf('第二节');
  const input:DeliveryReworkInput = { ...ref, note:'纠正选区', target:kind === 'body'
    ? {kind:'body',version:item.body!.version,start,end:start+3,text:'第二节'}
    : {kind:'row',version:item.files[0].version!,row:2} };
  return { get manager(){return manager;}, worker, file, path, input, ref, task, records, outgoing, finish, accept,
    restart(){close();catalog = new PiCatalog(profile); manager = open();},
    revoke(){permitted = false;},
    changeDefault(path?: string) {
      const current = catalog.get(owner.id);
      if (current.delegationRoot && current.delegationRoot !== path)
        manager.revokeProjectSelection(current.id, current.delegationRoot, 'default');
      current.delegationRoot = path;
      catalog.save(current);
    } };
}

test('selected row revises a fresh copy in the same matter once, with historical views after restart', async ctx=>{
  const f = await setup(ctx);
  const {manager,input,worker} = f;
  const double = await Promise.allSettled([manager.reworkDelivery(input),manager.reworkDelivery(input)]);
  assert.equal(double.filter(r=>r.status === 'fulfilled').length,1,JSON.stringify(double));
  assert.equal(f.outgoing.length,1);
  const task = f.task();
  assert.equal(task.matterId,'matter');
  assert.equal(task.runs.length,2);
  assert.equal(task.runs[1].status,'done');
  assert.match(f.outgoing[0].text,/第 2 行/);
  const output = activeRework(task)!.file!.output;
  assert.notEqual(output,f.path);
  assert.deepEqual(task.runOutputPaths,[output]);
  assert.equal(manager.canPublishProject(worker,true,[f.path]),false);
  assert.equal(manager.canPublishProject(worker,true,[output,f.path]),false);
  assert.equal(manager.canPublishProject(worker,true,[output]),true);
  assert.equal(manager.authorize(worker,{id:'write',kind:'approval',title:'',detail:'',tool:'edit',risk:'write',
    target:f.file(f.path)}),false);
  f.finish(revised,output);
  await f.accept();
  assert.equal(readFileSync(f.file(f.path),'utf8'),csv);
  f.restart();
  const [old,now] = f.records();
  assert.equal(f.records().length,2);
  assert.equal(old.id,input.reportId);
  assert.deepEqual(now.items[0].previous,f.ref);
  const view = await f.manager.deliveryView({reportId:now.id,taskId:task.id,runId:now.items[0].runId});
  assert.equal(view.previous?.documents[0].rows[1].cells[1],'2');
  assert.equal(view.documents[0].rows[1].cells[1],'3');
  assert.equal(view.documents[0].previousVersion,input.target.version);
  assert.equal((await f.manager.deliveryView(f.ref)).canRework,false);
  await assert.rejects(f.manager.reworkDelivery(input));
  assert.equal(f.outgoing.length,1);
});

test('old link, authority change, file replacement and a revoked project cannot authorize rework', async ctx=>{
  const f = await setup(ctx);
  const {manager,input} = f;
  for (const patch of [{reportId:'other'},{runId:'other'},{taskId:'other'},{note:' '},
      {target:{...input.target,version:'other'}},{target:{kind:'row' as const,row:4,version:input.target.version}}])
    await assert.rejects(manager.reworkDelivery({...input,...patch}));
  const pending = manager.reworkDelivery(input);
  f.task().authority++;
  await assert.rejects(pending);
  f.task().authority--;
  writeFileSync(f.file('replacement'),csv);
  renameSync(f.file('replacement'),f.file(f.path));
  await assert.rejects(manager.reworkDelivery(input),/原交付|变化/);
  f.revoke();
  await assert.rejects(manager.deliveryView(f.ref));
  await assert.rejects(manager.reworkDelivery(input));
  assert.deepEqual(f.outgoing,[]);
});

test('a user-created copy or a changed original blocks publication after dispatch', async ctx=>{
  const f = await setup(ctx);
  await f.manager.reworkDelivery(f.input);
  const output = activeRework(f.task())!.file!.output;
  writeFileSync(f.file(output),'本人新写');
  assert.equal(f.manager.canPublishProject(f.worker,true,[output]),false);
  rmSync(f.file(output));
  writeFileSync(f.file(f.path),'本人修改');
  assert.equal(f.manager.canPublishProject(f.worker,true,[output]),false);
  assert.equal(readFileSync(f.file(f.path),'utf8'),'本人修改');
});

test('table rows outside the selection must still match at review', async ctx=>{
  const f = await setup(ctx);
  await f.manager.reworkDelivery(f.input);
  f.finish(revised.replace('茶,4','茶,5'),activeRework(f.task())!.file!.output);
  await assert.rejects(f.accept(),/超出选区/);
  assert.equal(f.records().length,1);
});

test('body rework is read-only, respects UTF-16 boundaries and preserves exact surrounding text',async ctx=>{
  const f = await setup(ctx,'body');
  const {input,manager,worker} = f;
  const target = input.target;
  assert.ok(target.kind === 'body');
  await assert.rejects(manager.reworkDelivery({...input,target:{...target,text:'第三节'}}));
  await assert.rejects(manager.reworkDelivery({...input,target:{...target,start:2,end:3,text:body.slice(2,3)}}));
  await manager.reworkDelivery(input);
  assert.equal(manager.canPublishProject(worker,true,['new.txt']),false);
  assert.equal(manager.authorize(worker,{kind:'approval',id:'shell',title:'',detail:'',risk:'execute',tool:'run_shell'}),false);
  f.finish(body.replace('第二节','第二章'));
  await f.accept();
  f.restart();
  assert.deepEqual(f.records().map(r=>r.items[0].body?.text),[body,body.replace('第二节','第二章')]);
  assert.deepEqual(f.records()[1].items[0].previous,f.ref);
  assert.equal(f.outgoing.length,1);
});

test('a partial reply cannot silently replace the entire body',async ctx=>{
  const f = await setup(ctx,'body');
  await f.manager.reworkDelivery(f.input);
  f.finish('只提供第二章');
  await assert.rejects(f.accept(),/选区|修订内容/);
  assert.equal(f.records().length,1);
});

test('PDF page coordinates come from the frozen result, never the supplied source', async ctx=>{
  const f = await setup(ctx);
  const t = f.task();
  const path = '测试.pdf';
  writeFileSync(f.file(path),'frozen');
  t.acceptedVersion = captureDeliveryVersion(t.workspace,[path]);
  t.personalReview!.files[0].path = path;
  const doc: DeliveryDocument = {role:'result',path,version:f.input.target.version,sha256:sha('frozen'),
    rows:[{page:1,row:1,cells:['a']},{page:2,row:1,cells:['b']}],pageCount:2,complete:true};
  const input = parseRework({...f.input,target:{kind:'page',version:doc.version,page:2}});
  const select = (document:DeliveryDocument) => prepareRework(t,input,{documents:[document],canRework:true});
  assert.throws(()=>select({...doc,role:'source'}));
  assert.throws(()=>select({...doc,pageCount:1}));
  assert.throws(()=>select({...doc,complete:false}));
  const {job} = select(doc);
  writeFileSync(f.file(job.file!.output),'new');
  const decode = async () => ({...doc,rows:[doc.rows[0],{...doc.rows[1],cells:['c']}]});
  assert.equal((await verifyReworkFile(t,job,decode)).sha256,sha('new'));
  await assert.rejects(verifyReworkFile(t,job,async()=>({...doc,rows:[{...doc.rows[0],cells:['c']},doc.rows[1]]})));
});

test('pre-edit reads of the delivered path are historical, other input hashes are mandatory', async ctx=>{
  const f = await setup(ctx);
  const view = await f.manager.deliveryView(f.ref);
  const before = { ...view.documents[0], version:'source', role:'source' as const, sha256:sha('before') };
  view.documents.push(before);
  assert.ok(prepareRework(f.task(), f.input, view).job.file);
  writeFileSync(f.file('订单.csv'),csv);
  const orders = {...before,path:'订单.csv',sha256:sha(csv)};
  view.documents.push(orders);
  const job = prepareRework(f.task(),f.input,view).job;
  assert.deepEqual(job.sources?.paths,['订单.csv']);
  writeFileSync(f.file('订单.csv'),revised);
  assert.throws(()=>prepareRework(f.task(),f.input,view),/资料已发生变化/);
  await assert.rejects(verifyReworkFile(f.task(),job,async()=>view.documents[0]),/资料已发生变化/);
});

test('duplicate sheet row numbers stay distinct, an absent or ambiguous sheet cannot redirect a change', async ctx=>{
  const f = await setup(ctx);
  const t = f.task();
  const path = '清单.xlsx';
  writeFileSync(f.file(path),'workbook');
  t.acceptedVersion = captureDeliveryVersion(t.workspace,[path]);
  t.personalReview!.files[0].path = path;
  const doc:DeliveryDocument = {path,role:'result',version:f.input.target.version,sha256:sha('workbook'),complete:true,
    rows:[{sheet:'甲',row:8,cells:['a']},{sheet:'乙',row:8,cells:['b']}]};
  const select = (sheet?: string) => prepareRework(t,{...f.input,target:{version:doc.version,kind:'row',row:8,sheet}},
    {canRework:true,documents:[doc]});
  assert.throws(()=>select());
  assert.throws(()=>select('丙'));
  const {job} = select('乙');
  writeFileSync(f.file(job.file!.output),'revision');
  const modify = (sheet: string) => async () => ({...doc,rows:doc.rows.map(row =>
    row.sheet === sheet ? {...row,cells:['c']} : row)});
  await assert.rejects(verifyReworkFile(t,job,modify('甲')),/超出选区/);
  assert.equal((await verifyReworkFile(t,job,modify('乙'))).sha256,sha('revision'));
  doc.rows.push({sheet:'乙',row:8,cells:['duplicate']});
  assert.throws(()=>select('乙'));
});

test('returning an unchanged selected body cannot masquerade as a revision',async ctx=>{
  const f = await setup(ctx,'body');
  await f.manager.reworkDelivery(f.input);
  f.finish(body);
  await assert.rejects(f.accept(),/选区未变化/);
  assert.equal(f.records().length,1);
});

test('takeover and return cannot reuse the permission frozen when the copy was requested',async ctx=>{
  const f = await setup(ctx);
  await f.manager.reworkDelivery(f.input);
  const output = activeRework(f.task())!.file!.output;
  assert.equal(f.manager.canPublishProject(f.worker,true,[output]),true);
  f.task().projectParticipation!.token = randomUUID();
  assert.equal(f.manager.canPublishProject(f.worker,true,[output]),false);
  assert.equal(f.manager.authorize(f.worker,{kind:'approval',id:'shell',title:'',detail:'',risk:'execute',tool:'run_shell'}),false);
});

test('a same-path project candidate without the original default grant cannot start rework', async ctx => {
  const f = await setup(ctx, 'file', false);
  assert.equal(f.manager.projectParticipationCurrent(f.task().id), true);
  assert.equal(f.manager.workProjectReadable(f.task().id), false);
  await assert.rejects(f.manager.reworkDelivery(f.input), /已变化|重新选择/);
  assert.deepEqual(f.outgoing, []);
  assert.deepEqual(f.records(), []);
  assert.equal(readFileSync(f.file(f.path), 'utf8'), csv);
});

test('removing the original default after a rework request denies the copy even after re-grant', async ctx => {
  const f = await setup(ctx);
  await f.manager.reworkDelivery(f.input);
  const output = activeRework(f.task())!.file!.output;
  assert.equal(f.manager.canPublishProject(f.worker, true, [output]), true);
  const path = f.worker.workspace;
  f.changeDefault();
  f.changeDefault(path);
  assert.equal(f.manager.canPublishProject(f.worker, true, [output]), false);
  assert.equal(f.manager.authorize(f.worker, { id:'new', kind:'approval', title:'', detail:'',
    tool:'write', risk:'write', target:f.file(output) }), false);
  assert.equal(f.manager.toolAuthority(f.worker), false);
  assert.equal(readFileSync(f.file(f.path), 'utf8'), csv);
  assert.equal(f.outgoing.length, 1);
});
