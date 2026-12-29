import { normalizeCompanionShortcut } from './companion-window-contract';
import { bindingLabel, effectiveBindings, reservedBinding, shortcutActions, type ShortcutBindings, type ShortcutId } from './shortcuts';

export const commonLabels: Partial<Record<ShortcutId, string>> = {
  search: 'Work 全局搜索',
  leftPanel: '展开或收起侧栏',
  find: '会话内查找',
  newTask: '新建会话',
};
export const commonIds = Object.keys(commonLabels) as ShortcutId[];

const acceleratorCodes: Record<string, string> = {
  ',': 'Comma', '.': 'Period', '/': 'Slash', '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote',
  '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
  Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown', Return: 'Enter',
};

// Electron accelerators and Work bindings use different spellings. Both Cmd and Ctrl
// trigger Work's Mod, while Option alone (the default wake shortcut) does not.
export function wakeBinding(accelerator: string) {
  const parts = normalizeCompanionShortcut(accelerator).split('+');
  const key = parts.pop()!;
  if (parts.includes('Command') === parts.includes('Control')) return;
  const code = /^[A-Z]$/.test(key) ? 'Key' + key : /^\d$/.test(key) ? 'Digit' + key : acceleratorCodes[key] ?? key;
  return 'Mod+' + (parts.includes('Alt') ? 'Alt+' : '') + (parts.includes('Shift') ? 'Shift+' : '') + code;
}

export function wakeConflict(accelerator: string, shortcuts: ShortcutBindings) {
  const binding = wakeBinding(accelerator);
  if (!binding) return;
  const action = shortcutActions.find(item => effectiveBindings(item.id, shortcuts).includes(binding));
  if (action) return bindingLabel(binding) + ' 已用于「' +
    (commonLabels[action.id] ?? action.label) + '」。请选择其他组合键。';
  if (reservedBinding(binding)) return bindingLabel(binding) + ' 是系统、文本编辑或输入保留快捷键，请使用其他组合。';
}
