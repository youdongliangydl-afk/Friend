import { applicationNameInRequest } from './freefall';
import { arithmeticButton } from './freefall-arithmetic';
import { desktopPlan, type DesktopPlan } from './freefall-plan';

type Fields = Record<string, unknown>;
type Run = (name: 'mac_input' | 'mac_inspect', args: Fields) => Promise<Fields>;
const changed = '计算器窗口或显示值已变化。请先核对当前读数，不要重复输入。';
const uncertain = '未能核实计算器显示区的结果。请核对当前读数，不要重复输入。';

function elements(snapshot: Fields): Fields[] {
  return Array.isArray(snapshot.elements)
    ? snapshot.elements.filter(item => item && typeof item === 'object') : [];
}

/** Prefer an explicitly identified display. A numeric key, a history list,
 * an editable field or an ambiguous pair of readings is not a result. */
function displayText(snapshot: Fields): string | undefined {
  const named: string[] = [], candidates: string[] = [];
  const controls = elements(snapshot);
  const keys = controls.filter(item => item.canPress || /button/iu.test(String(item.role)));
  for (const item of controls) {
    if (item.canPress || item.canSet || item.hidden || /button|menu|link|slider/iu.test(String(item.role))) continue;
    if (typeof item.x === 'number' && typeof item.y === 'number' &&
        keys.some(key => key.x === item.x && key.y === item.y)) continue;
    const label = String(item.label ?? '');
    const identity = /^(?:display|calculator[ -]?display|result|readout|显示区|显示屏|显示|结果|计算结果|读数)$/iu;
    const explicit = identity.test(label.trim()) || identity.test(String(item.id));
    if (!explicit && !/^(?:AX)?(?:StaticText|TextField|Text|Display)$/iu.test(String(item.role))) continue;
    const value = String(item.value ?? label).normalize('NFKC').replace(/[−–]/gu, '-').trim();
    if (explicit) named.push(value);
    else if (/^[-\d.,+×÷*/= ]+$/u.test(value) && /\d/u.test(value)) candidates.push(value);
  }
  const found = named.length ? named : candidates;
  return found.length === 1 ? found[0] : undefined;
}

function displayNumber(raw?: string) {
  if (!raw || !/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?$/u.test(raw)) return;
  const value = Number(raw.replaceAll(',', ''));
  if (Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
}

export function desktopDisplay(snapshot: Fields) {
  return displayNumber(displayText(snapshot));
}

export function verifyDesktopDisplay(snapshot: Fields, expected: string) {
  const value = displayNumber(expected);
  if (value === undefined || value !== desktopDisplay(snapshot)) throw Error(changed);
}

function button(snapshot: Fields, key: string) {
  const found = elements(snapshot).filter(item => item.canPress === true && typeof item.label === 'string' &&
    arithmeticButton(item.label) === key);
  if (found.length !== 1 || !Number.isSafeInteger(found[0].x) || !Number.isSafeInteger(found[0].y) ||
      Number(found[0].x) < 0 || Number(found[0].y) < 0)
    throw Error('未找到唯一的运算按键。请核对计算器和当前读数，不要盲点。');
  return { x: found[0].x, y: found[0].y };
}

/** Run through the same Host entry as a single foreground click. A fresh
 * inspection after every click is the only source of the next position. */
export async function calculateDesktop(text: string, args: Fields, snapshot: Fields, run: Run, expectedDisplay?: string, boundPlan?: DesktopPlan) {
  const { pid, window, bundleId, title, app } = snapshot;
  if (!Number.isSafeInteger(pid) || Number(pid) < 1 || typeof window !== 'string' || !window ||
      typeof bundleId !== 'string' || !bundleId || args.pid !== pid || args.window !== window ||
      Reflect.ownKeys(args).some(key => key !== 'pid' && key !== 'window')) throw Error(changed);
  const target = boundPlan ? bundleId : applicationNameInRequest(text, bundleId, typeof app === 'string' ? app : bundleId);
  if (!target) throw Error('请明确要使用的运算应用。');
  const plan = boundPlan ?? desktopPlan(text, target, typeof title === 'string' ? title : undefined, expectedDisplay);
  const calculation = plan.calculation;
  if (!calculation) throw Error('没有可核对的算式，未输入。');
  const checkWindow = (view: Fields, active: boolean) => {
    if (view.pid !== pid || view.window !== window || view.bundleId !== bundleId || view.title !== title ||
        view.foregroundIdentity !== true || (active && (view.inputMode !== 'foreground' || view.frontmost !== true)))
      throw Error(changed);
  };
  const inspect = async () => {
    const result = await run('mac_inspect', {});
    checkWindow(result, true);
    return result;
  };

  let view = snapshot;
  checkWindow(view, view.inputMode === 'foreground');
  // No implicit "clear" of a user's existing calculation. A subsequent
  // adjustment starts from the last result verified in this exact window.
  verifyDesktopDisplay(view, expectedDisplay ?? '0');
  for (const step of plan.steps) button(view, step.input!);
  if (view.inputMode !== 'foreground') {
    const ready = await run('mac_input', { pid, window, action: 'bringToFront' });
    if (ready.prepared !== true || ready.inputSent !== false) throw Error(uncertain);
    view = await inspect();
    verifyDesktopDisplay(view, expectedDisplay ?? '0');
  }

  let operand = '', prefix = '';
  let subtotal: number | undefined;
  for (const step of plan.steps) {
    const key = step.input!;
    const point = button(view, key);
    const receipt = await run('mac_input', { pid, window, action: 'click', ...point });
    if (receipt.ok !== true || receipt.route !== 'freefall' || receipt.dryRun === true || receipt.inputSent === false)
      throw Error(uncertain);
    view = await inspect();
    if (key === '=') {
      const value = desktopDisplay(view);
      if (value === undefined) throw Error(uncertain);
      if (calculation.groups && subtotal === undefined) {
        if (value !== calculation.subtotal) throw Error(uncertain);
        subtotal = value;
        continue;
      }
      if (value !== calculation.expected) throw Error(uncertain);
      return { ok: true, verified: true, route: 'freefall', pid, window, bundleId, title,
        value, display: String(value), calculation, inputCount: plan.steps.length, ...(subtotal !== undefined && { subtotal }) };
    }
    // Calculators show either the current operand or the pending expression.
    const left = subtotal ?? calculation.left;
    if (key === (subtotal === undefined ? calculation.operator : '÷')) {
      operand = '';
      prefix = String(left) + key;
    } else operand += key;
    const shown = displayText(view);
    if (shown === undefined) throw Error(uncertain);
    const expected = operand ? Number(operand) : left;
    const numeric = displayNumber(shown);
    const expression = shown.replaceAll(' ', '').replaceAll(',', '').replaceAll('*', '×').replaceAll('/', '÷');
    if (numeric !== expected && expression !== prefix + operand) throw Error(uncertain);
  }
  throw Error(uncertain);
}
