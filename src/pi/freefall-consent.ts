import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FreefallActivity, FreefallSession } from './doro-mac-types';
import { actionPreview, matchesDesktopStep, type DesktopPlan } from './freefall-plan';

const duration = 120_000;
const invalid = '本次电脑操作已停止或授权已过期。请核对窗口和结果，不要重复操作。';
type Target = { pid: number; window: string; title?: string; id?: string };
// The host supplies the policy and presentation fields. Never spread a tool's args here.
type Details = {
  entryId: string; voice: boolean; plan: DesktopPlan;
  callId?: string; automatic?: boolean;
  taskId?: string; taskLabel?: string; scopeLabel?: string; modelLabel?: string;
  perception?: 'controls' | 'region' | 'window' | 'screen'; allowSensitive?: boolean;
  preauthorized?: boolean; oneShot?: boolean; calculator?: boolean;
};
type SessionGrant = {
  owner: string; identity: string; bundle: string; app: string; target: Target; token: string;
  actions: Map<string, string>; requests: Set<string>;
  task: string; taskLabel?: string; voice: boolean; callId?: string; expires: number; timer?: NodeJS.Timeout;
};
function taskKey(details: Details) {
  // A pair of click/type steps is not enough to identify a form. Bind labels
  // in order, never the values the person asks to enter on any given turn.
  const fields = details.plan.steps.filter(step => 'field' in step && step.field && step.kind === 'click')
    .map(step => step.input);
  return JSON.stringify([details.taskId, details.taskLabel, details.scopeLabel, details.voice, details.callId, details.modelLabel,
    details.perception, details.allowSensitive === true, fields]);
}
function sameTarget(a: Target, b: Target) {
  return a.pid === b.pid && a.window === b.window && a.title === b.title && a.id === b.id;
}
function canAllowInOverlay(s: Scope) {
  if (s.phase !== 'confirm' || !s.details || !s.target || !s.identity || s.rechecked ||
      s.details.allowSensitive || s.details.oneShot || s.details.perception && s.details.perception !== 'controls')
    return false;
  const { plan, calculator } = s.details;
  if (plan.launch || ('note' in plan && plan.note)) return false;
  const first = plan.steps[0];
  if (!first) return false;
  if (first.kind === 'read') return plan.steps.length === 1 && !first.input;
  if (!calculator || !plan.steps.every(step => step.kind === 'click')) return false;
  return 'calculation' in plan && !!plan.calculation || plan.steps.length === 1 && /^\d$/u.test(first.input ?? '');
}
const categories = new Map(Object.entries({
  read: '查看窗口', type: '输入文字', click: '点击', doubleClick: '双击',
  rightClick: '右击', scroll: '滚动', move: '移动鼠标', drag: '拖动', key: '按键',
  shortcut: '快捷键', open: '打开窗口',
}));

// Mixed sequences only match the same ordered sequence. Matching a category
// NEVER supplies parameters. Every step must match the new utterance.
function category(details?: Details, cursor = 0) {
  if (!details || details.oneShot || details.preauthorized || ('note' in details.plan && details.plan.note)) return;
  const { plan } = details;
  const steps = plan.steps.slice(cursor);
  if (!steps.length || steps.some(step => !categories.has(step.kind))) return;
  if (plan.steps.some(step => 'field' in step && step.field)) {
    if (cursor) return;
    return { key: 'fields', label: '聚焦并填写指定字段' };
  }
  if ('calculation' in plan && plan.calculation && steps.every(step => step.kind === 'click'))
    return { key: 'calculation', label: '运算按键和读数' };
  return {
    key: JSON.stringify(steps.map(step => step.kind)),
    label: steps.map(step => categories.get(step.kind)).join(' → '),
  };
}
type Scope = {
  identity?: string; reused?: true;
  owner: string; request: string; token: string; bundle: string; app: string; expires: number;
  controller: AbortController; valid: () => boolean; target?: Target; timer?: NodeJS.Timeout;
  details?: Details; cursor: number; phase: 'confirm' | 'active' | 'private' | 'checking';
  allow?: () => void; rechecked?: boolean; muted?: boolean;
  sending?: boolean; preparing?: boolean; unverified?: boolean; needsInspection?: boolean; selectedPid?: number;
  inFlight?: string; awaitingTarget?: boolean; completedBundles: Set<string>;
  recovery?: { wait: Promise<boolean>; finish: (ok: boolean) => void };
};
// A cross-app handoff keeps only enough to reject stale or repeated work. It
// carries no approval to the next application, even within the same utterance.
type Handoff = Pick<Scope, 'owner' | 'request' | 'identity' | 'expires' | 'completedBundles'> &
  Pick<Details, 'entryId' | 'voice' | 'callId'>;
type Notice = { owner: string; activity: FreefallActivity; expires: number };

/** An inactive notice can never authorize a tool. Tokens are rotated on every
 * private handoff and recheck, and have no meaning outside this host instance. */
export class FreefallConsent {
  private scope?: Scope;
  private handoff?: Handoff;
  private notice?: Notice;
  private closed = new Set<string>();
  private privacy?: (owner: string) => boolean;

  private grant?: SessionGrant;
  constructor(private now: () => number, private changed: (owner: string) => void,
              private identity?: (owner: string) => string | undefined) {}

  private clearGrant() {
    clearTimeout(this.grant?.timer);
    this.grant = undefined;
  }
  private currentGrant(owner: string) {
    const grant = this.grant;
    if (grant?.owner !== owner) return;
    const at = this.now();
    if (this.identity?.(owner) === grant.identity && at < grant.expires && at >= grant.expires - duration) return grant;
    this.clearGrant();
  }
  session(owner: string): FreefallSession | undefined {
    const grant = this.currentGrant(owner);
    if (!grant) return;
    const { token, app, target, actions, expires, taskLabel } = grant;
    const view = { token, app, title: target.title, actions: [...actions.values()], expiresAt: expires, taskLabel };
    return view;
  }
  /** Called only after the host accepts a new user-authored Personal turn.
   * Already queued text, restored work and tool calls cannot enroll themselves. */
  admit(owner: string, request: string) {
    if (request && !this.closed.has(request)) this.currentGrant(owner)?.requests.add(request);
  }
  forget(owner: string) {
    if (this.grant?.owner !== owner) return;
    this.clearGrant();
    this.changed(owner);
  }
  invalidate(owner: string) {
    this.takeOver(owner, true);
  }
  revoke(owner: string, token: string) {
    if (!token || this.currentGrant(owner)?.token !== token) throw Error(invalid);
    this.invalidate(owner);
  }
  observe(owner: string, bundle: string, target?: Target) {
    const grant = this.currentGrant(owner);
    if (grant && (grant.bundle !== bundle || !target || !sameTarget(grant.target, target))) this.forget(owner);
  }
  private remember(s: Scope) {
    const action = category(s.details, s.cursor);
    if (!s.target || !s.identity || !s.details || !action || !this.current(s)) throw Error(invalid);
    const previous = this.currentGrant(s.owner);
    const actions = previous?.actions ?? new Map<string, string>();
    actions.set(action.key, action.label);
    this.clearGrant();
    const grant: SessionGrant = { owner: s.owner, identity: s.identity, bundle: s.bundle, app: s.app,
      task: taskKey(s.details), taskLabel: s.details.taskLabel, voice: s.details.voice, callId: s.details.callId, expires: s.expires,
      target: { ...s.target }, token: randomUUID(), actions, requests: new Set() };
    this.grant = grant;
    grant.timer = setTimeout(() => {
      if (this.grant === grant) this.forget(grant.owner);
    }, grant.expires - this.now());
    grant.timer.unref();
  }

  setPrivacyHandler(handler: (owner: string) => boolean) { this.privacy = handler; }

  private current(s: Scope) {
    const at = this.now();
    return this.scope === s && !s.controller.signal.aborted && s.valid() &&
      this.identity?.(s.owner) === s.identity && at < s.expires && at >= s.expires - duration;
  }

  private projection(s: Scope): FreefallActivity {
    return {
      token: s.token, app: s.app, bundle: s.bundle, title: s.target?.title, phase: s.phase, expiresAt: s.expires,
      ...(canAllowInOverlay(s) && { allowOnce: true as const }),
      ...(s.phase === 'confirm' && s.identity && s.target && { similarAction: category(s.details, s.cursor)?.label }),
      ...(s.details && { taskLabel: s.details.taskLabel, scopeLabel: s.details.scopeLabel,
        modelLabel: s.details.modelLabel, perception: s.details.perception, allowSensitive: s.details.allowSensitive }),
      ...(s.reused && { reused: true as const }),
      requestId: s.request, entryId: s.details?.entryId, voice: s.details?.voice,
      ...(s.details && (s.phase === 'confirm' || s.phase === 'active') && actionPreview(s.details.plan, s.rechecked ? s.cursor : 0)),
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
    if (s?.request === request && s.phase === 'active' && s.target && this.current(s)) return { ...s.target };
  }
  active(request: string) {
    const s = this.scope;
    return s?.request === request && s.phase === 'active' && this.current(s);
  }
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
    this.grant?.requests.delete(s.request);
    if (phase || s.inFlight || s.awaitingTarget || s.unverified || s.needsInspection) this.clearGrant();
    clearInterval(s.timer);
    this.closeRequest(s.request);
    if (phase) {
      const activity = { ...this.projection(s), phase, token: randomUUID(), reason, allowOnce: undefined, similarAction: undefined };
      // An irrevocable stop notice must never retain the user's typed payload.
      delete activity.input;
      this.notice = { owner: s.owner, activity, expires: this.now() + duration };
    }
    s.controller.abort();
    s.recovery?.finish(false);
    this.changed(s.owner);
  }
  private closeRequest(request: string) {
    // Includes accepted speech turns that have not reached the first tool yet.
    // Dropping older ids on a long call would let a late callback open them again.
    this.closed.add(request);
    if (this.handoff?.request === request) this.handoff = undefined;
  }
  end(request?: string) {
    if (this.handoff && (!request || request === this.handoff.request)) this.closeRequest(this.handoff.request);
    if (request) this.grant?.requests.delete(request);
    else if (this.grant) this.forget(this.grant.owner);
    const s = this.scope;
    if (s && (!request || request === s.request)) this.finish(s);
    if (!request) this.notice = undefined;
  }
  endVoice(owner: string, requests: Iterable<string>, callId?: string) {
    const s = this.scope;
    const closed = new Set(requests);
    for (const request of closed) {
      this.closeRequest(request);
      this.grant?.requests.delete(request);
    }
    const handoff = this.handoff;
    if (handoff?.owner === owner && handoff.voice && (!callId || callId === handoff.callId || closed.has(handoff.request)))
      this.closeRequest(handoff.request);
    if (s?.owner === owner && s.details?.voice && (!callId || callId === s.details.callId || closed.has(s.request)))
      this.takeOver(owner, true);
    if (this.grant?.owner === owner && this.grant.voice && (!callId || callId === this.grant.callId))
      this.forget(owner);
  }
  /** Release the old device generation before the host identifies another target.
   * The host separately checks that the user actually requested that target. */
  switchTarget(request: string) {
    const s = this.scope;
    if (!s || s.request !== request || s.phase !== 'active' || !s.target || !s.details || !this.current(s) ||
        s.inFlight || s.awaitingTarget || s.unverified || s.needsInspection || s.cursor !== s.details.plan.steps.length) return false;
    this.scope = undefined;
    this.clearGrant();
    clearInterval(s.timer);
    s.completedBundles.add(s.bundle);
    this.handoff = { owner: s.owner, request, identity: s.identity, expires: s.expires, completedBundles: s.completedBundles,
      entryId: s.details.entryId, voice: s.details.voice, callId: s.details.callId };
    s.controller.abort();
    this.changed(s.owner);
    return true;
  }
  fail(request: string, reason: string) {
    const s = this.scope;
    if (s?.request === request) this.finish(s, 'changed', reason);
  }
  takeOver(owner: string, cancelPending = false) {
    const s = this.scope;
    if (this.handoff?.owner === owner) {
      this.closeRequest(this.handoff.request);
      this.changed(owner);
      return true;
    }
    if (!s && this.grant?.owner === owner) { this.forget(owner); return true; }
    if (!s || owner !== s.owner) return false;
    if (s.phase !== 'active') {
      // A spoken takeover cancels an outstanding approval as well as live input.
      if (!cancelPending && s.phase !== 'confirm' && !this.currentGrant(owner)) return false;
      this.clearGrant();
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

  answer(owner: string, token: string, action: 'freefallAllow' | 'freefallStop' | 'freefallDismiss', allowSimilar = false) {
    if (action === 'freefallDismiss' && this.notice?.owner === owner && token === this.notice.activity.token) {
      this.notice = undefined;
      this.changed(owner);
      return;
    }
    const s = this.require(owner, token);
    if (action === 'freefallStop') {
      if (s.phase === 'active') this.takeOver(owner);
      else { this.clearGrant(); this.finish(s); }
      return;
    }
    if (action === 'freefallDismiss') {
      if (s.phase === 'active') throw Error(invalid);
      this.clearGrant();
      this.finish(s);
      return;
    }
    if (action !== 'freefallAllow' || s.phase !== 'confirm' || !s.allow) throw Error(invalid);
    if (allowSimilar) this.remember(s);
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
    if (!owner || !request || !bundle || !app || this.closed.has(request) || !valid() ||
        (details && (!details.entryId || !details.plan.steps.length)) ||
        (target && (!Number.isSafeInteger(target.pid) || target.pid <= 0 || !target.window))) throw Error(invalid);
    if (this.scope) {
      const s = this.scope;
      if (s.owner !== owner || s.request !== request || s.phase !== 'active')
        throw Error('本次授权只适用于当前请求和已确认的应用。');
      if (s.bundle !== bundle || s.app !== app || (target && (!s.target || !sameTarget(target, s.target))) ||
          !isDeepStrictEqual(s.details, details)) {
        this.fail(request, '任务、窗口或权限已变化，请重新核对操作。');
        throw Error(invalid);
      }
      return s.controller.signal;
    }
    const identity = this.identity?.(owner);
    const handoff = this.handoff;
    const at = this.now();
    if (handoff) {
      if (request !== handoff.request) this.closeRequest(handoff.request);
      else if (!details || handoff.owner !== owner || handoff.identity !== identity || handoff.voice !== details.voice ||
          handoff.callId !== details.callId ||
          handoff.entryId !== details.entryId || handoff.completedBundles.has(bundle) ||
          at >= handoff.expires || at < handoff.expires - duration) {
        this.closeRequest(request);
        throw Error(invalid);
      }
    }
    this.handoff = undefined;
    this.notice = undefined;
    this.observe(owner, bundle, target);
    if (this.grant && (this.grant.owner !== owner || this.grant.app !== app ||
        !details || this.grant.task !== taskKey(details))) this.clearGrant();
    const grant = this.currentGrant(owner);
    const action = category(details);
    // Consume the new request id once, before exposing any control or title.
    const reuse = !!(grant?.requests.delete(request) && action && grant.actions.has(action.key) && target);
    // A screen permission may skip a separate read prompt. It never activates
    // keyboard/mouse access, app launch or even a read of a named note.
    const read = details?.preauthorized === true;
    if (read && (!target || !identity || details.oneShot || details.plan.launch ||
        ('note' in details.plan && details.plan.note) ||
        !details.plan.steps.every(step => step.kind === 'read' || step.kind === 'capture'))) throw Error(invalid);
    // Automatic execution reuses the existing desktop setting for one
    // bound turn. It never creates a reusable grant.
    const automatic = details?.automatic === true;
    const s: Scope = { identity, owner, request, bundle, app, token: randomUUID(),
      expires: grant?.expires ?? (handoff?.request === request ? handoff.expires : at + duration),
      completedBundles: handoff?.request === request ? handoff.completedBundles : new Set(),
      controller: new AbortController(), valid, target: target && { ...target }, details: structuredClone(details),
      cursor: 0, phase: reuse || read || automatic ? 'active' : 'confirm' };
    if (reuse) s.reused = true;
    this.scope = s;
    s.timer = setInterval(() => {
      if (this.scope !== s || this.current(s)) return;
      const expired = this.now() >= s.expires && s.valid() && s.phase === 'active';
      this.finish(s, 'changed', expired ? '本次操作已超时，请先核对结果。' :
        '授权已过期或当前请求已变化，请重新确认。');
    }, 250);
    s.timer.unref();
    if (reuse || read || automatic) {
      this.changed(owner);
      if (!this.current(s)) throw Error(invalid);
      return s.controller.signal;
    }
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
        (s.target && (s.target.pid !== pid || s.target.window !== window ||
          ((s.awaitingTarget || title !== undefined) &&
            (typeof title === 'string' ? title.slice(0, 120) : undefined) !== s.target.title)))) {
      this.fail(request, '目标应用或窗口已变化，已停止操作。');
      throw Error('目标应用或窗口已变化，已停止操作。请重新确认结果，不要重放。');
    }
    // A successful read by itself is insufficient. Advance only after the host
    // has bound the response to the approved process, window and title.
    if (s.awaitingTarget) {
      const step = s.details?.plan.steps[s.cursor];
      if (step?.kind === 'read' || step?.kind === 'open') s.cursor++;
      s.unverified = s.needsInspection = s.awaitingTarget = false;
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
        s.phase !== 'active' || s.inFlight || s.awaitingTarget || ((s.unverified || s.needsInspection) && name !== 'mac_inspect') ||
        (s.details?.preauthorized && name !== 'mac_inspect' && name !== 'mac_screenshot') ||
        (name === 'mac_focus' && s.selectedPid !== undefined) ||
        (s.details && !matchesDesktopStep(s.details.plan, s.cursor, name, args, label, height, !!s.target)))
      throw Error('本次动作、内容或次数与已确认范围不一致。请重新核对，不得重放。');
    s.inFlight = name;
    s.sending = sending;
    s.preparing = name === 'mac_focus' || (name === 'mac_input' && !sending);
  }
  completed(request: string, signal: AbortSignal, name: string, pid?: unknown, verified = false) {
    const s = this.scope;
    if (!s || s.request !== request || s.controller.signal !== signal || s.inFlight !== name ||
        !this.current(s) || s.phase !== 'active') throw Error(invalid);
    s.inFlight = undefined;
    s.preparing = false;
    if (name === 'mac_focus') {
      if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || (s.target && pid !== s.target.pid))
        throw Error('应用身份已变化，未继续操作。');
      s.selectedPid = pid;
      s.needsInspection = true;
    }
    if (s.sending || name === 'mac_note') {
      s.cursor++;
      s.sending = false;
      s.unverified = !verified || (name !== 'mac_note' && name !== 'mac_insert');
    }
    if (name === 'mac_inspect') s.awaitingTarget = true;
  }

  preflightPrivacy(owner: string, requestId: string, entryId: string, app: string, bundle: string, voice: boolean) {
    if (this.closed.has(requestId) || this.scope) return;
    this.forget(owner);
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
    this.clearGrant();
    if (notPosted) s.sending = false;
    s.inFlight = undefined;
    s.preparing = false;
    const old = s.controller;
    s.phase = 'private';
    s.token = randomUUID();
    s.controller = new AbortController();
    old.abort();
    try { s.muted = this.privacy?.(s.owner) === true; } catch { s.muted = false; }
    if (s.sending || s.unverified || !s.target || !s.details || s.details.oneShot ||
        s.details.preauthorized || s.cursor >= s.details.plan.steps.length ||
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
    try { observed = await probe({ ...s.target }, s.bundle, signal); } catch { /* fail closed */ }
    if (this.scope !== s || signal.aborted || s.token !== token) throw Error(invalid);
    if (!this.current(s) || !observed || !sameTarget(s.target, observed)) {
      this.finish(s, 'changed', '未找到原窗口或授权已失效，未继续操作。');
      return;
    }
    s.phase = 'confirm';
    s.token = randomUUID();
    s.rechecked = true;
    s.reused = undefined;
    s.needsInspection = true;
    s.allow = () => { s.recovery?.finish(true); s.recovery = undefined; };
    this.changed(owner);
  }
}
