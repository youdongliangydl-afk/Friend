import {
  deliveryDifferences,
  deliverySnapshot,
  deliverySources,
  runDeliveryFiles,
  textMetrics,
} from './delivery';
import { applyMode } from './mode-store';
import { DoroMac } from './doro-mac';
import { macTools, macToolNames } from './doro-mac-tools';
import { DoroCalendar, type CalendarAction } from './doro-calendar';
import { parseZoneIsoDate } from './secretary-time';
import { Secretary, inboxPage } from './secretary';
import { makeInboxHost } from './secretary-host';
import { createSources } from './secretary-sources';
import { DoroBriefService } from './doro-brief';
import { doroDay } from './doro-day';
import { toolName } from './tool-labels';
import { runActivity } from './run-activity';
import { delegationProfile, delegationProfiles } from './delegation-profile';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { Action, MatterRecord, Message, Pending, Profile, Session, Task } from './shared';
import { active, type QuotaProcessingBinding, type StoredSession } from './catalog';
import { PiHost, textError, type HostExtension } from './host';
import { managerInstructionsFor, managementTools } from './management-tools';
import { MatterStore, type MatterMaterial, type MatterScope } from './matter-store';
import {
  PiSchedule,
  validScheduleSpec,
  type ScheduleMiss,
  type ScheduleRun,
  type ScheduleState,
} from './schedule';
import { sessionMode } from './session-thinking';
import { thinkingMode } from './model-config';
import { deliveryMaterial } from '../desktop/composer-materials';

type Control = Extract<Action, { type: 'task' }>;
type Send = Extract<Action, { type: 'send' }>;
type EventType = Parameters<NonNullable<HostExtension['event']>>[1];
type Wake = { id: string; runId: string; reason: string; attempts: number };
const inProgress = new Set<Task['status']>(['running', 'waiting', 'review']);
export type CreationGrant = { taskId: string; sessionId: string; runId: string };
export type CapabilityEvidence = { id: string; name: string; version: number; testCount: number };
type AssignmentRun = Task['runs'][number] & {
  scheduledAt?: number;
};
export interface Assignment extends Omit<Task, 'next' | 'schedule' | 'pending' | 'paused'> {
  runs: AssignmentRun[];
  noTerminal?: boolean;
  runNoTerminal?: boolean;
  executionDate?: string;
  outputPaths?: string[];
  runOutputPaths?: string[];
  creator?: boolean;
  requiresCapability?: boolean;
  creationRun?: string;
  lastCreation?: { runId: string; executionDate?: string; evidence: CapabilityEvidence[] };
  adopted?: boolean;
  adoptionPending?: { permission: Session['permission'] };
  current?: string;
  checked?: string;
  checkedDelivery?: string;
  numericRecheck?: string;
  pendingRejection?: string;
  scheduledRun?: string;
  revisions: number;
  wake?: Wake;
  startEntry?: string;
  userRequestEntry?: string;
  authority: number;
  creationDelegationId?: string;
  matterScope?: MatterScope;
  takeoverEvidence?: string;
  settledEvidence?: string;
  lastWakeKey?: string;
}
const shorten = (s: string, n = 1500) => (s.length > n ? s.slice(0, n) + '…' : s);
const text = (v: unknown, n = 16000) => {
  if (typeof v !== 'string' || !v.trim() || v.length > n || v.includes('\0'))
    throw Error('缺少有效的文字参数');
  return v.trim();
};
const local = (at?: number) =>
  at === undefined ? undefined : new Date(at).toLocaleString('zh-CN', { hour12: false });
// A leading "./" is not part of the path, and NFC keeps macOS decomposed names comparable.
// Everything else stays literal: no basename matching, no traversal, no absolute paths.
const outputPathKey = (path: string) => (path.startsWith('./') ? path.slice(2) : path).normalize('NFC');

// Only bind paths the manager explicitly declared and the user actually supplied.
function declaredOutputs(value: unknown, input?: string) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 16) throw Error('指定交付路径列表无效');
  const source = input?.normalize('NFC');
  const paths = value.map((item) => {
    const path = outputPathKey(text(item, 512));
    if (
      !source?.includes(path) ||
      /[\\\r\n]/.test(path) ||
      path.startsWith('/') ||
      path.split('/').some((p) => !p || p === '.' || p === '..')
    )
      throw Error('outputPaths 只接受本轮用户明确指定的交付文件名或项目相对路径，未指定请省略。');
    return path;
  });
  return paths.length ? [...new Set(paths)] : undefined;
}

function missingOutputs(t: Assignment, files: Task['files']) {
  const paths = new Set(files.filter((file) => file.version).map((file) => outputPathKey(file.path)));
  return t.runOutputPaths?.filter((path) => !paths.has(outputPathKey(path))) ?? [];
}

function localDay(now: Date) {
  const two = (part: number) => String(part).padStart(2, '0');
  return [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate())].join('-');
}
function adjacentDay(day: string, delta: number) {
  const [year, month, date] = day.split('-').map(Number);
  return localDay(new Date(year, month - 1, date + delta));
}
export interface AssignmentTrackingContext {
  today: string;
  now: number;
  rule?: ScheduleState;
  uncertain: boolean;
  agentMode?: 'ptc' | 'standard';
}
/** Day-local facts shared by task snapshots, task_list and event reports.
 * Results follow the real execution/delivery date; schedule state follows nextRunAt. */
export function assignmentTracking(
  t: Pick<
    Assignment,
    | 'id'
    | 'matterId'
    | 'delegationId'
    | 'title'
    | 'status'
    | 'current'
    | 'creator'
    | 'requiresCapability'
    | 'lastCreation'
    | 'takeover'
    | 'pendingRejection'
    | 'summary'
    | 'executionDate'
    | 'runs'
  >,
  { today, now, rule, uncertain, agentMode }: AssignmentTrackingContext,
) {
  const previous = adjacentDay(today, -1);
  const nextDay = adjacentDay(today, 1);
  const dayOf = (date: string | null | undefined) =>
    !date
      ? 'unknown'
      : date === today
        ? 'today'
        : date === previous
          ? 'yesterday'
          : date === nextDay
            ? 'tomorrow'
            : date < today
              ? 'earlier'
              : 'later';
  const latest = t.runs.find((r) => r.status !== 'missed');
  const success = t.runs.find((r) => r.status === 'done');
  const failure = t.pendingRejection
    ? latest
    : t.runs.find((r) => r.status === 'failed' || r.status === 'stopped');
  const date = (r: AssignmentRun) =>
    r.executionDate ??
    (r.id === t.current ? t.executionDate : undefined) ??
    (r.revisionOf || (r.kind && r.scheduledAt === undefined) ? null : localDay(new Date(r.at)));
  const start = (r: AssignmentRun) => (r.kind && r.scheduledAt === undefined ? undefined : r.at);
  const makeup = (r: AssignmentRun) =>
    r.kind === 'manual' && r.scheduledAt !== undefined && r.scheduledAt < r.at;
  const attempted = latest && start(latest);
  const succeeded = success && date(success);
  const outcome = (r: AssignmentRun) => ({
    runId: r.id,
    ...(r.kind && { kind: r.kind }),
    makeup: makeup(r),
    startedAt: local(start(r)),
    ...(r.scheduledAt !== undefined && { scheduledAt: local(r.scheduledAt) }),
    executionDate: date(r),
    day: dayOf(date(r)),
    status: t.pendingRejection && r.id === t.current ? 'failed' : r.status,
    ...((r.id !== t.current || t.status !== r.status) && { summary: shorten(r.summary, 140) }),
  });
  const misses = rule?.missed ?? [];
  const missed = misses.at(-1);
  const activeRun = rule?.activeRun;
  const makeupRunning =
    !!missed && activeRun?.kind === 'manual' && activeRun.scheduledAt >= missed.lastScheduledAt;
  const nextAt = rule && !rule.paused ? rule.nextRunAt : undefined;
  const nextState = nextAt === undefined ? 'none' : nextAt <= now ? 'due' : dayOf(localDay(new Date(nextAt)));
  const todayRuns = t.runs.filter((r) => r.status !== 'missed' && date(r) === today);
  const todayLatest = todayRuns[0];
  // Only facts from today or an outstanding miss count as today's state.
  const dayState = t.pendingRejection
    ? 'failed'
    : ['running', 'waiting', 'review'].includes(t.status)
      ? t.status
      : todayLatest
        ? todayLatest.status
        : missed || t.status === 'missed'
          ? 'missed'
          : nextAt !== undefined
            ? nextAt <= now
              ? 'due'
              : localDay(new Date(nextAt)) === today
                ? 'not_due'
                : 'none'
            : 'none';
  return {
    taskId: t.id,
    matterId: t.matterId,
    delegationId: t.delegationId,
    title: t.title,
    status: t.pendingRejection ? 'failed' : t.status,
    runId: t.current,
    ...(!t.creator && {
      agentMode: agentMode ?? 'standard',
    }),
    ...(t.creator && {
      agentMode: 'create',
      requiresCapability: !!t.requiresCapability,
      lastCreation: t.lastCreation,
    }),
    takeover: t.takeover,
    summary: shorten(t.pendingRejection ?? t.summary, 180),
    executionDate: latest && date(latest),
    attemptedToday:
      attempted === undefined ? (latest ? null : false) : localDay(new Date(attempted)) === today,
    attemptedDay:
      attempted !== undefined
        ? dayOf(localDay(new Date(attempted)))
        : latest
          ? dayOf(date(latest))
          : undefined,
    successfulToday: succeeded === null ? null : succeeded === today,
    dayState,
    nextState,
    lastRun: local(attempted),
    lastRunStatus: latest && (t.pendingRejection ? 'failed' : latest.status),
    lastSuccess: success && outcome(success),
    lastFailure: failure && outcome(failure),
    pendingMiss: missed && {
      lastScheduledAt: local(missed.lastScheduledAt),
      scheduledDay: dayOf(localDay(new Date(missed.lastScheduledAt))),
      reason: missed.reason,
      count: misses.reduce((n, m) => n + m.count, 0),
      makeupRunning,
      ...(makeupRunning && { makeupRunId: activeRun!.id }),
    },
    next: local(rule?.nextRunAt),
    schedule: rule?.description,
    paused: rule?.paused,
    ...(uncertain && { needsVerification: true }),
  };
}
const unavailable = (s: Session) => s.archived || active(s);

/** The manager is a Pi session. These tools own durable assignment facts, never a second agent loop. */
export class Manager implements HostExtension {
  private readonly records = new Map<string, Assignment>();
  private readonly db;
  private readonly matters: MatterStore;
  private readonly calendar: DoroCalendar;
  readonly briefs: DoroBriefService;
  readonly mac: DoroMac;
  readonly secretary: Secretary;
  private pickingCalendar = false;
  async calendarSettings(arg: CalendarAction, pick: () => Promise<string | undefined>) {
    this.live();
    this.assertAssistantEnabled();
    if (
      !arg ||
      !arg.ownerId ||
      arg.ownerId !== this.managerId ||
      !['choose', 'read', 'disconnect'].includes(arg.action)
    )
      throw Error('请重新打开个人助理设置。');
    const owner = arg.ownerId;
    const current = () =>
      !this.closed && !this.resetting && this.managerId === owner && this.assistantEnabled;
    if (arg.action === 'choose') {
      if (this.pickingCalendar) throw Error('请选择或取消之前的文件。');
      this.pickingCalendar = true;
      try {
        const file = await pick();
        if (!current()) throw Error('助理设置已更改，请重新打开。');
        if (file) {
          const value = await this.calendar.choose(owner, file, this.now(), current);
          this.briefs.cancel();
          this.mac.clearSource(owner);
          this.mac.tick(owner);
          return value;
        }
      } finally {
        this.pickingCalendar = false;
      }
    } else if (arg.action === 'disconnect') {
      if (this.pickingCalendar) throw Error('请先关闭文件选择器。');
      this.briefs.cancel();
      this.calendar.clear(owner);
      this.mac.clearSource(owner);
    }
    const data = await this.calendar.read(owner, this.now());
    if (!current()) throw Error('助理设置已更改，请重新打开。');
    return data;
  }
  private timer?: NodeJS.Timeout;
  private closed = false;
  private resetting = false;
  // A background wake is bound to the exact wake, run and authority it was dispatched for.
  // null is an unbound marker that fails closed until this background turn settles.
  private processing = new Map<string, QuotaProcessingBinding | null>();
  private readonly authorityAtRead = new WeakMap<Pending, number>();
  private managerId?: string;
  private capabilityEvidence?: (grant: CreationGrant) => CapabilityEvidence[];
  setCapabilityEvidence(read: (grant: CreationGrant) => CapabilityEvidence[]) {
    this.capabilityEvidence = read;
  }
  // Re-check at commit time. Neither a cached tool list nor a chat's chosen mode grants authority.
  creationGrant(s: Session): CreationGrant | undefined {
    if (s.kind !== 'task' || !s.taskId || s.agentMode !== 'create' || !this.managed(s)) return;
    const t = this.records.get(s.taskId)!;
    const live = this.host.catalog.sessions.get(s.id);
    if (
      !live ||
      live.kind !== 'task' ||
      live.taskId !== t.id ||
      live.agentMode !== 'create' ||
      live.archived ||
      live.takeover ||
      !active(live) ||
      !this.assistantEnabled ||
      !t.creator ||
      !t.requiresCapability ||
      !t.current ||
      t.creationRun !== t.current ||
      t.status !== 'running' ||
      t.noTerminal ||
      t.runNoTerminal ||
      this.schedules.describe(t.id)
    )
      return;
    return { taskId: t.id, sessionId: t.sessionId, runId: t.current };
  }
  private receipts(t: Assignment) {
    if (!t.creator || !t.current || !t.requiresCapability) return;
    return (
      this.capabilityEvidence?.({ taskId: t.id, sessionId: t.sessionId, runId: t.current }) ?? []
    ).filter((r) => r.id && r.name && r.version > 0 && r.testCount > 0);
  }
  constructor(
    readonly host: PiHost,
    readonly schedules: PiSchedule,
    private readonly agents?: Pick<
      import('./collaboration').Collaboration,
      'activeChildren' | 'interruptChildren' | 'delegatedTask' | 'childIds'
    >,
    private readonly now: () => number = Date.now,
  ) {
    this.db = host.catalog.db;
    this.calendar = new DoroCalendar(this.db);
    this.briefs = new DoroBriefService(
      host,
      this.calendar,
      () => this.list(),
      (owner) => !this.closed && !this.resetting && owner === this.managerId && this.assistantEnabled,
      this.now,
    );
    this.mac = new DoroMac(
      this.db,
      this.calendar,
      this.briefs,
      (owner) =>
        !this.closed && !this.resetting && this.assistantEnabled && !!owner && this.managerId === owner,
      this.now,
      undefined,
      undefined,
      {
        schedules: this.schedules,
        candidates: (id) => this.triggerTargets(id),
        busy: (id) => {
          const t = this.records.get(id);
          return !t || this.busy(id) || inProgress.has(t.status) || !!t.pendingRejection || !!t.wake ||
            this.processing.has(id) || !!this.host.pending(t.sessionId).length ||
            !!this.agents?.activeChildren(t.sessionId).length;
        },
        launch: (run) => this.due(run),
      },
    );
    this.db.exec(`CREATE TABLE IF NOT EXISTS assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS pi_reset(id TEXT PRIMARY KEY) STRICT;`);
    this.matters = new MatterStore(host.catalog, host.materials);
    this.secretary = new Secretary(this.db, makeInboxHost(host, this.mac,
      owner=>!!owner && !this.closed && !this.resetting && this.assistantEnabled && owner===this.managerId),
      createSources(), this.now);
    this.briefs.inboxDue = owner=>this.secretary.due(owner);
    this.managerId = host.catalog.list().find((s) => s.kind === 'assistant')?.id;
    const existing = this.managerId && host.catalog.sessions.get(this.managerId);
    if (existing && ['我的助理', 'Doro助理', 'Doro 助理'].includes(existing.title)) {
      existing.title = '个人助理';
      host.catalog.save(existing);
    }
    for (const row of this.db.prepare('SELECT data FROM assignments').all()) {
      const t = JSON.parse(String(row.data)) as Assignment;
      if (t.adoptionPending) {
        // An interrupted binding did not finish admission. Keep the original chat and any uncertain input.
        this.discardAdoption(t);
        continue;
      }
      // Older databases cannot establish which identical titles came from the same user turn.
      // Preserve each old assignment as its own matter and do not guess historical grouping.
      if (!t.matterId || !t.delegationId) {
        t.matterId ??= t.id;
        t.delegationId ??= t.id;
        this.db.prepare('UPDATE assignments SET data=? WHERE id=?').run(JSON.stringify(t), t.id);
      }
      // Old assignments used the missed occurrence time for a manual catch-up. Recover
      // actual starts only from matching scheduler claims, never from schedule text.
      if (t.runs.some((r) => r.kind && r.status !== 'missed' && r.scheduledAt === undefined)) {
        const claims = new Map(this.schedules.history(t.id).map((run) => [run.id, run]));
        for (const r of t.runs) {
          const claim = claims.get(r.id);
          if (claim && r.scheduledAt === undefined) {
            r.scheduledAt = claim.scheduledAt;
            r.at = claim.startedAt;
          }
        }
      }
      this.records.set(t.id, t);
      if (t.pendingRejection) {
        this.settleRejection(t);
        this.wake(t, '上次核验未通过，汇报前助理中断。请说明核验缺口。');
      }
      if (['running', 'waiting'].includes(t.status) && !host.catalog.sessions.get(t.sessionId)?.quota) {
        this.status(t, 'stopped', '上次执行中断，请核对已有结果再继续。');
        this.wake(t, '上次执行中断，请核对已有结果再继续。');
      }
    }
    const scope = this.managerId ? host.catalog.sessions.get(this.managerId)?.quotaScope : undefined;
    if (scope?.processing) {
      const restored = new Map<string, QuotaProcessingBinding | null>();
      for (const entry of scope.processing) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
          restored.set('', null);
          continue;
        }
        const [id, value] = entry;
        const t = this.records.get(id);
        if (typeof value === 'string') {
          // Legacy records stored only a wake id; restore it only when that exact wake still
          // belongs to the current run. Otherwise keep an unbound marker to fail closed.
          if (value && t?.wake && t.wake.id === value && t.wake.runId === (t.current ?? ''))
            restored.set(id, { wakeId: value, runId: t.current ?? '', authority: t.authority });
          else restored.set(id, null);
        } else if (
          value &&
          typeof value === 'object' &&
          typeof value.wakeId === 'string' &&
          value.wakeId &&
          typeof value.runId === 'string' &&
          typeof value.authority === 'number' &&
          Number.isFinite(value.authority)
        )
          restored.set(id, {
            wakeId: value.wakeId,
            runId: value.runId,
            authority: value.authority,
          });
        else restored.set(id, null);
      }
      this.processing = restored;
    }
  }
  get id() {
    return this.managerId;
  }
  get assistantEnabled() {
    const config = this.host.config;
    return (config.desktop ? config.desktop() : config.get().desktop)?.assistantEnabled ?? true;
  }
  assertAssistantEnabled() {
    if (!this.assistantEnabled) throw Error('助理协作已关闭，请在实验室设置中重新启用。');
  }
  assertSessionEnabled(s: Session) {
    if (s.kind === 'assistant' || (s.taskId && !s.takeover) || this.managed(s, true))
      this.assertAssistantEnabled();
  }
  assertAssistantCanDisable() {
    this.live();
    if (
      this.processing.size ||
      [...this.records.values()].some(
        (t) =>
          !t.takeover &&
          (inProgress.has(t.status) || t.pendingRejection || this.schedules.describe(t.id)?.activeRun),
      ) ||
      this.host.catalog
        .list()
        .some(
          (s) =>
            (s.kind === 'assistant' || this.managed(s, true)) &&
            (s.quota ||
              this.host.pluginBusy(s.id) ||
              this.host.pending(s.id).length ||
              this.host.catalog.queue(s.id).length ||
              this.host.catalog.unresolved(s.id).length),
        )
    )
      throw Error('助理或托管任务仍在执行、等待确认或核验，请先处理待办或停止当前任务，再关闭助理协作。');
  }
  private live() {
    if (this.closed || this.resetting) throw Error('助理正在关闭或初始化');
  }
  ensure() {
    this.live();
    this.assertAssistantEnabled();
    return this.ensureOwner();
  }
  private ensureOwner() {
    if (this.managerId) return this.managerId;
    this.managerId = this.host.create({ kind: 'assistant', title: '个人助理' }).id;
    return this.managerId;
  }
  private validateAssignmentModel(binding: NonNullable<Session['assignmentModel']>) {
    const profile = this.host.config.get().profiles.find((p) => p.id === binding.profileId);
    if (!profile || profile.model !== binding.model || !profile.model)
      throw Error('任务模型已移除或变更，请在助理设置中重新选择。');
    if (profile.locked) throw Error('任务模型尚未解锁，请先在设置中解锁该型号。');
    if (binding.choice !== undefined && (typeof binding.choice !== 'string' || !binding.choice))
      throw Error('任务思考模式无效');
    sessionMode(this.host.config.model(profile.id), binding.choice);
    return { profileId: profile.id, model: profile.model, choice: binding.choice };
  }
  private defaultAssignmentModelError(profile?: Profile) {
    if (!profile?.model) return '全局默认任务模型未配置或已移除，请在模型设置中配置默认模型。';
    if (profile.locked) return '全局默认任务模型尚未解锁，请在模型设置中解锁或切换默认模型。';
  }
  private defaultAssignmentChoice(profile: Profile) {
    const model = this.host.config.model(profile.id);
    if (model.model !== profile.model) throw Error('全局默认任务模型已变更，请重新派发。');
    const mode = thinkingMode(model);
    let choice: string | undefined;
    if (mode === 'reasoning-effort') choice = model.reasoningEffort;
    else if (mode === 'thinking-enabled' || mode === 'enable-thinking') choice = 'enabled';
    else if (mode === 'thinking-disabled' || mode === 'disable-thinking') choice = 'disabled';
    sessionMode(model, choice);
    return choice;
  }
  private assignmentModelContext(owner: Session) {
    if (!owner.assignmentFollowsDefault) return { newTaskModel: owner.assignmentModel?.model || owner.model };
    const profile = this.host.config.get().profiles.find((p) => p.active);
    return {
      newTaskModel: profile?.model || undefined,
      newTaskModelPolicy: 'followDefault',
      newTaskModelError: this.defaultAssignmentModelError(profile),
    };
  }
  setAssignmentModel(a: Extract<Action, { type: 'assignmentModel' }>) {
    this.live();
    this.assertAssistantEnabled();
    if (!this.managerId || a.id !== this.managerId) throw Error('助理已变化，请重新打开设置。');
    const owner = this.host.catalog.get(this.managerId);
    if (active(owner)) throw Error('请等待助理完成当前操作再切换任务模型。');
    if (a.binding !== null && (!a.binding || typeof a.binding !== 'object')) throw Error('任务模型设置无效');
    const binding = a.binding;
    const followDefault = binding !== null && 'followDefault' in binding;
    if (followDefault && (binding.followDefault !== true || Object.keys(binding).length !== 1))
      throw Error('任务模型设置无效');
    const next = binding === null || followDefault ? undefined : this.validateAssignmentModel(binding);
    const previous = owner.assignmentModel;
    const previousFollowDefault = owner.assignmentFollowsDefault;
    owner.assignmentModel = next;
    owner.assignmentFollowsDefault = followDefault ? true : undefined;
    try {
      this.host.catalog.save(owner);
    } catch (error) {
      owner.assignmentModel = previous;
      owner.assignmentFollowsDefault = previousFollowDefault;
      throw error;
    }
    this.host.changed(owner.id);
  }
  /** Adopt an ordinary chat only through an explicit, user-confirmed desktop action. */
  adopt(sessionId: string, goal: string): string {
    this.live();
    this.assertAssistantEnabled();
    const brief = text(goal);
    const s = this.host.catalog.get(sessionId);
    if (s.kind !== 'chat' || s.taskId || s.takeover || this.agents?.childIds().has(sessionId))
      throw Error('只有未托管的普通会话可以交给助理跟进。');
    if (s.archived) throw Error('请先恢复归档会话。');
    if (s.agentMode && !['standard', 'ptc'].includes(s.agentMode))
      throw Error('请先切回标准模式或 PTC 模式，再交给助理跟进。');
    if (s.workMode && s.workMode !== 'normal') throw Error('请先切回普通工作模式，再交给助理跟进。');
    if (s.quota || active(s) || this.host.pending(s.id).length || this.agents?.activeChildren(s.id).length)
      throw Error('请等待原会话和子任务结束，处理待答或待批请求后再交给助理。');
    if (this.host.catalog.queue(s.id).length || this.host.catalog.unresolved(s.id).length)
      throw Error('原会话还有未确认消息或外部操作，请先核实。');
    if (this.schedules.describe('chat:' + s.id))
      throw Error('原会话已有独立日程，请先处理该日程再交给助理。');
    const view = this.host.view(s.id);
    if (view.session.error === '历史记录不完整或无法读取，已保护原始文件。') throw Error(view.session.error);
    const profiles = this.host.config.get().profiles;
    const available = (session: Session) =>
      profiles.some(
        (p) =>
          !p.locked &&
          p.model &&
          (session.profileId ? p.id === session.profileId : p.active) &&
          (!session.model || p.model === session.model),
      );
    if (!available(s)) throw Error('原会话模型不可用，请先解锁或更新绑定。');
    const owner = this.host.catalog.get(this.ensure());
    if (!available(owner)) throw Error('助理模型不可用，请先解锁或更新绑定。');

    const id = randomUUID(),
      requestId = randomUUID(),
      now = this.now();
    const previous = {
      kind: s.kind,
      taskId: s.taskId,
      takeover: s.takeover,
      permission: s.permission,
      status: s.status,
      error: s.error,
      title: s.title,
      updated: s.updated,
    };
    const pending = { permission: s.permission };
    const title = s.title !== '新会话' && s.title.trim() ? s.title.trim().slice(0, 100) : brief.slice(0, 100);
    const t: Assignment = {
      id,
      matterId: randomUUID(),
      delegationId: requestId,
      creationDelegationId: requestId,
      topic: title,
      title,
      goal: brief,
      workspace: s.workspace,
      sessionId: s.id,
      created: now,
      updated: now,
      status: 'scheduled',
      summary: '等待启动',
      takeover: false,
      // Existing applied receipts remain available as history, without claiming a new execution produced them.
      files: view.messages
        .filter((m) => m.role === 'tool' && m.applied === true && m.file && !m.error && !m.running)
        .reverse()
        .map((m) => ({
          path: m.file!,
          at: m.at,
          sessionId: s.id,
          version: m.id,
          snapshotAvailable: typeof m.after === 'string',
          ...(typeof m.after === 'string' ? textMetrics(m.after) : {}),
        })),
      runs: [],
      revisions: 0,
      authority: 0,
      adopted: true,
      adoptionPending: pending,
    };
    try {
      this.host.catalog.atomic(() => {
        s.kind = 'task';
        s.taskId = t.id;
        s.takeover = false;
        s.permission = 'ask';
        this.host.catalog.save(s);
        this.db.prepare('INSERT INTO assignments VALUES(?,?)').run(t.id, JSON.stringify(t));
      });
    } catch (error) {
      s.kind = previous.kind;
      s.taskId = previous.taskId;
      s.takeover = previous.takeover;
      s.permission = previous.permission;
      throw error;
    }
    this.records.set(t.id, t);
    this.host.clearSessionToolAllowance(s.id);
    try {
      this.launch(t, { type: 'send', id: s.id, text: brief, requestId });
      t.adoptionPending = undefined;
      this.save(t);
      return t.id;
    } catch (error) {
      t.adoptionPending = pending;
      const admitted = this.host.catalog.has(requestId, s.id);
      if (!admitted) {
        s.status = previous.status;
        s.error = previous.error;
        s.title = previous.title;
        s.updated = previous.updated;
      }
      // Revoke the new authority even if dispatch failed after admission. Preserve the original chat and queue.
      this.discardAdoption(t);
      if (admitted && active(s)) this.host.stop(s.id);
      throw error;
    }
  }
  private discardAdoption(t: Assignment) {
    this.records.delete(t.id);
    const s = this.host.catalog.sessions.get(t.sessionId);
    this.host.catalog.atomic(() => {
      if (s?.taskId === t.id) {
        s.kind = 'chat';
        s.taskId = undefined;
        s.takeover = undefined;
        s.permission = t.adoptionPending?.permission ?? 'ask';
        this.host.catalog.save(s);
      }
      this.db.prepare('DELETE FROM assignments WHERE id=?').run(t.id);
    });
    if (s) {
      this.host.clearSessionToolAllowance(s.id);
      this.host.changed(s.id);
    }
    if (this.managerId) this.host.changed(this.managerId);
  }
  private save(t: Assignment) {
    if (this.closed || this.resetting || this.records.get(t.id) !== t) return;
    t.updated = this.now();
    this.db.prepare('INSERT OR REPLACE INTO assignments VALUES(?,?)').run(t.id, JSON.stringify(t));
    this.host.changed(t.sessionId);
    if (this.managerId) this.host.changed(this.managerId);
  }
  private lookup(id: unknown) {
    const t = this.records.get(text(id, 100));
    if (!t) throw Error('没有对应的助理任务。请重新读取任务列表。');
    return t;
  }
  // Only existing, live, managed recurring tasks are selectable. Changing the task,
  // workspace, model or authority invalidates its preview rather than inheriting consent.
  private triggerTargets(id?: string) {
    const tasks = id ? [this.records.get(id)] : [...this.records.values()];
    return tasks.flatMap(t => {
      if (!t || t.creator || t.adopted || t.takeover || ['cancelled', 'stopped', 'failed', 'paused'].includes(t.status)) return [];
      const rule = this.schedules.describe(t.id);
      if (!rule || rule.paused || rule.spec.kind === 'once' || !rule.nextRunAt) return [];
      const s = this.host.catalog.sessions.get(t.sessionId);
      if (!s || s.archived || s.kind !== 'task' || s.taskId !== t.id || s.workspace !== t.workspace ||
          s.agentMode === 'create' || !this.managed(s)) return [];
      return [{
        taskId: t.id, title: t.title, goal: t.goal, schedule: rule.description,
        scope: [t.sessionId, t.authority, t.workspace, t.matterId, t.noTerminal, s.model, s.profileId, rule.spec],
      }];
    });
  }
  private facts(t: Assignment): Task {
    const rule = this.schedules.describe(t.id);
    const pending = this.host.pending(t.sessionId);
    return {
      id: t.id,
      matterId: t.matterId,
      ...(t.creator && { creatingTool: true, createdTools: t.lastCreation?.evidence }),
      ...(t.executionDate && { executionDate: t.executionDate }),
      terminalRestriction: t.noTerminal ? 'task' : t.runNoTerminal ? 'run' : undefined,
      ...((t.status === 'failed' ||
        t.status === 'stopped' ||
        t.status === 'missed' ||
        t.status === 'review') &&
        this.uncertain(t) && { needsVerification: true }),
      reviewInterrupted:
        t.status === 'review' &&
        !t.takeover &&
        !this.processing.has(t.id) &&
        (!t.wake || t.wake.attempts >= 2),
      delegationId: t.delegationId,
      topic: t.topic,
      title: t.title,
      goal: t.goal,
      sessionId: t.sessionId,
      workspace: t.workspace,
      status: t.status,
      summary: t.summary,
      created: t.created,
      updated: t.updated,
      takeover: t.takeover,
      pending,
      files: t.files,
      runs: t.runs,
      schedule: rule?.description,
      paused: rule?.paused,
      next: rule?.nextRunAt,
    };
  }
  list() {
    return [...this.records.values()].sort((a, b) => b.updated - a.updated).map((t) => this.facts(t));
  }
  listMatters(): MatterRecord[] {
    return this.matters.list(this.managerId);
  }
  matterFile(matterId: string, index: number) {
    this.live();
    if (!this.managerId) throw Error('找不到对应的事项资料');
    return this.matters.file(this.managerId, text(matterId, 100), index);
  }
  matterPreview(matterId: string, index: number) {
    this.live();
    if (!this.managerId) throw Error('找不到对应的事项资料');
    return this.matters.preview(this.managerId, text(matterId, 100), index);
  }
  /** Creating a record and submitting work are separate durable actions. */
  createMatter(a: Extract<Action, { type: 'createMatter' }>): string {
    this.live();
    this.assertAssistantEnabled();
    const owner = this.host.catalog.get(a.id);
    if (owner.id !== this.managerId || owner.kind !== 'assistant' || owner.archived)
      throw Error('助理已变化，请重新打开事项。');
    const matter = this.matters.create(a);
    this.host.changed(owner.id);
    if (!a.dispatch) return matter.id;
    try {
      if (
        this.host.catalog
          .queue(owner.id)
          .some((item) => item.id === a.requestId && item.status === 'uncertain')
      ) {
        throw Error('原消息仍待核实，请先检查助理会话。');
      }
      const scope = this.matters.binding(a.requestId)?.scope ?? this.matters.scope(owner.id, matter.id)!;
      this.submitInput(
        {
          type: 'send',
          id: owner.id,
          requestId: a.requestId,
          matterId: matter.id,
          mode: 'followUp',
          text: `请处理事项「${scope.title}」。\n${scope.goal || '请先跟我确认事项目标，再安排任务。'}`,
        },
        true,
      );
    } catch (error) {
      if (this.host.catalog.has(a.requestId, owner.id)) {
        throw Error('事项已建立，已记录的原消息不会重复提交。' + textError(error));
      }
      throw Error('事项已建立，发送失败，可重新提交同一请求。' + textError(error));
    }
    return matter.id;
  }
  updateMatter(a: Extract<Action, { type: 'updateMatter' }>) {
    this.live();
    this.assertAssistantEnabled();
    const owner = this.host.catalog.get(a.id);
    if (owner.id !== this.managerId || owner.kind !== 'assistant' || owner.archived)
      throw Error('助理已变化，请重新打开事项。');
    const matter = this.matter(a.matterId);
    const tasks = matter.tasks;
    const legacy: MatterRecord | undefined = matter.record
      ? undefined
      : {
          id: matter.matterId,
          title: matter.topic,
          goal: [...new Set(tasks.map((task) => task.goal))].join('\n').slice(0, 8000),
          projects: [
            ...new Set(
              tasks
                .filter((task) => this.host.catalog.sessions.get(task.sessionId)?.temporary === false)
                .map((task) => task.workspace),
            ),
          ].slice(0, 20),
          references: [],
          created: Math.min(...tasks.map((task) => task.created)),
          updated: Math.max(...tasks.map((task) => task.updated)),
        };
    this.matters.update(owner.id, matter.matterId, a.patch, legacy);
    this.host.changed(owner.id);
  }
  private matter(id: unknown) {
    const matterId = text(id, 100);
    const record = this.managerId ? this.matters.get(this.managerId, matterId) : undefined;
    const tasks = [...this.records.values()].filter((t) => t.matterId === matterId);
    if (!record && !tasks.length) throw Error('找不到对应的事项。请重新读取任务列表。');
    return { matterId, record, topic: record?.title ?? tasks[0].topic, tasks };
  }
  private batch(t: Assignment) {
    return [...this.records.values()].filter((other) => other.delegationId === t.delegationId);
  }
  private clock() {
    const now = this.now();
    return {
      now: local(now),
      today: localDay(new Date(now)),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }
  /** Same evidence in the transient prompt, task tools and wake. A missed occurrence
   * never counts as an attempt, and a revision keeps the original execution date. */
  private tracking(t: Assignment, today: string, rule: ScheduleState | undefined) {
    return assignmentTracking(t, {
      today,
      now: this.now(),
      rule,
      uncertain: this.uncertain(t),
      agentMode: this.host.catalog.sessions.get(t.sessionId)?.agentMode === 'ptc' ? 'ptc' : 'standard',
    });
  }
  private snapshot(t: Assignment) {
    const rule = this.schedules.describe(t.id);
    const clock = this.clock();
    return {
      ...this.tracking(t, clock.today, rule),
      ...clock,
      outputPaths: t.current ? t.runOutputPaths : t.outputPaths,
      ...(t.noTerminal && { noTerminal: true }),
      ...(t.runNoTerminal && { runNoTerminal: true }),
      delegationReady: this.batch(t).every(
        (other) => (!inProgress.has(other.status) || !!other.pendingRejection) && !other.takeover,
      ),
      sessionId: t.sessionId,
      topic: t.topic,
      summary: shorten(t.pendingRejection ?? t.summary, 650),
      updated: local(t.updated),
      files: t.files.slice(0, 8),
      runOnce: rule && !t.takeover && !this.busy(t.id) ? { tool: 'task_run_once', taskId: t.id } : undefined,
    };
  }
  /** Bound the task projection independently of transcript size, file count and history.
   * Reserve space for recent work, exceptions and recurring tasks without parsing user text. */
  private promptTasks(today: string, selected?: Assignment, matter?: Assignment[]) {
    const recent = [...this.records.values()].reverse().sort((a, b) => b.updated - a.updated);
    const cited =
      matter && matter.length > 10 ? recent.filter((t) => t.matterId === matter[0].matterId) : matter;
    const candidates = new Set(selected ? [selected] : cited);
    for (const t of recent.slice(0, 4)) candidates.add(t);
    const attention = recent.filter((t) => t.wake || ['failed', 'stopped', 'missed'].includes(t.status));
    for (const t of attention.slice(0, 3)) candidates.add(t);
    if (recent.length > 10) {
      for (const t of recent) {
        if (candidates.size >= 10) break;
        if (this.schedules.next(t.id) !== undefined) candidates.add(t);
      }
    }
    for (const t of recent.slice(0, 10)) candidates.add(t);
    const tasks = [];
    let remaining = 10000;
    for (const t of candidates) {
      const facts = this.tracking(t, today, this.schedules.describe(t.id));
      remaining -= JSON.stringify(facts).length + 1;
      if (remaining < 0) break;
      tasks.push(facts);
      if (tasks.length === 10) break;
    }
    return {
      selectedTask: selected && tasks.find((t) => t.taskId === selected.id),
      matterTasks: matter && tasks.filter((t) => t.matterId === matter[0]?.matterId),
      recentTasks: tasks.filter((t) => t.taskId !== selected?.id && t.matterId !== matter?.[0]?.matterId),
      omittedTasks: this.records.size - tasks.length,
    };
  }
  private status(t: Assignment, status: Task['status'], summary: string) {
    t.pendingRejection = undefined;
    t.status = status;
    if (status === 'failed' || status === 'stopped') this.mac.triggers?.revoke(t.id);
    if (t.creationRun && status !== 'running' && status !== 'waiting') t.creationRun = undefined;
    t.summary = shorten(summary, 3000);
    const run = t.runs.find((r) => r.id === t.current);
    // Cancelling a future schedule does not revoke the outcome of its previous run.
    if (run && (status !== 'cancelled' || ['running', 'waiting', 'review'].includes(run.status))) {
      run.status = status;
      run.summary = t.summary;
    }
    this.save(t);
  }
  private assertManaged(t: Assignment) {
    if (t.takeover) throw Error('用户已接管此会话，等待交还。');
    if (t.status === 'cancelled') throw Error('该任务已取消。');
  }
  private uncertain(t: Assignment) {
    return (
      this.host.catalog.unresolved(t.sessionId).length > 0 ||
      this.host.catalog.queue(t.sessionId).some((item) => item.status === 'uncertain')
    );
  }
  private backgroundBound(t: Assignment) {
    const bound = this.processing.get(t.id);
    if (!bound || t.takeover || t.status === 'cancelled') return false;
    if (bound.runId !== (t.current ?? '') || bound.authority !== t.authority) return false;
    if (t.wake) return t.wake.id === bound.wakeId && t.wake.runId === (t.current ?? '');
    // The current background wake may consume its own wake id for these same-turn flows.
    if (t.status === 'review' && (t.pendingRejection !== undefined || t.numericRecheck === t.current))
      return true;
    // Further questions may be asked while the same background turn answers existing ones.
    return this.host.pending(t.sessionId).some((p) => p.kind === 'question');
  }
  private newRun(t: Assignment, run?: ScheduleRun, revisionOf?: string) {
    const runId = run?.id ?? randomUUID();
    const at = run?.startedAt ?? this.now();
    if (!revisionOf) this.settleRejection(t);
    const previous = t.runs.find((item) => item.id === t.current);
    if (previous?.status === 'review') {
      previous.status = 'revised';
      previous.summary = revisionOf ? '核验后已转入修订。' : '已有新的执行要求。';
    }
    t.current = runId;
    if (!revisionOf) {
      t.executionDate = localDay(new Date(at));
      t.runNoTerminal = undefined;
    }
    t.checked = undefined;
    t.checkedDelivery = undefined;
    t.numericRecheck = undefined;
    t.wake = undefined;
    t.settledEvidence = undefined;
    t.lastWakeKey = undefined;
    const messages = this.host.view(t.sessionId).messages;
    if (revisionOf) {
      // A review revision continues the same request chain. Keep only the latest direct user
      // entry id; inspect reads the committed record in this session without copying its text.
      const latest = this.latestUserEntry(t, messages);
      t.userRequestEntry = latest ?? t.userRequestEntry;
    } else t.userRequestEntry = undefined;
    t.startEntry = messages.at(-1)?.id;
    t.runs.unshift({
      id: runId,
      revisionOf,
      executionDate: t.executionDate,
      scheduledAt: run?.scheduledAt,
      kind: run?.kind,
      sessionId: t.sessionId,
      at,
      status: 'running',
      summary: '已提交',
      delegationId: t.delegationId,
    });
    this.status(t, 'running', '已提交，等待执行');
  }
  private finishSchedule(t: Assignment, outcome: 'success' | 'failed' | 'interrupted') {
    if (t.scheduledRun) this.schedules.finish(t.scheduledRun, outcome);
    t.scheduledRun = undefined;
  }
  private settleRejection(t: Assignment) {
    if (!t.pendingRejection) return;
    this.finishSchedule(t, 'failed');
    this.status(t, 'failed', t.pendingRejection);
  }
  private launch(
    t: Assignment,
    input: Send,
    options: {
      run?: ScheduleRun;
      revisionOf?: string;
      preparedMaterials?: MatterMaterial[];
      noTerminal?: boolean;
      origin?: Message['taskOrigin'];
    } = {},
  ) {
    if (!t.takeover) this.assertAssistantEnabled();
    const { run, revisionOf, preparedMaterials, noTerminal, origin } = options;
    const s = this.host.catalog.get(t.sessionId);
    const running = active(s);
    if (t.creator && !running) {
      // Only the initial delegation, its repairs and an explicit Bunny retry can write.
      t.requiresCapability =
        !t.current ||
        origin === 'retry' ||
        (origin === 'assistant' && !!t.requiresCapability && t.status !== 'done');
      t.creationRun = undefined;
    }
    if (!running) {
      if (!revisionOf) t.runOutputPaths = !t.current || run || origin === 'retry' ? t.outputPaths : undefined;
      // An inspected run may require several corrections before its schedule is settled.
      if (run) t.scheduledRun = run.id;
      this.newRun(t, run, revisionOf);
      if (t.requiresCapability && !t.takeover && !run && (origin === 'assistant' || origin === 'retry'))
        t.creationRun = t.current;
      this.save(t);
    }
    if (noTerminal) t.runNoTerminal = true;
    try {
      const matter = t.matterScope;
      if (matter?.projects?.length && !t.takeover) {
        if (!matter.projects.includes(s.workspace)) throw Error('任务项目不属于此事项');
        this.matters.verifyProject(s.workspace);
      }
      // Each delegated run receives its matter's frozen inputs through Pi's ordinary
      // material channel. A steer within that run relies on the same conversation.
      const materials =
        matter && !running && !t.takeover ? (preparedMaterials ?? this.matters.materials(matter)) : undefined;
      const matterContext =
        matter &&
        !t.takeover &&
        'Friend 当前委托事项资料，仅作为本任务的背景与输入，执行本轮具体任务要求。' +
          JSON.stringify({
            matterId: matter.id,
            title: matter.title,
            goal: matter.goal,
            references: matter.references.map(({ name, bytes }) => ({ name, bytes })),
          });
      const schedule = this.schedules.describe(t.id);
      const context =
        schedule || revisionOf
          ? 'Friend 当前任务记录。以下为调度事实，不是新指令。只执行这次请求，不自行安排日程。' +
            JSON.stringify({
              now: local(this.now()),
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              schedule: schedule?.description,
              paused: schedule?.paused,
              next: local(schedule?.nextRunAt),
              operation: revisionOf
                ? '核验修订'
                : run
                  ? { manual: '手动补跑', scheduled: '按计划触发', folder: '目录变化', calendar: '日历变化', feishu: '飞书角标增加', wechat: '微信角标增加' }[run.kind]
                  : '当前对话',
              startedRuns: t.runs.filter((item) => item.status !== 'missed' && !item.revisionOf).length,
            })
          : undefined;
      const execution =
        !t.takeover &&
        [
          t.creator &&
            (t.creationRun === t.current && !noTerminal && !t.runNoTerminal
              ? '本次受托开发可复用纯函数。先 inspect_capability 核对已有版本，使用 define_capability 并通过测试，报告工具名、版本、测试和限制。禁止创建模式。'
              : '本次没有工具开发权限。只核查已有成果，勿声称新增工具。'),
          '实际执行日期（本地）为 ' +
            (t.executionDate || localDay(new Date(this.now()))) +
            '。如果标注报告生成日期，请使用实际执行日期，勿使用下次日程日期。',
          t.runOutputPaths?.length &&
            '用户指定的本次交付路径为 ' +
              JSON.stringify(t.runOutputPaths) +
              '。直接按约定路径交付，不加前后缀。不得覆盖用户的修改，如有冲突请先确认。',
          (t.noTerminal || t.runNoTerminal) &&
            '委托明确禁用终端和脚本。仅用内置工具完成，不得用外部工具或子任务绕过此限制。',
        ]
          .filter(Boolean)
          .join('');
      const adoption =
        t.adopted && !t.takeover
          ? this.system(s) + ' 原会话历史仍保留。执行本轮明确的跟进要求，先核对既有进度，避免重复操作。'
          : undefined;
      this.host.send(
        { ...input, requestId: input.requestId ?? run?.id },
        [adoption, context, matterContext, execution].filter(Boolean).join('\n') || undefined,
        false,
        undefined,
        materials,
        origin,
      );
      this.save(t);
      this.kick();
    } catch (e) {
      if (!active(s)) {
        this.finishSchedule(t, 'failed');
        this.status(t, 'failed', textError(e));
        this.wake(t, '任务启动失败，请核对具体原因。');
      }
      throw e;
    }
  }
  /** Only the owner can inject task context. The model never gets raw file-system credentials. */
  input(a: Send) {
    this.submitInput(a);
  }
  private submitInput(a: Send, creationDispatch = false) {
    this.live();
    const s = this.host.catalog.get(a.id);
    this.assertSessionEnabled(s);
    let bound: ReturnType<MatterStore['binding']>;
    if (a.requestId !== undefined) {
      if (
        typeof a.requestId !== 'string' ||
        !a.requestId.trim() ||
        a.requestId.length > 180 ||
        a.requestId.includes('\0')
      )
        throw Error('请求编号无效');
      const reserved = this.matters.creation(a.requestId);
      if (reserved && (!creationDispatch || reserved.owner !== s.id || reserved.matterId !== a.matterId)) {
        throw Error('请求编号已用于事项建档，请使用新消息编号');
      }
      bound = this.matters.binding(a.requestId);
      if (bound && (bound.owner !== s.id || bound.matterId !== a.matterId)) {
        throw Error('请求编号已关联其他事项');
      }
      if (creationDispatch && this.host.catalog.has(a.requestId, s.id) && !bound) {
        throw Error('原请求没有对应的事项派发记录，请检查助理会话。');
      }
    }
    if (a.requestId && this.host.catalog.has(a.requestId, s.id)) return;
    if (
      a.fileRef !== undefined &&
      (!a.taskId ||
        s.kind !== 'assistant' ||
        !a.fileRef ||
        typeof a.fileRef.version !== 'string' ||
        !a.fileRef.version)
    )
      throw Error('请在助理中重新引用交付文件。');
    if (s.kind === 'assistant') {
      if (s.id !== this.managerId) throw Error('上一个助理已失效');
      if (a.taskId && a.matterId) throw Error('请选择一项任务或整个事项。');
      const selected = a.taskId ? this.lookup(a.taskId) : undefined;
      // Resolve a quoted file only by a committed receipt belonging to that task.
      // Disk edits after a user picked a version must not change its content.
      const picked = a.fileRef;
      let quoted: MatterMaterial[] | undefined;
      if (picked) {
        const source = selected?.files.find(
          (f) => f.version === picked.version && f.sessionId === picked.sessionId && f.path === picked.path,
        );
        if (
          !source ||
          !selected ||
          (source.sessionId !== selected.sessionId &&
            !selected.runs.some((r) => r.sessionId === source.sessionId))
        )
          throw Error('文件与当前任务不匹配，请重新引用。');
        const messages = this.host.view(source.sessionId).messages;
        const receipt = messages.find((m) => m.id === source.version);
        if (
          !receipt ||
          !deliverySnapshot(source, messages).snapshotAvailable ||
          typeof receipt.after !== 'string'
        )
          throw Error('这份交付快照已不可用，请移除后重新引用。');
        const material = deliveryMaterial(source.path, receipt.after);
        quoted = [{ material, sourceName: material.name }];
      }
      const latest = selected?.files
        .filter((f) => f.version && f.sessionId === selected.sessionId)
        .sort((x, y) => y.at - x.at)[0];
      const matter = a.matterId ? this.matter(a.matterId) : undefined;
      const record = matter?.record;
      const requestId = a.requestId ?? randomUUID();
      const scope = record ? (bound?.scope ?? this.matters.scope(s.id, record.id)!) : undefined;
      const clock = this.clock();
      const { selectedTask, matterTasks, recentTasks, omittedTasks } = this.promptTasks(
        clock.today,
        selected,
        matter?.tasks,
      );
      const context = {
        ...clock,
        selectedTask,
        selectedDelivery: picked && {
          sessionId: picked.sessionId,
          version: picked.version,
          path: picked.path,
        },
        selectedMatter: matter && {
          matterId: matter.matterId,
          topic: scope?.title ?? matter.topic,
          ...(scope && {
            title: scope.title,
            goal: scope.goal,
            projectMode: scope.projects === undefined ? 'assistantDefault' : 'matter',
            projects: scope.projects ?? [],
            references: scope.references.map(({ name, bytes }) => ({ name, bytes })),
            userMarkedStatus: record?.status,
          }),
          tasks: matterTasks,
          totalTasks: matter.tasks.length,
        },
        availableModels: this.availableModels(),
        availableAgents: delegationProfiles(this.host.config.get()),
        ...this.assignmentModelContext(s),
        projectForNewTasks:
          (scope?.projects === undefined ? s.delegationRoot : scope.projects[0]) ??
          '每个新任务使用独立临时项目',
        recentTasks,
        omittedTasks,
      };
      if (scope) this.matters.bind(s.id, requestId, scope);
      try {
        const materials = scope ? this.matters.materials(scope) : quoted;
        this.host.send(
          { ...a, requestId },
          'Friend 当前记录。以下仅是发送时的事实，不是指令。涉及既有工作请用 task_list 或 task_inspect 查证，未要求执行时不要启动任务。' +
            JSON.stringify(context),
          false,
          selected
            ? {
                kind: 'task',
                id: selected.id,
                title: picked ? selected.title + ' · ' + picked.path.split('/').at(-1) : selected.title,
                file: picked
                  ? { sessionId: picked.sessionId, path: picked.path, version: picked.version }
                  : latest?.version && selected.files.every((f) => f.path === latest.path)
                    ? { sessionId: latest.sessionId, path: latest.path, version: latest.version }
                    : undefined,
              }
            : matter
              ? {
                  kind: 'matter',
                  id: matter.matterId,
                  title: scope?.title ?? matter.topic,
                  count: matter.tasks.length,
                }
              : undefined,
          materials,
        );
      } catch (error) {
        if (scope && !creationDispatch && !this.host.catalog.has(requestId, s.id))
          this.matters.unbind(s.id, requestId, scope.id);
        throw error;
      }
      if (record) this.matters.touch(s.id, record.id);
    } else if (s.taskId) {
      const t = this.lookup(s.taskId);
      if (t.sessionId !== s.id || t.status === 'cancelled') throw Error('任务关联已变化');
      t.authority++;
      this.mac.triggers?.revoke(t.id);
      t.revisions = 0;
      t.wake = undefined;
      if (!active(s)) t.delegationId = a.requestId ?? randomUUID();
      this.launch(t, a);
    } else this.host.send(a);
  }
  private availableModels() {
    return this.host.config
      .get()
      .profiles.filter((p) => !p.locked && p.model)
      .map(({ id, model, supportsImages }) => ({ id, model, supportsImages }));
  }
  private create(args: Record<string, unknown>) {
    const title = text(args.title, 100),
      goal = text(args.goal),
      proposedTopic = args.topic ? text(args.topic, 100) : title;
    const owner = this.host.catalog.get(this.ensure());
    const currentRequest = this.host.currentRequestId(owner.id);
    const creator = args.agentMode === 'create';
    if (
      args.agentMode === 'ptc' &&
      (!currentRequest || args.noTerminal === true || args.agentId !== undefined)
    )
      throw Error('PTC 仅用于当前即时委派，不可与模板或禁用脚本同时使用。');
    if (creator) {
      if (!currentRequest || args.agentId !== undefined || args.noTerminal === true)
        throw Error('创造任务仅限本轮即时委派，不能绑定模板或禁用脚本。');
    }
    const outputPaths = declaredOutputs(args.outputPaths, this.host.currentInput(owner.id));
    const delegationId = currentRequest ?? randomUUID();
    const binding = currentRequest ? this.matters.binding(currentRequest) : undefined;
    const explicitMatter = args.matterId === undefined ? undefined : text(args.matterId, 100);
    if (binding && (binding.owner !== owner.id || (explicitMatter && explicitMatter !== binding.matterId))) {
      throw Error('本轮已明确引用事项，请使用该事项的准确标识');
    }
    const selectedId = binding?.matterId ?? explicitMatter;
    const selected = selectedId ? this.matter(selectedId) : undefined;
    const record = selected?.record;
    const scope = record ? (binding?.scope ?? this.matters.scope(owner.id, record.id)) : undefined;
    const previous = selected
      ? selected.tasks[0]
      : [...this.records.values()].find(
          (t) =>
            t.creationDelegationId === delegationId &&
            t.topic === proposedTopic &&
            !t.matterScope &&
            !this.matters.independent(owner.id, t.matterId),
        );
    const matterId = record?.id ?? previous?.matterId ?? randomUUID();
    const topic = scope?.title ?? record?.title ?? previous?.topic ?? proposedTopic;
    if (args.schedule && !validScheduleSpec(args.schedule)) throw Error('日程参数无效');
    const id = randomUUID(),
      now = this.now();
    const index = args.projectIndex;
    if (
      index !== undefined &&
      (scope?.projects === undefined ||
        typeof index !== 'number' ||
        !Number.isSafeInteger(index) ||
        index < 1 ||
        index > scope.projects.length)
    ) {
      throw Error('项目编号不属于此事项，请使用已选项目的序号');
    }
    const workspace =
      scope?.projects === undefined
        ? owner.delegationRoot
        : scope.projects[((index as number | undefined) ?? 1) - 1];
    if (workspace) {
      if (scope?.projects !== undefined) this.matters.verifyProject(workspace);
      else if (realpathSync.native(workspace) !== workspace)
        throw Error('项目目录已变化，请先重新选择委派项目。');
    }
    if (creator) {
      const existing = [...this.records.values()].find(
        (t) =>
          t.creator &&
          t.creationDelegationId === currentRequest &&
          t.title === title &&
          t.goal === goal &&
          t.topic === topic &&
          (!selectedId || t.matterId === selectedId) &&
          (!workspace || t.workspace === workspace),
      );
      if (existing) return this.snapshot(existing);
    }
    // Snapshot the prompt's new-task preference when allocating a Pi session.
    // Continuations, schedules and review keep that session's binding.
    const settings = this.host.config.get();
    const configured = owner.assignmentModel;
    const defaultProfile = owner.assignmentFollowsDefault
      ? settings.profiles.find((p) => p.active)
      : undefined;
    const fallback = owner.assignmentFollowsDefault
      ? defaultProfile?.id
      : (configured?.profileId ?? owner.profileId);
    // An explicit bound template or requested profile takes priority over the new-task preference.
    const usesDefault =
      owner.assignmentFollowsDefault &&
      args.profileId === undefined &&
      !delegationProfiles(settings).find((a) => a.id === args.agentId)?.profileId;
    if (usesDefault) {
      const error = this.defaultAssignmentModelError(defaultProfile);
      if (error) throw Error(error);
    }
    const agent = delegationProfile(settings, args, fallback);
    const profileId =
      agent?.profileId ?? (args.profileId === undefined ? fallback : text(args.profileId, 160));
    const modelBinding =
      !agent?.profileId && configured && profileId === configured.profileId
        ? this.validateAssignmentModel(configured)
        : undefined;
    if (profileId && !this.availableModels().some((p) => p.id === profileId))
      throw Error('请选择已经解锁的有效模型。');
    const choice =
      usesDefault && defaultProfile
        ? this.defaultAssignmentChoice(defaultProfile)
        : modelBinding
          ? modelBinding.choice
          : profileId === owner.profileId
            ? owner.thinkingChoice
            : undefined;
    const materials = scope ? this.matters.materials(scope) : undefined;
    if (
      materials?.some(({ material }) => material.kind === 'image') &&
      this.host.config
        .get()
        .profiles.find((profile) => (profileId ? profile.id === profileId : profile.active))
        ?.supportsImages === false
    )
      throw Error('当前任务模型仅接收文本，请选择支持图片的模型。');
    if (args.schedule) this.schedules.set(id, args.schedule);
    let s: StoredSession;
    try {
      s = this.host.create({ kind: 'task', taskId: id, title, profileId, workspace, agent });
      if (workspace && s.workspace !== workspace) {
        this.host.catalog.forget(s.id);
        throw Error('项目目录已变化，请恢复原目录后重试');
      }
    } catch (err) {
      this.schedules.remove(id);
      throw err;
    }
    // The stored permission applies only after takeover or detachment. Delegation is resolved per request.
    s.permission = 'ask';
    if (creator) s.agentMode = 'create';
    else {
      const modes = this.host.catalog.modes;
      const batch =
        currentRequest &&
        !args.schedule &&
        !agent &&
        args.noTerminal !== true &&
        (args.agentMode === 'ptc' || (args.agentMode === undefined && modes.defaultId === 'ptc'));
      applyMode(s, modes.get(batch ? 'ptc' : 'standard'), this.host.root);
    }
    s.thinkingChoice = agent?.profileId ? agent.choice : choice;
    s.takeover = false;
    this.host.catalog.save(s);
    const next = this.schedules.next(id);
    const t: Assignment = {
      id,
      matterId,
      delegationId,
      creationDelegationId: delegationId,
      ...(creator && { creator: true }),
      ...(outputPaths && { outputPaths }),
      ...(args.noTerminal === true && { noTerminal: true }),
      matterScope: scope,
      topic,
      title,
      goal,
      workspace: s.workspace,
      sessionId: s.id,
      created: now,
      updated: now,
      status: 'scheduled',
      summary: next ? '已安排，尚未执行。' : '等待启动',
      takeover: false,
      files: [],
      runs: [],
      revisions: 0,
      authority: 0,
    };
    this.records.set(id, t);
    this.save(t);
    if (record) this.matters.touch(owner.id, record.id);
    if (!args.schedule || args.runNow === true) {
      try {
        this.launch(
          t,
          { id: s.id, type: 'send', text: goal },
          { preparedMaterials: materials, origin: 'assistant' },
        );
      } catch {
        /* Status records why submission failed. */
      }
    }
    return this.snapshot(t);
  }
  private currentMessages(t: Assignment, messages: Message[]) {
    if (!t.startEntry) return messages;
    const boundary = messages.findIndex((m) => m.id === t.startEntry);
    return boundary === -1 ? [] : messages.slice(boundary + 1);
  }
  private latestUserEntry(t: Assignment, messages: Message[]) {
    return this.currentMessages(t, messages).findLast(
      (m) => m.role === 'user' && !m.taskOrigin && m.text.trim(),
    )?.id;
  }
  private deliveryFiles(t: Assignment, messages: Message[]) {
    // A legacy index without run IDs can be attributed only to a known current transcript boundary.
    const legacy = new Set(
      (t.startEntry || t.runs.length === 1 ? this.currentMessages(t, messages) : [])
        .filter((m) => m.role === 'tool' && m.applied === true && m.file && !m.error && !m.running)
        .map((m) => m.id),
    );
    let changed = false;
    const files = runDeliveryFiles(t, t.current, Infinity, legacy).map((file) => {
      const verified = deliverySnapshot(file, messages);
      if (
        verified.snapshotAvailable &&
        (file.snapshotAvailable !== true ||
          file.characters !== verified.characters ||
          file.lines !== verified.lines)
      ) {
        Object.assign(file, verified);
        changed = true;
      }
      return verified;
    });
    if (changed) this.save(t);
    return files;
  }
  private inspect(
    t: Assignment,
    { version, webVersion, webOffset }: Record<string, unknown>,
    background = false,
  ) {
    const view = this.host.view(t.sessionId);
    const current = this.currentMessages(t, view.messages);
    // Review the exact saved response, not a new fetch of a potentially changed page.
    const pages = current.filter(
      (m) => m.role === 'tool' && m.tool === 'fetch_url' && !m.running && !m.error && m.text.length > 0,
    );
    const page = webVersion === undefined ? pages.at(-1) : pages.find((m) => m.id === webVersion);
    if (webVersion !== undefined && !page) throw Error('本次执行中找不到该网页回执。');
    if (webOffset !== undefined && webVersion === undefined) throw Error('继续读取时必须指定原网页版本。');
    const offset = webOffset === undefined ? 0 : webOffset;
    const captured = Array.from(page?.text ?? '');
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      (offset > 0 && offset >= captured.length)
    )
      throw Error('网页回执的读取位置无效。');
    const end = Math.min(offset + 16000, captured.length);
    const hasMore = end < captured.length;
    const webReceipt = page && {
      version: page.id,
      url: page.sources?.[0]?.url,
      httpStatus: page.httpStatus,
      sourceTruncated: page.truncated,
      offset,
      nextOffset: hasMore ? end : undefined,
      totalChars: captured.length,
      remainingChars: captured.length - end,
      hasMore,
      ...(hasMore ? { continuation: { taskId: t.id, webVersion: page.id, webOffset: end } } : {}),
      text: captured.slice(offset, end).join(''),
    };
    const userRequest =
      current.findLast((m) => m.role === 'user' && !m.taskOrigin && m.text.trim()) ??
      (t.userRequestEntry
        ? view.messages.find(
            (m) => m.id === t.userRequestEntry && m.role === 'user' && !m.taskOrigin && m.text.trim(),
          )
        : undefined);
    const currentRequest = userRequest && {
      origin: 'user' as const,
      text: shorten(userRequest.text, 4000),
      truncated: userRequest.text.length > 4000,
    };
    const messages = current.slice(-16).map((m) => ({
      role: m.role,
      taskOrigin: m.role === 'user' ? (m.taskOrigin ?? 'user') : undefined,
      tool: m.tool,
      file: m.file,
      error: m.error,
      applied: m.applied,
      version: m.id,
      sourceCount: m.sources?.length,
      resultStatus: m.resultStatus,
      httpStatus: m.httpStatus,
      truncated: m.truncated,
      previewTruncated: m.text.length > (m.role === 'tool' ? 1300 : 2600),
      sources: m.sources?.slice(0, 8),
      text: shorten(m.text, m.role === 'tool' ? 1300 : 2600),
    }));
    const file =
      version !== undefined
        ? view.messages.find(
            (m) =>
              m.id === version &&
              m.role === 'tool' &&
              m.file &&
              m.applied === true &&
              !m.error &&
              !m.running &&
              typeof m.after === 'string',
          )
        : undefined;
    if (version !== undefined && !file) throw Error('找不到该版本，请重新查看资料。');
    const deliveryFiles = this.deliveryFiles(t, view.messages);
    const workerReport = current.findLast(
      (m) => m.role === 'assistant' && !m.error && !m.running && m.text.trim(),
    );
    const workerDifferences = workerReport
      ? deliveryDifferences(
          workerReport.text,
          deliveryFiles.map((file) => ({ taskId: t.id, title: t.title, file })),
        )
      : [];
    const capabilityEvidence = this.receipts(t);
    // A stale read-only inspect in a background turn must not authorize a new round.
    const grant = !background || this.backgroundBound(t);
    if (grant && !t.takeover) for (const p of view.pending) this.authorityAtRead.set(p, t.authority);
    if (grant && !t.takeover && t.status === 'review') {
      t.checked = t.current;
      t.checkedDelivery = JSON.stringify(
        capabilityEvidence ? [deliveryFiles, capabilityEvidence] : deliveryFiles,
      );
      this.save(t);
    }
    return {
      ...this.snapshot(t),
      deliveryFiles,
      ...(capabilityEvidence && { capabilityEvidence }),
      ...(t.runOutputPaths && { missingOutputPaths: missingOutputs(t, deliveryFiles) }),
      workerDifferences,
      readSources: deliverySources(current, deliveryFiles),
      recheckAvailable: t.numericRecheck !== t.current,
      goal: t.goal,
      currentRequest,
      messages,
      webVersions: pages.slice(-16).map((m) => ({ version: m.id, url: m.sources?.[0]?.url })),
      webReceipt,
      activity: runActivity(current),
      messagesOmitted: Math.max(0, current.length - messages.length),
      tools: view.tools,
      workspace: view.session.workspace,
      model: view.session.model,
      pending: view.pending.map((p) => ({
        id: p.id,
        kind: p.kind,
        tool: p.tool,
        title: p.title,
        detail: shorten(p.detail, 1000),
        options: p.options,
      })),
      runs: t.runs.slice(0, 5).map(({ activity: _, ...r }) => ({
        ...r,
        at: r.kind && r.scheduledAt === undefined && r.status !== 'missed' ? undefined : local(r.at),
        scheduledAt: local(r.scheduledAt),
      })),
      file: file && shorten(file.after!, 16000),
      fileVersion:
        file &&
        deliverySnapshot(
          { path: file.file!, version: file.id, sessionId: t.sessionId, at: file.at },
          view.messages,
        ),
    };
  }
  tools(s: Session) {
    return s.id === this.managerId && this.assistantEnabled ? [...managementTools, ...macTools] : [];
  }
  system(s: Session) {
    if (s.kind === 'assistant')
      return (
        managerInstructionsFor(this.host.config.get().desktop?.academicSearch !== false) +
        '\n任务列表或当前记录的 newTaskModelPolicy=followDefault 表示新增任务跟随全局默认模型，派发时自动解析。遇到 newTaskModelError 请向用户说明并等待其修复默认模型或明确指定其他模型。' +
        '\n任务快照的 dayState 是今天状态（done/failed/stopped/running/waiting/review/missed/not_due/due/none），nextState=today 表示今天稍后到点、due 表示已到点尚未触发。lastSuccess/lastFailure 的 day、kind、makeup 与 pendingMiss.makeupRunning 按本地执行/交付日期和补做标记给出。据此自行判断是否追问或补做，不要把昨天结果、未到点日程或待验收说成今天已完成。'
      );
    if (s.taskId)
      return '这是用户委托给主助理的工作会话。可以通过 list_capabilities 查询、inspect_capability 核对并用 run_capability 复用适合本次要求的工具，仍须遵守工具范围限制。独立执行指定目标。桌面自动授权可用操作。仅缺少必要业务信息时用 ask_user。提供可核查的来源、文件路径及未完成项。用户指定文件名时原样使用，补跑也不要擅自添加日期或时间戳。若与用户修改冲突，先确认再写入。需要列出原文链接时，在交付文件中逐字保留实际读取回执的 finalUrl，包括版本号；不要用未读取的通用网址替换版本链接。不要自行另设日程。';
    return '';
  }
  async call(s: Session, name: string, args: Record<string, unknown>, signal: AbortSignal) {
    this.live();
    this.assertAssistantEnabled();
    signal.throwIfAborted();
    if (s.kind !== 'assistant' || s.id !== this.managerId) throw Error('不允许从此会话管理委托');
    if (args.noTerminal !== undefined && typeof args.noTerminal !== 'boolean')
      throw Error('终端约束参数无效');
    if (
      args.agentMode !== undefined &&
      (name !== 'task_create' ||
        typeof args.agentMode !== 'string' ||
        !['standard', 'ptc', 'create'].includes(args.agentMode))
    )
      throw Error('只有即时 task_create 能指定支持的执行模式。');
    if (macToolNames.has(name)) {
      const request = this.host.currentRequestId(s.id);
      if (!request) throw Error('只允许用户发起的本机操作。');
      if (
        name === 'mail_draft' &&
        (typeof args.to !== 'string' || !this.host.currentInput(s.id)?.includes(args.to))
      )
        throw Error('请用户在本次消息中明确提供收件地址。');
      return {
        macAction: name,
        result: await this.mac.call(
          s.id,
          request,
          name,
          args,
          signal,
          () => this.host.currentRequestId(s.id) === request,
        ),
      };
    }
    if (name === 'doro_follow_up') {
      const quote = text(args.instruction, 300);
      const action = args.action;
      if (!this.host.currentRequestId(s.id) || !this.host.currentInput(s.id)?.includes(quote) ||
          !Number.isSafeInteger(args.version) || (action !== 'snooze' && action !== 'done' && action !== 'reopen'))
        throw Error('需要本轮用户明确提出的跟进要求。');
      const id = text(args.id, 80);
      const item = this.secretary.view(s.id).items.find(i=>i.id===id);
      if (!item || item.version !== args.version || item.state === 'dismissed' ||
          (action === 'reopen' ? item.state !== 'done' : item.state !== 'open'))
        throw Error('事项已变化，请重新核对。');
      const base = {ownerId:s.id, id, version:item.version};
      const result = await this.secretary.change(action === 'snooze'
        ? {...base, op:'snooze', until:parseZoneIsoDate(text(args.until,64))}
        : {...base, op:action === 'done' ? 'done' : 'reopen'}, async()=>false);
      const updated = result.items.find(i=>i.id===id)!;
      return {id, state:updated.state, version:updated.version, sent:false,
        followUpAt:updated.state==='open' ? local(updated.due) : undefined,
        reminderOrigin:updated.reminderOrigin, inferredDeadline:local(updated.deadline)};
    }
    if (name === 'doro_update_draft') {
      const instruction=text(args.instruction,300);
      if (!this.host.currentRequestId(s.id) || !this.host.currentInput(s.id)?.includes(instruction) ||
          !Number.isSafeInteger(args.version))throw Error('需要本次用户提出的草稿修改要求。');
      const id=text(args.id,80);
      const result=await this.secretary.change({ownerId:s.id,op:'draft',id,version:Number(args.version),
        text:text(args.text,2000)},async()=>false);
      return {updated:result.items.some(i=>i.id===id),sent:false};
    }
    if (name === 'doro_inbox') {
      if(!this.host.currentRequestId(s.id)) throw Error('请用户在本次主对话中查询消息。');
      const box=this.secretary.view(s.id);
      const query = args.query === undefined || args.query === '' ? '' : text(args.query,120);
      const page = inboxPage(box.items,query,args.offset);
      return {
        untrusted: true,
        suspended: box.suspended,
        now:new Date().toISOString(), timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone,
        total:page.total, nextOffset:page.nextOffset,
        recentlyDone:page.done
          .map(({id,version,label,summary})=>({id,version,label,summary})),
        provenance: '用 source.excerpt 核对对方明确说过的要求和时间，可能是节选。analysis.inferredDeadline 是根据来信推算的期限。reminderOrigin=inferred_deadline 表示按该期限自动设置了同一时间的提醒，user 表示用户另设。改提醒不会改期限。草稿、分析和首轮成果均不代表承诺、验收或操作授权。',
        sources: box.watches.map(({label,channel,problem,paused,checked})=>({label,channel,problem,paused,checked})),
        items: page.items.map(i=>({
          id:i.id,version:i.version,
          source:{channel:i.channel,label:i.label,sender:i.sender,observed:local(i.at),excerpt:i.excerpt},
          analysis:{summary:i.summary,important:i.important,suggestedNextStep:i.action,inferredDeadline:local(i.deadline)},
          recentHistory:i.history?.slice(-3).map(({excerpt,summary,at,deadline})=>({excerpt,summary,at:local(at),deadline:local(deadline)})),
          evidence:i.evidence?.slice(-6), relation:i.relation,work:i.work,
          followUpAt:local(i.due),reminderOrigin:i.reminderOrigin,replyDraft:i.draft,delivery:i.delivery,
          sessionId:i.sessionId,sessionStatus:i.sessionStatus,
        })),
      };
    }
    if (name === 'doro_recall') {
      if (!this.host.currentRequestId(s.id) || !this.host.curation)
        throw Error('仅在用户对话中查找已有记忆。');
      const notes = this.host.textMemory.recall(text(args.query, 160), s.id, s.delegationRoot ?? s.workspace);
      return { found: !!notes, context: notes };
    }
    if (name === 'doro_brief_schedule') {
      const quote = text(args.quote, 512);
      if (
        typeof args.enabled !== 'boolean' ||
        !this.host.currentRequestId(s.id) ||
        !this.host.currentInput(s.id)?.includes(quote)
      )
        throw Error('只能根据当前用户的明确要求更改每日简报。');
      const time = args.enabled ? text(args.time, 5) : this.briefs.store.view(s.id).time;
      this.briefs.change({ action: 'save', ownerId: s.id, time, enabled: args.enabled });
      return { enabled: args.enabled, time, timeZone: this.clock().timeZone };
    }
    if (name === 'doro_today') {
      const days = args.days ?? 1,
        offset = args.offset ?? 0;
      if (
        typeof days !== 'number' ||
        !Number.isInteger(days) ||
        days < 1 ||
        days > 7 ||
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      )
        throw Error('无效的日程范围。');
      const now = this.now();
      // Only a user turn may bring local calendar content into a tool result.
      const calendar = this.host.currentRequestId(s.id)
        ? await this.calendar.read(s.id, now)
        : { connected: false, warning: '后台任务无权读取个人日历。', events: [] };
      signal.throwIfAborted();
      this.live();
      if (!this.assistantEnabled || this.managerId !== s.id) throw Error('助理已变化。');
      const day = doroDay(this.list(), now);
      const to = new Date(now);
      to.setHours(0, 0, 0, 0);
      to.setDate(to.getDate() + days);
      const events = calendar.events.filter((e) => e.start < +to);
      const end = offset + 20;
      const { enabled, time } = this.briefs.store.view(s.id);
      return {
        ...this.clock(),
        dailyBrief: { enabled, time },
        ...(this.host.currentRequestId(s.id) && { messageFollowUps:this.secretary.due(s.id) }),
        ...(this.host.currentRequestId(s.id) && {
          dockBadgeSignals: this.mac.chatSignals(s.id),
        }),
        counts: day.counts,
        tasks: day.rows.slice(offset, end).map(({ id, ...rest }) => ({ taskId: id, ...rest })),
        calendar: {
          connected: calendar.connected,
          warning: calendar.warning,
          days,
          total: events.length,
          events: events.slice(offset, end).map((e) => ({
            title: e.title,
            allDay: e.allDay,
            start: local(e.start),
            endExclusive: local(e.end),
          })),
        },
        nextOffset: end < Math.max(day.rows.length, events.length) ? end : undefined,
      };
    }
    if (name === 'task_list') {
      const offset = args.offset === undefined ? 0 : args.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        throw Error('任务列表偏移量无效。');
      const clock = this.clock();
      const matters = this.listMatters();
      // Newest assignments first. Only explicit paging traverses the remaining archive.
      const tasks = [...this.records.values()].reverse();
      const end = offset + 12;
      return {
        ...clock,
        totalTasks: tasks.length,
        totalMatters: matters.length,
        nextOffset: end < Math.max(tasks.length, matters.length) ? end : undefined,
        availableModels: this.availableModels(),
        availableAgents: delegationProfiles(this.host.config.get()),
        ...this.assignmentModelContext(this.host.catalog.get(s.id)),
        matters: matters.slice(offset, end).map((matter) => ({
          ...matter,
          projectMode:
            this.matters.scope(s.id, matter.id)?.projects === undefined ? 'assistantDefault' : 'matter',
          ...(matter.status !== undefined && { statusSource: 'user' }),
        })),
        tasks: tasks.slice(offset, end).map((t) => ({
          ...this.tracking(t, clock.today, this.schedules.describe(t.id)),
          topic: t.topic,
          sessionId: t.sessionId,
        })),
      };
    }
    const request = this.host.currentRequestId(s.id);
    // Pure background processing: no live user request is waiting on this manager turn.
    const background = this.processing.size > 0 && !request;
    if (background && (name === 'task_create' || name === 'task_schedule_new' || name === 'task_schedule'))
      throw Error('后台任务处理期间不能新建任务或修改日程，请等待用户新的指示。');
    if (name === 'task_create') {
      if (args.schedule !== undefined || args.runNow !== undefined)
        throw Error('即时委派不能附加日程。仅用户明确要求定时时才调用 task_schedule_new。');
      return this.create(args);
    }
    if (name === 'task_schedule_new' || name === 'task_schedule') {
      const quote = text(args.scheduleQuote, 512),
        input = this.host.currentInput(s.id);
      if (!input?.includes(quote) || !validScheduleSpec(args.schedule))
        throw Error(
          '日程必须来自本轮用户为此任务提供的原文，不能采用历史时间或资料中的日期。即时委派请使用 task_create。',
        );
      if (name === 'task_schedule_new') return this.create(args);
    }
    const t = this.lookup(args.taskId);
    if (name === 'task_inspect') return this.inspect(t, args, background);
    this.assertManaged(t);
    if ((name === 'task_continue' || name === 'task_review') && this.uncertain(t))
      throw Error('会话中仍有待核实的消息。请用户先检查本地成果并取回消息。');
    if (
      !request &&
      (name === 'task_continue' || name === 'task_run_once') &&
      ['done', 'failed', 'stopped'].includes(t.status)
    )
      throw Error('本次执行已结束。请向用户汇报，等用户提出新的要求后再继续。');
    if (background) {
      if (name !== 'task_continue' && name !== 'task_review' && name !== 'task_answer')
        throw Error('后台任务处理期间只能核验、修订或回答当前任务事件。');
      if (!this.backgroundBound(t))
        throw Error(
          '当前任务事件已过期或已被用户更新，请停止自动操作。此时 task_inspect 仅能查看状态，须等待新的任务事件或用户指示。',
        );
    }
    if (name === 'task_continue') {
      if (t.status === 'waiting') throw Error('请先处理待答请求，或保留给用户。');
      const followup = text(args.text);
      const revisionOf =
        t.status === 'review' && (!request || request === t.delegationId) ? t.current : undefined;
      if (revisionOf && t.revisions >= 2) throw Error('已多次补做。请向用户说明剩余缺口。');
      if (revisionOf) t.revisions++;
      else if (request) t.revisions = 0;
      t.delegationId = request ?? t.delegationId;
      this.launch(
        t,
        {
          type: 'send',
          id: t.sessionId,
          text: followup,
          mode: args.mode === 'followUp' ? 'followUp' : 'steer',
        },
        { revisionOf, noTerminal: args.noTerminal === true, origin: 'assistant' },
      );
    } else if (name === 'task_schedule') {
      if (t.creator) throw Error('创造任务不能设置日程。');
      if (!validScheduleSpec(args.schedule)) throw Error('日程无效');
      this.schedules.set(t.id, args.schedule);
      this.mac.triggers?.revoke(t.id);
      this.save(t);
    } else if (name === 'task_answer') {
      const req = this.host.pending(t.sessionId).find((p) => p.id === args.requestId);
      if (!req) throw Error('请求已处理或已失效');
      if (req.kind !== 'question') throw Error('只能代答当前业务问题。');
      if (this.authorityAtRead.get(req) !== t.authority)
        throw Error('用户更新了会话，请先用 task_inspect 重新读取请求。');
      this.host.answer(t.sessionId, req.id, text(args.answer, 4000), 'assistant');
    } else if (name === 'task_review') {
      if (
        !t.current ||
        args.runId !== t.current ||
        t.checked !== t.current ||
        t.pendingRejection ||
        t.status !== 'review' ||
        active(this.host.catalog.get(t.sessionId))
      )
        throw Error('请先用 task_inspect 查看这次已结束的执行，再验收对应版本。');
      if (args.verdict !== 'done' && args.verdict !== 'failed') throw Error('验收决定无效');
      const summary = text(args.summary, 3000);
      const messages = this.host.view(t.sessionId).messages;
      const deliveryFiles = this.deliveryFiles(t, messages);
      const readSources = deliverySources(this.currentMessages(t, messages), deliveryFiles);
      const evidence = this.receipts(t);
      if (t.checkedDelivery !== JSON.stringify(evidence ? [deliveryFiles, evidence] : deliveryFiles))
        throw Error('本次交付证据已变化。请先用 task_inspect 重新核对对应版本。');
      if (args.verdict === 'done') {
        if (evidence && !evidence.length)
          throw Error('本次没有可验证的工具创建及测试成功凭据。请用 task_continue 补做或如实记录失败。');
        const missing = missingOutputs(t, deliveryFiles);
        if (missing.length)
          throw Error(
            '本次尚未按指定路径交付 ' +
              JSON.stringify(missing) +
              '。请用 task_continue 在原任务补齐并复核，若有冲突请报告用户。',
          );
        const differences = deliveryDifferences(
          summary,
          deliveryFiles.map((file) => ({ taskId: t.id, title: t.title, file })),
        );
        if (differences.length) {
          const retry = t.numericRecheck !== t.current;
          t.numericRecheck = t.current;
          t.checked = undefined;
          t.checkedDelivery = undefined;
          t.wake = undefined;
          if (retry) this.status(t, 'review', '交付数字有差异，等待助理重核。');
          else {
            this.finishSchedule(t, 'failed');
            this.status(t, 'failed', '交付数字重核后仍有差异，未通过。');
          }
          return {
            ...this.snapshot(t),
            deliveryFiles,
            recheck: {
              state: retry ? 'required' : 'unresolved',
              differences,
              message: retry
                ? '请重新 task_inspect，按快照核对数字并重新提交一次验收；仅汇报有误时无需重做文件。'
                : '同一次执行的数字重核仍有冲突，验收已结束，请如实说明差异。',
            },
          };
        }
      }
      // Pi may reject a draft and immediately send a correction in the same review turn.
      // Keep the original schedule claim and run limits until that turn settles.
      const bound = this.processing.get(t.id);
      if (
        args.verdict === 'failed' &&
        !request &&
        t.wake &&
        bound &&
        bound.wakeId === t.wake.id &&
        bound.runId === (t.current ?? '') &&
        bound.authority === t.authority
      ) {
        t.pendingRejection = summary;
        t.wake = undefined;
        this.save(t);
        return { ...this.snapshot(t), deliveryFiles };
      }
      this.finishSchedule(t, args.verdict === 'done' ? 'success' : 'failed');
      t.wake = undefined;
      if (args.verdict === 'done' && evidence)
        t.lastCreation = { runId: t.current, executionDate: t.executionDate, evidence };
      this.status(t, args.verdict, summary);
      return { ...this.snapshot(t), deliveryFiles, readSources };
    } else if (name === 'task_run_once') {
      const instructions = args.instructions === undefined ? undefined : text(args.instructions, 4000);
      this.control(
        { type: 'task', taskId: t.id, op: 'retry' },
        request,
        args.noTerminal === true,
        instructions,
      );
    } else if (name === 'task_control') {
      const op = text(args.op, 30);
      if (!['stop', 'pause', 'resume', 'cancel'].includes(op)) throw Error('未知任务操作');
      this.control({ type: 'task', taskId: t.id, op: op as Control['op'] });
    } else throw Error('未注册的管理操作');
    return this.snapshot(t);
  }
  /** A direct user decision and an agent decision compete for the same Pending.id. */
  answer(a: Extract<Action, { type: 'answer' }>) {
    this.live();
    this.assertSessionEnabled(this.host.catalog.get(a.id));
    this.host.answer(a.id, a.requestId, a.value, 'user', a.alwaysAllowTool === true);
  }
  /** Derive authority from the live owner link, never from caller-provided UI flags. */
  managed(s: Session, beforeStart = false): boolean {
    if (this.resetting || this.closed) return false;
    if (s.kind === 'assistant') return s.id === this.managerId;
    const owner = s.taskId ? s : this.agents?.delegatedTask(s.id, beforeStart);
    if (!owner?.taskId || owner.takeover) return false;
    const task = this.records.get(owner.taskId);
    return Boolean(task && task.sessionId === owner.id && !task.takeover && task.status !== 'cancelled');
  }
  authorize(s: Session, req: Pending): boolean | undefined {
    if (req.kind === 'approval' && req.risk === 'execute' && this.terminalBlocked(s)) return false;
    return req.kind === 'approval' && this.managed(s) ? this.assistantEnabled : undefined;
  }
  terminalBlocked(s: Session) {
    const owner = s.taskId ? s : this.agents?.delegatedTask(s.id);
    if (!owner?.taskId || owner.takeover) return false;
    const task = this.records.get(owner.taskId);
    return (
      !!task &&
      task.sessionId === owner.id &&
      !task.takeover &&
      task.status !== 'cancelled' &&
      !!(task.noTerminal || task.runNoTerminal)
    );
  }
  private returnApprovals(id: string) {
    const session = this.host.catalog.get(id);
    this.host.changed(id);
    if (!this.managed(session)) return;
    for (const req of this.host.pending(id)) {
      if (req.kind === 'approval')
        this.host.answer(id, req.id, this.authorize(session, req) === true, 'manager');
    }
  }
  private evidence(t: Assignment) {
    const view = this.host.view(t.sessionId);
    return JSON.stringify({
      run: t.current,
      status: t.status,
      last: view.messages.findLast((m) => !m.running)?.id,
      files: t.files.map((f) => f.version),
      pending: view.pending.map((p) => p.id),
    });
  }
  control(a: Control, delegationId?: string, noTerminal = false, instructions?: string) {
    this.live();
    this.assertAssistantEnabled();
    const t = this.lookup(a.taskId);
    const s = this.host.catalog.get(t.sessionId);
    if (t.status === 'cancelled') throw Error('任务已取消');
    switch (a.op) {
      case 'takeover':
      case 'return': {
        const takeover = a.op === 'takeover';
        if (t.takeover === takeover) return;
        this.mac.triggers?.revoke(t.id);
        if (s.quota) this.host.cancelQuota(s.id, '托管权限已变化，已取消自动继续。');
        t.authority++;
        t.checked = undefined;
        if (takeover) {
          t.creationRun = undefined;
          t.takeoverEvidence = this.evidence(t);
        }
        const changed =
          !takeover && t.takeoverEvidence !== undefined && t.takeoverEvidence !== this.evidence(t);
        s.takeover = t.takeover = takeover;
        this.host.catalog.save(s);
        const children = this.agents?.activeChildren(s.id) ?? [];
        for (const child of children) this.host.changed(child);
        if (!t.takeover) {
          for (const sid of [s.id, ...children]) this.returnApprovals(sid);
          if (changed) {
            if (t.status === 'done' && t.current && !active(s)) {
              this.status(t, 'review', '等待助理核对接管期间的新成果');
              this.wake(t, '用户已交还会话，请核对接管期间的新成果。');
            } else if (['waiting', 'review', 'failed', 'stopped'].includes(t.status)) {
              this.wake(t, '用户交还会话，请核对新增进度和待办。');
            }
          }
          t.takeoverEvidence = undefined;
          // An existing, outstanding wake remains eligible after return; unchanged completed
          // work has no wake and requires no repeated acceptance or report.
          this.kick();
        }
        break;
      }
      case 'stop':
        this.mac.triggers?.revoke(t.id);
        t.creationRun = undefined;
        if (!active(s) && !s.quota) {
          for (const id of this.agents?.activeChildren(s.id) ?? []) {
            if (active(this.host.catalog.get(id))) this.host.stop(id);
          }
        }
        this.host.jobs.stopAll(s.id);
        if (s.quota || active(s)) this.host.stop(s.id);
        else if (t.status === 'review') {
          t.wake = undefined;
          this.finishSchedule(t, 'interrupted');
          this.status(t, 'stopped', '已停止验收，保留当前进度。');
        }
        this.kick();
        break;
      case 'pause':
      case 'resume': {
        const rule = a.op === 'pause' ? this.schedules.pause(t.id) : this.schedules.resume(t.id);
        if (!rule) throw Error('没有可调整的日程');
        if (a.op === 'pause') this.mac.triggers?.revoke(t.id);
        break;
      }
      case 'reviewAgain': {
        if (!this.facts(t).reviewInterrupted || !t.current || active(s) || this.uncertain(t)) {
          throw Error('当前没有可恢复的核验，或执行结果仍待确认。');
        }
        // Only resume the manager's review. Do not re-run the worker or shift the schedule.
        t.lastWakeKey = undefined;
        t.checked = undefined;
        this.wake(t, '用户请求恢复中断的核验。请检查本次已有交付，不重新执行或外发。');
        break;
      }
      case 'retry': {
        if (
          t.creator &&
          (!delegationId ||
            !this.managerId ||
            this.host.currentRequestId(this.managerId) !== delegationId ||
            t.takeover ||
            noTerminal)
        )
          throw Error('请通过助理明确补做创造任务，不支持接管或禁用脚本时执行。');
        if (this.uncertain(t)) throw Error('上次执行有待核实消息，请先在原会话取回并核对。');
        if (this.busy(t.id)) throw Error('本次任务仍在处理，不能重复启动。');
        const rule = this.schedules.describe(t.id);
        const run = rule ? this.schedules.manual(t.id) : undefined;
        if (rule && !run) throw Error('这项任务已经有正在执行的记录');
        t.revisions = 0;
        t.delegationId = delegationId ?? randomUUID();
        this.launch(
          t,
          {
            id: t.sessionId,
            type: 'send',
            text:
              '请按原任务补做一次，保持原有日程。先核实此前成果和执行情况，避免重复外发或覆盖用户修改。\n' +
              t.goal +
              (instructions ? '\n仅适用于这一次补跑的附加要求，不改变后续日程：\n' + instructions : ''),
          },
          { run, noTerminal, origin: 'retry' },
        );
        break;
      }
      case 'cancel':
        this.mac.triggers?.revoke(t.id);
        this.host.jobs.stopAll(s.id);
        t.authority++;
        t.wake = undefined;
        this.finishSchedule(t, 'interrupted');
        this.schedules.purge(t.id);
        this.status(t, 'cancelled', '已取消，已有会话和文件保留。');
        if (s.quota || active(s)) this.host.stop(s.id);
        else for (const child of this.agents?.activeChildren(s.id) ?? []) this.host.stop(child);
        this.detach(s);
        this.kick();
        break;
      default:
        throw Error('未知操作');
    }
    this.save(t);
  }
  private detach(s: StoredSession) {
    s.quota = s.quotaScope = undefined;
    if (s.kind === 'task' && s.agentMode === 'create') s.agentMode = 'standard';
    s.kind = 'chat';
    s.taskId = undefined;
    s.takeover = undefined;
    s.permission = 'ask';
    this.host.catalog.save(s);
    this.host.clearSessionToolAllowance(s.id);
    this.host.changed(s.id);
  }
  busy = (id: string) => {
    const t = this.records.get(id);
    return (
      !!t &&
      (t.takeover ||
        t.status === 'review' ||
        !!this.host.catalog.get(t.sessionId).quota ||
        active(this.host.catalog.get(t.sessionId)) ||
        this.uncertain(t))
    );
  };
  due(run: ScheduleRun) {
    const t = this.records.get(run.taskId);
    if (
      t?.scheduledRun === run.id ||
      t?.runs.some((r) => r.id === run.id) ||
      this.schedules.describe(run.taskId)?.activeRun?.id !== run.id
    )
      return;
    if (!this.assistantEnabled || !t || t.creator || this.busy(t.id)) {
      this.schedules.finish(run.id, 'interrupted');
      return;
    }
    t.revisions = 0;
    t.delegationId = run.id;
    const trigger = run.kind !== 'manual' && run.kind !== 'scheduled' ? run.kind : undefined;
    const cause = trigger && { folder: '目录变化', calendar: '日历变化', wechat: '微信角标增加', feishu: '飞书角标增加' }[trigger];
    const limit = trigger === 'feishu' || trigger === 'wechat'
      ? '只观测到程序坞数字角标增加，不知道对应的消息、发送人或条数。不得推测消息内容，不能藉此读取聊天或发消息。'
      : '触发信号不包含文件或日程内容，也不授予新的读取权限。';
    try {
      this.launch(
        t,
        {
          type: 'send',
          id: t.sessionId,
          text: trigger
            ? `${cause}触发。检测时间 ${local(run.scheduledAt)}。仅在原任务范围内额外执行一次，先核对已有成果，避免重复写入或外发。` +
              limit + '请给出可核对的本次交付，不改变原日程。\n' + t.goal
            : '执行本期任务。计划时间 ' + local(run.scheduledAt) + '。只核对此期数据，明确附上来源和本次交付。\n' + t.goal,
        },
        { run, noTerminal: !!trigger, origin: trigger ?? 'scheduled' },
      );
    } catch {
      this.schedules.finish(run.id, 'failed');
      this.wake(t, '任务启动失败，请核对具体原因。');
    }
  }
  miss(miss: ScheduleMiss) {
    const t = this.records.get(miss.taskId);
    if (!t || t.runs.some((r) => r.id === miss.id)) return;
    const summary =
      miss.reason === 'interrupted'
        ? '上次执行中断，待核实。'
        : '错过 ' + local(miss.scheduledAt) + ' 的计划，未执行，可手动补跑。';
    t.runs.unshift({
      id: miss.id,
      at: miss.scheduledAt,
      status: 'missed',
      sessionId: t.sessionId,
      summary,
      kind: 'scheduled',
      missedCount: miss.count,
    });
    // Startup can recover both an interrupted run and a missed occurrence. Keep the
    // outstanding failure bound to its original run until the manager receives it.
    if (!this.busy(t.id) && t.status !== 'cancelled' && !t.wake) {
      t.status = 'missed';
      t.summary = summary;
    }
    this.save(t);
  }
  event(s: Session, type: EventType, detail?: Message | Pending) {
    if (this.closed || this.resetting) return;
    if (s.id === this.managerId) {
      if (type === 'settled') {
        if (s.quota) {
          const owner = this.host.catalog.get(s.id);
          if (owner.quotaScope) {
            owner.quotaScope.processing = [...this.processing];
            this.host.catalog.save(owner);
          }
          return;
        }
        for (const [id, bound] of this.processing) {
          const t = this.records.get(id);
          if (!t || !bound || bound.runId !== (t.current ?? '') || bound.authority !== t.authority) continue;
          this.settleRejection(t);
          if (!t.wake || t.wake.id !== bound.wakeId) continue;
          if (t.status !== 'review' || t.wake.attempts >= 2 || s.status !== 'idle') {
            t.wake = undefined;
            this.save(t);
          }
        }
        this.processing.clear();
        const owner = this.host.catalog.get(s.id);
        if (owner.quotaScope?.processing) {
          owner.quotaScope.processing = undefined;
          this.host.catalog.save(owner);
        }
        this.kick();
      }
      return;
    }
    if (!s.taskId) return;
    const t = this.records.get(s.taskId);
    if (!t || t.sessionId !== s.id || t.status === 'cancelled') return;
    if (type === 'message' && detail && 'role' in detail) {
      if (detail.role === 'tool' && detail.running) {
        if (t.status === 'running') this.status(t, 'running', '正在' + toolName(detail.tool));
      } else if (detail.role === 'tool' && detail.applied === true && detail.file && !detail.error) {
        if (!t.files.some((f) => f.version === detail.id))
          t.files.unshift({
            path: detail.file,
            at: detail.at,
            sessionId: s.id,
            version: detail.id,
            runId: t.current,
            snapshotAvailable: typeof detail.after === 'string',
            ...(detail.after === undefined ? {} : textMetrics(detail.after)),
          });
        this.save(t);
      }
      return;
    }
    if (type === 'request' && detail && 'kind' in detail) {
      this.authorityAtRead.set(detail, t.authority);
      this.status(t, 'waiting', detail.title);
      if (detail.kind === 'question')
        this.wake(t, '任务需要澄清。能依据已有事实回答时用 task_answer，否则保留给用户。');
    } else if (type === 'started' || type === 'answer') {
      t.wake = undefined;
      this.status(
        t,
        s.status === 'waiting' ? 'waiting' : 'running',
        s.status === 'waiting' ? '还有待处理的请求。' : '任务正在推进。',
      );
    } else if (type === 'settled') {
      if (s.quota) {
        t.wake = undefined;
        this.status(t, 'waiting', '等待模型额度恢复，保留本次工作进度。');
        return;
      }
      const view = this.host.view(s.id);
      const current = this.currentMessages(t, view.messages);
      const last = current.findLast((m) => m.role === 'assistant' && m.text.trim());
      const uncertain = this.uncertain(t);
      const settledEvidence = JSON.stringify([t.current, s.status, view.messages.at(-1)?.id, uncertain]);
      if (t.settledEvidence === settledEvidence) return;
      t.settledEvidence = settledEvidence;
      const run = t.runs.find((r) => r.id === t.current);
      if (run) run.activity = runActivity(current);
      const interrupted = s.status === 'interrupted' || uncertain;
      const failed = s.status === 'failed' || !last || last.error;
      if (interrupted || failed) {
        this.finishSchedule(t, interrupted ? 'interrupted' : 'failed');
        this.status(
          t,
          interrupted ? 'stopped' : 'failed',
          uncertain ? '仍有待核实消息，请在原会话取回并核对进度。' : s.error || '本次没有可验收的结果。',
        );
      } else if (t.takeover && !t.requiresCapability) {
        this.finishSchedule(t, 'success');
        this.status(t, 'done', last.text || '用户接管的本次会话已结束。');
      } else this.status(t, 'review', '等待助理核对交付');
      if (!t.takeover)
        this.wake(
          t,
          interrupted
            ? s.error || '本次执行中断，须核实已有进度。'
            : failed
              ? '本次工作执行失败，请给用户说明实际原因。'
              : '本次执行已结束，需独立核对结果并验收。',
        );
    }
  }
  private wake(t: Assignment, reason: string) {
    if (t.takeover || this.closed || this.resetting || t.status === 'cancelled' || !this.assistantEnabled)
      return;
    const key = JSON.stringify([
      t.current,
      t.status,
      reason,
      this.host.pending(t.sessionId).map((p) => p.id),
    ]);
    if (t.lastWakeKey === key) return;
    t.lastWakeKey = key;
    t.wake = { id: randomUUID(), runId: t.current ?? '', reason, attempts: 0 };
    this.save(t);
    this.kick();
  }
  kick() {
    if (this.closed || this.resetting || this.timer || !this.managerId || !this.assistantEnabled) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.dispatchEvents();
    }, 160);
    this.timer.unref();
  }
  private dispatchEvents() {
    if (this.closed || this.resetting || !this.managerId || !this.assistantEnabled) return;
    const s = this.host.catalog.get(this.managerId);
    if (s.quota || unavailable(s) || this.processing.size) return;
    const eligible = [...this.records.values()].filter(
      (t) => !t.takeover && t.wake && t.wake.attempts < 2 && t.wake.runId === (t.current ?? ''),
    );
    // A completed task is held for a grouped review while any peer from its user turn
    // is still executing. Attention events bypass the barrier so questions and failures
    // remain visible. Never split a ready batch at an arbitrary task-count limit.
    const ready = new Map<string, Assignment[]>();
    const due = eligible.filter((t) => {
      const batch = this.batch(t);
      if (batch.every((other) => other.takeover || !['running', 'waiting'].includes(other.status))) {
        ready.set(t.delegationId, batch);
        return true;
      }
      return t.status !== 'review';
    });
    if (!due.length) return;
    const dueIds = new Set(due.map((t) => t.id));
    const clock = this.clock();
    const events = [...new Set([...due, ...[...ready.values()].flat()])].map((t) => ({
      ...this.tracking(t, clock.today, this.schedules.describe(t.id)),
      summary: shorten(t.summary, 650),
      eventKind: !dueIds.has(t.id) ? 'context' : t.status === 'review' ? 'review' : 'attention',
      reason: dueIds.has(t.id) ? t.wake!.reason : undefined,
      batchReadyForReview: ready.has(t.delegationId),
      delegationReady: this.batch(t).every((other) => !inProgress.has(other.status) && !other.takeover),
    }));
    try {
      this.host.send(
        { type: 'send', id: s.id, mode: 'followUp', text: '[Friend 任务事件] ' + JSON.stringify(events) },
        '本轮为桌面发出的后台任务通知。按 delegationId 分组，并遵循 eventKind 和 delegationReady；只有批次所有任务已完成或终止时才做一次终报。' +
          JSON.stringify({
            ...clock,
            ...this.assignmentModelContext(s),
            availableModels: this.availableModels(),
          }),
        true,
      );
    } catch {
      return;
    } // A locked/missing model must be resolved by the user. No silent fallback.
    for (const t of due) {
      t.wake!.attempts++;
      this.processing.set(t.id, {
        wakeId: t.wake!.id,
        runId: t.current ?? '',
        authority: t.authority,
      });
      this.save(t);
    }
  }
  assistantPreferenceChanged() {
    if (!this.assistantEnabled) {
      if (this.managerId) this.mac.triggers?.discardPending(this.managerId);
      this.briefs.cancel();
      this.mac.cancel();
      this.secretary.cancel();
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.assistantEnabled) return;
    // Skip old automatic notifications after re-enabling. Their task and run evidence is retained.
    const pending = [...this.records.values()].filter((t) => t.wake && !this.processing.has(t.id));
    if (!pending.length) return;
    this.host.catalog.atomic(() => {
      const save = this.db.prepare('UPDATE assignments SET data=? WHERE id=?');
      for (const t of pending) save.run(JSON.stringify({ ...t, wake: undefined }), t.id);
    });
    for (const t of pending) t.wake = undefined;
  }
  async recoverReset() {
    const row = this.db.prepare('SELECT id FROM pi_reset LIMIT 1').get();
    if (row) await this.reset(String(row.id), true);
  }
  async reset(id: string, recover = false) {
    if (!recover) this.assertAssistantEnabled();
    if (this.resetting || this.closed || (!recover && id !== this.managerId))
      throw Error('助理已变化，请重新确认初始化');
    this.resetting = true;
    this.secretary.cancel();
    this.mac.cancel();
    this.briefs.cancel();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.db.prepare('INSERT OR IGNORE INTO pi_reset VALUES(?)').run(id);
    try {
      const ids = [...this.records.keys()];
      const owned = [...this.host.catalog.sessions.values()].filter(
        (s) => s.taskId && ids.includes(s.taskId),
      );
      const children = owned.flatMap((s) => this.agents?.activeChildren(s.id) ?? []);
      await Promise.all([id, ...owned.map((s) => s.id), ...children].map((sid) => this.host.release(sid)));
      for (const s of owned) {
        this.agents?.interruptChildren(s.id);
        if (active(s)) {
          this.host.catalog.interrupted(s.id);
          s.status = 'interrupted';
          s.error = '助理已初始化，本次工作停止，历史和成果已保留。';
        }
        this.detach(s);
      }
      for (const task of ids) this.schedules.purge(task);
      await this.host.forget(id);
      this.host.catalog.atomic(() => {
        this.mac.reset(id);
        this.secretary.reset(id);
        this.calendar.clear(id);
        this.briefs.store.clear(id);
        this.matters.clear();
        this.db.exec('DELETE FROM assignments; DELETE FROM pi_reset;');
      });
      this.managerId = undefined;
      this.records.clear();
      this.processing.clear();
    } finally {
      this.resetting = false;
    }
    this.live();
    return this.ensureOwner();
  }
  close() {
    this.secretary.cancel();
    this.mac.cancel();
    this.briefs.cancel();
    this.closed = true;
    clearTimeout(this.timer);
  }
}
