import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { DoroMac } from '../src/pi/doro-mac';
import { defaultMacPolicy, patchMacPolicy, restoreMacPolicy } from '../src/pi/doro-mac-policy';
import { validatePointer } from '../src/pi/computer-input';
import { splitWatchReply } from '../src/pi/computer-launch';
import type { nativeWindow } from '../src/pi/doro-native';

const target = { pid: 61, window: 'editor' };
const bundleId = 'com.apple.TextEdit';
const click = { ...target, action: 'click', x: 10, y: 12 };
const prepare = { ...target, action: 'bringToFront' };
type Value = Record<string, unknown>;

function deferred() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>(done => { resolve = done; });
  return { resolve, promise };
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const calls: { action: string; args: Value; signal: AbortSignal }[] = [];
  const watch = deferred();
  const idle = deferred();
  let notify: (() => void) | undefined;
  const mode = {
    window: target.window, frontmost: false, waitReady: false, deny: false, valid: true,
    foregroundIdentity: true,
    start: undefined as Value | undefined,
    startResults: [] as Value[],
    idleResults: [] as Promise<Value>[],
    background: { ok: true, route: 'virtual-event' } as Value,
    foreground: { ok: true, route: 'foreground' } as Value,
  };
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    calls.push({ action, args, signal });
    signal.throwIfAborted();
    const untilAbort = () => new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }));
    if (action === 'watchInput') {
      if (mode.deny) throw Error('请检查输入监控权限');
      notify = ready;
      if (!mode.waitReady) ready?.();
      return Promise.race([calls.filter(x => x.action === 'watchInput').length === 1 ?
        watch.promise : new Promise<Value>(() => {}), untilAbort()]);
    }
    if (action === 'waitForIdle') return Promise.race([mode.idleResults.shift() ?? idle.promise, untilAbort()]);
    if (action === 'inspect') return {
      pid: target.pid, window: mode.window, bundleId, elements: [],
      bounds: { width: 800, height: 400 }, frontmost: mode.frontmost,
      foregroundIdentity: mode.foregroundIdentity,
    };
    if (action === 'focus') return { bundleId, pid: target.pid };
    if (action === 'startForeground') {
      const next = mode.startResults.shift();
      if (next) return next;
      if (mode.start) return mode.start;
      mode.frontmost = true;
      return { ok: true, prepared: true };
    }
    if (action === 'input') return mode.background;
    if (action === 'foregroundInput') return mode.foreground;
    return { accessibility: true, inputMonitoring: true };
  };
  const mac = new DoroMac(db, { cancel() {} } as never, id => id === 'personal', Date.now, ax);
  t.after(() => { mac.cancel(); db.close(); });
  const settings = (action: 'read' | 'save' | 'halt' | 'shareDesktop', patch?: Value) =>
    mac.settings({ ownerId: 'personal', action, patch });
  const call = (name: string, args: Value = {}, delegated = false) =>
    mac.call('personal', delegated ? 'work' : 'turn', name, args,
      new AbortController().signal, () => mode.valid, delegated, { matterId: 'matter', taskId: 'task' }) as Promise<Value>;
  const select = () => call('mac_inspect', { bundleId });
  const enable = async () => {
    await settings('save', { control: 'interact', foreground: true });
    await select();
  };
  const begin = async () => { await enable(); return call('mac_input', prepare); };
  const actions = () => calls.map(x => x.action);
  return { mac, mode, settings, call, calls, select, begin, enable, watch, idle, ready: () => notify?.(), actions };
}

test('old background grants stay background only and downgrading forgets the foreground grant', () => {
  const old = { ...defaultMacPolicy(), control: 'interact' as const };
  assert.deepEqual(restoreMacPolicy(old), old);
  const on = patchMacPolicy(old, { foreground: true });
  assert.equal(restoreMacPolicy(on).foreground, true);
  assert.throws(() => patchMacPolicy(old, { foreground: 1 }));
  assert.throws(() => patchMacPolicy(defaultMacPolicy(), { foreground: true }));
  assert.deepEqual(patchMacPolicy(patchMacPolicy(on, { control: 'read' }), { control: 'interact' }), old);
  assert.deepEqual(patchMacPolicy(on, { foreground: false }), old);
});

test('transport waits for complete ready frame and keeps a coalesced interruption', () => {
  let n = 0;
  const ready = () => { n++; };
  const part = splitWatchReply('{"rea', ready);
  assert.equal(n, 0);
  assert.equal(splitWatchReply(part + 'dy":true}\n{"interrupted":true}\n', ready), '{"interrupted":true}\n');
  assert.equal(n, 1);
});

test('strict commands accept no model-supplied event marker or arbitrary hotkeys', () => {
  const size = { width: 100, height: 100 };
  for (const data of [{ ...prepare, marker: 4 }, { ...click, marker: 4 },
    { ...target, action: 'shortcut', key: 'cmd+q' }, { ...target, action: 'key', key: 'cmd+s' }])
    assert.throws(() => validatePointer(data, size));
  assert.equal(validatePointer({ ...target, action: 'shortcut', key: 'cmd+f' }, size).key, 'cmd+f');
});

test('ordinary requests stay in the background and uncertain delivery is never replayed', async t => {
  const h = fixture(t);
  await h.enable();
  assert.equal((await h.call('mac_input', click)).route, 'virtual-event');
  await h.select();
  h.mode.background = { ok: false };
  await assert.rejects(h.call('mac_input', click), /未确认/);
  assert.ok(!h.actions().includes('watchInput'));
});

test('no foreground without an explicit grant and selected app, even for shared Work', async t => {
  const h = fixture(t);
  await h.settings('save', { control: 'interact' });
  await h.select();
  await assert.rejects(h.call('mac_input', prepare), /授权/);
  await h.settings('save', { foreground: true });
  await h.call('mac_inspect');
  await assert.rejects(h.call('mac_input', prepare), /选择/);
  await h.settings('shareDesktop');
  await h.call('mac_inspect', { bundleId }, true);
  await assert.rejects(h.call('mac_input', prepare, true), /授权/);
  assert.ok(!h.actions().includes('watchInput'));
});

test('missing input monitoring never activates a target', async t => {
  const h = fixture(t);
  h.mode.deny = true;
  await assert.rejects(h.begin(), /输入监控/);
  assert.equal(h.actions().at(-1), 'watchInput');
});

test('switch only after monitoring starts, consume the old token and re-inspect before acting', async t => {
  const h = fixture(t);
  h.mode.waitReady = true;
  h.mode.background = { ok: false, requiresForeground: true };
  await h.enable();
  const result = h.call('mac_input', click);
  await tick();
  assert.equal(h.actions().at(-1), 'watchInput');
  h.ready();
  assert.equal((await result).inputSent, false);
  await assert.rejects(h.call('mac_input', click), /已变化/);
  assert.ok(!h.actions().includes('foregroundInput'));
});

test('a selected frontmost window goes through preparation, then a tagged foreground action', async t => {
  const h = fixture(t);
  h.mode.frontmost = true;
  await h.enable();
  assert.equal((await h.call('mac_input', click)).prepared, true);
  assert.equal((await h.select()).inputMode, 'foreground');
  assert.equal((await h.call('mac_input', click)).route, 'foreground');
  const listener = h.calls.find(c => c.action === 'watchInput')!;
  assert.ok(listener.args.marker);
  assert.equal(h.calls.at(-1)?.args.marker, listener.args.marker);
  h.mac.releaseRequest('turn');
  assert.ok(listener.signal.aborted);
  h.watch.resolve({ interrupted: true });
  await tick();
  assert.ok(!h.actions().includes('waitForIdle'));
});

test('human input during a model wait releases foreground only and allows shared background work', async t => {
  const h = fixture(t);
  await h.settings('save', { control: 'interact', foreground: true });
  await h.settings('shareDesktop');
  await h.select();
  await h.call('mac_input', prepare);
  h.watch.resolve({ interrupted: true });
  await tick();
  assert.equal(h.mac.paused('personal'), false);
  assert.equal(h.mac.shared('personal'), true);
  assert.equal((await h.settings('read')).foregroundState, 'waiting');
  const recovering = h.call('mac_inspect');
  await tick();
  assert.equal(h.actions().at(-1), 'waitForIdle');
  h.mode.frontmost = false;
  await h.call('mac_inspect', { bundleId }, true);
  assert.equal((await h.call('mac_input', click, true)).route, 'virtual-event');
  h.idle.resolve({ idle: true });
  assert.equal((await recovering).resumedAfterIdle, true);
  assert.deepEqual(h.actions().slice(-3), ['inspect', 'watchInput', 'startForeground']);
  assert.equal(h.calls.at(-1)?.args.afterIdle, true);
  assert.equal((await h.settings('read')).foregroundState, 'active');
  assert.equal(h.actions().filter(a => a === 'foregroundInput').length, 0);
});

test('action-local interruption wins over listener latency, and a changed window blocks resumption', async t => {
  const h = fixture(t);
  await h.begin();
  await h.select();
  h.mode.foreground = { interrupted: true };
  const task = h.call('mac_input', click);
  await tick();
  assert.equal(h.actions().at(-1), 'waitForIdle');
  h.mode.window = 'different-document';
  h.idle.resolve({ idle: true });
  await assert.rejects(task, /已变化/);
  assert.equal(h.actions().filter(a => a === 'startForeground').length, 1);
  assert.equal(h.actions().filter(a => a === 'foregroundInput').length, 1);
});

test('manual halt cancels pending idle recovery and prevents another activation', async t => {
  const h = fixture(t);
  await h.begin();
  h.watch.resolve({ interrupted: true });
  await tick();
  const result = assert.rejects(h.call('mac_inspect'), /cancelled|取消/);
  await tick();
  await h.settings('halt');
  h.idle.resolve({ idle: true });
  await result;
  assert.equal(h.mac.paused('personal'), true);
  assert.equal(h.actions().filter(a => a === 'startForeground').length, 1);
});

test('revocation during startup closes the watcher without activating a window', async t => {
  const h = fixture(t);
  h.mode.waitReady = true;
  const task = assert.rejects(h.begin(), /cancelled|取消/);
  await tick();
  await h.settings('save', { foreground: false });
  h.ready();
  await task;
  assert.equal(h.calls.find(c => c.action === 'watchInput')?.signal.aborted, true);
  assert.ok(!h.actions().includes('startForeground'));
});

test('an expired user request never resumes a previously selected window', async t => {
  const h = fixture(t);
  await h.begin();
  h.watch.resolve({ interrupted: true });
  await tick();
  const task = h.call('mac_inspect');
  await tick();
  h.mode.valid = false;
  h.idle.resolve({ idle: true });
  await assert.rejects(task, /停止/);
  assert.equal(h.actions().filter(a => a === 'startForeground').length, 1);
});

test('background session keeps its observed step even if the foreground is ready to resume', async t => {
  const h = fixture(t);
  await h.settings('save', { control: 'interact', foreground: true });
  await h.settings('shareDesktop');
  await h.select();
  await h.call('mac_input', prepare);
  h.watch.resolve({ interrupted: true });
  await tick();
  const recovery = h.call('mac_inspect');
  h.mode.frontmost = false;
  await h.call('mac_inspect', { bundleId }, true);
  h.idle.resolve({ idle: true });
  await tick();
  assert.equal(h.actions().filter(a => a === 'startForeground').length, 1);
  await h.call('mac_input', click, true);
  assert.equal((await recovery).resumedAfterIdle, true);
});

test('a locked desktop is recorded against the active request and cannot be rearmed by that turn', async t => {
  const h = fixture(t);
  await h.enable();
  h.mode.start = { foregroundBlocked: 'locked' };
  await assert.rejects(h.call('mac_input', prepare), /桌面已锁定/);
  const state = await h.settings('read');
  assert.equal(state.foregroundState, 'blocked');
  assert.equal(state.foregroundActivity?.issue, 'locked');
  assert.equal(state.foregroundActivity?.requestId, 'turn');
  assert.equal(state.foregroundActivity?.matterId, 'matter');
  assert.equal(state.foregroundActivity?.taskId, 'task');
  assert.deepEqual(h.mac.activities('personal', 'matter'), [state.foregroundActivity]);
  assert.deepEqual(h.mac.activities('other', 'matter'), []);
  h.mode.start = undefined;
  await h.select();
  await assert.rejects(h.call('mac_input', prepare), /桌面已锁定/);
  assert.equal(h.actions().filter(action => action === 'startForeground').length, 1);
  assert.ok(!h.actions().includes('foregroundInput'));
});

test('permission loss while the user owns the foreground prevents idle recovery or input replay', async t => {
  const h = fixture(t);
  await h.begin();
  h.watch.resolve({ interrupted: true });
  await tick();
  const recovery = assert.rejects(h.call('mac_inspect'), /系统权限|监控权限/);
  await tick();
  h.idle.resolve({ foregroundBlocked: 'permission' });
  await recovery;
  assert.equal((await h.settings('read')).foregroundActivity?.issue, 'permission');
  assert.equal(h.actions().filter(action => action === 'startForeground').length, 1);
  assert.ok(!h.actions().includes('foregroundInput'));
});

test('new activity at the idle boundary starts another full wait without replaying the old input', async t => {
  const h = fixture(t);
  await h.begin();
  h.watch.resolve({ interrupted: true });
  await tick();
  const secondIdle = deferred();
  h.mode.idleResults.push(Promise.resolve({ idle: true }), secondIdle.promise);
  h.mode.startResults.push({ interrupted: true });
  const recovery = h.call('mac_input', click);
  await tick();
  assert.equal((await h.settings('read')).foregroundState, 'waiting');
  assert.equal(h.actions().filter(action => action === 'waitForIdle').length, 2);
  assert.ok(!h.actions().includes('foregroundInput'));
  secondIdle.resolve({ idle: true });
  assert.equal((await recovery).resumedAfterIdle, true);
  assert.equal(h.calls.filter(call => call.action === 'startForeground' && call.args.afterIdle === true).length, 2);
  assert.ok(!h.actions().includes('foregroundInput'));
});

test('model wait observes a missing window identity and cannot apply a stale click', async t => {
  const h = fixture(t);
  await h.begin();
  await h.select();
  h.watch.resolve({ foregroundBlocked: 'changed' });
  await tick();
  assert.equal((await h.settings('read')).foregroundActivity?.issue, 'changed');
  await assert.rejects(h.call('mac_input', click), /窗口已变化/);
  assert.ok(!h.actions().includes('foregroundInput'));
});

test('an ambiguous window cannot acquire the foreground even with a valid application selection', async t => {
  const h = fixture(t);
  await h.enable();
  h.mode.foregroundIdentity = false;
  const observation = await h.select();
  assert.equal(observation.foregroundAvailable, undefined);
  await assert.rejects(h.call('mac_input', prepare), /唯一确认/);
  assert.ok(!h.actions().includes('watchInput'));
});

test('foreground state is stopped on restart and retains its own task association', async t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-foreground-restart-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'state.sqlite');
  const ax: typeof nativeWindow = async () => ({ accessibility: true, inputMonitoring: true });
  const open = (db: DatabaseSync) => new DoroMac(db, { cancel() {} } as never, id => id === 'personal', Date.now, ax);
  {
    using db = new DatabaseSync(file);
    open(db);
    db.prepare(`INSERT INTO mac_foreground_activity VALUES(?,?,?,?,?,?,NULL)`).run('personal', 'old-turn', 'matter', 'task', 'active', 1);
  }
  {
    using db = new DatabaseSync(file);
    const mac = open(db);
    const state = await mac.settings({ ownerId: 'personal', action: 'read' });
    assert.equal(state.foregroundState, 'blocked');
    assert.equal(state.foregroundActivity?.issue, 'restarted');
    assert.equal(state.foregroundActivity?.taskId, 'task');
  }
});

test('Mac settings read returns only the native preflight and accepted bridge identity', async () => {
  using db = new DatabaseSync(':memory:');
  const calls: string[] = [];
  const ax: typeof nativeWindow = async action => {
    calls.push(action);
    return {
      accessibility: false, inputMonitoring: false, inputPosting: false,
      screenCapture: false, virtualPointer: true, authenticatedBridge: { helperId: 'fixture.computer-use' },
    };
  };
  const mac = new DoroMac(db, { cancel() {} } as never, owner => owner === 'personal', Date.now, ax);
  const state = await mac.settings({ ownerId: 'personal', action: 'read' });
  assert.deepEqual(calls, ['status']);
  assert.deepEqual(state.authenticatedBridge, { helperId: 'fixture.computer-use' });
  assert.equal(state.inputPosting, false);
  assert.equal(state.accessibility, false);
  assert.equal(state.policy.control, 'off');
  await assert.rejects(mac.settings({ ownerId: 'other', action: 'read' }));
  assert.deepEqual(calls, ['status']);
});

test('native arbitration, shortcuts and idle thresholds without touching the desktop',
  { skip: process.platform !== 'darwin' }, () => {
    const temp = mkdtempSync(join(tmpdir(), 'friend-foreground-test-'));
    try {
      const binary = join(temp, 'test');
      execFileSync('/usr/bin/swiftc', [
        '-swift-version', '5', '-parse-as-library',
        'src/pi/native/Freefall/InputTap.swift', 'src/pi/native/Freefall/Keys.swift',
        'src/pi/native/Foreground.swift', 'test/pi-foreground.swift', '-o', binary,
      ]);
      assert.match(execFileSync(binary, { encoding: 'utf8' }), /checks passed/);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
