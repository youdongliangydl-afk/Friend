import { safeReadTargetPath, type Message, type Pending } from '../shared';
import { toolName, toolStatus, toolFailed } from './progress';
import { isAppliedFileChange } from './workbench-diff-model';

export function traceOperations(messages: readonly Message[]) {
  const counts = new Map<string, number>();
  for (const message of messages) {
    const label = toolName(message.tool);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label} ${count} 次`).join('，');
}

// The overview counts distinct files with successful receipts and keeps other
// statuses as separate operation counts in first-seen order.
export function traceOverview(messages: readonly Message[], pending?: Pending[]) {
  const groups = new Map<string, { count: number; files?: Set<string> }>();
  for (const message of messages) {
    const status = toolStatus(message, pending);
    const read = message.tool === 'read' && !!message.file && status === '已完成';
    const changed = isAppliedFileChange(message);
    const label = read
      ? '查看'
      : changed
        ? '已编辑'
        : toolName(message.tool) + (status === '已完成' ? '' : status);
    let group = groups.get(label);
    if (!group) {
      group = { count: 0, files: read || changed ? new Set<string>() : undefined };
      groups.set(label, group);
    }
    group.count++;
    if (message.file) group.files?.add(message.file);
  }
  return [...groups]
    .map(([label, group]) =>
      group.files ? `${label} ${group.files.size} 个文件` : `${label} ${group.count} 次`,
    )
    .join('，');
}

export function traceActivity(messages: readonly Message[], pending: Pending[]) {
  const running = messages.filter((message) => message.running);
  const statuses = running.map((message) => toolStatus(message, pending));
  const waitingIndex = statuses.findIndex((status) => status !== '进行中');
  const active = running[Math.max(0, waitingIndex)];
  const waiting = waitingIndex !== -1 ? statuses[waitingIndex] : undefined;
  return {
    active,
    waiting,
    failures: messages.filter(toolFailed).length,
    stop: messages.findLast((message) => message.error && toolStatus(message) !== '失败'),
  };
}

// Only use the public tool receipt and approval fields. Pi's private thinking is absent here.
export function traceTarget(message: Message, pending?: Pending): string | undefined {
  if (pending?.target) return pending.risk === 'execute' ? pending.detail : pending.target;
  if (pending?.title) return pending.title;
  if (message.file) return message.file;
  const targetPath = message.targetPath;
  if (
    message.role === 'tool' &&
    message.tool === 'read' &&
    message.error === true &&
    safeReadTargetPath(targetPath)
  )
    return targetPath;
  // Large receipts may contain entire files; avoid parsing them just to build a short label.
  if (message.text.length <= 128_000 && message.text.trimStart().startsWith('{')) {
    try {
      const record: Record<string, unknown> = JSON.parse(message.text);
      for (const key of ['query', 'command', 'url', 'finalUrl', 'path', 'target', 'cwd']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value;
      }
    } catch {
      // Older tools may return plain text; no reliable target is available there.
    }
  }
  if (message.sources?.length === 1 && !['web_search', 'academic_search'].includes(message.tool ?? '')) {
    const source = message.sources[0];
    return source.url;
  }
}

// The latest turn whose question has reached the upper portion of this scroll region.
export function activeTurn(tops: readonly number[], threshold: number, atBottom: boolean): number {
  if (atBottom) return tops.length - 1;
  let low = 0,
    high = tops.length;
  while (low < high) {
    const index = Math.floor((low + high) / 2);
    if (tops[index] <= threshold) low = index + 1;
    else high = index;
  }
  return tops.length ? Math.max(0, low - 1) : -1;
}
