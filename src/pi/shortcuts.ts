import type { DesktopPreferences } from './preferences';

export const shortcutActions = [
  {
    id: 'newTask',
    group: '任务与导航',
    label: '新建任务',
    hint: '开启一个新的独立任务。',
    defaults: ['Mod+KeyN'],
  },
  {
    id: 'search',
    group: '任务与导航',
    label: '全局搜索',
    hint: '搜索项目与会话、消息正文、设置、插件和命令。',
    defaults: ['Mod+KeyK', 'Mod+Shift+KeyP'],
  },
  {
    id: 'conversationSearch',
    group: '任务与导航',
    label: '搜索任务和会话',
    hint: '仅查看对话和相关消息。',
    defaults: ['Mod+KeyG'],
  },
  {
    id: 'project',
    group: '任务与导航',
    label: '打开项目文件夹',
    hint: '选择目录并开始新任务。',
    defaults: ['Mod+KeyO'],
  },
  {
    id: 'back',
    group: '任务与导航',
    label: '后退',
    hint: '返回上一次查看的会话。',
    defaults: ['Mod+BracketLeft'],
  },
  {
    id: 'forward',
    group: '任务与导航',
    label: '前进',
    hint: '前往历史中的下一条会话。',
    defaults: ['Mod+BracketRight'],
  },
  {
    id: 'previousTask',
    group: '任务与导航',
    label: '上一个任务',
    hint: '按最近活动顺序切换会话。',
    defaults: ['Mod+Shift+BracketLeft'],
  },
  {
    id: 'nextTask',
    group: '任务与导航',
    label: '下一个任务',
    hint: '按最近活动顺序切换会话。',
    defaults: ['Mod+Shift+BracketRight'],
  },
  {
    id: 'sideChat',
    group: '应用与工作台',
    label: '新建侧边对话',
    hint: '复制当前上下文，在工作台独立追问。',
    defaults: ['Mod+Alt+KeyS'],
  },
  { id: 'assistant', group: '任务与导航', label: '打开个人助理', hint: '切换至个人助理。', defaults: [] },
  {
    id: 'find',
    group: '任务与导航',
    label: '在当前会话中查找',
    hint: '查找当前对话的内容。',
    defaults: ['Mod+KeyF'],
  },
  {
    id: 'settings',
    group: '应用与工作台',
    label: '打开设置',
    hint: '打开全局设置页面。',
    defaults: ['Mod+Comma'],
  },
  {
    id: 'shortcuts',
    group: '应用与工作台',
    label: '打开快捷键设置',
    hint: '查看和修改应用内快捷键。',
    defaults: ['Mod+Slash'],
  },
  {
    id: 'leftPanel',
    group: '应用与工作台',
    label: '切换左侧栏',
    hint: '展开或收起左侧任务列表。',
    defaults: ['Mod+KeyB'],
  },
  {
    id: 'rightPanel',
    group: '应用与工作台',
    label: '切换右侧栏',
    hint: '展开或收起右侧工作台。',
    defaults: ['Mod+Alt+KeyB'],
  },
  {
    id: 'openFile',
    group: '应用与工作台',
    label: '打开文件',
    hint: '打开当前任务的文件工作台。',
    defaults: ['Mod+KeyP'],
  },
  {
    id: 'browser',
    group: '应用与工作台',
    label: '打开网页',
    hint: '打开当前任务的浏览器。',
    defaults: ['Mod+KeyT'],
  },
  {
    id: 'terminal',
    group: '应用与工作台',
    label: '打开终端',
    hint: '展开或收起当前任务的终端。',
    defaults: ['Mod+KeyJ'],
  },
  {
    id: 'pin',
    group: '管理当前任务',
    label: '置顶或取消置顶',
    hint: '切换当前任务的置顶状态。',
    defaults: ['Mod+Alt+KeyP'],
  },
  {
    id: 'rename',
    group: '管理当前任务',
    label: '重命名会话',
    hint: '编辑当前任务的名称。',
    defaults: ['Mod+Alt+KeyR'],
  },
  {
    id: 'archive',
    group: '管理当前任务',
    label: '归档任务',
    hint: '归档或恢复当前独立会话。',
    defaults: ['Mod+Shift+KeyA'],
  },
  {
    id: 'copyId',
    group: '管理当前任务',
    label: '复制会话链接',
    hint: '粘贴到输入框，按原访问权限引用完整会话。',
    defaults: ['Mod+Alt+KeyC'],
  },
  {
    id: 'copyPath',
    group: '管理当前任务',
    label: '复制工作目录',
    hint: '复制当前任务的工作目录路径。',
    defaults: ['Mod+Shift+KeyC'],
  },
] as const;

export type ShortcutId = (typeof shortcutActions)[number]['id'];
export type ShortcutBindings = Partial<Record<ShortcutId, string[]>>;
export const maxShortcutBindings = 2;

const codeLabels = {
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Delete',
  Delete: '⌦',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Esc',
} as const;

const validCode = (code: string) =>
  /^Key[A-Z]$|^Digit[0-9]$|^F(?:[1-9]|1[0-2])$/.test(code) || Object.hasOwn(codeLabels, code);
const validBinding = (binding: unknown): binding is string =>
  typeof binding === 'string' &&
  /^Mod\+(?:Alt\+)?(?:Shift\+)?\w+$/.test(binding) &&
  validCode(binding.split('+').at(-1)!);

// Command and Control have both acted as the primary modifier in Friend.
export function eventBinding(event: KeyboardEvent): string | undefined {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.key === 'Process' ||
    (event.key === 'Dead' && !event.altKey)
  )
    return;
  if ((!event.metaKey && !event.ctrlKey) || (event.metaKey && event.ctrlKey)) return;
  let code = event.code;
  if (!validCode(code)) {
    if (/^[a-z]$/i.test(event.key)) code = 'Key' + event.key.toUpperCase();
    else if (/^\d$/.test(event.key)) code = 'Digit' + event.key;
    else if (validCode(event.key)) code = event.key;
    else code = Object.entries(codeLabels).find(([, label]) => label === event.key)?.[0] ?? '';
  }
  if (code === 'NumpadEnter') code = 'Enter';
  if (!validCode(code)) return;
  return `Mod+${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${code}`;
}

export function bindingLabel(binding: string): string {
  return binding
    .split('+')
    .map((part) => {
      if (part === 'Mod') return '⌘';
      if (part === 'Alt') return '⌥';
      if (part === 'Shift') return '⇧';
      if (/^Key[A-Z]$|^Digit[0-9]$/.test(part)) return part.at(-1);
      return codeLabels[part as keyof typeof codeLabels] ?? part;
    })
    .join('');
}

const systemReserved = new Set([
  'Mod+KeyQ',
  'Mod+KeyW',
  'Mod+KeyH',
  'Mod+KeyM',
  'Mod+Alt+KeyH',
  'Mod+Alt+KeyM',
  'Mod+Shift+KeyW',
  'Mod+Alt+KeyW',
  'Mod+Alt+Escape',
  'Mod+Shift+Digit3',
  'Mod+Shift+Digit4',
  'Mod+Shift+Digit5',
  'Mod+Shift+Digit6',
  'Mod+Space',
  'Mod+Alt+Space',
  'Mod+Tab',
  'Mod+Shift+Tab',
  'Mod+Backquote',
  'Mod+Shift+Backquote',
  'Mod+Alt+KeyD',
  'Mod+Shift+KeyQ',
  'Mod+Alt+Shift+KeyQ',
  'Mod+Alt+KeyI',
  'Mod+Alt+KeyJ',
  'Mod+Alt+KeyU',
  'Mod+KeyR',
  'Mod+Shift+KeyR',
  'Mod+KeyA',
  'Mod+KeyC',
  'Mod+KeyV',
  'Mod+KeyX',
  'Mod+KeyZ',
  'Mod+Shift+KeyZ',
  'Mod+Alt+Shift+KeyV',
  'Mod+Shift+KeyV',
  'Mod+KeyY',
  'Mod+Equal',
  'Mod+Minus',
  'Mod+Digit0',
]);
export function reservedBinding(binding: string): boolean {
  const code = binding.split('+').at(-1)!;
  return (
    systemReserved.has(binding) ||
    [
      'Enter',
      'NumpadEnter',
      'Escape',
      'Tab',
      'Space',
      'Backspace',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
    ].includes(code)
  );
}

export function effectiveBindings(id: ShortcutId, overrides: ShortcutBindings = {}): readonly string[] {
  if (overrides[id]) return overrides[id]!;
  const defaults = shortcutActions.find((action) => action.id === id)!.defaults;
  // Keep bindings saved before these shortcuts existed readable across upgrades.
  if (
    ![
      'conversationSearch',
      'previousTask',
      'nextTask',
      'project',
      'sideChat',
      'back',
      'forward',
      'search',
    ].includes(id)
  )
    return defaults;
  return defaults.filter(
    (binding) =>
      (id === 'search' && binding === 'Mod+KeyK') ||
      !Object.values(overrides).some((values) => values.includes(binding)),
  );
}

export function bindingConflict(binding: string, id: ShortcutId, overrides: ShortcutBindings) {
  return shortcutActions.find(
    (action) => action.id !== id && effectiveBindings(action.id, overrides).includes(binding),
  );
}

export function validateShortcutBindings(value: unknown): value is ShortcutBindings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [id, bindings] of Object.entries(value)) {
    if (
      !shortcutActions.some((action) => action.id === id) ||
      !Array.isArray(bindings) ||
      bindings.length > maxShortcutBindings ||
      new Set(bindings).size !== bindings.length ||
      !bindings.every((binding) => validBinding(binding) && !reservedBinding(binding))
    )
      return false;
  }
  const overrides = value as ShortcutBindings;
  const bindings = shortcutActions.flatMap((action) => [...effectiveBindings(action.id, overrides)]);
  return new Set(bindings).size === bindings.length;
}

export function matchShortcut(event: KeyboardEvent, prefs: DesktopPreferences): ShortcutId | undefined {
  if (!prefs.shortcutsEnabled || event.defaultPrevented || event.repeat) return;
  if (typeof document !== 'undefined' && document.querySelector('.pi-shortcut-recording')) return;
  const binding = eventBinding(event);
  if (!binding || reservedBinding(binding)) return;
  return shortcutActions.find((action) => effectiveBindings(action.id, prefs.shortcuts).includes(binding))
    ?.id;
}

export function shortcutLabel(id: ShortcutId, prefs: DesktopPreferences): string {
  if (!prefs.shortcutsEnabled) return '';
  const binding = effectiveBindings(id, prefs.shortcuts)[0];
  return binding ? bindingLabel(binding) : '';
}
