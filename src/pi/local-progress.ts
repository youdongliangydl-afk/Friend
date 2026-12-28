import { jointFailureLabel, rejectedJointVersion } from './joint-delivery-result';
import type { Session, Snapshot, Task } from './shared';

export type ProgressRow = {
  /** Real source session id; never synthesized from a title or task id. */
  id: string;
  sessionId: string;
  taskId?: string;
  title: string;
  group: 'attention' | 'working' | 'finished';
  statusLabel: string;
  updated: number;
  relation: 'managed' | 'observed';
  owner: string;
  next: string;
  files: Task['files'];
};

type Group = ProgressRow['group'];

type Classification = {
  group: Group;
  statusLabel: string;
  next: string;
  filesEligible: boolean;
};

type ChainFile = Task['files'][number] & { path: string; runId: string };

type ResolvedRunChain = {
  current: Task['runs'][number];
  chain: Set<string>;
};

const GROUP_ORDER: Record<Group, number> = { attention: 0, working: 1, finished: 2 };
const MAX_DATE_MS = 8_640_000_000_000_000;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Main-process workspaces are already canonical absolute paths. Compare them byte-for-byte:
// no NFC/case folding, no directory-tree inheritance, no root path, and no filesystem reads.
function canonicalWorkspace(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.includes('\0')) return undefined;
  if (!value.startsWith('/') || value.endsWith('/')) return undefined;
  const segments = value.slice(1).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
  return value;
}

function isoAt(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function timestampOf(...values: unknown[]): number {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

function titleOf(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '未命名会话';
}

function roleName(session: Session): string | undefined {
  const name = session.agent?.name;
  return nonEmpty(name) ? name.trim() : undefined;
}

function resolveRunChain(task: Task): ResolvedRunChain | undefined {
  if (!Array.isArray(task.runs) || task.runs.length === 0) return undefined;

  // Every run id must be present and unique; a duplicate makes current/revision resolution ambiguous.
  const byId = new Map<string, Task['runs'][number]>();
  for (const run of task.runs) {
    if (!run || typeof run !== 'object' || !nonEmpty(run.id)) return undefined;
    if (byId.has(run.id)) return undefined;
    byId.set(run.id, run);
  }

  let current: Task['runs'][number] | undefined;
  if (task.currentRunId !== undefined) {
    // Manager facts carry the exact current run id. A malformed or unmatched value fails closed.
    if (!nonEmpty(task.currentRunId)) return undefined;
    const match = byId.get(task.currentRunId);
    if (!match || match.sessionId !== task.sessionId) return undefined;
    current = match;
  } else {
    // Legacy objects without currentRunId are accepted only when unambiguous.
    const sameSession = [...byId.values()].filter((run) => run.sessionId === task.sessionId);
    if (sameSession.length === 1) current = sameSession[0];
    else {
      const statusMatches = sameSession.filter((run) => run.status === task.status);
      if (statusMatches.length === 1) current = statusMatches[0];
    }
  }
  if (!current || current.sessionId !== task.sessionId) return undefined;

  // Follow only explicit same-session revisionOf links. Missing, cross-session or cyclic
  // links fail closed instead of returning a partial or guessed delivery chain.
  const chain = new Set<string>();
  let cursor: Task['runs'][number] | undefined = current;
  while (cursor) {
    if (chain.has(cursor.id)) return undefined;
    chain.add(cursor.id);
    const parentId = cursor.revisionOf;
    if (parentId === undefined) break;
    if (!nonEmpty(parentId)) return undefined;
    const parent = byId.get(parentId);
    if (!parent || parent.sessionId !== task.sessionId || chain.has(parent.id)) return undefined;
    cursor = parent;
  }
  return { current, chain };
}

function quotaClassification(session: Session): Classification | undefined {
  const quota = session.quota;
  if (!quota) return undefined;
  if (quota.state === 'waiting') {
    const reset = isoAt(quota.resetAt);
    return {
      group: 'working',
      statusLabel: '额度等待',
      next: reset ? `等待额度恢复（${reset}）` : '等待额度恢复',
      filesEligible: false,
    };
  }
  if (quota.state === 'confirm') {
    return { group: 'attention', statusLabel: '待确认继续', next: '请确认是否继续', filesEligible: false };
  }
  if (quota.state === 'blocked') {
    return { group: 'attention', statusLabel: '自动继续已暂停', next: '请在原会话处理额度状态', filesEligible: false };
  }
  return { group: 'attention', statusLabel: '额度受限', next: '请在原会话查看额度状态', filesEligible: false };
}

function pendingClassification(task: Task): Classification | undefined {
  const pending = Array.isArray(task.pending) ? task.pending : [];
  if (!pending.length) return undefined;
  if (pending.some((item) => item?.kind === 'question')) {
    return { group: 'attention', statusLabel: '待回答', next: '请回答待确认问题', filesEligible: false };
  }
  if (pending.some((item) => item?.kind === 'approval')) {
    return { group: 'attention', statusLabel: '待批准', next: '请确认待批准操作', filesEligible: false };
  }
  return { group: 'attention', statusLabel: '待确认', next: '请处理待确认请求', filesEligible: false };
}

function classifyManaged(task: Task, session: Session): Classification {
  const pending = pendingClassification(task);
  if (pending) return pending;

  const quota = quotaClassification(session);
  if (quota) return quota;

  if (task.needsVerification === true) {
    return {
      group: 'attention',
      statusLabel: '待核对',
      next: '请先核对原会话中的待核实消息或外部操作回执',
      filesEligible: false,
    };
  }
  if (task.reviewInterrupted === true) {
    return {
      group: 'attention',
      statusLabel: '核验中断',
      next: '已有交付保留，可恢复助理核验',
      filesEligible: false,
    };
  }

  if ((task.status === 'failed' || (task.status === 'done' && session.status === 'idle' && !session.error)) &&
      rejectedJointVersion(task.deliveryProgress)) return {
    group: 'attention', statusLabel: jointFailureLabel, next: '查看本版未通过的原因', filesEligible: false,
  };
  switch (task.status) {
    case 'running':
      if (session.status === 'failed') {
        return { group: 'attention', statusLabel: '执行失败', next: '核对失败原因后重试', filesEligible: false };
      }
      if (session.status === 'interrupted') {
        return { group: 'attention', statusLabel: '执行中断', next: '核对已有进度后决定是否继续', filesEligible: false };
      }
      if (session.status === 'waiting') {
        return { group: 'attention', statusLabel: '等待确认', next: '请处理原会话中的待确认请求', filesEligible: false };
      }
      if (session.status === 'starting') {
        return { group: 'working', statusLabel: '正在启动', next: '等待本轮开始', filesEligible: false };
      }
      return { group: 'working', statusLabel: '执行中', next: '等待本轮执行结束', filesEligible: false };

    case 'waiting':
      if (session.status === 'failed') {
        return { group: 'attention', statusLabel: '执行失败', next: '核对失败原因后重试', filesEligible: false };
      }
      if (session.status === 'interrupted') {
        return { group: 'attention', statusLabel: '执行中断', next: '核对已有进度后决定是否继续', filesEligible: false };
      }
      return { group: 'attention', statusLabel: '待你处理', next: '请处理原会话中的待确认请求', filesEligible: false };

    case 'review':
      if (session.status === 'interrupted') {
        return { group: 'attention', statusLabel: '核验中断', next: '已有交付保留，可恢复助理核验', filesEligible: false };
      }
      if (session.status === 'failed') {
        return { group: 'attention', statusLabel: '执行失败', next: '核对失败原因后重试', filesEligible: false };
      }
      return { group: 'working', statusLabel: '待核验', next: '等待助理核验本次交付', filesEligible: false };

    case 'scheduled':
      if (task.dependencyState === 'waiting')
        return { group:'working', statusLabel:'等待前置成果', next:'前置版本通过验收后自动开始',filesEligible:false };
      if (task.paused === true) {
        const planned = isoAt(task.next);
        return {
          group: 'attention',
          statusLabel: '计划已暂停',
          next: planned ? `已暂停；原计划 ${planned}` : '恢复后继续',
          filesEligible: false,
        };
      }
      return {
        group: 'working',
        statusLabel: '待计划执行',
        next: isoAt(task.next) ?? '等待计划执行',
        filesEligible: false,
      };

    case 'paused': {
      const planned = isoAt(task.next);
      return {
        group: 'attention',
        statusLabel: '已暂停',
        next: planned ? `已暂停；原计划 ${planned}` : '恢复后继续',
        filesEligible: false,
      };
    }

    case 'missed':
      return { group: 'attention', statusLabel: '错过执行', next: '可手动补跑', filesEligible: false };

    case 'failed':
      return {
        group: 'attention',
        statusLabel: '执行失败',
        next: '核对已有进度后重试',
        filesEligible: session.status === 'idle' || session.status === 'failed',
      };

    case 'stopped':
      if (session.status === 'interrupted') {
        return { group: 'attention', statusLabel: '已中断', next: '核对已有进度后决定是否继续', filesEligible: false };
      }
      return {
        group: 'attention',
        statusLabel: '已停止',
        next: '核对已有进度后重试',
        filesEligible: session.status === 'idle',
      };

    case 'done':
      if (session.status === 'starting' || session.status === 'running' || session.status === 'waiting') {
        return {
          group: 'working',
          statusLabel: session.status === 'waiting' ? '等待确认' : '执行中',
          next: '等待当前执行结束',
          filesEligible: false,
        };
      }
      if (session.status === 'failed') {
        return { group: 'attention', statusLabel: '执行失败', next: '核对失败原因后重试', filesEligible: false };
      }
      if (session.status === 'interrupted') {
        return { group: 'attention', statusLabel: '执行中断', next: '核对已有进度后决定是否继续', filesEligible: false };
      }
      if (session.status !== 'idle' || (typeof session.error === 'string' && session.error.trim())) {
        return { group: 'attention', statusLabel: '状态待核对', next: '请在原会话核对错误信息', filesEligible: false };
      }
      if (task.deliveryScoped && !task.deliveryProgress?.verified) return {
        group: 'working', statusLabel: '待联合核验', next: '等待同一版交付完成核验', filesEligible: false,
      };
      return { group: 'finished', statusLabel: '已完成', next: '', filesEligible: true };

    default:
      return { group: 'attention', statusLabel: '状态未知', next: '请在原会话核对状态', filesEligible: false };
  }
}

function classifyObserved(session: Session): Classification | undefined {
  const quota = quotaClassification(session);
  if (quota) return quota;

  const goal = session.goal;
  if (goal) {
    switch (goal.status) {
      case 'completed':
        if (session.status === 'idle' && !(typeof session.error === 'string' && session.error.trim())) {
          return { group: 'finished', statusLabel: '目标已完成', next: '', filesEligible: false };
        }
        if (session.status === 'starting' || session.status === 'running') {
          return { group: 'working', statusLabel: '进行中', next: '', filesEligible: false };
        }
        if (session.status === 'waiting') {
          return { group: 'attention', statusLabel: '等待确认', next: '请处理原会话中的待确认请求', filesEligible: false };
        }
        if (session.status === 'interrupted') {
          return { group: 'attention', statusLabel: '已中断', next: '核对后决定是否继续', filesEligible: false };
        }
        if (session.status === 'failed') {
          return { group: 'attention', statusLabel: '执行失败', next: '核对后重试或继续', filesEligible: false };
        }
        break;

      case 'paused':
        return { group: 'attention', statusLabel: '目标已暂停', next: '继续目标后执行', filesEligible: false };

      case 'blocked':
        return { group: 'attention', statusLabel: '目标受阻', next: '请在原会话处理阻塞', filesEligible: false };

      case 'active':
        if (session.status === 'idle') {
          return { group: 'working', statusLabel: '目标待继续', next: '等待目标继续推进', filesEligible: false };
        }
        if (session.status === 'starting') {
          return { group: 'working', statusLabel: '正在启动', next: '', filesEligible: false };
        }
        if (session.status === 'running') {
          return { group: 'working', statusLabel: '目标执行中', next: '', filesEligible: false };
        }
        if (session.status === 'waiting') {
          return { group: 'attention', statusLabel: '等待确认', next: '请处理原会话中的待确认请求', filesEligible: false };
        }
        if (session.status === 'interrupted') {
          return { group: 'attention', statusLabel: '目标已中断', next: '核对后决定是否继续', filesEligible: false };
        }
        if (session.status === 'failed') {
          return { group: 'attention', statusLabel: '执行失败', next: '核对后重试或继续', filesEligible: false };
        }
        return { group: 'attention', statusLabel: '目标状态未知', next: '请在原会话核对状态', filesEligible: false };

      default:
        return { group: 'attention', statusLabel: '目标状态未知', next: '请在原会话核对状态', filesEligible: false };
    }
  }

  switch (session.status) {
    case 'starting':
      return { group: 'working', statusLabel: '正在启动', next: '', filesEligible: false };
    case 'running':
      return { group: 'working', statusLabel: '进行中', next: '', filesEligible: false };
    case 'waiting':
      return { group: 'attention', statusLabel: '等待确认', next: '请处理原会话中的待确认请求', filesEligible: false };
    case 'interrupted':
      return { group: 'attention', statusLabel: '已中断', next: '核对后决定是否继续', filesEligible: false };
    case 'failed':
      return { group: 'attention', statusLabel: '执行失败', next: '核对后重试或继续', filesEligible: false };
    case 'idle':
      if (typeof session.error === 'string' && session.error.trim()) {
        return { group: 'attention', statusLabel: '状态待核对', next: '请在原会话核对错误信息', filesEligible: false };
      }
      // Idle without a recorded reply is not work in progress and is omitted from counts.
      if (!nonEmpty(session.lastReplyId)) return undefined;
      // A recorded reply proves a past turn, never a completed delivery for this view.
      return {
        group: 'finished',
        statusLabel: '本轮已结束，空闲不代表已交付',
        next: '',
        filesEligible: false,
      };
    default:
      return { group: 'attention', statusLabel: '状态未知', next: '请在原会话核对状态', filesEligible: false };
  }
}

function filesForTerminalRun(task: Task): Task['files'] {
  if (!Array.isArray(task.files) || task.files.length === 0) return [];
  const resolved = resolveRunChain(task);
  if (!resolved) return [];
  const { current, chain } = resolved;
  if (current.status !== task.status) return [];

  const byPath = new Map<string, ChainFile[]>();
  for (const file of task.files) {
    if (!file || typeof file !== 'object') continue;
    if (!nonEmpty(file.path)) continue;
    if (file.sessionId !== task.sessionId) continue;
    if (!nonEmpty(file.runId) || !chain.has(file.runId)) continue;
    if (typeof file.at !== 'number' || !Number.isFinite(file.at)) continue;
    const list = byPath.get(file.path) ?? [];
    list.push(file as ChainFile);
    byPath.set(file.path, list);
  }

  const latestPerPath: Array<{ file: ChainFile; version: string }> = [];
  for (const list of byPath.values()) {
    const newestAt = Math.max(...list.map((file) => file.at));
    const latest = list.filter((file) => file.at === newestAt);
    const versions = new Set(latest.map((file) => (nonEmpty(file.version) ? file.version : '')));
    // Same-time different versions (or a missing version) is ambiguous; never fall back.
    if (versions.size !== 1) continue;
    const [version] = [...versions];
    if (!version) continue;
    // The truly newest version must carry an available snapshot; do not silently pick an older one.
    if (latest.some((file) => file.snapshotAvailable !== true)) continue;
    latestPerPath.push({ file: latest[0], version });
  }

  const pathsByVersion = new Map<string, Set<string>>();
  for (const item of latestPerPath) {
    const paths = pathsByVersion.get(item.version) ?? new Set<string>();
    paths.add(item.file.path);
    pathsByVersion.set(item.version, paths);
  }

  return latestPerPath
    .filter((item) => pathsByVersion.get(item.version)?.size === 1)
    .sort((left, right) => right.file.at - left.file.at || left.file.path.localeCompare(right.file.path))
    .map((item) => ({ ...item.file }));
}

export function buildLocalProgress(
  snapshot: Pick<Snapshot, 'tasks' | 'sessions'>,
  policy: { projects: readonly string[]; excluded: readonly string[] },
): ProgressRow[] {
  const rawSessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const rawTasks = snapshot && Array.isArray(snapshot.tasks) ? snapshot.tasks : [];

  const authorizedWorkspaces = new Set<string>();
  for (const project of Array.isArray(policy?.projects) ? policy.projects : []) {
    const workspace = canonicalWorkspace(project);
    if (workspace) authorizedWorkspaces.add(workspace);
  }
  // `excluded` is a session-id exclusion list, never a directory tree.
  const excludedSessions = new Set<string>();
  for (const excluded of Array.isArray(policy?.excluded) ? policy.excluded : []) {
    if (nonEmpty(excluded)) excludedSessions.add(excluded);
  }

  // Deduplicate source records by their real ids. Prefer the live/non-archived and newest copy.
  const sessions = new Map<string, Session>();
  for (const session of rawSessions) {
    if (!session || !nonEmpty(session.id)) continue;
    const previous = sessions.get(session.id);
    const score = (item: Session) =>
      (item.archived ? 0 : 1_000_000_000_000_000) + timestampOf(item.updated);
    if (!previous || score(session) >= score(previous)) sessions.set(session.id, session);
  }

  const tasksById = new Map<string, Task>();
  for (const task of rawTasks) {
    if (!task || !nonEmpty(task.id)) continue;
    const previous = tasksById.get(task.id);
    if (!previous || timestampOf(task.updated) >= timestampOf(previous.updated)) tasksById.set(task.id, task);
  }
  const tasks = [...tasksById.values()];

  const tasksBySession = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!nonEmpty(task.sessionId)) continue;
    const list = tasksBySession.get(task.sessionId) ?? [];
    list.push(task);
    tasksBySession.set(task.sessionId, list);
  }

  // A non-cancelled task (or any of its runs) means the session is still task-owned,
  // never an independent ordinary chat.
  const activelyLinkedSessions = new Set<string>();
  for (const task of tasks) {
    if (task.status === 'cancelled') continue;
    if (nonEmpty(task.sessionId)) activelyLinkedSessions.add(task.sessionId);
    if (Array.isArray(task.runs)) {
      for (const run of task.runs) {
        if (run && nonEmpty(run.sessionId)) activelyLinkedSessions.add(run.sessionId);
      }
    }
  }

  const rows: ProgressRow[] = [];

  for (const session of sessions.values()) {
    if (excludedSessions.has(session.id)) continue;
    if (session.archived) continue;
    // Only a host-checked, explicitly adopted fork can be a managed row.
    // It can never become an observed chat through the ordinary project grant.
    if (session.isChild || session.delegationRoot || (session.parentId &&
        (!session.taskId || !tasksById.get(session.taskId)?.handoff?.branch || session.managed !== true))) continue;

    const workspace = canonicalWorkspace(session.workspace);
    if (!workspace) continue;

    const boundTask = session.taskId ? tasksById.get(session.taskId) : undefined;
    if (session.privateAssignmentHistory || (session.detachedAssignment && !boundTask) ||
      boundTask?.projectParticipation?.withdrawn ||
      (boundTask?.projectParticipation && (boundTask.takeover || session.takeover))) continue;
    const taskWorkspace = boundTask ? canonicalWorkspace(boundTask.workspace) : undefined;
    const pairValid =
      !!boundTask &&
      boundTask.id === session.taskId &&
      boundTask.sessionId === session.id &&
      taskWorkspace === workspace;

    // Managed: the durable task and session must point at each other, stay in the same
    // workspace, and neither side may have been taken over or cancelled.
    if (
      pairValid &&
      boundTask &&
      session.kind === 'task' &&
      !session.takeover &&
      !boundTask.takeover &&
      boundTask.status !== 'cancelled' &&
      session.managed !== false
    ) {
      const classification = classifyManaged(boundTask, session);
      rows.push({
        id: session.id,
        sessionId: session.id,
        taskId: boundTask.id,
        title: titleOf(boundTask.title, session.title),
        group: classification.group,
        statusLabel: classification.statusLabel,
        updated: timestampOf(boundTask.updated, session.updated),
        relation: 'managed',
        owner: roleName(session) ?? '助理托管',
        next: classification.next,
        files: classification.filesEligible ? filesForTerminalRun(boundTask) : [],
      });
      continue;
    }

    // Cancelled or taken-over tasks leave managed scope. They may appear only inside
    // the same explicitly authorized, non-temporary, non-excluded observed scope.
    const observableWorkspace =
      authorizedWorkspaces.has(workspace) && session.temporary !== true && session.workspace !== '__forest-temporary__';
    if (observableWorkspace && !session.parentId) {
      let cancelledTask: Task | undefined;
      if (pairValid && boundTask && boundTask.status === 'cancelled' && session.taskId === boundTask.id) {
        cancelledTask = boundTask;
      } else if (
        session.kind === 'chat' &&
        !session.taskId &&
        !session.managed &&
        !session.takeover
      ) {
        cancelledTask = (tasksBySession.get(session.id) ?? [])
          .filter((task) => task.status === 'cancelled' && canonicalWorkspace(task.workspace) === workspace)
          .sort((left, right) => timestampOf(right.updated) - timestampOf(left.updated))[0];
      }
      if (cancelledTask) {
        rows.push({
          id: session.id,
          sessionId: session.id,
          taskId: cancelledTask.id,
          title: titleOf(cancelledTask.title, session.title),
          group: 'finished',
          statusLabel: '已取消',
          updated: timestampOf(cancelledTask.updated, session.updated),
          relation: 'observed',
          owner: roleName(session) ?? '个人助理',
          next: '',
          files: [],
        });
        continue;
      }

      let takeoverTask: Task | undefined;
      if (pairValid && boundTask && boundTask.status !== 'cancelled' && (boundTask.takeover || session.takeover)) {
        takeoverTask = boundTask;
      }
      if (takeoverTask) {
        rows.push({
          id: session.id,
          sessionId: session.id,
          taskId: takeoverTask.id,
          title: titleOf(takeoverTask.title, session.title),
          group: 'attention',
          statusLabel: '你已接管',
          updated: timestampOf(takeoverTask.updated, session.updated),
          relation: 'observed',
          owner: '你',
          next: '请在原会话继续处理',
          files: [],
        });
        continue;
      }
    }

    // Ordinary read-only project session: independent, non-temporary, exact authorized path.
    const independent =
      session.kind === 'chat' &&
      !session.taskId &&
      !session.managed &&
      !session.takeover &&
      session.temporary !== true &&
      session.workspace !== '__forest-temporary__';
    if (!independent || !authorizedWorkspaces.has(workspace) || activelyLinkedSessions.has(session.id)) continue;

    const classification = classifyObserved(session);
    if (!classification) continue;
    rows.push({
      id: session.id,
      sessionId: session.id,
      title: titleOf(session.title),
      group: classification.group,
      statusLabel: classification.statusLabel,
      updated: timestampOf(session.updated),
      relation: 'observed',
      owner: roleName(session) ?? '通用助理／未指定',
      next: classification.next,
      files: [],
    });
  }

  return rows.sort(
    (left, right) =>
      GROUP_ORDER[left.group] - GROUP_ORDER[right.group] ||
      right.updated - left.updated ||
      left.id.localeCompare(right.id),
  );
}
