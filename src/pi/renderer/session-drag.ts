import type { Session } from '../shared';
import type { Organization } from './sidebar-organization';

export type SessionDrag = Pick<Session, 'id' | 'workspace' | 'pinned'> & { section?: string };
export type SessionDrop = { kind: 'pin' | 'home' | 'create' } | { kind: 'section'; id: string };

// The caller looks up the id in the current, filtered Work list. Neither the drag
// payload nor the saved organization can introduce a session into that list.
export function canDragSession(session: Session, assigned: boolean) {
  return !assigned && session.kind === 'chat' && !session.archived && !session.isChild &&
    !session.managed && !session.takeover && !session.taskId && !session.delegationRoot &&
    !session.privateAssignmentHistory && !session.projectDiagnosis && !session.detachedAssignment &&
    !!session.workspace && session.workspace !== '__forest-temporary__';
}

export function sessionDrop(
  source: SessionDrag, current: Session | undefined, assigned: boolean,
  organization: Organization, target: SessionDrop,
) {
  if (!current || current.id !== source.id || current.workspace !== source.workspace ||
    current.pinned !== source.pinned || !canDragSession(current, assigned) ||
    organization.sessionSection[current.id] !== source.section) return;
  if (target.kind === 'pin')
    return { type: 'update', id: current.id, patch: { pinned: !source.pinned } } as const;
  const session = current.id;
  if (target.kind === 'create') return { type: 'create', target: { session } } as const;
  const id = target.kind === 'section' ? target.id : undefined;
  if (id === source.section || (id !== undefined && !organization.sections.some(s => s.id === id))) return;
  return { type: 'move', target: { session }, id } as const;
}

export function byPinAndRecency(a: Session, b: Session) {
  return Number(b.pinned) - Number(a.pinned) || b.updated - a.updated;
}
