import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wakeBinding, wakeConflict } from '../src/pi/shortcut-conflicts';
import { effectiveBindings, type ShortcutBindings } from '../src/pi/shortcuts';

test('Global wake recording names the conflicting Work action and honors remapped keys', () => {
  for (const accelerator of ['Command+K', 'cmd+k', 'Ctrl+K', 'CmdOrCtrl+K']) {
    assert.equal(wakeBinding(accelerator), 'Mod+KeyK');
    assert.match(wakeConflict(accelerator, {} ) ?? '', /Work 全局搜索/);
  }
  assert.match(wakeConflict('cmd+,', {}) ?? '', /打开设置/);
  assert.match(wakeConflict('shift+command+p', {}) ?? '', /Work 全局搜索/);
  assert.equal(wakeConflict('Alt+Space', {}), undefined);
  assert.equal(wakeConflict('Control+Command+K', {}), undefined);

  const bindings: ShortcutBindings = { search: ['Mod+Alt+KeyB'], rightPanel: [] };
  assert.equal(wakeConflict('Command+K', bindings), undefined);
  assert.match(wakeConflict('Option+Command+B', bindings) ?? '', /Work 全局搜索/);
  assert.deepEqual(effectiveBindings('search', bindings), ['Mod+Alt+KeyB']);
});

test('Recording refuses reserved or invalid combinations without mutating the previous binding', () => {
  const before: ShortcutBindings = { newTask: ['Mod+Digit2'] };
  assert.match(wakeConflict('Command+2', before) ?? '', /新建任务/);
  assert.match(wakeConflict('Command+Q', before) ?? '', /保留快捷键/);
  assert.throws(() => wakeConflict('Command+cmd+K', before), /快捷键组合/);
  assert.deepEqual(before, { newTask: ['Mod+Digit2'] });
});
