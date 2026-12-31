import type { CompanionView } from '../companion-contract';
import type { PersonalDecision } from '../personal-board-contract';
import type { Message, Task } from '../shared';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';

export function reviewGrant(view: Pick<CompanionView, 'mainProfileId' | 'profiles'> & { prefs: Pick<CompanionView['prefs'], 'modelGrants'> }, groups: MatterGroup[]) {
  if (!groups.some(group => group.tasks.some(task => task.status === 'review' && !task.takeover &&
    !task.projectParticipation?.withdrawn && !['paused', 'cancelled'].includes(task.matterControl?.phase ?? '')))) return;
  const profile = view.profiles.find(p => view.mainProfileId ? p.id === view.mainProfileId : p.active);
  if (!profile) return;
  const grants = view.prefs.modelGrants[profile.identity] ?? [];
  const missing = [!grants.includes('chat') && '对话与附件', !grants.includes('apps') && '应用信息'].filter(Boolean);
  if (missing.length) return { profile: profile.id, missing: missing.join('、') };
}

export function reportTime(value: number | undefined) {
  return value && Number.isSafeInteger(value) && value > 0 && Number.isFinite(new Date(value).getTime()) ? value : undefined;
}

export type MatterIdentity = { id: string; title: string; hint?: string };
export type MatterReport = {
  id: string;
  verification?: ReceiptCard['verification'];
  archived?: boolean;
  version?: number;
  at?: number;
  files: { task: Task; file: TaskFile }[];
  complete: boolean;
};

const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, '');
export const displayName = (path: string) => path.split(/[\\/]/).pop() || '文件';
export const matterName = (matter: MatterIdentity) =>
  matter.hint ? matter.title + ' · ' + matter.hint : matter.title;

// The shared group builder uses the first assignment's title for collisions.
// Personal only disambiguates by stable creation order, never by assignment.
export function personalMatterGroups(groups: MatterGroup[]): MatterGroup[] {
  const families = new Map<string, MatterGroup[]>();
  const visible: MatterGroup[] = [];
  for (const group of groups) {
    const tasks = group.tasks.filter(task =>
      !task.projectParticipation?.withdrawn && !(task.projectParticipation && task.takeover));
    if (!tasks.length && group.tasks.length && !group.record) continue;
    const title = group.record?.title.trim() || tasks.find(task => task.topic.trim())?.topic.trim() ||
      (!group.tasks.length ? group.title.trim() : '') || '未命名事项';
    const item: MatterGroup = { ...group, tasks, title, hint: undefined };
    const key = normalize(title);
    const siblings = families.get(key) ?? [];
    siblings.push(item);
    families.set(key, siblings);
    visible.push(item);
  }
  const created = (g: MatterGroup) => g.record?.created ?? g.tasks.reduce((at, task) => Math.min(at, task.created), g.updated);
  for (const siblings of families.values()) {
    if (siblings.length < 2) continue;
    siblings.sort((a, b) => created(a) - created(b) || a.key.localeCompare(b.key))
      .forEach((item, index) => { item.hint = '第 ' + (index + 1) + ' 项'; });
  }
  return visible;
}

// The worker's title, goal and raw report are never fallback descriptions.
// A recent user note is context, not necessarily the matter's original goal.
export function matterBackground(group: MatterGroup | undefined, messages: readonly Message[] | undefined,
  unavailable?: readonly string[]) {
  if (!group || unavailable?.includes(group.id)) return;
  const record = group.record;
  if (record?.inheritedProject) return;
  const note = !record && group.key === 'matter:' + group.id && messages?.findLast(message =>
    message.role === 'user' && message.taskReference?.kind === 'matter' && message.taskReference.id === group.id);
  if (note && (note.taskOrigin || note.personalTurn?.kind === 'coordination' || note.priorWorkspace ||
    note.replyTo || note.tool || note.error || note.truncated || note.widget)) return;
  const text = (record?.goal ?? (note ? note.text : '')).trim();
  if (!text || text === group.title || text.length > 64 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return;
  if (!record && (/[\\/@`<>{}=]|\d{6}|[A-Za-z0-9_-]{20}|\b(?:task_\w+|api[_ -]?key|password|token)\b|密钥|密码|验证码/iu.test(text) ||
    group.tasks.some(t => t.title && text === t.title.trim() || t.goal && text === t.goal.trim()))) return;
  return { key: group.key, label: record ? '事项背景' : '你上次提到', text };
}

export function decisionSummary(d: PersonalDecision) {
  if (d.state === 'uncertain' || d.compare?.state === 'uncertain') return '请核对上次提交的结果';
  if (d.state === 'submitting') return '正在提交你的决定';
  if (d.kind === 'missing') return d.paths?.length ? '等你补充 ' + d.paths.map(displayName).join('、') : '等你补充资料';
  if (d.kind === 'project') return '请选择这次使用的文件夹';
  if (d.kind === 'conflict') return d.compare ? '请确认如何保留 ' + displayName(d.compare.path) : '请确认文件改动';
  return d.title;
}

export function decisionPrompt(d: PersonalDecision) {
  if (d.state === 'uncertain' || d.compare?.state === 'uncertain')
    return '上次的操作还没有确认结果，请在主对话核对。';
  if (d.state === 'submitting') return '正在提交你的决定，暂时不用重复操作。';
  if (d.kind === 'missing') return '在主对话附上文件，或放回原目录后告诉我。';
  if (d.kind === 'conflict') return '在主对话对比文件，再决定怎么处理。';
  if (d.kind === 'project') return '在主对话确认文件夹，这次只使用你选的位置。';
  return d.chatReply ? '在主对话告诉我你的选择。' : '在主对话查看影响并确认。';
}

// The receipt map is already scoped by reportCards. Join it to the *current*
// task and exact version as well. Never promote arbitrary work files to results.
export function matterReports(
  groups: MatterGroup[],
  reports: ReadonlyMap<string, ReceiptCard[]> | undefined,
  times: ReadonlyMap<string, number>,
) {
  const byTask = new Map<string, { group: MatterGroup; task: Task }>();
  const out = new Map<string, MatterReport[]>();
  for (const group of groups) for (const task of group.tasks) byTask.set(task.id, { group, task });
  reports?.forEach((cards, id) => {
    const found = new Map<string, MatterReport>();
    for (const card of cards) {
      const current = byTask.get(card.task.id);
      if (!current || current.task.sessionId !== card.task.sessionId ||
          current.task.matterId !== card.task.matterId) continue;
      const { group, task } = current;
      const report: MatterReport = found.get(group.key) ?? {
        id, version: card.deliveryVersion, at: reportTime(times.get(id)), files: [], complete: true,
        ...(card.verification && { verification: card.verification }),
      };
      if (card.deliveryVersion !== report.version) report.version = undefined;
      if (card.verification && task.currentRunId && task.currentRunId !== card.runId) report.archived = true;
      if (card.status !== 'done' || card.differences?.length || (card.verification &&
        (card.verification.state !== 'verified' || card.files.some(f => !f.snapshotAvailable)))) report.complete = false;
      found.set(group.key, report);
      if (card.status !== 'done') continue;
      const files = card.presentation ? card.presentation.build.task.id === task.id
        ? card.presentation.files : [] : card.files;
      for (const file of files) {
        if (!file.version || !task.files.some(local => local.sessionId === file.sessionId &&
          local.version === file.version && local.path === file.path && local.at === file.at && local.runId === file.runId)) continue;
        if (report.files.some(other => other.task.id === task.id && other.file.path === file.path &&
          other.file.version === file.version && other.file.sessionId === file.sessionId)) continue;
        report.files.push({ task, file });
      }
    }
    found.forEach((report, key) => {
      const history = out.get(key) ?? [];
      history.push(report);
      out.set(key, history);
    });
  });
  for (const history of out.values()) history.reverse().sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return out;
}

export function matterProgress(group: MatterGroup, asks: PersonalDecision[], latest?: MatterReport) {
  const matterControl = group.tasks.find(task => task.matterControl)?.matterControl;
  if (matterControl?.phase === 'cancelled') return { label: '已取消', text: '这件事已取消。' };
  if (matterControl?.phase === 'paused') return { label: '已暂停', text: '后续安排已暂停。' };
  const first = asks[0];
  if (first) return {
    label: first.state === 'uncertain' ? '待核对' : first.state === 'submitting' ? '提交中'
      : first.kind === 'missing' ? '待补件' : first.chatReply === 'answer' ? '等你答复' : '待确认',
    text: decisionSummary(first),
  };
  const tasks = group.tasks;
  const has = (status: Task['status']) => tasks.some(t => t.status === status);
  // The task can be marked stopped while its current worker is still interrupting.
  // Wait for a matching host acknowledgement before offering to continue.
  if (tasks.some(t => t.pausePending && (t.status === 'running' || t.status === 'stopped')) &&
    !tasks.some(t => t.status === 'running' && !t.pausePending))
    return { label: '正在暂停', text: '正在确认当前进度，请稍候。' };
  if (has('running')) return { label: '进行中', text: '正在处理，结果会在主对话更新。' };
  if (has('waiting')) {
    if (tasks.some(t => t.status === 'waiting' && t.dependencyState === 'blocked'))
      return { label: '待核对', text: '前面的结果还没通过核对，后续安排暂时无法继续。' };
    if (tasks.some(t => t.status === 'waiting' && t.dependencyState === 'waiting'))
      return { label: '等待中', text: '还在等前面的结果，暂时无法继续。' };
    return { label: '等待中', text: '还在等待，暂时没有新结果。' };
  }
  if (has('review') || tasks.some(t => t.needsVerification || t.reviewInterrupted))
    return { label: '待核对', text: '结果还需核对。' };
  if (tasks.some(t => t.status === 'stopped' && t.pausedByOwner))
    return { label: '已暂停', text: '可在主对话告诉我继续。' };
  if (has('paused')) return { label: '已暂停', text: '需要继续时，在主对话告诉我。' };
  if (has('scheduled')) return { label: '已安排', text: '已安排，尚未开始。' };
  if (latest?.archived) return { label: '待核对', text: '旧版已保留，当前要求还需重新核对。' };
  if (latest?.verification && !latest.complete) {
    const check = latest.verification;
    return { label: check.state === 'missing' ? '待补件' : check.state === 'choice' ? '待确认' : '待核对',
      text: check.limitations[0] || check.nextStep || '还有内容未核对，请查看原汇报。' };
  }
  if (has('failed') || has('missed') || latest && !latest.complete)
    return { label: '需查看', text: '还有内容未完成，可在主对话了解原因。' };
  if (has('stopped') || has('cancelled')) return { label: '已停止', text: '本次处理已停止。' };
  if (tasks.length ? tasks.every(t => t.status === 'done') : group.record?.status === 'done') {
    const files = latest?.files.map(({ file }) => displayName(file.path));
    return { label: '已完成', text: latest?.verification?.conclusion || (files?.length ? '结果在 ' + files.join('、') :
      latest ? '可回到主对话查看原汇报。' : '这件事已完成。') };
  }
  return group.record?.status === 'doing' ? { label: '进行中', text: '正在处理这件事。' } :
    { label: '未开始', text: '可在主对话补充要求。' };
}

export function personalMatches(query: string, ...visible: string[]) {
  const text = normalize(visible.join('\n'));
  return query.trim().split(/\s+/).every(term => text.includes(normalize(term)));
}
