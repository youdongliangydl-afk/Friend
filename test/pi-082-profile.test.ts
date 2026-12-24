import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { databaseFile, profileDirectory } from '../src/pi/profile-location';
import { restoreBrandPreferences } from '../src/pi/renderer/brand-storage';
import { configFromEnv } from '../src/pi/model-config';

test('Friend keeps older absolute paths, honors explicit isolated profiles, prefers an existing new profile', t => {
  const home=mkdtempSync(join(tmpdir(), 'friend-upgrade-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const prior=join(home,'Forest Pi');
  const current=join(home,'Friend');
  const db=join(prior,'forest-pi.sqlite');
  assert.equal(profileDirectory(home),current);
  mkdirSync(prior);
  mkdirSync(current);
  writeFileSync(db,'');
  assert.equal(profileDirectory(home),prior);
  assert.equal(databaseFile(prior),db);
  assert.equal(databaseFile(current),join(current,'friend-pi.sqlite'));
  assert.equal(profileDirectory(home,join(home,'isolated')),join(home,'isolated'));
  writeFileSync(databaseFile(current),'');
  assert.equal(profileDirectory(home),current);
});

test('brand upgrade retains drafts once, honors new selections and does not revive a deleted draft', () => {
  const m=new Map([['forest-pi-draft-pending','draft'],['forest-pi-session','old'],['friend-pi-session','new']]);
  const store={getItem:(k:string)=>m.get(k)??null,setItem:(k:string,v:string)=>void m.set(k,v)};
  restoreBrandPreferences(store);
  assert.equal(m.get('friend-pi-draft-pending'),'draft');
  assert.equal(m.get('friend-pi-session'),'new');
  m.delete('friend-pi-draft-pending');
  restoreBrandPreferences(store);
  assert.ok(!m.has('friend-pi-draft-pending'));
});

test('legacy connection is accepted as a unit and a new endpoint never inherits its key', () => {
  const old={FOREST_API_KEY:'test-only',FOREST_BASE_URL:'https://example.test/v1',FOREST_MODEL:'test'};
  assert.equal(configFromEnv(old)?.model,'test');
  assert.throws(()=>configFromEnv({...old,FRIEND_BASE_URL:'https://new.invalid/v1'}),/Incomplete/);
});
