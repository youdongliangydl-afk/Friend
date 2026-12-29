import type { CompanionPrefs, DataKind, Goal, PortableFile, PortableMatter } from './companion-contract';
import type { PortableMessage } from './companion-data-conversation';
import type { TextNote } from './text-memory-types';

export type PersonalProfile = Pick<CompanionPrefs, 'name'|'role'|'recentGoal'|'focus'|'exclude'>;

/** Render only the already filtered and redacted portable records, never live source objects. */
export function readableCopy(data: {
  created: number;
  memories: TextNote[];
  profile?: PersonalProfile;
  conversation: PortableMessage[];
  goals: Goal[];
  matters: PortableMatter[];
}, kinds: DataKind[]) {
  const date = (at: number) => new Date(at).toLocaleString('zh-CN', {hour12:false});
  const lines = ['Friend · 个人助理副本', date(data.created), '仅供阅读。恢复助理资料请使用备份文件。'];
  const section = (name: string) => lines.push('', '—— ' + name + ' ——');
  const appendFiles = (files: PortableFile[]) => {
    for (const file of files) lines.push('文件 · ' + file.name, file.body ?? '请另存原件');
  };
  if (kinds.includes('memories')) {
    section(`助理记忆 · ${data.memories.length} 条`);
    for (const note of data.memories) lines.push('', note.topic, note.text);
    if (data.profile) {
      const { name, role, recentGoal, focus, exclude } = data.profile;
      section('个人资料与关注规则');
      if (name) lines.push('称呼 · ' + name);
      if (role) lines.push('身份 · ' + role);
      if (recentGoal) lines.push('近期目标 · ' + recentGoal);
      for (const item of focus) lines.push('重点关注 · ' + item);
      for (const item of exclude) lines.push('不再推荐 · ' + item);
    }
  }
  if (kinds.includes('conversation')) {
    section(`主对话 · ${data.conversation.length} 条`);
    for (const message of data.conversation) {
      lines.push('', (message.role === 'user' ? '我' : 'Friend') + ' · ' + date(message.at), message.text);
      for (const material of message.materials ?? []) lines.push('附件 · ' + material.name, material.text ?? '请另存原件');
    }
  }
  if (kinds.includes('matters')) {
    section(`事项与成果 · ${data.matters.length} 项`);
    for (const matter of data.matters) {
      lines.push('', matter.title + ' · ' + date(matter.created), matter.goal);
      for (const task of matter.tasks) {
        lines.push('任务 · ' + task.title, task.goal, task.summary);
        for (const run of task.runs) lines.push(date(run.at), run.summary);
        appendFiles(task.files);
      }
      for (const report of matter.reports) {
        lines.push('成果 · ' + report.title, report.summary);
        if (report.body) lines.push(report.body);
        appendFiles(report.files ?? []);
      }
    }
    section(`长期目标 · ${data.goals.length} 项`);
    for (const goal of data.goals) {
      lines.push('', goal.title, goal.progress, goal.next);
      for (const stage of goal.stages) lines.push((stage.done ? '已完成 · ' : '阶段 · ') + stage.title, ...stage.tasks);
      for (const entry of goal.progressLog ?? []) lines.push(date(entry.at), entry.text);
      for (const entry of goal.planChanges ?? []) lines.push(date(entry.at), entry.reason, entry.summary);
      for (const result of goal.results) lines.push(result.title, result.body);
    }
  }
  return lines.join('\n') + '\n';
}
