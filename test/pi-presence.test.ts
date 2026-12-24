import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { createAppPresence } from '../src/pi/app-presence';

test('presence follows power, task, tray and disposal lifecycle', () => {
  const monitor = new EventEmitter() as EventEmitter & { isOnBatteryPower: () => boolean };
  let battery = false;
  monitor.isOnBatteryPower = () => battery;
  const started: string[] = [];
  const stopped: number[] = [];
  let destroyed = 0;
  let menu: Electron.MenuItemConstructorOptions[] = [];
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu() {}
    destroy() {
      destroyed++;
    }
  }
  const runtime = {
    Tray,
    Menu: {
      buildFromTemplate: (items: Electron.MenuItemConstructorOptions[]) => {
        menu = items;
        return {};
      },
    },
    nativeImage: {
      createFromBitmap: (pixels: Buffer) => ({ isEmpty: () => !pixels.some(Boolean), setTemplateImage() {} }),
    },
    powerMonitor: monitor,
    powerSaveBlocker: {
      start: (type: string) => {
        started.push(type);
        return started.length;
      },
      stop: (id: number) => {
        stopped.push(id);
        return true;
      },
    },
  } as unknown as Parameters<typeof createAppPresence>[1];
  const actions = { show() {}, assistant() {}, settings() {}, quit() {} };
  const presence = createAppPresence(actions, runtime);
  const idle = { menuBar: false, keepAwake: true, running: 0, waiting: 2, scheduled: false };
  presence.update(idle);
  assert.equal(started.length, 0);
  presence.update({ ...idle, menuBar: true, running: 1 });
  assert.deepEqual(started, ['prevent-app-suspension']);
  assert.match(menu[0].label!, /运行中 1 · 待处理 2/);
  battery = true;
  monitor.emit('on-battery');
  assert.deepEqual(stopped, [1]);
  battery = false;
  monitor.emit('on-ac');
  monitor.emit('suspend');
  assert.deepEqual(stopped, [1, 2]);
  monitor.emit('resume');
  presence.update({ ...idle, scheduled: true });
  assert.equal(destroyed, 1);
  assert.equal(started.length, 3);
  presence.update(idle);
  assert.deepEqual(stopped, [1, 2, 3]);
  presence.update({ ...idle, scheduled: true });
  presence.dispose();
  presence.dispose();
  assert.deepEqual(stopped, [1, 2, 3, 4]);
  assert.equal(monitor.listenerCount('on-ac'), 0);
});
