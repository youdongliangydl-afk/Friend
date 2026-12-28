import { safeReadTargetPath, type Message, type Session } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';

export function workProject(session?: Session) {
  return ordinaryWorkDisplay(session) && !session?.parentId;
}

// Forks share the user-owned Work surfaces. This does not grant permission to
// use the parent's tools, sessions, or voice. Always use the fork's own View.
export function ordinaryWorkDisplay(session?: Session) {
  return (
    !!session &&
    session.kind === 'chat' &&
    !session.isChild &&
    !session.privateAssignmentHistory &&
    !session.taskId &&
    !session.projectDiagnosis &&
    !session.detachedAssignment &&
    !session.managed &&
    !session.takeover &&
    !session.delegationRoot &&
    !session.archived
  );
}

export function htmlPath(path?: string): path is string {
  return safeReadTargetPath(path) && !path.includes(':') && /\.html?$/i.test(path);
}

// Only use the before image of the *last* successful write to this exact
// workspace path. Don't look past a later write with an incomplete receipt.
export function htmlChanges(messages: Message[]) {
  const latest = new Map<string, Message>();
  for (const m of messages) {
    if (!isAppliedFileChange(m) || !htmlPath(m.file)) continue;
    latest.delete(m.file);
    latest.set(m.file, m);
  }
  return new Map(Array.from(latest).reverse());
}
export function beforePreview(receipt: Message | undefined, disk: { text: string; hash?: string }) {
  if (
    !receipt ||
    !isAppliedFileChange(receipt) ||
    !['write', 'edit'].includes(receipt.tool ?? '') ||
    receipt.truncated ||
    receipt.hash !== receipt.afterHash ||
    typeof receipt.after !== 'string' ||
    !receipt.before ||
    !receipt.beforeHash
  ) {
    return { reason: '没有该文件的完整修改前记录。新建文件和终端写入可能没有快照。' };
  }
  if (!disk.hash || disk.hash !== receipt.afterHash || disk.text !== receipt.after) {
    return { reason: '磁盘文件与最近一次修改不一致，已停用前后对照。' };
  }
  return { text: receipt.before };
}

// Only walk consecutive receipts for the exact same file. A gap means that
// another editor, a command, or a different workspace may have intervened.
export function earlierEdits(messages: Message[], path: string, latest?: Message) {
  if (!latest || !latest.beforeHash || !latest.before) return [];
  const history: Message[] = [];
  let next = latest;
  for (let i = messages.lastIndexOf(latest) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.file !== path || m.role !== 'tool' || !m.applied) continue;
    if (
      !isAppliedFileChange(m) ||
      m.tool !== 'edit' ||
      m.truncated ||
      !m.before ||
      !m.beforeHash ||
      !m.afterHash ||
      m.afterHash !== next.beforeHash ||
      m.after !== next.before ||
      m.hash !== m.afterHash
    )
      break;
    history.push(m);
    next = m;
  }
  return history;
}
