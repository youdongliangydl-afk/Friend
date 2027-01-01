import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture } from './evolution-fixture';
import { voiceFixture } from './voice-model-fixture';
import type { VoiceIntent } from '../src/pi/voice-intent';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FreefallControls } from '../src/pi/renderer/FreefallControls';
import { scopeSnapshot } from '../src/pi/renderer/product-workspace-mode';
import type { Snapshot } from '../src/pi/shared';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import { FreefallConsent, allowedDesktopAction, desktopIntent, freefallRevision, stopDesktopIntent } from '../src/pi/freefall';
import type { nativeWindow } from '../src/pi/doro-native';

const supported = process.platform === 'darwin';
let temp: string | undefined;
function native(input: Record<string, unknown>) {
  if (!temp) {
    temp = mkdtempSync(join(tmpdir(), 'friend-freefall-'));
    execFileSync('/usr/bin/swiftc', ['-swift-version', '5', '-parse-as-library',
      ...['Keys', 'Commands', 'Mapping', 'EventPlan', 'EventPoster', 'Drive'].map(s => 'src/pi/native/Freefall/' + s + '.swift'),
      'test/freefall-native.swift', '-o', join(temp, 'probe')], { timeout: 150000 });
  }
  return JSON.parse(execFileSync(join(temp, 'probe'), [], { input: JSON.stringify(input), encoding: 'utf8', timeout: 4000 }));
}
after(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });

test('pinned Freefall plans and builds tagged native events without desktop delivery', { skip: !supported }, () => {
  const result = native({ inputAction: 'click', x: 25, y: 35 });
  assert.equal(result.ready, true);
  assert.equal(result.revision, freefallRevision);
  assert.deepEqual(result.events, ['mouse_move', 'mouse_down', 'mouse_up']);
  assert.equal(result.display, '3');
  assert.equal(result.delivered, 3);
  assert.equal(native({ inputAction: 'doubleClick', x: 25, y: 35 }).display, '33');
  assert.equal(native({ inputAction: 'scroll', x: 5, y: 10, dy: 80 }).scroll, -2);
  assert.equal(native({ inputAction: 'drag', x: 1, y: 2, toX: 80, toY: 92 }).delivered, 11);
  const text = '剪纸展览，中文测试。' + '🪁'.repeat(8);
  assert.equal(native({ inputAction: 'type', text }).unicode, text);
  assert.equal(native({ inputAction: 'shortcut', key: 'cmd+f' }).delivered, 2);
  for (const command of [{ inputAction: 'click', x: 180, y: 2 }, { inputAction: 'type', text: 'x\ny' },
    { inputAction: 'key', key: 'return' }, { inputAction: 'shortcut', key: 'cmd+s' }, { inputAction: 'open' }])
    assert.deepEqual(native(command), { stopped: true, plannedBeforeStop: 0 });
  assert.deepEqual(native({ inputAction: 'click', x: 25, y: 35, interruptAt: 1 }), { stopped: true, plannedBeforeStop: 1 });
});

const user = '请在计算器中点击数字3。';
const bundleId = 'com.apple.calculator';
const target = { window: 'fixture-window', pid: 911 };
const click = { ...target, action: 'click', x: 25, y: 35 };

async function isolated(t: TestContext, options: { text?: string; voice?: boolean; disabled?: boolean; intent?: VoiceIntent } = {}) {
  const f = fixture(t);
  const ownerId = f.owner.id;
  const mac = f.manager.mac;
  const calls: string[] = [];
  let interrupt: (() => void) | undefined;
  const state = {
    display: '', window: target.window, dryRun: false, failure: false, granted: true, connected: true, active: false,
    label: '3', prepared: 0, posts: 0,
  };
  // No native app listing, real keyboard/mouse, microphone or visual data.
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    calls.push(action);
    signal.throwIfAborted();
    if (action === 'status') return { freefall: { revision: freefallRevision, ready: state.connected, native: true },
      accessibility: true, inputMonitoring: state.granted, inputPosting: true, screenCapture: false };
    if (action === 'apps') return { apps: [{ name: '计算器', bundleId, pid: target.pid, running: true }] };
    if (action === 'freefallTarget') return { ...target, bundleId, title: '普通计算器' };
    if (action === 'focus') return { pid: target.pid, bundleId, name: '计算器' };
    if (action === 'inspect') {
      assert.equal(args.singleWindow, true);
      assert.equal(args.window, target.window);
      return {
      pid: target.pid, window: state.window, bundleId, app: '计算器', title: '普通计算器', foregroundIdentity: true, frontmost: state.active,
      elements: [{ id: 'digit', label: state.label, x: 25, y: 35, canPress: true }, { id: 'display', value: state.display }],
      bounds: { width: 180, height: 240 },
    };
    }
    if (action === 'watchInput') {
      ready?.();
      return new Promise((resolve, reject) => {
        interrupt = () => resolve({ interrupted: true });
        signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true });
      });
    }
    if (action === 'startForeground') {
      state.active = true;
      state.prepared++;
      return { ok: true, prepared: true };
    }
    if (action === 'foregroundInput') {
      assert.equal(args.freefall, freefallRevision);
      assert.equal(args.bundleId, bundleId);
      assert.equal(args.window, target.window);
      assert.ok(Number(args.marker) > 0);
      assert.equal(args.control, 'digit');
      state.posts++;
      if (state.failure) throw Error('连接已断开，结果待核实。');
      if (state.dryRun) return { ok: true, dryRun: true, freefall: freefallRevision, route: 'freefall', events: 3 };
      const result = native({ ...args, inputAction: args.action });
      assert.equal(result.sink, 'isolated');
      state.display += result.display;
      // The transport under test is simulated. A separate case below makes
      // sure the production gate rejects a dry-run even when ok=true.
      return { ok: true, dryRun: false, freefall: result.revision, route: 'freefall', events: result.delivered };
    }
    throw Error('unexpected underlying API ' + action);
  };
  Reflect.set(mac, 'ax', ax);
  if (!options.disabled) await mac.settings({ ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  calls.length = 0;
  const text = options.text ?? user;
  let push: ((e: ContinuousAudioEvent) => void) | undefined;
  const model = voiceFixture(options.intent ?? {kind:'task', route:'desktop',
    args:{operation:'operate',app:'计算器',steps:[{kind:'click',input:'3'}]}});
  if (options.voice) {
    const service = new PersonalVoiceService({
      device: emit => {
        push = emit;
        return { start: async () => {}, resume: async () => {}, mute() {}, close() {}, finish: async () => {}, speak() {}, stopSpeaking() {} };
      },
      emit() {}, allowed: id => id === ownerId, startAllowed: () => true,
      interpret: model.interpret, actionTurn: async () => undefined,
      takeOver: owner => mac.takeOverFreefall(owner),
      endVoiceDesktop: (owner, requests, callId, stopOnly) => f.manager.endVoiceDesktop(owner, requests, callId, stopOnly),
      send(turn) { f.manager.voiceInput(turn); }, messages: () => [],
    }, 15);
    await service.command({ ownerId, token: randomUUID(), op: 'start' });
    t.after(() => service.close());
    push!({ type: 'speech' });
    push!({ type: 'partial', text });
    await wait(25);
    assert.equal(f.sent.length, 0);
    assert.equal(model.inputs.length, 0);
    assert.deepEqual(calls, []);
    push!({ type: 'final', id: 'voice-final', text });
    push!({ type: 'final', id: 'voice-final', text });
    await wait(45);
    assert.deepEqual(model.inputs.map(i => [i.ownerId, i.utterance]), [[ownerId, text]]);
    assert.equal(f.sent.length, 1);
    f.consume(ownerId);
  } else f.user(text);
  const run = async (name: string, args: Record<string, unknown>) => {
    const response = await f.call(name, args);
    assert.ok('result' in response);
    return response.result as Record<string, unknown>;
  };
  const activity = () => mac.freefall.view(ownerId);
  const start = async () => {
    const pending = run('mac_inspect', { bundleId });
    void pending.catch(() => {});
    await wait(0);
    const grant = activity();
    if (!grant) { await pending; assert.fail('No scoped request'); }
    assert.equal(grant.phase, 'confirm');
    assert.equal(grant.app, '计算器');
    assert.equal(grant.title, '普通计算器');
    assert.ok(!calls.includes('inspect'));
    await assert.rejects(mac.settings({ ownerId, action: 'freefallAllow', token: randomUUID() }));
    assert.equal(state.posts, 0);
    await mac.settings({ ownerId, action: 'freefallAllow', token: grant.token });
    await pending;
    assert.equal(activity()?.phase, 'active');
    const prepared = await run('mac_input', { ...target, action: 'bringToFront' });
    assert.equal(prepared.inputSent, false);
    assert.equal(state.prepared, 1);
    assert.equal(state.posts, 0);
    await run('mac_inspect', {});
    return grant.token;
  };
  return { ...f, ownerId, mac, run, start, calls, state, activity, push, model, interrupt: () => interrupt?.() };
}

for (const voice of [false, true]) test((voice ? 'final Chinese voice' : 'typed request') +
  ' goes through Personal, one scoped approval, native events and verified readback', { skip: !supported }, async t => {
  const f = await isolated(t, { voice });
  const token = await f.start();
  const result = await f.run('mac_input', click);
  assert.equal(result.verified, false);
  assert.equal(result.route, 'freefall');
  const readback = await f.run('mac_inspect', {});
  assert.equal((readback.elements as { value?: string }[])[1].value, '3');
  assert.equal(f.activity()?.token, token);
  assert.equal(f.state.posts, 1);
  assert.ok(!f.calls.includes('screenshot'));
  assert.ok(!f.calls.includes('input'));
  await f.mac.settings({ ownerId: f.ownerId, action: 'freefallStop', token });
  assert.equal(f.activity(), undefined);
  await assert.rejects(f.run('mac_inspect', { bundleId }));
  assert.equal(f.state.posts, 1);
});

test('ordinary questions, quotations, scope changes and internal navigation never confer a desktop grant', async t => {
  for (const text of ['你好', '打开原表', '第2页', '怎么看计算器？', '他说打开计算器点击3。', '引用“打开计算器”',
    '不要打开计算器。', '如果点击3会怎样', '只问进度', '打开计算器了吗', '好', '停止电脑操作', '打开这份简报'])
    assert.equal(desktopIntent(text), false, text);
  assert.equal(desktopIntent('在计算器点击“3”'), true);
  assert.equal(stopDesktopIntent('【语音转写】停止电脑操作。'), true);
  for (const text of ['暂停', '停一下', '停止朗读', '结束通话', '停止操作吗？', '他说停止操作。']) assert.equal(stopDesktopIntent(text), false);
  for (const text of ['请在支付页面点击付款', '点击并发送', '删除已选择的文件', '请输入密码', '请打开终端执行命令'])
    assert.throws(() => allowedDesktopAction(text, 'mac_input', click));
  for (const args of [{ action: 'type', text: 'from website' }, { action: 'key', key: 'return' },
    { action: 'shortcut', key: 'cmd+s' }])
    assert.throws(() => allowedDesktopAction('请用电脑在文本编辑输入一段内容', 'mac_input', args));
  const h = await isolated(t, { text: '他说明天在计算器中点击数字3。' });
  await assert.rejects(h.run('mac_inspect', { bundleId }));
  assert.equal(h.activity(), undefined);
  assert.deepEqual(h.calls, []);
});

// The same literal order is actionable only with a matching model tool and
// grounded arguments. Neither the words alone nor an invented key can act.
for (const [reason, intent] of [
  ['query', {kind:'query'}],
  ['missing operation', {kind:'task',route:'desktop'}],
  ['invented key', {kind:'task',route:'desktop',args:{operation:'operate',app:'计算器',steps:[{kind:'click',input:'8'}]}}],
] as const)
test('a literal desktop order cannot grant foreground access with ' + reason, async t => {
  const h = await isolated(t, {voice:true, text:user, intent});
  const read = h.run('mac_inspect', {bundleId});
  void read.catch(() => {});
  await wait(0);
  assert.equal(h.activity(), undefined);
  assert.deepEqual(h.calls, []);
  await assert.rejects(read);
  await assert.rejects(h.run('mac_input', click));
  assert.equal(h.activity(), undefined);
  assert.equal(h.state.posts, 0);
  assert.deepEqual(h.calls, []);
});

test('the access switch is off by default, availability and TCC probes never ask for permission or observe a window', async t => {
  const h = await isolated(t, { disabled: true });
  await assert.rejects(h.run('mac_inspect', { bundleId }));
  assert.deepEqual(h.calls, []);
  await h.mac.settings({ ownerId: h.ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  h.state.connected = false;
  await assert.rejects(h.run('mac_inspect', { bundleId }), /不可用|预演/);
  h.state.connected = true;
  h.state.granted = false;
  await assert.rejects(h.run('mac_inspect', { bundleId }), /权限/);
  assert.ok(h.calls.every(action => action === 'status'));
  assert.equal(h.activity(), undefined);
});

test('a stale, cancelled or wrong target grant cannot be revived by a tool, another owner or an ordinary reply', async t => {
  const h = await isolated(t);
  await assert.rejects(h.run('mac_inspect', { bundleId: 'com.apple.TextEdit' }), /点名目标/);
  const first = h.run('mac_inspect', { bundleId });
  await wait(0);
  const grant = h.activity()!;
  assert.equal(grant.phase, 'confirm');
  await assert.rejects(h.mac.settings({ ownerId: 'other', action: 'freefallAllow', token: grant.token }));
  await assert.rejects(h.run('mac_input', click));
  assert.equal(h.state.posts, 0);
  await h.mac.settings({ ownerId: h.ownerId, action: 'freefallStop', token: grant.token });
  await assert.rejects(first, /停止|过期/);
  await assert.rejects(h.mac.settings({ ownerId: h.ownerId, action: 'freefallAllow', token: grant.token }));
  await assert.rejects(h.run('mac_inspect', { bundleId }), /停止|过期/);
  assert.ok(!h.calls.includes('inspect'));
});

test('user input yields immediately without an automatic idle replay, and Work cannot acquire foreground', async t => {
  const h = await isolated(t);
  await h.start();
  await assert.rejects(h.mac.call(h.ownerId, 'delegated', 'mac_input', click, new AbortController().signal, () => true, true));
  h.interrupt();
  await wait(5);
  assert.equal(h.activity(), undefined);
  await assert.rejects(h.run('mac_input', click));
  assert.equal(h.state.posts, 0);
  assert.ok(!h.calls.includes('waitForIdle'));
});

for (const failure of ['window', 'permission', 'sensitive', 'wrong-button', 'dry-run', 'disconnect'] as const)
  test('no speculative input or replay on ' + failure, async t => {
    const h = await isolated(t);
    await h.start();
    if (failure === 'window') {
      h.state.window += '-changed';
      await assert.rejects(h.run('mac_inspect', {}));
    } else if (failure === 'permission') {
      await h.mac.settings({ ownerId: h.ownerId, action: 'save', patch: { foreground: false } });
      await assert.rejects(h.run('mac_inspect', { bundleId }), /停止/);
    } else if (failure === 'sensitive' || failure === 'wrong-button') {
      h.state.label = failure === 'sensitive' ? '确认付款' : '8';
      await h.run('mac_inspect', {});
    } else {
      h.state.dryRun = failure === 'dry-run';
      h.state.failure = failure === 'disconnect';
      await assert.rejects(h.run('mac_input', click), /预演|断开/);
    }
    await assert.rejects(h.run('mac_input', click));
    assert.equal(h.state.display, '');
    assert.equal(h.state.posts, ['dry-run', 'disconnect'].includes(failure) ? 1 : 0);
    assert.ok(!h.calls.includes('input'));
    assert.equal(h.activity(), undefined);
  });

test('the current user can cancel by speech without granting a new operation', async t => {
  const h = await isolated(t, { voice: true });
  await h.start();
  h.model.push({kind:'interrupt'},{kind:'takeover'});
  h.push!({ type: 'final', id: 'interrupt', text: '停止朗读。' });
  await wait(30);
  assert.equal(h.activity()?.phase, 'active');
  h.push!({ type: 'final', id: 'stop', text: '停止电脑操作。' });
  await wait(55);
  assert.deepEqual(h.model.inputs.map(i=>i.utterance),[user,'停止朗读。','停止电脑操作。']);
  assert.equal(h.sent.length,1);
  assert.equal(h.activity(), undefined);
  assert.equal(h.state.posts, 0);
});

test('capture is a separate privilege. Voice has no screenshot, mail or shell path', async t => {
  const h = await isolated(t, { voice: true });
  for (const action of ['mac_screenshot', 'mail_draft', 'mac_insert', 'run_shell'])
    await assert.rejects(h.run(action, target));
  assert.equal(h.calls.length, 0);
});

test('a single grant can cover sequential steps only with a fresh target inspection and within its lifetime', { skip: !supported }, async t => {
  const h = await isolated(t, { text: '请在计算器中点击数字3，再点击数字3。' });
  const token = await h.start();
  await h.run('mac_input', click);
  await h.run('mac_inspect', {});
  await h.run('mac_press', { ...target, element: 'digit' });
  const last = await h.run('mac_inspect', {});
  assert.equal((last.elements as { value?: string }[])[1].value, '33');
  assert.equal(h.activity()?.token, token);
  assert.equal(h.state.prepared, 1);
  assert.equal(h.state.posts, 2);
  h.finish();
  assert.equal(h.activity(), undefined);
});

test('an expired capability cannot authorize the same request or survive a cancellation in flight', async () => {
  let now = 1000;
  const consent = new FreefallConsent(() => now, () => {});
  const request = () => consent.authorize('user', 'turn', bundleId, 'Calculator', new AbortController().signal, () => true);
  const first = request();
  const token = consent.view('user')?.token;
  assert.ok(token);
  consent.answer('user', token, 'freefallAllow');
  const signal = await first;
  now += 120000;
  assert.equal(consent.view('user'), undefined);
  assert.throws(() => consent.answer('user', token, 'freefallAllow'));
  await assert.rejects(request(), /停止|过期/);
  assert.ok(signal.aborted);
  const aborted = new AbortController();
  const next = consent.authorize('user', 'other', bundleId, 'Calculator', aborted.signal, () => true);
  aborted.abort();
  await assert.rejects(next, /停止|过期/);
  assert.equal(consent.view('user'), undefined);
});


test('Personal consent identifies the local window and expiry. Work receives no control capability', () => {
  const activity = { token: 'opaque-test-token', app: '计算器', bundle: bundleId, title: '隔离窗口',
    action: '点击数字 3', expiresAt: Date.now() + 120_000, phase: 'confirm' as const };
  const html = renderToStaticMarkup(createElement(FreefallControls, { ownerId: 'p', activity }));
  assert.match(html, /仅允许本次/);
  assert.match(html, /隔离窗口/);
  assert.match(html, /点击数字 3/);
  const expired = renderToStaticMarkup(createElement(FreefallControls,
    { ownerId: 'p', activity: { ...activity, expiresAt: Date.now() - 1000 } }));
  assert.match(expired, /请求已到期/);
  assert.match(expired, /disabled/);
  assert.doesNotMatch(html, /opaque-test-token/);
  const active = renderToStaticMarkup(createElement(FreefallControls, { ownerId: 'p', activity: { ...activity, phase: 'active' } }));
  assert.match(active, /停止操作/);
  assert.doesNotMatch(active, /仅允许本次/);
  const snapshot = { freefallActivity: activity, assistantId: 'p', tasks: [], sessions: [], matters: [] } as unknown as Snapshot;
  assert.equal(scopeSnapshot(snapshot, 'work')?.freefallActivity, undefined);
  assert.equal(scopeSnapshot(snapshot, 'personal')?.freefallActivity, activity);
});

test('approval is invalidated if a different window becomes active between the local preview and inspection', async t => {
  const h = await isolated(t);
  const pending = h.run('mac_inspect', { bundleId });
  await wait(0);
  const activity = h.activity()!;
  assert.equal(activity.phase, 'confirm');
  h.state.window = 'other-window';
  await h.mac.settings({ ownerId: h.ownerId, action: 'freefallAllow', token: activity.token });
  await assert.rejects(pending, /变化/);
  assert.equal(h.state.posts, 0);
  assert.equal(h.activity(), undefined);
});
