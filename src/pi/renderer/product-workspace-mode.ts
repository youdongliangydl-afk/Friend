import { isSideChat } from '../side-chat';
import type { Session, Snapshot, View } from '../shared';

/**
 * Product modes are a shell-level switch, never a session execution mode.
 * Work shows ordinary sessions and the approved root executions reported by
 * the host. Personal owns the single assistant and its task board.
 */
export type ProductMode = 'work' | 'personal';
export type PersonalPage = 'chat' | 'board';

export const productModeKey = 'friend-pi-product-mode';

export const modeLabels: Record<ProductMode, string> = {
  work: 'Work Agent',
  personal: 'Personal Agent',
};

export const personalEntryLabels: Record<PersonalPage, string> = {
  chat: '主对话',
  board: '任务面板',
};

export interface SavedProductMode {
  mode?: ProductMode;
  page?: PersonalPage;
  workSession?: string;
}

export function parseSavedProductMode(value: unknown): SavedProductMode {
  const saved: SavedProductMode = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return saved;
  const record = value as Record<string, unknown>;
  if (record.mode === 'work' || record.mode === 'personal') saved.mode = record.mode;
  if (record.page === 'chat' || record.page === 'board') saved.page = record.page;
  if (typeof record.workSession === 'string' && record.workSession) saved.workSession = record.workSession;
  return saved;
}

/**
 * A root session the user took back from the assistant still belongs to the
 * user's Work list, even though it keeps its task link. Only the explicit
 * hand-back action leaves it, never a progress line or a count.
 */
export function isUserOwnedTakeover(session: Session): boolean {
  return !!session.takeover && !!session.taskId && !session.isChild &&
    (!session.parentId || session.reclaimedFork === true);
}

/** Assistant-owned work never belongs to the Work list, unless the user took it back. */
export function isAssistantOwnedSession(session: Session): boolean {
  if (session.privateAssignmentHistory) return true;
  if (isUserOwnedTakeover(session)) return false;
  return session.kind !== 'chat' || !!session.taskId || !!session.managed || !!session.delegationRoot;
}

function hideDescendants(sessions: Session[], hidden: Set<string>) {
  const children = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.parentId) continue;
    const siblings = children.get(session.parentId) ?? [];
    siblings.push(session.id);
    children.set(session.parentId, siblings);
  }
  for (const id of hidden) {
    for (const child of children.get(id) ?? []) hidden.add(child);
  }
}

export function workHiddenSessionIds(sessions: Session[], executionIds: ReadonlySet<string> = new Set()): Set<string> {
  const hidden = new Set(sessions
    .filter((session) => session.privateAssignmentHistory || session.projectDiagnosis ||
      (isAssistantOwnedSession(session) && !executionIds.has(session.id)))
    .map((session) => session.id));
  const assignmentParents = new Set(sessions
    .filter((session) => session.taskId || session.detachedAssignment)
    .map((session) => session.id));
  // Forks, rewinds and delegated children inherit their owner's isolation even
  // when the actual project execution root has been opened in Work.
  for (const session of sessions) {
    if (session.parentId && (executionIds.has(session.parentId) ||
      (session.isChild && assignmentParents.has(session.parentId)))) hidden.add(session.id);
  }
  hideDescendants(sessions, hidden);
  return hidden;
}

/**
 * The eligible root sessions keep their original IDs. Global Personal work
 * and its summaries are removed from the Work projection.
 */
export function scopeSnapshot(source: Snapshot | undefined, mode: ProductMode): Snapshot | undefined {
  if (!source) return source;
  if (mode === 'personal') {
    const hidden = source.tasks.filter((task) => task.projectParticipation &&
      (task.projectParticipation.withdrawn || task.projectParticipation.ownerId !== source.assistantId || task.takeover));
    if (!hidden.length && !source.continuity?.length && !source.personalRevisions?.length) return source;
    const blocked = new Set(source.unavailableMatterIds);
    const visible = new Set(source.tasks.map(t => t.matterId));
    for (const matter of source.matters ?? []) visible.add(matter.id);
    for (const task of hidden) blocked.add(task.matterId);
    const allowed = ({matterId}: {matterId: string}) => !!source.assistantId &&
      visible.has(matterId) && !blocked.has(matterId);
    const continuity = source.continuity?.filter(allowed);
    const personalRevisions = source.personalRevisions?.filter(allowed);
    if (!hidden.length) return { ...source, continuity, personalRevisions };
    const taskIds = new Set(hidden.map((task) => task.id));
    const matterIds = new Set(hidden.map((task) => task.matterId));
    const sessionIds = new Set(hidden.flatMap((task) => [task.sessionId, ...task.runs.map((run) => run.sessionId)]));
    hideDescendants(source.sessions, sessionIds);
    return {
      ...source,
      continuity,
      personalRevisions,
      tasks: source.tasks.filter((task) => !taskIds.has(task.id)),
      matters: source.matters?.filter((matter) => !matterIds.has(matter.id)),
      sessions: source.sessions.filter((session) => !sessionIds.has(session.id)),
      terminalTasks: source.terminalTasks?.filter((task) => !sessionIds.has(task.sessionId)),
      doroBrief: source.doroBrief?.tasks.some((task) => taskIds.has(task.id)) ? undefined : source.doroBrief,
    };
  }
  const links = new Map(source.workExecutions?.filter((link) => link.ownerId === source.assistantId)
    .map((link) => [link.sessionId, link]));
  const executionIds = new Set(source.sessions.filter((session) => {
    const link = links.get(session.id);
    return link && session.kind === 'task' && session.taskId === link.taskId &&
      !session.privateAssignmentHistory && !session.projectDiagnosis &&
      !session.takeover && !session.archived && !session.temporary && !session.isChild &&
      !session.parentId && !session.delegationRoot;
  }).map((session) => session.id));
  const hidden = workHiddenSessionIds(source.sessions, executionIds);
  const sessions = source.sessions.filter((session) => !hidden.has(session.id));
  const visible = new Set(sessions.map((session) => session.id));
  const terminalTasks = source.terminalTasks?.filter((task) => visible.has(task.sessionId));
  const chatSchedules = source.chatSchedules?.filter((rule) => visible.has(rule.sessionId));
  const untouched =
    sessions.length === source.sessions.length &&
    !source.assistantId &&
    !source.continuity &&
    !source.personalRevisions &&
    !source.freefallSession &&
    !source.computerPaused &&
    !source.freefallActivity &&
    !source.doroBrief &&
    !source.workExecutions?.length &&
    !source.tasks.length &&
    !source.matters?.length &&
    (terminalTasks?.length ?? 0) === (source.terminalTasks?.length ?? 0) &&
    (chatSchedules?.length ?? 0) === (source.chatSchedules?.length ?? 0);
  if (untouched) return source;
  return {
    ...source,
    assistantId: undefined,
    continuity: undefined,
    personalRevisions: undefined,
    freefallSession: undefined,
    computerPaused: undefined,
    freefallActivity: undefined,
    doroBrief: undefined,
    tasks: [],
    matters: [],
    sessions,
    workExecutions: source.workExecutions?.filter((link) => executionIds.has(link.sessionId)),
    terminalTasks,
    chatSchedules,
  };
}

/**
 * The product shell never uses a legacy participation token to show an
 * editable assignment. Work reads those through the authorized project bridge.
 * Personal only navigates the assistant itself. Preserve the task facts for
 * its matter summaries and version-bound reports.
 */
export function scopeProductSnapshot(source: Snapshot | undefined, mode: ProductMode): Snapshot | undefined {
  if (!source) return;
  if (mode === 'work') {
    const ordinary = scopeSnapshot(source.workExecutions?.length
      ? { ...source, workExecutions: undefined } : source, 'work')!;
    // A stale or partially migrated row may have lost its managed flag.
    // A recorded assignment remains read-only unless the root was taken back.
    const assigned = new Set(source.workExecutions?.map((link) => link.sessionId));
    for (const task of source.tasks) {
      assigned.add(task.sessionId);
      for (const run of task.runs ?? []) assigned.add(run.sessionId);
    }
    const hidden = new Set(ordinary.sessions.filter((s) =>
      assigned.has(s.id) && !isUserOwnedTakeover(s) && !s.detachedAssignment).map((s) => s.id));
    if (!hidden.size) return ordinary;
    hideDescendants(ordinary.sessions, hidden);
    return {
      ...ordinary,
      sessions: ordinary.sessions.filter((s) => !hidden.has(s.id)),
      terminalTasks: ordinary.terminalTasks?.filter((t) => !hidden.has(t.sessionId)),
      chatSchedules: ordinary.chatSchedules?.filter((s) => !hidden.has(s.sessionId)),
    };
  }
  const scoped = scopeSnapshot(source, 'personal')!;
  const sessions = scoped.sessions.filter((s) =>
    s.kind === 'assistant' && s.id === scoped.assistantId && !s.privateAssignmentHistory &&
    !s.archived && !s.isChild && !s.parentId);
  if (sessions.length !== 1) {
    return { ...scoped, assistantId: undefined, doroBrief: undefined, workExecutions: undefined, continuity: undefined,
      personalRevisions: undefined,
      freefallSession: undefined, computerPaused: undefined, freefallActivity: undefined, sessions: [], tasks: [], matters: [], terminalTasks: [], chatSchedules: [] };
  }
  const privateIds = new Set(scoped.sessions.filter((s) => s.privateAssignmentHistory || s.projectDiagnosis)
    .map((s) => s.id));
  const tasks = scoped.tasks.filter((task) => !task.takeover && !privateIds.has(task.sessionId));
  const blocked = new Set(scoped.tasks.filter((t) => t.takeover || privateIds.has(t.sessionId))
    .map((t) => t.matterId));
  const continuity = scoped.continuity?.filter(plan => !blocked.has(plan.matterId));
  const personalRevisions = scoped.personalRevisions?.filter(change => !blocked.has(change.matterId));
  for (const task of tasks) blocked.delete(task.matterId);
  return {
    ...scoped,
    continuity,
    sessions,
    tasks,
    personalRevisions,
    matters: scoped.matters?.filter((matter) => !blocked.has(matter.id)),
    workExecutions: undefined,
    terminalTasks: [],
    chatSchedules: [],
  };
}

/** Work can read the original conversation; private team details stay with the assignment. */
export function scopeWorkView(view: View | undefined): View | undefined {
  return view?.teamTasks?.length && (view.session.taskId || view.session.detachedAssignment)
    ? { ...view, teamTasks: undefined }
    : view;
}

/**
 * The assistant welcome and today entries that only ask for a progress summary.
 * In Personal they open the standalone board instead of filling a draft, so a
 * click never sends a message and never reopens the old right-column desk.
 */
export const taskProgressEntryMarker = '汇总当前任务的进展';

export function isTaskProgressEntry(text: string): boolean {
  return text.includes(taskProgressEntryMarker);
}

export function resolveInitialMode(input: {
  saved?: ProductMode;
  startupView?: string;
  hasPreviousWork?: boolean;
  assistantEnabled: boolean;
}): ProductMode {
  if (!input.assistantEnabled) return 'work';
  if (input.saved) return input.saved;
  if (input.startupView === 'assistant') return 'personal';
  if (input.startupView || input.hasPreviousWork) return 'work';
  return 'personal';
}

/**
 * A known session of the other mode is never selected, so expanding a board
 * thread or following a stale link cannot move the shell across modes. Unknown
 * ids are freshly created sessions the snapshot has not reported yet.
 */
export function selectionAllowed(input: {
  mode: ProductMode;
  id: string;
  known: boolean;
  workIds: Set<string>;
  assistantId?: string;
}): boolean {
  if (!input.known) return true;
  return input.mode === 'work' ? input.workIds.has(input.id) : input.id === input.assistantId;
}

export function resolveWorkSession(
  sessions: Session[],
  candidates: { requested?: string; last?: string },
): string | undefined {
  sessions = sessions.filter(s => !isSideChat(s));
  const visible = new Set(enterableWorkSessions(sessions).map((session) => session.id));
  for (const id of [candidates.requested, candidates.last]) if (id && visible.has(id)) return id;
  return (
    sessions.find((session) => !session.archived && session.kind === 'chat')?.id ??
    sessions.find((session) => !session.archived && isUserOwnedTakeover(session))?.id ??
    sessions.find((session) => !session.archived)?.id
  );
}

/** Work can only enter a session that is not archived. */
export function enterableWorkSessions(sessions: Session[]): Session[] {
  return sessions.filter((session) => !session.archived);
}

/**
 * One navigation into the standalone board. A definite sessionId opens that
 * execution session, and the board falls back to its list when the item is
 * unknown, so an entry never opens an unrelated session.
 */
export interface BoardEntry {
  itemId: string;
  sessionId?: string;
  version?: string;
  request: number;
}

/**
 * Request numbers come from a monotonic counter the shell keeps, never from the
 * last entry: a new press is always new, even after a plain open cleared it.
 */
export function nextBoardRequest(previous: number | undefined): number {
  return (previous ?? 0) + 1;
}

/** The host keys a task by its matter when it has one, so the board item id follows. */
export function boardItemId(task: { id: string; matterId?: string }): string {
  return task.matterId || task.id;
}

/**
 * The panel remounts on a new owner or a new epoch, so it always starts from its
 * list. Passing an undefined entry alone would leave a mounted detail untouched.
 */
export function boardMountKey(ownerId: string | undefined, epoch: number): string {
  return (ownerId ?? '') + ':' + epoch;
}
