import { createHash } from 'node:crypto';
import { deliveryPdfPage } from './delivery-pdf';
import { PDF_VERIFICATION_MAX_PAGES } from './verification-receipt';
import { sourceRows } from './delivery-source-rows';
import { deliveryTableSummary } from './delivery-table-summary';
import { isArchivedDeliveryVersion } from './delivery-document';
import type { DeliveryRef, DeliveryView } from './delivery-view-contract';
import { buildLocalProgress } from './local-progress';
import type {
  PersonalBoardItem, PersonalBoardReportFileResult, PersonalBoardThreadResult, WorkExecutionLink,
} from './personal-board-contract';
import { reportMessage, type PersonalDeliveryReport } from './personal-delivery';
import { safeReadTargetPath, type Message, type Session, type Snapshot, type Task } from './shared';

export type AssistantWorkFile = {
  path: string;
  version: string;
  role?: 'result' | 'source';
};
export type AssistantWorkExecution = {
  /** Metadata only on list. Raw dialogue requires a separate, revalidated read. */
  handoff?: { project: string; branch: boolean };
  access?: 'answer' | 'participate' | 'control';
  /** Work list only. Opening this row still requires a fresh thread read. */
  awaitingReply?: true;
  review?: { summary: string; sources: string[]; disposition?: 'adopted' | 'superseded' };
  taskId: string;
  sessionId: string;
  title: string;
  statusLabel: string;
  updated: number;
  files: AssistantWorkFile[];
  fileStatus?: string;
  runs: Pick<Task['runs'][number], 'id' | 'at' | 'status' | 'summary'>[];
};
export type AssistantWorkItem = Pick<PersonalBoardItem, 'id' | 'title' | 'statusLabel' | 'updated' | 'executionCount'> & {
  executions: AssistantWorkExecution[];
  report?: { text: string; decision?: string };
};
export type AssistantWorkCommand =
  | { action: 'send'; requestId: string; text: string }
  | { action: 'answer'; requestId: string; text: string }
  | { action: 'pause' | 'continue' | 'end' | 'takeover' };
export type AssistantWorkParticipation = {
  version: string;
  send: boolean;
  pause: boolean;
  continue: boolean;
  takeover: boolean;
  end: boolean;
  state?: 'pausing' | 'paused' | 'ending' | 'ended' | 'verify';
  waitingApproval?: boolean;
  goal?: string;
  question?: { id: string; title: string; detail: string; options?: string[] };
};
type ParticipationRequest = {
  op: 'participate'; ownerId: string; itemId: string; taskId: string; sessionId: string; version: string;
} & AssistantWorkCommand;

export type HandoffControl = {
  op: 'stopHandoff'; ownerId: string; itemId: string; taskId: string; sessionId: string; version: string;
};
export type AssistantWorkRequest =
  | HandoffControl
  | { op: 'list'; ownerId: string }
  | { op: 'detail'; ownerId: string; itemId: string }
  | { op: 'thread'; ownerId: string; itemId: string; sessionId: string }
  | { op: 'savedFile'; ownerId: string; itemId: string; sessionId: string; path: string; version: string; page?: number }
  | ParticipationRequest;
export type AssistantWorkPreview = PersonalBoardReportFileResult & {
  rows?: import('./delivery-source-rows').SourceRow[];
  table?: ReturnType<typeof deliveryTableSummary>;
  pdf?: { page: number; pageCount: number; limit: number; data: string; thumbnails?: Record<number, string> };
  reason?: string;
  earlier?: boolean;
};
export interface AssistantWorkResultMap {
  list: { ownerId: string; projectId: string; items: AssistantWorkItem[] };
  detail: { item: AssistantWorkItem; executions: AssistantWorkExecution[] };
  thread: Omit<PersonalBoardThreadResult, 'workToken'> & { participation?: AssistantWorkParticipation };
  participate: { sessionId: string };
  stopHandoff: { sessionId: string };
  savedFile: AssistantWorkPreview;
}

type WorkSnapshot = Pick<Snapshot, 'assistantId' | 'sessions' | 'tasks' | 'matters' | 'workExecutions'>;
type FileRequest = Extract<AssistantWorkRequest, { op: 'savedFile' }>;
export interface AssistantWorkHost {
  /** Profile namespace for recent IDs only. Authorization comes exclusively from live bindings. */
  catalogScope: string;
  /** The main process computes the links against this same snapshot on every call. */
  snapshot(): WorkSnapshot;
  readable(taskId: string): boolean;
  handoffReadable?(taskId: string, sessionId: string): boolean;
  temporaryMatters(owner: string): ReadonlySet<string>;
  messages(id: string): readonly Message[];
  participation?(link: WorkExecutionLink): AssistantWorkParticipation | undefined;
  participate?(link: WorkExecutionLink, version: string, action: AssistantWorkCommand): void | Promise<void>;
  controlHandoff?(request: HandoffControl | (ParticipationRequest & {action: 'takeover'})): void | Promise<void>;
  reports(owner: string): readonly PersonalDeliveryReport[];
  deliveryView(ref: DeliveryRef): Promise<DeliveryView>;
  archivePdf?(id: string, version: string, path: string): Buffer | undefined;
  archiveText(id: string, version: string, path: string): { text: string; truncated: boolean } | undefined;
}

const keys = {
  list: ['op', 'ownerId'],
  detail: ['op', 'ownerId', 'itemId'],
  thread: ['op', 'ownerId', 'itemId', 'sessionId'],
  savedFile: ['op', 'ownerId', 'itemId', 'sessionId', 'path', 'version'],
  stopHandoff: ['op', 'ownerId', 'itemId', 'taskId', 'sessionId', 'version'],
  participate: ['op', 'ownerId', 'itemId', 'taskId', 'sessionId', 'version', 'action'],
} as const;
const unavailable = () => Error('暂时无法查看这件事，请刷新后重试。');
const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value);
const validPath = (value: unknown): value is string =>
  safeReadTargetPath(value) && value.length <= 4096 && !value.includes('\\') &&
  value.split('/').every(part => !!part && part !== '.');

function parse(raw: unknown): AssistantWorkRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw unavailable();
  const r = raw as Record<string, unknown>;
  if (typeof r.op !== 'string' || !Object.hasOwn(keys, r.op)) throw unavailable();
  const expected = keys[r.op as keyof typeof keys];
  if (r.op === 'participate') {
    const hasText = r.action === 'send' || r.action === 'answer';
    if ((!hasText && r.action !== 'pause' && r.action !== 'continue' && r.action !== 'end' && r.action !== 'takeover') ||
        Object.keys(r).length !== expected.length + (hasText ? 2 : 0) ||
        !expected.every(k => Object.hasOwn(r, k) && validId(r[k])) ||
        (hasText && (!Object.hasOwn(r, 'requestId') || !validId(r.requestId) || r.requestId.length > 180 ||
          !Object.hasOwn(r, 'text') || typeof r.text !== 'string' || !r.text.trim() ||
          r.text.length > (r.action === 'answer' ? 4000 : 16000) || r.text.includes('\0'))))
      throw unavailable();
    return r as ParticipationRequest;
  }
  const page = r.op === 'savedFile' && Object.hasOwn(r, 'page');
  if (page && (typeof r.path !== 'string' || !/\.pdf$/iu.test(r.path) || typeof r.page !== 'number' ||
      !Number.isSafeInteger(r.page) || r.page < 1 || r.page > PDF_VERIFICATION_MAX_PAGES)) throw unavailable();
  if (Object.keys(r).length !== expected.length + Number(page) || !expected.every(k =>
    Object.hasOwn(r, k) && (k === 'path' ? validPath(r[k]) : validId(r[k])))) throw unavailable();
  return raw as AssistantWorkRequest;
}

// Duplicate bindings are not a reason to choose the newest matching title or session.
function unique<T>(values: readonly T[], key: (item: T) => string) {
  const result = new Map<string, T | undefined>();
  for (const value of values) {
    const id = key(value);
    if (validId(id)) result.set(id, result.has(id) ? undefined : value);
  }
  return result;
}

type Projection = {
  items: AssistantWorkItem[];
  bindings: Map<string, string>;
  participationLinks: Map<string, WorkExecutionLink>;
  handoffs: Map<string, NonNullable<Task['handoff']>>;
  sources: Map<string, DeliveryRef>;
};
const fileKey = (id: string, path: string, version: string) => JSON.stringify([id, path, version]);

/** Only approved, bidirectionally bound root sessions can enter this logical project.
 * It has no workspace path, model, execution capability, or persisted message copy. */
function project(host: AssistantWorkHost, owner: string, op: AssistantWorkRequest['op'], detailId?: string): Projection {
  const includeSources = op === 'list' || op === 'detail' || op === 'savedFile';
  const state = host.snapshot();
  const owners = state.sessions.filter(s => s.kind === 'assistant' && !s.archived && !s.parentId && !s.isChild);
  if (state.assistantId !== owner || owners.length !== 1 || owners[0].id !== owner) throw unavailable();
  const sessions = unique(state.sessions, s => s.id);
  if (sessions.get(owner) !== owners[0]) throw unavailable();
  const byTask = unique(state.tasks, t => t.id);
  const bySession = unique(state.tasks, t => t.sessionId);
  const grants = unique(state.workExecutions ?? [], link => link.sessionId);
  const bindings = new Map<string, string>();
  const handoffs = new Map<string, NonNullable<Task['handoff']>>();
  const participationLinks = new Map<string, WorkExecutionLink>();
  let temporary: ReadonlySet<string> | undefined;
  const eligible = state.tasks.filter(t => {
    const s = sessions.get(t.sessionId);
    const link = grants.get(t.sessionId);
    const p = t.projectParticipation;
    if (!s || !validId(t.matterId) || byTask.get(t.id) !== t || bySession.get(s.id) !== t ||
        t.creatingTool || t.schedule || t.takeover || t.status === 'cancelled' ||
        s.kind !== 'task' || s.taskId !== t.id || s.workspace !== t.workspace ||
        s.privateAssignmentHistory || s.detachedAssignment || s.projectDiagnosis || s.agentMode === 'create' ||
        s.isChild || s.delegationRoot || s.archived || s.takeover || s.managed !== true) return false;
    if (t.handoff) {
      if (p || link || !!s.parentId !== t.handoff.branch ||
          host.handoffReadable?.(t.id, s.id) !== true) return false;
      handoffs.set(s.id, t.handoff);
    } else if (s.parentId) return false;
    else if (s.temporary) {
      // Temporary work has no participation token and never receives one. Require both
      // the manager's original creation proof and the board's live visibility check.
      if (p || link || !host.readable(t.id)) return false;
      temporary ??= host.temporaryMatters(owner);
      if (!temporary.has(t.matterId)) return false;
    } else if (!p || !link || link.ownerId !== owner || p.ownerId !== owner || p.withdrawn ||
        !validId(p.token) || link.token !== p.token || link.taskId !== t.id || !host.readable(t.id)) return false;
    if (link) participationLinks.set(s.id, link);
    bindings.set(s.id, JSON.stringify([host.catalogScope, owner, t.id, t.matterId, t.workspace,
      s.permission, p?.directory, p?.token, t.currentRunId]));
    return true;
  });
  const rows = buildLocalProgress({
    sessions: state.sessions.filter(s => bindings.has(s.id)), tasks: eligible,
  }, { projects: [], excluded: [] });
  const matters = unique(state.matters ?? [], m => m.id);
  const groups = new Map<string, AssistantWorkItem>();
  const sources = new Map<string, DeliveryRef>();
  const deliveries = new Map<string, { ref: DeliveryRef; files: AssistantWorkFile[] } | undefined>();
  // Inputs come only from a published, still-visible report for exactly this run.
  const reports = rows.length && (includeSources || (host.participation && participationLinks.size))
    ? host.reports(owner) : [];
  for (const report of reports) {
    for (const item of report.items) {
      if (item.status === 'failed' || !validId(report.id)) continue;
      const t = byTask.get(item.taskId);
      if (!t || !bindings.has(t.sessionId) || t.matterId !== item.matterId || t.sessionId !== item.sessionId ||
          t.status !== 'done' || t.currentRunId !== item.runId || t.delegationId !== report.delegationId ||
          !t.runs.some(r => r.id === item.runId && r.sessionId === t.sessionId &&
            r.status === 'done' && r.delegationId === report.delegationId)) continue;
      // A verified superseded run remains readable even if its original
      // project grant still exists. Never offer that snapshot as a live target.
      const inputs = report.verification?.evidence.filter(e =>
        e.taskId === t.id && e.runId === item.runId && e.kind === 'input');
      if (report.verification?.state === 'verified' && inputs?.length &&
          inputs.every(e => 'disposition' in e && e.disposition === 'superseded'))
        participationLinks.delete(t.sessionId);
      if (!includeSources || !item.inputSources?.length) continue;
      const ref = { reportId: report.id, taskId: t.id, runId: item.runId };
      const files = item.inputSources.slice(0, 32).flatMap(({ path, version }): AssistantWorkFile[] =>
        validPath(path) && validId(version) ? [{ path, version, role: 'source' }] : []);
      deliveries.set(t.id, deliveries.has(t.id) ? undefined : { ref, files });
    }
  }
  for (const row of rows) {
    if (row.relation !== 'managed' || !row.taskId) continue;
    const task = byTask.get(row.taskId);
    if (!task || task.sessionId !== row.sessionId) continue;
    const runs = unique(task.runs, r => r.id);
    const history = task.runs.flatMap(run => {
      if (run.sessionId !== task.sessionId || runs.get(run.id) !== run) return [];
      const { id, at, status, summary } = run;
      return [{ id, at, status, summary }];
    });
    const delivery = task.deliveryProgress;
    const files = task.handoff ? [] : row.files.flatMap(({ path, version }): AssistantWorkFile[] => {
      if (!validPath(path) || !validId(version) || ((delivery || task.deliveryScoped) &&
          (!delivery?.verified || !delivery.report?.some(f => f.sessionId === row.sessionId &&
            f.version === delivery.version && f.fileVersion === version && f.path === path)))) return [];
      return [{ path, version, role: 'result' }];
    });
    const input = !task.handoff && deliveries.get(task.id);
    if (input && runs.get(input.ref.runId) && row.group === 'finished') {
      for (const file of input.files) {
        if (files.some(f => f.version === file.version && f.path === file.path)) continue;
        files.push(file);
        sources.set(fileKey(task.sessionId, file.path, file.version), input.ref);
      }
    }
    let group = groups.get(task.matterId);
    if (!group) {
      // buildLocalProgress puts attention before active work before finished work.
      group = { id: task.matterId, title: matters.get(task.matterId)?.title || task.topic || row.title,
        updated: row.updated, statusLabel: row.statusLabel, executionCount: 0, executions: [] };
      groups.set(group.id, group);
    }
    const current = task.currentRunId && runs.get(task.currentRunId);
    const fileStatus = current && current.sessionId === task.sessionId && current.delegationId === task.delegationId
      ? currentFileStatus(task, current, files) : undefined;
    // Access labels are scoped to this detail read. Never include pending questions
    // or authorization versions in the project index or search results.
    const link = participationLinks.get(row.sessionId);
    // Only a live answer capability on this exact execution should add a
    // review row. Managed tool approvals and read-only history are excluded.
    const awaitingReply = op === 'list' && link && host.participate && sessions.get(row.sessionId)?.status === 'waiting' &&
      host.participation?.(link)?.question;
    const capabilities = link && detailId === group.id ? host.participation?.(link) : undefined;
    const access = capabilities?.question ? 'answer' : capabilities?.send ? 'participate' :
      capabilities?.pause || capabilities?.continue || capabilities?.end || capabilities?.takeover ||
      task.handoff?.canTakeover ? 'control' : undefined;
    group.executions.push({ ...(awaitingReply && { awaitingReply: true }), ...(access && { access }),
      taskId: task.id, sessionId: row.sessionId, title: row.title,
      ...(task.handoff && { handoff: { project: task.handoff.project, branch: task.handoff.branch } }),
      statusLabel: row.statusLabel, updated: row.updated, files,
      runs: task.handoff && detailId !== group.id ? [] : history, ...(fileStatus && { fileStatus }) });
    group.executionCount++;
    group.updated = Math.max(group.updated, row.updated);
  }
  // A joined conclusion is safe only if the original report covers *exactly*
  // the visible executions, including the same delegation, sessions and runs.
  const detail = detailId && groups.get(detailId);
  if (detail && detail.executions.length > 1 && !detail.executions.some(e => e.handoff)) {
    const report = reports.findLast(r => !r.unstarted?.length && r.items.length === detail.executions.length &&
      detail.executions.every(e => {
        const t = byTask.get(e.taskId);
        return t && t.status === 'done' && t.delegationId === r.delegationId &&
          r.items.filter(i => i.matterId === detail.id && i.taskId === t.id && i.sessionId === e.sessionId &&
            i.status !== 'failed' && i.runId === t.currentRunId && t.runs.some(run => run.id === i.runId &&
              run.status === 'done' && run.sessionId === e.sessionId && run.delegationId === r.delegationId)).length === 1;
      }));
    if (report) {
      const check = report.verification;
      const verified = check?.state === 'verified';
      const text = reportMessage(report).text;
      detail.report = { text, ...(verified && 'decided' in check && check.decided === true &&
        { decision: check.conclusion }) };
      for (const execution of detail.executions) {
        const i = report.items.find(item => item.taskId === execution.taskId)!;
        const evidence = check?.evidence.filter(e => e.taskId === i.taskId && i.runId === e.runId && e.kind === 'input') ?? [];
        const dispositions = new Set(evidence.map(e => 'disposition' in e ? e.disposition : undefined));
        const disposition = verified && dispositions.size === 1 ? [...dispositions][0] : undefined;
        const sources = [...new Set([...evidence.map(e => e.label), ...(i.inputSources?.map(s => s.path) ?? [])]
          .map(name => name.split(/[\\/]/).at(-1) || '').filter(Boolean))];
        execution.review = { summary: i.summary, sources,
          ...((disposition === 'adopted' || disposition === 'superseded') && { disposition }) };
      }
    }
  }
  const items = [...groups.values()].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id));
  return { items, bindings, participationLinks, handoffs, sources };
}

// An applied write is progress, not permission to preview a pending or unverified version.
function currentFileStatus(task: Task, run: Task['runs'][number], files: AssistantWorkFile[]) {
  if (task.status === 'done' && !files.some(f => f.role === 'source') &&
      run.activity?.some(a => a.tool === 'read' && a.count > a.failed))
    return '本轮有读取记录，但没有可核实的来源文件版本。';
  if (files.length || task.deliveryScoped) return;
  const writes = new Set(task.files.filter(f => f.sessionId === task.sessionId && f.runId === run.id &&
    validId(f.version) && validPath(f.path) && Number.isFinite(f.at)).map(f => f.path));
  if (!writes.size) return;
  const prefix = '本轮有 ' + writes.size + ' 个文件的写入记录';
  return prefix + (['running', 'waiting', 'review'].includes(task.status) ? '，正在等待核验。' : '，暂无可核实的版本。');
}

/** Project only the public text on this root, never tool payloads, raw logs, attachments or drafts. */
function thread(execution: AssistantWorkExecution, raw: readonly Message[]): AssistantWorkResultMap['thread'] {
  const messages: AssistantWorkResultMap['thread']['messages'] = [];
  let remaining = 48_000;
  let truncated = false;
  for (let i = raw.length - 1; i >= 0; i--) {
    const m = raw[i];
    if ((m.role !== 'user' && m.role !== 'assistant') || m.priorWorkspace || m.running ||
        m.personalTurn?.kind === 'coordination' || !validId(m.id) || !m.text?.trim()) continue;
    const text = m.text.slice(0, 4000);
    if (messages.length >= 40 || text.length > remaining) {
      truncated = true;
      break;
    }
    remaining -= text.length;
    if (text.length !== m.text.length || m.truncated) truncated = true;
    messages.push({ id: m.id, at: m.at, role: m.role, text });
  }
  return { sessionId: execution.sessionId, title: execution.title, messages: messages.reverse(), truncated };
}

function resolveFile(state: Projection, request: FileRequest) {
  const { itemId, sessionId, path, version } = request;
  const execution = state.items.find(item => item.id === itemId)?.executions.find(e => e.sessionId === sessionId);
  const file = execution?.files.find(f => f.path === path && f.version === version);
  const binding = state.bindings.get(sessionId);
  if (!file || !binding) throw unavailable();
  const ref = state.sources.get(fileKey(sessionId, path, version));
  if (file.role === 'source' && !ref) throw unavailable();
  return { ref, binding };
}

/** The old, tokenless desktop readers must not bypass a revoked project by using
 * the original session ID. Adopted chats, schedules and tool builders keep their
 * own pre-existing access rules and never acquire a project grant here. */
export function assertAssignmentRead(s: Session, authority: {
  readonly id: string | undefined;
  desktopAssignmentReadable(taskId: string, sessionId: string): boolean;
}) {
  if (s.privateAssignmentHistory || s.projectDiagnosis ||
      (s.kind === 'assistant' && (s.archived || s.id !== authority.id))) throw unavailable();
  if (s.takeover) return;
  if (!s.taskId) {
    if (s.kind === 'task') throw unavailable();
    return;
  }
  // A temporary root has no project participation token. The manager can
  // still verify its original ownership, directory and any later exclusion.
  if (s.archived || !authority.desktopAssignmentReadable(s.taskId, s.id)) throw unavailable();
}

/** Raw message search is for ordinary Work chats. Assistant work has a separate, scoped index.
 * Call this on every ancestor so a fork cannot recover a hidden assignment through its ID. */
export function ordinarySearchAllowed(s: Session, ancestor = false): boolean {
  if (s.privateAssignmentHistory || s.projectDiagnosis || s.delegationRoot || s.managed) return false;
  if (ancestor && (s.taskId || s.detachedAssignment)) return false;
  if (s.kind === 'chat') return !s.taskId;
  return s.kind === 'task' && !!s.taskId && !!s.takeover && !s.parentId && !s.isChild;
}

/** One-off Personal checks can name independent Work chats, never an assignment or its history. */
export function ordinaryWorkLookupAllowed(s: Session, tasks: readonly Task[]) {
  return ordinarySearchAllowed(s) && s.kind === 'chat' && !s.archived && !s.temporary && !s.takeover &&
    !s.parentId && !s.isChild && !s.sideChat && !s.detachedAssignment && s.agentMode !== 'create' &&
    !tasks.some(task => task.sessionId === s.id || task.runs.some(run => run.sessionId === s.id));
}

export class AssistantWorkAccess {
  constructor(private readonly host: AssistantWorkHost) {}

  handle<R extends AssistantWorkRequest>(request: R): Promise<AssistantWorkResultMap[R['op']]>;
  handle(raw: unknown): Promise<AssistantWorkResultMap[keyof AssistantWorkResultMap]>;
  async handle(raw: unknown): Promise<AssistantWorkResultMap[keyof AssistantWorkResultMap]> {
    const r = parse(raw);
    const state = project(this.host, r.ownerId, r.op,
      r.op === 'detail' ? r.itemId : undefined);
    if (r.op === 'list') {
      const id = createHash('sha256').update(JSON.stringify([this.host.catalogScope, r.ownerId])).digest('hex');
      return { ownerId: r.ownerId, projectId: 'assistant-work:' + id, items: state.items };
    }
    const item = state.items.find(i => i.id === r.itemId);
    if (!item) throw unavailable();
    if (r.op === 'detail') return { item, executions: item.executions };
    const execution = item.executions.find(e => e.sessionId === r.sessionId);
    if (!execution) throw unavailable();
    const link = state.participationLinks.get(r.sessionId);
    const handoff = state.handoffs.get(r.sessionId);
    if (r.op === 'stopHandoff' || (r.op === 'participate' && r.action === 'takeover' && handoff)) {
      if (!handoff || handoff.controlVersion !== r.version || execution.taskId !== r.taskId ||
          (r.op === 'stopHandoff' ? handoff.stopped : !handoff.canTakeover) || !this.host.controlHandoff)
        throw unavailable();
      await this.host.controlHandoff(r.op === 'stopHandoff' ? r : { ...r, action: 'takeover' });
      return { sessionId: execution.sessionId };
    }
    if (r.op === 'thread') {
      const view = thread(execution, this.host.messages(r.sessionId));
      const participation = handoff?.controlVersion && handoff.canTakeover ? {
        version: handoff.controlVersion, send: false, pause: false, continue: false, end: false, takeover: true,
      } : link && this.host.participation?.(link);
      return participation ? { ...view, participation } : view;
    }
    if (r.op === 'participate') {
      if (!link || r.taskId !== execution.taskId || !this.host.participate) throw unavailable();
      const { op, ownerId, itemId, taskId, sessionId, version, ...action } = r;
      const live = this.host.participation?.(link);
      if (!live || version !== live.version ||
          (action.action === 'answer' ? live.question?.id !== action.requestId : !live[action.action]))
        throw Error('会话、待答或授权已变化，请刷新后重试。');
      await this.host.participate(link, version, action);
      return { sessionId };
    }
    return this.preview(state, r);
  }

  private async preview(state: Projection, request: FileRequest): Promise<AssistantWorkPreview> {
    const { ownerId, sessionId, path, version } = request;
    const file = { sessionId, path, version };
    const { ref, binding } = resolveFile(state, request);
    if (ref) {
      if (request.page !== undefined) throw unavailable();
      const view = await this.host.deliveryView(ref).catch(() => undefined);
      // Document parsing may yield. Re-bind both the grant and the exact receipt before returning.
      const current = resolveFile(project(this.host, ownerId, 'savedFile'), request);
      if (current.binding !== binding || current.ref?.reportId !== ref.reportId ||
          current.ref.taskId !== ref.taskId || current.ref.runId !== ref.runId) throw unavailable();
      const docs = view?.documents.filter(d => d.role === 'source' && d.path === path && d.version === version);
      if (docs?.length !== 1 || !docs[0].rows.length) {
        const reason = docs?.length === 1 && docs[0].reason || '缺少可核实的本版读取记录，无法预览原表。';
        return { ...file, kind: 'text', text: '', truncated: true, reason };
      }
      const { rows, earlier, complete, reason } = docs[0];
      const text = rows.map(row => row.cells.join('\t')).join('\n');
      return { ...file, kind: 'text', rows, earlier, reason, text: text.slice(0, 48_000),
        truncated: !complete || text.length > 48_000 };
    }
    const archived = isArchivedDeliveryVersion(version);
    const receipt = () => {
      const receipts = this.host.messages(sessionId).filter(m => m.id === version);
      const m = receipts[0];
      if (receipts.length !== 1 || m.role !== 'tool' || m.file !== path || !m.applied ||
          m.error || m.running || m.priorWorkspace || m.truncated || typeof m.after !== 'string' ||
          createHash('sha256').update(m.after).digest('hex') !== (m.afterHash ?? m.hash))
        throw Error('缺少可核实的本版文件回执，无法预览。');
      return m.after;
    };
    if (/\.pdf$/iu.test(path)) {
      // Rasterize the authorized snapshot only. Never pass PDF syntax, archive
      // bytes or a filesystem location to the renderer, even on parse failure.
      const read = () => archived ? this.host.archivePdf?.(sessionId, version, path) : Buffer.from(receipt());
      const bytes = read();
      if (!bytes) return { ...file, kind: 'archive' };
      const pdf = await deliveryPdfPage(bytes, request.page ?? 1, (request.page ?? 1) === 1).catch(() => undefined);
      const current = resolveFile(project(this.host, ownerId, 'savedFile'), request);
      if (current.binding !== binding || current.ref || !read()?.equals(bytes)) throw unavailable();
      if (pdf) return { ...file, kind: 'archive', pdf: { ...pdf, limit: Math.min(pdf.pageCount, PDF_VERIFICATION_MAX_PAGES) } };
      return { ...file, kind: 'archive', reason: '无法显示这版 PDF 原页，请确认文件完整且未加密。' };
    }
    const result = archived ? this.host.archiveText(sessionId, version, path) : { text: receipt(), truncated: false };
    if (!result) return { ...file, kind: 'archive' };
    const { text } = result;
    const truncated = result.truncated || text.length > 48_000;
    const data = { ...file, kind: 'text' as const, text: text.slice(0, 48_000), truncated };
    if (!/\.(?:csv|tsv)$/iu.test(path) || truncated) return data;
    const table = sourceRows(path, text);
    return table.complete ? { ...data, rows: table.rows, table: deliveryTableSummary(table) }
      : { ...data, reason: '表格格式不完整，仅显示原始文本。' };
  }
}
