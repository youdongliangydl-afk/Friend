import type { Session } from '../shared';

export type SessionDrag = Pick<Session, 'id' | 'workspace' | 'pinned' | 'permission' | 'previousWorkspace' | 'temporary'> &
  { list?: string };
export type SessionDrop = { kind: 'pin' } |
  { kind: 'project'; workspace: string };
type ProjectScope = { destinations: ReadonlySet<string>; scheduled: boolean; temporaryGroup?: boolean };
export const temporaryGroup = '__forest-temporary__';

// The caller looks up the id in the current, filtered Work list. Neither the drag
// payload nor the saved organization can introduce a session into that list.
export function canDragSession(session: Session, assigned: boolean) {
  return !assigned && session.kind === 'chat' && !session.archived && !session.isChild &&
    !session.managed && !session.takeover && !session.taskId && !session.delegationRoot &&
    !session.privateAssignmentHistory && !session.projectDiagnosis && !session.detachedAssignment &&
    !session.reclaimedFork && !!session.workspace && session.workspace !== '__forest-temporary__';
}

function localProject(path: unknown): path is string {
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0') &&
    path.slice(1).split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function projectRoot(session: Session, assigned: boolean) {
  return canDragSession(session, assigned) && !session.parentId && !session.temporary &&
    localProject(session.workspace);
}

/** Only an already visible ordinary project can be a drop destination. No saved
 * aliases, previous roots, temporary folders or paths from the OS drag payload. */
export function projectDestinations(sessions: readonly Session[], assigned: (s: Session) => boolean) {
  return new Set(sessions.filter(s => projectRoot(s, assigned(s))).map(s => s.workspace));
}

/** Never infer dual access from the old project name or the conversation history. */
export function previousProjectName(session: Session, assigned: boolean) {
  const path = session.previousWorkspace;
  if (!projectRoot(session, assigned) || !localProject(path) || path === session.workspace) return;
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The hit zone is bounded by the actual sidebar and heading, even if the
 * scrollable project list has moved behind the stationary mode switch. */
export function inPinArea(x: number, y: number, box: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  headingTop: number, listTop: number) {
  return x >= box.left && x < box.right && y >= box.top && y < box.bottom && y < Math.max(headingTop, listTop);
}

export function sessionDrop(
  source: SessionDrag, current: Session | undefined, assigned: boolean,
  target: SessionDrop, projects?: ProjectScope,
) {
  if (!current || current.id !== source.id || current.workspace !== source.workspace ||
    current.pinned !== source.pinned || current.temporary !== source.temporary || !canDragSession(current, assigned)) return;
  if (target.kind === 'pin') {
    if (current.pinned) return;
    return { type: 'update', id: current.id, patch: { pinned: true } } as const;
  }
  if (target.kind === 'project') {
    // Dropping a pin back on its own header only unpins it. This may
    // never become a workspace switch, even for a temporary chat or fork.
    if (current.pinned && target.workspace === (current.temporary ? '__forest-temporary__' : current.workspace))
      return { type: 'update', id: current.id, patch: { pinned: false } } as const;
    if (!projects || projects.scheduled || current.parentId || !localProject(current.workspace) ||
      current.permission !== source.permission || current.previousWorkspace !== source.previousWorkspace ||
      current.quota || ['running', 'starting', 'waiting'].includes(current.status)) return;
    // Temporary chats switch to a single root. Only a visible group can opt
    // into this route; never turn the app's private directory into a grant.
    if (target.workspace === temporaryGroup) {
      if (projects.temporaryGroup && !current.temporary)
        return { type: 'switchProject', workspace: temporaryGroup } as const;
      return;
    }
    if (!projects.destinations.has(target.workspace) || !localProject(target.workspace) ||
      target.workspace === current.workspace || target.workspace.startsWith(current.workspace + '/') ||
      current.workspace.startsWith(target.workspace + '/')) return;
    if (current.temporary) {
      if (projects.temporaryGroup) return { type: 'switchProject', workspace: target.workspace } as const;
      return;
    }
    return { type: 'moveProject', workspace: target.workspace } as const;
  }
}

export function byPinAndRecency(a: Session, b: Session) {
  return Number(b.pinned) - Number(a.pinned) || b.updated - a.updated;
}

/** Keep internal session moves separate from native project/file drags. A drop
 * must match the last highlighted target and consume the same pointer once. */
export class SessionPointer {
  active = false;
  private ended = false;
  private localOnly = false;
  private over?: string;

  constructor(readonly pointer: number, readonly source: SessionDrag, readonly selection: string | undefined,
    private x: number, private y: number) {}

  move(pointer: number, x: number, y: number, key?: string) {
    if (this.ended || pointer !== this.pointer) return false;
    if (!this.active && Math.hypot(x - this.x, y - this.y) < 6) return false;
    this.active = true;
    this.over = key;
    return true;
  }

  // A move may report no pressed buttons just before pointerup. At that
  // point allow only local ordering, never a project move, grouping or pin.
  limitToRows() {
    this.localOnly = true;
    this.over = undefined;
  }

  release(pointer: number, selection: string | undefined, key?: string, x = this.x, y = this.y) {
    if (this.ended || pointer !== this.pointer) return false;
    this.ended = true;
    if (this.selection !== selection || !key) return false;
    // A same-list insertion has no host side effect. Revalidate the actual
    // release row even if the OS coalesced the intermediate movement samples.
    if (key.startsWith('row:')) return Math.hypot(x - this.x, y - this.y) >= 6;
    if (this.localOnly) return false;
    if (this.active && key === this.over) return true;
    // A fast move can end inside another project before the next move event.
    // Such a release may request confirmation, never a grant or a direct move.
    if (key.startsWith('project:') && Math.hypot(x - this.x, y - this.y) >= 6)
      return 'confirm-project' as const;
    return false;
  }

  cancel() {
    this.ended = true;
  }
}
