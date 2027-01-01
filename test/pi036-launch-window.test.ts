import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { BrowserWindow } from 'electron';
import { trackLaunchWindow } from '../src/pi/launch-window';

function coldWindow() {
  const delivered: boolean[] = [];
  let listening = false;
  const contents = Object.assign(new EventEmitter(), {
    ipc: new EventEmitter(), mainFrame: {},
    destroyed: false,
    isDestroyed() { return this.destroyed; },
    send(channel: string, value: boolean) {
      assert.equal(channel, 'pi:playLaunch');
      assert.equal(contents.destroyed, false);
      if (listening) delivered.push(value);
    },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents, visible: false, minimized: false, destroyed: false,
    isDestroyed() { return this.destroyed; },
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    show() { this.visible = true; win.emit('show'); },
    hide() { this.visible = false; win.emit('hide'); },
    minimize() { this.minimized = true; win.emit('minimize'); },
    restore() { this.minimized = false; win.emit('restore'); },
    ready() { listening = true; contents.emit('dom-ready'); },
  });
  trackLaunchWindow(win as unknown as BrowserWindow);
  const navigate = (isMainFrame = true, isSameDocument = false) =>
    contents.emit('did-start-navigation', { isMainFrame, isSameDocument });
  navigate();
  return { win, contents, delivered, navigate, listen: () => { listening = true; } };
}

test('DOM readiness and focus do not start a hidden launch, visibility changes pause and resume once', () => {
  const { win, delivered } = coldWindow();
  win.ready();
  win.emit('focus');
  win.restore();
  assert.deepEqual(delivered, []);
  win.show();
  win.show();
  win.emit('blur');
  win.emit('focus');
  assert.deepEqual(delivered, [true]);
  win.minimize();
  win.emit('show');
  win.hide();
  win.restore();
  assert.deepEqual(delivered, [true, false]);
  win.show();
  win.minimize();
  win.restore();
  win.restore();
  win.hide();
  win.hide();
  assert.deepEqual(delivered, [true, false, true, false, true, false]);
});

test('show is delivered immediately without waiting for DOM readiness', () => {
  const { win, listen, delivered } = coldWindow();
  listen();
  win.show();
  assert.deepEqual(delivered, [true]);
  win.hide();
  win.ready();
  assert.deepEqual(delivered, [true, false]);
});

test('DOM readiness recovers a missed early show only while still visible', () => {
  const early = coldWindow();
  early.win.show();
  early.win.ready();
  early.win.ready();
  assert.deepEqual(early.delivered, [true]);
  const hidden = coldWindow();
  hidden.win.show();
  hidden.win.minimize();
  hidden.win.ready();
  assert.deepEqual(hidden.delivered, []);
  hidden.win.restore();
  assert.deepEqual(hidden.delivered, [true]);
});

test('early completion is scoped to one window and cancels its pending DOM replay', () => {
  const first = coldWindow();
  const other = coldWindow();
  first.win.show();
  first.contents.ipc.emit('pi:launchFinished', { sender: first.contents, senderFrame: first.contents.mainFrame });
  first.win.ready();
  first.win.hide();
  first.win.show();
  other.win.ready();
  other.win.show();
  assert.deepEqual(first.delivered, []);
  assert.deepEqual(other.delivered, [true]);
});

test('late show events cannot send IPC during teardown before the destroyed event', () => {
  const { win, contents, delivered } = coldWindow();
  win.ready();
  contents.destroyed = true;
  win.show();
  assert.deepEqual(delivered, []);
  assert.deepEqual(win.eventNames(), []);
  assert.deepEqual(contents.eventNames(), []);
  assert.deepEqual(contents.ipc.eventNames(), []);
});

for (const reason of ['finish', 'reload', 'crash', 'destroy', 'close'] as const) {
  test(`launch listeners detach on ${reason} and never replay`, () => {
    const { win, contents, delivered, navigate } = coldWindow();
    win.ready();
    navigate(false);
    navigate(true, true);
    win.show();
    if (reason === 'finish') {
      contents.ipc.emit('pi:launchFinished', { sender: contents, senderFrame: {} });
      assert.equal(contents.ipc.listenerCount('pi:launchFinished'), 1);
      contents.ipc.emit('pi:launchFinished', { sender: contents, senderFrame: contents.mainFrame });
    }
    if (reason === 'reload') navigate();
    if (reason === 'crash') contents.emit('render-process-gone');
    if (reason === 'destroy') { contents.destroyed = true; contents.emit('destroyed'); }
    if (reason === 'close') { win.destroyed = true; win.emit('closed'); }
    assert.deepEqual(win.eventNames(), []);
    assert.deepEqual(contents.eventNames(), []);
    assert.deepEqual(contents.ipc.eventNames(), []);
    win.hide();
    win.ready();
    win.show();
    assert.deepEqual(delivered, [true]);
  });
}
