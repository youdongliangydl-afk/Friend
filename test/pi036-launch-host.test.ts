import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { BrowserWindow } from 'electron';
import { trackLaunchWindow } from '../src/pi/launch-window';
import { attachNativeLaunch } from '../src/pi/native-launch';

const url = 'file:///friend/index.html';
const ready = { ready: true, hidden: false, rail: { left: 21, top: 67, width: 33, height: 33 } };
const waiting = { ready: false, hidden: false, rail: null };

function host(fault?: 'mount' | 'update', updateClock?: { elapsedMs: number; remainingMs: number }) {
  const ops: string[] = [], marks: string[] = [], ends: unknown[] = [], plays: boolean[] = [];
  const plans: { frames: number[][]; ready: boolean; dpr: number }[] = [];
  const handlers = new Map<string, (event: unknown) => boolean>();
  const ipc = Object.assign(new EventEmitter(), {
    handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers),
  });
  const wc = Object.assign(new EventEmitter(), {
    ipc, mainFrame: { url }, isDestroyed: () => false, getZoomFactor: () => 1.25,
    send(channel: string, value: unknown) {
      if (channel === 'pi:nativeLaunchEnded') ends.push(value);
      if (channel === 'pi:playLaunch' && typeof value === 'boolean') plays.push(value);
    },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc, isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    getContentSize: () => [1312, 880], getNativeWindowHandle: () => Buffer.alloc(8),
  });
  let playing = false;
  const window = win as unknown as BrowserWindow;
  const native = attachNativeLaunch(window, (op, plan) => {
    ops.push(op);
    if (op === fault) throw Error(op);
    if (op === 'ink') return JSON.stringify({ width: 73, left: 1.64, right: 72.29 });
    if (plan) plans.push(JSON.parse(plan));
    if (op === 'show' || op === 'pause') playing = op === 'show';
    if (op === 'status') return JSON.stringify({ ok: true, active: false,
      reason: plans.at(-1)?.ready ? 'complete' : 'timeout' });
    return JSON.stringify({ ok: true, active: true, playing, elapsedMs: 0,
      ...(op === 'update' ? updateClock : undefined) });
  }, url, false, () => 2, stage => marks.push(stage));
  trackLaunchWindow(window, native);
  const event = { sender: wc, senderFrame: wc.mainFrame };
  const state = (layout: unknown, from = event) => ipc.emit('pi:nativeLaunchState', from, layout);
  const attached = (from = event) => handlers.get('pi:nativeLaunch')?.(from);
  return { win, wc, event, attached, state, ops, marks, ends, plays, plans };
}

test('native playback needs a visible window and document, with no restart on repeated show or DOM replay', () => {
  const { win, wc, state, ops, ends, attached } = host();
  const navigate = () => wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  navigate();
  assert.equal(attached(), true);
  assert.deepEqual(ops, ['ink', 'mount']);
  win.emit('show');
  wc.emit('dom-ready');
  win.emit('show');
  state({ ...waiting, hidden: true });
  win.emit('minimize');
  win.emit('restore');
  state(waiting);
  win.emit('hide');
  win.emit('hide');
  navigate();
  win.emit('show');
  state(ready);
  assert.deepEqual(ops, ['ink', 'mount', 'show', 'update', 'pause', 'update', 'show', 'pause', 'dismiss']);
  assert.deepEqual(ends, [{ reason: 'navigation' }]);
  assert.equal(attached(), undefined);
});

test('only the trusted main frame can publish a valid rail in CSS pixels at 125% zoom', () => {
  const { win, wc, event, state, attached, plans, marks } = host();
  const other = host();
  for (const from of [{ ...event, sender: other.wc }, { ...event, senderFrame: { url } }]) {
    assert.equal(attached(from), false);
    state(ready, from);
    wc.ipc.emit('pi:launchFinished', from, 'reduced-motion');
    assert.equal(attached(), true);
  }
  wc.mainFrame.url += '?other';
  assert.equal(attached(), false);
  state(ready);
  wc.mainFrame.url = url;
  for (const patch of [{ left: 1030 }, { top: 690 }, { left: -1 }, { width: 0 }, { height: 81 }, { top: NaN }])
    state({ ...ready, rail: { ...ready.rail, ...patch } });
  state({ ...ready, ready: false });
  assert.equal(plans.length, 1);
  state(ready);
  state(waiting);
  assert.equal(plans.length, 2);
  assert.deepEqual(marks, ['native-mounted', 'native-ready']);
  assert.equal(plans[1].dpr, 2);
  const [, x, y, , side, tx, ty, scale] = plans[1].frames.at(-1)!;
  assert.deepEqual([x, y, side, tx, ty, scale], [37.5, 83.5, 33, 61, 83.5, 1].map(v => v * 1.25));
  win.emit('closed');
  other.win.emit('closed');
});

for (const [type, input] of [['keyDown', 'keydown'], ['mouseDown', 'pointerdown'], ['mouseWheel', 'wheel']]) {
  test('early ' + type + ' passes through and reports the same reason to late preload', () => {
    const { win, wc, attached, ops, ends } = host();
    const event = { preventDefault: () => assert.fail('input intercepted') };
    wc.emit('before-input-event', event, { type: 'keyUp' });
    wc.emit('before-mouse-event', event, { type: 'mouseMove' });
    wc.emit(type === 'keyDown' ? 'before-input-event' : 'before-mouse-event', event, { type });
    const reason = { reason: 'input', input };
    assert.deepEqual(ends, [reason]);
    assert.equal(attached(), true);
    assert.deepEqual(ends, [reason, reason]);
    win.emit('show');
    win.emit('resize');
    wc.ipc.emit('pi:launchFinished', { sender: wc, senderFrame: wc.mainFrame }, 'input', input);
    assert.deepEqual(ops, ['ink', 'mount', 'dismiss']);
    assert.equal(attached(), undefined);
  });
}

test('preload can end a mounted layer before show for reduced motion, error or text input', () => {
  for (const end of [{ reason: 'reduced-motion' }, { reason: 'error' }, { reason: 'input', input: 'paste' }]) {
    const { wc, win, event, attached, ends, ops } = host();
    wc.ipc.emit('pi:launchFinished', event, end.reason, end.input);
    win.emit('show');
    assert.equal(attached(), undefined);
    assert.deepEqual(ends, [end]);
    assert.deepEqual(ops, ['ink', 'mount', 'dismiss']);
  }
});

test('failed mount keeps web visibility signals, while a later player exception ends once with error', () => {
  const fallback = host('mount');
  assert.equal(fallback.attached(), false);
  fallback.win.emit('show');
  fallback.win.emit('hide');
  fallback.win.emit('closed');
  assert.deepEqual(fallback.plays, [true, false]);
  assert.deepEqual(fallback.marks, ['native-fallback']);
  assert.deepEqual(fallback.ends, []);
  const { win, state, ends, ops } = host('update');
  win.emit('show');
  state(ready);
  win.emit('move');
  win.emit('closed');
  assert.deepEqual(ends, [{ reason: 'error' }]);
  assert.deepEqual(ops, ['ink', 'mount', 'show', 'update', 'dismiss']);
});

for (const [reason, ms] of [['timeout', 5000], ['complete', 960]] as const) {
  test('native cleanup reports ' + reason + ' only after visible playback', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { win, state, ends, ops } = host();
    win.emit('show');
    if (reason === 'complete') state(ready);
    win.emit('hide');
    t.mock.timers.tick(6000);
    win.emit('show');
    t.mock.timers.tick(ms - 1);
    assert.ok(!ops.includes('status'));
    t.mock.timers.tick(1);
    win.emit('hide');
    win.emit('show');
    win.emit('closed');
    assert.deepEqual(ends, [{ reason }]);
    assert.deepEqual(ops.slice(-2), ['status', 'dismiss']);
  });
}

test('a rail arriving at 800 ms keeps the native 240 ms continuation and 64 ms handoff', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, state, ops, ends } = host(undefined, { elapsedMs: 800, remainingMs: 304 });
  win.emit('show');
  t.mock.timers.tick(800);
  state(ready);
  t.mock.timers.tick(303);
  assert.deepEqual(ops, ['ink', 'mount', 'show', 'update']);
  t.mock.timers.tick(1);
  assert.deepEqual(ends, [{ reason: 'complete' }]);
  assert.deepEqual(ops.slice(-2), ['status', 'dismiss']);
  win.emit('closed');
});
