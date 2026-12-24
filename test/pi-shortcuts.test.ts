import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopPatch, desktopPrefs } from '../src/pi/preferences';
import {
  bindingLabel,
  eventBinding,
  matchShortcut,
  reservedBinding,
  shortcutActions,
  shortcutLabel,
} from '../src/pi/shortcuts';

function key(code: string, extra: Partial<KeyboardEvent> = {}) {
  const char = code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
  return {
    code,
    key: char,
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    repeat: false,
    defaultPrevented: false,
    ...extra,
  } as KeyboardEvent;
}

test('old desktop profiles inherit every existing shortcut and new management defaults', () => {
  const prefs = desktopPrefs({ desktop: { sendKey: 'modEnter' } });
  for (const { id, defaults } of shortcutActions) {
    for (const binding of defaults) {
      const code = binding.split('+').at(-1)!;
      const modifiers = { altKey: binding.includes('Alt+'), shiftKey: binding.includes('Shift+') };
      assert.equal(matchShortcut(key(code, modifiers), prefs), id);
      assert.equal(matchShortcut(key(code, { ...modifiers, ctrlKey: true, metaKey: false }), prefs), id);
      assert.equal(shortcutLabel(id, prefs), bindingLabel(defaults[0]!));
    }
  }
  assert.equal(shortcutLabel('assistant', prefs), '');
  assert.equal(matchShortcut(key('KeyR', { altKey: true, key: '®' }), prefs), 'rename');
  assert.equal(matchShortcut(key('KeyB', { altKey: true, key: '∫' }), prefs), 'rightPanel');
  assert.equal(matchShortcut(key('KeyC', { shiftKey: true, key: 'C' }), prefs), 'copyPath');
});
test('previous user assignments take precedence over newly added navigation defaults', () => {
  const desktop = desktopPatch({
    shortcuts: { assistant: ['Mod+KeyG', 'Mod+Shift+KeyP'], terminal: ['Mod+BracketLeft'] },
  });
  const prefs = desktopPrefs({ desktop });
  assert.equal(matchShortcut(key('KeyG'), prefs), 'assistant');
  assert.equal(matchShortcut(key('KeyP', { shiftKey: true }), prefs), 'assistant');
  assert.equal(matchShortcut(key('KeyK'), prefs), 'search');
  assert.equal(matchShortcut(key('BracketLeft'), prefs), 'terminal');
  assert.equal(shortcutLabel('back', prefs), '');
});

test('two bindings, clearing, disable, restore, and IME protection', () => {
  const shortcuts = { newTask: [], assistant: ['Mod+Shift+KeyL', 'Mod+Alt+KeyA'] };
  const patch = desktopPatch({ shortcuts });
  const prefs = desktopPrefs({ desktop: patch });
  assert.equal(matchShortcut(key('KeyN'), prefs), undefined);
  assert.equal(shortcutLabel('newTask', prefs), '');
  assert.equal(shortcutLabel('assistant', prefs), '⌘⇧L');
  assert.equal(matchShortcut(key('KeyL', { shiftKey: true }), prefs), 'assistant');
  assert.equal(matchShortcut(key('KeyA', { altKey: true, key: 'å' }), prefs), 'assistant');
  assert.equal(matchShortcut(key('KeyA', { altKey: true, key: 'Dead' }), prefs), 'assistant');
  for (const flags of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true }])
    assert.equal(matchShortcut(key('KeyN', flags), desktopPrefs()), undefined);
  assert.equal(matchShortcut(key('KeyN', { metaKey: false }), desktopPrefs()), undefined);
  const disabled = desktopPrefs({ desktop: { ...patch, shortcutsEnabled: false } });
  assert.equal(matchShortcut(key('KeyL', { shiftKey: true }), disabled), undefined);
  assert.equal(shortcutLabel('assistant', disabled), '');
  assert.equal(
    matchShortcut(key('KeyL', { shiftKey: true }), { ...disabled, shortcutsEnabled: true }),
    'assistant',
  );
  assert.equal(matchShortcut(key('KeyN'), desktopPrefs({ desktop: { shortcuts: {} } })), 'newTask');
});

test('desktop patch rejects unknown, malformed, duplicate, conflicting and reserved bindings', () => {
  for (const shortcuts of [
    { unknown: ['Mod+KeyL'] },
    { newTask: ['Mod+KeyL', 'Mod+KeyL'] },
    { newTask: ['Mod+KeyK'] },
    { newTask: ['Mod+Shift+KeyL', 'Mod+KeyU', 'Mod+KeyO'] },
    { newTask: ['KeyL'] },
    { newTask: ['Mod+N'] },
    { newTask: ['Mod+KeyQ'] },
    { newTask: ['Mod+KeyV'] },
    { newTask: ['Mod+Enter'] },
    { newTask: null },
    [],
    false,
  ])
    assert.throws(() => desktopPatch({ shortcuts }), /桌面偏好选项无效/);
  assert.deepEqual(desktopPatch({ shortcuts: { newTask: [], assistant: ['Mod+KeyN'] } }), {
    shortcuts: { newTask: [], assistant: ['Mod+KeyN'] },
  });
  assert.equal(eventBinding(key('KeyN', { key: 'Process' })), undefined);
  assert.equal(reservedBinding('Mod+KeyW'), true);
  assert.equal(reservedBinding('Mod+Shift+KeyC'), false);
});
