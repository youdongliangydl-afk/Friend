import type { Session, Snapshot } from '../shared';

export type ToolOwner = Pick<Session, 'id' | 'assistantPluginPolicy'> & { pluginsBusy?: boolean };

export function pluginsBusy(sessions: readonly Session[], ownerId: string) {
  return sessions.some(
    (session) => (session.id === ownerId || session.managed) &&
      ['running', 'waiting', 'starting'].includes(session.status),
  );
}

// Work deliberately hides Personal sessions. Project only settings metadata from
// the same scoped owner as Personal, never a draft, transcript or task record.
export function assistantToolOwner(
  personal: Pick<Snapshot, 'assistantId' | 'sessions'> | undefined,
  sessions: readonly Session[],
): ToolOwner | undefined {
  const owner = personal?.sessions.find((session) =>
    session.id === personal.assistantId && session.kind === 'assistant' &&
    !session.archived && !session.privateAssignmentHistory && !session.parentId && !session.isChild);
  if (!owner) return;
  return {
    id: owner.id,
    assistantPluginPolicy: owner.assistantPluginPolicy,
    pluginsBusy: pluginsBusy(sessions, owner.id),
  };
}
