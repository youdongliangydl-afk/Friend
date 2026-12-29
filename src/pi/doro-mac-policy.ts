export type MacPolicy = {
  control: 'off' | 'read' | 'interact';
  mail: 'off' | 'read' | 'draft';
  visual: boolean;
  foreground?: boolean;
  /** Personal only. The legacy window capture setting never grants this. */
  screenPerception?: boolean;
  /** May continue in a classified scene within an already authorized task. */
  allowSensitive?: boolean;
};

export const LEGACY_MAC_POLICY_KEYS = ['calendar', 'watchCalendar'] as const;
const REQUIRED_KEYS = ['control', 'mail', 'visual'] as const;
const OPTIONAL_FLAGS = ['foreground', 'screenPerception', 'allowSensitive'] as const;
const POLICY_KEYS = [...REQUIRED_KEYS, ...OPTIONAL_FLAGS] as const;
const STORED_POLICY_KEYS = [...POLICY_KEYS, ...LEGACY_MAC_POLICY_KEYS] as const;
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

function readPolicyFields(source: Record<string, unknown>): MacPolicy {
  for (const key of REQUIRED_KEYS) {
    if (!hasOwn(source, key)) throw new Error('策略无效');
  }
  const { control, mail, visual } = source;
  if (typeof visual !== 'boolean') throw Error('策略无效');
  if (typeof control !== 'string' || !CONTROL_VALUES.includes(control)) throw new Error('策略无效');
  if (typeof mail !== 'string' || !MAIL_VALUES.includes(mail)) throw new Error('策略无效');
  const policy: MacPolicy = {
    control: control as MacPolicy['control'],
    mail: mail as MacPolicy['mail'],
    visual,
  };
  for (const key of OPTIONAL_FLAGS) {
    if (!hasOwn(source, key)) continue;
    if (typeof source[key] !== 'boolean') throw Error('策略无效');
    if (source[key] && (key !== 'foreground' || control === 'interact')) policy[key] = true;
  }
  return policy;
}

// 旧数据可能仍带有已移除的日历授权键。读取时丢弃旧键并保留其他选择；
// 任何新的授权请求仍走严格校验，不接受这些键。
export function restoreMacPolicy(value: unknown): MacPolicy {
  return readPolicyFields(assertPlainFields(value, STORED_POLICY_KEYS, '策略无效'));
}

export function defaultMacPolicy(): MacPolicy {
  return { control: 'off', mail: 'off', visual: false };
}

export function patchMacPolicy(previous: MacPolicy, patch: unknown): MacPolicy {
  const base = restoreMacPolicy(previous);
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
      case 'foreground':
      case 'screenPerception':
      case 'allowSensitive':
        if (typeof value !== 'boolean') throw new Error('策略无效');
        if (key === 'foreground' && value && next.control !== 'interact') throw Error('请先开启本机操作。');
        if (value) next[key] = true;
        else delete next[key];
        break;
      case 'visual':
        if (typeof value !== 'boolean') throw new Error('策略无效');
        next.visual = value;
        break;
    }
  }
  if (next.control !== 'interact') delete next.foreground;
  return next;
}

function argsObject(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  return assertPlainFields(args, allowed, '参数无效');
}

function readInteger(obj: Record<string, unknown>, key: string, min = 1): number {
  if (!hasOwn(obj, key)) throw new Error('参数无效');
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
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

export type PerceptionTarget = {
  pid: number;
  window: string;
  scope?: 'region' | 'window' | 'screen';
  region?: { x: number; y: number; width: number; height: number };
};

/** Validate the requested target only. The Host checks permission and live bounds separately. */
export function parsePerceptionTarget(args: unknown): PerceptionTarget {
  const input = argsObject(args, ['pid', 'window', 'scope', 'region']);
  const pid = readInteger(input, 'pid');
  const window = readNonEmptyText(input, 'window');
  if (pid > 2147483647 || window.length > 400) throw Error('目标窗口无效。');
  if (hasOwn(input, 'scope') && input.scope === 'region') {
    if (!hasOwn(input, 'region')) throw Error('请指定局部范围。');
    const box = argsObject(input.region, ['x', 'y', 'width', 'height']);
    const x = readInteger(box, 'x', 0);
    const y = readInteger(box, 'y', 0);
    const width = readInteger(box, 'width');
    const height = readInteger(box, 'height');
    if (!Number.isSafeInteger(x + width) || !Number.isSafeInteger(y + height)) throw Error('局部范围无效。');
    return { pid, window, scope: 'region', region: { x, y, width, height } };
  }
  if (hasOwn(input, 'region')) throw Error('指定局部范围时须选择局部感知。');
  if (!hasOwn(input, 'scope')) return { pid, window };
  if (input.scope !== 'window' && input.scope !== 'screen') throw Error('感知范围无效。');
  return { pid, window, scope: input.scope };
}

export function checkMacAction(
  policy: MacPolicy,
  paused: boolean,
  name: string,
  args: unknown,
  // Only the Personal Host supplies this route, after verifying the model and any one-time grant.
  perception?: 'personalPerception' | 'personalRegionOnce',
): Record<string, unknown> {
  if (paused) throw new Error('当前已暂停');
  const current = restoreMacPolicy(policy);
  if (typeof name !== 'string') throw new Error('操作不被允许');
  if (perception !== undefined) {
    if (perception === 'personalRegionOnce' && name === 'mac_screenshot') {
      const target = parsePerceptionTarget(args);
      if (target.scope !== 'region') throw Error('本次授权仅允许查看指定局部。');
      return target;
    }
    if (perception !== 'personalPerception' || current.screenPerception !== true)
      throw Error('请先确认屏幕感知范围。');
    if (name === 'mac_screenshot') return parsePerceptionTarget(args);
    if (name !== 'mac_inspect' && name !== 'mac_apps') throw Error('屏幕感知仅允许读取。');
  }

  switch (name) {
    case 'mac_apps': {
      if (!perception && current.control === 'off') throw Error('操作不被允许');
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
      return { pid: readInteger(input, 'pid'), window: readNonEmptyText(input, 'window') };
    }
    case 'mac_cross_read': {
      if (current.control !== 'interact') throw Error('跨应用核对需要本机控制权限。');
      return argsObject(args, ['targets']);
    }
    case 'mac_inspect': {
      if (!perception && current.control === 'off') throw new Error('操作不被允许');
      const input = argsObject(args, ['window']);
      return hasOwn(input, 'window') ? { window: readNonEmptyText(input, 'window') } : {};
    }
    case 'mac_press': {
      if (current.control !== 'interact') throw new Error('操作不被允许');
      const input = argsObject(args, ['pid', 'window', 'element']);
      return {
        pid: readInteger(input, 'pid'),
        window: readNonEmptyText(input, 'window'),
        element: readNonEmptyText(input, 'element'),
      };
    }
    case 'mac_insert': {
      if (current.control !== 'interact') throw new Error('操作不被允许');
      const input = argsObject(args, ['pid', 'window', 'element', 'text', 'save']);
      if (hasOwn(input, 'save') && typeof input.save !== 'boolean') throw Error('保存选项无效。');
      return {
        pid: readInteger(input, 'pid'),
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
    default:
      throw new Error('操作不被允许');
  }
}
