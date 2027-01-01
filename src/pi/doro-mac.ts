import { isPerceptionRequest, ScreenPerception, type PerceptionModel } from './screen-perception';
import { runMacNote, validateMacNote } from './mac-note';
import type { VoiceDesktopPlan } from './freefall-voice';
import { calculateDesktop, desktopDisplay, verifyDesktopDisplay } from './freefall-calculate';
import { focusField, typedField, verifiedField, type FieldWrite } from './freefall-fields';
import { arithmeticButton } from './freefall-arithmetic';
import { desktopNotePlan, desktopPlan } from './freefall-plan';
import { ComputerStopUnknown } from './computer-launch';
import { FreefallConsent, stopDesktopIntent, allowedDesktopAction, applicationNameInRequest, namedApplication,
  matchesVoiceApp, voiceActionAllowed, voiceLaunchAllowed, voiceWindowPlan, freefallStatus, freefallRevision, requireFreefall, safeDesktopControl } from './freefall';
import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DoroFolder } from './doro-folder';
import { DoroTriggers, type TriggerHost } from './doro-triggers';
import { ChatSignals, chatSources } from './doro-chat-signals';
import type { WatchSource } from './doro-mac-types';
import { MacReceipts } from './mac-receipts';
import { validatePointer } from './computer-input';
import type { DatabaseSync } from 'node:sqlite';
import { crossRead } from './mac-cross-read';
import { nativeWindow } from './doro-native';
import { runMacApp, type MacAppAction } from './mac-apps';
import {
  checkMacAction,
  defaultMacPolicy,
  patchMacPolicy,
  restoreMacPolicy,
  LEGACY_MAC_POLICY_KEYS,
} from './doro-mac-policy';
import { foregroundIssues, type ForegroundIssue, type MacForegroundActivity, type MacState, type MacSettingAction } from './doro-mac-types';
import type { DoroBriefService } from './doro-brief';
import { FreefallTicket, type TicketProvider, type TicketVoiceTurn } from './freefall-ticket';

const appIds = {
  TextEdit: 'com.apple.TextEdit',
  Calculator: 'com.apple.calculator',
  Preview: 'com.apple.Preview',
};
function hasLegacyPolicyKeys(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return LEGACY_MAC_POLICY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(value, key));
}
const labels: Record<string, string> = {
  mail_list: '查看邮件摘要',
  mail_draft: '打开邮件草稿',
  mac_cross_read: '跨应用核对窗口',
  mac_inspect: '查看目标窗口',
  mac_apps: '查找本机应用',
  mac_focus: '选择目标应用',
  mac_input: '操作目标窗口',
  mac_note: '核对指定笔记及末尾内容',
  mac_screenshot: '查看窗口截图',
  mac_insert: '追加并核对文字',
  mac_press: '操作当前窗口',
};
type Stored = Pick<MacState, 'sharedDesktop' | 'policy' | 'paused' | 'lastAction'>;
type DesktopTarget = { bundleId: string; pid: number; window: string; title?: string };
export type DesktopRuntime = {
  voicePlan?: VoiceDesktopPlan;
  taskId?: string;
  callId?: string;
  automatic?: boolean;
  model?: PerceptionModel;
  expectedTarget?: DesktopTarget & { display?: string };
  verified?: (result: DesktopTarget & { value: number; subtotal?: number }) => void;
  note?: { app?: string; action: 'append' | 'check'; text: string; title: string; folder?: string; account?: string };
};
type Control = {
  request: string;
  at: number;
  pid: unknown;
  window: unknown;
  targetId?: string;
  observed?: Record<string, unknown>;
  frontmost?: boolean;
  foregroundIdentity?: boolean;
  bounds?: { width: number; height: number };
  elements: { id: string; canPress?: boolean; canSet?: boolean; label?: string; x?: number; y?: number }[];
};
type ForegroundTarget = {
  request: string;
  owner: string;
  pid: number;
  window: string;
  bundleId: string;
  controller: AbortController;
  valid: () => boolean;
  matterId?: string;
  taskId?: string;
};
type ForegroundOrigin = Omit<ForegroundTarget, 'controller'>;
const foregroundErrors: Record<ForegroundIssue, string> = {
  permission: '缺少辅助功能或输入监控权限，本次前台操作已停止。',
  locked: '当前桌面已锁定或不可用，本次前台操作已停止。',
  changed: '前台窗口已变化，本次操作已停止。请核对结果，禁止重放。',
  expired: '已超过前台操作时限。请核对操作结果。',
  unavailable: '无法核实前台状态，本次操作已停止。',
  stopped: '本次前台操作已停止。',
  restarted: '应用曾退出，前台操作已停止。请核对操作结果。',
};

// These are Host decisions, never model/tool inputs. Check before translating
// mac_press or selecting a target so unsupported fields cannot disappear.
function rejectGrants(args: Record<string, unknown>) {
  for (const key of ['allowSensitive', 'screenPerception', 'perceptionOnly', 'preauthorized',
    'allowSimilar', 'freefall', 'freefallPrivacy', 'marker', 'model', 'modelLabel', 'authorized', 'automatic', 'callId'])
    if (Object.hasOwn(args, key)) throw Error('授权与模型去向仅由本人设置，工具不能代为指定。');
}

function foregroundIssue(result: Record<string, unknown>): ForegroundIssue | undefined {
  const issue = result.foregroundBlocked;
  return foregroundIssues.find(candidate => candidate === issue);
}

export class DoroMac {
  readonly freefall: FreefallConsent;
  private readonly tickets: FreefallTicket;
  readonly perception: ScreenPerception;
  private personalEpoch = 0;
  private screenEpoch = 0;
  private computing?: AbortSignal;
  private field?: { consent: AbortSignal; write: FieldWrite };
  private digit?: { consent: AbortSignal; expected?: number; verified?: boolean };
  private privacy?: (owner: string) => boolean;
  private busy?: AbortController;
  private foreground?: ForegroundTarget & { marker: number };
  private waiting?: ForegroundTarget & { resuming?: boolean };
  private target?: Control;
  // A selected process survives re-inspection, never an owner/request change.
  // An unresolved selection cannot silently redirect inspection to the user's app.
  private selection?: { owner: string; request: string; bundleId: string; pid?: number };
  private windows = new Set<string>();
  private pollAt = 0;
  private polling?: Promise<void>;
  private pollingControl?: AbortController;
  private sessionUnavailable = false;
  private pendingArrival?: { owner: string; arrival: { count: number; types: string[] } };
  private revision = 0;
  readonly folder: DoroFolder;
  private lease?: { request: string; valid: () => boolean; at: number };
  private readonly writes: MacReceipts;
  private chats: ChatSignals;
  readonly triggers?: DoroTriggers;
  constructor(
    private db: DatabaseSync,
    private briefs: DoroBriefService,
    private ownerAllowed: (owner: string) => boolean,
    private now: () => number = Date.now,
    private ax = nativeWindow,
    private application = runMacApp,
    triggerHost?: TriggerHost,
    private changed?: (owner: string) => void,
    private identity?: (owner: string) => string | undefined,
    ticketProviders?: readonly TicketProvider[],
  ) {
    this.perception = new ScreenPerception(now, owner => this.changed?.(owner));
    this.freefall = new FreefallConsent(now, owner => this.changed?.(owner), identity);
    this.tickets = new FreefallTicket(now, (...args) => this.ax(...args), owner => {
      const policy = this.policy(owner);
      return policy.foreground === true && policy.control === 'interact' && this.allowed(owner);
    }, owner => this.changed?.(owner), ticketProviders, owner => this.privacy?.(owner));
    if (triggerHost) this.triggers = new DoroTriggers(db, triggerHost);
    this.db.exec('CREATE TABLE IF NOT EXISTS doro_mac(owner TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT');
    this.db.exec(`CREATE TABLE IF NOT EXISTS mac_foreground_activity(
      owner TEXT NOT NULL, requestId TEXT NOT NULL, matterId TEXT, taskId TEXT,
      state TEXT NOT NULL, at INTEGER NOT NULL, issue TEXT, PRIMARY KEY(owner,requestId)
    ) STRICT`);
    this.db.prepare(`UPDATE mac_foreground_activity SET state='blocked', issue='restarted', at=?
      WHERE state IN ('preparing','active','waiting')`).run(this.now());
    this.chats = new ChatSignals(db);
    this.folder = new DoroFolder(db);
    this.writes = new MacReceipts(db);
    this.migrateLegacyPolicies();
  }
  // Old stored policies may still contain removed calendar grants. Strip only those
  // legacy keys, keep every other choice, and write the sanitized policy back.
  private migrateLegacyPolicies() {
    const rows = this.db.prepare('SELECT owner,data FROM doro_mac').all();
    for (const row of rows) {
      try {
        const state = JSON.parse(String(row.data));
        if (typeof state.paused !== 'boolean' || !hasLegacyPolicyKeys(state.policy)) continue;
        this.put(String(row.owner), {
          policy: restoreMacPolicy(state.policy),
          sharedDesktop: state.sharedDesktop === true,
          paused: state.paused,
          lastAction: state.lastAction,
        });
      } catch {
        /* invalid stored preferences fall back to no access on read */
      }
    }
  }
  private get(owner: string): Stored {
    const saved = this.db.prepare('SELECT data FROM doro_mac WHERE owner=?').get(owner);
    if (saved) {
      try {
        const state = JSON.parse(String(saved.data));
        if (typeof state.paused === 'boolean') {
          const clean: Stored = {
            policy: restoreMacPolicy(state.policy),
            sharedDesktop: state.sharedDesktop === true,
            paused: state.paused,
            lastAction: state.lastAction,
          };
          if (hasLegacyPolicyKeys(state.policy)) this.put(owner, clean);
          return clean;
        }
      } catch {
        /* invalid stored preferences fall back to no access */
      }
    }
    return { policy: defaultMacPolicy(), paused: false };
  }
  private put(owner: string, state: Stored) {
    this.db
      .prepare('INSERT OR REPLACE INTO doro_mac(owner,data) VALUES(?,?)')
      .run(owner, JSON.stringify(state));
  }
  private allowed(owner: string) {
    return !this.sessionUnavailable && this.ownerAllowed(owner);
  }
  /** Lock and suspend are temporary. Never overwrite the user's persistent pause setting. */
  setSessionUnavailable(unavailable: boolean) {
    if (this.sessionUnavailable === unavailable) return;
    this.sessionUnavailable = unavailable;
    this.pollAt = 0;
    if (unavailable) {
      this.cancel();
      this.pollingControl?.abort();
      this.cancelBrief();
    }
  }
  policy(owner: string) {
    if (!this.allowed(owner)) return defaultMacPolicy();
    const state = this.get(owner);
    return state.paused ? defaultMacPolicy() : state.policy;
  }
  paused(owner:string) { return !this.allowed(owner) || this.get(owner).paused; }
  canReadChat(owner:string) { return !this.paused(owner) && this.get(owner).policy.control !== 'off' && !this.busy; }
  shared(owner: string) {
    if (!this.allowed(owner)) return false;
    const s = this.get(owner);
    return !!s.sharedDesktop && !s.paused && s.policy.control === 'interact';
  }
  private noteForeground(session: ForegroundOrigin, state: MacForegroundActivity['state'], issue?: ForegroundIssue) {
    this.db.prepare(`INSERT INTO mac_foreground_activity VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(owner,requestId) DO UPDATE SET state=excluded.state,at=excluded.at,issue=excluded.issue`)
      .run(session.owner, session.request, session.matterId ?? null, session.taskId ?? null, state, this.now(), issue ?? null);
    this.changed?.(session.owner);
  }
  private foregroundActivity(owner: string, request?: string): MacForegroundActivity | undefined {
    const row = request
      ? this.db.prepare('SELECT * FROM mac_foreground_activity WHERE owner=? AND requestId=?').get(owner, request)
      : this.db.prepare('SELECT * FROM mac_foreground_activity WHERE owner=? ORDER BY at DESC,rowid DESC LIMIT 1').get(owner);
    return row && this.activityView(row);
  }
  activities(owner: string, matterId: string) {
    if (!this.allowed(owner)) return [];
    return this.db.prepare(`SELECT * FROM mac_foreground_activity WHERE owner=? AND matterId=?
      ORDER BY at DESC,rowid DESC LIMIT 20`).all(owner, matterId).map(row => this.activityView(row));
  }
  private activityView(row: Record<string, unknown>): MacForegroundActivity {
    return {
      requestId: String(row.requestId), state: row.state as MacForegroundActivity['state'], at: Number(row.at),
      ...(typeof row.matterId === 'string' && { matterId: row.matterId }),
      ...(typeof row.taskId === 'string' && { taskId: row.taskId }),
      ...(typeof row.issue === 'string' && { issue: row.issue as ForegroundIssue }),
    };
  }
  setFreefallPrivacyHandler(handler: (owner: string) => boolean) {
    this.privacy = handler;
    this.freefall.setPrivacyHandler(handler);
  }
  takeOverFreefall(owner: string, text?: string) {
    if (!this.allowed(owner) || (text !== undefined && !stopDesktopIntent(text))) return false;
    const reading = this.perception.stop(owner);
    const ticket = this.tickets.takeOver(owner);
    return this.freefall.takeOver(owner, true) || reading || ticket;
  }
  activity(owner: string) {
    const baseline = this.perception.activity(owner) ?? this.freefall.activity(owner);
    if (baseline && !['stopped', 'changed'].includes(baseline.phase)) return baseline;
    return this.tickets.activity(owner) ?? baseline;
  }
  ticketPermission(owner: string) { return this.tickets.permission(owner); }
  ticketVoice(turn: TicketVoiceTurn) {
    const owner = turn.ownerId;
    if (this.busy || this.foreground || this.waiting || this.freefall.view(owner) || this.perception.active(owner) ||
        ['private', 'checking', 'stopping'].includes(this.freefall.activity(owner)?.phase ?? '')) return;
    const revision = this.revision;
    const personal = this.personalEpoch;
    const identity = this.identity?.(owner);
    const current = () => revision === this.revision && personal === this.personalEpoch && this.identity?.(owner) === identity;
    return this.tickets.voice({ ...turn, valid: () => current() && turn.valid(),
      recheckValid: turn.recheckValid && (() => current() && turn.recheckValid!()) });
  }
  endVoice(owner: string, requests: Iterable<string>, callId?: string, stopOnly = false) {
    const ids = new Set(requests);
    this.tickets.endVoice(owner, callId, stopOnly);
    this.perception.forget(owner);
    this.freefall.endVoice(owner, ids, callId);
    for (const request of ids) this.perception.end(request);
    if (this.perception.activity(owner)?.voice) this.perception.stop(owner);
  }
  /** A model or route change cancels Personal only, including a pending probe.
   * A Work task may still hold its own background-only desktop lease. */
  invalidateDesktop(owner: string) {
    this.personalEpoch++;
    this.perception.stop(owner);
    this.tickets.invalidate(owner);
    this.freefall.invalidate(owner);
  }
  private privateSignal(reply: Record<string, unknown>) {
    return reply.freefallPrivacy === 'protected' || reply.foregroundBlocked === 'permission';
  }
  private sensitive(owner: string) {
    return { allowSensitive: this.policy(owner).allowSensitive === true };
  }
  private async controlNative(owner: string, request: string, ...params: Parameters<typeof nativeWindow>) {
    const generation = this.freefall.signal(request);
    if (this.freefall.owns(request) && (!generation || !this.freefall.active(request)))
      throw Error('电脑操作已停止，请重新核对目标。');
    if (generation && params[0] !== 'status') params[1] = { ...params[1], ...this.sensitive(owner) };
    const reply = await this.ax(...params);
    // Only native return values are trusted. No UI text, model-produced parameter,
    // web content, or thrown error message can synthesize a private handoff.
    if (generation && this.privateSignal(reply)) {
      this.freefall.protect(request, generation, reply.notPosted === true);
      throw Error('受保护的步骤已交给本人。不得重试操作、索取私密信息或自动恢复。');
    }
    return reply;
  }
  private endForeground(issue?: ForegroundIssue, record = true) {
    const session = this.foreground;
    this.foreground = undefined;
    session?.controller.abort();
    if (record && session) this.noteForeground(session, issue ? 'blocked' : 'released', issue);
    if (session && issue && this.freefall.active(session.request))
      this.freefall.fail(session.request, foregroundErrors[issue]);
  }
  private expireWhenInvalid(session: ForegroundTarget) {
    // Host failures can invalidate a turn before its settled event is emitted.
    const timer = setInterval(() => {
      if (!session.valid() || !this.allowed(session.owner)) this.releaseRequest(session.request, 'stopped');
    }, 500);
    timer.unref();
    session.controller.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  }
  private clearWaiting(issue?: ForegroundIssue) {
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.controller.abort();
    if (waiting) this.noteForeground(waiting, issue ? 'blocked' : 'released', issue);
  }
  private yieldToUser() {
    const session = this.foreground;
    if (!session) return;
    if (this.freefall.active(session.request)) {
      this.freefall.takeOver(session.owner);
      return;
    }
    this.endForeground(undefined, false);
    this.busy?.abort();
    this.lease = undefined;
    this.target = undefined;
    if (!session.valid() || !this.allowed(session.owner)) {
      this.noteForeground(session, 'blocked', 'stopped');
      return;
    }
    this.waiting = { ...session, controller: new AbortController() };
    this.noteForeground(session, 'waiting');
    this.expireWhenInvalid(this.waiting);
    this.put(session.owner, {
      ...this.get(session.owner),
      lastAction: { at: this.now(), label: '已让出前台，等待连续空闲 30 秒' },
    });
  }
  private async resumeWhenIdle(signal: AbortSignal): Promise<Record<string, unknown>> {
    const target = this.waiting;
    if (!target || target.resuming) throw Error('正在等待电脑空闲。');
    target.resuming = true;
    const { controller, owner, request, valid, pid, window, bundleId } = target;
    const watch = AbortSignal.any([signal, controller.signal]);
    try {
      // Do not hold the shared desktop lock while the user is active.
      for (;;) {
        const idle = await this.ax('waitForIdle', {}, watch);
        watch.throwIfAborted();
        if (!valid() || !this.allowed(owner) || this.waiting !== target)
          throw Error('本次前台操作已停止。');
        const issue = foregroundIssue(idle);
        if (issue) {
          this.clearWaiting(issue);
          throw Error(foregroundErrors[issue]);
        }
        if (idle.idle === true) break;
        if (idle.stillBusy !== true) throw Error('无法核实电脑空闲状态，已停止前台操作。');
      }
      // Let another Work session finish its observed step. Native preparation
      // rechecks the full idle interval even if that step takes a while.
      while (this.busy || (this.lease && this.lease.request !== request &&
          this.lease.valid() && this.now() - this.lease.at < 45000))
        await delay(100, undefined, { signal: watch });
      watch.throwIfAborted();
      const state = this.get(owner);
      if (!valid() || !this.allowed(owner) || !state.policy.foreground || state.paused)
        throw Error('当前不允许前台操作。');
      this.busy = controller;
      const snapshot = await this.ax('inspect', { pid, window, bundleId }, watch).catch(error => {
        if (this.waiting === target && !watch.aborted) this.clearWaiting('changed');
        throw error;
      });
      watch.throwIfAborted();
      if (!valid() || !this.allowed(owner) || snapshot.pid !== pid ||
          snapshot.window !== window || snapshot.bundleId !== bundleId || snapshot.foregroundIdentity === false) {
        this.clearWaiting('changed');
        throw Error('接管后窗口已变化，已停止操作。请核对结果，禁止重放。');
      }
      this.selection = { owner, request, pid, bundleId };
      this.windows = new Set([window]);
      this.target = undefined;
      this.lease = undefined;
      this.waiting = undefined;
      const prepared = await this.prepareForeground(target, watch, true);
      watch.throwIfAborted();
      this.put(owner, { ...this.get(owner), lastAction: { at: this.now(), label: '电脑已空闲，已重新核对前台窗口' } });
      return {
        ...prepared, resumedAfterIdle: true,
        next: '已恢复原窗口。上一步可能已部分完成，请先 mac_inspect 核对效果，只做未完成的步骤，禁止重放。',
      };
    } catch (error) {
      if (this.waiting && this.waiting !== target && this.waiting.request === request && !signal.aborted) {
        if (this.busy === controller) this.busy = undefined;
        controller.abort();
        return this.resumeWhenIdle(signal);
      }
      throw error;
    } finally {
      if (this.waiting === target) this.clearWaiting(watch.aborted ? 'stopped' : 'unavailable');
      if (this.busy === controller) this.busy = undefined;
      controller.abort();
    }
  }
  private async prepareForeground(target: ForegroundOrigin, signal: AbortSignal, afterIdle = false) {
    const { owner, request, pid, window, bundleId, valid, matterId, taskId } = target;
    const controller = new AbortController();
    const marker = randomInt(1, 2 ** 44);
    const session = { owner, request, pid, window, bundleId, valid, matterId, taskId, marker, controller };
    this.foreground = session;
    this.noteForeground(session, 'preparing');
    this.expireWhenInvalid(session);
    let ready = false;
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 12000);
    try {
      // Keep observing between model calls. A late result from an old listener
      // must never pause a newer request or restore a revoked grant.
      await new Promise<void>((resolve, reject) => {
        const stopped = (error: unknown, user: boolean, issue: ForegroundIssue) => {
          if (!ready) reject(error);
          if (this.foreground !== session || controller.signal.aborted) return;
          if (user) return this.yieldToUser();
          this.endForeground(issue);
          if (ready) {
            this.target = undefined;
            this.busy?.abort();
          }
        };
        this.controlNative(owner, request, 'watchInput', { marker, pid, window, bundleId }, controller.signal, () => {
          if (controller.signal.aborted || this.foreground !== session) return;
          ready = true;
          resolve();
        }).then(
          (result) => {
            const issue = foregroundIssue(result) ?? 'unavailable';
            stopped(Error(foregroundErrors[issue]), result.interrupted === true, issue);
          },
          (error) => stopped(error, false, 'unavailable'),
        );
      });
      clearTimeout(timeout);
      signal.throwIfAborted();
      controller.signal.throwIfAborted();
      if (!valid() || !this.allowed(owner)) throw Error('当前电脑操作已取消。');
      const result = await this.controlNative(owner, request,
        'startForeground', { pid, window, bundleId, marker, ...(afterIdle && { afterIdle: true }) }, controller.signal,
      );
      if (result.interrupted === true && this.foreground === session) this.yieldToUser();
      const issue = foregroundIssue(result);
      if (issue) {
        if (this.foreground === session) this.endForeground(issue);
        throw Error(foregroundErrors[issue]);
      }
      if (result.ok !== true || result.prepared !== true) throw Error('未能确认前台窗口，未投递输入。');
      controller.signal.throwIfAborted();
      this.noteForeground(session, 'active');
      return {
        prepared: true, inputSent: false, verified: false,
        next: '仅已准备前台窗口，未点击或输入。请重新 mac_inspect 核对窗口，再按新位置操作。',
      };
    } catch (error) {
      if (this.foreground === session) this.endForeground(signal.aborted ? 'stopped' : 'unavailable');
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }
  releaseRequest(request: string, issue?: ForegroundIssue) {
    if (issue && this.freefall.owns(request)) this.freefall.end();
    else this.freefall.end(request);
    this.releaseDevices(request, issue);
  }
  private releaseDevices(request: string, issue?: ForegroundIssue) {
    this.perception.end(request);
    if (this.field?.consent.aborted) this.field = undefined;
    if (this.digit?.consent.aborted) this.digit = undefined;
    if (this.waiting?.request === request) this.clearWaiting(issue);
    if (this.foreground?.request === request) {
      this.endForeground(issue);
      this.busy?.abort();
    }
    if (this.lease?.request === request) this.lease = undefined;
    if (this.target?.request === request) this.target = undefined;
    if (this.selection?.request === request) {
      this.selection = undefined;
      this.windows.clear();
    }
  }
  stopScope(owner: string, binding: { matterId: string; matterOnly?: boolean } | { taskId: string }) {
    const session = this.foreground ?? this.waiting;
    if (session?.owner !== owner) return;
    const matches = 'taskId' in binding ? session.taskId === binding.taskId :
      session.matterId === binding.matterId && (!binding.matterOnly || !session.taskId);
    if (matches) this.releaseRequest(session.request, 'stopped');
  }
  cancel() {
    this.perception.end();
    this.freefall.end();
    this.tickets.invalidate();
    this.clearWaiting('stopped');
    this.endForeground('stopped');
    this.lease = undefined;
    this.pendingArrival = undefined;
    this.revision++;
    this.busy?.abort();
    this.selection = undefined;
    this.windows.clear();
    this.target = undefined;
  }
  reset(owner: string) {
    this.cancel();
    this.cancelBrief();
    this.pollAt = 0;
    this.writes.clear(owner);
    this.clearChats(owner);
    this.triggers?.clear(owner, 'folder');
    this.folder.disconnect(owner);
    this.db.prepare('DELETE FROM doro_mac WHERE owner=?').run(owner);
    this.db.prepare('DELETE FROM mac_foreground_activity WHERE owner=?').run(owner);
  }
  private clearChats(owner: string) {
    for (const source of chatSources) {
      this.chats.configure(owner,source,false);
      this.triggers?.clear(owner,source);
    }
  }
  chatSignals(owner: string) {
    return { feishu: this.chats.view(owner,'feishu'), wechat: this.chats.view(owner,'wechat') };
  }
  private sourceId(owner: string, source: WatchSource) {
    if (source === 'feishu' || source === 'wechat') return this.chats.grant(owner, source);
    if (source === 'folder') return this.folder.grant(owner);
  }
  private triggerViews(owner: string) {
    if (!this.triggers) return undefined;
    const result: NonNullable<MacState['triggers']> = {};
    for (const source of ['folder', ...chatSources] as const) {
      const grant = this.sourceId(owner, source);
      if (grant) result[source] = this.triggers.view(owner, source, grant);
    }
    return result;
  }
  async settings(a: MacSettingAction): Promise<MacState> {
    if (
      !a ||
      typeof a.ownerId !== 'string' ||
      !this.allowed(a.ownerId) ||
      ![
        'read',
        'perceptionAllow',
        'perceptionDeny',
        'perceptionStop',
        'freefallRevoke',
        'freefallTicketRevoke',
        'freefallTicketChoose',
        'freefallAllow',
        'freefallStop',
        'freefallDismiss',
        'freefallRecheck',
        'access',
        'halt',
        'save',
        'screenAccess',
        'inputAccess',
        'shareDesktop',
        'unshareDesktop',
        'disconnectFolder',
        'linkTask',
        'watchChat',
      ].includes(a.action)
    )
      throw Error('请重新打开个人助理设置。');
    const owner = a.ownerId;
    const state = this.get(owner);
    if (a.rememberTicket !== undefined && (a.action !== 'freefallAllow' || typeof a.rememberTicket !== 'boolean') ||
        a.choiceId !== undefined && (a.action !== 'freefallTicketChoose' || typeof a.choiceId !== 'string'))
      throw Error('请核对本次操作范围。');
    if ((a.action === 'freefallAllow' || a.action === 'freefallStop' || a.action === 'freefallDismiss' ||
        a.action === 'freefallTicketChoose' || a.action === 'freefallTicketRevoke') && this.tickets.settings(a))
      return { ...state, freefallTicketPermission: this.tickets.permission(owner), accessibility: false, screenCapture: false };
    if (a.action === 'perceptionAllow' || a.action === 'perceptionDeny' || a.action === 'perceptionStop') {
      if (a.allowSimilar !== undefined) throw Error('屏幕授权不能代替前台操作许可。');
      this.perception.answer(owner, a.token ?? '', a.action);
      if (a.action === 'perceptionStop') {
        this.freefall.takeOver(owner, true);
        this.tickets.takeOver(owner);
      }
      return { ...state, accessibility: false, screenCapture: false };
    }
    if (a.action === 'freefallRevoke') {
      this.freefall.revoke(owner, a.token ?? '');
      return { ...state, accessibility: false, screenCapture: false };
    }
    if (a.allowSimilar !== undefined && (a.action !== 'freefallAllow' || typeof a.allowSimilar !== 'boolean'))
      throw Error('请核对本次操作范围。');
    if (a.action === 'freefallRecheck') {
      if (state.paused || !state.policy.foreground || state.policy.control !== 'interact') throw Error('电脑操作权限已变化。');
      await this.freefall.recheck(owner, a.token ?? '', async (target, bundleId, signal) => {
        const status = await this.ax('status', {}, signal);
        requireFreefall(status);
        if (signal.aborted || !this.allowed(owner)) return;
        const preview = await this.ax('freefallTarget', { pid: target.pid, bundleId, ...this.sensitive(owner) }, signal);
        if (this.privateSignal(preview) || preview.bundleId !== bundleId || preview.pid !== target.pid ||
            preview.window !== target.window || typeof preview.window !== 'string') return;
        return { pid: target.pid, window: preview.window, title: typeof preview.title === 'string' ? preview.title.slice(0, 120) : undefined };
      });
      const fresh = this.freefall.view(owner);
      if (fresh?.rechecked && fresh.requestId) {
        const request = fresh.requestId;
        this.freefall.signal(request)?.addEventListener('abort', () => this.releaseDevices(request, 'stopped'), { once: true });
      }
      return { ...state, accessibility: false, screenCapture: false };
    }
    if (a.action === 'freefallStop' || a.action === 'freefallAllow' || a.action === 'freefallDismiss') {
      this.freefall.answer(owner, a.token ?? '', a.action, a.allowSimilar);
      // A stop never relaunches a native helper or changes voice settings.
      return { ...state, accessibility: false, screenCapture: false };
    }
    const revision = this.revision;
    if (a.action === 'shareDesktop' || a.action === 'unshareDesktop') {
      if (a.action === 'shareDesktop' && (state.paused || state.policy.control !== 'interact'))
        throw Error('请先开启本机操作。');
      this.cancel();
      this.put(owner, { ...state, sharedDesktop: a.action === 'shareDesktop' });
    } else if (a.action === 'linkTask') {
      if (!this.triggers || !a.link || (state.paused && a.link.taskId !== null))
        throw Error('请先恢复电脑操作，再设置联动。');
      // Revocation is immediate; enabling waits for the asynchronous status probe below.
      if (a.link.taskId === null) {
        this.triggers.bind(owner, a.link);
        this.revision++;
      }
    } else if (a.action === 'watchChat') {
      const chat = a.chat;
      if (!chat || !chatSources.includes(chat.source) || typeof chat.enabled !== 'boolean')
        throw Error('请选择飞书或微信。');
      if (chat.enabled && (state.policy.control === 'off' || state.paused))
        throw Error('请先开启本机读取并恢复电脑操作。');
      if (!chat.enabled) {
        this.revision++;
        this.chats.configure(owner,chat.source,false);
        this.triggers?.clear(owner,chat.source);
        this.cancelBrief();
      }
    } else if (a.action === 'disconnectFolder') {
      this.cancel();
      this.triggers?.clear(owner, 'folder');
      this.folder.disconnect(owner);
      this.cancelBrief();
    } else if (a.action === 'save' || a.action === 'halt') {
      const next = a.action === 'save' ? patchMacPolicy(state.policy, a.patch) : state.policy;
      // Screen-only changes invalidate both in-flight pixels and the next
      // model dispatch, without revoking an unrelated AX-only task.
      if (a.action === 'save' && Object.hasOwn(a.patch ?? {}, 'screenPerception') &&
          Object.keys(a.patch ?? {}).length === 1) {
        this.screenEpoch++;
        this.perception.stop(owner);
      } else this.cancel();
      if (a.action === 'halt') {
        this.pollAt = 0;
        this.revision++;
        this.triggers?.discardPending(owner);
        this.chats.pause(owner);
      }
      if (state.policy.control !== 'off' && next.control === 'off') {
        this.clearChats(owner);
        this.cancelBrief();
      }
      state.policy = next;
      if (next.control !== 'interact') state.sharedDesktop = false;
      const wasPaused = state.paused;
      state.paused = a.action === 'halt' || (state.paused && Object.keys(a.patch ?? {}).length > 0);
      this.put(owner, state);
      if (state.paused) this.cancelBrief();
      if (wasPaused !== state.paused || a.action === 'save') this.changed?.(owner);
    }
    const status = await this.ax(
      a.action === 'screenAccess' || a.action === 'access' || a.action === 'inputAccess' ? a.action : 'status',
      {},
      AbortSignal.timeout(20000),
    );
    if (!this.allowed(owner)) throw Error('助理已切换。');
    if (a.action === 'watchChat' && a.chat?.enabled) {
      if (revision !== this.revision || status.accessibility !== true) throw Error('设置已变化或缺少辅助功能权限，请刷新后重试。');
      this.chats.configure(owner,a.chat.source,true);
      this.revision++;
      this.pollAt = 0;
      await this.tick(owner);
      if (!this.allowed(owner)) throw Error('助理已切换。');
    }
    if (a.action === 'linkTask' && a.link && a.link.taskId !== null) {
      if (revision !== this.revision || this.get(owner).paused) throw Error('设置已变化，请重新确认。');
      this.triggers!.bind(owner, a.link, this.sourceId(owner, a.link.source));
      this.revision++;
      this.pollAt = 0;
    }
    this.perception.invalidate(owner, status);
    if (!freefallStatus(status) || status.accessibility !== true || status.inputMonitoring !== true || status.inputPosting !== true) {
      this.freefall.invalidate(owner);
      this.tickets.invalidate(owner);
    }
    const folder = this.folder.state(owner);
    const foregroundActivity = this.foregroundActivity(owner);
    const bridge = status.authenticatedBridge as { helperId?: unknown } | undefined;
    return {
      sharedDesktop: false,
      ...this.get(owner),
      folder: folder.folder,
      folderError: folder.error,
      lastArrival: folder.lastEvent,
      triggers: this.triggerViews(owner),
      chatSignals: this.chatSignals(owner),
      freefallReady: freefallStatus(status),
      freefallSession: this.freefall.session(owner),
      freefallTicketPermission: this.tickets.permission(owner),
      virtualPointer: status.virtualPointer === true,
      accessibility: status.accessibility === true,
      inputMonitoring: status.inputMonitoring === true,
      ...(typeof status.inputPosting === 'boolean' && { inputPosting: status.inputPosting }),
      ...(typeof bridge?.helperId === 'string' && bridge.helperId.endsWith('.computer-use') &&
        { authenticatedBridge: { helperId: bridge.helperId } }),
      foregroundActivity,
      foregroundState: foregroundActivity?.state !== 'released' ? foregroundActivity?.state : undefined,
      screenCapture: 'screenCapture' in status && status.screenCapture === true,
    };
  }
  private cancelBrief() {
    this.briefs.cancel();
  }
  tick(owner: string) {
    const now = this.now();
    if (this.polling) return this.polling;
    if (now < this.pollAt || !this.allowed(owner)) return;
    this.pollAt = now + 60_000;
    const state = this.get(owner);
    if (state.paused) return;
    const revision = this.revision;
    const folder = this.folder.state(owner).folder;
    const sources = state.policy.control === 'off' ? [] : chatSources.filter(s => this.chats.grant(owner,s));
    if (!folder && !sources.length) return;
    // The briefing and the task are independent consumers. A slow summary must never
    // block detection, and a rejected or invalidated read must never launch work.
    const valid = () => revision === this.revision && this.allowed(owner);
    const control = this.pollingControl = new AbortController();
    this.polling = Promise.all([
      folder ? this.folder.poll(owner, now, () => this.triggers?.observe(owner, 'folder', now), valid) : undefined,
      sources.length && !this.busy
        ? this.ax('chatBadges', {sources}, AbortSignal.any([control.signal, AbortSignal.timeout(5000)])).catch(() => undefined)
        : undefined,
    ])
      .then(([arrival, result]) => {
        if (!valid()) return;
        const badge = result?.badges as Record<string,unknown> | undefined;
        const fresh = sources.filter(s => this.chats.observe(owner,s,badge?.[s],now,
          () => this.triggers?.observe(owner,s,now)));
        if (arrival) {
          const prior = this.pendingArrival?.owner === owner ? this.pendingArrival.arrival : undefined;
          this.pendingArrival = { owner, arrival: prior ? {
            count: prior.count + arrival.count,
            types: [...new Set([...prior.types, ...arrival.types])].sort(),
          } : arrival };
        }
        if (this.triggers) {
          for (const source of ['folder', ...chatSources] as const) {
            if (source === 'folder' ? !folder || this.folder.state(owner).error : !fresh.includes(source)) continue;
            const grant = this.sourceId(owner, source);
            if (grant && valid()) this.triggers.drain(owner, source, grant, now);
          }
        }
        if (this.briefs.running || !valid()) return;
        const update = this.pendingArrival?.owner === owner ? this.pendingArrival.arrival : undefined;
        const signals = this.chats.claim(owner,fresh,now);
        if (update || signals.length) {
          this.briefs.start(owner,update,signals);
          this.pendingArrival = undefined;
        }
      })
      .catch(() => {})
      .finally(() => {
        this.pollingControl = undefined;
        this.polling = undefined;
      });
    return this.polling;
  }
  // This wrapper is the single Personal entry. The subordinate Work entry
  // calls the background-only API with delegated=true and cannot acquire it.
  async personal(
    owner: string, request: string, text: string, voice: boolean, name: string, args: Record<string, unknown>,
    signal: AbortSignal, valid: () => boolean, binding: { matterId?: string; taskId?: string }, entryId: string,
    runtime: DesktopRuntime = {}, computation?: AbortSignal,
  ): Promise<unknown> {
    if (this.tickets.busy) throw Error('正在核对票务窗口。');
    if (!entryId || this.freefall.pending(request) || this.freefall.stopped(request)) throw Error('本轮电脑操作已停止，请先核实结果，不要重复。');
    signal.throwIfAborted();
    rejectGrants(args);
    const state = this.get(owner);
    const allowSensitive = state.policy.allowSensitive === true;
    const voicePlan = voice ? runtime.voicePlan : undefined;
    if (voice && (!voicePlan || voicePlan.note !== runtime.note)) throw Error('本轮未核实电脑操作。');
    const reading = voicePlan ? !!voicePlan.reading : isPerceptionRequest(text, name, args);
    const automatic = runtime.automatic === true;
    const apps = voicePlan && (voicePlan.steps.length ? voicePlan.steps.map(step => step.app ?? voicePlan.app) : [voicePlan.app]);
    const named = (bundle: string, app: string) => apps
      ? apps.some(value => matchesVoiceApp(value,bundle,app)) : namedApplication(text,bundle,app);
    try {
      if (voicePlan) voiceActionAllowed(voicePlan, name, args, automatic, allowSensitive, state.policy.screenPerception === true);
      else allowedDesktopAction(text, name, args, allowSensitive, state.policy.screenPerception === true, reading, automatic);
    }
    catch (error) {
      if (!reading && name !== 'mac_screenshot' && valid() && this.allowed(owner)) this.freefall.invalidate(owner);
      throw error;
    }
    const epoch = this.revision;
    const personalEpoch = this.personalEpoch;
    const screenEpoch = this.screenEpoch;
    const identity = this.identity?.(owner);
    const current = () => epoch === this.revision && personalEpoch === this.personalEpoch && valid() &&
      this.allowed(owner) && this.identity?.(owner) === identity && !this.freefall.stopped(request);
    if (this.computing !== computation || computation?.aborted) throw Error('正在核对运算结果，禁止并发重复输入。');
    if (!current() || state.paused) throw Error('电脑操作未授权或已暂停，请本人检查设置。');
    const enabled = state.policy.foreground && state.policy.control === 'interact';
    if (args.save === true && !enabled) throw Error('保存文稿需要已授权的文本编辑窗口。');
    const shortcut = typeof args.app === 'string' && Object.hasOwn(appIds, args.app) ? appIds[args.app as keyof typeof appIds] : undefined;
    if (args.app !== undefined && (!shortcut || args.bundleId !== undefined)) throw Error('请只指定一个目标应用。');
    if (name === 'mac_apps') {
      // Looking up a second explicitly named app does not transfer control
      // or release the current window before its result has been checked.
      const inTask = this.freefall.owns(request);
      if (inTask && !this.freefall.active(request)) throw Error('请先核对本次操作。');
      if (typeof args.query !== 'string' || !args.query.trim() || !(apps
          ? apps.some(value => value?.toLowerCase() === String(args.query).toLowerCase()) : text.toLowerCase().includes(args.query.toLowerCase())))
        throw Error('仅可查找本轮明确点名的应用，请使用原文中的名称。');
      const query = args.query;
      const metadataOnly = inTask || (reading && state.policy.control === 'off');
      if (metadataOnly && (Object.keys(args).length !== 1 || args.query.length > 100 || /[\p{Cc}]/u.test(args.query)))
        throw Error('请指定一个已打开的应用。');
      const listed = metadataOnly ? await this.ax('apps', { query: args.query }, signal) :
        await this.call(owner, request, name, args, signal, current, false, binding) as { apps?: unknown };
      if (!current() || signal.aborted || (reading && screenEpoch !== this.screenEpoch)) throw Error('查找已停止。');
      const matches = Array.isArray(listed.apps) ? listed.apps.filter(item =>
        named(String(item.bundleId), String(item.name))) : [];
      return { apps: metadataOnly ? matches.filter(item => item.running &&
          (voicePlan ? matchesVoiceApp : namedApplication)(query, String(item.bundleId), String(item.name)))
        .map(({ name, bundleId }) => ({ name, bundleId })) : matches };
    }
    if (runtime.note && name !== 'mac_note') throw Error('请只核对本人指定的笔记，不读取或操作其他内容。');
    let existing = this.freefall.view(owner);
    const bundle = shortcut ?? args.bundleId ?? existing?.bundle;
    // Seeing the screen never implies permission to focus, launch or type.
    // Keep legacy, explicitly enabled current-window control reads unchanged.
    if (name === 'mac_screenshot' || (name === 'mac_inspect' && !existing &&
        (voicePlan || runtime.model || state.policy.screenPerception || state.policy.control === 'off') && reading)) {
      if (this.busy || this.waiting || (this.foreground && this.foreground.request !== request) ||
          (this.lease && this.lease.request !== request && this.lease.valid() && this.now() - this.lease.at < 45000))
        throw Error('另一项电脑操作仍在核对目标，请稍后再看。');
      if (existing && (existing.requestId !== request || existing.phase !== 'active' || existing.bundle !== bundle))
        throw Error('请先核对原任务窗口。');
      const pinned = this.freefall.window(request);
      if (existing && (!pinned || this.target?.request !== request ||
          args.pid !== pinned.pid || args.window !== pinned.window)) throw Error('只能查看本次刚核实的目标窗口。');
      if (voicePlan?.app && !bundle && !voicePlan.followup && name === 'mac_inspect') throw Error('请先核对本轮点名的应用。');
      if (bundle !== undefined && !existing) {
        if (typeof bundle !== 'string' || bundle.length > 255 || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(bundle))
          throw Error('请选择已安装的应用。');
        const apps = await this.ax('apps', { query: bundle }, signal);
        const matches = Array.isArray(apps.apps) ? apps.apps.filter(item => item.bundleId === bundle) : [];
        if (!current() || signal.aborted || matches.length !== 1 || !matches[0].running ||
            !named(bundle, matches[0].name)) throw Error('未核实本轮点名的应用，请本人确认。');
      }
      return this.perception.read({ owner, request, text, voice, voicePlan, entryId, name, args, signal,
        valid: () => current() && this.screenEpoch === screenEpoch, model: runtime.model, policy: () => this.policy(owner),
        bundleId: typeof bundle === 'string' ? bundle : undefined,
        snapshot: existing && pinned ? { ...pinned, bundleId: existing.bundle, app: existing.app, bounds: this.target?.bounds } : undefined,
        notifyPrivate: () => {
          this.freefall.invalidate(owner);
          this.privacy?.(owner);
        },
        native: (action, input, stop) => {
          if (!current() || this.screenEpoch !== screenEpoch) throw Error('本次感知已停止。');
          if (action === 'status') return this.ax(action, {}, stop);
          return this.controlNative(owner, request, action, { ...input, ...this.sensitive(owner) }, stop);
        },
      });
    }
    if (state.policy.control === 'off') throw Error('电脑操作未授权或已暂停，请本人检查设置。');
    if ((voice || name === 'mac_note' || name === 'mac_calculate' || /freefall|前台操作|操控电脑|控制电脑/iu.test(text)) && !enabled)
      throw Error('请本人在设置的助理工具中开启 Freefall 前台操作。');
    if (name === 'mac_cross_read' && (enabled || this.freefall.owns(request)))
      throw Error('单窗口操作不允许跨窗口读取，请单独核对目标。');
    if (!enabled) return this.call(owner, request, name, args, signal, current, false, binding);

    if (this.foregroundActivity(owner, request)?.state === 'blocked' && !this.freefall.view(owner)?.rechecked)
      throw Error('上次投递结果待核对，已停止本次操作。请勿重放。');
    const currentDocument = runtime.note?.title === '' && !!runtime.note.app && name === 'mac_note';
    if (currentDocument && (args.title !== '' || bundle === 'com.apple.Notes'))
      throw Error('请核对当前唯一文稿，不可猜测标题。');
    const requestNote = (title?: string) => {
      const note = validateMacNote(title ? { ...args, title } : args);
      // A title or payload quoted by the model is not permission to write.
      // An unresolved Notes path is always a read-only lookup, even if the
      // model requested append. A previous uncertain append is check-only.
      const trusted = runtime.note;
      if (trusted) {
        if (trusted.text !== note.text || (!currentDocument && trusted.title !== note.title) || trusted.account !== note.account ||
            trusted.folder !== note.folder || (trusted.action === 'check' && args.action !== 'check') ||
            (note.action === 'append' && trusted.action !== 'append')) throw Error('笔记路径、原文或核对方式已变化，请本人重新核对。');
      } else if (![note.account, note.folder, note.title, note.text].every(value => !value || text.includes(value)) ||
          (note.action === 'append' && !/追加|记到|记入|记在|写到|写入|接在|补到/u.test(text))) {
        throw Error('仅可核对本人指定的笔记与完整文字。');
      }
      return note;
    };
    let note = name === 'mac_note' && !currentDocument ? requestNote() : undefined;
    if (existing?.requestId === request && existing.bundle !== bundle) {
      if (this.foreground?.request === request) this.endForeground();
      if ((this.digit && !this.digit.verified) || this.field || !['mac_note', 'mac_inspect', 'mac_focus'].includes(name) || !this.freefall.switchTarget(request)) {
        this.freefall.fail(request, '目标应用已变化，已停止操作。');
        throw Error('原目标尚未核实，不可转到其他应用。');
      }
      existing = undefined;
    }
    if (typeof bundle !== 'string' || (!existing && !['mac_inspect','mac_focus','mac_note'].includes(name)))
      throw Error('请先按本轮点名的应用使用 mac_inspect 和准确 bundleId 核对目标。');
    if (!existing && !shortcut && name === 'mac_inspect' && !args.bundleId)
      throw Error('需要先确认本次目标应用。');
    checkMacAction(state.policy, false, 'mac_focus', { bundleId: bundle });
    let app = existing?.app;
    let target: { pid: number; window: string; title?: string; id?: string } | undefined;
    if (!existing) {
      try {
        const status = await this.ax('status', {}, signal);
        if (current() && freefallStatus(status) && (status.accessibility === false || status.inputPosting === false || status.inputMonitoring === false))
          this.freefall.preflightPrivacy(owner, request, entryId, bundle, bundle, voice);
        requireFreefall(status);
        if (!current()) throw Error('授权已变化，操作已停止。');
        const apps = await this.ax('apps', { query: bundle }, signal);
        const matches = Array.isArray(apps.apps) ? apps.apps.filter(item => item.bundleId === bundle) : [];
        if (matches.length !== 1 || typeof matches[0].name !== 'string' || !named(bundle, matches[0].name))
          throw Error('应用与本轮点名目标不一致，或目标不唯一，请本人确认。');
        app = matches[0].name as string;
        if (runtime.note?.app && !(voicePlan ? matchesVoiceApp : namedApplication)(runtime.note.app, bundle, app))
          throw Error('该应用与原笔记目标不一致，请本人核对。');
        if (matches[0].running) {
          const pid = matches[0].pid;
          if (!Number.isSafeInteger(pid) || pid <= 0 || !current()) throw Error('当前应用已变化。');
          const preview = await this.ax('freefallTarget', { pid, bundleId: bundle, ...(currentDocument && { requireUnique: true }), ...this.sensitive(owner) }, signal);
          if (this.privateSignal(preview) && current()) {
            this.freefall.preflightPrivacy(owner, request, entryId, app, bundle, voice);
            throw Error('原窗口有受保护的内容，请本人在原应用中处理。');
          }
          if (preview.pid !== pid || preview.bundleId !== bundle || typeof preview.window !== 'string' || !preview.window)
            throw Error('无法确认应用和窗口，未读取控件。');
          target = { pid, window: preview.window, title: typeof preview.title === 'string' ? preview.title.slice(0, 120) : undefined };
          if (currentDocument) {
            if (preview.frontmost !== true || !target.title) throw Error('请本人指定唯一的当前文稿。');
            note = requestNote(target.title);
          }
        } else if (name !== 'mac_focus' || !(voicePlan ? voiceLaunchAllowed(voicePlan,bundle,app) : /启动|打开|运行|launch|open/iu.test(text))) {
          throw Error('目标应用未运行。请先打开目标窗口，或明确要求启动该应用。');
        }
        if (note && target) target.id = JSON.stringify([note.account, note.folder, note.title]);
        const expected = runtime.expectedTarget;
        if (expected && (expected.bundleId !== bundle || !target || target.pid !== expected.pid ||
            target.window !== expected.window || target.title !== expected.title))
          throw Error('上次核准的目标窗口已变化。没有向其他窗口输入，请本人核对。');
        if (current()) this.freefall.observe(owner, bundle, target);
      } catch (error) {
        if (current()) this.freefall.forget(owner);
        throw error;
      }
    }
    if (!current() || !app) throw Error('授权已变化，操作已停止。');
    if (name === 'mac_note' && !note) throw Error('未核实原笔记。');
    if (note) args = note;
    const plan = note ? desktopNotePlan(note) : voicePlan ? voiceWindowPlan(voicePlan,bundle,app,target?.title ?? existing?.title) :
      desktopPlan(text, applicationNameInRequest(text, bundle, app) ?? app,
        target?.title ?? existing?.title, runtime.expectedTarget?.display, automatic && bundle === appIds.TextEdit);
    const calculator = bundle === appIds.Calculator;
    const fields = plan.steps.filter(step => step.field && step.kind === 'click').map(step => step.input);
    const taskLabel = plan.calculation ? '计算器运算与核对' : note ? '核对指定笔记' :
      fields.length ? '填写并核对指定字段' : app + ' · ' + plan.steps[0].action;
    if (plan.calculation && !computation && ['mac_input', 'mac_press'].includes(name))
      throw Error('请用 mac_calculate 按已核准算式逐步核对，禁止直接输入。');
    const consent = await this.freefall.authorize(owner, request, bundle, app, signal, current, target, {
      plan, entryId, voice, callId: runtime.callId, automatic, allowSensitive, calculator, taskId: runtime.taskId ?? binding.taskId,
      taskLabel,
      scopeLabel: note ? [note.account, note.folder, note.title].filter(Boolean).join(' → ') :
        fields.length ? fields.join(' → ') : undefined,
      modelLabel: runtime.model?.label, perception: 'controls', oneShot: !!note,
    });
    if (!existing) consent.addEventListener('abort', () => this.releaseDevices(request, 'stopped'), { once: true });
    const combined = AbortSignal.any([signal, consent]);
    const live = () => current() && this.freefall.signal(request) === consent;
    try {
      if (name === 'mac_calculate') {
        const snapshot = this.target?.request === request ? this.target.observed : undefined;
        const pinned = this.freefall.window(request);
        if (computation || this.computing || !plan.calculation || !snapshot || !pinned || this.busy)
          throw Error('请先核对原计算窗口及读数。');
        this.computing = consent;
        try {
          const output = await calculateDesktop(text, args, snapshot, async (step, input) => {
            combined.throwIfAborted();
            if (!live()) throw Error('运算已停止。');
            const reply = await this.personal(owner, request, text, voice, step, input, signal,
              valid, binding, entryId, runtime, consent) as Record<string, unknown>;
            combined.throwIfAborted();
            return reply;
          }, runtime.expectedTarget?.display, voicePlan ? plan : undefined);
          if (!live() || combined.aborted || !output.verified || output.pid !== pinned.pid ||
              output.window !== pinned.window || output.bundleId !== bundle || output.value !== plan.calculation.expected)
            throw Error('没有核实原窗口计算结果，请本人查看，禁止重放。');
          runtime.verified?.({ bundleId: bundle, ...pinned, value: output.value,
            ...('subtotal' in output && typeof output.subtotal === 'number' && { subtotal: output.subtotal }) });
          return output;
        } finally {
          if (this.computing === consent) this.computing = undefined;
        }
      }
      if (name === 'mac_input' || name === 'mac_press' || name === 'mac_insert')
        this.freefall.bind(request, bundle, args.pid, args.window);
      let label: string | undefined;
      if (name === 'mac_input' && ['click', 'doubleClick', 'rightClick'].includes(String(args.action))) {
        const hits = this.target?.elements.filter(e => e.x === args.x && e.y === args.y && e.canPress);
        if (!hits || hits.length !== 1 || !safeDesktopControl(hits[0].label, text, allowSensitive, automatic, voicePlan ? plan : undefined))
          throw Error('目标控件无法核实，请本人在原窗口操作。');
        label = hits[0].label;
      }
      if (name === 'mac_press') {
        const button = this.target?.elements.find(e => e.id === args.element);
        if (!button?.canPress || !safeDesktopControl(button.label, text, allowSensitive, automatic, voicePlan ? plan : undefined))
          throw Error('目标控件无法核实，请本人在原窗口操作。');
        label = button.label;
        name = 'mac_input';
        args = { pid: args.pid, window: args.window, action: 'click', x: button.x, y: button.y };
      }
      if (name === 'mac_inspect' && !this.selection && !args.app && !args.bundleId) args = { ...args, bundleId: bundle };
      const sending = (name === 'mac_input' && !!this.foreground && args.action !== 'bringToFront') ||
        name === 'mac_insert' || note?.action === 'append';
      // The grant may have waited for a human. Recheck actual system access
      // before dispatch, including between actions of the same task. Never
      // request new permissions from this path.
      if (!this.freefall.view(owner)?.reused || existing) {
        const status = await this.ax('status', {}, combined);
        combined.throwIfAborted();
        if (!live()) throw Error('本次电脑操作已停止。');
        if (status.accessibility === false || status.inputMonitoring === false || status.inputPosting === false)
          this.freefall.protect(request, consent, true);
        requireFreefall(status);
      }
      const before = this.target?.observed;
      if (sending && name === 'mac_input' && fields.length) {
        if (!before) throw Error('请先核对目标字段。');
        focusField(plan, before, args);
        const write = typedField(plan, before, args);
        if (write) this.field = { consent, write };
      }
      // A successful post alone cannot verify a single digit. Keep the
      // expected result until the next observation of this same window.
      const key = label && calculator && !computation && args.action === 'click' ? arithmeticButton(label) : undefined;
      if (sending && key && /^\d$/u.test(key) && before) {
        const previous = desktopDisplay(before);
        const expected = previous !== undefined && Number.isSafeInteger(previous) && previous >= 0
          ? Number(String(previous) + key) : undefined;
        this.digit = { consent, expected };
      }
      // Mark a potential write only after the last cancellable probe. Stopping
      // while waiting for system status cannot have posted the next action.
      this.freefall.begin(request, consent, name, args, label, this.target?.bounds?.height, sending);
      const result = await this.dispatch(owner, request, name, args, combined, live, false, binding) as Record<string, unknown>;
      combined.throwIfAborted();
      this.freefall.completed(request, consent, name, result.pid, result.verified === true);
      if (name === 'mac_inspect') {
        if (result.bundleId !== bundle || result.foregroundIdentity !== true) throw Error('窗口身份无法核实，已停止。');
        this.freefall.bind(request, bundle, result.pid, result.window, result.title);
        const { windows: _otherWindows, ...selected } = result;
        const view = { ...selected, freefall: 'native', inputMode: this.foreground ? 'foreground' : 'needsForeground' };
        if (this.target && (calculator || plan.calculation || fields.length))
          this.target.observed = { ...view, app };
        if (this.field?.consent === consent) {
          verifiedField(this.field.write, selected);
          this.field = undefined;
          return { ...view, fieldVerified: true };
        }
        if (this.target && (calculator || plan.calculation)) {
          const digit = this.digit?.consent === consent ? this.digit : undefined;
          if (!computation && digit && !digit.verified && digit.expected !== undefined) {
            verifyDesktopDisplay(selected, String(digit.expected));
            const pinned = this.freefall.window(request);
            if (!pinned || !live()) throw Error('本次核对已停止。');
            digit.verified = true;
            runtime.verified?.({ bundleId: bundle, ...pinned, value: digit.expected });
            return { ...view, verified: true, value: digit.expected };
          }
          if (!computation && !digit && runtime.expectedTarget?.display !== undefined)
            verifyDesktopDisplay(selected, runtime.expectedTarget.display);
        }
        return view;
      }
      return note ? { ...result, noteTitle: note.title } : result;
    } catch (error) {
      if (error instanceof ComputerStopUnknown) this.freefall.drained(request, error.message);
      if (this.freefall.pending(request)) {
        const renewed = await this.freefall.waitForDecision(request, signal);
        if (renewed && current()) {
          return { ok: false, verified: false, inputSent: false, recheckRequired: true,
            next: '本人已重新确认目标。只可用 mac_inspect 重新核对原窗口。按已完成的位置判断后续需求，禁止重放旧动作。' };
        }
        throw Error('已停止本次操作，请本人在原窗口处理。');
      }
      if (this.freefall.signal(request) === consent)
        this.freefall.fail(request, '授权范围、窗口或操作状态发生变化。请核对结果，不要重放。');
      throw error;
    } finally {
      this.freefall.drained(request);
    }
  }
  async call(
    owner: string, request: string, name: string, args: Record<string, unknown>,
    signal: AbortSignal, valid: () => boolean, delegated = false,
    binding?: { matterId?: string; taskId?: string },
  ) {
    // Only personal() checks the approved plan and marks a step in flight.
    // A matching request identifier alone cannot borrow that authority.
    if ((name.startsWith('mac_') && (this.freefall.owns(request) || this.freefall.stopped(request))) ||
        name === 'mac_note' || name === 'mac_calculate')
      throw Error('请通过个人助理已确认的任务核对本次操作。');
    return this.dispatch(owner, request, name, args, signal, valid, delegated, binding);
  }
  private async dispatch(
    owner: string,
    request: string,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    valid: () => boolean,
    delegated = false,
    binding?: { matterId?: string; taskId?: string },
  ) {
    rejectGrants(args);
    if (this.tickets.busy && name.startsWith('mac_')) throw Error('正在核对票务窗口。');
    if (!request || !this.allowed(owner) || !valid())
      throw Error(delegated ? '当前会话没有有效的本机操作授权。' : '电脑操作只接受当前个人助理主对话。');
    if (delegated && ['private', 'checking', 'stopping'].includes(this.freefall.activity(owner)?.phase ?? ''))
      throw Error('正在由本人处理受保护步骤，暂不允许操作其他窗口。');
    if (delegated && (this.freefall.view(owner) || this.perception.active(owner))) throw Error('个人助理正在操作已确认的目标，请勿切换。');
    if (delegated && (!this.shared(owner) || !name.startsWith('mac_')))
      throw Error('本会话未获本机操作权限。');
    if (this.waiting && !this.waiting.valid()) this.clearWaiting('stopped');
    signal.throwIfAborted();
    if (this.foreground && !this.foreground.valid()) this.endForeground('stopped');
    if (this.foreground && (delegated || this.foreground.request !== request || this.foreground.owner !== owner))
      throw Error('个人助理正在使用前台，请等待本次操作结束。');
    const state = this.get(owner);
    const foregroundBlock = this.foregroundActivity(owner, request);
    const activeGrant = !delegated && this.freefall.view(owner);
    // The previous channel was deliberately closed for the private handoff.
    // A fresh click after matching the original window is the only exception
    // to that stop record. It cannot clear a fault, a restart or a different turn.
    const renewed = activeGrant && activeGrant.requestId === request && activeGrant.phase === 'active' &&
      activeGrant.rechecked === true && foregroundBlock?.issue === 'stopped' && !!this.freefall.window(request);
    const canUseForeground = !delegated && state.policy.foreground === true && state.policy.control === 'interact' &&
      (foregroundBlock?.state !== 'blocked' || renewed);
    const { app, bundleId, ...rest } = args;
    if (name === 'mac_inspect' && bundleId !== undefined) {
      if (app !== undefined) throw Error('请只指定一个目标应用。');
      checkMacAction(state.policy, state.paused, 'mac_focus', { bundleId });
    }
    if (
      app !== undefined &&
      (name !== 'mac_inspect' || typeof app !== 'string' || !Object.hasOwn(appIds, app))
    )
      throw Error('不支持此应用。');
    if (name === 'mac_input' && (state.paused || state.policy.control !== 'interact'))
      throw Error(state.paused ? '当前已暂停' : '操作不被允许');
    const checked: Record<string, unknown> =
      name === 'mac_input' ? args :
      name === 'mac_note' && !delegated && canUseForeground && !state.paused && this.freefall.active(request)
        ? validateMacNote(args)
        : checkMacAction(state.policy, state.paused, name, name === 'mac_inspect' ? rest : args);
    const waiting = this.waiting;
    if (waiting?.request === request && waiting.owner === owner && !delegated) {
      const selected = typeof app === 'string' ? appIds[app as keyof typeof appIds] : bundleId;
      const sameWindow = checked.window === undefined || checked.window === waiting.window;
      if (name === 'mac_inspect' && (!selected || selected === waiting.bundleId) && sameWindow)
        return this.resumeWhenIdle(signal);
      if (['mac_input', 'mac_press', 'mac_insert', 'mac_screenshot'].includes(name) &&
          checked.pid === waiting.pid && checked.window === waiting.window)
        return this.resumeWhenIdle(signal);
    }
    if (this.busy) throw Error('请等待上一项电脑操作完成。');
    // Keep the inspect/action pair together across sessions, never queue a stale click.
    if (
      this.lease &&
      this.lease.request !== request &&
      this.now() - this.lease.at < 45000 &&
      this.lease.valid()
    )
      throw Error('另一会话正在核对目标窗口，请等待该步骤结束后再观察。');
    this.lease = undefined;
    const job = (this.busy = new AbortController());
    const actionSignal = AbortSignal.any([signal, job.signal]);
    const guard = () => {
      actionSignal.throwIfAborted();
      if (!valid() || !this.allowed(owner)) throw Error('已取消当前电脑操作。');
    };
    if (this.selection?.owner !== owner || this.selection.request !== request) this.selection = undefined;
    if (this.foreground && !['mac_inspect', 'mac_input', 'mac_press', 'mac_insert', 'mac_screenshot'].includes(name))
      this.endForeground();
    const select = async (bundleId: string, runningOnly = false) => {
      this.endForeground();
      this.windows.clear();
      this.selection = { owner, request, bundleId };
      const pinned = this.freefall.window(request);
      if (pinned) runningOnly = true;
      const info = await this.ax('focus', runningOnly ? { bundleId, runningOnly } : { bundleId }, actionSignal);
      guard();
      if (
        info.bundleId !== bundleId ||
        typeof info.pid !== 'number' ||
        !Number.isSafeInteger(info.pid) ||
        info.pid <= 0 || (pinned && pinned.pid !== info.pid)
      )
        throw Error('未能确定目标应用，请重新选择。');
      this.selection = { owner, request, bundleId, pid: info.pid };
      if (state.sharedDesktop) this.lease = { request, valid, at: this.now() };
      return info;
    };
    let pendingWrite = '';
    const previous = this.target;
    this.target = undefined;
    try {
      guard();
      let receipt: unknown;
      if (name === 'mac_apps' || name === 'mac_focus') {
        receipt =
          name === 'mac_apps'
            ? await this.ax('apps', checked, actionSignal)
            : await select(String(checked.bundleId));
      } else if (name === 'mac_input' || name === 'mac_screenshot') {
        if (
          !previous ||
          previous.request !== request ||
          this.now() - previous.at > 45000 ||
          this.now() < previous.at ||
          previous.pid !== checked.pid ||
          previous.window !== checked.window ||
          !previous.bounds
        )
          throw Error('目标窗口已变化或已过期，请重新查看当前窗口。');
        if (name === 'mac_screenshot') {
          const image = await this.controlNative(owner, request, 'screenshot', checked, actionSignal).catch((error: unknown) => {
            guard();
            if (error instanceof Error && error.message === '窗口指纹不匹配') {
              // Invalidate all old window handles. Only a new observation may supply a new one.
              this.windows.clear();
              throw Error('窗口指纹不匹配，本次截图没有返回。仅用 mac_inspect 重新查看原应用，确认仍是目标文档后可用新标识重试一次截图。禁止重放点击或写入。');
            }
            throw error;
          });
          guard();
          if (typeof image.jpeg !== 'string' || !image.jpeg.startsWith('/9j/') || image.jpeg.length > 2000000)
            throw Error('未取得有效的窗口图像。');
          this.target = previous;
          this.lease = { request, valid, at: previous.at };
          receipt = image;
        } else {
          if (checked.action === 'type' && typeof checked.text === 'string' && /[\r\n]/.test(checked.text))
            throw Error('键盘输入只支持单行。向文本编辑追加含换行的内容请使用 mac_insert，先核对已有文稿。');
          const input = validatePointer(checked, previous.bounds);
          const prepare = () => {
            guard();
            if (this.waiting) throw Error('正在等待电脑空闲，已让出前台。');
            if (!canUseForeground || !this.selection?.pid || this.selection.pid !== input.pid)
              throw Error(foregroundBlock?.issue ? foregroundErrors[foregroundBlock.issue] : '前台操作需要在个人助理中授权并明确选择目标应用。');
            if (previous.foregroundIdentity === false) throw Error('无法唯一确认前台窗口，未投递输入。');
            return this.prepareForeground({ owner, request, pid: this.selection.pid, window: String(input.window),
              bundleId: this.selection.bundleId, valid, matterId: binding?.matterId, taskId: binding?.taskId }, actionSignal);
          };
          const active = this.foreground;
          const control = this.freefall.active(request) && ['click','rightClick','doubleClick'].includes(String(input.action))
            ? previous.elements.find(e => e.x === input.x && e.y === input.y && e.canPress)?.id :
            input.action === 'type' && this.field && this.field.consent === this.freefall.signal(request)
              ? this.field.write.id : undefined;
          if (this.freefall.active(request) && !canUseForeground)
            throw Error('前台授权已失效，请核对目标后重新发起。');
          if (active && (!canUseForeground || active.pid !== input.pid || active.window !== input.window))
            throw Error('前台目标已变化，已停止操作。');
          if (!active && (input.action === 'bringToFront' || input.action === 'shortcut' ||
                          (canUseForeground && (previous.frontmost || this.freefall.active(request))))) {
            receipt = await prepare();
          } else {
            if (input.action === 'bringToFront') throw Error('目标已在前台，请重新核对窗口。');
            const applied = active
              ? await this.controlNative(owner, request, 'foregroundInput', { ...input, marker: active.marker, bundleId: active.bundleId, freefall: freefallRevision, ...(control && { control }) }, actionSignal)
              : await this.ax('input', input, actionSignal);
            if (active && this.foreground === active && applied.interrupted === true) this.yieldToUser();
            const issue = foregroundIssue(applied);
            if (issue) {
              if (active && this.foreground === active) this.endForeground(issue);
              throw Error(foregroundErrors[issue]);
            }
            guard();
            if (!active && applied.ok === false && applied.requiresForeground === true) {
              // Native code confirms the background API was absent before any event was posted.
              receipt = await prepare();
            } else {
              if (active && this.freefall.active(request) && (applied.freefall !== freefallRevision ||
                  applied.route !== 'freefall' || applied.dryRun !== false || !Number.isSafeInteger(applied.events) || Number(applied.events) < 1))
                throw Error('没有收到 Freefall 实际投递回执。可能处于预演或连接已断开，请核实结果，禁止重放。');
              if (applied.ok !== true) throw Error('操作未确认，请先重新观察窗口，禁止重放。');
              receipt = {
                ok: true,
                route: applied.route,
                verified: false,
                next: '仅已投递，请重新观察窗口确认操作结果。',
              };
            }
          }
        }
      } else if (name === 'mac_note') {
        const pinned = this.freefall.window(request);
        const grant = this.freefall.view(owner);
        if (!pinned || !grant || grant.bundle !== checked.bundleId || grant.requestId !== request ||
            !canUseForeground || this.waiting || this.foreground || delegated)
          throw Error('未核实本次笔记和窗口，没有追加。');
        const target = { pid: pinned.pid, window: pinned.window, bundleId: grant.bundle };
        receipt = await runMacNote({
          owner, request, args: checked, writes: this.writes, guard, signal: actionSignal, target,
          native: async (action, input) => {
            guard();
            if (action === 'noteAppend' && (!this.foreground || this.foreground.request !== request ||
                this.foreground.marker !== input.marker)) throw Error('本次操作已停止，禁止重复追加。');
            const reply = await this.controlNative(owner, request, action, input, actionSignal);
            if (reply.interrupted && this.foreground?.request === request) this.yieldToUser();
            guard();
            return reply;
          },
          prepare: async () => {
            guard();
            await this.prepareForeground({ owner, request, valid, ...target, ...binding }, actionSignal);
            guard();
            const session = this.foreground;
            if (!session || session.request !== request || session.pid !== target.pid || session.window !== target.window)
              throw Error('核对笔记时前台窗口已变化。');
            return { marker: session.marker, freefall: freefallRevision };
          },
        });
        this.endForeground();
      } else if (name === 'mac_cross_read') {
        this.endForeground();
        this.windows.clear();
        this.selection = undefined;
        receipt = await crossRead(checked, this.ax, actionSignal, guard, state.policy.visual);
      } else if (name === 'mac_inspect') {
        const selected = app as keyof typeof appIds | undefined;
        if (typeof bundleId === 'string' && (this.selection?.bundleId !== bundleId || !this.selection.pid)) {
          if (checked.window !== undefined) throw Error('请先读取目标应用窗口列表。');
          await select(bundleId, true);
        }
        if (selected) {
          if (state.policy.control !== 'interact') throw Error('仅允许读取当前窗口，请先手动切换应用。');
          if (this.selection?.bundleId !== appIds[selected] || !this.selection.pid)
            await select(appIds[selected]);
        }
        const selection = this.selection;
        if (delegated && !selection) throw Error('共享桌面时必须先用 mac_focus 或 bundleId 指定目标应用。');
        if (selection && !selection.pid) throw Error('请重新选择目标应用。');
        if (checked.window !== undefined && (!selection || !this.windows.has(String(checked.window))))
          throw Error('请先读取目标应用窗口列表。');
        const pinned = this.freefall.window(request);
        if (pinned && (!selection || selection.pid !== pinned.pid || (checked.window && checked.window !== pinned.window)))
          throw Error('授权窗口已变化，未读取其他窗口。');
        const snapshot = await this.controlNative(owner, request,
          'inspect',
          selection ? { pid: selection.pid, bundleId: selection.bundleId, ...checked,
            ...(this.freefall.active(request) && { singleWindow: true }),
            ...(pinned && { window: pinned.window }) } : {},
          actionSignal,
        );
        guard();
        if (selection && (snapshot.bundleId !== selection.bundleId || snapshot.pid !== selection.pid))
          throw Error('目标窗口已变化，请重新选择应用。');
        if (
          !Array.isArray(snapshot.elements) ||
          typeof snapshot.window !== 'string' ||
          typeof snapshot.pid !== 'number'
        )
          throw Error('未能识别窗口。');
        if (checked.window && snapshot.window !== checked.window) throw Error('目标窗口不匹配。');
        this.windows.clear();
        if (selection && Array.isArray(snapshot.windows))
          for (const item of snapshot.windows)
            if (typeof item?.window === 'string') this.windows.add(item.window);
        if (this.foreground && (this.foreground.pid !== snapshot.pid || this.foreground.bundleId !== snapshot.bundleId ||
            this.foreground.window !== snapshot.window || snapshot.frontmost !== true || snapshot.foregroundIdentity === false)) {
          this.endForeground('changed');
          throw Error('前台窗口已变化，已停止操作。请先核对结果，不要重放。');
        }
        this.target = {
          request,
          frontmost: snapshot.frontmost === true,
          foregroundIdentity: typeof snapshot.foregroundIdentity === 'boolean' ? snapshot.foregroundIdentity : undefined,
          targetId: typeof snapshot.targetId === 'string' ? snapshot.targetId : undefined,
          at: this.now(),
          pid: snapshot.pid,
          window: snapshot.window,
          bounds: snapshot.bounds as Control['bounds'],
          elements: snapshot.elements.map(({ id, canPress, canSet, label, x, y }) => ({ id, canPress, canSet, label, x, y })),
        };
        if (state.sharedDesktop) this.lease = { request, valid, at: this.now() };
        receipt = canUseForeground && selection && snapshot.foregroundIdentity !== false
          ? { ...snapshot, foregroundAvailable: true, inputMode: this.foreground ? 'foreground' : snapshot.frontmost ? 'needsForeground' : 'background' }
          : snapshot;
      } else if (name === 'mac_press' || name === 'mac_insert') {
        if (this.foreground) throw Error('前台窗口请用 mac_input 进行单步操作。');
        const field = previous?.elements.find((e) => e.id === checked.element);
        if (
          !previous ||
          previous.request !== request ||
          this.now() - previous.at > 45_000 ||
          this.now() < previous.at ||
          previous.pid !== checked.pid ||
          previous.window !== checked.window ||
          !(name === 'mac_press' ? field?.canPress : field?.canSet)
        )
          throw Error('当前控件未核对、已变更或已过期，请重新查看目标窗口。');
        if (name === 'mac_insert')
          pendingWrite = this.writes.begin(owner, request, name, { ...checked, targetId: previous.targetId });
        const result = await this.controlNative(owner, request, name === 'mac_press' ? 'press' : 'setText', checked, actionSignal);
        if (result.rejected === true && pendingWrite) {
          this.writes.finish(pendingWrite, 'rejected');
          pendingWrite = '';
          throw Error(typeof result.reason === 'string' ? result.reason : '未执行写入。');
        }
        if (result.ok !== true) throw Error('操作结果不明，请先核对，勿重复执行。');
        const status =
          result.saveStatus === 'saved'
            ? 'saved'
            : result.saveStatus === 'uncertain'
              ? 'uncertain'
              : 'observed';
        const receiptId = pendingWrite;
        if (receiptId) {
          this.writes.finish(receiptId, status);
          pendingWrite = '';
        }
        receipt = {
          ok: true,
          verified: name === 'mac_insert' && status !== 'uncertain',
          ...(receiptId && { receiptId, saveStatus: status, diskVerified: status === 'saved', windowVerified: result.windowVerified===true }),
          next: '请读取当前窗口核对结果，不要重复上一步。',
        };
      } else {
        if (name === 'mail_draft' && !checked.to) throw Error('缺少收件人。');
        if (name === 'mail_draft') pendingWrite = this.writes.begin(owner, request, name, checked);
        receipt = await this.application(name as MacAppAction, checked, actionSignal);
        if (pendingWrite) {
          this.writes.finish(pendingWrite, 'observed');
          pendingWrite = '';
        }
      }
      guard();
      this.put(owner, { ...this.get(owner), lastAction: { at: this.now(), label: labels[name] } });
      return receipt;
    } catch (error) {
      if (job.signal.aborted && this.waiting?.request === request && !signal.aborted && valid() && !delegated) {
        if (this.busy === job) this.busy = undefined;
        return await this.resumeWhenIdle(signal);
      }
      if (this.foreground?.request === request && (name === 'mac_input' || actionSignal.aborted || !valid()))
        this.endForeground(actionSignal.aborted || !valid() ? 'stopped' : 'unavailable');
      if (this.foreground?.request === request && name === 'mac_inspect') this.endForeground('changed');
      if (job.signal.aborted && this.allowed(owner) && this.get(owner).paused)
        throw Error('电脑操作已暂停，请等待用户恢复。禁止重放上一步。');
      const issue = this.foregroundActivity(owner, request)?.issue;
      if (job.signal.aborted && issue && issue !== 'stopped') throw Error(foregroundErrors[issue]);
      throw error;
    } finally {
      if (pendingWrite) {
        try {
          this.writes.finish(pendingWrite, 'uncertain');
        } catch {
          /* reset may have removed this owner */
        }
      }
      if (this.busy === job) this.busy = undefined;
    }
  }
}
