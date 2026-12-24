import { createHash } from 'node:crypto';
import type { nativeWindow } from './doro-native';

export type CrossReadTarget = { bundleId: string; title: string; visual?: boolean };
export type CrossReadTargetResult =
  | { bundleId: string; title: string; ok: true; text: string }
  | { bundleId: string; title: string; ok: false; error: string };
export type CrossReadResult = { results: CrossReadTargetResult[] };

const BUNDLE_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;
const MAX_TARGETS = 4;
const MAX_TITLE = 300;
const MAX_WINDOW = 400;
const MAX_TEXT = 4000;
const MAX_ELEMENTS = 80;
const MAX_FIELD = 300;
const SECRET_KEY = /password|passcode|passwd|secret|密码/i;
const SECRET_WORD = /password|passcode|passwd|secret|secure ?text|密码|口令/i;
const SAFE_FIELDS = [
  'role',
  'subrole',
  'title',
  'label',
  'name',
  'description',
  'placeholder',
  'value',
  'text',
  'content',
] as const;

type Ax = typeof nativeWindow;
type RecordLike = Record<string, unknown>;

function isPlain(value: unknown): value is RecordLike {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function onlyKeys(value: RecordLike, allowed: readonly string[]): boolean {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || descriptor.get || descriptor.set) return false;
  }
  return true;
}

function parseTargets(args: unknown): CrossReadTarget[] {
  if (!isPlain(args) || !onlyKeys(args, ['targets']) || !Object.hasOwn(args, 'targets'))
    throw Error('参数无效。');
  const raw = args.targets;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TARGETS)
    throw Error('请提供 1 至 4 个目标窗口。');
  return raw.map((item) => {
    if (
      !isPlain(item) ||
      !onlyKeys(item, ['bundleId', 'title', 'visual']) ||
      (item.visual !== undefined && typeof item.visual !== 'boolean') ||
      !Object.hasOwn(item, 'bundleId') ||
      !Object.hasOwn(item, 'title')
    )
      throw Error('目标窗口参数无效。');
    const { bundleId, title } = item;
    if (typeof bundleId !== 'string' || bundleId.length > 255 || !BUNDLE_ID.test(bundleId))
      throw Error('目标应用标识无效。');
    if (
      typeof title !== 'string' ||
      title.length < 1 ||
      title.length > MAX_TITLE ||
      title.trim().length === 0 ||
      /[\u0000-\u001F\u007F]/.test(title)
    )
      throw Error('目标窗口标题无效。');
    return { bundleId, title, visual: item.visual === true };
  });
}

function clean(value: string, max: number, multiline = false): string {
  const text = multiline
    ? value
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(/[ \t]+/g, ' ')
        .trim()
    : value
        .replace(/[\u0000-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

function isSecretElement(element: RecordLike): boolean {
  for (const key of Object.keys(element)) if (SECRET_KEY.test(key)) return true;
  for (const key of ['secure', 'isSecure', 'secureTextEntry', 'protected']) {
    if (element[key] === true) return true;
  }
  for (const key of ['role', 'subrole', 'identifier', 'label', 'title', 'name']) {
    const value = element[key];
    if (typeof value === 'string' && SECRET_WORD.test(value)) return true;
  }
  return false;
}

function elementText(element: unknown): string {
  if (!isPlain(element) || isSecretElement(element)) return '';
  const parts: string[] = [];
  for (const key of SAFE_FIELDS) {
    const value = element[key];
    const part =
      typeof value === 'string'
        ? clean(value, MAX_FIELD)
        : key === 'value' && typeof value === 'number' && Number.isFinite(value)
          ? String(value)
          : '';
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.join(' · ');
}

function snapshotText(snapshot: RecordLike): string {
  const lines: string[] = [];
  if (Array.isArray(snapshot.elements)) {
    for (const element of snapshot.elements.slice(0, MAX_ELEMENTS)) {
      const line = elementText(element);
      if (line) lines.push(line);
    }
  }
  for (const key of ['text', 'content'] as const) {
    const value = snapshot[key];
    if (typeof value === 'string') {
      const text = clean(value, MAX_TEXT, true);
      if (text) lines.push(text);
    }
  }
  const joined = lines.join('\n');
  const chars = Array.from(joined);
  return chars.length > MAX_TEXT ? `${chars.slice(0, MAX_TEXT - 1).join('')}…` : joined;
}

function snapshotFingerprint(snapshot: RecordLike, text: string): string {
  const native = ['fingerprint', 'contentFingerprint', 'contentHash', 'windowFingerprint']
    .map((key) => {
      const value = snapshot[key];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    })
    .join('\u0000');
  return createHash('sha256').update(text).update('\u0000').update(native).digest('hex');
}

type Verified = { window: string; text: string; fingerprint: string };

function verifySnapshot(snapshot: unknown, bundleId: string, pid: number, title: string): Verified {
  if (!isPlain(snapshot)) throw Error('未能识别目标窗口。');
  if (snapshot.bundleId !== bundleId || snapshot.pid !== pid) throw Error('目标窗口已变化。');
  if (
    typeof snapshot.window !== 'string' ||
    snapshot.window.length < 1 ||
    snapshot.window.length > MAX_WINDOW ||
    /[\u0000-\u001F\u007F]/.test(snapshot.window)
  )
    throw Error('未能识别目标窗口。');
  if (!Array.isArray(snapshot.elements)) throw Error('未能识别目标窗口内容。');
  if (snapshot.exactTitle !== undefined && typeof snapshot.exactTitle !== 'boolean')
    throw Error('未能核对目标窗口标题。');
  if (snapshot.title !== undefined && typeof snapshot.title !== 'string')
    throw Error('未能核对目标窗口标题。');
  if (snapshot.title !== undefined && snapshot.title !== title) throw Error('目标窗口标题不匹配。');
  if (snapshot.exactTitle === false) throw Error('目标窗口标题不匹配。');
  if (snapshot.exactTitle !== true && snapshot.title !== title) throw Error('目标窗口标题不匹配。');
  const text = snapshotText(snapshot);
  return {
    window: snapshot.window,
    text,
    fingerprint: snapshotFingerprint(snapshot, text),
  };
}

async function readTarget(
  target: CrossReadTarget,
  ax: Ax,
  signal: AbortSignal,
  check: () => void,
): Promise<string> {
  check();
  let info: unknown;
  try {
    info = await ax('focus', { bundleId: target.bundleId, runningOnly: true }, signal);
  } catch {
    check();
    throw Error('无法选择目标应用。');
  }
  check();
  if (!isPlain(info) || info.bundleId !== target.bundleId) throw Error('未能确定目标应用。');
  if (typeof info.pid !== 'number' || !Number.isSafeInteger(info.pid) || info.pid <= 0)
    throw Error('未能确定目标应用。');
  const pid = info.pid;
  const inspectArgs = () => ({
    bundleId: target.bundleId,
    pid,
    exactTitle: target.title,
  });
  const inspect = async (): Promise<unknown> => {
    try {
      return await ax('inspect', inspectArgs(), signal);
    } catch {
      check();
      throw Error('无法读取目标窗口。');
    }
  };
  async function observe() {
    check();
    const raw = await inspect();
    check();
    const view = verifySnapshot(raw, target.bundleId, pid, target.title);
    if (!target.visual) return view;
    // Reuse the protected window screenshot path. No image bytes enter the model response.
    const frame = await ax('screenshot', { pid, window: view.window }, signal).catch(() => {
      check();
      throw Error('窗口图像不可用，请核对截图权限或窗口状态。');
    });
    check();
    const recognized = typeof frame.recognized === 'string' ? clean(frame.recognized, MAX_TEXT, true) : '';
    if (!recognized) throw Error('未识别到窗口文字，请使用其他核对方式。');
    const text = '窗口文字识别（需核对）\n' + recognized;
    return { ...view, text, fingerprint: snapshotFingerprint({}, text) };
  }
  const first = await observe();
  const second = await observe();
  check();
  if (second.window !== first.window || second.fingerprint !== first.fingerprint)
    throw Error('目标窗口在核对期间发生变化，未返回过期内容。');
  check();
  if (!first.text.trim()) throw Error('该窗口没有可核对的文字。');
  return first.text;
}

export async function crossRead(
  args: Record<string, unknown>,
  ax: Ax,
  signal: AbortSignal,
  guard: () => void,
  visualAllowed = false,
): Promise<CrossReadResult> {
  const targets = parseTargets(args);
  if (!visualAllowed && targets.some((t) => t.visual)) throw Error('本次核对需要窗口截图权限。');
  const check = () => {
    signal.throwIfAborted();
    guard();
  };
  const results: CrossReadTargetResult[] = [];
  for (const target of targets) {
    check();
    try {
      const text = await readTarget(target, ax, signal, check);
      check();
      results.push({ bundleId: target.bundleId, title: target.title, ok: true, text });
    } catch (error) {
      check();
      const message = error instanceof Error ? clean(error.message, 160) : '';
      results.push({
        bundleId: target.bundleId,
        title: target.title,
        ok: false,
        error: message || '读取目标窗口失败。',
      });
    }
  }
  check();
  return { results };
}
