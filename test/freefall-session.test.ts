import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { fixture } from './evolution-fixture';
import { FreefallConsent, freefallRevision } from '../src/pi/freefall';
import { desktopDraft } from '../src/pi/freefall-intent';
import { computerCapabilities } from '../src/pi/renderer/computer-capabilities';
import { desktopPlan } from '../src/pi/freefall-plan';
import type { nativeWindow } from '../src/pi/doro-native';
import { scopeProductSnapshot } from '../src/pi/renderer/product-workspace-mode';
import type { Snapshot } from '../src/pi/shared';

const phrase = '请在记事簿中输入「植物标本」。';
const next = '请在记事簿中输入「光照记录」。';
const app = { bundleId: 'dev.notes', name: '记事簿' };
const target = { pid: 728, window: 'sheet', title: '苗圃' };

test('a task permit needs an explicit click and a later admitted turn within the original deadline', async () => {
  let time = 123;
  let identity = 'profile-01';
  const c = new FreefallConsent(() => time, () => {}, () => identity);
  const start = (id: string, text = phrase, owner = 'p') => c.authorize(owner, id, app.bundleId, app.name,
    new AbortController().signal, () => true, target, { entryId: randomUUID(), voice: true, plan: desktopPlan(text, app.name) });
  const allow = (again: boolean) => c.answer('p', c.view('p')!.token, 'freefallAllow', again);
  const first = start('first');
  assert.equal(c.view('p')?.similarAction, '输入文字');
  assert.equal(c.session('p'), undefined);
  c.admit('p', 'old');
  allow(true);
  const original = await first;
  c.end('first');
  assert.equal(original.aborted, true);
  const grant = c.session('p')!;
  assert.deepEqual(grant.actions, ['输入文字']);
  assert.equal(c.session('other'), undefined);
  assert.doesNotMatch(JSON.stringify(grant), /植物标本|sheet|profile-01/);
  const old = start('old');
  assert.equal(c.view('p')?.phase, 'confirm');
  c.answer('p', c.view('p')!.token, 'freefallStop');
  await assert.rejects(old);
  assert.equal(c.session('p'), undefined);
  const fresh = start('fresh');
  allow(true);
  await fresh;
  const expires = c.view('p')!.expiresAt;
  assert.equal(expires, time + 120_000);
  c.end('fresh');
  time += 60_000;
  c.admit('p', 'later');
  const signal = await start('later', next);
  assert.ok(!signal.aborted && c.activity('p')?.reused);
  assert.equal(c.view('p')?.input, '光照记录');
  assert.equal(c.view('p')?.expiresAt, expires);
  assert.throws(() => c.begin('later', signal, 'mac_input', { action: 'type', text: '植物标本' }, undefined, 500, true));
  c.end('later');
  await assert.rejects(start('later'));
  c.admit('p', 'scroll');
  const scroll = start('scroll', '请在记事簿中向上滚动一页。');
  assert.equal(c.view('p')?.phase, 'confirm');
  allow(true);
  await scroll;
  c.end('scroll');
  assert.deepEqual(c.session('p')?.actions, ['输入文字', '滚动']);
  assert.throws(() => c.revoke('p', grant.token));
  time += 60_000;
  c.admit('p', 'expired');
  const expired = start('expired');
  assert.equal(c.view('p')?.phase, 'confirm');
  assert.equal(c.session('p'), undefined);
  allow(true);
  await expired;
  c.end('expired');
  c.admit('p','different');
  identity = 'profile-02';
  const different = start('different');
  assert.equal(c.view('p')?.phase, 'confirm');
  assert.equal(c.session('p'), undefined);
  allow(false);
  await different;
  c.end('different');
  assert.equal(c.session('p'), undefined);
});

async function machine(t: TestContext) {
  const f = fixture(t);
  const ownerId = f.owner.id;
  const mac = f.manager.mac;
  const changes: string[] = [];
  const state = { ...target, ...app, allowed: true, privacy: false, focused: false };
  const calls: string[] = [];
  let beforeTarget: (() => void | Promise<void>) | undefined;
  const sent: unknown[] = [];
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    calls.push(action);
    if (action === 'status') return { freefall: { revision: freefallRevision, ready: true, native: true },
      accessibility: state.allowed, inputMonitoring: true, inputPosting: true };
    if (action === 'apps') return { apps: [{ ...app, pid: state.pid, running: true }] };
    if (action === 'freefallTarget') await beforeTarget?.();
    if (action === 'freefallTarget') return state.privacy ? { freefallPrivacy: 'protected' } : state;
    if (action === 'focus') return { ...app, pid: state.pid };
    if (action === 'inspect') return { ...state, foregroundIdentity: true, frontmost: state.focused,
      elements: [], bounds: { width: 650, height: 420 } };
    if (action === 'watchInput') {
      ready?.();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('closed')), { once: true }));
    }
    if (action === 'startForeground') { state.focused = true; return { ok: true, prepared: true }; }
    if (action === 'foregroundInput') {
      sent.push(args.text);
      return { ok: true, route: 'freefall', dryRun: false, freefall: freefallRevision, events: 1 };
    }
    throw Error('unexpected helper action ' + action);
  };
  Reflect.set(mac, 'ax', ax);
  Reflect.set(mac, 'changed', (owner: string) => changes.push(owner));
  const action = (name: string, args: Record<string,unknown>) => f.call(name, args);
  const view = () => mac.freefall.activity(ownerId);
  const session = () => mac.freefall.session(ownerId);
  const start = async (text: string) => {
    f.user(text);
    const result = action('mac_inspect', { bundleId: app.bundleId });
    void result.catch(() => {});
    await new Promise(resolve => setImmediate(resolve));
    return { result };
  };
  const confirm = (allowSimilar: boolean) => mac.settings({ ownerId, action: 'freefallAllow', token: view()?.token, allowSimilar });
  const permission = { ownerId, action: 'save' as const, patch: { control: 'interact' as const, foreground: true } };
  await mac.settings(permission);
  const first = await start(phrase);
  assert.equal(view()?.phase, 'confirm');
  assert.equal(view()?.similarAction, '输入文字');
  assert.equal(calls.includes('inspect'), false);
  assert.equal(session(), undefined);
  await confirm(true);
  await first.result;
  f.finish();
  assert.ok(session());
  assert.equal(view(), undefined);
  calls.length = changes.length = 0;
  return { ...f, mac, ownerId, calls, sentText: sent, state, changes, view, session, start, action, confirm,
    beforeTarget: (callback: typeof beforeTarget) => { beforeTarget = callback; } };
}

test('a fresh actual owner entry revalidates the helper, application and window and runs only its own step', async t => {
  const f = await machine(t);
  const { result } = await f.start(next);
  await result;
  assert.deepEqual(f.calls, ['status', 'apps', 'freefallTarget', 'focus', 'inspect']);
  assert.equal(f.view()?.reused, true);
  await f.action('mac_input', { pid: target.pid, window: target.window, action: 'bringToFront' });
  await f.action('mac_inspect', { bundleId: app.bundleId });
  await f.action('mac_input', { pid: target.pid, window: target.window, action: 'type', text: '光照记录' });
  await f.action('mac_inspect', { bundleId: app.bundleId });
  assert.deepEqual(f.sentText, ['光照记录']);
  const token = f.session()!.token;
  await assert.rejects(f.mac.settings({ ownerId: 'another', action: 'freefallRevoke', token }));
  await f.mac.settings({ ownerId: f.ownerId, action: 'freefallRevoke', token });
  assert.equal(f.session(), undefined);
  assert.equal(f.view()?.phase, 'stopped');
  await assert.rejects(f.action('mac_inspect', { bundleId: app.bundleId }));
  assert.deepEqual(f.sentText, ['光照记录']);
});

test('the session never borrows a changed title, window, process, model or operation class', async t => {
  for (const change of ['window','title','pid','model','kind'] as const) {
    const f = await machine(t);
    if (change === 'window') f.state.window += '-other';
    if (change === 'title') f.state.title += '-other';
    if (change === 'pid') f.state.pid++;
    if (change === 'model') f.owner.model += '-other';
    const { result } = await f.start(change === 'kind' ? '在记事簿中向下滚动一页。' : next);
    assert.equal(f.view()?.phase, 'confirm', change);
    assert.equal(f.calls.includes('inspect'), false);
    if (change !== 'kind') assert.equal(f.session(), undefined);
    await f.mac.settings({ ownerId: f.ownerId, action: 'freefallStop', token: f.view()!.token });
    await assert.rejects(result);
    assert.deepEqual(f.sentText, []);
  }
});

test('takeover, revocation, privacy, lost OS permission, pause and shutdown clear future access', async t => {
  for (const change of ['revoke', 'takeover', 'private', 'permission', 'pause', 'quit'] as const) {
    const f = await machine(t);
    const ownerId = f.ownerId;
    if (change === 'revoke') await f.mac.settings({ ownerId, action: 'freefallRevoke', token: f.session()!.token });
    if (change === 'takeover') assert.ok(f.mac.takeOverFreefall(ownerId, '我来接手。'));
    if (change === 'pause') {
      const halted = await f.mac.settings({ ownerId, action: 'halt' });
      assert.ok(halted.paused && f.changes.includes(ownerId));
      const resumed = await f.mac.settings({ ownerId, action: 'save', patch: {} });
      assert.deepEqual(resumed.policy, halted.policy);
      assert.equal(resumed.paused, false);
    }
    if (change === 'private' || change === 'permission') {
      f.state.allowed = change !== 'permission';
      f.state.privacy = change === 'private';
      await assert.rejects((await f.start(next)).result);
      assert.equal(f.view()?.phase, 'private');
    }
    if (change === 'quit') f.mac.cancel();
    assert.equal(f.session(), undefined, change);
    assert.equal(f.calls.includes('inspect'), false);
    assert.deepEqual(f.sentText, []);
  }
});

test('Work and invalid Personal roots receive neither a pause flag nor session authority', () => {
  const snapshot = { assistantId:'p', sessions:[{ kind:'assistant', id:'p' }], tasks:[],
    computerPaused:true, freefallSession:{token:'current'} } as unknown as Snapshot;
  assert.equal(scopeProductSnapshot(snapshot, 'personal')?.computerPaused, true);
  for (const invalid of [scopeProductSnapshot(snapshot, 'work'), scopeProductSnapshot({...snapshot, sessions:[]}, 'personal')]) {
    assert.equal(invalid?.freefallSession, undefined);
    assert.equal(invalid?.computerPaused, undefined);
  }
});

test('a revocation during the native metadata check cannot activate a queued grant', async t => {
  const f = await machine(t);
  f.beforeTarget(async () => {
    await f.mac.settings({ ownerId:f.ownerId, token:f.session()!.token, action:'freefallRevoke' });
  });
  const { result } = await f.start(next);
  assert.equal(f.session(), undefined);
  assert.equal(f.calls.includes('inspect'), false);
  assert.equal(f.view()?.phase, 'confirm');
  await f.mac.settings({ ownerId: f.ownerId, action:'freefallStop', token:f.view()?.token });
  await assert.rejects(result);
});

test('a reused operation still requires a safe, matching instruction and a current title', async t => {
  const f = await machine(t);
  await assert.rejects((await f.start('请在记事簿里输入密码。')).result);
  assert.equal(f.session(), undefined);
  assert.equal(f.calls.includes('inspect'), false);
  const g = await machine(t);
  await (await g.start(next)).result;
  assert.equal(g.view()?.reused, true);
  g.state.title = '另一本资料';
  await assert.rejects(g.action('mac_inspect', { bundleId: app.bundleId }));
  assert.equal(g.session(), undefined);
  assert.deepEqual(g.sentText, []);
});

test('a checked permission cannot be forged for an unbound application or an expired confirmation', async () => {
  let now = 100;
  const c = new FreefallConsent(() => now, () => {}, () => 'profile');
  const wait = c.authorize('p', 'new', app.bundleId, app.name, new AbortController().signal, () => true,
    undefined, {entryId:'source',voice:false,plan:desktopPlan('打开记事簿',app.name)});
  const token = c.view('p')!.token;
  assert.equal(c.view('p')?.similarAction, undefined);
  assert.throws(()=>c.answer('p',token,'freefallAllow',true));
  now += 120000;
  assert.throws(()=>c.answer('p',token,'freefallAllow'));
  assert.equal(c.session('p'), undefined);
  c.end();
  await assert.rejects(wait);
});

test('the pause hint is limited to explicit desktop drafts and settings distinguish preferences from access', () => {
  for (const text of [phrase, '请打开日历', '在浏览器中向上滚动一页。', '使用鼠标点一下左侧窗口。'])
    assert.ok(desktopDraft(text),text);
  for (const text of ['如何输入文字？', '打开原表', '请读取项目材料，给出摘要', '「打开日历」', '别点击确认', '我来接手'])
    assert.equal(desktopDraft(text),false,text);
  const state = { paused:false, accessibility:true, inputPosting:false, freefallReady:true,
    screenCapture:false, inputMonitoring:true, policy:{ control:'off' as const, visual:false, mail:'off' as const } };
  const empty = computerCapabilities(state);
  assert.equal(empty.off,true);
  assert.equal(empty.ability,'窗口读取和控制不可用。');
  assert.match(empty.preferences,/均关闭/);
  const enabled = computerCapabilities({...state, policy:{ ...state.policy, control:'interact', foreground:true, visual:true }});
  assert.equal(enabled.off,false);
  assert.equal(enabled.missing,'键鼠控制未授权 · 录屏未授权');
  assert.equal(enabled.screenReady,false);
  const missing = computerCapabilities({...state, accessibility:false, inputMonitoring:false,
    freefallReady:false, policy:{...state.policy,control:'interact',foreground:true,visual:true}});
  assert.equal(missing.missing,'辅助功能未授权 · 电脑控制组件未就绪 · 键鼠控制未授权 · 输入监控未授权 · 录屏未授权');
  assert.equal(missing.ability,empty.ability);
  const permitted = computerCapabilities({...state,inputPosting:true,screenCapture:true,
    screenModel:{label:'本机样例',destination:'local',vision:true,granted:true,readable:true},
    policy:{...state.policy,control:'interact',foreground:true,visual:true,screenPerception:true}});
  assert.equal(permitted.missing,'');
  assert.equal(permitted.screenReady,true);
  assert.match(permitted.ability,/前台操作需在主对话确认范围.*明确要求后可共享目标窗口截图/);
  assert.match(enabled.ability,/不能代你使用前台键鼠/);
  assert.doesNotMatch(enabled.ability,/可共享/);
});
