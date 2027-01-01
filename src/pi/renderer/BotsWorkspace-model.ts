import type { BotFile, BotGroup, BotJob } from '../bots-contract';

export const avatars = [
  { color: '#ac5623', label: '橙色 · 日程', icon: 'schedule' },
  { color: '#178466', label: '绿色 · 表格', icon: 'plan' },
  { color: '#7653ba', label: '紫色 · 创作', icon: 'compose' },
  { color: '#3e70ae', label: '蓝色 · 阅读', icon: 'file' },
] as const;

export const statuses: Record<BotGroup['status'], string> = {
  idle: '', discussing: '讨论中', deciding: '等你决定',
  executing: '执行中', paused: '已暂停', failed: '执行失败',
};

export const jobStatuses: Record<BotJob['state'], string> = {
  queued: '待开始', running: '执行中', done: '已完成', failed: '失败',
};

export function fileVersions(files: BotFile[], selected?: BotFile) {
  if (!selected) return [];
  return files.filter(file => file.name === selected.name)
    .sort((a, b) => b.version - a.version || b.at - a.at);
}

export function latestFiles(files: BotFile[]) {
  const latest = new Map<string, BotFile>();
  for (const file of files) {
    const previous = latest.get(file.name);
    if (!previous || file.version > previous.version || (file.version === previous.version && file.at > previous.at)) {
      latest.set(file.name, file);
    }
  }
  return [...latest.values()];
}

export function botError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '').trim() || fallback;
}
