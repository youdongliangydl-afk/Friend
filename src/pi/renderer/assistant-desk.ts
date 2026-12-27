import type { MatterRecord, Message, Session, Task } from '../shared';
import {
  deliveryDifferences,
  runDeliveryFiles,
  type DeliveryDifference,
  type DeliverySource,
} from '../delivery';
import { unacceptedSteps } from '../joint-delivery-result';
import { personalDeliveryPresentation, type PersonalDeliveryPresentation } from './personal-delivery-report';

export type TaskFile = Task['files'][number];
export function draftDelivery(taskId: string, file: TaskFile) {
  return 'delivery:' + JSON.stringify([taskId, file.sessionId, file.version, file.path]);
}
export function resolveDraftDelivery(key: string | undefined, tasks: Task[]) {
  if (!key?.startsWith('delivery:')) return;
  try {
    const [id, sessionId, version, path] = JSON.parse(key.slice('delivery:'.length));
    const task = tasks.find((t) => t.id === id);
    const file = task?.files.find(
      (f) => f.sessionId === sessionId && f.path === path && f.version === version,
    );
    if (task && file?.version && file.snapshotAvailable !== false)
      return {
        taskId: task.id,
        file: { sessionId: file.sessionId, path: file.path, version: file.version },
        title: task.title + ' · ' + (file.path.split('/').at(-1) ?? file.path),
      };
  } catch {
    /* Never replace a damaged draft reference with today's file. */
  }
}
export type TaskRun = Task['runs'][number];
export interface TaskFileRef {
  taskId: string;
  sessionId: string;
  path: string;
  version?: string;
  at?: number;
}

export interface ReceiptCard {
  verification?: import('../personal-verification-contract').PersonalVerification;
  deliveryVersion?: number;
  task: Task;
  files: TaskFile[];
  status: Task['status'];
  runId?: string;
  differences?: DeliveryDifference[];
  readSources?: DeliverySource[];
  presentation?: PersonalDeliveryPresentation;
}

// Attach a version to the answer following its review, never to a later status poll.
// The identity in the manager receipt and the committed local index must agree.
export function reportCards(messages: Message[], tasks: Task[]) {
  const cards = new Map<string, ReceiptCard[]>();
  const pending = new Map<string, ReceiptCard>();
  const seen = new Set<string>();
  const index = new Map(tasks.map((t) => [t.id, t]));
  for (const m of messages) {
    if (m.role === 'assistant' && m.personalDelivery?.id === m.id) {
      const report = m.personalDelivery;
      // The conversation view can arrive before a snapshot that removes access to a task.
      // A partially visible report must not expose the other execution's stored text or sources.
      if ([...report.items,...(report.unstarted ?? [])].some((receipt) => {
        const task = index.get(receipt.taskId);
        return !task || task.sessionId !== receipt.sessionId ||
          (task.projectParticipation && (task.projectParticipation.withdrawn || task.takeover));
      })) continue;
      const items: ReceiptCard[] = [];
      const blocked = unacceptedSteps(report);
      for (const receipt of report.items) {
        const task = index.get(receipt.taskId);
        const status = receipt.status ?? 'done';
        if (
          !task || task.matterId !== receipt.matterId || task.sessionId !== receipt.sessionId ||
          !task.runs.some((run) =>
            run.id === receipt.runId && run.status === status && run.sessionId === receipt.sessionId &&
            run.delegationId === report.delegationId,
          )
        )
          continue;
        const files = receipt.files.flatMap((file) => {
          const matched = file.version && task.files.find((local) =>
            local.path === file.path && local.version === file.version && local.sessionId === file.sessionId &&
            local.runId === file.runId && local.at === file.at,
          );
          if (!matched) return [];
          return [matched.snapshotAvailable === false ? { ...file, snapshotAvailable: false } : file];
        });
        items.push({
          task: { ...task, title: receipt.title },
          runId: receipt.runId,
          ...(receipt.delivery && {deliveryVersion:receipt.delivery.version}),
          status: blocked.has(receipt) ? 'failed' : status,
          files,
          readSources: receipt.readSources,
        });
      }
      const presentation = personalDeliveryPresentation(report, items);
      if (report.verification && !presentation) {
        if (items.length !== report.items.length) continue;
        const missing = items.some((card, index) => card.files.length !== report.items[index].files.length ||
          card.files.some(f => !f.snapshotAvailable));
        const verification = missing && report.verification.state === 'verified'
          ? { ...report.verification, state: 'incomplete' as const,
            limitations: ['部分文件缺少可查看的本版快照。', ...report.verification.limitations] }
          : report.verification;
        for (const item of items) item.verification = verification;
      }
      cards.set(m.id, presentation ? items.map((item) => ({ ...item, presentation })) : items);
      continue;
    }
    if (m.role === 'user') pending.clear();
    if (m.role === 'assistant' && !m.error && m.text && pending.size) {
      const items = [...pending.values()];
      const differences = deliveryDifferences(
        m.text,
        items.flatMap(({ task, files }) =>
          files.map((file) => ({ taskId: task.id, title: task.title, file })),
        ),
      );
      cards.set(
        m.id,
        items.map((card) => {
          const combined = [
            ...(card.differences ?? []),
            ...differences.filter((difference) => difference.taskId === card.task.id),
          ];
          return {
            ...card,
            differences: combined.filter(
              (d, i) =>
                combined.findIndex(
                  (other) =>
                    other.version === d.version && other.metric === d.metric && other.reported === d.reported,
                ) === i,
            ),
          };
        }),
      );
      pending.clear();
    }
    if (m.running || m.error || m.role !== 'tool' || m.tool !== 'task_review') continue;
    let r;
    try {
      r = JSON.parse(m.text);
    } catch {
      continue;
    }
    const task = index.get(r?.taskId);
    const recheck = r?.recheck?.state === 'required' || r?.recheck?.state === 'unresolved';
    if (
      !task ||
      r.sessionId !== task.sessionId ||
      !r.runId ||
      !(['done', 'failed'].includes(r.status) || (r.status === 'review' && recheck))
    )
      continue;
    const key = task.id + ':' + r.runId;
    if (seen.has(key)) continue;
    if (r.status !== 'review') seen.add(key);
    // New receipts explicitly bind the run's deliveries instead of enumerating recent history.
    const confirmed: TaskFile[] | undefined = Array.isArray(r.deliveryFiles) ? r.deliveryFiles : undefined;
    const matches = (local: TaskFile, receipt: TaskFile) =>
      !!receipt &&
      receipt.version === local.version &&
      receipt.path === local.path &&
      (!receipt.sessionId || receipt.sessionId === local.sessionId) &&
      (receipt.at === undefined || receipt.at === local.at);
    const recorded: TaskFile[] = confirmed ?? (Array.isArray(r.files) ? r.files : []);
    const legacy = new Set(
      task.files
        .filter((file) => file.version && recorded.some((v) => matches(file, v)))
        .map((file) => file.version!),
    );
    const bound = confirmed
      ? task.files.filter((file) => confirmed.some((v) => matches(file, v)))
      : task.files;
    const files =
      r.status === 'done' || recheck
        ? runDeliveryFiles({ ...task, files: bound }, r.runId, m.at, legacy).map((local) => {
            const receipt = confirmed?.find((v) => matches(local, v));
            if (receipt?.snapshotAvailable === false)
              return { ...local, snapshotAvailable: false, characters: undefined, lines: undefined };
            if (
              receipt?.snapshotAvailable === true &&
              (local.characters !== receipt.characters || local.lines !== receipt.lines)
            )
              return {
                ...local,
                snapshotAvailable: true,
                characters: receipt.characters,
                lines: receipt.lines,
              };
            return local;
          })
        : [];
    const targets = files.map((file) => ({ taskId: task.id, title: task.title, file }));
    const differences = typeof r.summary === 'string' ? deliveryDifferences(r.summary, targets) : [];
    if (recheck && Array.isArray(r.recheck.differences))
      for (const d of r.recheck.differences) {
        if (
          d?.taskId === task.id &&
          ['characters', 'lines'].includes(d.metric) &&
          Number.isSafeInteger(d.reported) &&
          d.reported !== d.actual &&
          files.some(
            (f) =>
              f.snapshotAvailable !== false &&
              f.path === d.path &&
              f.version === d.version &&
              f.sessionId === d.sessionId &&
              f[d.metric as 'characters' | 'lines'] === d.actual,
          )
        )
          differences.push(d as DeliveryDifference);
      }
    const readSources = Array.isArray(r.readSources)
      ? r.readSources
          .slice(-16)
          .filter(
            (source: DeliverySource) =>
              typeof source?.version === 'string' &&
              typeof source.title === 'string' &&
              typeof source.url === 'string' &&
              /^https?:\/\//i.test(source.url) &&
              URL.canParse(source.url) &&
              Array.isArray(source.citedBy),
          )
      : undefined;
    pending.set(task.id, {
      task,
      runId: r.runId,
      status: r.status,
      files,
      differences,
      ...(readSources?.length && { readSources }),
    });
  }
  return cards;
}

export interface MatterGroup {
  key: string;
  id: string;
  title: string;
  tasks: Task[];
  updated: number;
  record?: MatterRecord;
  /** Local context for otherwise identical labels. Never written into the matter or its task. */
  hint?: string;
}

export function matterLabel(group: MatterGroup) {
  return group.hint ? group.title + ' · ' + group.hint : group.title;
}

function distinguishMatters(groups: MatterGroup[]) {
  const fold = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const names = new Map<string, MatterGroup[]>();
  for (const group of groups) {
    const name = fold(group.title);
    let siblings = names.get(name);
    if (!siblings) names.set(name, (siblings = []));
    siblings.push(group);
  }
  for (const [name, siblings] of names) {
    if (siblings.length < 2) continue;
    // Activity, pinning, folding and filtering must not move a label to another matter.
    const ordered = siblings
      .map((group) => {
        const tasks = group.tasks.slice().sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
        const first = tasks.find((task) => task.title.trim() && fold(task.title) !== name);
        const chars = Array.from(first?.title.trim().replace(/\s+/g, ' ') || '');
        const hint =
          chars.length > 22 ? [...chars.slice(0, 13), '…', ...chars.slice(-7)].join('') : chars.join('');
        return { group, hint, at: group.record?.created ?? tasks[0]?.created ?? group.updated };
      })
      .sort((a, b) => a.at - b.at || a.group.key.localeCompare(b.group.key));
    const counts = new Map<string, number>();
    for (const { hint } of ordered) counts.set(fold(hint), (counts.get(fold(hint)) ?? 0) + 1);
    ordered.forEach(({ group, hint }, index) => {
      group.hint =
        hint && counts.get(fold(hint)) === 1
          ? hint
          : '第 ' + (index + 1) + ' 项' + (hint ? ' · ' + hint : '');
    });
  }
  return groups;
}

export function groupTasksByMatter(tasks: Task[], matters: MatterRecord[] = []) {
  const groups = new Map<string, MatterGroup>();
  for (const record of matters) {
    const key = 'matter:' + record.id;
    const previous = groups.get(key);
    if (!previous || record.updated > previous.updated) {
      groups.set(key, {
        key,
        id: record.id,
        title: record.title,
        tasks: [],
        updated: record.updated,
        record,
      });
    }
  }
  const seen = new Set<string>();
  for (const task of tasks.slice().sort((a, b) => b.updated - a.updated)) {
    // Old snapshots without a matter identity are independent tasks, even when titles match.
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    const id = task.matterId || task.id;
    const key = task.matterId ? 'matter:' + id : 'task:' + task.id;
    const group = groups.get(key);
    if (group) {
      group.tasks.push(task);
      group.updated = Math.max(group.updated, task.updated);
    } else {
      groups.set(key, { key, id, title: task.topic || task.title, tasks: [task], updated: task.updated });
    }
  }
  return distinguishMatters([...groups.values()]).sort((a, b) => b.updated - a.updated);
}

const attentionStatuses = new Set<Task['status']>(['waiting', 'failed', 'missed']);
const finishedStatuses = new Set<Task['status']>(['done', 'stopped', 'cancelled']);

export type RecoveryOperation = 'retry' | 'reviewAgain' | 'cancel' | 'quotaCancel';
export interface TaskRecovery {
  label: string;
  next: string;
  operation?: RecoveryOperation;
}

export function taskSummary(task: Pick<Task, 'status' | 'summary'>) {
  if (task.status !== 'failed') return task.summary;
  const response = task.summary.match(/^([45]\d\d)\s*:?\s*(\{[\s\S]*\})$/);
  if (!response) return task.summary;
  try {
    const body = JSON.parse(response[2]);
    const message = body.message ?? body.error?.message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  } catch {
    /* Show the status code if a provider truncated the body. */
  }
  return '模型服务返回 HTTP ' + response[1] + '，详情见原会话。';
}

export function taskRecovery(task: Task, session?: Session): TaskRecovery | undefined {
  if (task.takeover || session?.takeover || task.status === 'cancelled' || task.status === 'done') return;
  if (task.pending.length) return;
  if (session?.quota) {
    const quota = session.quota;
    const reset = new Date(quota.resetAt).toLocaleString('zh-CN', { hour12: false });
    return {
      label: quota.state === 'waiting' ? '额度等待' : quota.state === 'confirm' ? '额度待确认' : '额度受限',
      next: `${quota.state === 'waiting' ? `等待额度恢复（${reset}）` : '请在原会话查看额度状态及后续操作'}。已有进度保留。`,
      operation: 'quotaCancel',
    };
  }
  if (session && ['starting', 'running', 'waiting'].includes(session.status)) return;
  if (task.needsVerification)
    return { label: '待核对', next: '请先打开原会话，取回待核实的消息或检查外部操作回执。' };
  if (task.reviewInterrupted)
    return { label: '核验中断', next: '已有交付保留，可恢复助理核验。', operation: 'reviewAgain' };
  const interrupted = session?.status === 'interrupted';
  if (task.status === 'review') return;
  if (task.status === 'failed' || task.status === 'missed' || task.status === 'stopped' || interrupted) {
    const labels: Partial<Record<Task['status'], string>> = {
      failed: '执行失败',
      missed: '错过执行',
      stopped: '已停止',
    };
    const canRetry = !!session && !['running', 'waiting'].includes(task.status);
    return {
      label: labels[task.status] ?? '执行中断',
      next: canRetry
        ? `请核对已有进度，再决定${task.schedule ? '手动补跑' : '重试任务'}。`
        : '请先打开原会话，取回或核实已有执行结果。',
      operation: canRetry ? 'retry' : undefined,
    };
  }
}

export function recoveryOperationAllowed(task: Task, session: Session | undefined, op: RecoveryOperation) {
  if (
    !session ||
    session.taskId !== task.id ||
    task.takeover ||
    session.takeover ||
    task.status === 'cancelled'
  )
    return false;
  if (op === 'quotaCancel') return !!session.quota;
  if (op === 'cancel') return true;
  if (
    task.needsVerification ||
    session.quota ||
    task.pending.length ||
    ['starting', 'running', 'waiting'].includes(session.status)
  )
    return false;
  if (op === 'reviewAgain') return task.reviewInterrupted === true && task.status === 'review';
  const recovery = taskRecovery(task, session);
  if (recovery && recovery.operation !== 'retry') return false;
  return !['running', 'waiting', 'review'].includes(task.status);
}

export function taskPriority(task: Task, interrupted: Set<string>, quota = new Set<string>()) {
  if (
    task.reviewInterrupted ||
    attentionStatuses.has(task.status) ||
    (task.status !== 'cancelled' && task.status !== 'done' && quota.has(task.sessionId)) ||
    (!finishedStatuses.has(task.status) && interrupted.has(task.sessionId))
  )
    return 0;
  if (task.status === 'running' || task.status === 'review') return 1;
  return finishedStatuses.has(task.status) ? 3 : 2;
}

export type ActivityStatus = 'attention' | 'running' | 'review' | 'done' | 'other';
export type ActivityFilter = 'all' | ActivityStatus;

export const activityStatuses: { key: ActivityStatus; label: string }[] = [
  { key: 'attention', label: '待处理' },
  { key: 'running', label: '执行中' },
  { key: 'review', label: '待核验' },
  { key: 'done', label: '已完成' },
  { key: 'other', label: '其他状态' },
];

/** A current snapshot, grouped by actionable state. Recent rows retain actual update order. */
export function taskActivity(tasks: Task[], interrupted: Set<string>, quota?: Set<string>) {
  const buckets: Record<ActivityStatus, Task[]> = {
    attention: [],
    running: [],
    review: [],
    done: [],
    other: [],
  };
  const ordered = tasks
    .filter((task) => !task.takeover && task.status !== 'cancelled')
    .sort((a, b) => b.updated - a.updated);
  const working: Task[] = [];
  const recent: Task[] = [];
  for (const task of ordered) {
    const priority = taskPriority(task, interrupted, quota);
    if (priority === 0) {
      buckets.attention.push(task);
    } else if (priority === 1) {
      buckets[task.status === 'running' ? 'running' : 'review'].push(task);
      working.push(task);
    } else {
      buckets[task.status === 'done' ? 'done' : 'other'].push(task);
      recent.push(task);
    }
  }
  const summarize = (activeOnly = false) =>
    activityStatuses
      .flatMap(({ key, label }) =>
        buckets[key].length && !(activeOnly && (key === 'done' || key === 'other'))
          ? [`${buckets[key].length} 项${label}`]
          : [],
      )
      .join(' · ');
  return {
    buckets,
    active: [...buckets.attention, ...working],
    recent,
    summary: summarize(),
    activeSummary: summarize(true),
  };
}

// Only the Personal entrance and its board count actionable decisions. The old
// activity view groups failures and interrupted work as attention, not user decisions.
export function personalChatProgress(feed: ReturnType<typeof taskActivity>) {
  return [feed.buckets.running.length && feed.buckets.running.length + ' 项执行中',
    feed.buckets.review.length && feed.buckets.review.length + ' 项待核验'].filter(Boolean).join(' · ');
}
export function assistantFeed(tasks: Task[], sessions: Session[]) {
  const interrupted = new Set(sessions.filter((s) => s.status === 'interrupted').map((s) => s.id));
  const quota = new Set(sessions.filter((s) => s.quota).map((s) => s.id));
  return { interrupted, quota, ...taskActivity(tasks, interrupted, quota) };
}

export function matterMatchesSearch(matter: MatterGroup, search: string) {
  const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const metadata = [
    matterLabel(matter),
    matter.record?.goal,
    ...(matter.record?.projects ?? []),
    ...(matter.record?.references.map((file) => file.name) ?? []),
    ...matter.tasks.flatMap((task) => [
      task.topic,
      task.title,
      task.goal,
      task.workspace,
      ...task.files.map((file) => file.path),
    ]),
  ]
    .join('\n')
    .toLocaleLowerCase();
  return terms.every((term) => metadata.includes(term));
}

export function matterRecord(matter: MatterGroup, availableProjects: string[]): MatterRecord {
  if (matter.record) return matter.record;
  return {
    id: matter.id,
    title: matter.title,
    goal: [
      ...new Set(
        matter.tasks
          .slice()
          .sort((a, b) => a.created - b.created)
          .map((task) => task.goal)
          .filter(Boolean),
      ),
    ]
      .join('\n')
      .slice(0, 8000),
    projects: [...new Set(matter.tasks.map((task) => task.workspace))].filter((path) =>
      availableProjects.includes(path),
    ),
    references: [],
    created: Math.min(matter.updated, ...matter.tasks.map((task) => task.created)),
    updated: matter.updated,
  };
}

export const fileKey = (file: TaskFile) =>
  JSON.stringify([file.sessionId, file.path, file.version ?? file.at]);

export function taskFileVersions(task: Task, path: string) {
  return task.files.filter((file) => file.path === path).sort((a, b) => b.at - a.at);
}

export function taskDeliveries(task: Task) {
  return [...new Set(task.files.map((file) => file.path))].map((path) => taskFileVersions(task, path));
}

export function fileVersionLabel(file: TaskFile, versions: TaskFile[]) {
  const index = versions.findIndex((v) => fileKey(v) === fileKey(file));
  if (!file.version) return index === 0 ? '当前文件 · 未存快照' : '历史记录 · 未存快照';
  if (index < 0) return '交付版本';
  const label = `${index === 0 ? '最新交付' : '历史交付'} · 第 ${versions.length - index} 版`;
  return file.snapshotAvailable === false ? `${label} · 未存快照` : label;
}

export function resolveTaskFile(task: Task, ref: TaskFileRef) {
  if (task.id !== ref.taskId) return undefined;
  return taskFileVersions(task, ref.path).find(
    (file) =>
      file.sessionId === ref.sessionId &&
      ((ref.version === undefined && ref.at === undefined) || file.version === ref.version) &&
      (ref.at === undefined || file.at === ref.at),
  );
}

export { deliveryDifferences, textMetrics, type DeliveryDifference } from '../delivery';

export function taskRunLabel(task: Task, run: TaskRun) {
  if (run.revisionOf) return '核验修订';
  const runs: TaskRun[] = task.runs.filter((r) => r.status !== 'missed').sort((a, b) => b.at - a.at);
  if (run.status === 'missed') return run.missedCount ? `错过 ${run.missedCount} 期` : '错过的日程';
  const index = runs.findIndex((r) => r.id === run.id);
  const number = runs.slice(index).filter((row) => !row.revisionOf).length;
  if (task.schedule) {
    const kind = run.kind
      ? { manual: '手动补跑', scheduled: '计划触发', folder: '目录变化', calendar: '历史触发', feishu: '飞书角标增加', wechat: '微信角标增加' }[run.kind]
      : '日程执行';
    return `${kind} · 第 ${number} 次执行`;
  }
  if (number === 1) return '首次执行';
  const previous = runs[index + 1];
  const revision =
    previous?.status === 'done' && run.delegationId && previous.delegationId !== run.delegationId;
  return revision ? `修订 · 第 ${number} 次执行` : `第 ${number} 次执行`;
}
