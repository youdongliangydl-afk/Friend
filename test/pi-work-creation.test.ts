import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkProjects } from '../src/pi/work-projects';
import { candidateDirectory,workProfile } from '../src/pi/profile-location';
import { CreationFiles } from '../src/pi/draft-attachments';
function fixture() {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'friend-creation-')));
  const home=join(root,'home'); const data=join(root,'data'); mkdirSync(home);mkdirSync(data);
  return {home,data,close:()=>rmSync(root,{recursive:true,force:true})};
}
test('Work updates retain one profile, including a previous configured preview; other candidates stay isolated',t=>{
  const {home,close}=fixture();t.after(close);
  const first='Friend-Pi-work-preview-1230-1526';const second='Friend-Pi-work-preview-0101-1000';
  const stable=join(home,workProfile); const prior=join(home,'Friend-Pi-work-1230-1454');
  assert.equal(candidateDirectory(home,first),stable);assert.equal(candidateDirectory(home,second),stable);
  mkdirSync(join(prior,'pi-settings'),{recursive:true});writeFileSync(join(prior,'pi-settings','model-settings.json'),'{}');
  assert.equal(candidateDirectory(home,first),prior);assert.equal(candidateDirectory(home,second),prior);
  assert.equal(candidateDirectory(home,'Friend-Pi-qa'),join(home,'Friend-Pi-qa'));
  const isolated=join(home,'test',first);assert.equal(candidateDirectory(home,first,isolated),isolated);
  mkdirSync(stable);assert.equal(candidateDirectory(home,second),stable);
});
test('create independent projects without overwriting or accepting an arbitrary directory',t=>{
  const {home,data,close}=fixture();t.after(close); const store=new WorkProjects(data,home,realpathSync.native);
  for (const name of ['','..','a/b','a\\b','../../test','／tmp','a:b']) assert.throws(()=>store.create(name));
  const path=store.create('笔记');assert.equal(path,join(home,'Friend','Projects','笔记'));assert.throws(()=>store.create('笔记'));
  const other=join(home,'chosen');mkdirSync(other);assert.throws(()=>store.create('别名',other));store.pick(other);
  assert.equal(store.create('别名',other),other);
  const restored=new WorkProjects(data,home,realpathSync.native);assert.equal(restored.list().length,2);assert(restored.valid(other));
  renameSync(other,other+'-old');mkdirSync(other);assert(!restored.valid(other));
});
test('parent aliases cannot redirect default projects',t=>{
  const {home,data,close}=fixture();t.after(close);symlinkSync(data,join(home,'Friend'));
  assert.throws(()=>new WorkProjects(data,home,realpathSync.native).create('项目'));
});
test('unpicked and replaced draft files are rejected before the session is created',t=>{
  const {home,close}=fixture();t.after(close);const f=join(home,'example.txt');writeFileSync(f,'first');
  const picks=new CreationFiles();assert.throws(()=>picks.claim([f]));picks.pick([f]);
  renameSync(f,f+'.old');writeFileSync(f,'replacement');assert.throws(()=>picks.claim([f]));
});
