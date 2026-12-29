import { safeReadTargetPath, type Message } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';

/** Never let stale output appear after a question that produced no files. */
export function latestTurnStart(messages: Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') return i;
    if (message.backgroundStart !== undefined) {
      let first = i;
      while (first > 0 && messages[first - 1].backgroundStart === message.backgroundStart) first--;
      return first;
    }
  }
  return messages.length;
}

// Only finalized project integrations can supplement direct write/edit receipts.
// A directory has no published file identity. Never turn a retained candidate,
// a command's stdout or a path in another project's history into a file link.
export function commandFiles(row: Message) {
  const batch = row.projectChange;
  if (row.role !== 'tool' || row.error || row.running || row.priorWorkspace ||
      (row.outcome && row.outcome !== 'ok') || batch?.status !== 'integrated' ||
      !batch.integratedVersion || !Array.isArray(batch.changes)) return [];
  return batch.changes.filter(change => safeReadTargetPath(change.path) && change.after && change.afterIdentity);
}

export function turnOutputs(messages: Message[]) {
  const outputs = new Map<string, string>();
  for (const row of messages.slice(latestTurnStart(messages))) {
    if (isAppliedFileChange(row) && !outputs.has(row.file))
      outputs.set(row.file, row.beforeHash === null ? '已生成' : '已修改');
    for (const file of commandFiles(row))
      if (!outputs.has(file.path)) outputs.set(file.path, file.before === null ? '已生成' : '已修改');
  }
  return outputs;
}
