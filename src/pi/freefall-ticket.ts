import type { VoiceDispatch } from './voice-intent';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FreefallActivity, FreefallTicketActivity, FreefallTicketPermission, MacSettingAction } from './doro-mac-types';
import type { nativeWindow } from './doro-native';
import { ComputerStopUnknown } from './computer-launch';
import { freefallRevision, requireFreefall } from './freefall';

const duration = 120_000;
const closed = '查看许可已失效。';
const label = '查看票务详情';
export interface TicketProvider { bundleId: string; teamId: string }

// A provider needs a reviewed, signed native window contract. Generic websites,
// descriptions supplied by a model and applications named “票夹” cannot opt in.
const reviewedProviders: readonly TicketProvider[] = [];
export interface TicketVoiceTurn {
  ownerId: string;
  callId: string;
  requestId: string;
  text: string;
  intent: VoiceDispatch;
  local: boolean;
  automatic?: boolean;
  signal: AbortSignal;
  valid: () => boolean;
  recheckValid?: () => boolean;
}
type Intent = { title?: string; time?: string; day?: string; thisTicket: boolean };
type Row = { key: string; title: string; session: string; canOpen: boolean };
type Target = TicketProvider & { pid: number; window: string; app: string; title: string };
type Monitor = { marker: number; controller: AbortController };
type Permission = {
  owner: string; callId: string; target: Target; row: Row; token: string; expiresAt: number;
  monitor: Monitor; timer: ReturnType<typeof setTimeout>;
};
type Scope = {
  intent: Intent; turn: TicketVoiceTurn; token: string; controller: AbortController;
  target?: Target; row?: Row; monitor?: Monitor; expiresAt: number; opened: boolean;
  posting?: boolean; stopReason?: string;
  timer?: ReturnType<typeof setTimeout>;
  choose?: (choice: string) => void; approve?: (remember: boolean) => void;
  choices?: Map<string, Row>;
};
type Retry = { turn: TicketVoiceTurn; intent: Intent; target: Target; row?: Row };
type Visible = {
  owner: string; callId: string; view: FreefallActivity; retry?: Retry;
  observed?: {target:Target; row:Row};
};
type PermissionNotice = { owner: string; callId: string; view: FreefallTicketPermission; until: number };

export function ticketIntent(source: string, dispatch?: VoiceDispatch): Intent | undefined {
  if (!source.trim() || source.length > 8000 || !dispatch || dispatch.kind === 'query' || dispatch.route !== 'ticket') return;
  const args = dispatch.args ?? {};
  if (typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !['title','day','time','thisTicket'].includes(key))) return;
  const {title,time,thisTicket} = args;
  const day = typeof args.day === 'string' ? canonicalDay(args.day) : args.day;
  if ((title !== undefined && (!safeField(title) || !source.includes(title))) ||
      (day !== undefined && (typeof day !== 'string' || !/^(?:周[一二三四五六日]|(?:[1-9]|1[0-2])月(?:[1-9]|[12]\d|3[01])日)$/u.test(day))) ||
      (time !== undefined && (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time))) ||
      (thisTicket !== undefined && typeof thisTicket !== 'boolean')) return;
  const normalized = canonicalDay(source);
  if (day && !dayValues(normalized).includes(day)) return;
  const times = clockValues(normalized);
  if (time && times.length && !times.includes(time)) return;
  return {title,day,time,thisTicket:thisTicket === true};
}

// Compare only explicit calendar and clock values. Do not infer a request
// from an application, a ticket name or a phrase in the transcript.
function canonicalDay(text: string) {
  return text.normalize('NFKC').replaceAll('星期','周').replaceAll('周天','周日').replaceAll('号','日');
}
function dayValues(text: string): string[] {
  return text.match(/周[一二三四五六日]|(?<!\d)\d{1,2}月\d{1,2}日/gu) ?? [];
}
function clockValues(text: string) {
  return (text.match(/(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/gu) ?? []).map(t => t.padStart(5,'0'));
}

function safeField(value: unknown, size = 80): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= size &&
    value.trim() === value && !/[\p{C}\r\n]|(?:票码|验证码|密码|口令|二维码|银行卡)|[0-9A-Za-z_-]{12,}|\d{7,}/u.test(value);
}

function rowOf(value: unknown): Row | undefined {
  const row = value as Partial<Row> | undefined;
  if (!row || typeof row.key !== 'string' || !/^[a-f0-9]{64}$/u.test(row.key) ||
      !safeField(row.title) || !safeField(row.session) || typeof row.canOpen !== 'boolean') return;
  return { key: row.key, title: row.title, session: row.session, canOpen: row.canOpen };
}

function ticketSelection(rows: Row[], intent: Intent, previous?: Row) {
  const options = rows.filter(row => {
    const session = canonicalDay(row.session);
    return (!intent.day || dayValues(session).includes(intent.day)) &&
      (!intent.time || clockValues(session)[0] === intent.time);
  });
  return options.filter(row => (!intent.title || intent.title === row.title) &&
    (!intent.thisTicket || !previous || sameTicket(row,previous)));
}

function namesTicket(intent: Intent, row: Row) {
  return intent.thisTicket || intent.title === row.title || !!intent.day;
}

function sameTarget(a: Target, b: Target) {
  return a.pid === b.pid && a.window === b.window && a.bundleId === b.bundleId && a.teamId === b.teamId &&
    a.title === b.title && a.app === b.app;
}

function sameTicket(a: Row, b: Row) {
  return a.key === b.key && a.title === b.title && a.session === b.session;
}

export class FreefallTicket {
  private scope?: Scope;
  private grant?: Permission;
  private last?: Visible;
  private notice?: PermissionNotice;
  private lastCall?: string;
  private requests = new Set<string>();
  constructor(
    private now: () => number,
    private native: typeof nativeWindow,
    private allowed: (owner: string) => boolean,
    private changed: (owner: string) => void,
    private providers = reviewedProviders,
    private protectedStep?: (owner: string) => void,
  ) {}

  get busy() { return !!this.scope; }

  activity(owner: string) {
    return this.last?.owner === owner ? this.last.view : undefined;
  }

  permission(owner: string): FreefallTicketPermission | undefined {
    const grant = this.grant;
    if (grant?.owner === owner) {
      if (!this.allowed(owner) || grant.monitor.controller.signal.aborted ||
          this.now() < grant.expiresAt - duration || this.now() >= grant.expiresAt)
        this.invalidate(owner, 'expired');
      else return this.permissionView(grant, 'active');
    }
    if (this.notice?.owner === owner && this.now() < this.notice.until) return this.notice.view;
  }

  private permissionView(grant: Permission, status: FreefallTicketPermission['status']): FreefallTicketPermission {
    return { token: grant.token, app: grant.target.app, title: grant.target.title,
      label: `${grant.row.title} · ${grant.row.session}`, expiresAt: grant.expiresAt, status };
  }

  private publish(scope: Scope, stage: FreefallTicketActivity['stage'], result?: string, reason?: string, uncertain = false) {
    if (!scope.target || this.scope !== scope) return;
    const { turn, token, target, row, expiresAt, choices } = scope;
    const confirm = stage === 'review';
    const phase = scope.posting && scope.stopReason ? 'stopping' : confirm || stage === 'ambiguous' ? 'confirm' :
      stage === 'opening' || stage === 'reading' ? 'active' : 'stopped';
    const ticket: FreefallTicketActivity = { label: row?.title ?? label, stage, result };
    if (confirm) ticket.canRemember = true;
    if (stage === 'ambiguous' && choices) {
      const distinctSessions = new Set([...choices.values()].map(item => item.session)).size === choices.size;
      ticket.choices = [...choices].map(([id, item]) => ({ id, label: distinctSessions ? item.session : `${item.title} · ${item.session}` }));
    }
    this.last = {
      owner: turn.ownerId, callId: turn.callId,
      view: { token, app: target.app, bundle: target.bundleId, title: target.title, requestId: turn.requestId,
        phase, voice: true, perception: 'controls', expiresAt, action: label, reason, ticket,
        ...(uncertain && { uncertain: true }),
        ...(confirm && { allowOnce: true, modelLabel: '本机模型', scopeLabel: row ? `${row.session} · 场次和入口` : '场次和入口' }) },
      ...(stage === 'complete' && row && {observed:{target,row}}),
      ...(stage === 'handedBack' && !uncertain && { retry: { turn, target, row, intent: scope.intent } }),
    };
    this.changed(turn.ownerId);
  }

  private forget(grant: Permission, status: Exclude<FreefallTicketPermission['status'], 'active'>) {
    clearTimeout(grant.timer);
    grant.monitor.controller.abort();
    this.grant = undefined;
    this.notice = { owner: grant.owner, callId: grant.callId, view: this.permissionView(grant, status),
      until: this.now() + duration };
  }

  private stopReceipt(scope: Scope, reason: string) {
    scope.stopReason = reason;
    if (scope.posting) this.publish(scope, 'opening');
    else this.publish(scope, 'handedBack', scope.opened ? '已打开详情，入场口还没核实。' : undefined, reason);
  }

  invalidate(owner?: string, status: Exclude<FreefallTicketPermission['status'], 'active'> = 'ended', quiet = true) {
    const grant = this.grant;
    const scope = this.scope;
    let changedOwner: string | undefined;
    if (grant && (!owner || grant.owner === owner)) {
      this.forget(grant, status);
      changedOwner = grant.owner;
    }
    if (scope && (!owner || scope.turn.ownerId === owner)) {
      if (!quiet) this.stopReceipt(scope,
        status === 'windowChanged' ? '原窗口已变化' : status === 'expired' ? closed : '已交还给你');
      scope.controller.abort();
      scope.monitor?.controller.abort();
      changedOwner = scope.turn.ownerId;
    }
    if (quiet && this.last && (!owner || this.last.owner === owner)) {
      changedOwner = this.last.owner;
      this.last = undefined;
    }
    if (changedOwner) this.changed(changedOwner);
    return !!scope || !!grant;
  }

  takeOver(owner: string) {
    const affects = this.scope?.turn.ownerId === owner || this.grant?.owner === owner;
    if (!affects) return false;
    this.invalidate(owner, 'revoked', false);
    return true;
  }

  endVoice(owner: string, callId?: string, stopOnly = false) {
    const call = this.scope?.turn.callId ?? this.grant?.callId ?? this.last?.callId;
    if (!callId || !call || call === callId) {
      if (stopOnly) this.takeOver(owner);
      else this.invalidate(owner);
    }
    if (!stopOnly && (!callId || this.lastCall === callId)) {
      this.lastCall = undefined;
      this.requests.clear();
    }
  }

  settings(a: MacSettingAction) {
    const owner = a.ownerId;
    if (a.action === 'freefallTicketRevoke') {
      if (!this.grant || this.grant.owner !== owner || this.grant.token !== a.token || !this.permission(owner) ||
          this.permission(owner)?.status !== 'active') throw Error(closed);
      this.invalidate(owner, 'revoked', false);
      return true;
    }
    const shown = this.last?.owner === owner && this.last.view.token === a.token ? this.last : undefined;
    if (!shown) {
      if (a.action === 'freefallTicketChoose' || a.rememberTicket !== undefined) throw Error(closed);
      return false;
    }
    const stage = shown.view.ticket?.stage;
    const scope = this.scope;
    if (a.allowSimilar !== undefined) throw Error(closed);
    if (a.action === 'freefallDismiss' || a.action === 'freefallStop') {
      if (scope?.token === a.token && a.action === 'freefallStop' && (stage === 'opening' || stage === 'reading'))
        this.takeOver(owner);
      else {
        if (scope && scope.token === a.token) scope.controller.abort();
        this.last = undefined;
        this.changed(owner);
      }
      return true;
    }
    if (a.action === 'freefallTicketChoose' && stage === 'handedBack' && !shown.view.uncertain && a.choiceId === 'recheck') {
      const retry = shown.retry;
      const valid = retry?.turn.recheckValid;
      if (!retry || !valid?.() || !this.allowed(owner) || scope) throw Error(closed);
      void this.run({ ...retry.turn, valid, signal: new AbortController().signal }, retry.intent, retry);
      return true;
    }
    if (!scope || scope.token !== a.token || !this.current(scope)) throw Error(closed);
    if (a.action === 'freefallTicketChoose' && stage === 'ambiguous' && a.choiceId &&
        scope.choices?.has(a.choiceId) && scope.choose) {
      const choose = scope.choose;
      scope.choose = undefined;
      choose(a.choiceId);
      return true;
    }
    if (a.action === 'freefallAllow' && stage === 'review' && scope.approve) {
      if (a.rememberTicket !== undefined && typeof a.rememberTicket !== 'boolean') throw Error(closed);
      const approve = scope.approve;
      scope.approve = undefined;
      approve(a.rememberTicket === true);
      return true;
    }
    throw Error(closed);
  }

  async voice(turn: TicketVoiceTurn) {
    const intent = ticketIntent(turn.text,turn.intent);
    if (!intent || !turn.local || !this.providers.length) return;
    if (!turn.callId || !turn.requestId || !turn.valid() || turn.signal.aborted || !this.allowed(turn.ownerId)) return;
    if (this.lastCall !== turn.callId) {
      if (this.lastCall) this.invalidate();
      this.lastCall = turn.callId;
      this.requests.clear();
    }
    if (this.requests.has(turn.requestId) || this.scope) return { text: '本轮查看已停止。' };
    this.requests.add(turn.requestId);
    return this.run(turn, intent);
  }

  private current(scope: Scope) {
    const { turn, controller, expiresAt } = scope;
    const now = this.now();
    return this.scope === scope && this.allowed(turn.ownerId) && turn.valid() && !turn.signal.aborted &&
      !controller.signal.aborted && now < expiresAt && now >= expiresAt - duration;
  }

  private assert(scope: Scope) {
    if (!this.current(scope)) throw Error(closed);
  }

  private checkedReply(scope: Scope, reply: Record<string, unknown>) {
    this.assert(scope);
    if (reply.freefallPrivacy === 'protected') {
      this.invalidate(scope.turn.ownerId, 'revoked', false);
      this.protectedStep?.(scope.turn.ownerId);
      throw Error(closed);
    }
    return reply;
  }

  private async probe(scope: Scope, target?: Target, key?: string) {
    this.assert(scope);
    const req = { providers: this.providers, ...(target && { pid: target.pid, window: target.window, bundleId: target.bundleId }),
      ...(key && { ticketKey: key }) };
    const reply = this.checkedReply(scope, await this.native('ticketProbe', req, scope.controller.signal));
    if (reply.supported === false && !target) return;
    const provider = this.providers.find(item => item.bundleId === reply.bundleId && item.teamId === reply.teamId);
    if (!provider || !Number.isSafeInteger(reply.pid) || Number(reply.pid) <= 0 ||
        typeof reply.window !== 'string' || !/^[a-z0-9-]{12,180}$/iu.test(reply.window) ||
        !safeField(reply.app) || !safeField(reply.title) || !Array.isArray(reply.tickets) ||
        reply.tickets.length > 24) throw Error('无法核对票务窗口。');
    const observed: Target = { ...provider, pid: Number(reply.pid), window: reply.window, app: reply.app, title: reply.title };
    if (target && !sameTarget(target, observed)) throw Error('原窗口已变化。');
    const rows = reply.tickets.map(rowOf);
    if (rows.some(row => !row) || new Set(rows.map(row => row?.key)).size !== rows.length)
      throw Error('无法核对票务详情。');
    return { target: observed, rows: rows as Row[], entry: key && safeField(reply.entry) ? reply.entry : undefined };
  }

  private async watch(scope: Scope, target: Target) {
    const monitor = { controller: new AbortController(), marker: randomInt(1, 2 ** 44) };
    scope.monitor = monitor;
    const signal = monitor.controller.signal;
    await new Promise<void>((resolve, reject) => {
      const stop = () => reject(Error(closed));
      signal.addEventListener('abort', stop, { once: true });
      const ready = () => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(Error(closed));
        else resolve();
      };
      const stopped = (status: 'revoked' | 'windowChanged') => {
        if (signal.aborted) return;
        reject(Error(closed));
        if (this.scope?.monitor === monitor || this.grant?.monitor === monitor)
          this.invalidate(scope.turn.ownerId, status, false);
      };
      void this.native('watchInput', { pid: target.pid, window: target.window, bundleId: target.bundleId,
        marker: monitor.marker }, signal, ready)
        .then(reply => stopped(reply.interrupted === true ? 'revoked' : 'windowChanged'), () => stopped('windowChanged'));
    });
    this.assert(scope);
    return monitor;
  }

  private wait<T>(scope: Scope, install: (accept: (value: T) => void) => void) {
    const signal = scope.controller.signal;
    return new Promise<T>((resolve, reject) => {
      if (signal.aborted) { reject(Error(closed)); return; }
      const abort = () => reject(Error(closed));
      signal.addEventListener('abort', abort, { once: true });
      install(value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      });
    });
  }

  private async run(turn: TicketVoiceTurn, intent: Intent, retry?: Retry): Promise<{ text: string } | undefined> {
    const scope: Scope = { intent, turn, target: retry?.target, token: randomUUID(), controller: new AbortController(),
      expiresAt: this.now() + duration, opened: false };
    // The prior receipt can only narrow a follow-up. It never grants access.
    const observed = this.last?.owner === turn.ownerId && this.last.callId === turn.callId ? this.last.observed : undefined;
    this.scope = scope;
    this.last = undefined;
    const abort = () => {
      if (scope.controller.signal.aborted) return;
      if (scope.monitor && this.grant?.monitor === scope.monitor) {
        this.invalidate(turn.ownerId, 'revoked', false);
        return;
      }
      if (this.last?.view.token === scope.token) {
        const stage = this.last.view.ticket?.stage;
        if (stage === 'opening' || stage === 'reading') this.stopReceipt(scope, '已交还给你');
        else if (stage === 'review' || stage === 'ambiguous') {
          this.last = undefined;
          this.changed(turn.ownerId);
        }
      }
      scope.monitor?.controller.abort();
      scope.controller.abort();
    };
    turn.signal.addEventListener('abort', abort, { once: true });
    const liveCheck = setInterval(() => { if (!turn.valid()) abort(); }, 80);
    liveCheck.unref();
    scope.timer = setTimeout(() => {
      if (this.scope === scope) this.invalidate(turn.ownerId, 'expired', false);
    }, duration);
    scope.timer.unref();
    try {
      requireFreefall(await this.native('status', {}, scope.controller.signal));
      const source = await this.probe(scope, retry?.target);
      this.assert(scope);
      if (!source) {
        if (this.grant?.owner === turn.ownerId) this.invalidate(turn.ownerId, 'windowChanged', false);
        return;
      }
      scope.target = source.target;
      let grant = this.grant;
      if (grant && (retry || grant.owner !== turn.ownerId || grant.callId !== turn.callId ||
          !sameTarget(grant.target, source.target) || !this.permission(grant.owner) ||
          grant.monitor.controller.signal.aborted)) {
        if (this.grant === grant) this.forget(grant, 'windowChanged');
        grant = undefined;
      }
      const prior = grant?.row ?? (observed && sameTarget(observed.target,source.target) ? observed.row : undefined);
      const matches = retry?.row ? source.rows.filter(row => sameTicket(row, retry.row!)) :
        intent.thisTicket && this.requests.size > 1 && !prior ? [] : ticketSelection(source.rows,intent,prior);
      if (!matches.length) throw Error('票夹里没有找到这场预约。');
      let selected = matches[0];
      if (matches.length > 1) {
        if (grant) this.forget(grant, 'windowChanged');
        grant = undefined;
        if (new Set(matches.map(row => `${row.title}\0${row.session}`)).size !== matches.length)
          throw Error('场次相同，请在票夹里选一张。');
        scope.choices = new Map(matches.map(row => [randomUUID(), row]));
        const choice = await this.wait<string>(scope, accept => {
          scope.choose = accept;
          this.publish(scope, 'ambiguous');
        });
        this.assert(scope);
        selected = scope.choices.get(choice)!;
        scope.choices = undefined;
        scope.token = randomUUID();
      }
      scope.row = selected;
      if (grant && (!sameTicket(grant.row, selected) || !namesTicket(intent, selected))) {
        this.forget(grant, 'windowChanged');
        grant = undefined;
      }
      const remember = grant || turn.automatic ? false : await this.wait<boolean>(scope, accept => {
        scope.approve = accept;
        this.publish(scope, 'review');
      });
      this.assert(scope);
      const monitor = grant?.monitor ?? await this.watch(scope, source.target);
      if (grant) scope.monitor = monitor;
      const checked = await this.probe(scope, source.target, selected.key);
      const currentRow = checked?.rows.find(row => sameTicket(row, selected));
      if (!currentRow) throw Error('预约场次已变化。');
      let entry = currentRow.canOpen ? undefined : checked?.entry;
      if (!entry && currentRow.canOpen) {
        scope.posting = true;
        this.publish(scope, 'opening');
        let result: Record<string, unknown>;
        try {
          this.assert(scope);
          result = await this.native('ticketOpen', { providers: this.providers, pid: source.target.pid,
            window: source.target.window, bundleId: source.target.bundleId, ticketKey: selected.key,
            ticketTitle: selected.title, ticketSession: selected.session, marker: monitor.marker,
            freefall: freefallRevision }, scope.controller.signal);
        } finally { scope.posting = false; }
        const opened = this.checkedReply(scope, result);
        if (opened.ok !== true || opened.dryRun !== false || opened.freefall !== freefallRevision ||
            opened.route !== 'freefall' || opened.events !== 3) throw Error('未核实详情已打开。');
        this.publish(scope, 'reading');
        for (let attempt = 0; attempt < 4 && !entry; attempt++) {
          const detail = await this.probe(scope, source.target, selected.key);
          if (detail?.rows.some(row => sameTicket(row, selected) && !row.canOpen)) {
            scope.opened = true;
            entry = detail.entry;
          }
          if (!entry && attempt < 3) await delay(180, undefined, { signal: scope.controller.signal });
        }
      }
      this.assert(scope);
      if (!entry) throw Error('入场口还没核实。');
      if (remember && !grant) {
        const permission: Permission = { owner: turn.ownerId, callId: turn.callId, token: randomUUID(), target: source.target,
          row: selected, monitor, expiresAt: scope.expiresAt, timer: setTimeout(() => {
            if (this.grant === permission) this.invalidate(turn.ownerId, 'expired', false);
          }, Math.max(0, scope.expiresAt - this.now())) };
        permission.timer.unref();
        this.grant = permission;
        this.notice = undefined;
      }
      const text = selected.session + '，从' + entry + '进。';
      this.publish(scope, 'complete', text);
      return { text };
    } catch (error) {
      const activity = this.activity(turn.ownerId);
      if (activity?.phase === 'stopping' && activity.token === scope.token) {
        const uncertain = error instanceof ComputerStopUnknown;
        this.publish(scope, 'handedBack', undefined, uncertain ? '操作结果还没核实' : scope.stopReason, uncertain);
      } else if (!scope.controller.signal.aborted && this.scope === scope) {
        if (this.grant?.owner === turn.ownerId) this.forget(this.grant, 'windowChanged');
        const uncertain = error instanceof ComputerStopUnknown;
        const reason = error instanceof Error && /^(?:无法核对票务窗口|无法核对票务详情|原窗口已变化|票夹里没有找到这场预约|预约场次已变化|入场口还没核实|未核实详情已打开|场次相同，请在票夹里选一张)[。]$/u.test(error.message)
          ? error.message : '无法核对票务详情。';
        const message = uncertain ? '操作结果还没核实。' : reason;
        this.publish(scope, 'handedBack', scope.opened ? '已打开详情，入场口还没核实。' : undefined, message, uncertain);
        return { text: message };
      }
      return { text: '已停止查看。' };
    } finally {
      clearTimeout(scope.timer);
      clearInterval(liveCheck);
      turn.signal.removeEventListener('abort', abort);
      if (scope.monitor && scope.monitor !== this.grant?.monitor) scope.monitor.controller.abort();
      if (this.scope === scope) this.scope = undefined;
    }
  }
}
