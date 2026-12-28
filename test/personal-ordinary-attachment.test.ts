import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './evolution-fixture';
import { DraftAttachmentStore } from '../src/pi/draft-attachments';
import { personalSendContext } from '../src/pi/renderer/personal-navigation';
import { matchMatterSupply } from '../src/pi/renderer/useMatterSupply';
import type { Task } from '../src/pi/shared';

// Simulate a late metadata write on an isolated regular file. No GUI,
// macOS permission changes, or special extended attributes are needed.
async function touchMetadata(path: string) {
  const before = lstatSync(path,{bigint:true});
  await delay(12);
  chmodSync(path,Number(before.mode & 0o777n));
  const after = lstatSync(path,{bigint:true});
  assert.notEqual(after.ctimeNs,before.ctimeNs);
  assert.deepEqual([after.dev,after.ino,after.mode,after.size,after.mtimeNs],
    [before.dev,before.ino,before.mode,before.size,before.mtimeNs]);
}

test('switching a supply candidate to an ordinary attachment preserves the selected bytes and never grants supply', async t => {
  const f = fixture(t);
  const task = await f.missing();
  const id = f.owner.id, path = join(f.base,'stock.csv');
  const content = 'item,weight\ntea,4\n';
  writeFileSync(path, content);
  const files = [path];
  let now=Date.now();
  const file=join(f.base,'picks.json');
  const registry = new DraftAttachmentStore(file,
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue), () => now);
  f.host.selectionCurrent = (sid,p) => registry.allows(sid,p);
  const token = f.host.draftMaterials.scope(f.owner,true);
  assert.equal(token, f.host.draftMaterials.scope(f.owner));
  // The previous registration order reproduces the rejection even though
  // the content, inode and modification time all remain unchanged.
  registry.remember(id,files);
  await touchMetadata(path);
  assert.equal(f.host.selectionCurrent(id,path),false);
  assert.throws(() => f.host.freezeAttachments(f.owner,files),/附件已变化或找不到/);
  assert.equal(readFileSync(path,'utf8'),content);
  registry.retain({});
  const pick=() => registry.rememberPanel(id,files,() => token === f.host.draftMaterials.scope(f.owner),
    file => f.host.materials.selectionDigest(file,f.host.root));
  pick();
  const entry = () => JSON.parse(readFileSync(file,'utf8')).entries[0];
  const registered = entry();
  assert.deepEqual(Object.keys(registered).sort(),['expiresAt','identity','path','scope','sid']);
  const selected = { [id]: files };
  assert.deepEqual(registry.verify(selected),selected);
  registry.retain(selected);
  const [pending] = f.pending();
  const ref = 'matter:' + task.matterId;
  const feed = { status:'ready' as const, count:1, decisions:[pending], reload:() => {} };
  assert.equal(matchMatterSupply(feed,files,ref,false)[0], pending);
  const scope = {assistantId:id, tasks:[{id:task.id, matterId:task.matterId} as Task]};
  const ordinary = personalSendContext(scope,id,ref);
  assert.equal(ordinary.supply, undefined);
  const text='请只告诉我有哪些列，保持任务等待。';
  f.host.saveDraft(id,{draft:text, editId:randomUUID(), revision:f.owner.draftRevision ?? 0});
  // The first sync, draft conversion and autosave happened before the delayed
  // ctime change. Mirror the signed client's 9.042s interval without sleeping.
  now += 9042;
  await touchMetadata(path);
  assert.notEqual(registered.identity.ctimeNs, String(lstatSync(path,{bigint:true}).ctimeNs));
  assert.ok(f.host.selectionCurrent(id,path)); // desktop admission
  assert.deepEqual(entry(),{...registered,identity:{...registered.identity,
    ctimeNs:String(lstatSync(path,{bigint:true}).ctimeNs)}});
  const request = f.user(text,{...ordinary,attachments:files}); // pre/post freeze checks
  assert.match(request.text,/item,weight/);
  assert.doesNotMatch(request.context!,/pendingSupply/);
  await assert.rejects(f.call('task_supply_files'));
  await assert.rejects(f.call('task_reply',{index:1,quote:text}));
  assert.equal(f.pending().length,1);
  assert.equal(task.runs.length,0);
  assert.equal(existsSync(join(f.workspace,'stock.csv')),false);
  registry.retain({});
  assert.equal(f.host.selectionCurrent(id,path),false);
  f.finish();
  pick();
  const authorized = personalSendContext(scope,id,ref,{matterId:task.matterId,decisionId:pending.id,token:pending.token});
  const next=f.user('请补件并继续原来的统计。',{...authorized,attachments:files});
  assert.match(next.context!,/pendingSupply/);
  registry.retain({});
  await f.call('task_supply_files');
  assert.equal(f.pending().length,0);
  assert.equal(task.runs.length,1);
  assert.equal(readFileSync(join(f.workspace,'stock.csv'),'utf8'),content);
});


test('a late metadata proof rejects substitution, permissions, parent changes and shifted session before reading', async t => {
  const f=fixture(t);
  const id=f.owner.id;
  const picks=new DraftAttachmentStore(join(f.base,'picks.json'),
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
  f.host.selectionCurrent=(sid,path) => picks.allows(sid,path);
  const token=f.host.draftMaterials.scope(f.owner,true);
  const stableDate = new Date('2024-02-02T06:00:00Z');
  function source(file:string,value='a,2\n') {
    writeFileSync(file,value,{mode:0o600});
    utimesSync(file,stableDate,stableDate);
  }
  for (const change of ['permissions','replaced','content','symlink','hardlink','mtime','size','parent','redirect-parent','session','scope']) {
    const folder=join(f.base,change), path=join(folder,'selected.csv');
    mkdirSync(folder);
    source(path);
    let live=true, reads=0;
    picks.rememberPanel(id,[path],() => live && token === f.host.draftMaterials.scope(f.owner),file => {
      reads++;
      return f.host.materials.selectionDigest(file,f.host.root);
    });
    assert.equal(picks.allows(id,path),true);
    await delay(12);
    switch(change) {
      case 'permissions': chmodSync(path,0o400); break;
      case 'replaced': source(path+'.new'); renameSync(path+'.new',path); break;
      case 'content': source(path,'a,3\n'); break; // same length, original mtime
      case 'size': source(path,'a,30\n'); break;
      case 'symlink': renameSync(path,path+'.src'); symlinkSync(path+'.src',path); break;
      case 'hardlink': linkSync(path,path+'.copy'); break;
      case 'mtime': utimesSync(path,stableDate,new Date(0)); break;
      case 'redirect-parent':
        renameSync(folder,folder+'.before');
        symlinkSync(folder+'.before',folder); // file identity unchanged, path no longer canonical
        break;
      case 'parent':
        renameSync(folder,folder+'.before');
        mkdirSync(folder);
        renameSync(join(folder+'.before','selected.csv'),path); // same selected inode in a new parent
        break;
      case 'session': live=false; await touchMetadata(path); break;
      case 'scope': f.host.draftMaterials.revoke(id); break;
    }
    assert.throws(() => f.host.freezeAttachments(f.owner,[path]),/附件已变化或找不到/,change);
    assert.equal(reads,change === 'content' ? 2 : 1,change);
    if (change === 'permissions') {
      chmodSync(path,0o600);
      assert.equal(picks.allows(id,path),false,'a failed check also consumes the proof');
    }
  }
});

test('only one fresh single-file panel pick may reconcile once, never a restored, bulk or removed grant', async t => {
  const f=fixture(t);
  const id=f.owner.id, path=join(f.base,'picked.csv'), other=join(f.base,'other.csv');
  const registry=join(f.base,'picks.json');
  const open=() => new DraftAttachmentStore(registry,
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
  const picks=open();
  const token=f.host.draftMaterials.scope(f.owner,true);
  const current=()=>token===f.host.draftMaterials.scope(f.owner);
  const digest=(file:string)=>f.host.materials.selectionDigest(file,f.host.root);
  writeFileSync(path,'x,3\n');
  writeFileSync(other,'y,4\n');
  picks.rememberPanel(id,[path,other],current,digest);
  await touchMetadata(path);
  assert.equal(picks.allows(id,path),false);
  assert.ok(picks.allows(id,other));
  picks.rememberPanel(id,[path],current,digest);
  const reloaded=open();
  await touchMetadata(path);
  assert.equal(reloaded.allows(id,path),false);
  assert.equal(picks.allows('another-session',path),false);
  assert.ok(picks.allows(id,path));
  assert.ok(open().allows(id,path));
  await touchMetadata(path);
  assert.equal(picks.allows(id,path),false);
  picks.rememberPanel(id,[path],current,digest);
  picks.retain({});
  await touchMetadata(path);
  assert.equal(picks.allows(id,path),false);
  const privateFile=join(f.base,'profile','hidden.csv');
  writeFileSync(privateFile,'example');
  assert.throws(()=>digest(privateFile),/应用数据/);
  const restricted=join(f.base,'.env');
  writeFileSync(restricted,'example');
  assert.throws(()=>digest(restricted));
});

test('a plain Personal attachment without any pending task survives a late stamp through all three guards', async t => {
  const f=fixture(t);
  const id=f.owner.id, path=join(f.base,'agenda.csv');
  writeFileSync(path,'day,room\nMonday,A\n');
  const picks=new DraftAttachmentStore(join(f.base,'picks.json'),
    (sid,issue)=>f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
  const token=f.host.draftMaterials.scope(f.owner,true);
  let reads=0, guards=0;
  picks.rememberPanel(id,[path],()=>token===f.host.draftMaterials.scope(f.owner),file=>{
    reads++;
    return f.host.materials.selectionDigest(file,f.host.root);
  });
  f.host.selectionCurrent=(sid,file)=>{
    guards++;
    return picks.allows(sid,file);
  };
  await touchMetadata(path);
  assert.ok(f.host.selectionCurrent(id,path));
  const sent=f.user('请只读出列名。',{attachments:[path]});
  assert.match(sent.text,/day,room/);
  assert.equal(guards,3);
  assert.equal(reads,2);
  assert.equal(f.records.size,0);
  assert.equal(f.pending().length,0);
  assert.doesNotMatch(sent.context!,/pendingSupply/);
});
