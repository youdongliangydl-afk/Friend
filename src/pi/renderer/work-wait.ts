import { fullToolMode } from '../mode-types';
import type { Session, View } from '../shared';
import type { WaitStatus } from '../wait-view';
import { draftScope } from './draft-buffer';

export type WaitView = View & { waitStatus?: WaitStatus[] };

export function isWaitOwner(s: Session) {
  return (
    s.kind === 'chat' &&
    !s.parentId &&
    !s.isChild &&
    !s.taskId &&
    !s.managed &&
    !s.takeover &&
    !s.privateAssignmentHistory &&
    !s.detachedAssignment &&
    !s.projectDiagnosis &&
    !s.delegationRoot &&
    !s.archived
  );
}

/** A local editor choice. Never derive it from draft text, or put it in a saved draft. */
export function waitSummaryScope(view: WaitView, profileId = view.session.profileId) {
  const s = view.session;
  if (
    !isWaitOwner(s) ||
    !fullToolMode(s.agentMode) ||
    (s.workMode ?? 'normal') !== 'normal' ||
    s.status !== 'idle' ||
    s.goal?.status === 'active' ||
    s.quota ||
    view.pending.length ||
    view.queue.length ||
    view.unresolved?.length ||
    view.submission ||
    view.delta ||
    view.reloadingInstructions ||
    view.waitStatus?.some((w) => w.state === 'waiting' || w.state === 'summarizing' || w.state === 'pending')
  )
    return;
  // Replacing the branch, last turn, model or project must disarm even a still-mounted editor.
  return JSON.stringify([s.id, draftScope(s), s.agentMode, profileId, s.model, view.messages.at(-1)?.id]);
}
