import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import { PiCatalog } from '../src/pi/catalog';
import {
  archiveIntegratedDocuments, captureDeliveryVersion, integratedArchiveVersion, integratedDocuments,
  previewArchivedDelivery, readArchivedDelivery, reviewDeliveryVersion,
} from '../src/pi/delivery-evidence';
import { displayMessage } from '../src/pi/engine-history';
import { captureReviewVersion } from '../src/pi/review-version';
import type { Message, Task } from '../src/pi/shared';
import { effectDigest, effectReceipt } from '../src/pi/tool-effect-contract';
import { toolAuthorityDigest, type EffectScope } from '../src/pi/tool-effects';
import { createPiTools } from '../src/pi/tools';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const document = 'report.txt';
const contents = 'A real local delivery\n';
type Input = Parameters<typeof captureReviewVersion>[0];

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(),'friend-review-version-')));
  const workspace = join(base,'work');
  mkdirSync(workspace);
  const profile = join(base,'profile');
  let catalog = new PiCatalog(profile);
  const taskId = 'original-task';
  const sessionId = catalog.create({
    profiles:[], permission:'ask', defaultMode:'steer', webProvider:'duckduckgo', webConfigured:false,
  },{workspace,kind:'task',taskId}).id;
  const actor = { taskId, sessionId, runId:'original-run' };
  const path = join(workspace,document);
  const messages: Message[] = [];
  const files: Task['files'] = [];
  const authority = (generation:number) => toolAuthorityDigest(catalog.get(sessionId), {
    taskId,runId:actor.runId,delegationId:'delivery',authority:generation,
  });
  const scope: EffectScope = {
    sid:sessionId, workspace, intent:effectDigest([actor]), authority:authority(1),
    isolatedProject:true, current:() => true,
  };
  const reservations = new Map<string,string>();
  const tools = createPiTools({
    workspace, projectExecution:{recoveryRoot:join(base,'recovery')},
    allowedTools:['write','edit','read','run_shell','verify_deliverable'],
    effect: async command => {
      if (command.phase === 'reserve') {
        const result = catalog.effects.reserve(scope,command);
        if (result.kind === 'reserved') reservations.set(command.callId,result.operationId);
        return result;
      }
      if (command.phase === 'staged') return catalog.effects.staged(scope,command.operationId,command.proof);
      return catalog.effects.finish(scope,command);
    },
    authorize: async request => {
      const operationId = reservations.get(request.callId);
      assert.ok(operationId);
      catalog.record(sessionId,{...request,id:randomUUID(),kind:'approval'},'policy',true,{operationId,scope});
      return true;
    },
    onReceipt: async receipt => {
      const proof = effectReceipt(receipt);
      if (proof) return catalog.effects.finish(scope,proof);
    },
  });
  async function call(toolName: string, args: object, failed = false) {
    const id = 'receipt-' + (messages.length + 1);
    const toolCallId = randomUUID();
    const result = await tools.find(tool => tool.name === toolName)!
      .execute(toolCallId,args,undefined,undefined,undefined as never);
    assert.equal(!!result.isError,failed,'fixture failed '+toolName);
    const row = { id, type:'message', parentId:null,timestamp:new Date().toISOString(),message:{
      role:'toolResult',toolName,toolCallId,timestamp:Date.now(),content:result.content,details:result.details,
      isError:!!result.isError,
    }};
    const m = displayMessage(JSON.parse(JSON.stringify(row)) as SessionMessageEntry);
    assert.ok(m);
    messages.push(m);
    if (m.applied && m.file)
      files.unshift({sessionId,runId:actor.runId,version:id,at:m.at,path:m.file,snapshotAvailable:true});
    return m;
  }
  async function write(path = document, content = contents) {
    return call('write',{path,content});
  }
  function pin(extra: Partial<Input> = {}) {
    return captureReviewVersion({workspace,...actor,messages,files,db:catalog.db,authority:scope.authority,authorized:() => true,...extra});
  }
  function archive(paths:string[]) {
    const documents = integratedDocuments(messages,paths);
    assert.equal(documents.length,paths.length);
    const added = catalog.atomic(() => archiveIntegratedDocuments(catalog.db,workspace,actor,documents));
    files.unshift(...added);
    return added;
  }
  function restart() {
    catalog.close();
    catalog = new PiCatalog(profile);
  }
  t.after(() => {
    catalog.close();
    rmSync(base,{recursive:true,force:true});
  });
  return {base,workspace,actor,path,files,messages,call,write,pin,archive,restart,authority,
    get session(){return catalog.get(sessionId);},get db(){return catalog.db;}};
}

// Observe real descriptor opens. Metadata-only denial must not touch replacement content.
function opens(t: TestContext, path:string, probe:() => void) {
  const open = t.mock.method(fs,'openSync');
  syncBuiltinESMExports();
  try {
    probe();
    return open.mock.calls.filter(call => call.arguments[0] === path).length;
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
}

test('B05 | original publication, SQLite proof, actual object and repeat captures agree through two restarts',async t => {
  const f = fixture(t);
  const message = await f.write();
  const effect = f.db.prepare("SELECT after_version,receipt,state FROM pi_tool_effects WHERE origin=?").get(message.callId!)!;
  assert.equal(effect.state,'done');
  assert.equal(message.afterIdentity,hash(String(effect.after_version)));
  assert.equal(effect.receipt,effectDigest([effect.after_version,hash(contents)]));
  assert.deepEqual(JSON.parse(message.text),{status:'applied',path:document,sha256:hash(contents)});
  const version = f.pin();
  assert.ok(version);
  assert.equal(version.count,1);
  assert.deepEqual(Object.keys(version).sort(),['count','digest']);
  assert.match(version.digest,/^[a-f0-9]{64}$/);
  for (let i=0; i<2; i++) {
    f.restart();
    assert.deepEqual(f.pin(),version);
  }
  assert.equal(opens(t,f.path,() => assert.deepEqual(f.pin(),version)),1);
  assert.equal(readFileSync(f.path,'utf8'),contents);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM pi_tool_effects').get()!.n,1);
});

for (const change of ['same bytes','different bytes','lost','symlink','hardlink','rewritten','workspace'] as const)
  test('B05 | refuse '+change+' before the first claim without opening its contents',async t => {
    const f = fixture(t);
    await f.write();
    const first = statSync(f.path,{bigint:true});
    switch (change) {
      case 'same bytes': case 'different bytes':
        writeFileSync(f.path+'.new',change==='same bytes'?contents:'another document');
        renameSync(f.path+'.new',f.path);
        assert.notEqual(statSync(f.path,{bigint:true}).ino,first.ino);
        break;
      case 'lost': rmSync(f.path); break;
      case 'symlink':
        renameSync(f.path,join(f.base,'moved')); symlinkSync(join(f.base,'moved'),f.path); break;
      case 'hardlink': linkSync(f.path,join(f.base,'linked')); break;
      case 'rewritten': writeFileSync(f.path,'changed'); writeFileSync(f.path,contents); break;
      case 'workspace': renameSync(f.workspace,f.workspace+'.old');mkdirSync(f.workspace);writeFileSync(f.path,contents);break;
    }
    assert.equal(opens(t,f.path,() => assert.equal(f.pin(),undefined)),0);
    if (change==='same bytes') {
      assert.equal(readFileSync(f.path,'utf8'),contents);
      assert.ok(reviewDeliveryVersion(f.workspace,f.files,f.messages,[document],f.db)?.problems.length);
    }
  });

test('B05 | two simultaneous outputs share one stable checkpoint, a directory swap and return invalidates it',async t => {
  const f = fixture(t);
  await f.write();
  const nested = join(f.workspace,'reports');
  mkdirSync(nested);
  await f.write('reports/second.txt','another result');
  const first = f.pin();
  assert.equal(first?.count,2);
  assert.deepEqual(f.pin({files:[...f.files].reverse()}),first);
  renameSync(nested,nested+'-moved');
  mkdirSync(nested);
  assert.equal(f.pin(),undefined);
  rmSync(nested,{recursive:true});
  renameSync(nested+'-moved',nested);
  assert.notEqual(f.pin()?.digest,first?.digest);
});

test('B05 | scope withdrawal before reading and during a multi-file recheck fails closed',async t => {
  const f = fixture(t);
  await f.write('a.txt','first');
  await f.write('b.txt','second');
  let granted = true;
  const old = f.pin();
  assert.ok(old);
  assert.equal(opens(t,join(f.workspace,'a.txt'),() => {
    assert.equal(f.pin({authorized:() => false}),undefined);
    assert.equal(f.pin({authorized:() => {throw Error('revoked');}}),undefined);
  }),0);
  let checks = 0;
  assert.equal(opens(t,join(f.workspace,'b.txt'),() => {
    assert.equal(f.pin({authorized:() => {
      if (++checks === 4) granted = false;
      return granted;
    }}),undefined);
  }),0);
  assert.ok(checks>=4);
});

test('B05 | last committed edit wins, earlier receipt, stale subset and other runs cannot substitute',async t => {
  const f = fixture(t);
  await f.write();
  const original = f.pin();
  assert.ok(original);
  const edit = await f.call('edit',{path:document,oldText:contents,newText:'the new version'});
  const pinned = f.pin();
  assert.ok(pinned);
  assert.notEqual(pinned.digest,original.digest);
  assert.deepEqual(f.pin({files:[f.files[0]]}),pinned);
  assert.deepEqual(f.pin({files:[...f.files].reverse()}),pinned);
  assert.equal(f.pin({files:[f.files[1]]}),undefined);
  const historical = {...f.files[0],runId:'older',version:'other-entry',path:'never-open.txt'};
  assert.deepEqual(f.pin({files:[historical,...f.files]}),pinned);
  assert.equal(f.pin({files:[historical]}),undefined);
  assert.equal(f.pin({sessionId:'other'}),undefined);
  assert.equal(f.pin({runId:'different'}),undefined);
  assert.equal(f.pin({messages:[...f.messages,edit]}),undefined);
  assert.equal(f.pin({messages:[f.messages[0]]}),undefined);
  assert.equal(f.pin({messages:[f.messages[0],{...edit,afterIdentity:'a'.repeat(64)}]}),undefined);
});

test('B05 | no file probe for invalid, partial, unapproved or unverifiable inputs',async t => {
  const f = fixture(t);
  const m = await f.write();
  const sample = f.files[0];
  assert.equal(opens(t,f.path,() => {
    for(const path of ['', '.', '../report.txt', '/report.txt', './report.txt', 'a//file.txt',
      'a/../report.txt','a\\report.txt','.git/secret','name\n','x\0y'])
      assert.equal(f.pin({files:[{...sample,path}]}),undefined);
    assert.equal(f.pin({files:[]}),undefined);
    assert.equal(f.pin({files:[{...sample,snapshotAvailable:false}]}),undefined);
    assert.equal(f.pin({files:[{...sample,runId:undefined}]}),undefined);
    assert.equal(f.pin({files:[{...sample,version:undefined}]}),undefined);
    for(const fields of [{priorWorkspace:true},{running:true},{error:true},{outcome:'unknown'},
      {truncated:true},{tool:'read'},{callId:'unmatched'},{entryId:'different'},{after:'fake'},{hash:'0'.repeat(64)}])
      assert.equal(f.pin({messages:[{...m,...fields}]}),undefined);
    assert.equal(f.pin({db:undefined,authority:undefined,messages:[{...m,afterIdentity:undefined}]}),undefined);
    assert.equal(f.pin({authority:hash('new-grant')}),undefined);
    assert.equal(f.pin({authority:'invalid'}),undefined);
    assert.equal(f.pin({taskId:'another-task'}),undefined);
    f.db.exec("UPDATE pi_tool_effects SET state='unknown'");
    assert.equal(f.pin(),undefined);
  }),0);
});

test('B05 | the original staged parent, host receipt and target version remain mandatory',async t => {
  const f = fixture(t);
  const m = await f.write();
  const original = f.pin();
  assert.ok(original);
  // A prior host already had exact staged evidence. Never infer identity from only the content.
  assert.deepEqual(f.pin({messages:[{...m,afterIdentity:undefined}]}),original);
  const row=f.db.prepare('SELECT proof FROM pi_tool_effects').get()!;
  const staged=JSON.parse(String(row.proof));
  staged.parentIdentity='replaced-directory';
  f.db.prepare('UPDATE pi_tool_effects SET proof=?').run(JSON.stringify(staged));
  assert.equal(opens(t,f.path,() => assert.equal(f.pin(),undefined)),0);
  f.db.prepare("UPDATE pi_tool_effects SET proof=?,receipt='wrong'").run(row.proof);
  assert.equal(f.pin(),undefined);
});

test('B05 | a real integrated pair must match the original task, run, all paths and archive bytes',
  {skip:process.platform!=='darwin'},async t => {
    const f = fixture(t);
    const shell = await f.call('run_shell',{command:"printf 'first' > a.txt && printf 'second' > b.txt"});
    assert.equal(shell.projectChange?.status,'integrated');
    const [first,second] = f.archive(['a.txt','b.txt']);
    const pin = f.pin();
    assert.equal(pin?.count,2);
    const live = captureDeliveryVersion(f.workspace,['b.txt','a.txt']);
    for(const file of [first,second]){
      const expected = 'delivery-' + hash(JSON.stringify([
        {deliveryId:f.actor.taskId,version:1,requirement:'本轮项目写入'},f.actor,live.key,file.path,
      ]));
      assert.equal(file.version,expected);
      assert.equal(integratedArchiveVersion(f.actor,f.workspace,[...live.files].reverse(),file.path),expected);
    }
    assert.equal(opens(t,join(f.workspace,'a.txt'),() => {
      assert.equal(f.pin({files:[first]}),undefined);
      assert.equal(f.pin({files:[{...first,version:second.version},second]}),undefined);
      assert.equal(f.pin({taskId:'other-task'}),undefined);
      assert.equal(f.pin({runId:'other-run',files:[first,second].map(file=>({...file,runId:'other-run'}))}),undefined);
      assert.equal(f.pin({db:undefined}),undefined);
      assert.equal(f.pin({authority:hash('new-grant')}),undefined);
    }),0);
    assert.deepEqual(f.pin(),pin);
    f.db.prepare('UPDATE verified_delivery_files SET bytes=? WHERE version=?').run(Buffer.from('fake'),first.version);
    assert.equal(f.pin(),undefined);
    assert.equal(readFileSync(join(f.workspace,'a.txt'),'utf8'),'first');
  });

test('B05 | an archived spreadsheet preview cannot replace verification of the published binary',
  {skip:process.platform!=='darwin'},async t => {
    const f = fixture(t);
    const target = 'report.xlsx';
    copyFileSync(new URL('./fixtures/office-sample.xlsx',import.meta.url),join(f.workspace,'source.bin'));
    const shell = await f.call('run_shell',{command:'cp source.bin report.xlsx'});
    assert.equal(shell.projectChange?.status,'integrated');
    const [file] = f.archive([target]);
    const copy = readArchivedDelivery(f.db,f.actor.sessionId,file.version)!;
    const preview = await previewArchivedDelivery(copy);
    assert.ok(preview?.kind === 'xlsx');
    assert.equal(f.pin(),undefined);
    const check = await f.call('verify_deliverable',{path:target,expectedSha256:copy.sha256});
    assert.ok(f.pin());
    assert.equal(f.pin({messages:[check,shell]}),undefined);
    assert.deepEqual(reviewDeliveryVersion(f.workspace,f.files,f.messages,[target],f.db)?.problems,[]);
    await f.call('verify_deliverable',{path:target,expectedSha256:'0'.repeat(64)},true);
    assert.equal(f.pin(),undefined);
  });

test('B05 | re-granting the same permission and returning from takeover cannot revive the original claim',async t => {
  const f = fixture(t);
  await f.write();
  const first = f.authority(1);
  assert.ok(f.pin({authority:first}));
  f.session.permission = 'auto';
  f.session.effectEpoch = 1;
  f.session.permission = 'ask';
  f.session.effectEpoch = 2;
  assert.notEqual(first,f.authority(1));
  assert.equal(opens(t,f.path,() => {
    assert.equal(f.pin({authority:f.authority(1)}),undefined);
    f.session.takeover = true;
    assert.equal(f.pin({authority:f.authority(2)}),undefined);
    f.session.takeover = false;
    assert.equal(f.pin({authority:f.authority(3)}),undefined);
  }),0);
  assert.equal(readFileSync(f.path,'utf8'),contents);
});

test('B05 | a mid-batch mutation of an earlier result invalidates the combined checkpoint',async t => {
  const f = fixture(t);
  await f.write('a.txt','first');
  await f.write('b.txt','second');
  let checks = 0;
  assert.equal(f.pin({authorized:() => {
    if (++checks===4) writeFileSync(join(f.workspace,'a.txt'),'changed by user');
    return true;
  }}),undefined);
  assert.equal(readFileSync(join(f.workspace,'a.txt'),'utf8'),'changed by user');
});

test('B05 | PDF verification belongs to the exact current archive, not an earlier successful inspection',
  {skip:process.platform!=='darwin'},async t => {
    const f = fixture(t);
    const target = 'report.pdf';
    copyFileSync(new URL('./fixtures/pdf-two-page.pdf',import.meta.url),join(f.workspace,'source.bin'));
    const shell = await f.call('run_shell',{command:'cp source.bin report.pdf'});
    assert.equal(shell.projectChange?.status,'integrated');
    const [file] = f.archive([target]);
    const copy = readArchivedDelivery(f.db,f.actor.sessionId,file.version)!;
    assert.equal(f.pin(),undefined);
    const check = await f.call('verify_deliverable',{path:target,expectedSha256:copy.sha256,pdf:{pageCount:2}});
    assert.ok(f.pin());
    assert.equal(f.pin({messages:[check,shell]}),undefined);
    const path = join(f.workspace,target);
    copyFileSync(path,path+'.new');
    renameSync(path+'.new',path);
    assert.equal(opens(t,path,() => assert.equal(f.pin(),undefined)),0);
    assert.deepEqual(readFileSync(path),copy.bytes);
  });
