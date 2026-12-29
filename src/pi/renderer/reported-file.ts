import type { Task, View } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';

interface Destination {
  sessionId: string;
  path: string;
  version?: string;
}

/** Resolve a Markdown link against the exact file version available when the answer was written. */
export function reportedFile(
  view: View,
  tasks: Task[],
  path: string,
  messageId?: string,
): Destination | undefined {
  const { session, messages } = view;
  const index = messageId ? messages.findIndex((m) => m.id === messageId) : messages.length;
  if (index < 0) return;
  const origin = messages[index];
  if (session.kind !== 'assistant') {
    // An old receipt can open its own frozen snapshot, but neither an answer
    // nor a path lookup may rebind a line reference across workspace moves.
    if (origin?.priorWorkspace && origin.role !== 'tool') return;
    const version =
      origin?.role === 'tool'
        ? messageId
        : messages.slice(0, index).findLast((m) => m.file === path && isAppliedFileChange(m))?.id;
    return { sessionId: session.id, path, version };
  }
  // Only actual manager tool receipts can disambiguate same-named deliveries across projects.
  const refs = new Set<string>();
  for (let i = index - 1; i >= 0 && messages[i].role !== 'user'; i--) {
    const item = messages[i];
    if (item.role !== 'tool' || item.error || !item.tool?.startsWith('task_')) continue;
    try {
      const info = JSON.parse(item.text);
      if (typeof info?.taskId === 'string') refs.add(info.taskId);
    } catch {
      /* Invalid receipts confer no access. */
    }
  }
  const options = tasks.flatMap((task) => {
    if (refs.size && !refs.has(task.id)) return [];
    // Some providers prefix the relative path with the worker's workspace id.
    // Do not strip arbitrary directories or try to open an unverified path.
    const prefix = task.workspace?.split('/').pop();
    const file = task.files
      .filter(
        (f) =>
          f.sessionId === task.sessionId &&
          (f.path === path || (!!prefix && prefix === task.sessionId && path === prefix + '/' + f.path)) &&
          f.version &&
          (!origin || f.at <= origin.at),
      )
      .sort((a, b) => b.at - a.at)[0];
    return file ? [file] : [];
  });
  return options.length === 1 ? options[0] : undefined;
}
