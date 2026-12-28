import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
  const registry = new DraftAttachmentStore(join(f.base,'picks.json'),
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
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
  await registry.rememberPanel(id,files,() => token === f.host.draftMaterials.scope(f.owner),
    file => f.host.materials.selectionDigest(file,f.host.root),() => touchMetadata(path));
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
  assert.ok(f.host.selectionCurrent(id,path));
  const request = f.user(text,{...ordinary,attachments:files});
  assert.match(request.text,/item,weight/);
  assert.doesNotMatch(request.context!,/pendingSupply/);
  await assert.rejects(f.call('task_supply_files'));
  await assert.rejects(f.call('task_reply',{index:1,quote:text}));
  assert.equal(f.pending().length,1);
  assert.equal(task.runs.length,0);
  assert.equal(existsSync(join(f.workspace,'stock.csv')),false);
  registry.retain({});
  assert.equal(f.host.selectionCurrent(id,path),false);
});

test('registration rejects content changes, substitution, shifted scope and permission changes as a whole', async t => {
  const f=fixture(t);
  const id=f.owner.id, path=join(f.base,'selected.csv'), other=join(f.base,'second.csv');
  const picks=new DraftAttachmentStore(join(f.base,'picks.json'),
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
  const token=f.host.draftMaterials.scope(f.owner,true);
  const original='a,2\n';
  const stableDate = new Date('2024-02-02T06:00:00Z');
  function source(file:string,value=original) {
    writeFileSync(file,value,{mode:0o600});
    utimesSync(file,stableDate,stableDate);
  }
  source(other);
  for (const change of ['permissions','replaced','content','symlink','mtime','session','scope']) {
    source(path);
    let live=true, reads=0;
    const request=picks.rememberPanel(id,[other,path],
      () => live && token === f.host.draftMaterials.scope(f.owner),file => {
        if(file === path) reads++;
        return f.host.materials.selectionDigest(file,f.host.root);
      },async () => {
        await delay(12);
        switch(change) {
          case 'permissions': chmodSync(path,0o400); break;
          case 'replaced': source(path+'.new'); renameSync(path+'.new',path); break;
          case 'content': source(path,'a,3\n'); break; // same length, original mtime
          case 'symlink': unlinkSync(path); symlinkSync(other,path); break;
          case 'mtime': utimesSync(path,stableDate,new Date(0)); break;
          case 'session': live=false; break;
          case 'scope': f.host.draftMaterials.revoke(id); break;
        }
      });
    await assert.rejects(request,change);
    assert.equal(reads,change === 'content' ? 2 : 1,change);
    assert.deepEqual(picks.verify({[id]:[other,path]}),{},change);
    unlinkSync(path);
  }
});

test('the panel proof is not reusable after registration and cannot revive an invalidated attachment', async t => {
  const f=fixture(t);
  const id=f.owner.id, path=join(f.base,'picked.csv');
  const picks=new DraftAttachmentStore(join(f.base,'picks.json'),
    (sid,issue) => f.host.draftMaterials.scope(f.host.catalog.get(sid),issue));
  const token=f.host.draftMaterials.scope(f.owner,true);
  const current=()=>token===f.host.draftMaterials.scope(f.owner);
  writeFileSync(path,'x,3\n');
  await picks.rememberPanel(id,[path],current,file => f.host.materials.selectionDigest(file,f.host.root),async () => {});
  assert.ok(picks.allows(id,path));
  assert.equal(picks.allows('another-session',path),false);
  await touchMetadata(path);
  assert.equal(picks.allows(id,path),false);
  const privateFile=join(f.base,'profile','hidden.csv');
  writeFileSync(privateFile,'example');
  assert.throws(()=>f.host.materials.selectionDigest(privateFile,f.host.root),/应用数据/);
  const restricted=join(f.base,'.env');
  writeFileSync(restricted,'example');
  assert.throws(()=>f.host.materials.selectionDigest(restricted,f.host.root));
});
