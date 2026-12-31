import type { Session } from './shared';

export const handoffOptions = {
  write: '写入文件',
  execute: '运行命令',
  external: '调用外部工具',
} as const;
export type HandoffPermission = keyof typeof handoffOptions;
export type Handoff = { branch: boolean; project: string; permissions: HandoffPermission[]; controlVersion?: string; stopped?: boolean; canTakeover?: boolean };

export function requestedPermissions(value: unknown): HandoffPermission[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3 ||
      value.some(key => typeof key !== 'string' || !Object.hasOwn(handoffOptions, key)))
    throw Error('请重新核对本次交接权限。');
  return [...new Set<HandoffPermission>(value)];
}

/** Intersect with the session's configured tools. Never add a missing tool. */
export function handoffToolAllowed(scope: readonly HandoffPermission[] | undefined, name: string) {
  if (scope === undefined) return true;
  switch (name) {
    case 'write':
    case 'edit': return scope.includes('write');
    case 'run_shell':
    case 'run_tests':
    case 'start_job': return scope.includes('execute');
    case 'tool_search':
    case 'mcp_call': return scope.includes('external');
    default: return false;
  }
}

/** A fork of an ordinary Work chat is not a delegated child. Check every
 * ancestor, without looking up its messages or inheriting its permissions. */
export function ordinaryLineage(session: Session, get: (id: string) => Session | undefined,
  unavailable: (id: string) => boolean): string[] | undefined {
  const ancestors: string[] = [];
  const visited = new Set<string>();
  let cursor: Session | undefined = session;
  while (cursor) {
    if (visited.has(cursor.id) || cursor.archived || cursor.isChild || cursor.projectDiagnosis ||
        cursor.privateAssignmentHistory || cursor.detachedAssignment || cursor.delegationRoot ||
        cursor.workspace !== session.workspace || unavailable(cursor.id) ||
        (cursor !== session && (cursor.kind !== 'chat' || cursor.taskId || cursor.managed || cursor.takeover))) return;
    visited.add(cursor.id);
    if (cursor.parentId === undefined) return ancestors;
    if (!cursor.parentId) return;
    ancestors.push(cursor.parentId);
    cursor = get(cursor.parentId);
  }
}
