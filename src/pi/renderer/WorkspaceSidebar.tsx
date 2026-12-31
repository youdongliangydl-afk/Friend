import { isSideChat } from '../side-chat';
import { AssistantWorkNav, type AssistantWorkController } from './AssistantWorkProject';
import { executionLocation, type WorkLocation } from './assistant-work-model';
import { SubscriptionMeter } from './SubscriptionMeter';
import { NavigationGlyph, SidebarChrome } from './SidebarChrome';
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { desktopPrefs } from '../preferences';
import { getAgentProfiles, roleAvailableIn } from '../agent-profiles';
import { shortcutLabel, type ShortcutId } from '../shortcuts';
import type { Session, Snapshot, Task, View } from '../shared';
import { type Act } from './Conversation';
import { groupTasksByMatter } from './assistant-desk';
import {
  isUserOwnedTakeover,
  type ProductMode,
} from './product-workspace-mode';
import { personalPages, type PersonalDestination } from './useCompanion';
import { sidebarStatus, sidebarTime } from './sidebar-row';
import { SidebarMenu } from './SidebarMenu';
import { useSidebarOrganizer } from './SidebarOrganizer';
import { projectName as organizationProjectName, projectPathHints } from './sidebar-organization';
import { WorkNavigationActions } from './WorkNavigationActions';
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
  temporaryGroup,
  type SessionDrag,
  type SessionDrop,
  SessionPointer,
} from './session-drag';
import {
  insertionSide, moveSessionRow, orderedSessionRows, readSessionOrders, sessionOrderKey,
  type RowList, type SessionOrders, type Side,
} from './session-order';
import './session-drag.css';
import './workspace-sidebar.css';
import './assistant-work-project.css';

// Shared convention with main.tsx for manual unread marks stored in friend:seen-replies.
export const manualUnreadMark = (replyId: string) => '\u0000unread:' + replyId;

type Props = {
  snapshot: Snapshot;
  seen: Record<string, string>;
  selectedId?: string;
  currentView?: View;
  meterProfile?: string;
  act: Act;
  select: (id: string) => void;
  onNew: (workspace?: string, choose?: boolean) => void;
  mode: ProductMode;
  personalPage: PersonalDestination;
  modeSwitch?: ReactNode;
  onPersonalPage: (page: PersonalDestination) => void;
  unreadCompanionAlerts: number;
  hasNewPreparations?: boolean;
  confirmationCount?: number;
  assistantWork?: AssistantWorkController;
  onResources: () => void;
  onStartAgent: (id: string) => void;
  onSchedules: () => void;
  onSchedule: (session: Session) => void;
  onSettings: (target?: SettingsTarget) => void;
  onCollapse: () => void;
  onSearch: () => void;
  onFork: (session: Session) => void;
  onCopy: (session: Session, kind: 'id' | 'workspace' | 'export') => void;
  onSwitchProject: (session: Session) => void;
  onMoveSession?: (session: Session, workspace: string | null) => Promise<void>;
  onMarkRead: (id: string, replyId: string) => void;
  onMarkUnread: (id: string, replyId: string) => void;
};
export function WorkspaceSidebar({
  snapshot,
  seen,
  selectedId,
  currentView,
  meterProfile,
  act,
  select,
  onNew,
  mode,
  personalPage,
  modeSwitch,
  onPersonalPage,
  unreadCompanionAlerts,
  hasNewPreparations,
  confirmationCount = 0,
  assistantWork,
  onResources,
  onStartAgent,
  onSchedules,
  onSchedule,
  onSettings,
  onCollapse,
  onSearch,
  onFork,
  onCopy,
  onSwitchProject,
  onMoveSession,
  onMarkRead,
  onMarkUnread,
}: Props) {
  const [showArchived, setArchived] = useState(false),
    [expansion, setExpansion] = useState<Record<string, { open: boolean; selection?: string }>>({});
  // This temporary filter owns its disclosure state. Leave the user's saved
  // filters, archive selection, project order and ordinary disclosures intact.
  const [reviewGroups, setReviewGroups] = useState<typeof expansion>();
  const reviewing = mode === 'work' && !!reviewGroups;
  const archived = !reviewing && showArchived;
  const [menu, setMenu] = useState<string>();
  const [editing, setEditing] = useState<string>();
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
    if (!menu) return;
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
    node.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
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
    if (mode !== 'work') return;
    const refresh = () => setToday(new Date());
    refresh();
    const timer = setInterval(refresh, 60000);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [mode]);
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
        !e.target.closest('.pi-row-popover')
      )
        setMenu(undefined);
    }
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [menu]);
  const browsing = !archived;
  const flat = !browsing || view.display === 'task';
  const filters = listFilters(view);
  const filtered = reviewing || (browsing && filters.length > 0);
  const since = cutoff(view.time, today);
  const scheduled = new Set(
    snapshot.chatSchedules?.filter((rule) => rule.enabled).map((rule) => rule.sessionId),
  );
  const prefs = desktopPrefs(snapshot.settings);
  const meter = <SubscriptionMeter settings={snapshot.settings} mode={mode} profile={meterProfile}
    busy={snapshot.sessions.some(s=>s.id===selectedId && (s.status==='running'||s.status==='starting'))}/>;
  const selectedWorkspace = snapshot.sessions.find(s => s.id === selectedId)?.workspace;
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
  // Build the badge and filtered rows from the same live session identities,
  // independent of saved list filters, disclosure state and the selected chat.
  const reviewSessions = new Map<string, Session>();
  const linkedReview = new Map<string, { location: WorkLocation; title: string }>();
  if (mode === 'work') {
    for (const session of snapshot.sessions) {
      if (session.archived || session.kind === 'assistant' || isSideChat(session) || projectExecutions.has(session.id) ||
          (session.managed && !isUserOwnedTakeover(session))) continue;
      if ((session.status === 'waiting' && session.workReview === true) ||
          (session.quota?.state === 'confirm' && session.quota.token))
        reviewSessions.set(session.id, session);
    }
    const index = assistantWork?.index;
    if (assistantWork?.enabled && index && index.ownerId === assistantWork.ownerId) {
      for (const item of index.items) for (const execution of item.executions) {
        if (!execution.awaitingReply || reviewSessions.has(execution.sessionId)) continue;
        linkedReview.set(execution.sessionId, {
          location: executionLocation(item, execution),
          title: item.title === execution.title ? item.title : item.title + ' · ' + execution.title,
        });
      }
    }
  }
  const linkedReplies = reviewing ? [...linkedReview.values()] : [];
  const sessions = (reviewing ? [...reviewSessions.values()] : snapshot.sessions
    .filter((session) => {
      if (session.kind === 'assistant' || isSideChat(session)) return false;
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
    })).sort(byPinAndRecency);

  const visible = new Map(sessions.map((session) => [session.id, session]));
  const assigned = (session: Session) => !!matterOf(session) || projectExecutions.has(session.id);
  // Project membership stays intact. Apply filters before lifting
  // ordinary Work rows so hidden or archived sessions cannot leak into the pins.
  const [rowOrders, setRowOrders] = useState<SessionOrders>(() => {
    try { return readSessionOrders(localStorage.getItem(sessionOrderKey)); }
    catch { return new Map(); }
  });
  const rowLists = new Map<string, RowList>();
  const byOrder = (rows: Session[], key: string) =>
    orderedSessionRows(rows, key, rowOrders, s => canDragSession(s, assigned(s)), rowLists);
  const pinRows = mode === 'work' && browsing
    ? sessions.filter(session => session.pinned && canDragSession(session, assigned(session))) : [];
  const pinned = byOrder(pinRows, 'pinned');
  const pinnedIds = new Set(pinned.map(session => session.id));
  const flatRows = flat ? byOrder(sessions.filter(row => !pinnedIds.has(row.id)), 'flat') : [];
  const children = new Map<string, Session[]>();
  const projects = new Map<string, Session[]>();
  if (!filtered && browsing) for (const item of snapshot.workProjects ?? []) projects.set(item.path, []);
  const recent = new Map<string, number>();
  const matters = new Map<string, { title: string; sessions: Session[] }>();
  for (const session of sessions) {
    const project = session.temporary ? '__forest-temporary__' : session.workspace;
    recent.set(project, Math.max(recent.get(project) ?? 0, session.updated));
    // Keep each real project available for new sessions, including projects whose sessions are managed.
    if (!filtered && !session.temporary && !projects.has(project)) projects.set(project, []);
    if (pinnedIds.has(session.id)) continue;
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
  const org = {...organizer.state, projectNames:{...organizer.state.projectNames}};
  for (const item of snapshot.workProjects ?? []) org.projectNames[item.path] ??= item.name;
  const current = snapshot.sessions.find(session => session.id === selectedId);
  const projectHeading = useRef<HTMLDivElement>(null);
  const sessionList = useRef<HTMLDivElement>(null);
  const listScroll = useRef(0);
  const hidden = !modeSwitch;
  useLayoutEffect(() => {
    const list = sessionList.current;
    if (mode === 'work' && !hidden && list) list.scrollTop = reviewing ? 0 : listScroll.current;
  }, [mode, hidden, reviewing]);
  const pinnedProjects = new Set(org.pinned);
  const ordered = orderedProjects(projects, view, recent);
  const projectRows = [
    ...ordered.filter(([key]) => pinnedProjects.has(key)),
    ...ordered.filter(([key]) => !pinnedProjects.has(key)),
  ];
  const projectKeys = projectRows.map(([key]) => key);
  const pathHints = projectPathHints(org,projectKeys);
  // Ignore legacy group membership. The scoped snapshots above are the
  // only authority for workspace membership, including after an unpin.
  const plainProjects = projectRows.map(([workspace, rows]): [string, Session[]] =>
    [workspace, flat ? rows : byOrder(rows, 'project:' + workspace)]);

  const hasSource = (drag: SessionDrag) => {
    const live = visible.get(drag.id);
    return mode === 'work' && !!live && rowLists.get(live.id)?.key === drag.list &&
      !transferring.has(live.id) && canDragSession(live, assigned(live)) &&
      live.workspace === drag.workspace && live.temporary === drag.temporary && live.pinned === drag.pinned && live.permission === drag.permission &&
      live.previousWorkspace === drag.previousWorkspace;
  };
  const projectScope = (session: Session) => onMoveSession ? {
    destinations: new Set([...projectDestinations(sessions, assigned), ...(snapshot.workProjects ?? []).filter(p=>!snapshot.sessions.some(s=>s.workspace===p.path && !s.archived)).map(p=>p.path)]),
    temporaryGroup: !!session.temporary || projectKeys.includes(temporaryGroup),
    scheduled: !!snapshot.chatSchedules?.some(rule => rule.sessionId === session.id),
  } : undefined;
  const [moving, setMoving] = useState<SessionDrag>();
  const [dropKey, setDropKey] = useState<string>();
  const [transferring, setTransferring] = useState<ReadonlySet<string>>(new Set());
  const [pendingDrop, setPendingDrop] = useState<{
    source: SessionDrag; destination: string; selection?: string;
  }>();
  const confirmDrop = useRef<HTMLDialogElement>(null);
  const zones = useRef(new WeakMap<Element, SessionDrop>());
  const pointer = useRef<SessionPointer | undefined>(undefined);
  const ghost = useRef<HTMLDivElement>(null);
  const dragOffset = useRef<{x:number; y:number; width:number} | undefined>(undefined);
  const suppressClick = useRef<string | undefined>(undefined);
  const source = moving && visible.get(moving.id);
  const eligible = !!moving && hasSource(moving);
  const withChildren = (group: Session[]) =>
    group.flatMap((session) => [session, ...(children.get(session.id) || [])]);
  const pinKey = 'pinned';
  const pinnedOpen = isExpanded(pinKey, withChildren(pinned), true);

  function endMove() {
    const drag = pointer.current;
    if (drag?.active) suppressClick.current = drag.source.id;
    drag?.cancel();
    pointer.current = undefined;
    dragOffset.current = undefined;
    ghost.current?.style.removeProperty('transform');
    setMoving(undefined);
    setDropKey(undefined);
  }
  useLayoutEffect(() => {
    if (pointer.current && (pointer.current.selection !== selectedId || !hasSource(pointer.current.source)))
      endMove();
  });
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') endMove(); };
    window.addEventListener('blur', endMove);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('blur', endMove);
      window.removeEventListener('keydown', escape, true);
    };
  }, []);
  useEffect(() => { setMenu(undefined); setEditing(undefined); }, [mode, archived]);

  function dragSource(session: Session): SessionDrag {
    return {
      id: session.id, workspace: session.workspace, pinned: session.pinned, permission: session.permission,
      temporary: session.temporary, previousWorkspace: session.previousWorkspace, list: rowLists.get(session.id)?.key,
    };
  }

  function reorderRow(session: Session, anchor: string, side: Side) {
    const list = rowLists.get(session.id);
    if (!list || rowLists.get(anchor) !== list || !hasSource(dragSource(session)) || transferring.has(anchor)) return;
    const next = moveSessionRow(rowOrders, list, session.id, anchor, side);
    if (next === rowOrders) return;
    setRowOrders(next);
    try { localStorage.setItem(sessionOrderKey, JSON.stringify([...next])); }
    catch { setNotice('会话顺序仅在本次窗口生效，本机存储未能保存。'); }
  }

  function beginMove(event: PointerEvent<HTMLButtonElement>, session: Session) {
    suppressClick.current = undefined;
    if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch' ||
      event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || dragging.current) return;
    const drag = dragSource(session);
    if (!hasSource(drag)) return;
    const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
    dragOffset.current = { x: event.clientX - bounds.left, y: event.clientY - bounds.top, width: bounds.width };
    pointer.current = new SessionPointer(event.pointerId, drag, selectedId, event.clientX, event.clientY);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A very quick release can already be queued. The sidebar can still
      // handle that release, but only for a move inside the original list.
      pointer.current.limitToRows();
    }
  }

  function targetKey(target: SessionDrop) {
    return target.kind === 'project' ? 'project:' + target.workspace : target.kind;
  }

  function dropZone(target: SessionDrop) {
    return {
      ref: (node: HTMLElement | null) => { if (node) zones.current.set(node, target); },
      'data-session-drop': target.kind,
      'data-drop-active': eligible && dropKey === targetKey(target),
    };
  }

  function pointerTarget(event: PointerEvent<HTMLElement>, drag: SessionDrag) {
    const heading = projectHeading.current;
    const list = heading?.parentElement;
    const sidebar = list?.closest<HTMLElement>('.pi-sidebar');
    const { clientX: x, clientY: y } = event;
    const element = document.elementFromPoint(x, y);
    if (!heading || !list || !sidebar || !element || !sidebar.contains(element) ||
      element.closest('dialog,.pi-popover,[aria-modal=true]') || !hasSource(drag)) return;
    const active = visible.get(drag.id)!;
    const listRows = rowLists.get(drag.id);
    const rowSelector = '.pi-session-row[data-session-id]';
    let row = element.closest<HTMLElement>(rowSelector);
    // The insertion line sits in the 2px gap between rows. Releasing on
    // that gap should use the neighbouring row, not the project behind it.
    if (!row && listRows && element.matches('.pi-session-list, .pi-session-node')) {
      for (const dy of [-2, 2]) {
        const near = document.elementFromPoint(x, y + dy)?.closest<HTMLElement>(rowSelector);
        const id = near?.dataset.sessionId;
        if (id && id !== drag.id && rowLists.get(id) === listRows) {
          row = near;
          break;
        }
      }
    }
    const anchor = row?.dataset.sessionId;
    if (row && anchor && listRows && rowLists.get(anchor) === listRows) {
      if (anchor === drag.id || transferring.has(anchor)) return;
      const rect = row.getBoundingClientRect();
      const side = insertionSide(listRows, drag.id, anchor, y, rect.top, rect.height);
      return {
        action: { type: 'order', anchor, side } as const,
        session: active, key: 'row:' + side + ':' + anchor,
      };
    }
    const node = element.closest('[data-session-drop]');
    const target = node ? zones.current.get(node) :
      inPinArea(x, y, sidebar.getBoundingClientRect(), heading.getBoundingClientRect().top,
        list.getBoundingClientRect().top) ? { kind: 'pin' } as const : undefined;
    if (!target || (flat && target.kind !== 'pin')) return;
    const action = sessionDrop(drag, active, assigned(active), target,
      target.kind === 'project' ? projectScope(active) : undefined);
    if (action) return { action, session: active, key: targetKey(target) };
  }

  function movePointer(event: PointerEvent<HTMLElement>) {
    const current = pointer.current;
    if (!current || current.pointer !== event.pointerId) return;
    if (!(event.buttons & 1)) {
      current.limitToRows();
      setDropKey(undefined);
      return;
    }
    if (current.active) {
      const list = projectHeading.current?.parentElement;
      const box = list?.getBoundingClientRect();
      if (box && list && event.clientX >= box.left && event.clientX < box.right &&
        event.clientY >= box.top && event.clientY < box.bottom) {
        if (event.clientY < box.top + 18) list.scrollTop -= 10;
        else if (event.clientY > box.bottom - 18) list.scrollTop += 10;
      }
    }
    const hit = pointerTarget(event, current.source);
    if (!current.move(event.pointerId, event.clientX, event.clientY, hit?.key)) return;
    event.preventDefault();
    setMenu(undefined);
    const offset = dragOffset.current;
    if (offset && ghost.current) {
      ghost.current.style.width = offset.width + 'px';
      ghost.current.style.transform = 'translate3d(' + (event.clientX - offset.x) + 'px,' + (event.clientY - offset.y) + 'px,0)';
    }
    setMoving(current.source);
    setDropKey(hit?.key);
  }

  function confirmedTarget() {
    if (!pendingDrop || flat || pendingDrop.selection !== selectedId || !hasSource(pendingDrop.source)) return;
    const session = visible.get(pendingDrop.source.id)!;
    const target = { kind: 'project' as const, workspace: pendingDrop.destination };
    const result = sessionDrop(pendingDrop.source, session, assigned(session), target, projectScope(session));
    return result?.type === 'moveProject' || result?.type === 'switchProject' ? session : undefined;
  }
  const candidate = confirmedTarget();
  useLayoutEffect(() => {
    if (!pendingDrop) return;
    if (!candidate) {
      setPendingDrop(undefined);
      return;
    }
    const dialog = confirmDrop.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { dialog?.close(); };
  }, [pendingDrop, candidate?.id]);

  function releasePointer(event: PointerEvent<HTMLElement>) {
    const current = pointer.current;
    if (!current || current.pointer !== event.pointerId) return;
    const hit = pointerTarget(event, current.source);
    const outcome = current.release(event.pointerId, selectedId, hit?.key, event.clientX, event.clientY);
    endMove();
    if (!outcome || !hit || event.button !== 0) return;
    event.preventDefault();
    const { action, session } = hit;
    if (action.type === 'order') {
      suppressClick.current = session.id;
      reorderRow(session, action.anchor, action.side);
      return;
    }
    if (outcome === 'confirm-project') {
      suppressClick.current = session.id;
      if (action.type !== 'moveProject' && action.type !== 'switchProject') return;
      setMenu(undefined);
      setPendingDrop({ source: current.source, destination: action.workspace, selection: selectedId });
      return;
    }
    if (action.type === 'moveProject' || action.type === 'switchProject') {
      void moveSession(session, action.workspace);
    } else if (action.type === 'update') {
      patch(session, 'pinned');
    }
  }

  function expandDestination(workspace: string) {
    setExpansion(previous => ({ ...previous, ['project:' + workspace]: { open: true, selection: selectedId } }));
  }

  async function moveSession(session: Session, workspace: string) {
    if (!onMoveSession || transferring.has(session.id)) return;
    setTransferring(previous => new Set(previous).add(session.id));
    try {
      // Temporary groups are not real project paths or dual-root grants.
      await onMoveSession(session, workspace === temporaryGroup ? null : workspace);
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

  const hoveredProject = dropKey?.startsWith('project:') ? dropKey.slice('project:'.length) : undefined;
  const unpin = source?.pinned && hoveredProject === (source.temporary ? '__forest-temporary__' : source.workspace);
  const destination = !unpin && hoveredProject && source
    ? hoveredProject === temporaryGroup ? '临时会话' : organizationProjectName(org, hoveredProject) : undefined;
  const dropHint = !eligible ? undefined : unpin ? '取消置顶，回到原项目' :
    destination ? '移至「' + destination + '」，保留会话记录' :
    dropKey === 'pin' ? '松开置顶' :
    dropKey?.startsWith('row:') ? '松开调整顺序' : undefined;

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
  const manual = browsing && !flat && !filtered && projectKeys.length > 1;
  function moveProject(from: string, to: string) {
    if (!manual || from === to || !projectKeys.includes(from) || !projectKeys.includes(to) ||
        pinnedProjects.has(from) !== pinnedProjects.has(to)) return;
    changeView({ ...view, sort: 'manual', order: reorder(projectKeys, from, to) });
  }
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
    const override = (reviewing ? reviewGroups : expansion)[key];
    if (members.some((session) => session.id === selectedId) && override?.selection !== selectedId)
      return true;
    return override?.open ?? (filtered || defaultOpen);
  }
  function toggleGroup(key: string, open: boolean) {
    const change = { [key]: { open: !open, selection: selectedId } };
    if (reviewing) setReviewGroups(previous => ({ ...previous, ...change }));
    else setExpansion(previous => ({ ...previous, ...change }));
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
    void act({ type: 'update', id: session.id, patch: { [key]: !session[key] } }).then(() => {
      if (key !== 'pinned') return;
      if (session.pinned) expandDestination(session.temporary ? '__forest-temporary__' : session.workspace);
      else {
        setExpansion(state => ({ ...state, [pinKey]: { open: true, selection: selectedId } }));
        projectHeading.current?.parentElement?.scrollTo({ top: 0 });
      }
    }).catch(() => {});
  }
  const projectLabel = (path: string) => path === temporaryGroup ? '临时会话' :
    [organizationProjectName(org, path), pathHints.get(path)].filter(Boolean).join(' · ');
  function startRename(session: Session) {
    setMenu(undefined);
    setEditing(session.id);
  }

  function finishRename(session: Session, input: HTMLInputElement, cancel = false) {
    // Enter can cause a blur in the same frame. Commit at most once.
    if (input.dataset.finished) return;
    input.dataset.finished = 'true';
    setEditing(undefined);
    const title = input.value.trim();
    if (cancel || !title || title === session.title) return;
    void act({ type: 'update', id: session.id, patch: { title } }).catch(error => {
      setNotice(error instanceof Error ? error.message : '未能重命名会话，请重试。');
    });
  }

  function renderRow(session: Session) {
    const childSessions = children.get(session.id) || [];
    const childKey = 'children:' + session.id;
    const childOpen = isExpanded(childKey, [session, ...childSessions]);
    const task = matterTask(session);
    const review = task?.sessionId === session.id && task.status === 'review';
    const projectExecution = projectExecutions.has(session.id);
    const transferringRow = transferring.has(session.id);
    const draggable = mode === 'work' && !transferringRow && canDragSession(session, assigned(session));
    const previous = previousProjectName(session, assigned(session));
    const pinLabel = session.pinned ? '取消置顶' : '置顶';
    const archiveLabel = session.archived ? '恢复会话' : '归档';
    const followUp = sidebarStatus(session, currentView) ||
      (review ? '待核验' : pending(session) ? '待确认' : projectExecution ? '助理跟进' : '');
    const waiting = session.quota || pending(session) || session.status === 'waiting' || session.status === 'interrupted';
    const lifted = pinnedIds.has(session.id);
    const project = session.temporary ? '临时会话' : organizationProjectName(org, session.workspace);
    const meta = lifted ? project : sidebarTime(session.updated, today);
    const listIds = rowLists.get(session.id)?.ids;
    const rowIndex = listIds?.indexOf(session.id) ?? -1;
    function nudge(up: boolean, button?: HTMLButtonElement) {
      const anchor = listIds?.[rowIndex + (up ? -1 : 1)];
      if (!anchor) return;
      setMenu(undefined);
      reorderRow(session, anchor, up ? 'before' : 'after');
      requestAnimationFrame(() => {
        if (button?.isConnected && (document.activeElement === document.body || document.activeElement === button)) {
          button.focus({ preventScroll: true });
          button.scrollIntoView({ block: 'nearest' });
        }
      });
    }
    return (
      <li className="pi-session-node" key={session.id} data-moving={moving?.id === session.id || transferringRow || undefined}
        data-insert={eligible && dropKey === 'row:before:' + session.id ? 'before' :
          eligible && dropKey === 'row:after:' + session.id ? 'after' : undefined}>
        <div
          className={'pi-session-row' + (selectedId === session.id ? ' is-active' : '')}
          data-session-id={session.id}
          onContextMenu={(event) => {
            if (editing === session.id) return;
            event.preventDefault();
            setMenu(session.id);
          }}
        >
          {editing === session.id ? (
            <input className="pi-session-rename" aria-label="会话名称" autoFocus
              defaultValue={session.title} onFocus={event => event.currentTarget.select()}
              onBlur={event => finishRename(session, event.currentTarget)}
              onKeyDown={event => {
                event.stopPropagation();
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key !== 'Escape' && event.key !== 'Enter') return;
                event.preventDefault();
                const row = event.currentTarget.parentElement;
                finishRename(session, event.currentTarget, event.key === 'Escape');
                requestAnimationFrame(() => row?.querySelector('button')?.focus({ preventScroll: true }));
              }} />
          ) : (<>
          <button
            title={previous ? `${session.title} · 还可读写：${previous}` : session.title}
            data-session-drag={draggable || undefined}
            draggable={false}
            aria-busy={transferringRow || undefined}
            aria-label={session.title || '新会话'}
            aria-description={[meta, followUp, unread(session) && '未读', scheduled.has(session.id) && '已启用定时任务',
              draggable && '拖动或按 Option 加上下箭头调整顺序。拖到置顶区或其他可用项目。'].filter(Boolean).join(' · ')}
            aria-expanded={menu === session.id}
            aria-keyshortcuts={draggable ? 'F2 Shift+F10 Alt+ArrowUp Alt+ArrowDown Alt+Shift+M Alt+Shift+U' : 'F2 Shift+F10'}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault();
                setMenu(session.id);
                return;
              }
              if (event.key === 'F2' && !transferringRow) {
                event.preventDefault();
                startRename(session);
                return;
              }
              if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey) {
                if (event.code === 'KeyM' && draggable) {
                  event.preventDefault();
                  onSwitchProject(session);
                }
                if (event.code === 'KeyU' && session.status === 'idle' && session.lastReplyId) {
                  event.preventDefault();
                  (unread(session) ? onMarkRead : onMarkUnread)(session.id, session.lastReplyId);
                }
                return;
              }
              if (!draggable || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
                event.nativeEvent.isComposing || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
              event.preventDefault();
              event.stopPropagation();
              nudge(event.key === 'ArrowUp', event.currentTarget);
            }}
            onDragStart={event => event.preventDefault()}
            onPointerDown={event => beginMove(event, session)}
            onLostPointerCapture={event => { if (event.pointerId === pointer.current?.pointer) endMove(); }}
            onDoubleClick={event => {
              if (event.button === 0 && !transferringRow) startRename(session);
            }}
            onClick={event => {
              if (event.detail > 1) return;
              if (event.detail && suppressClick.current === session.id) {
                suppressClick.current = undefined;
                event.preventDefault();
                return;
              }
              if (manualUnread(session)) onMarkRead(session.id, session.lastReplyId!);
              select(session.id);
            }}
            aria-current={selectedId === session.id}
          >
            <span className="pi-session-summary">
              <span className="pi-session-first-line">
                {!lifted && (session.pinned || session.taskId || session.isChild) && (
                  <Icon size={14} name={session.pinned ? 'pin' : session.isChild ? 'swarm' :
                    isUserOwnedTakeover(session) || projectExecution ? 'chat' : 'smart'} />
                )}
                <span className="pi-label">{session.title || '新会话'}</span>
                {scheduled.has(session.id) && (
                  <span className="pi-session-schedule-mark" title="定时任务已启用">
                    <Icon name="schedule" size={13} />
                  </span>
                )}
                {unread(session) && (
                  <span className="pi-unread"
                    aria-label={manualUnread(session) ? '已标为未读' : '有新回复'}
                    title={manualUnread(session) ? '已标为未读' : '有新回复'} />
                )}
                <small className="pi-session-meta" title={lifted && !session.temporary ? projectLabel(session.workspace) : meta}>
                  {meta}
                </small>
              </span>
              {followUp && (
                <span className="pi-session-progress" title={session.quota?.reason || followUp}
                  data-tone={waiting ? 'waiting' : session.status === 'failed' ? 'failed' : 'normal'}>
                  <span className="pi-label">{followUp}</span>
                </span>
              )}
            </span>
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
          <div className="pi-session-quick-actions">
            <button type="button" title={pinLabel} aria-label={pinLabel} aria-pressed={session.pinned}
              disabled={transferringRow} onClick={() => patch(session, 'pinned')}>
              <Icon name="pin" size={15} />
            </button>
            {!session.taskId && (
              <button type="button" title={archiveLabel} aria-label={archiveLabel}
                disabled={transferringRow || ['running', 'starting', 'waiting'].includes(session.status)}
                onClick={() => patch(session, 'archived')}>
                <Icon name="archive" size={15} />
              </button>
            )}
          </div>
          {menu === session.id && (
            <div className="pi-popover pi-row-popover" ref={rowMenu} role="group" aria-label="会话操作"
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setMenu(undefined);
                  event.currentTarget.parentElement?.querySelector('button')?.focus({ preventScroll: true });
                }
              }}>
              <button disabled={projectExecution} onClick={() => { setMenu(undefined); onFork(session); }}>
                <Icon name="copy" size={15} />复制会话
              </button>
              <button title={hint('复制会话链接', 'copyId')} onClick={() => { setMenu(undefined); onCopy(session, 'id'); }}>
                <NavigationGlyph name="link" size={15} />复制会话链接
              </button>
              <button disabled={session.kind !== 'chat' || !!session.taskId}
                onClick={() => { setMenu(undefined); onSchedule(session); }}>
                <Icon name="schedule" size={15} />设置定时任务
              </button>
              <button onClick={() => { setMenu(undefined); onCopy(session, 'export'); }}>
                <Icon name="file" size={15} />导出为MarkDown
              </button>
            </div>
          )}
          </>)}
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
        {...dropZone({ kind: 'project', workspace })}
        data-project-position={target === workspace && dragging.current
          ? (projectKeys.indexOf(dragging.current) < index ? 'after' : 'before') : undefined}
        onDragOver={event => {
          const from = dragging.current;
          if (!manual || !from || from === workspace || pinnedProjects.has(from) !== pinnedProjects.has(workspace)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setTarget(workspace);
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setTarget(current => current === workspace ? undefined : current);
        }}
        onDrop={event => {
          if (!dragging.current) return;
          event.preventDefault();
          moveProject(dragging.current, workspace);
          setTarget(undefined);
          dragging.current = undefined;
        }}>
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
        >
          <button
            title={(temporary ? '临时会话' : workspace) + (manual ? ' · 拖动或按 ⌥ ↑ / ↓ 排序' : '')}
            aria-keyshortcuts={manual ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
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
            <Icon name="folder" size={17} />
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
            <NavigationGlyph name={open ? 'down' : 'right'} size={13} />
          </button>
          {!temporary && current?.workspace === workspace && (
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
              <NavigationGlyph name="more" />
            </button>
          )}
          <button
            title="在此项目新建会话"
            aria-label={temporary ? '新建临时会话' : '新建项目会话 ' + accessibleName}
            onClick={() => onNew(temporary ? undefined : workspace)}
          >
            <Icon name="plus" size={17} />
          </button>
        </div>
        {open && <ul className="pi-session-list">{group.map(renderRow)}</ul>}
      </div>
    );
  }
  if (mode === 'personal')
    return (
      <aside className="pi-sidebar pi-personal-sidebar" aria-label="个人助理导航">
        <SidebarChrome onCollapse={onCollapse} title={hint('收起侧栏', 'leftPanel')}>{modeSwitch}</SidebarChrome>
        <div className="pi-sidebar-main">
          {personalPages.map(({ id, label, icon }) => (
            <button key={id} type="button" className="pi-nav-button pi-personal-entry"
              aria-label={label} aria-current={personalPage === id}
              aria-description={id === 'chat' && unreadCompanionAlerts ? `${unreadCompanionAlerts} 条未读提醒` :
                id === 'prepared' && hasNewPreparations ? '有新成果' :
                id === 'matters' && confirmationCount > 0 ? `${confirmationCount} 待确认` : undefined}
              onClick={() => onPersonalPage(id)}>
              {id === 'matters' ? <NavigationGlyph name="matters" size={18} /> : <Icon name={icon} size={18} />}
              <span className="pi-label">{label}</span>
              {id === 'chat' && unreadCompanionAlerts > 0 && <span className="companion-nav-unread" aria-hidden="true">
                {unreadCompanionAlerts}
              </span>}
              {id === 'prepared' && hasNewPreparations && <span className="gallery-dot" aria-hidden="true" />}
              {id === 'matters' && confirmationCount > 0 && <span className="gallery-confirm-count" aria-hidden="true">
                {confirmationCount} 待确认
              </span>}
            </button>
          ))}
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
            <NavigationGlyph name="settings" size={18} />设置
          </button>
          {meter}
        </div>
      </aside>
    );
  return (
    <aside className="pi-sidebar" aria-label="会话导航" data-session-moving={eligible || undefined}
      onPointerDownCapture={event => { if (event.isPrimary && pointer.current) endMove(); }}
      onPointerMoveCapture={movePointer}
      onPointerUpCapture={releasePointer}
      onPointerCancelCapture={event => { if (event.pointerId === pointer.current?.pointer) endMove(); }}
      data-drop-active={eligible ? dropKey === 'pin' : undefined}>
      <SidebarChrome onCollapse={onCollapse} title={hint('收起侧栏', 'leftPanel')}>{modeSwitch}</SidebarChrome>
      <WorkNavigationActions
        snapshot={snapshot} selectedId={selectedId} onSelect={select} hint={hint}
        reviewCount={reviewSessions.size + linkedReview.size} reviewing={reviewing} onToggleReview={() => {
          setMenu(undefined);
          setReviewGroups(previous => previous ? undefined : {});
        }}
        onNew={() => onNew()} onNewProject={() => onNew(undefined, true)} onSearch={onSearch} onResources={onResources} onSchedules={onSchedules}
      />
      <div className="pi-sidebar-main" ref={sessionList} onScroll={event => {
        if (!reviewing && event.currentTarget.clientHeight > 0) listScroll.current = event.currentTarget.scrollTop;
      }}>
        {!reviewing && getAgentProfiles(snapshot.settings)
          .filter((item) => item.pinned && roleAvailableIn(item, selectedWorkspace))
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
        {(!reviewing || pinned.length > 0) && <div className="pi-section-title" ref={projectHeading}>
          {browsing ? (
            <button type="button" className="pi-pinned-heading" aria-expanded={pinnedOpen}
              {...dropZone({ kind: 'pin' })} onClick={() => toggleGroup(pinKey, pinnedOpen)}>
              <Icon name="pin" size={15} />置顶
              <NavigationGlyph name={pinnedOpen ? 'down' : 'right'} size={13} />
              {!pinnedOpen && groupStatus(withChildren(pinned))}
            </button>
          ) : <span>已归档</span>}
          {!reviewing && <div className="pi-sidebar-controls">
            {browsing && (
              <SidebarMenu view={view} change={changeView} projects={projectKeys} filtered={filtered} />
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
          </div>}
        </div>}
        {pinned.length > 0 && pinnedOpen && (
          <section className="pi-pinned-sessions" aria-label="置顶会话" {...dropZone({ kind: 'pin' })}>
            <ul className="pi-session-list pi-pinned-list">{pinned.map(renderRow)}</ul>
          </section>
        )}
        {browsing && flat && (!reviewing || flatRows.length > 0) && <span className="pi-flat-label">本地任务</span>}
        {!reviewing && filtered && (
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
        {!reviewing && browsing && assistantWork?.enabled && <AssistantWorkNav controller={assistantWork} />}
        {assistantWork && linkedReplies.length > 0 && (
          <section className="pi-assistant-work-nav" aria-label="助理项目">
            <div className="pi-section-title">个人助理</div>
            {linkedReplies.map(({ location, title }) => (
              <button key={location.sessionId} type="button" title={title} data-assistant-review={location.sessionId}
                aria-current={assistantWork.target?.location?.sessionId === location.sessionId}
                onClick={() => assistantWork.open(location)}>
                <Icon name="chat" size={14} /><span className="pi-label">{title}</span>
              </button>
            ))}
          </section>
        )}
        {sessions.length === 0 && !linkedReplies.length && (flat || !projectKeys.length) && (!browsing || !assistantWork?.enabled || filtered) && (
          <p className="pi-project-empty">
            {reviewing ? '暂无待审核会话' : archived ? '暂无归档会话' : filtered ? '没有符合筛选条件的会话' : '暂无会话'}
          </p>
        )}
        {flat ? (
          <ul className="pi-session-list pi-flat-session-list">{flatRows.map(renderRow)}</ul>
        ) : (
          <>
            {plainProjects
              .filter(([, group]) => !filtered || group.length > 0)
              .map((row) => renderProject(row))}
          </>
        )}
        {!reviewing && browsing && assistantWork?.enabled && <AssistantWorkNav controller={assistantWork} recent />}
      </div>
      <div className="pi-moving-session" ref={ghost} aria-hidden="true" hidden={!eligible}>
        {eligible && (source?.title || '新会话')}
      </div>
      {organizer.dialogs}
      {pendingDrop && candidate && (
        <dialog ref={confirmDrop} className="pi-confirm-project-drop" aria-label="确认移动会话"
          onCancel={event => { event.preventDefault(); setPendingDrop(undefined); }}>
          <h2>移动会话到「<bdi>{projectLabel(pendingDrop.destination)}</bdi>」？</h2>
          <p>将「<bdi>{candidate.title}</bdi>」从「<bdi>{candidate.temporary ? '临时会话' : projectLabel(candidate.workspace)}</bdi>」移至目标项目。</p>
          <p>{candidate.temporary || pendingDrop.destination === temporaryGroup || !snapshot.sessions.some(s=>!s.archived && s.workspace===pendingDrop.destination)
            ? '会话记录保留，文件不会移动。' : '此会话可读写原项目和目标项目，跨项目操作需审批。'}</p>
          <footer>
            <button type="button" className="pi-button" onClick={() => setPendingDrop(undefined)}>取消</button>
            <button type="button" className="pi-button pi-primary" onClick={() => {
              const session = confirmedTarget();
              setPendingDrop(undefined);
              if (session) void moveSession(session, pendingDrop.destination);
            }}>确认移动</button>
          </footer>
        </dialog>
      )}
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
            {destination && <span>{source?.temporary || hoveredProject === temporaryGroup
              ? '文件不会移动' : '两项目可读写，跨项目操作需审批'}</span>}
          </div>
        )}
        <button
          className="pi-icon-button pi-sidebar-settings"
          aria-label="设置"
          title={hint('设置', 'settings')}
          onClick={() => onSettings()}
        >
          <NavigationGlyph name="settings" size={18} />设置
        </button>
        {meter}
      </div>
    </aside>
  );
}
