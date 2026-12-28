import type { Message } from './shared';

/** Public identity snapshot of the role that owns a turn. */
export interface RoleStamp {
  id: string;
  name: string;
}

/** Durable main-Agent change boundary. `entryId` is the last visible message when the role changed. */
export interface RoleBoundary {
  at: number;
  entryId?: string;
  from?: RoleStamp;
  to: RoleStamp | null;
}

export function copyRoleHistory(history: readonly RoleBoundary[] | undefined): RoleBoundary[] | undefined {
  return history?.length
    ? history.map((boundary) => ({
        ...boundary,
        ...(boundary.from && { from: { ...boundary.from } }),
        to: boundary.to && { ...boundary.to },
      }))
    : undefined;
}

/** Overlay per-message role attribution without touching the transcript or message text. */
export function attributeAgentNames(
  messages: readonly Message[],
  boundaries: readonly RoleBoundary[] | undefined,
  current?: RoleStamp,
): Message[] {
  const history = boundaries?.length ? boundaries : undefined;
  const initial: RoleStamp | undefined = history
    ? history[0].from
    : current
      ? { id: current.id, name: current.name }
      : undefined;
  const anchors = history?.map((boundary) =>
    boundary.entryId === undefined
      ? -1
      : messages.findLastIndex((message) => (message.entryId ?? message.id) === boundary.entryId),
  );
  return messages.map((message, index) => {
    let role = initial;
    if (history) {
      for (let i = 0; i < history.length; i++) {
        const boundary = history[i];
        const anchor = anchors![i];
        const after =
          boundary.entryId === undefined
            ? true
            : anchor >= 0
              ? index > anchor
              : (message.at ?? 0) > boundary.at;
        if (!after) break;
        role = boundary.to ?? undefined;
      }
    }
    return { ...message, agentName: role ? role.name : null };
  });
}
