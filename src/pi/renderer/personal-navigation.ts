import { handoffId } from './handoff-projection';
import type { Action, Message, Snapshot, Task, TaskReference } from '../shared';
import { groupTasksByMatter, resolveDraftDelivery, type MatterGroup } from './assistant-desk';
import { personalPauseTarget } from './personal-pause-target';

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

type ReferenceScope = Pick<Snapshot, 'assistantId' | 'tasks' | 'matters' | 'unavailableMatterIds'>;
type Send = Extract<Action, { type: 'send' }>;

// A surviving member makes a matter readable. It cannot restore the right to
// address the whole matter. Only the host knows which members were removed.
export function matterReferenceIssue(scope: ReferenceScope | undefined, id: string) {
  if (!id || !scope || (!scope.matters?.some(m => m.id === id) && !scope.tasks.some(t => t.matterId === id)))
    return '暂时无法查看这件事，请先移除引用。';
  if (scope.unavailableMatterIds?.includes(id))
    return '部分资料授权已变化，请移除引用或重新选择事项。';
}

// A click dispatched by an old composer cannot be applied to a new draft.
// The host separately validates the ticket against the current execution.
export function pauseMatchesDraft(scope: Snapshot | undefined, owner: string, reference: string | undefined,
  action: Extract<Action, { type: 'pauseMatter' }>) {
  if (!owner || scope?.assistantId !== owner || action.id !== owner || !action.ticket) return false;
  if (reference !== (action.matterId ? 'matter:' + action.matterId : undefined)) return false;
  const available = groupTasksByMatter(scope.tasks, scope.matters)
    .filter(group => !scope.unavailableMatterIds?.includes(group.id));
  const target = personalPauseTarget(available, reference ? { id: reference, matter: true } : undefined);
  return target?.ticket === action.ticket && target.matterId === action.matterId;
}

type SupplyMatch = NonNullable<Send['supply']> & { matterId?: string };

/**
 * Explicit references and matching attachment tickets have independent provenance.
 * In particular a lone matching file is never an explicit quote. Never downgrade a
 * stale explicit reference to an unscoped message or replace it with another match.
 */
export function personalSendContext(
  scope: ReferenceScope | undefined,
  owner: string,
  reference?: string,
  match?: SupplyMatch,
): Pick<Send, 'personalChat' | 'matterId' | 'taskId' | 'fileRef' | 'supply'> {
  if (!owner || scope?.assistantId !== owner) throw Error('助理已切换，请重新核对这条消息。');
  const context: ReturnType<typeof personalSendContext> = { personalChat: true };
  if (reference?.startsWith('matter:')) {
    const id = reference.slice(7);
    const issue = matterReferenceIssue(scope, id);
    if (issue) throw Error(issue);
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
  if (match && !context.taskId && (!reference || context.matterId === match.matterId) &&
    (!match.matterId || !matterReferenceIssue(scope, match.matterId)))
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
  if (!group.key.startsWith('matter:') || snapshot.unavailableMatterIds?.includes(group.id)) return;
  if (group.record) return group.record.inheritedProject ? { ...group.record, goal: '' } : group.record;
  const grants = revocableProjects(snapshot);
  return {
    id: group.id, title: group.title, goal: '', references: [],
    projects: [...new Set(group.tasks.map(task => task.workspace).filter(path => grants.has(path)))],
    created: Math.min(group.updated, ...group.tasks.map(task => task.created)), updated: group.updated,
  };
}

/** The original message must still be in this owner's readable transcript.
 * Neither the latest follow-up nor a status card is an original request. */
export function originalMatterMessage(group: MatterGroup, messages: readonly Message[] | undefined,
  readable: ReadonlySet<string>, handoffs?: ReadonlyMap<string, Task>) {
  const oldest = Math.min(...group.tasks.map(task => task.created));
  const initial = group.tasks.filter(task => task.created === oldest);
  if (!initial.length || initial.some(task => task.takeover || task.projectParticipation?.withdrawn)) return;
  if (initial.some(task => task.handoff)) {
    if (initial.length !== 1) return;
    const task = initial[0], id = handoffId(task);
    const receipt = handoffs?.get(id);
    if (receipt?.handoff && receipt.id === task.id && receipt.sessionId === task.sessionId &&
        receipt.matterId === task.matterId && !receipt.takeover && receipt.status !== 'cancelled') return id;
    return;
  }
  const entry = initial[0].personalOriginEntryId;
  if (!entry || initial.some(task => task.personalOriginEntryId !== entry)) return;
  const matches = messages?.filter(m => m.entryId === entry && m.role === 'user' && !m.taskOrigin &&
    m.personalTurn?.kind !== 'coordination' && !m.priorWorkspace && !m.error && !m.truncated && readable.has(m.id));
  return matches?.length === 1 ? matches[0].id : undefined;
}
