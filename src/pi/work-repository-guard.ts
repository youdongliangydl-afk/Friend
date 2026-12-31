import type { Session } from './shared';

export function canOpenWorkRepository(session: Session | undefined): session is Session {
  return (
    session?.kind === 'chat' &&
    !!session.workspace &&
    !session.archived &&
    !session.temporary &&
    !session.managed &&
    !('personalHome' in session && session.personalHome) &&
    !('readFiles' in session && session.readFiles) &&
    !session.delegationRoot &&
    !session.isChild &&
    !session.parentId &&
    !session.sideChat &&
    !session.taskId &&
    !session.projectDiagnosis &&
    !session.detachedAssignment &&
    !session.privateAssignmentHistory
  );
}
