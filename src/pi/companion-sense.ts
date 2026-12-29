import type { CompanionPrefs, CompanionView, ContextSnippet, SenseRule } from './companion-contract';
import { nativeWindow } from './doro-native';

// Only the main process keeps the OS target. The picker gives the renderer its own opaque ID.
export type SenseWindow = { bundle: string; name: string; pid: number; token: string; title?: string };
export type SenseRecord = NonNullable<CompanionView['sensingHistory']>[number];
export type SenseStatus = NonNullable<CompanionView['senseStatus']>;

type Check = { signal: AbortSignal; check: () => void };
type CaptureOptions = Check & {
  manual?: boolean;
  background?: boolean;
  textOnly?: boolean;
  previewVision?: boolean;
  target?: SenseWindow;
  onRecord?: (record: SenseRecord) => void;
};
type Permit = { bundle: string; level: Exclude<SenseRule['level'], 'deny'>; vision: boolean };
type SenseNative = (
  action: 'companionSenseApps' | 'companionSenseStatus' | 'companionSenseCapture' | 'companionSenseWindows',
  args: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<Record<string, unknown>>;

const levelRank = { app: 1, window: 2, content: 3 };
const bundlePattern = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function bundleId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 200 && bundlePattern.test(value) ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function safeText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim().slice(0, max) || undefined;
}

function application(value: unknown): { bundle: string; name: string } | undefined {
  const row = object(value);
  const bundle = bundleId(row?.bundle);
  const name = safeText(row?.name, 180);
  return bundle && name ? { bundle, name } : undefined;
}

function windowTarget(value: unknown): SenseWindow | undefined {
  const row = object(value);
  const app = application(row);
  if (!row || !app) return undefined;
  const { pid, token } = row;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff ||
      typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return undefined;
  const title = safeText(row.title, 240);
  return { ...app, pid, token, ...(title && { title }) };
}

function permits(prefs: CompanionPrefs, windows: boolean, vision: boolean) {
  const seen = new Set<string>();
  const allowed = new Map<string, Permit>();
  for (const rule of prefs.apps) {
    const bundle = bundleId(rule.bundle);
    if (!bundle) continue;
    const key = bundle.toLowerCase();
    if (seen.has(key)) {
      allowed.delete(key);
      continue;
    }
    seen.add(key);
    const { level } = rule;
    if (level !== 'app' && level !== 'window' && level !== 'content') continue;
    if (!windows || level !== 'app') allowed.set(key, { bundle, level, vision: vision && rule.vision === true });
  }
  return allowed;
}

function sensingEnabled(prefs: CompanionPrefs, at: number) {
  return prefs.sensing && !prefs.suspended && !(typeof prefs.suspendedUntil === 'number' && prefs.suspendedUntil > at);
}

function grantsStillCover(rules: Permit[], allowed: Map<string, Permit>) {
  return rules.every(rule => {
    const live = allowed.get(rule.bundle.toLowerCase());
    return live && live.level === rule.level && live.vision === rule.vision;
  });
}

function current(options: Check) {
  if (options.signal.aborted) return false;
  try {
    options.check();
    return !options.signal.aborted;
  } catch {
    return false;
  }
}

function imageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 224_000 || !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value)) return;
  return 'data:image/jpeg;base64,' + value;
}

/** Injectable transport keeps policy tests independent from the real desktop. */
export function createCompanionSense(native: SenseNative = nativeWindow, now: () => number = Date.now) {
  const call = async (action: Parameters<SenseNative>[0], args: Record<string, unknown>, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(9_000);
    const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result = await native(action, args, active);
      return active.aborted ? undefined : result;
    } catch {
      return undefined;
    }
  };
  const guardedCall = async (action: 'companionSenseCapture' | 'companionSenseWindows',
    args: Record<string, unknown>, options: Check, enabled: () => boolean) => {
    const guard = new AbortController();
    const check = () => { if (!enabled()) guard.abort(); };
    check();
    if (guard.signal.aborted) return undefined;
    // A preference or desktop change can invalidate a request while the native
    // helper is waiting for AX or ScreenCaptureKit, before it has a reply.
    const timer = setInterval(check, 40);
    timer.unref();
    try {
      return await call(action, args, AbortSignal.any([options.signal, guard.signal]));
    } finally {
      clearInterval(timer);
    }
  };

  return {
    async listSenseApps(): Promise<{ bundle: string; name: string }[]> {
      const result = await call('companionSenseApps', {});
      if (!Array.isArray(result?.apps)) return [];
      const apps = new Map<string, { bundle: string; name: string }>();
      for (const raw of result.apps) {
        const app = application(raw);
        if (app && !apps.has(app.bundle.toLowerCase())) apps.set(app.bundle.toLowerCase(), app);
      }
      return [...apps.values()];
    },

    async senseSystemStatus(): Promise<SenseStatus> {
      const result = await call('companionSenseStatus', {});
      return {
        app: result?.app === true,
        window: result?.window === true,
        content: result?.content === true,
        vision: result?.vision === true,
        locked: result?.locked === true,
      };
    },

    async listSenseWindows(prefs: CompanionPrefs, options: Check): Promise<SenseWindow[]> {
      const enabled = () => sensingEnabled(prefs, now()) && current(options);
      if (!enabled()) return [];
      const granted = permits(prefs, true, false);
      if (!granted.size) return [];
      const rules = [...granted.values()];
      const scopeValid = () => enabled() && grantsStillCover(rules, permits(prefs, true, false));
      const result = await guardedCall('companionSenseWindows', { rules }, options, scopeValid);
      if (!scopeValid() || !Array.isArray(result?.windows)) return [];
      const stillAllowed = permits(prefs, true, false);
      return result.windows.slice(0, 24).flatMap(raw => {
        const target = windowTarget(raw);
        if (!target) return [];
        const key = target.bundle.toLowerCase();
        return granted.has(key) && stillAllowed.has(key) ? [target] : [];
      });
    },

    async captureContext(prefs: CompanionPrefs, options: CaptureOptions): Promise<ContextSnippet | undefined> {
      const enabled = () => sensingEnabled(prefs, now()) &&
        (options.manual === true || options.background === true || prefs.autoContext) && current(options);
      if (!enabled()) return;
      const target = windowTarget(options.target);
      if (options.target && (!target || options.manual !== true)) return;
      // Only an explicit preview of one manually chosen window may request pixels.
      const vision = !!target && options.previewVision === true && !options.textOnly && !options.background;
      if (options.previewVision && !vision) return;
      const granted = permits(prefs, !!target, vision);
      const chosen = target && granted.get(target.bundle.toLowerCase());
      if (vision && !chosen?.vision) return;
      const rules = target ? chosen && [chosen] : [...granted.values()];
      if (!rules?.length) return;
      const scopeValid = () => enabled() && grantsStillCover(rules, permits(prefs, !!target, vision));
      const at = now();
      const result = await guardedCall('companionSenseCapture', {
        rules,
        manual: options.manual === true,
        ...(!options.manual && !options.background && options.textOnly === true && { preferSelection: true }),
        ...(vision && { previewVision: true }),
        ...(target && { target: { pid: target.pid, bundle: target.bundle, token: target.token } }),
      }, options, scopeValid);
      if (!scopeValid() || !result) return;
      const stillAllowed = permits(prefs, !!target, vision);
      if (result.protected === true) {
        if ([...granted.keys()].some(key => stillAllowed.has(key))) options.onRecord?.({ name: '敏感页面', at, skipped: true });
        return;
      }
      const app = application(result.context);
      const contents = object(result.context);
      if (!app || !contents || (target && app.bundle.toLowerCase() !== target.bundle.toLowerCase())) return;
      const key = app.bundle.toLowerCase();
      const before = granted.get(key);
      const after = stillAllowed.get(key);
      if (!before || !after || before.level !== after.level || before.vision !== after.vision) return;
      const level = result.level;
      if (level !== 'app' && level !== 'window' && level !== 'content') return;
      if (levelRank[level] > levelRank[after.level] || (target && level === 'app')) return;
      const title = level !== 'app' ? safeText(contents.title, 240) : undefined;
      const body = !vision && level === 'content' ? safeText(contents.text, 6_000) : undefined;
      const image = after.vision ? imageUrl(contents.jpeg) : undefined;
      const context: ContextSnippet = { ...app, at, ...(title && { title }), ...(body && { text: body }), ...(image && { image }) };
      options.onRecord?.({ ...app, at, level, ...(image && { vision: true as const }) });
      return context;
    },
  };
}

export const { listSenseApps, senseSystemStatus, listSenseWindows, captureContext } = createCompanionSense();
