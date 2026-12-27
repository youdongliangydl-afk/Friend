import type { Action, Snapshot, TaskReference } from '../shared';
import { resolveDraftDelivery, type MatterGroup } from './assistant-desk';

export interface MatterLocation {
  owner: string;
  key: string;
}

export function indexMatters(groups: MatterGroup[]) {
  const byKey = new Map(groups.map(group => [group.key, group]));
  const byTask = new Map<string, MatterGroup>();
  for (const group of groups) for (const task of group.tasks) byTask.set(task.id, group);
  return { byKey, byTask };
}

type MatterIndex = ReturnType<typeof indexMatters>;

// Historical titles can be stale or restricted. Only a live identifier in the
// current owner's projection can supply a title or a destination.
export function historicalMatter(index: MatterIndex, ref: TaskReference) {
  return ref.kind === 'matter' ? index.byKey.get('matter:' + ref.id) : index.byTask.get(ref.id);
}

export function draftMatter(index: MatterIndex, reference?: string) {
  return !reference ? undefined : reference.startsWith('matter:')
    ? index.byKey.get(reference) : index.byTask.get(reference);
}

/** Older assignments without a matter still use their original task UUID on the wire. */
export function draftKey(group: MatterGroup) {
  return group.key.startsWith('matter:') ? group.key : group.id;
}

type Send = Extract<Action, { type: 'send' }>;
type SupplyMatch = NonNullable<Send['supply']> & { matterId?: string };

/**
 * Explicit references and matching attachment tickets have independent provenance.
 * In particular a lone matching file is never an explicit quote. Never downgrade a
 * stale explicit reference to an unscoped message or replace it with another match.
 */
export function personalSendContext(
  scope: Pick<Snapshot, 'assistantId' | 'tasks' | 'matters'> | undefined,
  owner: string,
  reference?: string,
  match?: SupplyMatch,
): Pick<Send, 'personalChat' | 'matterId' | 'taskId' | 'fileRef' | 'supply'> {
  if (!owner || scope?.assistantId !== owner) throw Error('助理已切换，请重新核对这条消息。');
  const context: ReturnType<typeof personalSendContext> = { personalChat: true };
  if (reference?.startsWith('matter:')) {
    const id = reference.slice(7);
    if (!id || (!scope.matters?.some(m => m.id === id) && !scope.tasks.some(t => t.matterId === id)))
      throw Error('暂时无法查看这件事，请先移除引用。');
    context.matterId = id;
  } else if (reference?.startsWith('delivery:')) {
    const delivery = resolveDraftDelivery(reference, scope.tasks);
    if (!delivery) throw Error('交付快照已失效，请移除后重新引用。');
    context.taskId = delivery.taskId;
    context.fileRef = delivery.file;
  } else if (reference) {
    if (!scope.tasks.some(task => task.id === reference))
      throw Error('暂时无法查看这件事，请先移除引用。');
    context.taskId = reference;
  }
  if (match && !context.taskId && (!reference || context.matterId === match.matterId))
    context.supply = { decisionId: match.decisionId, token: match.token };
  return context;
}

/** A settings row is a real user directory. Never offer an internal or temporary workspace. */
export function revocableProjects(snapshot: Snapshot) {
  const grants = new Map<string, NonNullable<Snapshot['workExecutions']>[number]>();
  const sessions = new Map(snapshot.sessions.map(session => [session.id, session]));
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  for (const link of snapshot.workExecutions ?? []) {
    const task = tasks.get(link.taskId);
    const session = sessions.get(link.sessionId);
    const grant = task?.projectParticipation;
    if (!link.ownerId || link.ownerId !== snapshot.assistantId || !link.token || grant?.token !== link.token ||
      grant.ownerId !== link.ownerId || grant.withdrawn || !task || task.takeover || task.sessionId !== link.sessionId ||
      !session || session.taskId !== task.id || session.kind !== 'task' || session.privateAssignmentHistory ||
      session.temporary || session.archived || session.takeover || session.isChild || session.parentId ||
      !task.workspace || session.workspace !== task.workspace) continue;
    if (!grants.has(task.workspace)) grants.set(task.workspace, link);
  }
  return grants;
}

// An automatic matter can predate its editable record. Private assignment goals
// must not become form defaults when the person first configures its materials.
export function editableMatter(group: MatterGroup, snapshot: Snapshot) {
  if (!group.key.startsWith('matter:')) return;
  if (group.record) return group.record.inheritedProject ? { ...group.record, goal: '' } : group.record;
  const grants = revocableProjects(snapshot);
  return {
    id: group.id, title: group.title, goal: '', references: [],
    projects: [...new Set(group.tasks.map(task => task.workspace).filter(path => grants.has(path)))],
    created: Math.min(group.updated, ...group.tasks.map(task => task.created)), updated: group.updated,
  };
}
