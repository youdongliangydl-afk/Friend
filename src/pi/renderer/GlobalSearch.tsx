import { aliasKey, readAliases } from './profile-labels';
import { agentFields } from '../agent-profiles';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import { desktopPrefs } from '../preferences';
import { shortcutLabel, type ShortcutId } from '../shortcuts';
import type { SearchHit, Session, Snapshot } from '../shared';
import { loadOrganization, projectName as sidebarProjectName } from './sidebar-organization';
import { sections, searchableFields, shortcutFields, type SettingsTarget } from './SettingsPanel';
import type { PersonalDecision } from '../personal-board-contract';
import type { ProductMode } from './product-workspace-mode';
import type { AssistantWorkController } from './use-assistant-work';
import { executionLocation, personalSearchItems, workSearch, type WorkLocation } from './assistant-work-model';
import { excerpt, type MainIndex } from './handoff-projection';
import { fileKey, fileSources, indexWorkFiles, projectSessions, type FileIndex, type WorkFile, WorkVisits } from './work-search';
import './global-search.css';
import './handoff-search.css';

// This filter value is not a filesystem key. Never pass it to an ordinary
// project, session selection or message-search API.
const assistantFilter = '\0friend:assistant-work';

const tabs = [
  ['all', '全部'],
  ['project', '项目'],
  ['chat', '会话'],
  ['file', '文件'],
  ['command', '命令'],
  ['plugin', '插件 · 技能'],
] as const;
export type SearchTab = (typeof tabs)[number][0];
export type PaletteAction =
  | { type: 'session'; id: string; term?: string; messageId?: string; project?: string }
  | { type: 'command'; id: ShortcutId | 'schedule' }
  | { type: 'terminalTasks' | 'skills' }
  | ({ type: 'file' } & WorkFile)
  | { type: 'setting'; target: SettingsTarget }
  | { type: 'matter'; id: string; reportId?: string };
type Item = {
  id: string;
  group: string;
  title: string;
  detail?: string;
  resume?: string;
  readOnly?: true;
  provenance?: string;
  meta?: string;
  path?: string;
  icon: IconName;
  action: PaletteAction | { type: 'assistantWork'; location?: WorkLocation } | { type: 'project'; workspace: string };
};
const formatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const dateOf = (at: number) => (Number.isFinite(new Date(at).valueOf()) ? formatter.format(at) : '');
const projectOf = (s: Session) =>
  s.kind === 'assistant' ? 'assistant' : s.temporary ? 'temporary' : s.workspace;
const folderOf = (key: string) =>
  key
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || key;
const isSpecialProject = (key: string) => key === 'temporary' || key === 'assistant' || key === assistantFilter;
function Match({ text, term }: { text: string; term: string }) {
  if (!term) return text;
  const pattern = new RegExp('(' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'iu');
  return (
    <>{text.split(pattern).map((piece, index) => (index % 2 ? <mark key={index}>{piece}</mark> : piece))}</>
  );
}
interface Props {
  snapshot: Snapshot;
  assistantWork?: AssistantWorkController;
  mode?: ProductMode;
  decisions?: PersonalDecision[];
  readableText?: MainIndex;
  start: SearchTab;
  current?: Session;
  visits?: WorkVisits;
  canBack: boolean;
  canForward: boolean;
  onPick: (action: PaletteAction) => void;
  onClose: () => void;
}
export function GlobalSearch(props: Props) {
  const [localVisits] = useState(() => new WorkVisits());
  const mode = props.mode ?? (props.snapshot.assistantId ? 'personal' : 'work');
  // No stale query, selection or completed scan crosses modes or identities.
  return <SearchPalette {...props} visits={props.visits ?? localVisits} mode={mode}
    key={JSON.stringify([mode, props.snapshot.assistantId, props.assistantWork?.ownerId])} />;
}

function SearchPalette({ snapshot, mode, assistantWork, decisions, readableText, start, current, visits, onPick, onClose, canBack, canForward }: Props & { visits: WorkVisits }) {
  const personal = mode === 'personal';
  const project = !personal && assistantWork?.enabled ? assistantWork : undefined;
  const [tab, setTab] = useState<SearchTab>(start);
  const [filters, setFilters] = useState(false),
    [archived, setArchived] = useState(false),
    [picked, setPicked] = useState<string[]>([]),
    [projectOpen, setProjectOpen] = useState(false),
    [projectTerm, setProjectTerm] = useState('');
  const [titlesOnly, setTitlesOnly] = useState(false);
  const [query, setQuery] = useState('');
  const term = query.trim(),
    needle = term.toLowerCase();
  const [cursor, setCursor] = useState('');
  const [chooser, setChooser] = useState<{ workspace: string; previous: boolean }>();
  const [retry, setRetry] = useState(0);
  const [scan, setScan] = useState<{
    key: string;
    hits: SearchHit[];
    skipped: number;
    busy: boolean;
    failed?: boolean;
  }>();
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null),
    projectButton = useRef<HTMLButtonElement>(null),
    projectPop = useRef<HTMLDivElement>(null),
    projectSearch = useRef<HTMLInputElement>(null),
    popEscRef = useRef(false);
  const prefs = desktopPrefs(snapshot.settings);
  const aliases = useMemo(() => readAliases(), []);
  const organization = useMemo(() => loadOrganization().state, []);
  const labelOf = (key: string) =>
    key === 'temporary'
      ? '临时会话'
      : key === 'assistant' || key === assistantFilter
        ? '个人助理'
        : sidebarProjectName(organization, key);
  const [limit, setLimit] = useState(40);
  const sessions = useMemo(
    () =>
      (personal ? [] : snapshot.sessions)
        .filter((s) => (archived || !s.archived) && (!picked.length || picked.includes(projectOf(s))))
        .sort((a, b) => b.updated - a.updated),
    [personal, snapshot.sessions, archived, picked],
  );
  function pick({ id, action }: Item) {
    if (action.type === 'project') {
      const target = visits.projectLanding(action.workspace, sessions);
      if (target.type === 'open') {
        visits.remember(id);
        onPick({ type: 'session', id: target.session.id, project: action.workspace });
      } else {
        setChooser({ workspace: action.workspace, previous: target.previous });
        setCursor('');
        setLimit(40);
        if (list.current) list.current.scrollTop = 0;
        input.current?.focus();
      }
      return;
    }
    if (!personal) {
      if (action.type === 'file') visits.rememberFile(action);
      else visits.remember(id);
    }
    if (action.type !== 'assistantWork') return onPick(action);
    if (project) {
      project.open(action.location);
      onClose();
    }
  }
  function cancelChooser() {
    if (!chooser) return;
    setCursor('project:' + chooser.workspace);
    setChooser(undefined);
    input.current?.focus();
  }
  const projectMap = new Map<string, number>();
  if (project) projectMap.set(assistantFilter, project.index?.items.length ?? 0);
  for (const s of personal ? [] : snapshot.sessions)
    if (archived || !s.archived) {
      const p = projectOf(s);
      projectMap.set(p, (projectMap.get(p) ?? 0) + 1);
    }
  const projects = [...projectMap.keys()];
  const pathParts = (key: string) =>
    key
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .filter(Boolean);
  const projectSuffix = (key: string) => {
    if (isSpecialProject(key)) return '';
    const others = projects.filter((q) => q !== key && !isSpecialProject(q) && labelOf(q) === labelOf(key));
    if (!others.length) return '';
    const own = pathParts(key);
    const tails = others.map((q) => pathParts(q));
    for (let n = 1; n <= own.length; n++) {
      const tail = own.slice(-n);
      if (
        !tails.some(
          (parts) => parts.length >= n && tail.every((seg, i) => parts[parts.length - n + i] === seg),
        )
      )
        return tail.join('/');
    }
    return key;
  };
  const names = new Map<string, string>();
  const projectMetaName = (key: string) => {
    const existing = names.get(key);
    if (existing) return existing;
    const suffix = projectSuffix(key);
    const name = suffix ? labelOf(key) + ' · ' + suffix : labelOf(key);
    names.set(key, name);
    return name;
  };
  const projectNeedle = projectTerm.trim().toLowerCase();
  const filteredProjects = projects.filter(
    (p) =>
      !projectNeedle || [labelOf(p), folderOf(p), p].some((v) => v.toLowerCase().includes(projectNeedle)),
  );
  const source = !personal && (tab === 'all' || tab === 'chat');
  const hasProjectFilter = picked.length > 0;
  const recent = !personal && !term && tab === 'all' && !hasProjectFilter && !archived;
  const includeFiles = !personal && (tab === 'all' || tab === 'file');
  const sources = includeFiles && term ? fileSources(sessions, current) : [];
  // Names don't depend on the search text. Reuse the listing across keystrokes while the
  // eligible project set is unchanged, and ignore late IPC responses from a prior scope.
  const sourceKey = sources.length ? JSON.stringify(sources) : '';
  const [catalog, setCatalog] = useState<{ key: string; index: FileIndex }>();
  useEffect(() => {
    if (!sourceKey) return;
    let stopped = false;
    const timer = setTimeout(async () => {
      const index = await indexWorkFiles(JSON.parse(sourceKey), (id, dir) => window.friendPi.list(id, dir), () => stopped);
      if (!stopped) setCatalog({ key: sourceKey, index });
    }, 190);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [sourceKey, retry]);
  const indexed = catalog?.key === sourceKey ? catalog.index : undefined;
  const listing = !!sourceKey && !indexed;
  // The main process reads a short batch of ids. Each completed batch is available immediately,
  // and a newer keystroke cancels all further batches for the previous search.
  const ids = source && term && sessions.length ? JSON.stringify(sessions.map((s) => s.id)) : '';
  const key = JSON.stringify([term, ids, retry]);
  useEffect(() => {
    if (!ids) return;
    let stopped = false;
    const timer = setTimeout(async () => {
      const queue: string[] = JSON.parse(ids);
      let hits: SearchHit[] = [],
        skipped = 0;
      try {
        do {
          if (stopped) return;
          const batch = await window.friendPi.searchMessages(term, queue.splice(0, 8));
          if (stopped) return;
          hits = hits.concat(batch.hits);
          skipped += batch.skipped;
          setScan({ key, hits, skipped, busy: !!queue.length });
        } while (queue.length);
      } catch {
        if (!stopped) setScan({ key, hits, skipped, busy: false, failed: true });
      }
    }, 135);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [key]);
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    input.current?.focus();
    return () => d.close();
  }, []);
  useEffect(() => {
    setCursor('');
    setLimit(40);
    setChooser(undefined);
    if (list.current) list.current.scrollTop = 0;
  }, [term, picked, tab, archived, titlesOnly]);
  useEffect(() => {
    setPicked((prev) => {
      const next = prev.filter((p) =>
        p === assistantFilter ? !!project : snapshot.sessions.some((s) => (archived || !s.archived) && projectOf(s) === p),
      );
      return next.length === prev.length ? prev : next;
    });
  }, [snapshot.sessions, archived, !!project]);
  useLayoutEffect(() => {
    if (projectOpen) projectSearch.current?.focus();
  }, [projectOpen]);
  useEffect(() => {
    if (!projectOpen) return;
    const down = (e: MouseEvent) => {
      const target = e.target as Node;
      if (projectPop.current?.contains(target) || projectButton.current?.contains(target)) return;
      setProjectOpen(false);
    };
    document.addEventListener('mousedown', down);
    return () => document.removeEventListener('mousedown', down);
  }, [projectOpen]);
  const state = scan?.key === key ? scan : undefined;
  const hits = new Map((state?.hits ?? []).map((h) => [h.id, h]));
  const matches = (...parts: (string | undefined)[]) =>
    !needle || parts.some((p) => p?.toLowerCase().includes(needle));
  const actions: Item[] = [],
    conversations: Item[] = [],
    projectsFound: Item[] = [],
    files: Item[] = [],
    plugins: Item[] = [],
    settings: Item[] = [],
    matters: Item[] = [];
  function command(group: string, id: ShortcutId | 'schedule', name: string, icon: IconName, more = '') {
    if (!matches(name, more)) return;
    actions.push({
      group,
      id: 'cmd:' + id,
      title: name,
      icon,
      action: { type: 'command', id },
      meta: id === 'schedule' ? undefined : shortcutLabel(id, prefs),
    });
  }
  if (!personal && (tab === 'all' || tab === 'command') && !hasProjectFilter) {
    command('推荐', 'newTask', '新建会话', 'plus', '新建任务');
    command('推荐', 'project', '打开项目文件夹', 'folder', '打开目录');
    command('推荐', 'settings', '打开设置', 'settings', '偏好');
    if (prefs.assistantEnabled) command('推荐', 'assistant', '切换到个人助理', 'smart', '个人助理 事项');
    if (!project?.target) command('导航', 'schedule', '定时任务', 'schedule', '计划 日程');
    if (matches('终端任务', '运行命令')) actions.push({
      id: 'cmd:terminalTasks', group: '导航', title: '终端任务', detail: '查看跨会话终端任务',
      icon: 'terminal', action: { type: 'terminalTasks' },
    });
    if (matches('插件与技能', '技能库')) actions.push({
      id: 'cmd:skills', group: '导航', title: '插件与技能', icon: 'skills',
      action: { type: 'skills' },
    });
    if (canBack) command('导航', 'back', '后退', 'back');
    if (canForward) command('导航', 'forward', '前进', 'forward');
    if (sessions.some((s) => !s.archived && s.id !== current?.id && s.kind !== 'assistant')) {
      command('导航', 'previousTask', '上一个任务', 'back');
      command('导航', 'nextTask', '下一个任务', 'forward');
    }
    if (current) command('导航', 'find', '当前会话中查找', 'search', '搜索 消息');
    if (!project?.target && current && current.kind !== 'assistant') {
      if (current.kind === 'chat' && !current.isChild && !current.archived)
        command('面板', 'sideChat', '新建侧边对话', 'chat', '分支');
      command('面板', 'openFile', '打开文件面板', 'file');
      if (!current.archived) command('面板', 'terminal', '显示或隐藏终端', 'keyboard', '命令行');
      command('面板', 'browser', '打开浏览器', 'globe', '网页');
    }
    command('面板', 'leftPanel', '显示或隐藏左侧栏', 'sidebar');
    command('面板', 'rightPanel', '显示或隐藏右侧栏', 'workbench', '工作台');
    command('设置', 'shortcuts', '打开快捷键设置', 'keyboard', '键盘');
    if (needle) {
      for (const [, section, icon] of sections) {
        if (matches(section))
          settings.push({
            id: 'settings:' + section,
            group: '设置',
            title: section,
            icon,
            action: { type: 'setting', target: { section } },
          });
      }
      for (const field of [
        ...searchableFields,
        ...shortcutFields(prefs),
        ...agentFields(snapshot.settings),
      ]) {
        if (!matches(field.label, field.terms)) continue;
        settings.push({
          id: 'field:' + field.section + field.label,
          group: '设置',
          title: field.label,
          meta: field.section,
          icon: 'settings',
          action: {
            type: 'setting',
            target: { section: field.section, anchor: field.anchor ?? field.label },
          },
        });
      }
      for (const p of snapshot.settings.profiles) {
        const alias = aliases[aliasKey(p)];
        if (matches(p.model, p.provider, alias))
          settings.push({
            id: 'model:' + p.id,
            group: '设置',
            title: alias || p.model,
            detail: alias ? p.model : p.provider,
            meta: '模型',
            icon: 'context',
            action: { type: 'setting', target: { section: '模型', anchor: 'model-' + p.id } },
          });
      }
    }
  }
  if (!personal && (tab === 'plugin' || (tab === 'all' && term && !hasProjectFilter))) {
    for (const name of snapshot.settings.resources?.skills ?? []) {
      const desc = snapshot.settings.pluginCatalog?.skills.find((v) => v.name === name)?.description;
      if (matches(name, desc, '技能 Skill'))
        plugins.push({
          id: 'skill:' + name,
          group: '插件 · 技能',
          title: name,
          icon: 'skills',
          detail: desc,
          meta: '技能',
          action: { type: 'setting', target: { section: '技能', anchor: 'skill-' + name } },
        });
    }
    for (const name of snapshot.settings.resources?.servers ?? []) {
      if (matches(name, 'MCP 服务'))
        plugins.push({
          id: 'mcp:' + name,
          group: '插件 · 技能',
          title: name,
          icon: 'swarm',
          meta: 'MCP',
          action: { type: 'setting', target: { section: 'MCP', anchor: 'mcp-' + name } },
        });
    }
    if (tab === 'plugin' && !term) {
      plugins.push(
        {
          id: 'manage-skills',
          group: '管理',
          title: '管理技能',
          icon: 'skills',
          action: { type: 'setting', target: 'Skill' },
        },
        {
          id: 'manage-mcp',
          group: '管理',
          title: '管理 MCP 服务',
          icon: 'swarm',
          action: { type: 'setting', target: 'mcp' },
        },
      );
    }
  }
  if (tab === 'project' || (tab === 'all' && (term || recent)))
    for (const p of projects) {
      if (
        isSpecialProject(p) ||
        (hasProjectFilter && !picked.includes(p)) ||
        !matches(labelOf(p), folderOf(p), p)
      )
        continue;
      const landing = visits.projectLanding(p, sessions);
      if (sessions.some(s => projectOf(s) === p))
        projectsFound.push({
          id: 'project:' + p,
          group: '项目',
          icon: 'folder',
          title: labelOf(p),
          detail: projectSuffix(p) || p,
          resume: landing.type === 'open' && landing.resume ? landing.session.title : undefined,
          path: p,
          meta: projectMap.get(p) + ' 个会话',
          action: { type: 'project', workspace: p },
        });
    }
  if (includeFiles) {
    const byId = new Map(sessions.map(s => [s.id, s]));
    const seen = new Set<string>();
    for (const file of [...visits.files(sessions), ...(indexed?.files ?? [])]) {
      const session = byId.get(file.id);
      const id = fileKey(file);
      if (!session || session.workspace !== file.workspace || seen.has(id)) continue;
      const name = projectMetaName(projectOf(session));
      if (!matches(file.path, name, '文件')) continue;
      seen.add(id);
      files.push({
        id, title: folderOf(file.path), group: '文件', icon: 'file', meta: '文件',
        detail: name + ' · ' + file.path, path: file.path,
        action: { type: 'file', id: file.id, path: file.path, workspace: file.workspace },
      });
    }
  }
  if (source) {
    const taskBySession = new Map(snapshot.tasks.map((t) => [t.sessionId, t]));
    const related = new Map((snapshot.matters ?? []).map((r) => [r.id, r]));
    for (const s of sessions) {
      const h = hits.get(s.id),
        t = taskBySession.get(s.id);
      const key = projectOf(s);
      const name = labelOf(key);
      if (
        !h &&
        !matches(
          s.title,
          name,
          s.temporary ? undefined : s.workspace,
          s.temporary ? undefined : folderOf(key),
          t?.topic,
          t?.title,
          t && related.get(t.matterId)?.title,
          s.kind === 'assistant' ? '个人助理' : undefined,
        )
      )
        continue;
      conversations.push({
        group: term ? '会话' : '最近会话',
        id: 'chat:' + s.id,
        title: s.title,
        icon: s.archived ? 'archive' : s.kind === 'assistant' ? 'smart' : s.isChild ? 'swarm' : 'chat',
        detail: recent ? projectMetaName(key) + ' · ' + dateOf(s.updated) : h?.excerpt,
        meta: recent ? '会话' :
          (s.archived ? '已归档 · ' : '') +
          (s.kind === 'assistant' ? '' : projectMetaName(key) + ' · ') +
          dateOf(h?.at || s.updated),
        action: { type: 'session', id: s.id, term: h ? term : undefined, messageId: h?.messageId },
        path: isSpecialProject(key) ? undefined : key,
      });
    }
    if (needle)
      conversations.sort(
        (a, b) =>
          Number(!matches(a.title)) - Number(!matches(b.title)) || Number(!a.detail) - Number(!b.detail),
      );
  }
  if (personal) {
    for (const { id, title, status, report } of personalSearchItems(snapshot, term, decisions, readableText, titlesOnly)) {
      matters.push({
        id, group: '我的事项', title, icon: 'plan',
        ...(report && { detail: excerpt(report.text, term), provenance: '本机事项汇报 · ' + dateOf(report.at) }),
        meta: status, action: { type: 'matter', id, reportId: report?.id },
      });
    }
  }
  if (project) {
    const { index } = project;
    if ((!hasProjectFilter || picked.includes(assistantFilter)) && (tab === 'all' || tab === 'project') && matches('个人助理')) {
      projectsFound.unshift({
        id: 'assistant-work', group: '项目', title: '个人助理', icon: 'folder',
        meta: index ? index.items.length + ' 个事项 · 仅查看' : '仅查看',
        action: { type: 'assistantWork' },
      });
    }
    if (source && index) {
      const recent = new Map(project.recents.map((entry, i) => [entry.sessionId, i]));
      const links = workSearch(index, term);
      if (!term) links.sort((a, b) =>
        (recent.get(a.execution.sessionId) ?? recent.size) - (recent.get(b.execution.sessionId) ?? recent.size));
      for (const { item, execution, file } of links) {
        if (!term && !hasProjectFilter && !recent.has(execution.sessionId)) continue;
        const key = execution.handoff && project.handoffProjects?.get(execution.sessionId);
        if (hasProjectFilter && !picked.includes(assistantFilter) && (!key || !picked.includes(key))) continue;
        if (execution.handoff) {
          const origin = key && projectMap.has(key) ? projectMetaName(key) : execution.handoff.project;
          matters.push({
            id: 'assistant-execution:' + execution.sessionId, group: '会话', title: execution.title,
            icon: 'chat', detail: origin + ' · 个人助理' +
              (execution.statusLabel === '已完成' ? '已跟进' :
                execution.statusLabel === '进行中' ? '跟进中' : '跟进 · ' + execution.statusLabel),
            readOnly: true, meta: '只读查看',
            action: { type: 'assistantWork', location: executionLocation(item, execution) },
          });
          continue;
        }
        matters.push({
          id: 'assistant-execution:' + execution.sessionId, group: '个人助理 · ' + (term || hasProjectFilter ? '执行会话' : '最近查看'),
          title: item.title === execution.title ? item.title : item.title + ' · ' + execution.title,
          icon: 'chat', detail: file, meta: execution.statusLabel + ' · ' + dateOf(execution.updated),
          action: { type: 'assistantWork', location: executionLocation(item, execution) },
        });
      }
    }
  }
  const results = personal ? matters : term === '个人助理' && project
    ? [...projectsFound, ...matters, ...conversations, ...files, ...actions, ...settings, ...plugins]
    : term
    ? [...matters, ...conversations, ...projectsFound, ...files, ...actions, ...settings, ...plugins]
    : [...actions, ...projectsFound, ...matters, ...plugins, ...conversations, ...files];
  const last = recent ? visits.resolve(results) : [];
  // A previously inspected assistant execution may predate this window's visit log.
  if (recent) for (const entry of matters) {
    if (last.length < 5 && !last.includes(entry)) last.push(entry);
  }
  const alternatives = chooser && projectSessions(sessions, chooser.workspace).map((session): Item => ({
    id: 'chat:' + session.id,
    group: '可用会话',
    title: session.title,
    icon: session.isChild ? 'swarm' : 'chat',
    action: { type: 'session', id: session.id, project: chooser.workspace },
  }));
  const all = alternatives ?? (!recent ? results : last.length ? last : actions.slice(0, 3));
  const visible = all.slice(0, limit);
  const cursorIndex = visible.findIndex((x) => x.id === cursor);
  const index = chooser ? cursorIndex : Math.max(0, cursorIndex);
  const selected = visible[index];
  const pending = !chooser && !!ids && (!state || state.busy);
  const move = (next: number) => {
    if (!visible.length) return;
    if (next < 0 && limit < all.length) setLimit(all.length);
    else if (next === visible.length && limit < all.length) setLimit(limit + 40);
    setCursor(all[(next + all.length) % all.length]?.id ?? '');
  };
  useLayoutEffect(() => {
    if (cursor) list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [cursor, index]);
  const changeTab = (t: SearchTab) => {
    setTab(t);
    setProjectOpen(false);
    if (t === 'plugin' || t === 'command') {
      setArchived(false);
      setPicked([]);
      setProjectTerm('');
      setFilters(false);
    }
    input.current?.focus();
  };
  const setArchivedFilter = (value: boolean) => {
    setArchived(value);
    if (!value)
      setPicked((prev) =>
        prev.filter((p) => p === assistantFilter ? !!project : snapshot.sessions.some((s) => !s.archived && projectOf(s) === p)),
      );
  };
  const toggleProject = (p: string, on: boolean) => {
    setPicked((prev) => (on ? (prev.includes(p) ? prev : [...prev, p]) : prev.filter((x) => x !== p)));
  };
  const pickAllProjects = () => {
    setPicked((prev) => {
      const next = [...prev];
      for (const p of filteredProjects) if (!next.includes(p)) next.push(p);
      return next;
    });
  };
  const clearProjects = () => setPicked([]);
  const closeProjectPop = (refocus: boolean) => {
    setProjectOpen(false);
    if (refocus) projectButton.current?.focus();
  };
  const toggleProjectPop = () => {
    if (projectOpen) {
      setProjectOpen(false);
      return;
    }
    popEscRef.current = false;
    setProjectTerm('');
    setProjectOpen(true);
  };
  const toggleFilters = () => {
    const next = !filters;
    setFilters(next);
    if (!next) setProjectOpen(false);
  };
  const resetFilters = () => {
    setPicked([]);
    setArchived(false);
    setProjectTerm('');
    setProjectOpen(false);
  };
  const projectKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const boxes = Array.from(
        projectPop.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? [],
      );
      if (!boxes.length) return;
      e.preventDefault();
      e.stopPropagation();
      const active = document.activeElement;
      const at = boxes.indexOf(active as HTMLInputElement);
      if (at >= 0) boxes[(at + (e.key === 'ArrowDown' ? 1 : -1) + boxes.length) % boxes.length]?.focus();
      else if (e.key === 'ArrowDown') boxes[0]?.focus();
      else boxes[boxes.length - 1]?.focus();
      return;
    }
    if (e.key === 'Enter') {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement && active.type === 'checkbox') {
        e.preventDefault();
        e.stopPropagation();
        active.click();
      }
    }
  };
  const filterCount = Number(archived) + picked.length;
  return (
    <dialog
      ref={dialog}
      aria-label="全局搜索"
      className="pi-global-search"
      onCancel={(e) => {
        e.preventDefault();
        if (projectOpen || popEscRef.current) {
          popEscRef.current = false;
          closeProjectPop(true);
          return;
        }
        if (chooser) return cancelChooser();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === dialog.current) {
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
            onClose();
        }
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (projectOpen) {
            popEscRef.current = true;
            closeProjectPop(true);
            return;
          }
          popEscRef.current = false;
          if (chooser) return cancelChooser();
          onClose();
          return;
        }
        if (e.target !== input.current) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          move(index < 0 ? (e.key === 'ArrowDown' ? 0 : -1) : index + (e.key === 'ArrowDown' ? 1 : -1));
        } else if (e.key === 'Enter' && selected) {
          e.preventDefault();
          if (!chooser || !e.repeat) pick(selected);
        }
      }}
    >
      <header>
        <h2>{personal ? '搜索事项' : '搜索'}</h2>
        <button aria-label="关闭全局搜索" title="关闭 · Esc" onClick={onClose}>×</button>
      </header>
      <div className="pg-query">
        <Icon name="search" size={19} />
        <input
          ref={input}
          aria-label={personal ? '搜索事项' : '搜索会话'}
          aria-controls="pg-list"
          aria-activedescendant={selected ? 'pg-' + index : undefined}
          placeholder={personal ? '搜索事项' : '搜索项目、会话、文件和命令'}
          autoComplete="off"
          maxLength={200}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim() && !filterCount && !filters) setTab(start);
          }}
        />
        {query && (
          <button
            aria-label="清空搜索词"
            onClick={() => {
              setQuery('');
              if (!filterCount && !filters) setTab(start);
              input.current?.focus();
            }}
          >
            ×
          </button>
        )}
        {personal && <div className="pg-ho-options" role="group" aria-label="搜索范围">
          {[false, true].map(only => <button key={String(only)} type="button" aria-pressed={only === titlesOnly}
            onClick={() => { setTitlesOnly(only); input.current?.focus(); }}>
            {only ? '仅查标题' : '标题与汇报'}
          </button>)}
        </div>}
        {!personal && shortcutLabel('search', prefs) && <kbd>{shortcutLabel('search', prefs)}</kbd>}
      </div>
      {!personal && (!recent || filters) && <div className="pg-categories">
        <div role="tablist" aria-label="搜索分类">
          {tabs.map(([id, label]) => (
            <button role="tab" aria-selected={id === tab} key={id} onClick={() => changeTab(id)}>
              {label}
            </button>
          ))}
        </div>
        {tab !== 'plugin' && tab !== 'command' && (
          <button
            className="pg-filter"
            aria-expanded={filters}
            onClick={toggleFilters}
            title="筛选项目与归档"
            aria-label="筛选"
          >
            <Icon name="settings" size={16} />
            <span>筛选{filterCount > 0 ? ' · ' + filterCount : ''}</span>
          </button>
        )}
      </div>}
      {!personal && filters && (
        <div className="pg-fields">
          <div className="pg-fields-row">
            <div className="pg-project-control">
              <span>项目</span>
              <button
                ref={projectButton}
                type="button"
                className="pg-project-toggle"
                aria-label="筛选项目"
                aria-haspopup="true"
                aria-expanded={projectOpen}
                aria-controls="pg-project-pop"
                title="选择要筛选的项目"
                onClick={toggleProjectPop}
              >
                筛选项目
                {picked.length > 0 && (
                  <span className="pg-project-badge" aria-hidden="true">
                    {picked.length}
                  </span>
                )}
              </button>
            </div>
            <label>
              <input
                type="checkbox"
                checked={archived}
                onChange={(e) => setArchivedFilter(e.target.checked)}
              />
              包含归档
            </label>
            {!!filterCount && (
              <button type="button" aria-label="重置搜索筛选" onClick={resetFilters}>
                重置
              </button>
            )}
          </div>
          {projectOpen && (
            <div
              id="pg-project-pop"
              ref={projectPop}
              className="pg-project-pop"
              role="group"
              aria-label="项目筛选面板"
              onKeyDown={projectKeyDown}
            >
              <div className="pg-project-search">
                <Icon name="search" size={14} />
                <input
                  ref={projectSearch}
                  type="text"
                  aria-label="搜索项目"
                  placeholder="搜索项目名称或路径"
                  autoComplete="off"
                  maxLength={200}
                  value={projectTerm}
                  onChange={(e) => setProjectTerm(e.target.value)}
                />
                {projectTerm && (
                  <button
                    type="button"
                    aria-label="清空项目搜索"
                    onClick={() => {
                      setProjectTerm('');
                      projectSearch.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
              <div className="pg-project-actions">
                <button type="button" onClick={pickAllProjects}>
                  全选
                </button>
                <button type="button" onClick={clearProjects}>
                  清除
                </button>
                <span className="pg-project-summary">
                  {picked.length ? '已选 ' + picked.length + ' 项' : '未选择'}
                </span>
              </div>
              <div className="pg-project-list" role="group" aria-label="项目列表">
                {filteredProjects.map((p) => (
                  <label className="pg-project-option" key={p} title={isSpecialProject(p) ? undefined : p}>
                    <input
                      type="checkbox"
                      checked={picked.includes(p)}
                      onChange={(e) => toggleProject(p, e.target.checked)}
                    />
                    <span className="pg-project-name">{labelOf(p)}</span>
                    {!isSpecialProject(p) && (
                      <small className="pg-project-path">
                        <span>{p}</span>
                      </small>
                    )}
                  </label>
                ))}
                {!filteredProjects.length && <p className="pg-empty">未找到项目</p>}
              </div>
            </div>
          )}
        </div>
      )}
      {!personal && tab !== 'plugin' && (picked.length > 0 || archived) && (
        <div className="pg-active-filters" role="group" aria-label="当前筛选条件">
          {archived && (
            <span className="pg-chip" title="包含归档">
              <span className="pg-chip-name">包含归档</span>
              <button
                type="button"
                aria-label="移除归档筛选"
                onClick={() => {
                  setArchivedFilter(false);
                  input.current?.focus();
                }}
              >
                ×
              </button>
            </span>
          )}
          {picked.map((p) => {
            const suffix = projectSuffix(p);
            return (
              <span className="pg-chip" key={p} title={isSpecialProject(p) ? undefined : p}>
                <span className="pg-chip-name">{labelOf(p)}</span>
                {suffix && <small>{suffix}</small>}
                <button
                  type="button"
                  aria-label={
                    suffix
                      ? '移除项目筛选 ' + labelOf(p) + '（' + suffix + '）'
                      : '移除项目筛选 ' + labelOf(p)
                  }
                  onClick={() => {
                    toggleProject(p, false);
                    input.current?.focus();
                  }}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
      {chooser && <div className="pg-project-chooser">
        <div>
          <strong title={chooser.workspace}>{projectMetaName(chooser.workspace)}</strong>
          {chooser.previous && <span role="status">上次的会话已不在项目列表</span>}
        </div>
        <button type="button" onClick={cancelChooser}>取消</button>
      </div>}
      <div className="pg-list" id="pg-list" ref={list} role="listbox" aria-label={chooser ? '可用会话' : '搜索结果'}>
        {!chooser && recent && <div className="pg-group">最近访问</div>}
        {!chooser && recent && !last.length && <p className="pg-empty">还没有访问记录</p>}
        {visible.map((item, i) => (
          <div key={item.id}>
            {!chooser && (!recent || !last.length) && item.group !== visible[i - 1]?.group && <div className="pg-group">{item.group}</div>}
            <button
              id={'pg-' + i}
              role="option"
              tabIndex={-1}
              aria-selected={i === index}
              className="pg-item"
              title={item.path}
              onMouseMove={() => setCursor(item.id)}
              data-assistant-result={item.action.type === 'assistantWork' ? 'true' : undefined}
              onClick={() => pick(item)}
            >
              <span className="pg-icon"><Icon name={item.icon} size={19} /></span>
              <span className="pg-content">
                <span>
                  <Match text={item.title} term={term} />
                </span>
                {item.detail && (
                  <small>
                    <Match text={item.detail} term={term} />
                  </small>
                )}
                {item.resume && <small className="pg-resume">继续 · {item.resume}</small>}
                {item.provenance && <small className="pg-ho-origin"><Icon name="file" size={12}/>{item.provenance}</small>}
              </span>
              {item.meta && <span className="pg-meta">{item.readOnly && <Icon name="eye" size={15}/>} {item.meta}</span>}
            </button>
          </div>
        ))}
        {chooser && !visible.length && <p className="pg-empty">暂无可用会话</p>}
        {!chooser && !visible.length && !pending && !listing && !state?.failed && (
          <p className="pg-empty">{term ? '未找到匹配的结果' : '暂无匹配内容'}</p>
        )}
        {all.length > limit && (
          <button className="pg-more" onClick={() => setLimit(limit + 40)}>
            显示更多 · 还有 {all.length - limit} 项
          </button>
        )}
      </div>
      <footer>
        <span role="status">
          {chooser
            ? ''
            : pending
            ? '正在搜索会话正文…'
            : listing
              ? '正在查找项目文件…'
            : state?.failed
              ? '部分会话搜索失败'
              : state?.skipped
                ? state.skipped + ' 条会话暂时无法读取'
                : term
                  ? all.length + ' 个结果'
                  : ''}
          {!chooser && !!indexed?.skipped && ' · 部分目录不可读'}
          {!chooser && indexed?.limited && ' · 仅列出部分文件'}
        </span>
        {!chooser && (state?.failed || !!state?.skipped || !!indexed?.skipped) && <button onClick={() => setRetry((v) => v + 1)}>重试</button>}
        <span className="pg-help"><kbd>↑</kbd> <kbd>↓</kbd> 选择　<kbd>↵</kbd> {selected?.readOnly ? '只读打开' : '打开'}</span>
        <span><kbd>esc</kbd> {chooser ? '取消' : '关闭'}</span>
      </footer>
    </dialog>
  );
}
