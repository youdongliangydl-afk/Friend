import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixture } from './evolution-fixture';
import { freefallRevision } from '../src/pi/freefall';
import type { nativeWindow } from '../src/pi/doro-native';

// Finalized speech text enters the actual Personal admission and tool dispatch
// paths. Only this in-memory calculator receives clicks. No audio or OS calls.
async function calculator(t: TestContext) {
  const f = fixture(t);
  const ownerId = f.owner.id;
  const mac = f.manager.mac;
  const bundleId = 'com.apple.calculator';
  const target = { pid: 115, window: 'bound-A' };
  const info = { ...target, name: '计算器', bundleId, title: '合成计算器' };
  const state = { display: '0', keys: '', active: false };
  let left = 0, operator = '', fresh = false;
  const buttons = Array.from('0123456789×÷+=', (label, i) =>
    ({ label, id: 'n' + i, canPress: true, x: 10 + 20 * i, y: 50 }));
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    if (action === 'status') return { freefall: { revision: freefallRevision, ready: true, native: true },
      accessibility: true, inputPosting: true, inputMonitoring: true };
    if (action === 'apps') return { apps: [{ ...info, running: true }] };
    if (action === 'freefallTarget' || action === 'focus') return info;
    if (action === 'inspect') return { ...info, frontmost: state.active, foregroundIdentity: true,
      bounds: { width: 400, height: 300 }, elements: [...buttons, { id: 'display', value: state.display }] };
    if (action === 'watchInput') {
      ready?.();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('closed')), { once: true }));
    }
    if (action === 'startForeground') {
      state.active = true;
      return { ok: true, prepared: true };
    }
    if (action !== 'foregroundInput') throw Error('unexpected native call ' + action);
    assert.equal(args.window, target.window);
    const hit = buttons.find(item => item.id === args.control);
    assert.ok(hit);
    const key = hit.label;
    state.keys += key;
    if (/\d/.test(key)) {
      state.display = fresh || state.display === '0' ? key : state.display + key;
      fresh = false;
    } else if (key === '=') {
      const right = Number(state.display);
      state.display = String(operator === '×' ? left * right : operator === '÷' ? left / right : left + right);
      fresh = true;
    } else {
      left = Number(state.display);
      operator = key;
      fresh = true;
    }
    return { ok: true, route: 'freefall', dryRun: false, freefall: freefallRevision, events: 3 };
  };
  Reflect.set(mac, 'ax', ax);
  await mac.settings({ ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  const ask = async (text: string, calculation:Record<string,unknown>, expected: 'confirm' | 'reused' | 'decline') => {
    f.manager.voiceInput({ ownerId, requestId: 'voice-' + randomUUID(), text: '【语音转写】' + text,
      reference: {}, closing: false, intent:{kind:'task',route:'desktop',args:{operation:'calculate',
        ...(calculation.left === 'total' ? {followup:true} : {app:'计算器'}), calculation}} });
    f.consume(ownerId);
    const start = f.call('mac_inspect', { bundleId });
    void start.catch(() => {});
    await setImmediate();
    const view = mac.freefall.view(ownerId);
    if (!view) { await start; assert.fail('missing approval'); }
    if (expected === 'reused') assert.equal(view.reused, true);
    else {
      assert.equal(view.phase, 'confirm');
      if (expected === 'decline') {
        await mac.settings({ ownerId, action: 'freefallStop', token: view.token });
        await assert.rejects(start);
        return;
      }
      await mac.settings({ ownerId, action: 'freefallAllow', token: view.token, allowSimilar: true });
    }
    await start;
    const answer = await f.call('mac_calculate', target);
    assert.ok('result' in answer && (answer.result as { verified: boolean }).verified);
    f.finish();
    return view.expiresAt;
  };
  const deadline = await ask('用计算器算一下，84份物料，每份25元，一共多少钱？', {left:84, operator:'×',right:25,unit:'元'}, 'confirm');
  assert.ok(deadline);
  assert.equal(state.display, '2100');
  assert.equal(state.keys, '84×25=');
  return { ask, deadline, state, info, grant: () => mac.freefall.session(ownerId) };
}

test('the Personal split uses the same task deadline and checked amount. New work requires new approval', async t => {
  const { ask, deadline, state } = await calculator(t);
  assert.equal(await ask('那七组平摊呢？', {left:'total', operator:'÷',right:7,share:'组'}, 'reused'), deadline);
  assert.equal(state.display, '300');
  assert.equal(state.keys, '84×25=÷7=');
  await ask('用计算器算一下，17份物料，每份8元，一共多少钱？', {left:17,operator:'×',right:8,unit:'元'}, 'decline');
  assert.equal(state.keys, '84×25=÷7=');
});

for (const change of ['display', 'window'] as const) {
  test('a changed calculator ' + change + ' invalidates the task before any follow-up input', async t => {
    const { ask, state, info, grant } = await calculator(t);
    if (change === 'display') state.display = '200';
    else info.window = 'bound-B';
    await assert.rejects(ask('那七组平摊呢？', {left:'total', operator:'÷',right:7,share:'组'}, 'reused'), /窗口|显示值|读数/);
    assert.equal(state.keys, '84×25=');
    assert.equal(grant(), undefined);
  });
}
