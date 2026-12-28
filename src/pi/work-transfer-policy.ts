import { isAbsolute, relative, sep } from 'node:path';
import type { Session } from './shared';

function inside(path: string, root: string) {
  const tail = relative(root, path);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

function ordinary(s: Session) {
  return s.kind === 'chat' && !s.archived && !s.temporary && !s.isChild &&
    !s.taskId && !s.managed && !s.delegationRoot && !s.takeover &&
    !s.projectDiagnosis && !s.privateAssignmentHistory && !s.detachedAssignment && !s.reclaimedFork &&
    !s.parentId && !s.sideHistoryEnd;
}

/** A drag may join only disjoint, already-open Work projects. The host also
 * binds both directories by identity before it persists the move. */
export function assertTransferPair(
  source: Session, target: string | null, sessions: Iterable<Session>, data: string,
) {
  if (!ordinary(source))
    throw Error('只能拖动普通项目中的独立会话。');
  const from = source.workspace;
  if (!target || !isAbsolute(target) || !isAbsolute(from))
    throw Error('请拖到已打开的本地项目。');
  for (const path of [from, target]) {
    for (const reserved of [data, data + ' Projects']) {
      if (inside(path, reserved) || inside(reserved, path))
        throw Error('不能拖到应用资料目录、临时目录或助理项目。');
    }
  }
  if (inside(from, target) || inside(target, from))
    throw Error('两个项目目录不能相同或互相包含。可使用「切换项目」仅保留新项目。');
  for (const other of sessions)
    if (other.workspace === target && ordinary(other)) return;
  throw Error('目标项目不再可用，请从项目列表重新选择。');
}
