import type { Session, Settings, Task } from '../shared';
import { getAgentProfiles } from '../agent-profiles';
import { delegationProfile } from '../delegation-profile';
import { draftDelivery, matterLabel, type MatterGroup } from './assistant-desk';

export type MentionOption = {
  key: string;
  group: string;
  label: string;
  detail?: string;
  kind: 'file' | 'agent' | 'bot' | 'skill' | 'matter' | 'task' | 'delivery' | 'local' | 'conversation' | 'wholeConversation';
  value: string;
};

// Use the text through the caret. ASCII mailbox names and embedded @ stay literal.
export function mentionAtCaret(prefix: string) {
  const match = /(?:^|[\s\p{Script=Han}，。；：、！？（）【】《》“”‘’「」『』…—])@([^\s@]*)$/u.exec(prefix);
  return match && {start: prefix.length - match[1].length - 1, search: match[1]};
}

export function attachmentProject(s: Pick<Session, 'kind' | 'workspace' | 'delegationRoot'>) {
  return (s.kind === 'assistant' && s.delegationRoot) || s.workspace;
}

// Match only literal project references. A basename, a case-folded name or
// an unverified relative traversal is not evidence that two files are equal.
// Never synthesize an absolute pick: only the native picker can approve it.
export function mergeDraftPaths(project: string, paths: readonly string[]) {
  const keep = new Map<string, string>();
  for (const path of paths) {
    const absolute = path.startsWith('/');
    const key = absolute || !path || path.split('/').some(p => !p || p === '.' || p === '..')
      ? path : project.replace(/\/$/, '') + '/' + path;
    if (!keep.has(key) || absolute) keep.set(key, path);
  }
  return [...keep.values()];
}

const FILE_LIMIT = 8;
const GROUP_LIMIT = 5;

const fold = (value: string) => value.normalize('NFKC').toLowerCase();

function queryTerms(query: string) {
  return fold(query.trim()).split(/\s+/).filter(Boolean);
}

function matches(haystack: string, terms: string[]) {
  if (!terms.length) return true;
  const text = fold(haystack);
  return terms.every((term) => text.includes(term));
}

export function botMentionOptions(
  members: readonly Pick<import('../bots-contract').Bot, 'id' | 'name' | 'duty'>[], query: string,
): MentionOption[] {
  const terms = queryTerms(query);
  return members.filter(bot => matches(bot.name + '\n' + bot.duty, terms)).map(bot => ({
    key: 'bot:' + bot.id, group: '讨论组成员', label: bot.name, detail: bot.duty,
    kind: 'bot', value: bot.id,
  }));
}

function basename(path: string) {
  const clean = path.replace(/\/+$/, '');
  const start = clean.lastIndexOf('/');
  return start < 0 ? clean : clean.slice(start + 1);
}

const fileOption = (path: string): MentionOption => ({
  key: 'file:' + path,
  group: '项目文件',
  label: path,
  kind: 'file',
  value: path,
});

function rankFilePaths(paths: string[], query: string): string[] {
  const needle = fold(query.trim());
  const terms = queryTerms(query);
  const rows = paths
    .filter((path) => matches(path, terms))
    .map((path, index) => {
      const name = fold(basename(path));
      const full = fold(path.replace(/\/+$/, ''));
      const exact = !!needle && (name === needle || full === needle);
      const prefix = !!needle && (name.startsWith(needle) || full.startsWith(needle));
      return { path, index, rank: exact ? 0 : prefix ? 1 : 2 };
    });
  return rows.sort((a, b) => a.rank - b.rank || a.index - b.index).map(({ path }) => path);
}

// Paths are relative to the workspace root, so a folder query only shows its direct
// children; folders missing from the list are derived from deeper entries.
function slashFileOptions(paths: string[], query: string): MentionOption[] {
  const cut = query.lastIndexOf('/');
  const prefix = fold(query.slice(0, cut)).split('/').filter(Boolean);
  const fragment = fold(query.slice(cut + 1));
  const seen = new Set<string>();
  const rows: { label: string; rank: number; index: number }[] = [];
  for (const path of paths) {
    const segments = path.replace(/\/+$/, '').split('/');
    if (segments.length <= prefix.length) continue;
    if (prefix.some((segment, i) => fold(segments[i]) !== segment)) continue;
    const name = fold(segments[prefix.length]);
    if (fragment && !name.includes(fragment)) continue;
    const label =
      segments.length === prefix.length + 1 ? path : segments.slice(0, prefix.length + 1).join('/') + '/';
    const key = fold(label.replace(/\/+$/, ''));
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const rank = !fragment || name === fragment ? 0 : name.startsWith(fragment) ? 1 : 2;
    rows.push({ label, rank, index: rows.length });
  }
  return rows
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, FILE_LIMIT)
    .map(({ label }) => fileOption(label));
}

function fileOptions(paths: string[], query: string): MentionOption[] {
  const list = [...new Set((paths ?? []).filter((path) => typeof path === 'string' && path))];
  const q = query.trim();
  if (!q) return list.slice(0, FILE_LIMIT).map(fileOption);
  if (q.includes('/')) return slashFileOptions(list, q);
  return rankFilePaths(list, q).slice(0, FILE_LIMIT).map(fileOption);
}

function matterSearchText(group: MatterGroup) {
  return [
    matterLabel(group),
    group.title,
    group.hint ?? '',
    group.record?.goal ?? '',
    ...(group.tasks ?? []).flatMap((task) => [
      task.title,
      task.topic,
      task.goal,
      ...(task.files ?? []).map((file) => file.path),
    ]),
  ].join('\n');
}

function taskSearchText(task: Task, group: MatterGroup) {
  return [
    task.title,
    task.topic,
    task.goal,
    group.title,
    group.key.startsWith('matter:') ? matterLabel(group) : '',
    ...(task.files ?? []).map((file) => file.path),
  ].join('\n');
}

function assistantGroups(groups: MatterGroup[], terms: string[]) {
  const matters: MentionOption[] = [];
  for (const group of groups) {
    if (!group.key.startsWith('matter:')) continue;
    if (!matches(matterSearchText(group), terms)) continue;
    matters.push({
      key: group.key,
      group: '事项',
      label: matterLabel(group),
      kind: 'matter',
      value: group.key,
    });
    if (matters.length === GROUP_LIMIT) break;
  }

  const collected: { task: Task; group: MatterGroup }[] = [];
  const seenTasks = new Set<string>();
  for (const group of groups) {
    for (const task of group.tasks ?? []) {
      if (seenTasks.has(task.id)) continue;
      seenTasks.add(task.id);
      collected.push({ task, group });
    }
  }

  const tasks: MentionOption[] = [];
  for (const { task, group } of collected) {
    if (!matches(taskSearchText(task, group), terms)) continue;
    const detail = group.key.startsWith('matter:')
      ? matterLabel(group)
      : group.title !== task.title
        ? group.title
        : undefined;
    tasks.push({
      key: 'task:' + task.id,
      group: '任务',
      label: task.title,
      ...(detail ? { detail } : {}),
      kind: 'task',
      value: task.id,
    });
    if (tasks.length === GROUP_LIMIT) break;
  }

  const deliveries: MentionOption[] = [];
  const seenDelivery = new Set<string>();
  for (const { task, group } of collected) {
    const latest = new Map<string, Task['files'][number]>();
    for (const file of (task.files ?? []).slice().sort((a, b) => b.at - a.at)) {
      if (!latest.has(file.path)) latest.set(file.path, file);
    }
    const matterText = group.key.startsWith('matter:') ? matterLabel(group) : undefined;
    for (const file of latest.values()) {
      // Only the newest version for a task and path is eligible. Never fall back to an older snapshot.
      if (!file.version || file.snapshotAvailable === false) continue;
      const text = [file.path, basename(file.path), task.title, task.topic, matterText ?? ''].join('\n');
      if (!matches(text, terms)) continue;
      const reference = draftDelivery(task.id, file);
      if (seenDelivery.has(reference)) continue;
      seenDelivery.add(reference);
      const detail = [task.title, matterText].filter(Boolean).join(' · ');
      deliveries.push({
        key: reference,
        group: '交付文件',
        label: file.path,
        ...(detail ? { detail } : {}),
        kind: 'delivery',
        value: reference,
      });
      if (deliveries.length === GROUP_LIMIT) break;
    }
    if (deliveries.length === GROUP_LIMIT) break;
  }

  return [...matters, ...tasks, ...deliveries];
}

function agentOptions(settings: Settings, profileId: string | undefined, terms: string[], workspace?: string) {
  const rows = getAgentProfiles(settings)
    .map((agent, index) => {
      try {
        delegationProfile(settings, { agentId: agent.id }, profileId, workspace);
      } catch {
        return undefined;
      }
      if (!matches(agent.name + '\n' + agent.id, terms)) return undefined;
      const bound = agent.profileId
        ? settings.profiles.find((profile) => profile.id === agent.profileId)
        : undefined;
      const detail = agent.profileId ? bound?.model || '跟随当前模型' : '跟随当前模型';
      const option: MentionOption = {
        key: 'agent:' + agent.id,
        group: '子 Agent',
        label: agent.name,
        detail,
        kind: 'agent',
        value: agent.id,
      };
      return { option, pinned: agent.pinned, index };
    })
    .filter((row): row is NonNullable<typeof row> => !!row)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.index - b.index)
    .slice(0, GROUP_LIMIT)
    .map(({ option }) => option);
  return rows;
}

function skillOptions(skills: string[], terms: string[], query: string) {
  const seen = new Set<string>();
  const needle = fold(query.trim());
  const rows: { option: MentionOption; rank: number; index: number }[] = [];
  let index = 0;
  for (const raw of skills ?? []) {
    if (typeof raw !== 'string') continue;
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (!matches(name, terms)) continue;
    const rank = needle && fold(name) === needle ? 0 : 1;
    rows.push({
      option: { key: 'skill:' + name, group: '技能', label: name, kind: 'skill', value: name },
      rank,
      index: index++,
    });
  }
  return rows
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, GROUP_LIMIT)
    .map(({ option }) => option);
}

export function mentionOptions(input: {
  query: string;
  paths: string[];
  settings: Settings;
  skills: string[];
  delegate: boolean;
  profileId?: string;
  workspace?: string;
  groups?: MatterGroup[];
  filesOnly?: boolean;
}): MentionOption[] {
  const query = (input.query ?? '').trim();
  if (input.filesOnly || query.includes('/')) return fileOptions(input.paths, query);

  const terms = queryTerms(query);
  const options: MentionOption[] = [];
  if (input.groups?.length) options.push(...assistantGroups(input.groups, terms));
  options.push(...fileOptions(input.paths, query));
  if (input.delegate) options.push(...agentOptions(input.settings, input.profileId, terms, input.workspace));
  options.push(...skillOptions(input.skills, terms, query));
  if (!query || matches('添加本地文件', terms)) {
    options.push({
      key: 'local:add',
      group: '添加文件',
      label: '添加本地文件',
      kind: 'local',
      value: 'local',
    });
  }

  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.key)) return false;
    seen.add(option.key);
    return true;
  });
}
