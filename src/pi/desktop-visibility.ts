import type { Snapshot } from './shared';

/** The trusted manager keeps the evidence. A renderer receives no withdrawn branch,
 * private retained history, diagnostic session or descendant of a private root.
 * A user who explicitly assumed control retains their own Work chat. */
export function desktopSnapshot(snapshot: Snapshot): Snapshot {
  const hidden = new Set(snapshot.sessions.filter((s) =>
    s.projectDiagnosis || s.privateAssignmentHistory,
  ).map((s)=>s.id));
  const privateTasks = new Set<string>();
  const privateMatters = new Set<string>();
  for (const task of snapshot.tasks) {
    const binding = task.projectParticipation;
    if (!binding || (!binding.withdrawn && binding.ownerId === snapshot.assistantId)) continue;
    privateTasks.add(task.id);
    privateMatters.add(task.matterId);
    if (!task.takeover) hidden.add(task.sessionId);
    for (const run of task.runs) {
      if (run.sessionId && (!task.takeover || run.sessionId !== task.sessionId)) hidden.add(run.sessionId);
    }
  }
  if (!hidden.size && !privateTasks.size) return snapshot;
  const children = new Map<string,string[]>();
  for (const session of snapshot.sessions) if (session.parentId) {
    const siblings = children.get(session.parentId) ?? [];
    siblings.push(session.id);
    children.set(session.parentId,siblings);
  }
  for (const parent of hidden) for (const child of children.get(parent) ?? []) hidden.add(child);
  return {
    ...snapshot,
    sessions:snapshot.sessions.filter((s)=>!hidden.has(s.id)),
    tasks:snapshot.tasks.filter((t)=>!privateTasks.has(t.id) && !hidden.has(t.sessionId)),
    matters:snapshot.matters?.filter((m)=>!privateMatters.has(m.id)),
    chatSchedules:snapshot.chatSchedules?.filter((schedule)=>!hidden.has(schedule.sessionId)),
    workExecutions:snapshot.workExecutions?.filter((link)=>!hidden.has(link.sessionId) && !privateTasks.has(link.taskId)),
    terminalTasks:snapshot.terminalTasks?.filter((task)=>!hidden.has(task.sessionId)),
    doroBrief:snapshot.doroBrief?.tasks.some((t)=>privateTasks.has(t.id)) ? undefined : snapshot.doroBrief,
  };
}
