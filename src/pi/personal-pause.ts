import { randomUUID } from 'node:crypto';
import type { Action, Session, Snapshot, Task } from './shared';

type Pause = Extract<Action, { type: 'pauseMatter' }>;
type Manager = {
  readonly id: string | undefined;
  readonly host?: Pick<import('./host').PiHost, 'waitWorker' | 'stopping'>;
  workProjectReadable(taskId: string): boolean;
  personalPauseKey(taskId: string, sessionId: string, runId: string): string | undefined;
  control(action: Extract<Action, { type: 'task' }>): void;
};
type Grant = {
  binding: string;
  authority: string;
  ticket: string;
  worker?: number;
  requested?: true;
  acknowledged?: true;
};

// Neither a stored task id nor a renderer-supplied session is a stop capability.
// Replacing the manager or restarting the app invalidates all outstanding grants.
const grants = new WeakMap<Manager, Map<string, Grant>>();

function currentRun(task: Task, work: Session | undefined, ownerId: string) {
  const runId = task.currentRunId;
  const participation = task.projectParticipation;
  if (!task.matterId || !task.delegationId || !runId || task.takeover || task.schedule ||
      task.creatingTool || task.needsVerification || task.pending.length ||
      (participation && (participation.withdrawn || participation.ownerId !== ownerId)) ||
      !work || work.kind !== 'task' || !work.managed || work.archived || work.takeover ||
      work.privateAssignmentHistory || work.parentId || work.isChild || work.quota ||
      work.taskId !== task.id || work.id !== task.sessionId || work.workspace !== task.workspace) return;
  const rows = task.runs.filter(run => run.id === runId);
  if (rows.length !== 1 || rows[0].sessionId !== work.id || rows[0].delegationId !== task.delegationId ||
      rows[0].status !== task.status || task.runs.some(run => run.id !== runId &&
        (run.status === 'running' || run.status === 'waiting' || run.status === 'review'))) return;
  return runId;
}

/** Accept only the current, permission-filtered desktop snapshot from the main process. */
export function personalPauseSnapshot(visible: Snapshot, manager: Manager): Snapshot {
  const previous = grants.get(manager);
  const live = new Map<string, Grant>();
  const ownerId = visible.assistantId;
  const sessions = new Map(visible.sessions.map(session => [session.id, session]));
  const owner = ownerId && sessions.get(ownerId);
  const available = !!owner && owner.kind === 'assistant' && !owner.archived && manager.id === owner.id;
  const active = new Map<string, number>();
  for (const task of visible.tasks) {
    if (!task.takeover && task.status === 'running')
      active.set(task.matterId, (active.get(task.matterId) ?? 0) + 1);
  }
  const tasks = visible.tasks.map(task => {
    // Never use credentials from a previous projection as a source of authority.
    const { pauseTicket: _ticket, pausePending: _pending, pausedByOwner: _paused, ...plain } = task;
    if (!available || visible.unavailableMatterIds?.includes(task.matterId) ||
        (task.status !== 'running' && task.status !== 'stopped')) return plain;
    const work = sessions.get(task.sessionId);
    const runId = currentRun(task, work, owner.id);
    if (!runId || !work) return plain;
    const binding = JSON.stringify([owner.id, task.matterId, task.id, work.id, runId,
      task.delegationId, task.projectParticipation?.token, task.workspace]);
    const prior = previous?.get(task.id);
    const worker = manager.host?.waitWorker(work.id);
    if (prior?.binding === binding && prior.requested && manager.workProjectReadable(task.id)) {
      // stopReview marks the task stopped before abort settles. PiHost.fail
      // also records interrupted, but releases the crashed/timed-out worker.
      // Require the original worker at acknowledgement, not after its idle reap.
      if (!prior.acknowledged && prior.worker !== worker) return plain;
      if (task.status === 'stopped' && work.status === 'interrupted' && !manager.host?.stopping(work.id)) {
        prior.acknowledged = true;
        live.set(task.id, prior);
        return { ...plain, pausedByOwner: true as const };
      }
      if (work.status === 'running' || work.status === 'starting') {
        live.set(task.id, prior);
        return { ...plain, pausePending: true as const };
      }
      return plain;
    }
    if (owner.status !== 'idle' || owner.quota || task.status !== 'running' ||
        work.status !== 'running' || (manager.host && !worker) || active.get(task.matterId) !== 1) return plain;
    const authority = manager.personalPauseKey(task.id, work.id, runId);
    if (!authority) return plain;
    const grant = prior?.binding === binding && prior.authority === authority &&
      prior.worker === worker && !prior.requested
      ? prior : { binding, authority, worker, ticket: randomUUID() };
    live.set(task.id, grant);
    return { ...plain, pauseTicket: grant.ticket };
  });
  grants.set(manager, live);
  return { ...visible, tasks };
}

export function pausePersonalMatter(action: Pause, visible: Snapshot, manager: Manager) {
  const stale = () => Error('当前事项或进度已变化，请刷新后再试。');
  if (action.type !== 'pauseMatter' || !action.id || action.id !== visible.assistantId ||
      action.id !== manager.id || typeof action.ticket !== 'string' || !action.ticket ||
      (action.matterId !== undefined && (!action.matterId || typeof action.matterId !== 'string'))) throw stale();

  // No await between re-reading the exact run and the existing synchronous control.
  const now = personalPauseSnapshot(visible, manager);
  const matches = now.tasks.filter(task => task.pauseTicket &&
    (action.matterId === undefined || action.matterId === task.matterId));
  if (matches.length !== 1 || matches[0].pauseTicket !== action.ticket) throw stale();
  const task = matches[0];
  const grant = grants.get(manager)?.get(task.id);
  if (!grant || grant.ticket !== action.ticket || grant.requested) throw stale();
  grant.requested = true;
  try {
    manager.control({ type: 'task', taskId: task.id, op: 'stop' });
  } catch (error) {
    grants.get(manager)?.delete(task.id);
    throw error;
  }
}
