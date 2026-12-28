import { AssistantWorkNav, type AssistantWorkController } from './AssistantWorkProject';
import { FriendMark } from './FriendMark';
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { desktopPrefs } from '../preferences';
import { getAgentProfiles } from '../agent-profiles';
import { shortcutLabel, type ShortcutId } from '../shortcuts';
import type { Session, Snapshot, Task } from '../shared';
import { type Act } from './Conversation';
import { groupTasksByMatter } from './assistant-desk';
import {
  isUserOwnedTakeover,
  personalEntryLabels,
  type PersonalPage,
  type ProductMode,
} from './product-workspace-mode';
import { SidebarMenu } from './SidebarMenu';
import { SessionCopyMenu } from './SessionCopyMenu';
import { useSidebarOrganizer } from './SidebarOrganizer';
import { projectName as organizationProjectName, projectPathHints } from './sidebar-organization';
import { TerminalTasksOverview } from './TerminalTasksOverview';
import type { SettingsTarget } from './SettingsPanel';
import {
  cutoff,
  defaults,
  listFilters,
  matchesView,
  orderedProjects,
  parseView,
  reorder,
  sidebarKey,
  type SidebarView,
} from './sidebar-view';
import {
  byPinAndRecency,
  canDragSession,
  inPinArea,
  previousProjectName,
  projectDestinations,
  sessionDrop,
  type SessionDrag,
  type SessionDrop,
} from './session-drag';
import './session-drag.css';
import './workspace-sidebar.css';
import './assistant-work-project.css';

const sessionTransfer = 'application/x-friend-work-session';

// Shared convention with main.tsx for manual unread marks stored in friend:seen-replies.
export const manualUnreadMark = (replyId: string) => '\u0000unread:' + replyId;

type Props = {
  snapshot: Snapshot;
  seen: Record<string, string>;
  selectedId?: string;
  act: Act;
  select: (id: string) => void;
  onNew: (workspace?: string, choose?: boolean) => void;
  mode: ProductMode;
  personalPage: PersonalPage;
  modeSwitch?: ReactNode;
  onMainChat: () => void;
  onTaskBoard: () => void;
  assistantWork?: AssistantWorkController;
  onPersonalHistory?: () => void;
  viewingHistory?: boolean;
  onPersonalFiles?: () => void;
  viewingFiles?: boolean;
  onResources: () => void;
  onStartAgent: (id: string) => void;
  onSchedules: () => void;
  onSchedule: (session: Session) => void;
  onSettings: (target?: SettingsTarget) => void;
  onCollapse: () => void;
  onSearch: () => void;
  onRename: (session: Session) => void;
  onFork: (session: Session) => void;
  onCopy: (session: Session, kind: 'id' | 'workspace' | 'export') => void;
  onHandoff: (session: Session) => void;
  onSwitchProject: (session: Session) => void;
  onMoveSession?: (session: Session, workspace: string) => Promise<void>;
  onMarkRead: (id: string, replyId: string) => void;
  onMarkUnread: (id: string, replyId: string) => void;
};
export function WorkspaceSidebar({
  snapshot,
  seen,
  selectedId,
  act,
  select,
  onNew,
  mode,
  personalPage,
  modeSwitch,
  onMainChat,
  onTaskBoard,
  assistantWork,
  onPersonalHistory,
  viewingHistory,
  onPersonalFiles,
  viewingFiles,
  onResources,
  onStartAgent,
  onSchedules,
  onSchedule,
  onSettings,
  onCollapse,
  onSearch,
  onRename,
  onFork,
  onCopy,
  onHandoff,
  onSwitchProject,
  onMoveSession,
  onMarkRead,
  onMarkUnread,
}: Props) {
  const [archived, setArchived] = useState(false),
    [expansion, setExpansion] = useState<Record<string, { open: boolean; selection?: string }>>({});
  const [menu, setMenu] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const organizer = useSidebarOrganizer({
    sessions: snapshot.sessions,
    schedules: snapshot.chatSchedules,
    tasks: snapshot.tasks,
    act,
  });
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(undefined), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  const rowMenu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu || menu === 'assistant') return;
    const node = rowMenu.current;
    const row = node?.closest<HTMLElement>('.pi-session-row');
    if (!node || !row) return;
    function place() {
      const anchor = row!.getBoundingClientRect();
      const margin = 8;
      const gap = 4;
      const availableBelow = window.innerHeight - margin - anchor.bottom - gap;
      const availableAbove = anchor.top - gap - margin;
      const contentHeight = node!.scrollHeight;
      const below = availableBelow >= Math.min(contentHeight, 220) || availableBelow >= availableAbove;
      const maxHeight = Math.max(
        72,
        Math.min(window.innerHeight - margin * 2, below ? availableBelow : availableAbove),
      );
      node!.style.position = 'fixed';
      node!.style.right = 'auto';
      node!.style.bottom = 'auto';
      node!.style.maxHeight = maxHeight + 'px';
      node!.style.overflowY = 'auto';
      node!.style.overscrollBehavior = 'contain';
      const maxWidth = window.innerWidth - margin * 2;
      const width = Math.min(node!.offsetWidth, maxWidth);
      node!.style.maxWidth = maxWidth + 'px';
      node!.style.left =
        Math.max(margin, Math.min(window.innerWidth - margin - width, anchor.right - width)) + 'px';
      const height = Math.min(contentHeight, maxHeight);
      const top = below ? anchor.bottom + gap : Math.max(margin, anchor.top - gap - height);
      node!.style.top = top + 'px';
    }
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [menu]);
  const [view, setView] = useState<SidebarView>(() => {
    try {
      return parseView(JSON.parse(localStorage.getItem(sidebarKey) ?? 'null'));
    } catch {
      return defaults;
    }
  });
  const dragging = useRef<string | undefined>(undefined);
  const [target, setTarget] = useState<string>();
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    if (view.time === 'all') return;
    const refresh = () => setToday(new Date());
    const timer = setInterval(refresh, 60000);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [view.time]);
  function changeView(next: SidebarView) {
    setView(next);
    setMenu(undefined);
    setToday(new Date());
    if (next === defaults) setExpansion({});
    try {
      localStorage.setItem(sidebarKey, JSON.stringify(next));
    } catch {
      /* Keep the current window usable. */
    }
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('.pi-preferences,dialog[open],[aria-modal="true"]')
      )
        return;
      if (e.key === 'Escape') setMenu(undefined);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useEffect(() => {
    if (!menu) return;
    function close(e: MouseEvent) {
      if (
        !(e.target instanceof Element) ||
        !e.target.closest('.pi-session-menu-trigger,.pi-assistant-menu-trigger,.pi-row-popover')
      )
        setMenu(undefined);
    }
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menu]);
  const browsing = !archived;
  const flat = !browsing || view.display === 'task';
  const filters = listFilters(view);
  const filtered = browsing && filters.length > 0;
  const since = cutoff(view.time, today);
  const scheduled = new Set(
    snapshot.chatSchedules?.filter((rule) => rule.enabled).map((rule) => rule.sessionId),
  );
  const prefs = desktopPrefs(snapshot.settings);
  const hint = (label: string, id: ShortcutId) => {
    const shortcut = shortcutLabel(id, prefs);
    return shortcut ? label + ' · ' + shortcut : label;
  };
  const groupTasks = prefs.groupChildren && !flat;
  const projectExecutions = new Set(snapshot.workExecutions?.map((execution) => execution.sessionId));
  const taskBySession = new Map<string, Task>();
  const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const matterGroups = new Map(
    groupTasksByMatter(snapshot.tasks, snapshot.matters).map((group) => [group.key, group]),
  );
  for (const task of snapshot.tasks) {
    taskBySession.set(task.sessionId, task);
    for (const run of task.runs) taskBySession.set(run.sessionId, task);
  }
  function matterTask(session: Session): Task | undefined {
    return taskBySession.get(session.id) || (session.taskId ? taskById.get(session.taskId) : undefined);
  }
  function matterOf(session: Session): Task | undefined {
    return (
      matterTask(session) ||
      (session.isChild && session.parentId ? taskBySession.get(session.parentId) : undefined)
    );
  }
  const sessions = snapshot.sessions
    .filter((session) => {
      if (session.kind === 'assistant') return false;
      if (archived !== session.archived) return false;
      if (browsing && !prefs.showAssistantTasks && view.agent === 'all' && session.id !== selectedId) {
        const managed = matterOf(session);
        if (managed && !managed.takeover && managed.status !== 'cancelled') return false;
      }
      if (!filtered) return true;
      const task = matterTask(session);
      if (projectExecutions.has(session.id))
        return matchesView(view, { ...session, kind: 'chat', taskId: undefined }, {
          since,
          task: undefined,
          scheduled: scheduled.has(session.id),
          unread: unread(session),
          pending: false,
        });
      // A session the user took back is theirs, so the assistant-task filters never hide it.
      if (isUserOwnedTakeover(session))
        return matchesView(
          { ...view, agent: 'all' },
          session,
          {
            since,
            task: undefined,
            scheduled: scheduled.has(session.id),
            unread: unread(session),
            pending: pending(session),
          },
        );
      return matchesView(view, session, {
        since,
        task,
        scheduled: scheduled.has(session.id) || !!task?.schedule,
        unread: unread(session),
        pending: pending(session),
      });
    })
    .sort(byPinAndRecency);

  const visible = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, Session[]>();
  const projects = new Map<string, Session[]>();
  const recent = new Map<string, number>();
  const matters = new Map<string, { title: string; sessions: Session[] }>();
  for (const session of sessions) {
    const project = session.temporary ? '__forest-temporary__' : session.workspace;
    recent.set(project, Math.max(recent.get(project) ?? 0, session.updated));
    // Keep each real project available for new sessions, including projects whose sessions are managed.
    if (!filtered && !session.temporary && !projects.has(project)) projects.set(project, []);
    // Forks and rewinds also have a parentId. Only actual delegation links belong in a child group.
    const parent =
      groupTasks && session.isChild && session.parentId ? visible.get(session.parentId) : undefined;
    if (parent && !parent.isChild && parent.id !== session.id) {
      const siblings = children.get(parent.id) || [];
      siblings.push(session);
      children.set(parent.id, siblings);
      continue;
    }
    const task = matterOf(session);
    // A root session the user took back stays in its own project list.
    if (groupTasks && !projectExecutions.has(session.id) && !isUserOwnedTakeover(session) &&
      (task || session.kind === 'task' || session.taskId)) {
      const key = task?.matterId
        ? 'matter:' + task.matterId
        : 'task:' + (task?.id || session.taskId || session.id);
      const group = matters.get(key) || {
        title: matterGroups.get(key)?.title || task?.topic || task?.title || session.title,
        sessions: [],
      };
      group.sessions.push(session);
      matters.set(key, group);
      continue;
    }
    const group = projects.get(project) || [];
    group.push(session);
    projects.set(project, group);
  }
  const org = organizer.state;
  const sectionIds = new Set(org.sections.map((section) => section.id));
  const pinnedProjects = new Set(org.pinned);
  const ordered = orderedProjects(projects, view, recent);
  const projectRows = [
    ...ordered.filter(([key]) => pinnedProjects.has(key)),
    ...ordered.filter(([key]) => !pinnedProjects.has(key)),
  ];
  const projectKeys = projectRows.map(([key]) => key);
  const pathHints = projectPathHints(org,projectKeys);
  const projectSectionOf = (workspace: string) => {
    if (workspace === '__forest-temporary__') return undefined;
    const id = org.projectSection[workspace];
    return id && sectionIds.has(id) ? id : undefined;
  };
  const sessionSectionOf = (session: Session) => {
    if (session.isChild || matterOf(session)) return undefined;
    const id = org.sessionSection[session.id];
    return id && sectionIds.has(id) ? id : undefined;
  };
  const sectionSessions = new Map<string, Session[]>();
  const sectionProjects = new Map<string, Array<[string, Session[]]>>();
  const plainProjects: Array<[string, Session[]]> = [];
  for (const [workspace, group] of projectRows) {
    const remaining = group.filter((session) => {
      const id = sessionSectionOf(session);
      if (!id) return true;
      const list = sectionSessions.get(id) || [];
      list.push(session);
      sectionSessions.set(id, list);
      return false;
    });
    const id = projectSectionOf(workspace);
    if (id) {
      const list = sectionProjects.get(id) || [];
      list.push([workspace, remaining]);
      sectionProjects.set(id, list);
    } else plainProjects.push([workspace, remaining]);
  }
  // Direct members may come from different projects. Pin order is per visible list.
  for (const list of sectionSessions.values()) list.sort(byPinAndRecency);

  const [moving, setMoving] = useState<SessionDrag & { token: string }>();
  const [dropKey, setDropKey] = useState<string>();
  const [transferring, setTransferring] = useState<ReadonlySet<string>>(new Set());
  const projectHeading = useRef<HTMLDivElement>(null);
  function endMove() {
    setMoving(undefined);
    setDropKey(undefined);
  }
  const source = moving && visible.get(moving.id);
  const assigned = (session: Session) => !!matterOf(session) || projectExecutions.has(session.id);
  const eligible = mode === 'work' && !!source && canDragSession(source, assigned(source));
  const projectScope = eligible && !flat && onMoveSession ? {
    destinations: projectDestinations(sessions, assigned),
    scheduled: !!snapshot.chatSchedules?.some(rule => rule.sessionId === source.id),
  } : undefined;
  useEffect(() => {
    if (!moving) return;
    if (!eligible) return endMove();
    window.addEventListener('dragend', endMove);
    window.addEventListener('drop', endMove);
    return () => {
      window.removeEventListener('dragend', endMove);
      window.removeEventListener('drop', endMove);
    };
  }, [moving, eligible]);

  function beginMove(event: DragEvent, session: Session) {
    if (mode !== 'work' || transferring.has(session.id) || !canDragSession(session, assigned(session)))
      return event.preventDefault();
    // Never hand a title, path or session ID to another app during drag.
    const token = crypto.randomUUID();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(sessionTransfer, token);
    setMenu(undefined);
    setMoving({
      id: session.id, workspace: session.workspace, pinned: session.pinned, permission: session.permission,
      previousWorkspace: session.previousWorkspace,
      section: sessionSectionOf(session), token,
    });
  }

  function expandDestination(workspace: string, sectionId?: string) {
    const section = sectionId ?? projectSectionOf(workspace);
    const expand = { open: true, selection: selectedId };
    setExpansion(previous => ({ ...previous,
      ...(section && { ['section:' + section]: expand }),
      ...(!sectionId && { ['project:' + workspace]: expand }),
    }));
  }

  async function moveSession(session: Session, workspace: string, section?: string) {
    if (!onMoveSession || transferring.has(session.id)) return;
    setTransferring(previous => new Set(previous).add(session.id));
    try {
      // The host validates both roots. Never reuse the menu's single-project switch.
      await onMoveSession(session, workspace);
      organizer.movedToProject(session.id, section);
      expandDestination(workspace);
    } catch (error) {
      setNotice((error instanceof Error && error.message.trim()) ||
        '未能移动会话，请确认会话空闲且两个项目仍可用。');
    } finally {
      setTransferring(previous => {
        const next = new Set(previous);
        next.delete(session.id);
        return next;
      });
    }
  }

  function aboveProjects(event: DragEvent) {
    const heading = projectHeading.current;
    const list = heading?.parentElement;
    return !!heading && !!list && inPinArea(event.clientX, event.clientY,
      event.currentTarget.getBoundingClientRect(), heading.getBoundingClientRect().top,
      list.getBoundingClientRect().top);
  }

  function dropZone(target: SessionDrop) {
    if (!eligible || !moving || !source || (flat && target.kind !== 'pin')) return;
    const action = sessionDrop(moving, source, assigned(source), org, target, projectScope);
    if (!action) return;
    const key = target.kind === 'section' ? 'section:' + target.id :
      target.kind === 'project' ? 'project:' + target.workspace : target.kind;
    return {
      'data-drop-active': dropKey === key,
      onDragOver(event: DragEvent) {
        if (!event.dataTransfer.types.includes(sessionTransfer)) return;
        if (target.kind === 'pin' && !aboveProjects(event)) {
          setDropKey(undefined);
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setDropKey(key);
      },
      onDragLeave(event: DragEvent) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          setDropKey(previous => previous === key ? undefined : previous);
      },
      onDrop(event: DragEvent) {
        if (event.dataTransfer.getData(sessionTransfer) !== moving.token ||
            (target.kind === 'pin' && !aboveProjects(event))) return;
        event.preventDefault();
        event.stopPropagation();
        endMove();
        if (action.type === 'moveProject') {
          void moveSession(source, action.workspace, moving.section);
        } else if (action.type === 'update') {
          void act(action).catch(() => setNotice('置顶状态未能保存，请重新操作'));
        } else if (action.type === 'create') {
          organizer.create(action.target);
        } else {
          organizer.moveSession(action.target.session, action.id);
          expandDestination(source.temporary ? '__forest-temporary__' : source.workspace, action.id);
        }
      },
    };
  }

  const hoveredProject = dropKey?.startsWith('project:') ? dropKey.slice('project:'.length) : undefined;
  const destination = hoveredProject && projectScope?.destinations.has(hoveredProject)
    ? organizationProjectName(org, hoveredProject) : undefined;
  const dropHint = !eligible ? undefined : destination ? '移至「' + destination + '」' :
    dropKey === 'pin' ? '松开置顶' : dropKey === 'home' ? '移回原项目' : dropKey === 'create' ? '新建分区' :
    dropKey?.startsWith('section:') ? '移入分区' : undefined;

  function projectSessionId(workspace: string, group: Session[]) {
    return (
      snapshot.sessions.find(
        (session) => !session.archived && !session.temporary && session.workspace === workspace,
      )?.id ??
      group.find((session) => !session.isChild)?.id ??
      group[0]?.id ??
      ''
    );
  }
  const manual = view.sort === 'manual' && !filtered && projectKeys.length > 1;
  function moveProject(from: string, to: string) {
    if (!manual || from === to) return;
    changeView({ ...view, order: reorder(projectKeys, from, to) });
  }
  const withChildren = (group: Session[]) =>
    group.flatMap((session) => [session, ...(children.get(session.id) || [])]);
  function pending(session: Session) {
    if (projectExecutions.has(session.id)) return false;
    const task = matterTask(session);
    return (
      session.status === 'waiting' ||
      (task?.sessionId === session.id && ['waiting', 'review'].includes(task.status))
    );
  }
  function manualUnread(session: Session) {
    return (
      session.status === 'idle' &&
      !!session.lastReplyId &&
      seen[session.id] === manualUnreadMark(session.lastReplyId)
    );
  }
  function unread(session: Session) {
    return (
      manualUnread(session) ||
      (selectedId !== session.id &&
        session.status === 'idle' &&
        !!session.lastReplyId &&
        seen[session.id] !== session.lastReplyId)
    );
  }
  function isExpanded(key: string, members: Session[], defaultOpen = false) {
    const override = expansion[key];
    if (members.some((session) => session.id === selectedId) && override?.selection !== selectedId)
      return true;
    return override?.open ?? (filtered || defaultOpen);
  }
  function toggleGroup(key: string, open: boolean) {
    setExpansion((previous) => ({ ...previous, [key]: { open: !open, selection: selectedId } }));
    setMenu(undefined);
  }
  function groupStatus(group: Session[]) {
    const waiting = group.filter(pending).length;
    const fresh = group.filter(unread).length;
    return (
      <span className="pi-group-status">
        {waiting > 0 && (
          <span className="pi-group-pending" aria-label={`${waiting} 项待处理`} title={`${waiting} 项待处理`}>
            {waiting}
          </span>
        )}
        {fresh > 0 && (
          <span
            className="pi-group-unread"
            aria-label={`${fresh} 项有新回复`}
            title={`${fresh} 项有新回复`}
          />
        )}
      </span>
    );
  }
  function patch(session: Session, key: 'pinned' | 'archived') {
    setMenu(undefined);
    void act({ type: 'update', id: session.id, patch: { [key]: !session[key] } }).catch(() => {});
  }
  const handoffEnabled = prefs.handoffEnabled !== false;
  async function openFolder(session: Session) {
    setMenu(undefined);
    try {
      await window.friendPi.open(session.id, '.');
    } catch {
      setNotice('无法打开文件夹');
    }
  }
  function renderRow(session: Session) {
    const childSessions = children.get(session.id) || [];
    const childKey = 'children:' + session.id;
    const childOpen = isExpanded(childKey, [session, ...childSessions]);
    const task = matterTask(session);
    const review = task?.sessionId === session.id && task.status === 'review';
    const projectExecution = projectExecutions.has(session.id);
    const independent =
      !session.archived &&
      !session.isChild &&
      session.kind === 'chat' &&
      !session.taskId &&
      !task &&
      !!session.workspace &&
      session.workspace !== '__forest-temporary__';
    const transferringRow = transferring.has(session.id);
    const draggable = mode === 'work' && !transferringRow && canDragSession(session, assigned(session));
    const previous = menu === session.id ? previousProjectName(session, assigned(session)) : undefined;
    const switchable = independent && !session.managed && !session.takeover && !session.delegationRoot;
    const canHandoff =
      independent &&
      !!session.lastReplyId &&
      session.status === 'idle' &&
      handoffEnabled &&
      childSessions.length === 0;
    const quotaLabel =
      session.quota?.state === 'waiting'
        ? '额度等待'
        : session.quota?.state === 'confirm'
          ? '待确认继续'
          : session.quota?.state === 'blocked'
            ? '继续已暂停'
            : '';
    return (
      <li className="pi-session-node" key={session.id} data-moving={moving?.id === session.id || transferringRow || undefined}>
        <div
          className={'pi-session-row' + (selectedId === session.id ? ' is-active' : '')}
          data-session-id={session.id}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenu(session.id);
          }}
        >
          <button
            title={session.title}
            draggable={draggable}
            aria-busy={transferringRow || undefined}
            aria-description={draggable ? '拖到本地项目上方置顶，或拖入分区和可用项目。会话菜单可取消置顶。' : undefined}
            onDragStart={event => beginMove(event, session)}
            onDragEnd={endMove}
            onClick={() => {
              if (manualUnread(session)) onMarkRead(session.id, session.lastReplyId!);
              select(session.id);
            }}
            aria-current={selectedId === session.id}
          >
            {(session.pinned || session.taskId || session.isChild) && (
              <Icon
                name={
                  session.pinned
                    ? 'pin'
                    : session.isChild
                      ? 'swarm'
                      : isUserOwnedTakeover(session) || projectExecution
                        ? 'chat'
                        : 'smart'
                }
                size={14}
              />
            )}
            {projectExecution ? (
              <span className="pi-sidebar-two-lines">
                <span className="pi-label">{session.title || '新会话'}</span>
                <span className="pi-session-following">助理跟进</span>
              </span>
            ) : <span className="pi-label">{session.title || '新会话'}</span>}
            {snapshot.chatSchedules?.some(
              (schedule) => schedule.sessionId === session.id && schedule.enabled,
            ) && (
              <span className="pi-session-schedule-mark" title="定时任务已启用">
                <Icon name="schedule" size={13} />
              </span>
            )}
            {quotaLabel ? (
              <span className="pi-sidebar-waiting" title={session.quota?.reason || quotaLabel}>
                {quotaLabel}
              </span>
            ) : (
              pending(session) && <span className="pi-sidebar-waiting">{review ? '待核验' : '待决定'}</span>
            )}
            {unread(session) && (
              <span
                className="pi-unread"
                aria-label={manualUnread(session) ? '已标为未读' : '有新回复'}
                title={manualUnread(session) ? '已标为未读' : '有新回复'}
              />
            )}
            {!quotaLabel && session.status !== 'idle' && session.status !== 'waiting' && (
              <span
                className={
                  'pi-status-dot ' +
                  (session.status === 'interrupted'
                    ? 'is-warning'
                    : session.status === 'failed'
                      ? 'is-error'
                      : 'is-running')
                }
                title={
                  session.status === 'interrupted'
                    ? '已中断'
                    : session.status === 'failed'
                      ? '执行失败'
                      : '正在执行'
                }
                aria-label={
                  session.status === 'interrupted'
                    ? '已中断'
                    : session.status === 'failed'
                      ? '执行失败'
                      : '正在执行'
                }
              />
            )}
          </button>
          {childSessions.length > 0 && (
            <button
              className="pi-child-toggle"
              aria-label={`${childOpen ? '收起' : '展开'} ${session.title || '新会话'} 的 ${childSessions.length} 项子任务`}
              title={`${childSessions.length} 项子任务`}
              aria-expanded={childOpen}
              onClick={() => toggleGroup(childKey, childOpen)}
            >
              {!childOpen && groupStatus(childSessions)}
              <span>{childSessions.length}</span>
              <span className="pi-group-arrow">{childOpen ? '⌄' : '›'}</span>
            </button>
          )}
          <button
            className="pi-session-menu-trigger"
            title="会话操作"
            aria-label="会话操作"
            aria-expanded={menu === session.id}
            onClick={() => setMenu(menu === session.id ? undefined : session.id)}
          >
            ···
          </button>
          {menu === session.id && (
            <div className="pi-popover pi-row-popover" ref={rowMenu}>
              {session.status === 'idle' &&
                session.lastReplyId &&
                (unread(session) ? (
                  <button
                    onClick={() => {
                      onMarkRead(session.id, session.lastReplyId!);
                      setMenu(undefined);
                    }}
                  >
                    <Icon name="check" size={15} />
                    标为已读
                  </button>
                ) : (
                  <button
                    onClick={() => {
                      onMarkUnread(session.id, session.lastReplyId!);
                      setMenu(undefined);
                    }}
                  >
                    <Icon name="chat" size={15} />
                    标记为未读
                  </button>
                ))}
              {session.quota?.state === 'confirm' && (
                <button
                  disabled={!session.quota.token}
                  onClick={() => {
                    setMenu(undefined);
                    void act({ type: 'quotaConfirm', ids: [session.id], tokens: [session.quota!.token!] }).catch(() => {});
                  }}
                >
                  <Icon name="check" size={15} />
                  确认继续
                </button>
              )}
              {session.quota && (
                <button
                  disabled={!session.quota.token}
                  onClick={() => {
                    setMenu(undefined);
                    void act({ type: 'quota', id: session.id, op: 'cancel', token: session.quota?.token }).catch(() => {});
                  }}
                >
                  <Icon name="history" size={15} />
                  取消自动继续
                </button>
              )}
              <button
                onClick={() => {
                  onRename(session);
                  setMenu(undefined);
                }}
              >
                <Icon name="compose" size={15} />
                重命名
              </button>
              <button onClick={() => patch(session, 'pinned')}>
                <Icon name="pin" size={15} />
                {session.pinned ? '取消置顶' : '置顶'}
              </button>
              {!projectExecution && (
                <button
                  onClick={() => {
                    onFork(session);
                    setMenu(undefined);
                  }}
                >
                  <Icon name="swarm" size={15} />
                  复制为分支
                </button>
              )}
              {session.kind === 'chat' && !session.taskId && (
                <button
                  onClick={() => {
                    onSchedule(session);
                    setMenu(undefined);
                  }}
                >
                  <Icon name="schedule" size={15} />
                  定时任务
                </button>
              )}
              <SessionCopyMenu
                prefs={prefs}
                copy={(kind) => {
                  setMenu(undefined);
                  onCopy(session, kind);
                }}
              />
              {independent && (
                <button
                  onClick={() => {
                    setMenu(undefined);
                    organizer.move({ session: session.id });
                  }}
                >
                  <Icon name="folder" size={15} />
                  移动到分区
                </button>
              )}
              {switchable && (
                <button
                  aria-label="项目"
                  onClick={() => {
                    setMenu(undefined);
                    onSwitchProject(session);
                  }}
                >
                  <Icon name="folder" size={15} />
                  项目
                </button>
              )}
              {previous && (
                <div className="pi-previous-project">
                  还可读写 · <bdi>{previous}</bdi>
                </div>
              )}
              {canHandoff && (
                <button
                  onClick={() => {
                    setMenu(undefined);
                    onHandoff(session);
                  }}
                >
                  <Icon name="swarm" size={15} />
                  在其他项目继续
                </button>
              )}
              <button onClick={() => openFolder(session)}>
                <Icon name="folder" size={15} />
                在文件夹中显示
              </button>
              {!session.taskId && (
                <button onClick={() => patch(session, 'archived')}>
                  <Icon name="archive" size={15} />
                  {session.archived ? '恢复会话' : '归档'}
                </button>
              )}
            </div>
          )}
        </div>
        {childOpen && childSessions.length > 0 && (
          <ul className="pi-session-list pi-child-list">{childSessions.map(renderRow)}</ul>
        )}
      </li>
    );
  }
  function renderProject([workspace, group]: [string, Session[]]) {
    const members = withChildren(group);
    const key = 'project:' + workspace;
    const open = isExpanded(key, members, true);
    const index = projectKeys.indexOf(workspace);
    const temporary = workspace === '__forest-temporary__';
    const name = temporary ? '临时会话' : organizationProjectName(org, workspace);
    const hint = pathHints.get(workspace);
    const accessibleName = hint ? name + ' · ' + hint : name;
    const sessionId = temporary ? '' : projectSessionId(workspace, group);
    return (
      <div className="pi-project" key={key}
        {...dropZone(source && (source.temporary ? temporary : source.workspace === workspace)
          ? { kind: 'home' } : { kind: 'project', workspace })}>
        <div
          className={'pi-project-title' + (target === workspace ? ' pi-sort-target' : '')}
          onContextMenu={
            temporary
              ? undefined
              : (event) => {
                  if (event.target instanceof Element && event.target.closest('.pi-project-menu-trigger'))
                    return;
                  event.preventDefault();
                  organizer.project(workspace, sessionId, event.currentTarget);
                }
          }
          onDragOver={(event) => {
            if (!manual || !dragging.current || event.dataTransfer.types.includes(sessionTransfer)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            setTarget(workspace);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(undefined);
          }}
          onDrop={(event) => {
            if (!dragging.current || event.dataTransfer.types.includes(sessionTransfer)) return;
            event.preventDefault();
            moveProject(dragging.current, workspace);
            setTarget(undefined);
            dragging.current = undefined;
          }}
        >
          <button
            title={(temporary ? '临时会话' : workspace) + (manual ? ' · 拖动或按 ⌥ ↑ / ↓ 排序' : '')}
            draggable={manual}
            onDragStart={(event) => {
              dragging.current = workspace;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('application/x-friend-project', String(index));
            }}
            onDragEnd={() => {
              setTarget(undefined);
              dragging.current = undefined;
            }}
            onKeyDown={(event) => {
              if (!manual || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
              event.preventDefault();
              const to = projectKeys[index + (event.key === 'ArrowUp' ? -1 : 1)];
              if (to) moveProject(workspace, to);
            }}
            onClick={() => toggleGroup(key, open)}
            aria-expanded={open}
          >
            <Icon name="folder" size={16} />
            {hint ? (
              <span className="pi-sidebar-two-lines">
                <span className="pi-label">{name}</span>
                <span className="pi-project-hint">{hint}</span>
              </span>
            ) : <span className="pi-label">{name}</span>}
            {pinnedProjects.has(workspace) && (
              <span className="pi-project-pin" title="已置顶">
                <Icon name="pin" size={14} />
              </span>
            )}
            {!open && groupStatus(members)}
            <span className="pi-group-arrow">{open ? '⌄' : '›'}</span>
          </button>
          {!temporary && (
            <button
              className="pi-project-menu-trigger"
              title="项目操作"
              aria-label={'项目操作 ' + accessibleName}
              onClick={(event) => {
                event.stopPropagation();
                organizer.project(workspace, sessionId, event.currentTarget);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                organizer.project(workspace, sessionId, event.currentTarget);
              }}
            >
              ···
            </button>
          )}
          <button
            title="在此项目新建会话"
            aria-label={temporary ? '新建临时会话' : '新建项目会话 ' + accessibleName}
            onClick={() => onNew(temporary ? undefined : workspace)}
          >
            <Icon name="plus" size={16} />
          </button>
        </div>
        {open && <ul className="pi-session-list">{group.map(renderRow)}</ul>}
      </div>
    );
  }
  // Personal replaces the project list with chat, tasks and the delivery index.
  if (mode === 'personal')
    return (
      <aside className="pi-sidebar pi-personal-sidebar" aria-label="个人助理导航">
        <div className="pi-sidebar-top">
          <button
            className="pi-icon-button"
            aria-label="收起侧栏"
            title={hint('收起侧栏', 'leftPanel')}
            onClick={onCollapse}
          >
            <Icon name="sidebar" size={16} />
          </button>
          <button
            className="pi-icon-button"
            aria-label="搜索事项"
            title={hint('搜索事项', 'search')}
            onClick={onSearch}
          >
            <Icon name="search" size={16} />
          </button>
        </div>
        <div className="pa-brand"><FriendMark size={30} />Friend</div>
        {modeSwitch && <div className="pi-sidebar-mode">{modeSwitch}</div>}
        <div className="pi-sidebar-main">
          <div className="pa-workspace-label">工作空间</div>
          <button
            className="pi-nav-button pi-personal-entry"
            aria-label={personalEntryLabels.chat}
            aria-current={personalPage === 'chat' && !viewingFiles && !viewingHistory}
            onClick={onMainChat}
          >
            <Icon name="chat" size={16} />
            <span className="pi-label">{personalEntryLabels.chat}</span>
          </button>
          <button
            className="pi-nav-button pi-personal-entry"
            aria-label="我的事项"
            aria-current={personalPage === 'board'}
            onClick={onTaskBoard}
          >
            <Icon name="plan" size={16} />
            <span className="pi-label">我的事项</span>
          </button>
          {onPersonalFiles && <button type="button" className="pi-nav-button pi-personal-entry" aria-label="交付文件"
            aria-current={viewingFiles} onClick={onPersonalFiles}>
            <Icon name="folder" size={16} /><span className="pi-label">交付文件</span>
          </button>}
          {onPersonalHistory && (
            <button type="button" className="pi-nav-button pi-personal-entry" aria-label="历史汇报"
              aria-current={viewingHistory} onClick={onPersonalHistory}>
              <Icon name="history" size={16} /><span className="pi-label">历史汇报</span>
            </button>
          )}
        </div>
        {notice && (
          <div className="pi-sidebar-notice" role="alert">
            <span>{notice}</span>
            <button aria-label="关闭提示" title="关闭提示" onClick={() => setNotice(undefined)}>
              ×
            </button>
          </div>
        )}
        <div className="pi-sidebar-foot">
          <button
            className="pi-icon-button pi-sidebar-settings"
            aria-label="设置"
            title={hint('设置', 'settings')}
            onClick={() => onSettings()}
          >
            <Icon name="settings" size={16} />
            <span className="pa-settings-label">设置与快捷键</span>
          </button>
        </div>
      </aside>
    );
  return (
    <aside className="pi-sidebar" aria-label="会话导航" {...dropZone({ kind: 'pin' })}>
      <div className="pi-sidebar-top">
        <button
          className="pi-icon-button"
          aria-label="收起侧栏"
          title={hint('收起侧栏', 'leftPanel')}
          onClick={onCollapse}
        >
          <Icon name="sidebar" size={16} />
        </button>

      </div>
      <div className="pa-brand"><FriendMark size={30} />Friend</div>
      {modeSwitch && <div className="pi-sidebar-mode">{modeSwitch}</div>}
      <div className="pi-sidebar-main">
        <button
          className="pi-nav-button pi-new-chat"
          aria-label="新建会话"
          title={hint('新建任务', 'newTask')}
          onClick={() => onNew()}
        >
          <Icon name="plus" size={16} />
          <span className="pi-label">新建会话</span>
        </button>
        <button className="pi-nav-button work-find" aria-label="搜索会话" onClick={onSearch} title={hint('搜索会话','search')}>
          <Icon name="search" size={16}/><span className="pi-label">搜索项目与会话</span>
        </button>
        {getAgentProfiles(snapshot.settings)
          .filter((item) => item.pinned)
          .map((item) => (
            <button
              key={item.id}
              className="pi-nav-button pi-pinned-agent"
              aria-label={'和 ' + item.name + ' 对话'}
              title={'新建 ' + item.name + ' 会话'}
              onClick={() => onStartAgent(item.id)}
            >
              <Icon name="single" size={16} />
              <span className="pi-label">{item.name}</span>
            </button>
          ))}
        <details className="work-secondary">
          <summary title="插件、技能、定时与终端任务">
            <Icon name="settings" size={16} />
            更多工具
            {!!snapshot.terminalTasks?.length && <small>{snapshot.terminalTasks.length} 个终端任务</small>}
          </summary>
        <button className="pi-nav-button" aria-label="插件 · 技能" onClick={onResources}>
          <Icon name="skills" size={16} />
          <span className="pi-label">插件 · 技能</span>
        </button>
        <button className="pi-nav-button" aria-label="定时" onClick={onSchedules}>
          <Icon name="schedule" size={16} />
          <span className="pi-label">定时</span>
        </button>
        <TerminalTasksOverview snapshot={snapshot} selectedId={selectedId} onSelect={select} />
        </details>
        <div className="pi-section-title" ref={projectHeading}>
          <span>{archived ? '已归档' : flat ? '本地任务' : '本地项目'}</span>
          <div className="pi-sidebar-controls">
            {browsing && (
              <SidebarMenu view={view} change={changeView} projects={projectKeys} filtered={filtered} />
            )}
            {browsing && !flat && (
              <button aria-label="新建分区" title="新建分区" onClick={() => organizer.create()}
                {...dropZone({ kind: 'create' })}>
                <Icon name="folder" size={16} />
              </button>
            )}
            <button
              title={archived ? '回到会话' : '查看归档'}
              aria-label={archived ? '回到会话' : '查看归档'}
              onClick={() => {
                setArchived((v) => !v);
                setMenu(undefined);
              }}
            >
              <Icon name={archived ? 'back' : 'archive'} size={16} />
            </button>
            {browsing && (
              <button aria-label="打开项目" title="打开项目" onClick={() => onNew(undefined, true)}>
                <Icon name="plus" size={16} />
              </button>
            )}
          </div>
        </div>
        {filtered && (
          <button
            className="pi-filter-summary"
            aria-label="清除筛选"
            title={filters.join(' · ') + ' · 清除筛选'}
            onClick={() =>
              changeView({ ...defaults, display: view.display, sort: view.sort, order: view.order })
            }
          >
            <span>{filters.join(' · ')}</span>
            <span aria-hidden="true">{sessions.length}　×</span>
          </button>
        )}
        {browsing && assistantWork?.enabled && <AssistantWorkNav controller={assistantWork} />}
        {sessions.length === 0 && (!browsing || !assistantWork?.enabled || filtered) && (
          <p className="pi-project-empty">
            {archived ? '暂无归档会话' : filtered ? '没有符合筛选条件的会话' : '暂无会话'}
          </p>
        )}
        {flat ? (
          <ul className="pi-session-list pi-flat-session-list">{sessions.map(renderRow)}</ul>
        ) : (
          <>
            {org.sections.map((section) => {
              const sessionsInSection = sectionSessions.get(section.id) || [];
              const projectsInSection = (sectionProjects.get(section.id) || []).filter(
                ([, group]) => !filtered || group.length > 0,
              );
              const members = [...sessionsInSection, ...projectsInSection.flatMap(([, group]) => group)];
              const count = members.length;
              if (filtered && count === 0) return null;
              const key = 'section:' + section.id;
              const open = isExpanded(key, withChildren(members), true);
              return (
                <div className="pi-section-group" data-section-id={section.id} key={key}>
                  <div className="pi-project-title pi-section-heading" {...dropZone({ kind: 'section', id: section.id })}>
                    <button title={section.name} aria-expanded={open} onClick={() => toggleGroup(key, open)}>
                      <Icon name="folder" size={16} />
                      <span className="pi-label">{section.name}</span>
                      {!open && groupStatus(withChildren(members))}
                      <span className="pi-matter-count">{count}</span>
                      <span className="pi-group-arrow">{open ? '⌄' : '›'}</span>
                    </button>
                    <button
                      className="pi-section-menu-trigger"
                      title="分区操作"
                      aria-label={'分区操作 ' + section.name}
                      onClick={(event) => organizer.section(section.id, event.currentTarget)}
                    >
                      ···
                    </button>
                  </div>
                  {open && (
                    <div className="pi-section-body">
                      {sessionsInSection.length > 0 && (
                        <ul className="pi-session-list pi-section-sessions" {...dropZone({ kind: 'section', id: section.id })}>
                          {sessionsInSection.map(renderRow)}
                        </ul>
                      )}
                      {projectsInSection.map((row) => renderProject(row))}
                    </div>
                  )}
                </div>
              );
            })}
            {plainProjects
              .filter(([, group]) => !filtered || group.length > 0)
              .map((row) => renderProject(row))}
          </>
        )}
        {browsing && assistantWork?.enabled && <AssistantWorkNav controller={assistantWork} recent />}
      </div>
      {organizer.dialogs}
      {notice && (
        <div className="pi-sidebar-notice" role="alert">
          <span>{notice}</span>
          <button aria-label="关闭提示" title="关闭提示" onClick={() => setNotice(undefined)}>
            ×
          </button>
        </div>
      )}
      <div className="pi-sidebar-foot">
        {dropHint && (
          <div className="pi-session-drop-feedback" role="status">
            <strong>{dropHint}</strong>
            {destination && <span>两项目可读写，跨项目操作需审批</span>}
          </div>
        )}
        <button
          className="pi-icon-button pi-sidebar-settings"
          aria-label="设置"
          title={hint('设置', 'settings')}
          onClick={() => onSettings()}
        >
          <Icon name="settings" size={16} />
        </button>
      </div>
    </aside>
  );
}
