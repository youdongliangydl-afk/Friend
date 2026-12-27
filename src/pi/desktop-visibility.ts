import type { Snapshot } from './shared';

type CanReadAssignment = (taskId: string, sessionId: string) => boolean;

/** This projection never mutates the catalog. Work may still show a readable
 * branch when the manager cannot accept a reference to the entire matter. */
export function desktopSnapshot(snapshot: Snapshot, canReadAssignment?: CanReadAssignment): Snapshot {
  const sessions = new Map(snapshot.sessions.map(s => [s.id, s]));
  const hidden = new Set(snapshot.sessions.filter(s =>
    s.projectDiagnosis || s.privateAssignmentHistory ||
    (s.kind === 'assistant' && (s.archived || s.id !== snapshot.assistantId)),
  ).map(s => s.id));
  const privateTasks = new Set<string>();
  const privateMatters = new Set<string>(snapshot.unavailableMatterIds);
  for (const task of snapshot.tasks) {
    const binding = task.projectParticipation;
    const session = sessions.get(task.sessionId);
    // A cancelled assignment can already have been returned as an ordinary
    // chat. Losing the assignment must never take the person's chat with it.
    const detached = session?.kind === 'chat' && session.detachedAssignment && !session.taskId;
    const owned = task.takeover || detached;
    const denied = binding && (binding.withdrawn || binding.ownerId !== snapshot.assistantId || task.takeover);
    if (!denied && !hidden.has(task.sessionId) &&
        (owned || !canReadAssignment || canReadAssignment(task.id, task.sessionId))) continue;
    privateTasks.add(task.id);
    privateMatters.add(task.matterId);
    if (!owned) hidden.add(task.sessionId);
    for (const run of task.runs) {
      if (run.sessionId && (!owned || run.sessionId !== task.sessionId)) hidden.add(run.sessionId);
    }
  }
  if (!hidden.size && !privateTasks.size) return snapshot;
  const children = new Map<string, string[]>();
  for (const session of snapshot.sessions) if (session.parentId) {
    const siblings = children.get(session.parentId) ?? [];
    siblings.push(session.id);
    children.set(session.parentId, siblings);
  }
  for (const parent of hidden) for (const child of children.get(parent) ?? []) hidden.add(child);
  const tasks = snapshot.tasks.filter(task => {
    if (!hidden.has(task.sessionId) && !privateTasks.has(task.id)) return true;
    privateTasks.add(task.id);
    privateMatters.add(task.matterId);
    return false;
  });
  const partial = new Set(tasks.filter(t => !t.takeover && privateMatters.has(t.matterId)).map(t => t.matterId));
  return {
    ...snapshot,
    sessions: snapshot.sessions.filter(s => !hidden.has(s.id)),
    tasks,
    // Only an ID that the renderer already has via a visible branch can be marked.
    unavailableMatterIds: partial.size ? [...partial] : undefined,
    continuity: snapshot.continuity?.filter(plan => !privateMatters.has(plan.matterId)),
    personalRevisions: snapshot.personalRevisions?.filter(plan => !privateMatters.has(plan.matterId)),
    matters: snapshot.matters?.filter(m => !privateMatters.has(m.id)),
    chatSchedules: snapshot.chatSchedules?.filter(schedule => !hidden.has(schedule.sessionId)),
    workExecutions: snapshot.workExecutions?.filter(link => !hidden.has(link.sessionId) && !privateTasks.has(link.taskId)),
    terminalTasks: snapshot.terminalTasks?.filter(task => !hidden.has(task.sessionId)),
    doroBrief: snapshot.doroBrief?.tasks.some(t => privateTasks.has(t.id)) ? undefined : snapshot.doroBrief,
  };
}
