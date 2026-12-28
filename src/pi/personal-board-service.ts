import { parseRunProgress, progressCursor } from './run-progress';
import { parseReviewProgress } from './review-progress';
import { isArchivedDeliveryVersion } from './delivery-document';
import { jointFailureLabel, rejectedJointVersion } from './joint-delivery-result';
import type { DeliveryProgress } from './delivery-journal';
import { isAbsolute, normalize } from 'node:path';
import { buildLocalProgress, type ProgressRow } from './local-progress';
import type { LocalReviewStore } from './local-review-store';
import { parseDecisionResponse, type PersonalDecisionService } from './personal-decision-service';
import type {
  PersonalBoardActivity,
  PersonalBoardDetailResult,
  PersonalBoardItem,
  PersonalBoardListResult,
  PersonalBoardPhase,
  PersonalBoardReportFileResult,
  PersonalBoardReportLink,
  PersonalBoardRequest,
  PersonalBoardResult,
  PersonalBoardResultFor,
  PersonalBoardScopeTarget,
  PersonalBoardScopeTargetsResult,
  PersonalBoardThreadMessage,
  PersonalBoardThreadResult,
  PersonalExecution,
  PersonalDecision,
  WorkExecutionLink,
} from './personal-board-contract';
import type { MatterRecord, Message, Session, Snapshot, Task } from './shared';
import { personalDeliveryOutcome, receivedDeliverySnapshot, type PersonalDeliveryReport } from './personal-delivery';

type BoardSnapshot = Pick<Snapshot, 'sessions' | 'tasks' | 'matters' | 'assistantId'>;
type BoardScope = { projects: readonly string[]; excluded: readonly string[] };
export type PersonalBoardHost = {
  enabled(): boolean;
  snapshot(): BoardSnapshot;
  messages(id: string): readonly Message[];
  checkWorkProject?(task: Task): boolean;
  /** Independent of eligibility for an editable Work link. */
  canReadAssignment?(taskId: string, sessionId: string): boolean;
  candidates?(link: WorkExecutionLink, matterId: string, runId: string): PersonalExecution['candidates'];
  activities?(owner: string, itemId: string): PersonalBoardActivity[];
  refreshReceipts?(owner: string): void;
  archiveText?(sessionId: string, version: string, path: string): { text: string; truncated: boolean } | undefined;
  reports?(owner: string): readonly PersonalDeliveryReport[];
};

const OPS = {
  list: ['op', 'ownerId'],
  detail: ['op', 'ownerId', 'itemId'],
  thread: ['op', 'ownerId', 'itemId', 'sessionId'],
  openWork: ['op', 'ownerId', 'itemId', 'sessionId', 'token'],
  scopeTargets: ['op', 'ownerId'],
  decisionCount: ['op', 'ownerId'],
  decisions: ['op', 'ownerId'],
  resolveDecision: ['op', 'ownerId', 'decisionId', 'token', 'response'],
  stopDecisionCheck: ['op', 'ownerId', 'decisionId', 'token'],
  checkDecision: ['op', 'ownerId', 'decisionId', 'token'],
  revealDecisionProject: ['op', 'ownerId', 'decisionId', 'token'],
  savedFile: ['op','ownerId','itemId','sessionId','path','version'],
  reportFile: ['op', 'ownerId', 'itemId', 'reportId', 'sessionId', 'path', 'version'],
} as const;

// Bounded public thread projection: recent messages only, with an explicit truncation flag.
const THREAD_LIMIT = 40;
const THREAD_TEXT_LIMIT = 4000;
const THREAD_TOTAL_LIMIT = 48000;
const CLOSED_LABELS = new Set([jointFailureLabel, '执行失败', '执行中断', '已停止', '已中断', '已取消', '状态待核对']);

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\s\x00-\x1f\x7f]/.test(value)
  );
}

function parse(raw: unknown): PersonalBoardRequest {
  const invalid = () => {
    throw Error('个人事项请求无效，请刷新后重试。');
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const record = raw as Record<string, unknown>;
  const op = record.op;
  if (typeof op !== 'string' || !Object.hasOwn(OPS, op)) return invalid();
  let keys: readonly string[] = OPS[op as keyof typeof OPS];
  if (op === 'detail' && Object.hasOwn(record,'progressAfter')) {
    const cursors = record.progressAfter;
    if (!Array.isArray(cursors) || !cursors.length || cursors.length > 64 ||
        !Array.from(cursors).every(progressCursor) ||
        new Set(cursors.map(c => c.sessionId)).size !== cursors.length) return invalid();
    keys = [...keys,'progressAfter'];
  }
  if (Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key)))
    return invalid();
  if (!validId(record.ownerId)) return invalid();
  if (Object.hasOwn(record, 'itemId') && !validId(record.itemId)) return invalid();
  if (Object.hasOwn(record, 'sessionId') && !validId(record.sessionId)) return invalid();
  if (op === 'resolveDecision' || op === 'checkDecision' || op === 'stopDecisionCheck' || op === 'revealDecisionProject') {
    if (!validId(record.decisionId) || !validId(record.token)) return invalid();
    if (op === 'resolveDecision') {
      const response = parseDecisionResponse(record.response);
      // File delivery requires the active Personal message grant, never a board IPC payload.
      if (response.kind === 'choice' && response.attachments) return invalid();
      return { op, ownerId: record.ownerId, decisionId: record.decisionId, token: record.token, response };
    }
  }
  if (Object.hasOwn(record, 'token') && !validId(record.token)) return invalid();
  if ((op === 'savedFile' || op === 'reportFile') && (
    (op === 'reportFile' && !validId(record.reportId)) || !validId(record.version) ||
    typeof record.path !== 'string' || !record.path || record.path.length > 4096 || /[\x00-\x1f\x7f]/.test(record.path)
  ))
    return invalid();
  return raw as PersonalBoardRequest;
}

// Same canonical path rule as buildLocalProgress/local-desk: exact, absolute, no tree inheritance.
function canonicalWorkspace(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.includes('\0')) return undefined;
  if (!value.startsWith('/') || value.endsWith('/')) return undefined;
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
  return value;
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function titleOf(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '未命名事项';
}

function dedupeSessions(raw: readonly Session[] | undefined): Map<string, Session> {
  const map = new Map<string, Session>();
  for (const session of raw ?? []) {
    if (!session || typeof session.id !== 'string' || !session.id) continue;
    const previous = map.get(session.id);
    const score = (item: Session) =>
      (item.archived ? 0 : 1_000_000_000_000_000) + finite(item.updated);
    if (!previous || score(session) >= score(previous)) map.set(session.id, session);
  }
  return map;
}

function dedupeTasks(raw: readonly Task[] | undefined): Map<string, Task> {
  const map = new Map<string, Task>();
  for (const task of raw ?? []) {
    if (!task || typeof task.id !== 'string' || !task.id) continue;
    const previous = map.get(task.id);
    if (!previous || finite(task.updated) >= finite(previous.updated)) map.set(task.id, task);
  }
  return map;
}

function bucketOf(task: Task, row: ProgressRow): PersonalBoardPhase {
  if (task.deliveryScoped && task.needsVerification) return 'active';
  if (CLOSED_LABELS.has(row.statusLabel)) return 'closed';
  if (task.status === 'failed' || task.status === 'stopped' || task.status === 'cancelled') return 'closed';
  if (task.status === 'done' && row.statusLabel === '已完成') return 'done';
  if (task.status === 'scheduled' && task.paused !== true && row.statusLabel === '待计划执行')
    return 'planning';
  return 'active';
}

type ExecutionEntry = {
  matterId: string;
  bucket: PersonalBoardPhase;
  group?: ProgressRow['group'];
  summary: string;
  value: PersonalExecution;
};

type CancelledEntry = {
  bucket: 'closed';
  group: 'attention';
  statusLabel: string;
  summary: string;
  updated: number;
  owner: string;
  taskId: string;
};

type StateEntry = {
  bucket: PersonalBoardPhase;
  group?: ProgressRow['group'];
  statusLabel: string;
  updated: number;
  owner: string;
  summary: string;
  key: string;
};

type MatterState = {
  phase: PersonalBoardPhase;
  statusLabel: string;
  owner: string;
  summary: string;
};

type BuiltMatter = {
  deliveries: DeliveryProgress[];
  item: PersonalBoardItem;
  goal: string;
  summary: string;
  executions: ExecutionEntry[];
};

type BuiltBoard = {
  items: BuiltMatter[];
  byId: Map<string, BuiltMatter>;
};

// An explicit follow-up may be a single assignment or a new pair with its own
// version sequence. Do not infer which one is live from timestamps or numbers.
function mixedProgress(matter: BuiltMatter, snapshot: BoardSnapshot, hasDecision: boolean) {
  if (!matter.deliveries.length || !matter.executions.some(entry => entry.bucket === 'active')) return {};
  const tasks = dedupeTasks(snapshot.tasks);
  const closed = new Set(matter.deliveries.map(delivery => delivery.id));
  const currentWork: NonNullable<PersonalBoardDetailResult['currentWork']> = [];
  for (const { bucket, value } of matter.executions) {
    const task = tasks.get(value.taskId);
    if (!task || task.sessionId !== value.sessionId || task.matterId !== matter.item.id) return {};
    const delivery = task.deliveryProgress;
    if (delivery) {
      const ended = (bucket === 'closed' &&
        (task.status === 'failed' || task.status === 'stopped' || rejectedJointVersion(delivery))) ||
        (bucket === 'done' && delivery.verified);
      if (!ended) closed.delete(delivery.id);
    } else if (bucket === 'active' && !task.deliveryScoped) {
      currentWork.push({ sessionId: value.sessionId, goal: task.goal });
    }
  }
  // A decision may still hold a pair whose individual attempts both ended.
  return {
    ...(currentWork.length && { currentWork }),
    ...(!hasDecision && closed.size && { closedDeliveryIds: [...closed] }),
  };
}

function decisionStates(cards: readonly Pick<PersonalDecision,'matterId'|'state'|'canCheck'>[]) {
  const states = new Map<string, PersonalDecision['state']>();
  for (const card of cards) {
    if (!card.matterId || (card.state === 'uncertain' && !card.canCheck)) continue;
    if (!states.has(card.matterId) || card.state === 'pending') states.set(card.matterId, card.state);
  }
  return states;
}

function directDesktopState(activities: readonly PersonalBoardActivity[]) {
  // A newer receipt must not hide an older, independent decision in the same matter.
  const pending = activities.find(({ state, reportId, local }) =>
    state === 'review' || state === 'unknown' || (state === 'draft' && !reportId && local?.intent !== 'draft'));
  const local = pending ?? activities.find(({ state }) => ['draft','sent','cancelled','unchecked'].includes(state));
  const current = local ?? activities.find(({ state }) => ['preparing','active','waiting','blocked'].includes(state));
  if (!current) return;
  const saved = current.state === 'draft' && (!!current.reportId || current.local?.intent === 'draft');
  const phase: PersonalBoardPhase = current.state === 'sent' || saved ? 'done'
    : current.state === 'cancelled' || current.state === 'unchecked' ? 'closed' : 'active';
  return {
    phase, statusLabel: current.label, owner: '个人助理', summary: current.detail ?? '暂无',
    pending: !!pending, local: !!local, at: current.at, updated: Math.max(current.at, activities[0]?.at ?? 0),
  };
}

function matterState(entries: readonly StateEntry[]): MatterState {
  const ordered = [...entries].sort(
    (left, right) => right.updated - left.updated || left.key.localeCompare(right.key),
  );
  const active = ordered.filter((entry) => entry.bucket === 'active');
  const planning = ordered.filter((entry) => entry.bucket === 'planning');
  const done = ordered.filter((entry) => entry.bucket === 'done');
  const closed = ordered.filter((entry) => entry.bucket === 'closed');
  // Header status, owner and current progress must come from the same real execution.
  const picked = (
    entry: StateEntry,
    phase: PersonalBoardPhase,
    statusLabel: string,
  ): MatterState => ({
    phase,
    statusLabel,
    owner: entry.owner,
    summary: entry.summary.trim() ? entry.summary.trim() : '暂无',
  });
  if (active.length) {
    const preferred = active.find((entry) => entry.group === 'attention') ?? active[0]!;
    return picked(preferred, 'active', preferred.statusLabel);
  }
  if (planning.length) {
    const preferred = planning[0]!;
    if (done.length || closed.length) {
      return picked(
        preferred,
        'active',
        done.length ? '部分完成，待后续执行' : '部分未成功，待后续执行',
      );
    }
    return picked(preferred, 'planning', preferred.statusLabel);
  }
  // Terminal fallback: most recent valid execution (cancelled-only stays on durable task metadata).
  const latest = ordered[0]!;
  if (done.length === ordered.length) return picked(latest, 'done', '已完成');
  if (closed.length === ordered.length) {
    const labels = new Set(closed.map((entry) => entry.statusLabel));
    return picked(latest, 'closed', labels.size === 1 ? closed[0]!.statusLabel : '未成功结束');
  }
  // Some work finished, some failed/stopped/cancelled: never present the whole matter as done.
  return picked(latest, 'closed', '部分完成，部分未成功');
}

/**
 * Personal board for the single active personal assistant.
 * Never exposed as a model tool or capability; every call re-verifies the live owner and scope.
 */
export class PersonalBoardService {
  constructor(
    private readonly store: LocalReviewStore,
    private readonly host: PersonalBoardHost,
    private readonly decisions?: PersonalDecisionService,
  ) {}

  handle(request: { op: 'list'; ownerId: string }): PersonalBoardListResult;
  handle(request: Extract<PersonalBoardRequest, { op: 'detail' }>): PersonalBoardDetailResult;
  handle(request: {
    op: 'thread';
    ownerId: string;
    itemId: string;
    sessionId: string;
  }): PersonalBoardThreadResult;
  handle(request: { op: 'scopeTargets'; ownerId: string }): PersonalBoardScopeTargetsResult;
  handle(request: Extract<PersonalBoardRequest, { op: 'reportFile' | 'savedFile' }>): PersonalBoardReportFileResult;
  handle(request: Extract<PersonalBoardRequest, { op: 'openWork' }>): WorkExecutionLink;
  handle<R extends Extract<PersonalBoardRequest, { op: 'decisionCount' | 'decisions' }>>(request: R): PersonalBoardResultFor<R>;
  handle<R extends Extract<PersonalBoardRequest, { op: 'resolveDecision' | 'checkDecision' | 'stopDecisionCheck' | 'revealDecisionProject' }>>(request: R): Promise<PersonalBoardResultFor<R>>;
  handle(raw: unknown): PersonalBoardResult | Promise<PersonalBoardResult>;
  handle(raw: unknown): PersonalBoardResult | Promise<PersonalBoardResult> {
    const request = parse(raw);
    if (!this.host.enabled()) throw Error('个人助理已关闭，未读取个人事项。');
    const { ownerId } = request;
    // The shell reads only the count. In particular it never builds the private task/thread view.
    if (this.decisions) {
      if (request.op === 'decisionCount' || request.op === 'decisions') this.host.refreshReceipts?.(ownerId);
      switch (request.op) {
        case 'decisionCount': return { count: this.decisions.count(ownerId) };
        case 'decisions': return { decisions: this.decisions.pending(ownerId) };
        case 'resolveDecision': return this.decisions.resolve(ownerId, request.decisionId, request.token, request.response);
        case 'stopDecisionCheck': return this.decisions.stopChecking(ownerId, request.decisionId, request.token);
        case 'checkDecision': return this.decisions.check(ownerId, request.decisionId, request.token);
        case 'revealDecisionProject': return this.decisions.revealProject(ownerId, request.decisionId, request.token);
      }
    }
    const snapshot = this.host.snapshot();
    const owner = this.currentOwner(snapshot);
    if (ownerId !== owner) throw Error('助理已切换，请重新打开个人事项。');
    const scope = this.store.scope(owner);
    const decisions = request.op === 'list' || request.op === 'detail'
      ? decisionStates(this.decisions?.matterStates(owner) ?? []) : undefined;
    switch (request.op) {
      case 'list':
        return { items: this.buildBoard(snapshot, scope, undefined, decisions).items.map((entry) => entry.item) };
      case 'detail': {
        const links = this.workLinks(snapshot, owner, scope);
        const found = this.buildBoard(snapshot, scope, links, decisions).byId.get(request.itemId);
        if (!found) throw Error('找不到对应事项，请刷新后重试。');
        const reports = this.reportLinks(owner, found, snapshot);
        const activities = this.host.activities?.(owner,found.item.id) ?? [];
        return {
          ...(found.deliveries.length && { deliveries: found.deliveries }),
          ...mixedProgress(found, snapshot, !!decisions?.has(found.item.id)),
          ...(activities.length && { activities }),
          item: found.item,
          goal: found.goal,
          summary: found.summary,
          executions: found.executions.map(({ value }) => {
            // A cursor can only narrow the already-authorized projection. New runs return a full snapshot.
            const progress = value.runProgress;
            const cursor = progress && request.progressAfter?.find(c =>
              c.sessionId === value.sessionId && c.taskId === value.taskId && c.runId === progress.runId);
            if (progress && cursor && cursor.seq <= progress.seq)
              value = { ...value, runProgress: { ...progress, after: cursor.seq,
                milestones: progress.milestones.slice(cursor.seq) } };
            const link = links.get(value.sessionId);
            if (!this.host.candidates || !link || link.taskId !== value.taskId || link.token !== value.workToken)
              return value;
            const tasks = snapshot.tasks.filter(t => t.id === link.taskId || t.sessionId === link.sessionId);
            const task = tasks[0];
            if (tasks.length !== 1 || task.matterId !== found.item.id || !task.currentRunId ||
                task.pending.length || task.needsVerification || task.reviewInterrupted || task.terminalRestriction ||
                !['review', 'done', 'failed', 'stopped'].includes(task.status)) return value;
            try {
              const candidates = this.host.candidates(link, found.item.id, task.currentRunId);
              return candidates?.length ? { ...value, candidates } : value;
            } catch {
              // Missing or revoked Work evidence cannot make the rest of this detail unreadable.
              return value;
            }
          }),
          ...(reports.length && { reports }),
        };
      }
      case 'thread': {
        const links = this.workLinks(snapshot, owner, scope);
        const found = this.buildBoard(snapshot, scope, links).byId.get(request.itemId);
        const execution = found?.executions.find(
          (entry) => entry.value.sessionId === request.sessionId,
        );
        if (!found || !execution) throw Error('该执行不属于当前事项或已不可见。');
        return this.thread(execution.value);
      }
      case 'openWork': {
        const links = this.workLinks(snapshot, owner, scope);
        const execution = links.get(request.sessionId);
        const matter = this.buildBoard(snapshot, scope).byId.get(request.itemId);
        if (!execution || execution.token !== request.token ||
          !matter?.executions.some(({ value }) => value.sessionId === execution.sessionId && value.taskId === execution.taskId))
          throw Error('执行会话的入口已失效，请刷新任务详情。');
        return execution;
      }
      case 'scopeTargets':
        return this.scopeTargets(snapshot, scope);
      case 'decisionCount': return { count: 0 };
      case 'decisions': return { decisions: [] };
      case 'resolveDecision':
      case 'revealDecisionProject':
      case 'stopDecisionCheck':
      case 'checkDecision': throw Error('此决定入口暂不可用。');
      case 'savedFile':
      case 'reportFile': {
        const found = this.buildBoard(snapshot, scope).byId.get(request.itemId);
        const files = request.op === 'reportFile' ?
          found && this.reportLinks(owner, found, snapshot).find((link) => link.id === request.reportId)?.files :
          found?.deliveries.flatMap((d) => [...(d.partial ?? []), ...(d.preserved ?? [])]);
        const file = files?.find((item) =>
          item.sessionId === request.sessionId && item.path === request.path && item.version === request.version,
        );
        if (!file) throw Error('此成果已不属于当前可见交付。');
        if (isArchivedDeliveryVersion(file.version)) {
          const preview = this.host.archiveText?.(file.sessionId,file.version,file.path);
          return preview ? { ...file, kind:'text', ...preview } : { ...file, kind:'archive' };
        }
        const pinned = this.host.messages(file.sessionId).filter((message) =>
          message.role === 'tool' && message.id === file.version && message.file === file.path &&
          message.applied === true && !message.running && !message.error && !message.priorWorkspace &&
          typeof message.after === 'string',
        );
        if (pinned.length !== 1 || pinned[0].after === undefined) throw Error('指定交付版本的快照不可用。');
        const text = pinned[0].after;
        return {
          ...file,
          kind: 'text',
          text: text.slice(0, THREAD_TOTAL_LIMIT),
          truncated: text.length > THREAD_TOTAL_LIMIT || pinned[0].truncated === true,
        };
      }
    }
  }

  assertCurrentArchive(sessionId: string, version: string) {
    if (!this.host.enabled() || !isArchivedDeliveryVersion(version)) throw Error('交付已不可见。');
    const snapshot = this.host.snapshot();
    const owner = this.currentOwner(snapshot);
    const task = snapshot.tasks.find((task) => task.sessionId === sessionId);
    const board = this.buildBoard(snapshot,this.store.scope(owner));
    const found = task && board.byId.get(task.matterId);
    if (!found) throw Error('此交付已不属于当前可见事项。');
    const matches = (f: {sessionId: string; version: string}) => f.sessionId === sessionId && f.version === version;
    if (!this.reportLinks(owner,found,snapshot).some((report) => report.files.some(matches)) &&
        !found.deliveries.some((d) => [...(d.preserved ?? []),...(d.partial ?? [])].some(matches)))
      throw Error('该成果已不属于当前可见版本。');
  }

  /** The Work list can show a visible branch even if other branches make the full matter private. */
  workExecutions(snapshot = this.host.snapshot()): WorkExecutionLink[] {
    if (!this.host.enabled()) return [];
    try {
      const owner = this.currentOwner(snapshot);
      return [...this.workLinks(snapshot, owner, this.store.scope(owner)).values()];
    } catch {
      // An unavailable assistant or scope must never prevent ordinary Work sessions from loading.
      return [];
    }
  }

  assertWorkExecution(sessionId: string, raw: unknown): void {
    const link = this.workExecutions().find((entry) => entry.sessionId === sessionId);
    if (!raw || typeof raw !== 'object' || !link) throw Error('执行会话的入口已失效，请重新打开。');
    const request = raw as Record<string, unknown>;
    if (Object.keys(request).length !== 4 || request.sessionId !== link.sessionId ||
      request.ownerId !== link.ownerId || request.taskId !== link.taskId || request.token !== link.token)
      throw Error('执行会话的入口已失效，请重新打开。');
  }

  private workLinks(snapshot: BoardSnapshot, owner: string, scope: BoardScope): Map<string, WorkExecutionLink> {
    const links = new Map<string, WorkExecutionLink>();
    const sessions = dedupeSessions(snapshot.sessions);
    const excluded = new Set(scope.excluded);
    for (const task of dedupeTasks(snapshot.tasks).values()) {
      const binding = task.projectParticipation;
      const session = sessions.get(task.sessionId);
      const workspace = canonicalWorkspace(task.workspace);
      if (!binding || binding.ownerId !== owner || !validId(binding.token) || binding.withdrawn ||
        task.takeover || task.status === 'cancelled' || task.creatingTool || task.schedule ||
        !workspace || !session || session.kind !== 'task' || session.taskId !== task.id ||
        session.workspace !== workspace || session.temporary || session.archived || session.takeover ||
        session.isChild || session.parentId || session.delegationRoot || session.managed === false ||
        excluded.has(session.id) || this.host.checkWorkProject?.(task) === false ||
        this.host.canReadAssignment?.(task.id, session.id) === false) continue;
      links.set(session.id, { ownerId: owner, sessionId: session.id, taskId: task.id, token: binding.token });
    }
    return links;
  }

  private reportLinks(owner: string, matter: BuiltMatter, snapshot: BoardSnapshot): PersonalBoardReportLink[] {
    const tasks = dedupeTasks(snapshot.tasks);
    const executions = new Map(matter.executions.map(({ value }) => [value.taskId, value.sessionId]));
    return [...(this.host.reports?.(owner) ?? [])].reverse().flatMap((report) => {
      const items = report.items.filter((item) =>
        item.matterId === matter.item.id && executions.get(item.taskId) === item.sessionId &&
        tasks.get(item.taskId)?.runs.some((run) => run.id === item.runId && run.status === (item.status ?? 'done') &&
          run.sessionId === item.sessionId && run.delegationId === report.delegationId),
      );
      if (!items.length || report.unstarted?.some(item => item.matterId === matter.item.id &&
          executions.get(item.taskId) !== item.sessionId)) return [];
      const files = items.flatMap((item) => item.files.flatMap((file) => {
        if (
          !file.version || file.sessionId !== item.sessionId || file.snapshotAvailable !== true ||
          !tasks.get(item.taskId)?.files.some((local) =>
            local.path === file.path && local.version === file.version && local.sessionId === file.sessionId &&
            local.runId === file.runId && local.at === file.at,
          )
        )
          return [];
        return { sessionId: file.sessionId, path: file.path, version: file.version };
      }));
      const outcome = personalDeliveryOutcome(report);
      const transfers = items.flatMap(consumer => {
        if (consumer.status === 'failed') return [];
        const pins = consumer.receivedInputs ?? (consumer.received ? [consumer.received] : []);
        return pins.flatMap(pin => {
          const source = items.find(entry => entry.taskId === pin.taskId && entry.runId === pin.runId &&
            entry.status !== 'failed' && entry.sessionId !== consumer.sessionId);
          const snapshot = source && receivedDeliverySnapshot(source,pin);
          const file = snapshot && files.find(entry => entry.sessionId === snapshot.sessionId &&
            entry.version === snapshot.version && entry.path === snapshot.path);
          return file ? [{ ...file,consumerId:consumer.taskId }] : [];
        });
      });
      return { id: report.id, at: report.at, files, ...(outcome !== 'done' && { outcome }),
        ...(transfers.length && {transfers}) };
    });
  }

  /** The one live, non-archived personal assistant. Reset or a second assistant fails closed. */
  private currentOwner(snapshot: BoardSnapshot): string {
    const owner = snapshot.assistantId;
    if (typeof owner !== 'string' || !owner) throw Error('请先打开当前个人助理。');
    const active = [...dedupeSessions(snapshot.sessions).values()].filter(
      (session) =>
        session.kind === 'assistant' &&
        !session.archived &&
        !session.isChild &&
        !session.parentId,
    );
    if (active.length !== 1 || active[0]!.id !== owner) throw Error('请先打开当前个人助理。');
    return owner;
  }

  private buildBoard(
    snapshot: BoardSnapshot,
    scope: BoardScope,
    workLinks?: ReadonlyMap<string, WorkExecutionLink>,
    decisions?: ReadonlyMap<string, PersonalDecision['state']>,
  ): BuiltBoard {
    const sessions = dedupeSessions(snapshot.sessions);
    const tasks = dedupeTasks(snapshot.tasks);
    const records = new Map<string, MatterRecord>();
    for (const matter of snapshot.matters ?? []) {
      if (!matter || typeof matter.id !== 'string' || !matter.id) continue;
      const previous = records.get(matter.id);
      if (!previous || finite(matter.updated) >= finite(previous.updated))
        records.set(matter.id, matter);
    }

    // Reuse the exact managed-session pairing, status labels and current-run file validation.
    const rows = buildLocalProgress(snapshot, scope);
    const managedByTask = new Map<string, ProgressRow>();
    for (const row of rows) {
      if (row.relation !== 'managed' || !row.taskId || managedByTask.has(row.taskId)) continue;
      managedByTask.set(row.taskId, row);
    }
    const excluded = new Set(scope.excluded);
    const taskCountByMatter = new Map<string, number>();
    for (const task of tasks.values()) {
      const matterId = typeof task.matterId === 'string' && task.matterId ? task.matterId : task.id;
      taskCountByMatter.set(matterId, (taskCountByMatter.get(matterId) ?? 0) + 1);
    }

    const groups = new Map<
      string,
      {
        id: string;
        title: string;
        goal: string;
        updated: number;
        allTaskCount: number;
        executions: ExecutionEntry[];
        cancelled: CancelledEntry[];
      }
    >();
    for (const [id, record] of records) {
      groups.set(id, {
        id,
        title: titleOf(record.title),
        goal: typeof record.goal === 'string' ? record.goal : '',
        updated: finite(record.updated),
        allTaskCount: taskCountByMatter.get(id) ?? 0,
        executions: [],
        cancelled: [],
      });
    }

    for (const task of tasks.values()) {
      const matterId = typeof task.matterId === 'string' && task.matterId ? task.matterId : task.id;
      const session = sessions.get(task.sessionId);
      if (!session) continue;
      if (
        excluded.has(task.sessionId) ||
        session.archived ||
        session.isChild ||
        (session.parentId && !task.handoff?.branch) ||
        (task.handoff && this.host.canReadAssignment?.(task.id, session.id) !== true) ||
        session.delegationRoot ||
        task.projectParticipation?.withdrawn ||
        (task.projectParticipation && task.projectParticipation.ownerId !== snapshot.assistantId) ||
        task.takeover ||
        session.takeover
      )
        continue;

      let entry: ExecutionEntry | undefined;
      let cancelled: CancelledEntry | undefined;
      if (task.status === 'cancelled') {
        // Cancellation detaches the conversation back to an ordinary chat that can continue
        // as a private project chat. Only durable task metadata may mark it closed; never
        // expose that session as an execution entry or read its messages.
        const workspace = canonicalWorkspace(task.workspace);
        const sameWorkspace = !!workspace && canonicalWorkspace(session.workspace) === workspace;
        const belongs =
          (session.kind === 'task' && session.taskId === task.id) ||
          (session.kind === 'chat' && !session.taskId);
        if (!sameWorkspace || session.managed === true || !belongs) continue;
        cancelled = {
          bucket: 'closed',
          group: 'attention',
          statusLabel: '已取消',
          summary: typeof task.summary === 'string' ? task.summary : '',
          updated: finite(task.updated),
          owner: '个人助理',
          taskId: task.id,
        };
      } else {
        // Keep allTaskCount intact. A missing branch must not be reconstructed
        // as a fully accessible matter from its remaining members.
        if (this.host.canReadAssignment?.(task.id, session.id) === false) continue;
        const row = managedByTask.get(task.id);
        if (!row || row.sessionId !== session.id) continue;
        const work = workLinks?.get(row.sessionId);
        const reviewProgress = parseReviewProgress(task.reviewProgress);
        const progress = parseRunProgress('runProgress' in task ? task.runProgress : undefined);
        const runProgress = progress && progress.runId === task.currentRunId &&
          task.runs.filter(run => run.id === progress.runId && run.sessionId === row.sessionId &&
            run.delegationId === task.delegationId).length === 1 ? progress : undefined;
        entry = {
          matterId,
          bucket: bucketOf(task, row),
          group: row.group,
          summary: typeof task.summary === 'string' ? task.summary : '',
          value: {
            sessionId: row.sessionId,
            taskId: task.id,
            title: row.title,
            ...(runProgress && { runProgress }),
            ...(reviewProgress && { reviewProgress }),
            ...(task.dependencyState && { dependencyState:task.dependencyState }),
            statusLabel: row.statusLabel,
            owner: row.owner,
            updated: finite(row.updated),
            ...(work && { workToken: work.token }),
            files: row.files
              .filter((file) => !task.deliveryProgress || !!task.deliveryProgress.verified &&
                task.deliveryProgress.report?.some((item) => item.version === task.deliveryProgress!.version &&
                  item.sessionId === task.sessionId && item.fileVersion === file.version && item.path === file.path))
              .filter(
                (file) =>
                  typeof file.path === 'string' &&
                  file.path.length > 0 &&
                  typeof file.version === 'string' &&
                  file.version.length > 0,
              )
              .map((file) => ({ path: file.path, version: file.version as string })),
          },
        };
      }

      let group = groups.get(matterId);
      if (!group) {
        group = {
          id: matterId,
          title: titleOf(task.topic, task.title),
          goal: typeof task.goal === 'string' ? task.goal : '',
          updated: finite(task.updated),
          allTaskCount: taskCountByMatter.get(matterId) ?? 0,
          executions: [],
          cancelled: [],
        };
        groups.set(matterId, group);
      }
      if (entry) {
        group.executions.push(entry);
        group.updated = Math.max(group.updated, entry.value.updated);
      }
      if (cancelled) {
        group.cancelled.push(cancelled);
        group.updated = Math.max(group.updated, cancelled.updated);
      }
    }

    const items: BuiltMatter[] = [];
    const byId = new Map<string, BuiltMatter>();
    for (const group of groups.values()) {
      const visibleTasks = group.executions.length + group.cancelled.length;
      // Hidden siblings never leak through grouping or counts, and a matter whose every task
      // is hidden must vanish instead of becoming an undispatched planning item. A partially
      // visible matter is omitted whole so hidden existence/count cannot be inferred.
      if (group.allTaskCount - visibleTasks > 0) continue;
      if (visibleTasks === 0 && !records.has(group.id)) continue;
      group.executions.sort(
        (left, right) =>
          right.value.updated - left.value.updated ||
          left.value.taskId.localeCompare(right.value.taskId),
      );
      group.cancelled.sort(
        (left, right) => right.updated - left.updated || left.taskId.localeCompare(right.taskId),
      );
      const stateEntries: StateEntry[] = [
        ...group.executions.map((entry): StateEntry => ({
          bucket: entry.bucket,
          group: entry.group,
          statusLabel: entry.value.statusLabel,
          updated: entry.value.updated,
          owner: entry.value.owner,
          summary: entry.summary,
          key: entry.value.taskId,
        })),
        ...group.cancelled.map((entry): StateEntry => ({
          bucket: entry.bucket,
          group: entry.group,
          statusLabel: entry.statusLabel,
          updated: entry.updated,
          owner: entry.owner,
          summary: entry.summary,
          key: entry.taskId,
        })),
      ];
      const direct = snapshot.assistantId
        ? directDesktopState(this.host.activities?.(snapshot.assistantId, group.id) ?? []) : undefined;
      const state: MatterState =
        stateEntries.length === 0
          ? direct ?? { phase: 'planning', statusLabel: '待派发', owner: '个人助理', summary: '暂无' }
          : matterState(stateEntries);
      const distinct = new Map<string,DeliveryProgress>();
      for (const execution of group.executions) {
        const progress = tasks.get(execution.value.taskId)?.deliveryProgress;
        if (progress) distinct.set(progress.id,progress);
      }
      const deliveries = [...distinct.values()];
      const current = deliveries[0];
      if (state.phase === 'active' && current && !current.verified && deliveries.length === 1 &&
          !stateEntries.some((entry) => entry.bucket === 'active' && entry.group === 'attention') &&
          !group.cancelled.length && group.executions.every(({ value }) =>
            tasks.get(value.taskId)?.deliveryProgress?.id === current.id)) {
        state.statusLabel = current.label;
      }
      if (state.phase === 'done' && deliveries.some((delivery) => !delivery.verified)) {
        state.phase = 'active';
        state.statusLabel = deliveries.find((delivery) => !delivery.verified)?.label ?? '待核验';
      }
      // Local follow-ups may reference an already delivered Work task. Keep its own
      // execution/result intact, but do not claim the whole matter has completed.
      if (direct?.pending || (direct?.local && direct.phase === 'closed' && state.phase === 'done' &&
          stateEntries.every(entry => entry.updated <= direct.at))) {
        state.phase = direct.phase;
        state.statusLabel = direct.statusLabel;
        state.owner = direct.owner;
        state.summary = direct.summary;
      }
      // Individual attempts can fail while a shared-file decision is still
      // actionable. The matter itself has not ended. Leave all attempts intact.
      const decision = decisions?.get(group.id);
      if (decision) {
        state.phase = 'active';
        state.statusLabel = decision === 'pending' ? '待你处理' : decision === 'submitting' ? '正在提交决定' : '待核对';
        state.summary = '请返回任务面板查看此事项的待办。';
      }
      // The original title remains searchable. Describe the current scope
      // only when this row represents exactly one fully visible delivery.
      const scopeSummary = current && deliveries.length === 1 && !group.cancelled.length &&
        (current.excluded.length || current.priority.length || current.version > 1) &&
        group.executions.every(({value})=>tasks.get(value.taskId)?.deliveryProgress?.id === current.id) ?
        [
          '第 ' + current.version + ' 版',
          (state.phase === 'done' && current.verified ? '已交付 ' : '本版范围 ') + current.required.join('、'),
          current.excluded.length ? '本版不含 ' + current.excluded.join('、') : '',
          current.priority.length ? '优先交付 ' + current.priority.join('、') : '',
        ].filter(Boolean).join(' · ') : undefined;
      const handoff = group.executions.length === 1 && group.allTaskCount === 1 &&
        tasks.get(group.executions[0].value.taskId)?.handoff;
      const built: BuiltMatter = {
        deliveries,
        item: {
          id: group.id,
          title: group.title,
          ...(handoff && { handoff }),
          ...(scopeSummary && { scopeSummary }),
          phase: state.phase,
          statusLabel: state.statusLabel,
          owner: state.owner,
          updated: Math.max(group.updated, direct?.updated ?? 0),
          executionCount: group.executions.length,
        },
        goal: records.has(group.id) ? group.goal : current?.initialGoal || group.goal,
        summary: state.summary,
        executions: group.executions,
      };
      items.push(built);
      byId.set(group.id, built);
    }
    items.sort(
      (left, right) =>
        right.item.updated - left.item.updated || left.item.id.localeCompare(right.item.id),
    );
    return { items, byId };
  }

  private thread(execution: PersonalExecution): PersonalBoardThreadResult {
    const raw = this.host.messages(execution.sessionId);
    type PublicMessage = Message & { role: 'user' | 'assistant' };
    const eligible = raw.filter(
      (message): message is PublicMessage =>
        !!message &&
        (message.role === 'user' || message.role === 'assistant') &&
        !message.priorWorkspace && message.personalTurn?.kind !== 'coordination' &&
        typeof message.id === 'string' &&
        message.id.length > 0 &&
        typeof message.text === 'string' &&
        message.text.trim().length > 0,
    );
    const picked: PersonalBoardThreadMessage[] = [];
    let total = 0;
    let truncated = false;
    for (let index = eligible.length - 1; index >= 0; index--) {
      if (picked.length >= THREAD_LIMIT) {
        truncated = true;
        break;
      }
      const message = eligible[index]!;
      let text = message.text;
      if (text.length > THREAD_TEXT_LIMIT) {
        text = text.slice(0, THREAD_TEXT_LIMIT);
        truncated = true;
      }
      if (picked.length > 0 && total + text.length > THREAD_TOTAL_LIMIT) {
        truncated = true;
        break;
      }
      const row: PersonalBoardThreadMessage = {
        id: message.id,
        role: message.role,
        text,
        at: finite(message.at),
      };
      if (message.agentName === null || typeof message.agentName === 'string')
        row.agentName = message.agentName;
      picked.push(row);
      total += text.length;
    }
    picked.reverse();
    return {
      sessionId: execution.sessionId, title: execution.title, messages: picked, truncated,
      ...(execution.workToken && { workToken: execution.workToken }),
    };
  }

  /** Authorization-management targets only: never part of the board list or model context. */
  private scopeTargets(snapshot: BoardSnapshot, scope: BoardScope): PersonalBoardScopeTargetsResult {
    const owner = snapshot.assistantId;
    const sessions = [...dedupeSessions(snapshot.sessions).values()];
    const tasks = dedupeTasks(snapshot.tasks);
    const excluded = new Set(scope.excluded);
    const allowed = new Set(scope.projects);
    const candidates: Session[] = [];
    for (const session of sessions) {
      if (session.id === owner) continue;
      if (session.archived || session.isChild || session.parentId || session.delegationRoot ||
        session.privateAssignmentHistory || (session.detachedAssignment && !session.taskId))
        continue;
      if (session.takeover) continue;
      if (session.kind === 'chat') {
        if (session.taskId || session.managed) continue;
      } else if (session.kind === 'task') {
        if (!session.taskId || session.managed === false) continue;
        const task = tasks.get(session.taskId);
        if (
          !task ||
          task.sessionId !== session.id ||
          this.host.canReadAssignment?.(task.id, session.id) === false ||
          task.takeover ||
          task.projectParticipation?.withdrawn ||
          (task.projectParticipation && task.projectParticipation.ownerId !== owner) ||
          task.status === 'cancelled'
        )
          continue;
        const workspace = canonicalWorkspace(task.workspace);
        if (!workspace || canonicalWorkspace(session.workspace) !== workspace) continue;
      } else continue;
      candidates.push(session);
    }
    candidates.sort(
      (left, right) => finite(right.updated) - finite(left.updated) || left.id.localeCompare(right.id),
    );
    const targets: PersonalBoardScopeTarget[] = candidates.map((session) => {
      const workspace = typeof session.workspace === 'string' ? session.workspace : '';
      const temporary = session.temporary === true || workspace === '__forest-temporary__';
      const projectAllowed =
        !temporary &&
        workspace !== '' &&
        isAbsolute(workspace) &&
        normalize(workspace) === workspace &&
        allowed.has(workspace);
      return {
        sessionId: session.id,
        title: titleOf(session.title),
        workspace,
        temporary,
        excluded: excluded.has(session.id),
        projectAllowed,
      };
    });
    return { targets };
  }
}
