export const mouseActions = ['click', 'doubleClick', 'rightClick', 'move', 'drag', 'scroll'];
export const shortcuts = ['cmd+f', 'cmd+a', 'cmd+s', 'cmd+z', 'cmd+shift+z'];
export const specialKeys = [
  'tab',
  'return',
  'escape',
  'space',
  'backspace',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageUp',
  'pageDown',
];

export function validatePointer(raw: unknown, bounds: { width: number; height: number }) {
  const reject = (): never => {
    throw Error('请用最新观察结果指定窗口内的有效操作。');
  };
  if (!raw || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) return reject();
  const args = raw as Record<string, unknown>;
  const { action, pid, window } = args;
  if (
    typeof action !== 'string' ||
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    pid > 2147483647 ||
    typeof window !== 'string' ||
    !window.trim() ||
    window.length > 400 ||
    !bounds ||
    ![bounds.width, bounds.height].every((v) => Number.isFinite(v) && v > 0)
  )
    return reject();
  const fields = ['pid', 'window', 'action'];
  function coord(key: string, limit: number) {
    const n = args[key];
    fields.push(key);
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= limit) reject();
  }
  if (mouseActions.includes(action)) {
    coord('x', bounds.width);
    coord('y', bounds.height);
    if (action === 'drag') {
      coord('toX', bounds.width);
      coord('toY', bounds.height);
    }
    if (action === 'scroll') {
      fields.push('dy');
      const dy = args.dy;
      if (typeof dy !== 'number' || !Number.isInteger(dy) || !dy || Math.abs(dy) > 1200) reject();
    }
  } else if (action === 'type') {
    fields.push('text');
    if (
      typeof args.text !== 'string' ||
      !args.text ||
      args.text.length > 4000 ||
      /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(args.text)
    )
      reject();
  } else if (action === 'key') {
    fields.push('key');
    if (typeof args.key !== 'string' || !specialKeys.includes(args.key)) reject();
  } else if (action === 'shortcut') {
    fields.push('key');
    if (typeof args.key !== 'string' || !shortcuts.includes(args.key)) reject();
  } else if (action !== 'bringToFront') return reject();
  if (Reflect.ownKeys(args).length !== fields.length || fields.some((k) => !Object.hasOwn(args, k)))
    return reject();
  return { ...args };
}
