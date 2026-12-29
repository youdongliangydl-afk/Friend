import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DoroMac } from '../src/pi/doro-mac';
import { defaultMacPolicy } from '../src/pi/doro-mac-policy';
import type { nativeWindow } from '../src/pi/doro-native';

const ownerId = 'personal';
const old = { control: 'interact', foreground: true, mail: 'read', visual: true };
const both = { screenPerception: true, allowSensitive: true };
const read = { ownerId, action: 'read' } as const;

test('Mac preferences survive SQLite reopening, without turning old grants or preflight results into new permissions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-mac-preferences-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.sqlite');
  const calls: string[] = [];
  let systemAccess = true;
  const ax: typeof nativeWindow = async action => {
    calls.push(action);
    return { accessibility: systemAccess, screenCapture: systemAccess };
  };
  const open = (db: DatabaseSync) =>
    new DoroMac(db, { cancel() {} } as never, id => id === ownerId, Date.now, ax);
  {
    using db = new DatabaseSync(file);
    db.exec('CREATE TABLE doro_mac(owner TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO doro_mac VALUES (?,?)').run(ownerId, JSON.stringify({
      policy: { ...old, calendar: true }, paused: true, sharedDesktop: false,
    }));
    const mac = open(db);
    assert.deepEqual((await mac.settings(read)).policy, old);
    await assert.rejects(mac.settings({ ownerId: 'other', action: 'save', patch: both }));
    const state = await mac.settings({ ownerId, action: 'save', patch: both });
    assert.equal(state.paused, true);
    assert.equal(state.sharedDesktop, false);
    assert.deepEqual(state.policy, { ...old, ...both });
  }
  {
    systemAccess = false;
    using db = new DatabaseSync(file);
    const mac = open(db);
    const state = await mac.settings(read);
    assert.deepEqual(state.policy, { ...old, ...both });
    assert.equal(state.screenCapture, false);
    assert.equal(state.accessibility, false);
    assert.equal(state.paused, true);
    assert.equal(state.freefallSession, undefined);
    await mac.settings({ ownerId, action: 'save', patch: { screenPerception: false } });
  }
  {
    systemAccess = true;
    using db = new DatabaseSync(file);
    const mac = open(db);
    const state = await mac.settings(read);
    assert.deepEqual(state.policy, { ...old, allowSensitive: true });
    assert.equal(state.screenCapture, true);
    const next = await mac.settings({ ownerId, action: 'save', patch: { allowSensitive: false } });
    assert.deepEqual(next.policy, old);
    assert.equal(next.paused, true);
  }
  {
    using db = new DatabaseSync(file);
    const mac = open(db);
    assert.deepEqual((await mac.settings(read)).policy, old);
  }
  assert.ok(calls.length > 0 && calls.every(action => action === 'status'));
});

test('corrupt grants fail closed per owner and a rejected settings patch leaves the prior choices intact', async () => {
  using db = new DatabaseSync(':memory:');
  const mac = new DoroMac(db, { cancel() {} } as never, () => true, Date.now, async () => ({}));
  await mac.settings({ ownerId, action: 'save', patch: both });
  db.prepare('INSERT INTO doro_mac VALUES (?,?)').run('other', JSON.stringify({
    policy: { ...old, screenPerception: true, allowSensitive: 'true' }, paused: false, sharedDesktop: true,
  }));
  const other = await mac.settings({ ...read, ownerId: 'other' });
  assert.deepEqual(other.policy, defaultMacPolicy());
  assert.equal(other.sharedDesktop, false);
  const patch = { control: 'interact', allowSensitive: false, screenPerception: 'false' };
  await assert.rejects(mac.settings({ ownerId, action: 'save', patch: patch as never }), /策略无效/);
  assert.deepEqual((await mac.settings(read)).policy, { ...defaultMacPolicy(), ...both });
});

test('a late system preflight cannot restore revoked preferences', async () => {
  using db = new DatabaseSync(':memory:');
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let probes = 0;
  const ax: typeof nativeWindow = async action => {
    assert.equal(action, 'status');
    if (++probes === 1) await waiting;
    return { screenCapture: true };
  };
  const mac = new DoroMac(db, { cancel() {} } as never, id => id === ownerId, Date.now, ax);
  const pending = mac.settings({ ownerId, action: 'save', patch: both });
  assert.equal(probes, 1);
  const revoked = await mac.settings({
    ownerId, action: 'save', patch: { screenPerception: false, allowSensitive: false },
  });
  release();
  assert.deepEqual(revoked.policy, defaultMacPolicy());
  assert.deepEqual((await pending).policy, defaultMacPolicy());
  assert.deepEqual((await mac.settings(read)).policy, defaultMacPolicy());
});
