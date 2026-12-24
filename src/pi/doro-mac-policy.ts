export type MacPolicy = {
  control: 'off' | 'read' | 'interact';
  mail: 'off' | 'read' | 'draft';
  calendar: boolean;
  watchCalendar: boolean;
  visual: boolean;
};

const POLICY_KEYS = ['control', 'mail', 'calendar', 'watchCalendar', 'visual'] as const;
const CONTROL_VALUES: readonly string[] = ['off', 'read', 'interact'];
const MAIL_VALUES: readonly string[] = ['off', 'read', 'draft'];

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainFields(
  value: unknown,
  allowed: readonly string[],
  message: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(message);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) throw new Error(message);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) throw new Error(message);
  }
  return value;
}

function assertPolicy(value: unknown): MacPolicy {
  const source = assertPlainFields(value, POLICY_KEYS, '策略无效');
  for (const key of POLICY_KEYS) {
    if (!hasOwn(source, key)) throw new Error('策略无效');
  }
  const { control, mail, calendar, watchCalendar, visual } = source;
  if (typeof visual !== 'boolean') throw Error('策略无效');
  if (typeof control !== 'string' || !CONTROL_VALUES.includes(control)) throw new Error('策略无效');
  if (typeof mail !== 'string' || !MAIL_VALUES.includes(mail)) throw new Error('策略无效');
  if (typeof calendar !== 'boolean' || typeof watchCalendar !== 'boolean') throw new Error('策略无效');
  return {
    control: control as MacPolicy['control'],
    mail: mail as MacPolicy['mail'],
    calendar,
    watchCalendar,
    visual,
  };
}

export function defaultMacPolicy(): MacPolicy {
  return { control: 'off', mail: 'off', calendar: false, watchCalendar: false, visual: false };
}

export function patchMacPolicy(previous: MacPolicy, patch: unknown): MacPolicy {
  const base = assertPolicy(previous);
  const source = assertPlainFields(patch, POLICY_KEYS, '策略无效');
  const next: MacPolicy = { ...base };
  for (const key of POLICY_KEYS) {
    if (!hasOwn(source, key)) continue;
    const value = source[key];
    switch (key) {
      case 'control':
        if (typeof value !== 'string' || !CONTROL_VALUES.includes(value)) throw new Error('策略无效');
        next.control = value as MacPolicy['control'];
        break;
      case 'mail':
        if (typeof value !== 'string' || !MAIL_VALUES.includes(value)) throw new Error('策略无效');
        next.mail = value as MacPolicy['mail'];
        break;
      case 'calendar':
        if (typeof value !== 'boolean') throw new Error('策略无效');
        next.calendar = value;
        break;
      case 'visual':
      case 'watchCalendar':
        if (typeof value !== 'boolean') throw new Error('策略无效');
        next[key] = value;
        break;
    }
  }
  return next;
}

function argsObject(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  return assertPlainFields(args, allowed, '参数无效');
}

function readPositiveInt(obj: Record<string, unknown>, key: string): number {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('参数无效');
  }
  return value;
}

function readNonEmptyText(obj: Record<string, unknown>, key: string): string {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error('参数无效');
  return value;
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function readInsertText(obj: Record<string, unknown>, key: string): string {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'string') throw new Error('参数无效');
  const length = charCount(value);
  if (length < 1 || length > 4000) throw new Error('参数无效');
  // 允许换行(\n)与制表(\t)，拒绝其余控制符
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) throw new Error('参数无效');
  return value;
}

function readLimit(obj: Record<string, unknown>, min: number, max: number): number | undefined {
  if (!hasOwn(obj, 'limit')) return undefined;
  const value = obj.limit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error('参数无效');
  }
  return value;
}

function readDays(obj: Record<string, unknown>): number | undefined {
  if (!hasOwn(obj, 'days')) return undefined;
  const value = obj.days;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 7) {
    throw new Error('参数无效');
  }
  return value;
}

function readEmail(obj: Record<string, unknown>, key: string): string {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'string') throw new Error('参数无效');
  if (value.length === 0 || /[\s\u0000-\u001F\u007F]/.test(value)) throw new Error('参数无效');
  if (/[(),;<>"\[\]]/.test(value)) throw new Error('参数无效');
  const parts = value.split('@');
  if (parts.length !== 2) throw new Error('参数无效');
  const [local, domain] = parts;
  if (!local || !domain || local.length > 64) throw new Error('参数无效');
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) throw new Error('参数无效');
  if (!/^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+$/.test(local)) throw new Error('参数无效');
  const labels = domain.split('.');
  if (labels.length < 2) throw new Error('参数无效');
  for (const label of labels) {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) throw new Error('参数无效');
  }
  if (labels[labels.length - 1]!.length < 2) throw new Error('参数无效');
  return value;
}

function readSubject(obj: Record<string, unknown>, key: string): string {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'string') throw new Error('参数无效');
  const length = charCount(value);
  if (length < 1 || length > 200 || value.trim().length === 0) throw new Error('参数无效');
  if (/[\r\n]/.test(value)) throw new Error('参数无效');
  return value;
}

function readBody(obj: Record<string, unknown>, key: string): string {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'string') throw new Error('参数无效');
  if (charCount(value) > 8000) throw new Error('参数无效');
  return value;
}

export function checkMacAction(
  policy: MacPolicy,
  paused: boolean,
  name: string,
  args: unknown,
): Record<string, unknown> {
  if (paused) throw new Error('当前已暂停');
  const current = assertPolicy(policy);
  if (typeof name !== 'string') throw new Error('操作不被允许');

  switch (name) {
    case 'mac_apps': {
      if (current.control === 'off') throw Error('操作不被允许');
      const input = argsObject(args, ['query']);
      if (input.query === undefined) return {};
      if (typeof input.query !== 'string' || input.query.length > 100 || /[\x00-\x1f]/.test(input.query))
        throw Error('应用名称无效。');
      return { query: input.query };
    }
    case 'mac_focus': {
      if (current.control !== 'interact') throw Error('操作不被允许');
      const { bundleId } = argsObject(args, ['bundleId']);
      if (
        typeof bundleId !== 'string' ||
        bundleId.length > 255 ||
        !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(bundleId)
      )
        throw Error('请选择已安装的应用。');
      return { bundleId };
    }
    case 'mac_screenshot': {
      if (!current.visual || current.control === 'off')
        throw Error('操作不被允许，请在本机 Mac 设置中启用窗口截图。');
      const input = argsObject(args, ['pid', 'window']);
      return { pid: readPositiveInt(input, 'pid'), window: readNonEmptyText(input, 'window') };
    }
    case 'mac_cross_read': {
      if (current.control !== 'interact') throw Error('跨应用核对需要本机控制权限。');
      return argsObject(args, ['targets']);
    }
    case 'mac_inspect': {
      if (current.control !== 'read' && current.control !== 'interact') throw new Error('操作不被允许');
      const input = argsObject(args, ['window']);
      return hasOwn(input, 'window') ? { window: readNonEmptyText(input, 'window') } : {};
    }
    case 'mac_press': {
      if (current.control !== 'interact') throw new Error('操作不被允许');
      const input = argsObject(args, ['pid', 'window', 'element']);
      return {
        pid: readPositiveInt(input, 'pid'),
        window: readNonEmptyText(input, 'window'),
        element: readNonEmptyText(input, 'element'),
      };
    }
    case 'mac_insert': {
      if (current.control !== 'interact') throw new Error('操作不被允许');
      const input = argsObject(args, ['pid', 'window', 'element', 'text', 'save']);
      if (hasOwn(input, 'save') && typeof input.save !== 'boolean') throw Error('保存选项无效。');
      return {
        pid: readPositiveInt(input, 'pid'),
        window: readNonEmptyText(input, 'window'),
        element: readNonEmptyText(input, 'element'),
        text: readInsertText(input, 'text'),
        ...(typeof input.save === 'boolean' ? { save: input.save } : {}),
      };
    }
    case 'mail_list': {
      if (current.mail !== 'read' && current.mail !== 'draft') throw new Error('操作不被允许');
      const input = argsObject(args, ['limit']);
      const limit = readLimit(input, 1, 20);
      return limit === undefined ? {} : { limit };
    }
    case 'mail_draft': {
      if (current.mail !== 'draft') throw new Error('操作不被允许');
      const input = argsObject(args, ['to', 'subject', 'body']);
      return {
        to: readEmail(input, 'to'),
        subject: readSubject(input, 'subject'),
        body: readBody(input, 'body'),
      };
    }
    case 'calendar_list': {
      if (current.calendar !== true) throw new Error('操作不被允许');
      const input = argsObject(args, ['days']);
      const days = readDays(input);
      return days === undefined ? {} : { days };
    }
    default:
      throw new Error('操作不被允许');
  }
}
