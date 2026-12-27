import { randomUUID } from 'node:crypto';
import type { FreefallActivity } from './doro-mac-types';
import { actionPreview, matchesDesktopStep, type DesktopPlan } from './freefall-plan';

const duration = 120_000;
const invalid = '本次电脑操作已停止或授权已过期。请核对窗口和结果，不要重复操作。';
type Target = { pid: number; window: string; title?: string };
type Details = { entryId: string; voice: boolean; plan: DesktopPlan };
type Scope = {
  owner: string; request: string; token: string; bundle: string; app: string; expires: number;
  controller: AbortController; valid: () => boolean; target?: Target; timer?: NodeJS.Timeout;
  details?: Details; cursor: number; phase: 'confirm' | 'active' | 'private' | 'checking';
  allow?: () => void; rechecked?: boolean; muted?: boolean;
  sending?: boolean; preparing?: boolean; unverified?: boolean; needsInspection?: boolean; selectedPid?: number;
  recovery?: { wait: Promise<boolean>; finish: (ok: boolean) => void };
};
type Notice = { owner: string; activity: FreefallActivity; expires: number };

/** An inactive notice can never authorize a tool. Tokens are rotated on every
 * private handoff and recheck, and have no meaning outside this host instance. */
export class FreefallConsent {
  private scope?: Scope;
  private notice?: Notice;
  private closed = new Set<string>();
  private privacy?: (owner: string) => boolean;

  constructor(private now: () => number, private changed: (owner: string) => void) {}

  setPrivacyHandler(handler: (owner: string) => boolean) { this.privacy = handler; }

  private current(s: Scope) {
    const at = this.now();
    return this.scope === s && !s.controller.signal.aborted && s.valid() && at < s.expires && at >= s.expires - duration;
  }

  private projection(s: Scope): FreefallActivity {
    return {
      token: s.token, app: s.app, bundle: s.bundle, title: s.target?.title, phase: s.phase, expiresAt: s.expires,
      requestId: s.request, entryId: s.details?.entryId, voice: s.details?.voice,
      ...(s.details && actionPreview(s.details.plan, s.rechecked ? s.cursor : 0)),
      ...(s.rechecked && { rechecked: true }), ...(s.muted !== undefined && { muted: s.muted }),
      ...((s.sending || s.unverified) && { uncertain: true }),
    };
  }
  /** Only active or still confirmable grants are returned by view. */
  view(owner: string) {
    const s = this.scope;
    if (s?.owner === owner && this.current(s) && (s.phase === 'confirm' || s.phase === 'active'))
      return this.projection(s);
  }
  activity(owner: string) {
    const s = this.scope;
    if (s?.owner === owner && this.current(s)) return this.projection(s);
    if (this.notice?.owner === owner && this.now() < this.notice.expires) return this.notice.activity;
  }
  private require(owner: string, token: string) {
    const s = this.scope;
    if (!s || !token || s.owner !== owner || token !== s.token || !this.current(s)) throw Error(invalid);
    return s;
  }
  window(request: string) {
    const s = this.scope;
    return s?.request === request && s.phase === 'active' && this.current(s) ? s.target : undefined;
  }
  active(request: string) { return this.scope?.request === request && this.scope.phase === 'active'; }
  stopped(request: string) { return this.closed.has(request); }
  owns(request: string) { return this.scope?.request === request; }
  pending(request: string) { return this.owns(request) && !!this.scope?.recovery; }
  signal(request: string) {
    const s = this.scope;
    return s?.request === request && this.current(s) ? s.controller.signal : undefined;
  }

  private finish(s: Scope, phase?: 'stopping' | 'stopped' | 'changed' | 'private', reason?: string) {
    if (s !== this.scope) return;
    this.scope = undefined;
    clearInterval(s.timer);
    this.closeRequest(s.request);
    if (phase) {
      const activity = { ...this.projection(s), phase, token: randomUUID(), reason };
      // An irrevocable stop notice must never retain the user's typed payload.
      delete activity.input;
      this.notice = { owner: s.owner, activity, expires: this.now() + duration };
    }
    s.controller.abort();
    s.recovery?.finish(false);
    this.changed(s.owner);
  }
  private closeRequest(request: string) {
    this.closed.add(request);
    if (this.closed.size > 256) this.closed.delete(this.closed.values().next().value!);
  }
  end(request?: string) {
    const s = this.scope;
    if (s && (!request || request === s.request)) this.finish(s);
    if (!request) this.notice = undefined;
  }
  fail(request: string, reason: string) {
    const s = this.scope;
    if (s?.request === request) this.finish(s, 'changed', reason);
  }
  takeOver(owner: string, cancelPending = false) {
    const s = this.scope;
    if (!s || owner !== s.owner || !this.current(s)) return false;
    if (s.phase !== 'active') {
      if (!cancelPending) return false;
      this.finish(s);
      return true;
    }
    this.finish(s, s.sending || s.preparing ? 'stopping' : 'stopped');
    return true;
  }
  drained(request: string, issue?: string) {
    const last = this.notice;
    if (last?.activity.requestId === request && last.activity.phase === 'stopping') {
      last.activity = { ...last.activity, phase: issue ? 'changed' : 'stopped', reason: issue, uncertain: true };
      this.changed(last.owner);
    }
  }

  answer(owner: string, token: string, action: 'freefallAllow' | 'freefallStop' | 'freefallDismiss') {
    if (action === 'freefallDismiss' && this.notice?.owner === owner && token === this.notice.activity.token) {
      this.notice = undefined;
      this.changed(owner);
      return;
    }
    const s = this.require(owner, token);
    if (action === 'freefallStop') {
      if (s.phase === 'active') this.takeOver(owner);
      else this.finish(s);
      return;
    }
    if (action === 'freefallDismiss') {
      if (s.phase === 'active') throw Error(invalid);
      this.finish(s);
      return;
    }
    if (s.phase !== 'confirm' || !s.allow) throw Error(invalid);
    const allow = s.allow;
    s.allow = undefined;
    s.phase = 'active';
    allow();
    this.changed(owner);
  }

  async authorize(owner: string, request: string, bundle: string, app: string,
                  signal: AbortSignal, valid: () => boolean, target?: Target, details?: Details) {
    signal.throwIfAborted();
    if (this.scope && !this.current(this.scope)) this.end();
    if (this.closed.has(request) || !valid()) throw Error(invalid);
    if (this.scope) {
      const s = this.scope;
      if (s.owner !== owner || s.request !== request || s.phase !== 'active' || s.bundle !== bundle ||
          s.details?.entryId !== details?.entryId || s.details?.voice !== details?.voice)
        throw Error('本次授权只适用于当前请求和已确认的应用。');
      return s.controller.signal;
    }
    this.notice = undefined;
    const s: Scope = { owner, request, bundle, app, token: randomUUID(), expires: this.now() + duration,
      controller: new AbortController(), valid, target, details, cursor: 0, phase: 'confirm' };
    this.scope = s;
    s.timer = setInterval(() => {
      if (this.scope === s && !this.current(s)) this.fail(request, '授权已过期或当前请求已变化，请重新确认。');
    }, 250);
    s.timer.unref();
    const abort = () => this.end(request);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        s.allow = resolve;
        s.controller.signal.addEventListener('abort', () => reject(Error(invalid)), { once: true });
        this.changed(owner);
      });
      if (!this.current(s)) throw Error(invalid);
      return s.controller.signal;
    } finally { signal.removeEventListener('abort', abort); }
  }
  bind(request: string, bundle: string, pid: unknown, window: unknown, title?: unknown) {
    const s = this.scope;
    if (!s || s.phase !== 'active' || s.request !== request || !this.current(s) || bundle !== s.bundle ||
        typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || typeof window !== 'string' || !window ||
        (s.selectedPid !== undefined && s.selectedPid !== pid) ||
        (s.target && (s.target.pid !== pid || s.target.window !== window))) {
      this.fail(request, '目标应用或窗口已变化，已停止操作。');
      throw Error('目标应用或窗口已变化，已停止操作。请重新确认结果，不要重放。');
    }
    if (!s.target) {
      s.target = { pid, window, title: typeof title === 'string' ? title.slice(0, 120) : undefined };
      this.changed(s.owner);
    }
  }
  begin(request: string, signal: AbortSignal, name: string, args: Record<string, unknown>,
        label: string | undefined, height: number | undefined, sending: boolean) {
    const s = this.scope;
    if (!s || s.request !== request || !this.current(s) || s.controller.signal !== signal ||
        s.phase !== 'active' || s.sending || s.preparing || ((s.unverified || s.needsInspection) && name !== 'mac_inspect') ||
        (name === 'mac_focus' && s.selectedPid !== undefined) ||
        (s.details && !matchesDesktopStep(s.details.plan, s.cursor, name, args, label, height, !!s.target)))
      throw Error('本次动作、内容或次数与已确认范围不一致。请重新核对，不得重放。');
    s.sending = sending;
    s.preparing = name === 'mac_focus' || (name === 'mac_input' && !sending);
  }
  completed(request: string, signal: AbortSignal, name: string, pid?: unknown) {
    const s = this.scope;
    if (!s || s.request !== request || s.controller.signal !== signal || !this.current(s)) throw Error(invalid);
    s.preparing = false;
    if (name === 'mac_focus') {
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || (s.target && pid !== s.target.pid))
        throw Error('应用身份已变化，未继续操作。');
      s.selectedPid = pid;
      s.needsInspection = true;
    }
    if (s.sending) {
      s.cursor++;
      s.sending = false;
      s.unverified = true;
    }
    if (name === 'mac_inspect') s.unverified = s.needsInspection = false;
  }

  preflightPrivacy(owner: string, requestId: string, entryId: string, app: string, bundle: string, voice: boolean) {
    if (this.closed.has(requestId) || this.scope) return;
    this.closeRequest(requestId);
    let muted = false;
    try { muted = this.privacy?.(owner) === true; } catch { /* Never claim the microphone was muted. */ }
    this.notice = { owner, expires: this.now() + duration, activity: { requestId, entryId, app, bundle,
      voice, muted, phase: 'private', token: randomUUID(), uncertain: true,
      reason: '请本人处理系统权限或受保护的界面，再重新指定窗口和操作。' } };
    this.changed(owner);
  }

  /** Called only for a typed reply from the trusted native helper. Close the
   * previous input channel synchronously, before publishing any UI update. */
  protect(request: string, generation: AbortSignal, notPosted: boolean) {
    const s = this.scope;
    if (!s || s.request !== request || s.controller.signal !== generation || !this.current(s) || s.phase !== 'active') return;
    if (notPosted) s.sending = false;
    s.preparing = false;
    const old = s.controller;
    s.phase = 'private';
    s.token = randomUUID();
    s.controller = new AbortController();
    old.abort();
    try { s.muted = this.privacy?.(s.owner) === true; } catch { s.muted = false; }
    if (s.sending || s.unverified || !s.target || !s.details || s.cursor >= s.details.plan.steps.length ||
        (s.details.voice && !s.muted)) {
      s.unverified = true;
      this.finish(s, 'private', '原操作结果或静音状态无法完整核实。请在原应用检查，勿重放。');
      return;
    }
    let finish!: (ok: boolean) => void;
    const wait = new Promise<boolean>(resolve => { finish = resolve; });
    s.recovery = { wait, finish };
    this.changed(s.owner);
  }

  async waitForDecision(request: string, signal: AbortSignal) {
    const s = this.scope;
    if (s?.request !== request || !s.recovery) return false;
    if (signal.aborted) { this.finish(s); return false; }
    const stop = () => { if (this.scope === s) this.finish(s); };
    signal.addEventListener('abort', stop, { once: true });
    try { return await s.recovery.wait; } finally { signal.removeEventListener('abort', stop); }
  }

  async recheck(owner: string, token: string,
      probe: (target: Target, bundle: string, signal: AbortSignal) => Promise<Target | undefined>) {
    const s = this.require(owner, token);
    if (s.phase !== 'private' || !s.recovery || !s.target || s.sending || s.unverified) throw Error(invalid);
    s.phase = 'checking';
    this.changed(owner);
    const signal = s.controller.signal;
    let observed;
    try { observed = await probe(s.target, s.bundle, signal); } catch { /* fail closed */ }
    if (this.scope !== s || signal.aborted || s.token !== token) throw Error(invalid);
    if (!this.current(s) || !observed || observed.pid !== s.target.pid || observed.window !== s.target.window ||
        observed.title !== s.target.title) {
      this.finish(s, 'changed', '未找到原窗口或授权已失效，未继续操作。');
      return;
    }
    s.phase = 'confirm';
    s.token = randomUUID();
    s.rechecked = true;
    s.needsInspection = true;
    s.allow = () => { s.recovery?.finish(true); s.recovery = undefined; };
    this.changed(owner);
  }
}
