import { parseRunProgress, progressCursor } from '../run-progress';
import { parseReviewProgress } from '../review-progress';
import type { DeliveryProgress } from '../delivery-journal';
import type {
  PersonalBoardActivity,
  PersonalBoardDetailResult,
  PersonalBoardItem,
  PersonalBoardReportLink,
  PersonalBoardRequest,
  PersonalBoardScopeTarget,
  PersonalBoardThreadMessage,
  PersonalExecution,
  WorkExecutionLink,
} from '../personal-board-contract';

// Pure rules for the Personal task board. Nothing here reads a conversation, the file
// system, localStorage or the global snapshot: every fact comes from an answer the host
// re-validated for this owner, and every answer is checked again before it is shown.

export type BoardPhase = 'planning' | 'active' | 'done' | 'closed';
export type BoardGroup = 'planning' | 'active' | 'done' | 'unfinished';

export const boardGroups: readonly BoardGroup[] = ['planning', 'active', 'done', 'unfinished'];

export const boardGroupLabels: Record<BoardGroup, string> = {
  planning: '规划中',
  active: '进行中',
  done: '已完成',
  unfinished: '已结束 · 未完成',
};

/** The only requests the board may send; no other field ever crosses the bridge. */
export type { PersonalBoardRequest };

export type BoardThread = {
  sessionId: string;
  title: string;
  messages: PersonalBoardThreadMessage[];
  truncated: boolean;
  workToken?: string;
};

export type BoardDetail = {
  item: PersonalBoardItem;
  goal: string;
  summary: string;
  executions: PersonalExecution[];
  reports?: PersonalBoardReportLink[];
  deliveries?: DeliveryProgress[];
  currentWork?: PersonalBoardDetailResult['currentWork'];
  closedDeliveryIds?: string[];
  activities?: PersonalBoardActivity[];
};

export type BoardList = { items: PersonalBoardItem[]; dropped: number };

export type BoardFile = { key: string; path: string; version: string; name: string; openable: boolean };

/** 可见范围 candidates are sessions the user may manage; never tasks, never counted. */

/** Ids stay opaque: the board never sends one the host would refuse. */
function usableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/.test(value);
}

export function listRequest(ownerId: string): PersonalBoardRequest | undefined {
  return usableId(ownerId) ? { op: 'list', ownerId } : undefined;
}

export function detailRequest(ownerId: string, itemId: string, prior?: BoardDetail):
  Extract<PersonalBoardRequest, { op: 'detail' }> | undefined {
  if (!usableId(ownerId) || !usableId(itemId)) return;
  const progressAfter = prior?.item.id === itemId ? prior.executions.flatMap(({sessionId,taskId,runProgress}) =>
    runProgress ? [{ sessionId, taskId, runId:runProgress.runId, seq:runProgress.seq }] : [])
    .filter(progressCursor).slice(0,64) : [];
  return { op:'detail', ownerId, itemId, ...(progressAfter.length && {progressAfter}) };
}

export function threadRequest(ownerId: string, itemId: string, sessionId: string): PersonalBoardRequest | undefined {
  return usableId(ownerId) && usableId(itemId) && usableId(sessionId)
    ? { op: 'thread', ownerId, itemId, sessionId }
    : undefined;
}

type OpenWorkRequest = Extract<PersonalBoardRequest, { op: 'openWork' }>;

export function openWorkRequest(ownerId: string, itemId: string, sessionId: string, token: string): OpenWorkRequest | undefined {
  return [ownerId, itemId, sessionId, token].every(usableId)
    ? { op: 'openWork', ownerId, itemId, sessionId, token }
    : undefined;
}

export function parseWorkExecutionLink(answer: unknown, request: OpenWorkRequest): WorkExecutionLink | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const { ownerId, sessionId, taskId, token } = answer as Record<string, unknown>;
  if (ownerId !== request.ownerId || sessionId !== request.sessionId || token !== request.token || !usableId(taskId))
    return undefined;
  return { ownerId, sessionId, taskId, token };
}

export function scopeTargetsRequest(ownerId: string): PersonalBoardRequest | undefined {
  return usableId(ownerId) ? { op: 'scopeTargets', ownerId } : undefined;
}

export function isBoardPhase(value: unknown): value is BoardPhase {
  return value === 'planning' || value === 'active' || value === 'done' || value === 'closed';
}

/** A task needs a real id, a title and a phase the board can place; the rest may read as unknown. */
export function isBoardItem(value: unknown): value is PersonalBoardItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return usableId(item.id) && typeof item.title === 'string' && item.title.trim().length > 0 && isBoardPhase(item.phase);
}

export function isBoardExecution(value: unknown): value is PersonalExecution {
  if (!value || typeof value !== 'object') return false;
  const run = value as Record<string, unknown>;
  if (!usableId(run.sessionId) || !usableId(run.taskId)) return false;
  return typeof run.title === 'string' && run.title.trim().length > 0;
}

export function isBoardMessage(value: unknown): value is PersonalBoardThreadMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  if (typeof message.id !== 'string' || !message.id) return false;
  if (message.role !== 'user' && message.role !== 'assistant') return false;
  if (typeof message.text !== 'string' || typeof message.at !== 'number' || !Number.isFinite(message.at)) return false;
  const name = message.agentName;
  return name === undefined || name === null || typeof name === 'string';
}

/** Fails closed: an answer that is not the agreed list shape yields nothing at all. */
export function parseList(answer: unknown): BoardList | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const items = (answer as { items?: unknown }).items;
  if (!Array.isArray(items)) return undefined;
  const seen = new Set<string>();
  const out: PersonalBoardItem[] = [];
  let dropped = 0;
  for (const raw of items) {
    if (!isBoardItem(raw) || seen.has(raw.id)) {
      dropped += 1;
      continue;
    }
    seen.add(raw.id);
    out.push(raw);
  }
  return { items: out, dropped };
}

function progressRecord(raw: unknown, visible: Set<string>): raw is DeliveryProgress {
  if (!raw || typeof raw !== 'object') return false;
  const d = raw as DeliveryProgress;
  const lines = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === 'string');
  const versions = (files: DeliveryProgress['partial']) => files === undefined || (Array.isArray(files) &&
    files.every((f) => !!f && visible.has(f.sessionId) && typeof f.path === 'string' && !!f.path && usableId(f.version) &&
      (f.items === undefined || (lines(f.items) && f.items.every((item) => d.required.includes(item))))));
  const optional = (value: unknown) => value === undefined || typeof value === 'string';
  const states = ['pending','sent','received','adopted','verified','unknown','failed','suspended'];
  const executionStates = ['running', 'waiting', 'review', 'awaiting-delivery', 'done', 'failed', 'interrupted', 'stopped'];
  const proof = d.verified;
  return usableId(d.id) && Number.isSafeInteger(d.version) && d.version > 0 &&
    typeof d.label === 'string' && typeof d.initialGoal === 'string' &&
    (!d.revisionOf || (Number.isSafeInteger(d.revisionOf.version) && d.revisionOf.version > 0 &&
      d.revisionOf.version < d.version && lines(d.revisionOf.items))) &&
    lines(d.required) && d.required.length > 0 && lines(d.priority) && lines(d.excluded) && lines(d.issues) && lines(d.retained) &&
    Array.isArray(d.roles) && d.roles.length === 2 && d.roles.every((role) => role &&
      ['build','check'].includes(role.role) && states.includes(role.state) && optional(role.plan) && optional(role.issue) &&
      (role.execution === undefined || (role.execution && executionStates.includes(role.execution.state) &&
        optional(role.execution.reason)))) &&
    d.roles[0].role !== d.roles[1].role &&
    Array.isArray(d.changes) && d.changes.every((c) => c && Number.isSafeInteger(c.version) &&
      Number.isFinite(c.at) && typeof c.text === 'string') &&
    versions(d.partial) && versions(d.preserved) &&
    (d.outstanding === undefined || (lines(d.outstanding) && d.outstanding.every((item) => d.required.includes(item)))) &&
    (d.report === undefined || (Array.isArray(d.report) && d.report.every((f) => f && Number.isSafeInteger(f.version) &&
      visible.has(f.sessionId) && typeof f.path === 'string' && usableId(f.fileVersion)))) &&
    (!proof || (d.roles.every((r) => r.state === 'verified') && [proof.files,proof.tests,proof.pages].every(Number.isSafeInteger) &&
      proof.tests > 0 && proof.files > 0 && proof.pages >= 0 && Array.isArray(proof.footers) && proof.footers.every(Number.isSafeInteger)));
}

// Keep only receipt references. Never accept file contents, recovery paths or
// another session's routing information from candidate metadata.
function candidateReferences(value: unknown): PersonalExecution['candidates'] {
  if (!Array.isArray(value)) return;
  const refs: NonNullable<PersonalExecution['candidates']> = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const { messageId, state, count, at } = entry;
    if (!usableId(messageId) || /[/\\]/u.test(messageId) ||
        (state !== 'conflict' && state !== 'retained') ||
        !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(at) || at < 1 || at > 8.64e15) continue;
    if (seen.has(messageId)) ambiguous.add(messageId);
    seen.add(messageId);
    refs.push({ messageId, state, count, at });
  }
  const valid = refs.filter(ref => !ambiguous.has(ref.messageId)).sort((a,b) => b.at - a.at).slice(0,8);
  return valid.length ? valid : undefined;
}

export function parseDetail(answer: unknown, prior?: BoardDetail):
  { detail: BoardDetail; dropped: number; missingProgress?: true } | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const record = answer as Record<string, unknown>;
  if (!isBoardItem(record.item)) return undefined;
  if (typeof record.goal !== 'string' || typeof record.summary !== 'string') return undefined;
  if (!Array.isArray(record.executions)) return undefined;
  const seen = new Set<string>();
  const executions: PersonalExecution[] = [];
  let missingProgress = false;
  let dropped = 0;
  for (const raw of record.executions) {
    // Two entries for one session would make "the right one" ambiguous; keep the first.
    if (!isBoardExecution(raw) || seen.has(raw.sessionId)) {
      dropped += 1;
      continue;
    }
    seen.add(raw.sessionId);
    const { candidates: references, reviewProgress: progress, runProgress: incoming, ...run } = raw;
    const reviewProgress = parseReviewProgress(progress);
    const workToken = usableId(run.workToken) ? run.workToken : undefined;
    const previous = prior?.item.id === record.item.id ? prior.executions.find(item =>
      item.sessionId === run.sessionId && item.taskId === run.taskId && item.workToken === workToken) : undefined;
    const runProgress = parseRunProgress(incoming,previous?.runProgress);
    if (incoming?.after !== undefined && !runProgress) missingProgress = true;
    const candidates = workToken && !/[/\\]/u.test(run.sessionId) ? candidateReferences(references) : undefined;
    executions.push({ ...run, workToken, ...(candidates && { candidates }),
      ...(runProgress && { runProgress }), ...(reviewProgress && { reviewProgress }) });
  }
  const reports = Array.isArray(record.reports)
    ? record.reports.filter((raw): raw is PersonalBoardReportLink =>
        !!raw && usableId(raw.id) && Number.isFinite(raw.at) && Array.isArray(raw.files) &&
        (raw.outcome === undefined || raw.outcome === 'partial' || raw.outcome === 'failed') &&
        (raw.transfers === undefined || (Array.isArray(raw.transfers) && raw.transfers.every((pin: unknown) => {
          if (!pin || typeof pin !== 'object') return false;
          const entry = pin as Record<string,unknown>;
          return usableId(entry.consumerId) && usableId(entry.sessionId) && seen.has(entry.sessionId) &&
            executions.some(run => run.taskId === entry.consumerId && run.sessionId !== entry.sessionId) &&
            raw.files.some((file: {sessionId?: string; path?: string; version?: string}) =>
              file && file.sessionId === entry.sessionId && file.path === entry.path && file.version === entry.version);
        }))) &&
        raw.files.every((file: { sessionId?: string; path?: string; version?: string }) =>
          !!file && usableId(file.sessionId) && typeof file.path === 'string' && !!file.path && usableId(file.version),
        ),
      )
    : [];
  const deliveries = Array.isArray(record.deliveries) ?
    record.deliveries.filter((value): value is DeliveryProgress => progressRecord(value,seen)) : [];
  const live = record.item.phase === 'active' && deliveries.length > 0;
  const currentWork = live && Array.isArray(record.currentWork)
    ? record.currentWork.flatMap(work => work && seen.has(work.sessionId) && typeof work.goal === 'string'
      ? [{ sessionId: work.sessionId, goal: work.goal }] : []) : [];
  const closedDeliveryIds = live && Array.isArray(record.closedDeliveryIds)
    ? record.closedDeliveryIds.filter(id => deliveries.some(delivery => delivery.id === id)) : [];
  const validLocal = (local: PersonalBoardActivity['local']) => local === undefined || (!!local &&
    (local.intent === 'draft' || local.intent === 'simulate') &&
    (local.taskId === undefined || executions.some(execution => execution.taskId === local.taskId)) &&
    typeof local.recipient === 'string' && typeof local.body === 'string' && typeof local.note === 'string' &&
    typeof local.version === 'string' && /^[0-9a-f]{64}$/.test(local.version) &&
    (local.receipt === undefined || (!!local.receipt && usableId(local.receipt.id) && Number.isFinite(local.receipt.received))));
  const activities = Array.isArray(record.activities) ?
    record.activities.filter((value): value is PersonalBoardActivity =>
      !!value && usableId(value.state) && Number.isFinite(value.at) && typeof value.label === 'string' &&
      (value.detail === undefined || typeof value.detail === 'string') &&
      (value.reportId === undefined || usableId(value.reportId)) && validLocal(value.local)) : [];
  return {
    detail: {
      item: record.item, goal: record.goal, summary: record.summary, executions,
      ...(currentWork.length && { currentWork }), ...(closedDeliveryIds.length && { closedDeliveryIds }),
      ...(reports.length && { reports }), ...(deliveries.length && { deliveries }), ...(activities.length && { activities }),
    },
    dropped,
    ...(missingProgress && { missingProgress: true }),
  };
}

export function parseThread(answer: unknown): BoardThread | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const record = answer as Record<string, unknown>;
  if (!usableId(record.sessionId) || typeof record.title !== 'string') return undefined;
  if (!Array.isArray(record.messages) || typeof record.truncated !== 'boolean') return undefined;
  const seen = new Set<string>();
  const messages: PersonalBoardThreadMessage[] = [];
  for (const raw of record.messages) {
    if (!isBoardMessage(raw) || seen.has(raw.id)) continue;
    seen.add(raw.id);
    messages.push(raw);
  }
  return {
    sessionId: record.sessionId,
    title: record.title,
    messages,
    truncated: record.truncated,
    ...(usableId(record.workToken) && { workToken: record.workToken }),
  };
}

export function parseScopeTargets(answer: unknown): PersonalBoardScopeTarget[] | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const targets = (answer as { targets?: unknown }).targets;
  if (!Array.isArray(targets)) return undefined;
  const seen = new Set<string>();
  const out: PersonalBoardScopeTarget[] = [];
  for (const raw of targets) {
    if (!raw || typeof raw !== 'object') continue;
    const target = raw as Record<string, unknown>;
    if (!usableId(target.sessionId) || typeof target.title !== 'string' || !target.title.trim()) continue;
    if (typeof target.workspace !== 'string') continue;
    if (
      typeof target.temporary !== 'boolean' ||
      typeof target.excluded !== 'boolean' ||
      typeof target.projectAllowed !== 'boolean'
    ) {
      continue;
    }
    if (seen.has(target.sessionId)) continue;
    seen.add(target.sessionId);
    out.push({
      sessionId: target.sessionId,
      title: target.title,
      workspace: target.workspace,
      temporary: target.temporary,
      excluded: target.excluded,
      projectAllowed: target.projectAllowed,
    });
  }
  return out;
}

/** A temporary session, the root path or a relative path can never carry a project grant. */
export function canGrantProject(target: PersonalBoardScopeTarget): boolean {
  const workspace = target.workspace;
  if (target.temporary) return false;
  if (!workspace.startsWith('/') || workspace === '/' || workspace.endsWith('/')) return false;
  return !workspace.split('/').some((segment) => segment === '.' || segment === '..');
}

export type StatusTone = 'done' | 'failed' | 'cancelled' | 'stopped' | 'paused' | 'waiting' | 'plain';

const FAILED = /失败|出错|错误|异常|failed|error/i;
const CANCELLED = /取消|cancel/i;
const STOPPED = /停止|中断|中止|终止|stopped|aborted|interrupted/i;
const PAUSED = /暂停|paused/i;
const WAITING = /待|等待|需确认|受阻|阻塞|waiting|pending|blocked/i;

/** The tone comes from the real status text, never from the phase alone. */
export function statusTone(statusLabel: unknown): StatusTone {
  const text = typeof statusLabel === 'string' ? statusLabel : '';
  if (FAILED.test(text)) return 'failed';
  if (CANCELLED.test(text)) return 'cancelled';
  if (STOPPED.test(text)) return 'stopped';
  if (PAUSED.test(text)) return 'paused';
  if (WAITING.test(text)) return 'waiting';
  return 'plain';
}

/** A failure, a cancellation or a stop is never presented as completed work. */
export function looksUnfinished(statusLabel: unknown): boolean {
  const tone = statusTone(statusLabel);
  return tone === 'failed' || tone === 'cancelled' || tone === 'stopped';
}

export function groupOf(item: Pick<PersonalBoardItem, 'phase' | 'statusLabel'>): BoardGroup {
  const phase: unknown = item.phase;
  // A review can be interrupted while the matter still awaits a user's
  // decision. Its attempt label must not turn an active matter into history.
  if (phase === 'active') return 'active';
  if (looksUnfinished(item.statusLabel)) return 'unfinished';
  if (phase === 'planning') return 'planning';
  if (phase === 'done') return 'done';
  // 'closed', and anything the board cannot place, never counts as completed.
  return 'unfinished';
}

/** Only a task the board groups as completed may read as done. */
export function itemTone(item: Pick<PersonalBoardItem, 'phase' | 'statusLabel'>): StatusTone {
  const tone = statusTone(item.statusLabel);
  return tone === 'plain' && groupOf(item) === 'done' ? 'done' : tone;
}

/** The phase row is worth showing only when it says something the status text does not. */
export function phaseRowLabel(item: Pick<PersonalBoardItem, 'phase' | 'statusLabel'>): string | undefined {
  const label = boardGroupLabels[groupOf(item)];
  const status = typeof item.statusLabel === 'string' ? item.statusLabel.trim() : '';
  if (!status || status === label) return undefined;
  if (status.length >= 2 && (status.includes(label) || label.includes(status))) return undefined;
  return label;
}

function timestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function byRecency(left: PersonalBoardItem, right: PersonalBoardItem): number {
  return (
    timestamp(right.updated) - timestamp(left.updated) ||
    left.title.localeCompare(right.title) ||
    left.id.localeCompare(right.id)
  );
}

export function groupItems(items: readonly PersonalBoardItem[]): Record<BoardGroup, PersonalBoardItem[]> {
  const groups: Record<BoardGroup, PersonalBoardItem[]> = { planning: [], active: [], done: [], unfinished: [] };
  for (const item of items) groups[groupOf(item)].push(item);
  for (const group of boardGroups) groups[group].sort(byRecency);
  return groups;
}

export function boardCounts(items: readonly PersonalBoardItem[]): Record<BoardGroup, number> {
  const groups = groupItems(items);
  return {
    planning: groups.planning.length,
    active: groups.active.length,
    done: groups.done.length,
    unfinished: groups.unfinished.length,
  };
}

export function sortExecutions(executions: readonly PersonalExecution[]): PersonalExecution[] {
  return [...executions].sort(
    (left, right) =>
      timestamp(right.updated) - timestamp(left.updated) ||
      left.title.localeCompare(right.title) ||
      left.sessionId.localeCompare(right.sessionId),
  );
}

export function findExecution(detail: BoardDetail | undefined, sessionId: string): PersonalExecution | undefined {
  return detail?.executions.find((run) => run.sessionId === sessionId);
}

/** Only an entry with both a path and a pinned version may offer a snapshot. */
export function executionFiles(execution: PersonalExecution): BoardFile[] {
  const files: unknown = execution.files;
  if (!Array.isArray(files)) return [];
  const out: BoardFile[] = [];
  for (const raw of files) {
    if (!raw || typeof raw !== 'object') continue;
    const file = raw as Record<string, unknown>;
    if (typeof file.path !== 'string' || !file.path) continue;
    const version = typeof file.version === 'string' ? file.version : '';
    const key = file.path + '@' + version;
    if (out.some((entry) => entry.key === key)) continue;
    out.push({
      key,
      path: file.path,
      version,
      name: file.path.split(/[\\/]/).filter(Boolean).pop() || file.path,
      openable: usableId(version),
    });
  }
  return out;
}

export function savedFileListed(detail: BoardDetail | undefined, sourceId: string, path: string, version: string) {
  return !!detail?.deliveries?.some((d) => [...(d.partial ?? []), ...(d.preserved ?? [])].some((file) =>
    file.sessionId === sourceId && file.path === path && file.version === version));
}

export function snapshotStillListed(
  detail: BoardDetail | undefined,
  sourceId: string,
  path: string,
  version: string,
): boolean {
  const run = findExecution(detail, sourceId);
  if (!run) return false;
  return savedFileListed(detail,sourceId,path,version) ||
    executionFiles(run).some((file) => file.path === path && file.version === version);
}

export function noExecutionsLabel(item: Pick<PersonalBoardItem, 'phase' | 'statusLabel'>): string {
  return groupOf(item) === 'planning'
    ? '这个任务还在规划中，还没有执行会话。'
    : '这个任务还没有执行会话。';
}

export function executionCountLabel(count: unknown): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return '未知';
  const whole = Math.floor(count);
  if (whole === 0) return '暂无';
  return whole + ' 个';
}

export function messageAuthor(message: PersonalBoardThreadMessage): string {
  if (message.role === 'user') return '你';
  const name = typeof message.agentName === 'string' ? message.agentName.trim() : '';
  return name || '助理';
}

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';

export type BoardListState = {
  status: LoadStatus;
  refreshing: boolean;
  requestId: number;
  items: PersonalBoardItem[];
  dropped: number;
  message: string;
};

export type BoardDetailState = {
  status: LoadStatus;
  refreshing: boolean;
  requestId: number;
  itemId: string;
  data?: BoardDetail;
  dropped: number;
  message: string;
};

export type BoardThreadState = {
  status: LoadStatus;
  refreshing: boolean;
  requestId: number;
  itemId: string;
  sessionId: string;
  data?: BoardThread;
  message: string;
};

export type BoardView = 'list' | 'detail' | 'thread';

export type BoardState = { view: BoardView; list: BoardListState; detail: BoardDetailState; thread: BoardThreadState };

/**
 * Every read carries a request id the caller allocated. An answer that does not match
 * the pending read is dropped, so a late reply can never land on a newer selection.
 */
export type BoardAction =
  | { type: 'reset'; requestId: number }
  | { type: 'list:start'; requestId: number }
  | { type: 'list:ok'; requestId: number; items: PersonalBoardItem[]; dropped: number }
  | { type: 'list:fail'; requestId: number; message: string }
  | { type: 'list:unsupported'; requestId: number }
  | { type: 'detail:open'; requestId: number; itemId: string }
  | { type: 'detail:refresh'; requestId: number }
  | { type: 'detail:ok'; requestId: number; data: BoardDetail; dropped: number }
  | { type: 'detail:fail'; requestId: number; message: string }
  | { type: 'thread:open'; requestId: number; itemId: string; sessionId: string }
  | { type: 'thread:refresh'; requestId: number }
  | { type: 'thread:ok'; requestId: number; data: BoardThread }
  | { type: 'thread:fail'; requestId: number; message: string }
  | { type: 'back:list'; requestId: number }
  | { type: 'back:detail'; requestId: number };

function clearedList(requestId: number): BoardListState {
  return { status: 'loading', refreshing: false, requestId, items: [], dropped: 0, message: '' };
}

function clearedDetail(requestId: number): BoardDetailState {
  return { status: 'idle', refreshing: false, requestId, itemId: '', data: undefined, dropped: 0, message: '' };
}

function clearedThread(requestId: number): BoardThreadState {
  return { status: 'idle', refreshing: false, requestId, itemId: '', sessionId: '', data: undefined, message: '' };
}

export function initialBoardState(): BoardState {
  return { view: 'list', list: clearedList(0), detail: clearedDetail(0), thread: clearedThread(0) };
}

export function boardReducer(state: BoardState, action: BoardAction): BoardState {
  switch (action.type) {
    case 'reset':
      // A new owner, or a fresh board: nothing read before may survive.
      return {
        view: 'list',
        list: clearedList(action.requestId),
        detail: clearedDetail(action.requestId),
        thread: clearedThread(action.requestId),
      };

    case 'list:start': {
      const ready = state.list.status === 'ready';
      return {
        ...state,
        list: {
          ...state.list,
          requestId: action.requestId,
          refreshing: ready,
          status: ready ? 'ready' : 'loading',
          message: ready ? state.list.message : '',
        },
      };
    }

    case 'list:ok':
      if (action.requestId !== state.list.requestId) return state;
      return {
        ...state,
        list: {
          status: 'ready',
          refreshing: false,
          requestId: action.requestId,
          items: action.items,
          dropped: action.dropped,
          message: '',
        },
      };

    case 'list:fail':
      if (action.requestId !== state.list.requestId) return state;
      // A failed or refused read never keeps rows alive.
      return {
        ...state,
        list: { status: 'error', refreshing: false, requestId: action.requestId, items: [], dropped: 0, message: action.message },
      };

    case 'list:unsupported':
      if (action.requestId !== state.list.requestId) return state;
      return {
        ...state,
        list: { status: 'unsupported', refreshing: false, requestId: action.requestId, items: [], dropped: 0, message: '' },
      };

    case 'detail:open':
      return {
        ...state,
        view: 'detail',
        detail: {
          status: 'loading',
          refreshing: false,
          requestId: action.requestId,
          itemId: action.itemId,
          data: undefined,
          dropped: 0,
          message: '',
        },
        // Opening another task drops the thread it had, and any answer still in flight.
        thread: clearedThread(action.requestId),
      };

    case 'detail:refresh': {
      // A pending read is never superseded by a background refresh.
      if (state.detail.status !== 'ready' && state.detail.status !== 'error') return state;
      const ready = state.detail.status === 'ready';
      return {
        ...state,
        detail: {
          ...state.detail,
          requestId: action.requestId,
          refreshing: ready,
          status: ready ? 'ready' : 'loading',
          message: ready ? state.detail.message : '',
        },
      };
    }

    case 'detail:ok':
      if (action.requestId !== state.detail.requestId) return state;
      // Only the task the user opened may fill the detail.
      if (action.data.item.id !== state.detail.itemId) return state;
      return {
        ...state,
        detail: { ...state.detail, status: 'ready', refreshing: false, data: action.data, dropped: action.dropped, message: '' },
      };

    case 'detail:fail':
      if (action.requestId !== state.detail.requestId) return state;
      // The task may be gone: its detail and its thread both go at once.
      return {
        ...state,
        view: state.view === 'thread' ? 'detail' : state.view,
        detail: { ...state.detail, status: 'error', refreshing: false, data: undefined, dropped: 0, message: action.message },
        thread: clearedThread(action.requestId),
      };

    case 'thread:open':
      // A thread belongs to the task whose detail is open; anything else is refused.
      if (state.detail.status === 'idle' || state.detail.itemId !== action.itemId) return state;
      return {
        ...state,
        view: 'thread',
        thread: {
          status: 'loading',
          refreshing: false,
          requestId: action.requestId,
          itemId: action.itemId,
          sessionId: action.sessionId,
          data: undefined,
          message: '',
        },
      };

    case 'thread:refresh': {
      if (state.thread.status !== 'ready' && state.thread.status !== 'error') return state;
      const ready = state.thread.status === 'ready';
      return {
        ...state,
        thread: {
          ...state.thread,
          requestId: action.requestId,
          refreshing: ready,
          status: ready ? 'ready' : 'loading',
          message: ready ? state.thread.message : '',
        },
      };
    }

    case 'thread:ok':
      if (action.requestId !== state.thread.requestId) return state;
      // Only the execution the user picked may fill the thread: never a same-named other entry.
      if (action.data.sessionId !== state.thread.sessionId) return state;
      if (state.thread.itemId !== state.detail.itemId) return state;
      return { ...state, thread: { ...state.thread, status: 'ready', refreshing: false, data: action.data, message: '' } };

    case 'thread:fail':
      if (action.requestId !== state.thread.requestId) return state;
      return {
        ...state,
        thread: { ...state.thread, status: 'error', refreshing: false, data: undefined, message: action.message },
      };

    case 'back:list':
      // Leaving the detail drops the detail and the thread at once.
      return {
        ...state,
        view: 'list',
        detail: clearedDetail(action.requestId),
        thread: clearedThread(action.requestId),
      };

    case 'back:detail':
      if (state.view !== 'thread') return state;
      return { ...state, view: 'detail', thread: clearedThread(action.requestId) };
  }
}

/** A task reference or report the shell hands to the board. */
export type BoardEntry = {
  itemId: string;
  sessionId?: string;
  version?: string;
  path?: string;
  reportId?: string;
  request: number;
};

type ReportFileReference = { reportId: string; itemId: string };

/** A request number is consumed once; the same number again is never replayed. */
export function entryIsNew(consumed: number | undefined, entry: BoardEntry | undefined): boolean {
  return !!entry && entry.request !== consumed;
}

export type EntryRefusal = 'detail-only' | 'no-session' | 'no-file' | 'ambiguous-file';

export type EntryFollowUp =
  | { kind: 'thread'; sessionId: string }
  | { kind: 'snapshot'; sourceId: string; path: string; version: string; name: string; report?: ReportFileReference }
  | { kind: 'none'; reason: EntryRefusal };

/**
 * What an entry may do once the detail answer authorized it. Only this item's own
 * executions count, and only by exact id: a same-named other entry, another session or
 * a same-named current file is never a candidate.
 */
export function entryFollowUp(entry: BoardEntry, detail: BoardDetail): EntryFollowUp {
  if (entry.reportId && entry.version) {
    const report = detail.reports?.find((item) => item.id === entry.reportId);
    const file = report?.files.find((item) =>
      item.sessionId === entry.sessionId && item.version === entry.version && item.path === entry.path,
    );
    if (!file || !report) return { kind: 'none', reason: 'no-file' };
    return {
      kind: 'snapshot',
      sourceId: file.sessionId,
      path: file.path,
      version: file.version,
      name: file.path.split('/').at(-1) || file.path,
      report: { reportId: report.id, itemId: entry.itemId },
    };
  }
  const runs = entry.sessionId
    ? detail.executions.filter((run) => run.sessionId === entry.sessionId)
    : detail.executions;
  if (entry.sessionId && runs.length === 0) return { kind: 'none', reason: 'no-session' };
  if (!entry.version) {
    if (!entry.sessionId) return { kind: 'none', reason: 'detail-only' };
    return { kind: 'thread', sessionId: runs[0]!.sessionId };
  }
  const matches: { sourceId: string; path: string; version: string; name: string }[] = [];
  for (const run of runs) {
    for (const file of executionFiles(run)) {
      if (!file.openable || file.version !== entry.version) continue;
      if (matches.some((match) => match.sourceId === run.sessionId && match.path === file.path)) continue;
      matches.push({ sourceId: run.sessionId, path: file.path, version: file.version, name: file.name });
    }
  }
  if (matches.length === 0) return { kind: 'none', reason: 'no-file' };
  if (matches.length > 1) return { kind: 'none', reason: 'ambiguous-file' };
  return { kind: 'snapshot', ...matches[0]! };
}

export function entryRefusalMessage(reason: EntryRefusal): string | undefined {
  switch (reason) {
    case 'no-session':
      return '未打开执行会话：这项任务里没有对应的执行记录。';
    case 'no-file':
      return '未展示成果快照：这项任务里没有该版本的成果。';
    case 'ambiguous-file':
      return '未展示成果快照：这个版本对应多项成果，无法确认是哪一份。';
    default:
      return undefined;
  }
}

export type EntryDeps = {
  /** Reads the detail the host re-validates for this owner; undefined when it is refused. */
  readDetail: (itemId: string) => Promise<BoardDetail | undefined>;
  /** Opens the authorized execution session inside the board. */
  openThread: (sessionId: string) => void;
  /** Opens the exact pinned snapshot inside the detail. */
  openSnapshot: (sourceId: string, path: string, version: string, name: string, report?: ReportFileReference) => void;
  /** Says why nothing was opened. */
  refuse: (message: string) => void;
  /** False once the user navigated or the owner changed. */
  alive: (token: number) => boolean;
};

/** Reads the detail first; only an authorized answer may open a session or a snapshot. */
export async function runEntryFlow(entry: BoardEntry, token: number, deps: EntryDeps): Promise<void> {
  const answer = await deps.readDetail(entry.itemId);
  // The user moved on, or the owner changed: a late answer never jumps back.
  if (!deps.alive(token)) return;
  if (!answer || answer.item.id !== entry.itemId) return;
  const followUp = entryFollowUp(entry, answer);
  if (followUp.kind === 'thread') {
    deps.openThread(followUp.sessionId);
    return;
  }
  if (followUp.kind === 'snapshot') {
    const { sourceId, path, version, name, report } = followUp;
    if (report) deps.openSnapshot(sourceId, path, version, name, report);
    else deps.openSnapshot(sourceId, path, version, name);
    return;
  }
  const message = entryRefusalMessage(followUp.reason);
  if (message) deps.refuse(message);
}
