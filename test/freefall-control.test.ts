import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { nativeWindow } from '../src/pi/doro-native';
import { ComputerStopUnknown, stopComputerInput } from '../src/pi/computer-launch';
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { desktopIntent, freefallRevision, namedApplication, stopDesktopIntent } from '../src/pi/freefall';
import { desktopPlan, matchesDesktopStep } from '../src/pi/freefall-plan';
import { fixture } from './evolution-fixture';

const target = { pid: 611, window: 'original-window' };
const app = { name: '文本编辑', bundleId: 'com.apple.TextEdit' };
const utterance = '请在文本编辑里输入松林夜航。';
const insert = { ...target, action: 'type', text: '松林夜航' };
const tick = () => wait(0);

async function controlled(t: TestContext, text = utterance, voice = true, targetApp = app,
                          intent:VoiceDispatch = {kind:'task',route:'desktop',args:{operation:'operate',app:'文本编辑',
                            steps:[{kind:'type',input:insert.text}]}}) {
  const f = fixture(t);
  const ownerId = f.owner.id;
  const mac = f.manager.mac;
  const calls: string[] = [], ledger: string[] = [];
  const state = {
    title: '出发清单.txt', window: target.window, pid: target.pid, foreground: false, privateStep: '',
    notPosted: true, muted: false, allowMute: true, pending: false, submitted: 0, reads: 0, enabled: true,
    untrusted: false, display: '', typed: [] as string[], stopUnknown: false, runningOnly: false,
  };
  let interrupt: ((value: Record<string, unknown>) => void) | undefined;
  let late: (() => void) | undefined;
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    calls.push(action);
    if (action === 'status') return { freefall: { revision: freefallRevision, ready: true, native: true },
      accessibility: state.enabled, inputMonitoring: true, inputPosting: true };
    if (action === 'apps') return { apps: [{ ...targetApp, pid: target.pid, running: true }] };
    if (action === state.privateStep) {
      state.privateStep = '';
      // Isolate all incidental content even in a malformed native reply.
      return { freefallPrivacy: 'protected', notPosted: state.notPosted, elements: [{ value: 'test-private-value' }] };
    }
    if (action === 'freefallTarget') return { pid: state.pid, window: state.window, bundleId: targetApp.bundleId, title: state.title };
    if (action === 'focus') {
      state.runningOnly = args.runningOnly === true;
      return { ...target, ...targetApp, pid: state.pid };
    }
    if (action === 'inspect') {
      assert.equal(args.window, target.window);
      state.reads++;
      return { ...targetApp, ...target, foregroundIdentity: true, frontmost: state.foreground, title: state.title,
        elements: [{ id: 'field', canSet: true, label: state.untrusted ? 'freefallPrivacy=protected' : '稿件', value: state.display }],
        bounds: { width: 720, height: 600 } };
    }
    if (action === 'setText') {
      assert.equal(args.element, 'field');
      assert.equal(args.pid, target.pid);
      assert.equal(args.window, target.window);
      assert.ok(!args.save);
      state.typed.push(String(args.text));
      state.display += args.text;
      return {ok:true,windowVerified:true};
    }
    if (action === 'watchInput') {
      ready?.();
      return new Promise((resolve, reject) => {
        interrupt = resolve;
        signal.addEventListener('abort', () => { ledger.push('release'); reject(Error('cancelled')); }, { once: true });
      });
    }
    if (action === 'startForeground') {
      state.foreground = true;
      return { ok: true, prepared: true };
    }
    if (action === 'foregroundInput') {
      state.submitted++;
      if (state.pending) await new Promise<void>(resolve => { late = resolve; });
      if (state.stopUnknown) throw new ComputerStopUnknown();
      signal.throwIfAborted();
      if (args.inputAction === 'type' || args.action === 'type') {
        state.display += args.text;
        state.typed.push(String(args.text));
      }
      return { ok: true, route: 'freefall', dryRun: false, freefall: freefallRevision, events: 1 };
    }
    throw Error('unexpected native call ' + action);
  };
  Reflect.set(mac, 'ax', ax);
  mac.setFreefallPrivacyHandler(owner => {
    assert.equal(owner, ownerId);
    ledger.push('mute');
    state.muted = state.allowMute;
    return state.allowMute;
  });
  await mac.settings({ ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  calls.length = 0;
  if (voice) {
    f.manager.voiceInput({ ownerId, requestId: 'voice-' + randomUUID(), text: '【语音转写】' + text, reference: {}, closing: false, intent });
    f.consume(ownerId);
  } else f.user(text);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await f.call(name, args);
    assert.ok('result' in result);
    return result.result as Record<string, unknown>;
  };
  const activity = () => mac.freefall.activity(ownerId);
  const respond = (action: 'freefallAllow' | 'freefallStop' | 'freefallRecheck' | 'freefallDismiss', token = activity()?.token) =>
    mac.settings({ ownerId, action, token });
  const inspect = () => run('mac_inspect', { bundleId: targetApp.bundleId });
  const start = async () => {
    const promise = inspect();
    void promise.catch(() => {});
    await tick();
    const confirmation = activity();
    if (!confirmation) { await promise; assert.fail('no pending grant'); }
    assert.equal(confirmation.phase, 'confirm');
    assert.equal(confirmation.requestId, f.host.currentRequestId(ownerId));
    assert.equal(confirmation.entryId, f.host.currentUserEntryId(ownerId));
    assert.equal(confirmation.title, state.title);
    assert.equal(confirmation.voice, voice);
    assert.deepEqual(calls, ['status', 'apps', 'freefallTarget']);
    await respond('freefallAllow');
    await promise;
    assert.equal(activity()?.phase, 'active');
    await run('mac_input', { ...target, action: 'bringToFront' });
    await inspect();
    return confirmation;
  };
  return { ...f, ownerId, mac, calls, ledger, state, activity, respond, run, inspect, start,
    interrupt: (reply: Record<string, unknown> = { interrupted: true }) => interrupt!(reply),
    settle: () => late!() };
}

test('P01 the exact consumed phrase and the only permitted input are one host-bound preview', async t => {
  const f = await controlled(t);
  const ask = await f.start();
  assert.equal(ask.input, insert.text);
  assert.equal(ask.action, '输入一行');
  assert.ok(ask.expiresAt! <= Date.now() + 120000);
  await assert.rejects(f.respond('freefallAllow', ask.token));
  const reply = await f.run('mac_input', insert);
  assert.equal(reply.verified, false);
  const checked = await f.inspect();
  assert.equal((checked.elements as { value: string }[])[0].value, insert.text);
  await assert.rejects(f.run('mac_input', insert));
  assert.deepEqual(f.state.typed, [insert.text]);
});

test('P01 a subset of the quoted text, another verb, another target or hidden field cannot borrow approval', async t => {
  for (const data of [{ ...insert, text: '松林' }, { ...insert, text: '输入松林夜航' }, { ...insert, pid: 900 },
    { ...insert, window: 'other' }, { ...target, action: 'scroll', dy: 100, x: 30, y: 40 },
    { ...insert, freefallPrivacy: 'protected' }]) {
    const f = await controlled(t, '请在文本编辑里输入「松林夜航」。', false);
    await f.start();
    await assert.rejects(f.run('mac_input', data));
    assert.equal(f.state.submitted, 0);
    assert.equal(f.state.muted, false);
  }
});

test('P01 ordinary speech, local navigation, hypotheticals, quotes, questions and negations never ask for control', async t => {
  for (const text of ['怎么在文本编辑里加一行备忘？', '如果点击计算器会怎么样', '她说请在文本编辑输入这条内容。',
    '只有打开窗口才能输入', '“在文本编辑里输入日记”', '不是让你输入', '他让我打开文本编辑', '我刚刚打开了文本编辑',
    '不用操作电脑', '我来接手', '打开原表', '看看进度', '你能不能输入这个', '刚才的输入是什么', '你好'])
    assert.equal(desktopIntent(text), false, text);
  const f = await controlled(t, '怎么在文本编辑里输入备忘？', true, app, {kind:'query'});
  await assert.rejects(f.inspect());
  assert.deepEqual(f.calls, []);
  assert.equal(f.activity(), undefined);
  assert.throws(() => desktopPlan('请在文本编辑的甲.txt里输入笑脸。', app.name, '乙.txt'));
});

test('P01 scroll direction, frequency and target stay tied to the registered action', () => {
  const plan = desktopPlan('请在浏览器的周报里向下滚动一页。', '浏览器', '周报');
  assert.equal(plan.steps[0].action, '向下滚动一页');
  const action = { ...target, action: 'scroll', dy: 420, x: 22, y: 44 };
  assert.ok(matchesDesktopStep(plan, 0, 'mac_input', action, undefined, 600));
  for (const dy of [-400, 601, 0]) assert.ok(!matchesDesktopStep(plan, 0, 'mac_input', { ...action, dy }, undefined, 600));
  assert.ok(!matchesDesktopStep(plan, 1, 'mac_input', action, undefined, 600));
  assert.throws(() => desktopPlan('请在浏览器的周报里向下滚动一页。', '浏览器', '月报'));
});

test('P01 text intended for typing cannot name a different target application or window', async t => {
  const text = '请在备忘录中输入「文本编辑」。';
  assert.equal(namedApplication(text, app.bundleId, app.name), false);
  assert.equal(namedApplication('请在备忘录里输入文本编辑。', app.bundleId, app.name), false);
  assert.equal(namedApplication('请在文本编辑里输入「备忘录」。', app.bundleId, app.name), true);
  const f = await controlled(t, text, true, app, {kind:'task',route:'desktop',args:{operation:'operate',app:'备忘录',
    steps:[{kind:'type',input:'文本编辑'}]}});
  await assert.rejects(f.inspect());
  assert.equal(f.calls.includes('freefallTarget'), false);
  assert.equal(f.activity(), undefined);
  assert.throws(() => desktopPlan('请在浏览器的昨日回顾窗口中向上滚动一页。', '浏览器', '明日计划'));
});

test('P01 a changed application closes an existing grant before any lookup, including any later retry', async t => {
  const f = await controlled(t);
  await f.start();
  const before = f.calls.length;
  await assert.rejects(f.run('mac_inspect', { bundleId: 'com.apple.Safari' }));
  assert.equal(f.activity()?.phase, 'changed');
  await assert.rejects(f.inspect());
  assert.equal(f.calls.length, before);
});

test('P01 selecting the approved running app must not relaunch or change its process', async t => {
  for (const changed of [false, true]) {
    const f = await controlled(t);
    const selection = f.run('mac_focus', { bundleId: app.bundleId });
    await tick();
    assert.equal(f.activity()?.phase, 'confirm');
    if (changed) f.state.pid++;
    await f.respond('freefallAllow');
    if (changed) {
      await assert.rejects(selection);
      assert.equal(f.activity()?.phase, 'changed');
      assert.equal(f.state.reads, 0);
    } else {
      await selection;
      await f.inspect();
      assert.equal(f.state.reads, 1);
    }
    assert.equal(f.state.runningOnly, true);
    assert.equal(f.state.submitted, 0);
  }
});

test('P02 a final scoped takeover returns the keyboard and retains a receipt, no other session is stopped', async t => {
  const f = await controlled(t);
  assert.equal(f.mac.takeOverFreefall(f.ownerId, '我来接手'), false);
  const first = await f.start();
  for (const text of ['我来接', '我来接手吗？', '如果我来接手', '他说“我来接手”', '停止朗读', '结束通话', '我不来接手'])
    assert.equal(f.mac.takeOverFreefall(f.ownerId, text), false, text);
  assert.equal(f.mac.takeOverFreefall('other', '我来接手'), false);
  assert.equal(f.mac.takeOverFreefall(f.ownerId, '我来接手。'), true);
  assert.equal(f.activity()?.phase, 'stopped');
  assert.equal(f.activity()?.title, f.state.title);
  assert.notEqual(f.activity()?.token, first.token);
  assert.equal(f.mac.takeOverFreefall(f.ownerId, '我来接手'), false);
  assert.deepEqual(f.ledger, ['release']);
  assert.equal(f.state.muted, false);
  assert.equal(f.sent.length, 1);
  assert.ok(stopDesktopIntent('请停止电脑操作。'));
  await assert.rejects(f.run('mac_input', insert));
  assert.equal(f.state.submitted, 0);
  await f.respond('freefallDismiss');
  assert.equal(f.activity(), undefined);
});

test('P02 stop during pending input reports stopping before the late call drains and never replays', async t => {
  const f = await controlled(t);
  await f.start();
  f.state.pending = true;
  const work = f.run('mac_input', insert);
  await tick();
  await f.respond('freefallStop');
  assert.equal(f.activity()?.phase, 'stopping');
  f.settle();
  await assert.rejects(work);
  assert.equal(f.activity()?.phase, 'stopped');
  assert.equal(f.activity()?.uncertain, true);
  await assert.rejects(f.run('mac_input', insert));
  assert.equal(f.state.submitted, 1);
  assert.deepEqual(f.state.typed, []);
});

test('P02 takeover and explicit stop both close a pending card without fabricating an active operation', async t => {
  for (const phrase of ['我来接手', '停止电脑操作']) {
    const f = await controlled(t);
    const inspect = f.inspect();
    await tick();
    const token = f.activity()!.token;
    assert.equal(f.mac.takeOverFreefall(f.ownerId, phrase), true);
    await assert.rejects(inspect);
    await assert.rejects(f.respond('freefallAllow', token));
    await assert.rejects(f.inspect());
    assert.equal(f.activity(), undefined);
    assert.equal(f.state.reads, 0);
    assert.equal(f.state.submitted, 0);
  }
});

test('P02 a typed takeover is local and does not enqueue cancellation of any background task', async t => {
  const f = await controlled(t, utterance, false);
  await f.start();
  f.manager.input({ type: 'send', id: f.ownerId, personalChat: true, requestId: randomUUID(), text: '我来接手。' });
  assert.equal(f.activity()?.phase, 'stopped');
  assert.equal(f.sent.length, 1);
  assert.equal(f.state.submitted, 0);
});

test('P02 real-input watcher interruption closes only this capability and never auto-resumes', async t => {
  const f = await controlled(t);
  await f.start();
  f.interrupt();
  await tick();
  assert.equal(f.activity()?.phase, 'stopped');
  assert.equal(f.mac.freefall.view(f.ownerId), undefined);
  assert.equal(f.state.muted, false);
  assert.ok(!f.calls.includes('waitForIdle'));
});

test('P02 a signed helper must finish closing its input stream before a stop is acknowledged', async () => {
  const fixture = () => new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } }).resume();
  const peer = fixture();
  let settled = false;
  const result = stopComputerInput(peer).then(ok => { settled = true; return ok; });
  await tick();
  assert.equal(peer.writableEnded, true);
  assert.equal(settled, false);
  peer.push(null);
  assert.equal(await result, true);
  const unresponsive = fixture();
  assert.equal(await stopComputerInput(unresponsive, 10), false);
  unresponsive.destroy();
  const lost = fixture();
  const dropped = stopComputerInput(lost);
  lost.destroy();
  assert.equal(await dropped, false);
});

test('P02 an unconfirmed stop cannot show a stopped receipt or repeat the last action', async t => {
  const f = await controlled(t);
  await f.start();
  f.state.pending = f.state.stopUnknown = true;
  const work = f.run('mac_input', insert);
  await tick();
  await f.respond('freefallStop');
  assert.equal(f.activity()?.phase, 'stopping');
  f.settle();
  await assert.rejects(work, ComputerStopUnknown);
  assert.equal(f.activity()?.phase, 'changed');
  assert.equal(f.activity()?.uncertain, true);
  await assert.rejects(f.run('mac_input', insert));
  assert.equal(f.state.submitted, 1);
});

async function protectedStep(t: TestContext, notPosted = true, mute = true) {
  const f = await controlled(t);
  const grant = await f.start();
  f.state.notPosted = notPosted;
  f.state.allowMute = mute;
  f.state.privateStep = 'foregroundInput';
  const interrupted = f.run('mac_input', insert);
  void interrupted.catch(() => {});
  await tick();
  assert.equal(f.activity()?.phase, 'private');
  assert.equal(f.activity()?.muted, mute);
  assert.notEqual(f.activity()?.token, grant.token);
  assert.deepEqual(f.ledger, ['release', 'mute']);
  assert.equal(f.mac.freefall.view(f.ownerId), undefined);
  assert.doesNotMatch(JSON.stringify(f.activity()), /test-private-value/u);
  await assert.rejects(f.respond('freefallAllow', grant.token));
  await assert.rejects(f.run('mac_input', insert));
  assert.equal(f.state.submitted, 0);
  return { ...f, grant, interrupted };
}

test('P03 revoke and mute first, recheck only metadata, require a new explicit approval, and never replay input', async t => {
  const f = await protectedStep(t);
  const token = f.activity()!.token;
  const before = f.calls.length;
  await f.respond('freefallRecheck');
  assert.deepEqual(f.calls.slice(before), ['status', 'freefallTarget']);
  const another = f.activity()!;
  assert.equal(another.phase, 'confirm');
  assert.equal(another.rechecked, true);
  assert.equal(another.input, insert.text);
  assert.equal(another.expiresAt, f.grant.expiresAt);
  assert.notEqual(another.token, token);
  assert.notEqual(another.token, f.grant.token);
  await assert.rejects(f.respond('freefallAllow', token));
  await assert.rejects(f.respond('freefallRecheck', token));
  assert.equal(f.state.muted, true);
  await f.respond('freefallAllow');
  assert.equal((await f.interrupted).recheckRequired, true);
  assert.equal(f.calls.length, before + 2);
  assert.deepEqual(f.state.typed, []);
  assert.equal(f.state.muted, true);
  await f.inspect();
  await f.run('mac_input', { ...target, action: 'bringToFront' });
  await f.inspect();
  await f.run('mac_input', insert);
  assert.deepEqual(f.state.typed, [insert.text]);
  assert.equal(f.state.muted, true);
});

test('P03 an owner can end the private step without a recheck or automatic microphone activation', async t => {
  const f = await protectedStep(t);
  const before = f.calls.length;
  await f.respond('freefallDismiss');
  await assert.rejects(f.interrupted);
  assert.equal(f.activity(), undefined);
  assert.equal(f.calls.length, before);
  assert.equal(f.state.muted, true);
});

test('P03 a private step during first inspection cannot leak the native reply or grant new input by itself', async t => {
  const f = await controlled(t);
  const inspect = f.inspect();
  await tick();
  f.state.privateStep = 'inspect';
  const grant = f.activity()!;
  await f.respond('freefallAllow');
  await tick();
  assert.equal(f.activity()?.phase, 'private');
  assert.ok(!JSON.stringify(f.activity()).includes('test-private-value'));
  assert.equal(f.state.muted, true);
  await f.respond('freefallRecheck');
  assert.notEqual(f.activity()?.token, grant.token);
  await f.respond('freefallAllow');
  const result = await inspect;
  assert.equal(result.recheckRequired, true);
  assert.ok(!JSON.stringify(result).includes('test-private-value'));
  await assert.rejects(f.run('mac_input', insert));
  assert.equal(f.state.submitted, 0);
  assert.equal(f.state.reads, 0);
});

test('P03 a changed title, window, process or permission cannot renew the original grant', async t => {
  for (const change of [{ title: '另一份窗口' }, { window: 'different' }, { pid: 619 }, { enabled: false }]) {
    const f = await protectedStep(t);
    Object.assign(f.state, change);
    const before = f.calls.length;
    await f.respond('freefallRecheck');
    await assert.rejects(f.interrupted);
    assert.equal(f.activity()?.phase, 'changed');
    assert.ok(f.calls.slice(before).every(name => name === 'status' || name === 'freefallTarget'));
    assert.equal(f.state.muted, true);
    assert.deepEqual(f.state.typed, []);
    await assert.rejects(f.respond('freefallAllow'));
  }
});

test('P03 an uncertain dispatch or unconfirmed mute has no resume path', async t => {
  for (const [notPosted, mute] of [[false, true], [true, false]]) {
    const f = await protectedStep(t, notPosted, mute);
    assert.equal(f.activity()?.uncertain, true);
    await assert.rejects(f.respond('freefallRecheck'));
    await assert.rejects(f.interrupted);
    assert.deepEqual(f.state.typed, []);
  }
});

test('P03 a native observer can revoke while the model is idle, but a control label cannot trigger a privacy signal', async t => {
  const f = await controlled(t);
  f.state.untrusted = true;
  await f.start();
  assert.equal(f.state.muted, false);
  f.interrupt({ freefallPrivacy: 'protected' });
  await tick();
  assert.equal(f.state.muted, true);
  assert.equal(f.activity()?.phase, 'private');
  await f.respond('freefallDismiss');
});

test('P03 initial system permission loss never reaches window contents or starts a control grant', async t => {
  const f = await controlled(t);
  f.state.enabled = false;
  await assert.rejects(f.inspect());
  assert.equal(f.activity()?.phase, 'private');
  assert.equal(f.activity()?.muted, true);
  assert.equal(f.activity()?.uncertain, true);
  assert.deepEqual(f.calls, ['status']);
  await assert.rejects(f.respond('freefallRecheck'));
});

test('O06 · Notes append shows the exact action and draft, then permits one append to this window only', async t => {
  const draft = '明天带上相机。';
  const f = await controlled(t,'请在备忘录的出发清单里追加一句草稿「'+draft+'」。', false,
    {name:'备忘录',bundleId:'com.apple.Notes'});
  f.state.title='出发清单';
  f.state.display='原来的内容。';
  const inspect=f.inspect();
  void inspect.catch(()=>{});
  await tick();
  const grant=f.activity();
  if (!grant) {await inspect;assert.fail('no confirmation');}
  assert.equal(grant.phase,'confirm');
  assert.equal(grant.app,'备忘录');
  assert.equal(grant.title,f.state.title);
  assert.equal(grant.action,'追加原文');
  assert.equal(grant.input,draft);
  assert.ok(grant.expiresAt!<=Date.now()+120_000);
  assert.deepEqual(f.state.typed,[]);
  await f.respond('freefallAllow');
  await inspect;
  const command={...target,element:'field',text:draft,save:false};
  const reply=await f.run('mac_insert',command);
  assert.equal(reply.verified,true);
  assert.equal(f.state.display,'原来的内容。'+draft);
  assert.equal(f.mac.freefall.view(f.ownerId)?.reused,undefined);
  await assert.rejects(f.run('mac_insert',command));
  assert.deepEqual(f.state.typed,[draft]);
  assert.ok(!f.calls.includes('screenshot'));
});

test('O06 · words in the literal draft never change the authorized action', () => {
  const plan=desktopPlan('请在备忘录里输入「正文中包含追加二字」。','备忘录');
  assert.equal(plan.steps[0].kind,'type');
  assert.equal(plan.steps[0].input,'正文中包含追加二字');
  const append=desktopPlan('请在备忘录里追加一句「合成草稿」。','备忘录');
  assert.equal(matchesDesktopStep(append,0,'mac_insert',{text:'合成草稿',save:false}),true);
  assert.equal(matchesDesktopStep(append,0,'mac_insert',{text:'合成草稿',save:true}),false);
  assert.equal(matchesDesktopStep(append,0,'mac_insert',{text:'替换草稿'}),false);
  assert.equal(matchesDesktopStep(append,0,'mac_screenshot',{}),false);
});
