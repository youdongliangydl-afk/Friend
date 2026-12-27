import { WorkDeliveryEditor, workDeliveryPlan } from './DeliveryProgressView';
import { attachmentProject, mergeDraftPaths } from './mention-options';
import { FriendMark } from './FriendMark';
import { restoreBrandPreferences } from './brand-storage';
import { CapabilityDock } from './CapabilityDock';
import { ModePicker, ModeActions } from './ModePicker';
import { TraceView, ChatTabs } from './TraceView';
import {
  fileKey,
  fileVersionLabel,
  draftDelivery,
  assistantFeed,
  personalChatProgress,
  resolveDraftDelivery,
  taskFileVersions,
  reportCards,
  groupTasksByMatter,
  matterLabel,
  matterRecord,
  type TaskFileRef,
  type TaskFile,
} from './assistant-desk';
import { matterTaskState } from './matter-task-status';
import { personalDeliveryFile } from './personal-delivery-report';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { desktopPrefs } from '../preferences';
import { isQuote, quoteMessage } from '../message-quote';
import type { MessageQuote } from '../shared';
import { matchShortcut, shortcutLabel, type ShortcutId } from '../shortcuts';
import { applyAppearance } from './Appearance';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Action, MatterRecord, Message, Mode, Session, Snapshot, Task, View } from '../shared';
import type { WorkExecutionLink } from '../personal-board-contract';
import { type Act, Conversation, isBusy, nameOf } from './Conversation';
import type { TreeState } from './ProjectTree';
import { NewMatter } from './NewMatter';
import { HandoffDialog } from './HandoffDialog';
import { ProjectDialog } from './ProjectDialog';
import { SessionCopyMenu } from './SessionCopyMenu';
import { Composer } from './Composer';
import { WaitResults } from './WaitResults';
import { isWaitOwner, waitSummaryScope } from './work-wait';
import { DraftBuffer, draftScope, draftToken, pendingDraft, type DraftNotice } from './draft-buffer';
import { BrowserLinkContext } from './FilePreview';
import { clearAssistantDesk, AssistantPanel, ReportLinks } from './AssistantPanel';
import { WorkspaceSidebar, manualUnreadMark } from './WorkspaceSidebar';
import ChatSchedule from './ChatSchedule';
import { TerminalPanel } from './Terminal';
import { SettingsPanel, type SettingsTarget } from './SettingsPanel';
import { GlobalSearch, type PaletteAction, type SearchTab } from './GlobalSearch';
import { pruneWidgetStates } from './WidgetFrame';
import { pruneTrials } from './GeneratedUI';
import { pruneTurnMarks } from './turn-preview';
import { QuotaInbox } from './QuotaStatus';
import { ConversationFinder } from './ConversationFinder';
import { revealFilteredStep } from './reveal-search';
import type { FileSpot } from './ProjectMatches';
import { useWallpaper } from './Wallpaper';
import { FirstConnection } from './FirstConnection';
import { QuitWaiting } from './QuitWaiting';
import { relatedTasks, RelatedTasks, renderTaskMention } from './TaskLinks';
import { Workbench, type WorkbenchSelection, type ReadingState } from './Workbench';
import { WorkspaceTabs } from './WorkspaceTabs';
import {
  workTab,
  chatTab,
  type Deck,
  type WorkspaceTab,
  emptyDeck,
  currentTab,
  reorderTab,
  visitTab,
  closeTab,
  toggleFilePin,
} from './workspace-tabs';
import {
  clearWorkspace,
  forgetWorkspaceKeys,
  independentChat,
  ordinaryOwner,
  persistWorkspace,
  restoreWorkspace,
  workspaceKey,
} from './workspace-cache';
import { reportedFile } from './reported-file';
import { PersonalTaskBoard } from './PersonalTaskBoard';
import { usePersonalDecisionFeed } from './personal-decision-feed';
import { SessionRolePicker } from './SessionRolePicker';
import { ProductModeSwitch } from './ProductModeSwitch';
import {
  boardItemId,
  boardMountKey,
  enterableWorkSessions,
  isTaskProgressEntry,
  nextBoardRequest,
  parseSavedProductMode,
  personalEntryLabels,
  productModeKey,
  resolveInitialMode,
  resolveWorkSession,
  scopeSnapshot,
  scopeWorkView,
  selectionAllowed,
  type BoardEntry,
  type PersonalPage,
  type ProductMode,
} from './product-workspace-mode';
import './app.css';
import './app-chat.css';
import './ordinary-shell.css';
import './assistant-shell.css';
import '../../renderer/markdown-code.css';
import './friend-brand.css';
import { DeliveryReader, DeliveryBodies, deliveryNumbers } from './DeliveryReader';
import './delivery-reader.css';
import { MatterRail } from './MatterRail';
import { PersonalStatusStrip } from './PersonalStatusStrip';
import { usePersonalSupply } from './usePersonalSupply';
import './personal-rail.css';
import { MatterGuide } from './MatterGuide';
import { PersonalRunInfo } from './PersonalRunInfo';
import './personal-air.css';

const bridge = window.friendPi;
// On small windows the workbench is modal. Entering the chat should leave the
// composer reachable. Opening a particular task, file or matter is explicit.
const dockAssistantOnEntry = () => !window.matchMedia('(max-width: 950px)').matches;
const savedRecord = <T,>(key: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback;
  } catch {
    return fallback;
  }
};
function saveRecord<T>(key: string, value: T) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
function savedAttachmentDrafts(): Record<string, string[]> {
  const raw = savedRecord<unknown>(ATTACHMENT_CACHE, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string[]> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const paths = [
      ...new Set(
        value.filter(
          (path): path is string => typeof path === 'string' && path.length > 0 && path.length <= 4096 && !draftToken(path),
        ),
      ),
    ].slice(0, 20);
    if (paths.length) result[id] = paths;
  }
  return result;
}
try {
  restoreBrandPreferences(localStorage);
} catch {
  // Local storage can be unavailable or full. Keep the source data and allow startup.
}
const QUOTE_CACHE = 'friend-pi-draft-quotes';
const DRAFT_CACHE = 'friend-pi-draft-pending',
  ATTACHMENT_CACHE = 'friend-pi-draft-attachments',
  TASK_REF_CACHE = 'friend-pi-task-refs';
const savedSelection = () => {
  try {
    return localStorage.getItem('friend-pi-session') || undefined;
  } catch {
    return undefined;
  }
};
function rememberSelection(id?: string) {
  try {
    if (id) localStorage.setItem('friend-pi-session', id);
    else localStorage.removeItem('friend-pi-session');
  } catch {}
}
function messageError(e: unknown) {
  return (e instanceof Error ? e.message : String(e)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
}
function RenameDialog({
  session,
  onClose,
  onSave,
}: {
  session: Session;
  onClose: () => void;
  onSave: (value: string) => Promise<void>;
}) {
  const [text, setText] = useState(session.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    if (!text.trim() || saving) return;
    setSaving(true);
    try {
      await onSave(text.trim());
      onClose();
    } catch (e) {
      setError(messageError(e));
      setSaving(false);
    }
  }
  return (
    <div
      className="pi-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section className="pi-modal" role="dialog" aria-modal="true" aria-label="重命名会话">
        <h2>重命名会话</h2>
        <input
          autoFocus
          aria-label="会话名称"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save();
          }}
        />
        {error && <p className="pi-danger">{error}</p>}
        <div className="pi-modal-actions">
          <button className="pi-button" onClick={onClose}>
            取消
          </button>
          <button
            className="pi-button pi-primary"
            disabled={saving || !text.trim()}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </section>
    </div>
  );
}
type RewindRow = { path: string; action: 'restore' | 'delete' | 'skip'; reason?: string };
function RewindDialog({
  session,
  message,
  onClose,
  onApply,
}: {
  session: Session;
  message: Message;
  onClose: () => void;
  onApply: () => Promise<void>;
}) {
  const [rows, setRows] = useState<RewindRow[]>(),
    [error, setError] = useState(''),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    bridge
      .rewind(session.id, message.id)
      .then((result) => {
        if (active) setRows(result);
      })
      .catch((e) => {
        if (active) setError(messageError(e));
      });
    return () => {
      active = false;
    };
  }, [session.id, message.id]);
  async function apply() {
    setSaving(true);
    setError('');
    try {
      await onApply();
      onClose();
    } catch (e) {
      setSaving(false);
      setError(messageError(e));
    }
  }
  return (
    <div
      className="pi-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <section className="pi-modal pi-rewind-modal" role="dialog" aria-modal="true" aria-label="从此处回退">
        <h2>从此处回退</h2>
        <p>将从此条消息之前恢复会话内容，并依照以下清单处理文件。原会话将归档。</p>
        <blockquote>
          {message.text.slice(0, 220)}
          {message.text.length > 220 ? '…' : ''}
        </blockquote>
        {rows ? (
          <div className="pi-rewind-list">
            {rows.length ? (
              rows.map((row) => (
                <div key={row.path}>
                  <span className={'pi-rewind-action ' + row.action}>
                    {row.action === 'restore' ? '恢复' : row.action === 'delete' ? '删除' : '跳过'}
                  </span>
                  <div>
                    <strong>{row.path}</strong>
                    {row.reason && <small>{row.reason}</small>}
                  </div>
                </div>
              ))
            ) : (
              <p>此次回退没有文件变更。</p>
            )}
          </div>
        ) : (
          !error && <p>正在检查受影响的文件…</p>
        )}
        {error && (
          <p className="pi-danger" role="alert">
            {error}
          </p>
        )}
        <div className="pi-modal-actions">
          <button className="pi-button" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button className="pi-button pi-primary" disabled={!rows || saving} onClick={() => void apply()}>
            {saving ? '正在回退…' : '确认回退'}
          </button>
        </div>
      </section>
    </div>
  );
}
function ResetAssistantDialog({
  snapshot,
  onClose,
  onReset,
}: {
  snapshot: Snapshot;
  onClose: () => void;
  onReset: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<{ messages: number; queued: number }>();
  const [previewError, setPreviewError] = useState(false),
    [saving, setSaving] = useState(false),
    [error, setError] = useState('');
  const assistantId = snapshot.assistantId;
  useEffect(() => {
    if (!assistantId) {
      setPreview({ messages: 0, queued: 0 });
      return;
    }
    let active = true;
    bridge
      .view(assistantId)
      .then((view) => {
        if (active)
          setPreview({
            messages: view.messages.filter((m) => m.role !== 'tool').length,
            queued: view.queue.length,
          });
      })
      .catch(() => {
        if (active) setPreviewError(true);
      });
    return () => {
      active = false;
    };
  }, [assistantId]);
  async function reset() {
    setSaving(true);
    setError('');
    try {
      await onReset();
      onClose();
    } catch (e) {
      setError(messageError(e));
      setSaving(false);
    }
  }
  return (
    <div
      className="pi-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <section className="pi-modal pi-reset-modal" role="dialog" aria-modal="true" aria-label="初始化助理">
        <h2>初始化助理</h2>
        <p>
          将结束助理正在处理的事项，清除助理对话、事项历史、参考资料副本、日程及关联的草稿和引用。原始资料、普通会话及其文件会保留。
        </p>
        <div className="pi-reset-grid">
          <div>
            <span>对话消息</span>
            <strong>{preview?.messages ?? (previewError ? '未知' : '…')}</strong>
          </div>
          <div>
            <span>待发送消息</span>
            <strong>{preview?.queued ?? (previewError ? '未知' : '…')}</strong>
          </div>
          <div>
            <span>事项</span>
            <strong>{groupTasksByMatter(snapshot.tasks, snapshot.matters).length}</strong>
          </div>
          <div>
            <span>定时事项</span>
            <strong>{snapshot.tasks.filter((t) => t.schedule || t.next).length}</strong>
          </div>
          <div>
            <span>关联会话</span>
            <strong>{snapshot.sessions.filter((s) => s.taskId || s.kind === 'task').length}</strong>
          </div>
          <div>
            <span>任务交付记录</span>
            <strong>{snapshot.tasks.reduce((n, t) => n + t.files.length, 0)}</strong>
          </div>
        </div>
        {previewError && <p className="pi-danger">当前对话消息统计不可用。</p>}
        {error && (
          <p className="pi-danger" role="alert">
            {error}
          </p>
        )}
        <div className="pi-modal-actions">
          <button className="pi-button" autoFocus disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            className="pi-button pi-reset-confirm"
            disabled={saving || (!preview && !previewError)}
            onClick={() => void reset()}
          >
            {saving ? '正在初始化…' : '确认初始化'}
          </button>
        </div>
      </section>
    </div>
  );
}
function ScheduleDirectory({
  snapshot,
  onClose,
  onOpen,
  onNew,
}: {
  snapshot: Snapshot;
  onClose: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const chats = snapshot.sessions.filter((s) => s.kind === 'chat' && !s.taskId && !s.archived);
  const schedules = snapshot.chatSchedules ?? [];
  const existing = chats.filter((s) => schedules.some((item) => item.sessionId === s.id));
  const others = chats.filter((s) => !schedules.some((item) => item.sessionId === s.id));
  function row(session: Session) {
    const schedule = schedules.find((item) => item.sessionId === session.id);
    return (
      <button className="pi-schedule-directory-row" key={session.id} onClick={() => onOpen(session.id)}>
        <Icon name={schedule ? 'schedule' : 'chat'} size={19} />
        <span>
          <strong>{session.title}</strong>
          <small>
            {schedule?.next
              ? '下次 ' + new Date(schedule.next).toLocaleString()
              : schedule
                ? '已保存日程'
                : session.temporary
                  ? '临时工作区'
                  : nameOf(session.workspace)}
          </small>
        </span>
        <span>{schedule ? (schedule.enabled ? '已启用' : '已暂停或结束') : '设置'}</span>
        <Icon name="forward" size={15} />
      </button>
    );
  }
  return (
    <div
      className="pi-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        className="pi-modal pi-schedule-directory"
        role="dialog"
        aria-modal="true"
        aria-label="定时任务"
      >
        <header>
          <h2>定时任务</h2>
          <button className="pi-icon-button" aria-label="关闭定时列表" onClick={onClose}>
            ×
          </button>
        </header>
        <div className="pi-schedule-directory-list">
          {existing.length > 0 && (
            <div>
              <h3>已设置</h3>
              {existing.map(row)}
            </div>
          )}
          {others.length > 0 && (
            <div>
              <h3>为会话设置日程</h3>
              {others.map(row)}
            </div>
          )}
          {!chats.length && <p>新建会话后可以设置定时任务。</p>}
        </div>
        <div className="pi-modal-actions">
          {!chats.length && (
            <button className="pi-button pi-primary" onClick={onNew}>
              新建会话
            </button>
          )}
          <button className="pi-button" onClick={onClose}>
            完成
          </button>
        </div>
      </section>
    </div>
  );
}
function AdoptDialog({
  view,
  scheduled,
  submit,
  onCancel,
}: {
  view: View;
  scheduled: boolean;
  submit: (goal: string) => Promise<void>;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [goal, setGoal] = useState(''),
    [sending, setSending] = useState(false),
    [failure, setFailure] = useState('');
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const latest = view.messages.findLast((m) => m.role === 'assistant' && !m.error && m.text)?.text;
  const warning =
    view.session.workMode && view.session.workMode !== 'normal'
      ? '请先切换回普通工作模式，再交给助理。'
      : scheduled
        ? '会话已有独立日程。请先在定时任务中处理日程。'
        : isBusy(view) || view.queue.length || view.unresolved?.length
          ? '请先处理本轮工作、待核实的操作和排队消息。'
          : '';
  return (
    <dialog
      ref={dialog}
      className="pi-adopt"
      aria-label="交给助理跟进"
      onCancel={(e) => {
        e.preventDefault();
        if (!sending) onCancel();
      }}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!goal.trim() || warning || sending) return;
          setSending(true);
          try {
            await submit(goal.trim());
          } catch (error) {
            setFailure(messageError(error));
            setSending(false);
          }
        }}
      >
        <h2>交给助理跟进</h2>
        <strong>{view.session.title}</strong>
        <p title={view.session.workspace}>{view.session.temporary ? '临时工作区' : view.session.workspace}</p>
        {latest && (
          <blockquote>
            {latest.slice(0, 220)}
            {latest.length > 220 ? '…' : ''}
          </blockquote>
        )}
        <label>
          下一步做什么？
          <textarea
            required
            maxLength={3000}
            autoFocus
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="例如，核对这份报告的来源，标出还需确认的内容。"
            rows={3}
          />
        </label>
        <p>
          助理将读取原会话和交付内容，并在此工作区自动批准已启用的工具操作，包括文件写入、命令及外部工具。你可以随时接管。
        </p>
        <p>确认后这个会话交给个人助理，界面会切到 Personal 的任务面板；原会话留在当前项目。</p>
        {(warning || failure) && (
          <div className="pi-danger" role="alert">
            {warning || failure}
          </div>
        )}
        <div className="pi-modal-actions">
          <button type="button" onClick={onCancel} disabled={sending}>
            取消
          </button>
          <button
            type="submit"
            className="pi-button pi-primary"
            disabled={sending || !!warning || !goal.trim()}
          >
            开始跟进
          </button>
        </div>
      </form>
    </dialog>
  );
}
function visibleSnapshot(source: Snapshot): Snapshot {
  if (desktopPrefs(source.settings).assistantEnabled) return source;
  // Keep the original IDs for draft/attachment recovery even while the UI is paused.
  const hidden = new Set(
    source.sessions.filter((s) => s.kind === 'assistant' || (s.taskId && !s.takeover)).map((s) => s.id),
  );
  for (const session of source.sessions) {
    if (session.isChild && session.parentId && hidden.has(session.parentId)) hidden.add(session.id);
  }
  return {
    ...source,
    assistantId: undefined,
    tasks: [],
    matters: [],
    sessions: source.sessions.filter((s) => !hidden.has(s.id)),
    terminalTasks: source.terminalTasks?.filter((task) => !hidden.has(task.sessionId)),
  };
}
function App() {
  useWallpaper();
  const [rawSnapshot, setSnapshot] = useState<Snapshot>();
  const savedMode = useRef(parseSavedProductMode(savedRecord(productModeKey, null)));
  const [mode, setMode] = useState<ProductMode>(savedMode.current.mode ?? 'work');
  const [personalPage, setPersonalPage] = useState<PersonalPage>(savedMode.current.page ?? 'chat');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const personalPageRef = useRef(personalPage);
  personalPageRef.current = personalPage;
  const lastWorkSession = useRef<string | undefined>(savedMode.current.workSession);
  const modeToken = useRef(0);
  const assistantEntry = useRef<Promise<string | undefined> | undefined>(undefined);
  const workScope = useMemo(() => scopeSnapshot(rawSnapshot, 'work'), [rawSnapshot]);
  const personalScope = useMemo(() => scopeSnapshot(rawSnapshot, 'personal'), [rawSnapshot]);
  const workIds = useMemo(
    () => new Set((workScope?.sessions ?? []).map((session) => session.id)),
    [workScope],
  );
  const snapshot = mode === 'work' ? workScope : personalScope;
  const rawSnapshotRef = useRef(rawSnapshot);
  rawSnapshotRef.current = rawSnapshot;
  useLayoutEffect(() => {
    if (!snapshot) return;
    const prefs = desktopPrefs(snapshot.settings);
    const sync = () => applyAppearance(prefs);
    sync();
    if (prefs.theme !== 'system' || (!prefs.foregroundColor && !prefs.backgroundColor)) return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [snapshot?.settings.desktop]);
  const [selectedId, setSelectedId] = useState<string | undefined>(savedSelection);
  const [capSession, setCapSession] = useState<string>();
  const [traceSession, setTraceSession] = useState<{id: string; messageId?: string}>();
  const [views, setViews] = useState<Record<string, View>>({});
  // A cached conversation is enough to start reading chat history. Waits require a current lookup.
  const [waitOwner, setWaitOwner] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const settingsOpenedWide = useRef(false);
  // Restore in the commit that removes the settings view. A deferred frame
  // would steal focus from the first click or Enter in the newly visible chat.
  useLayoutEffect(() => {
    if (settingsOpen || !returnFocus.current) return;
    const previous = returnFocus.current;
    returnFocus.current = null;
    if (previous.isConnected && previous !== document.body) previous.focus({ preventScroll: true });
    else
      document
        .querySelector<HTMLElement>('.pi-chat-area textarea[aria-label="输入消息"]')
        ?.focus({ preventScroll: true });
  }, [settingsOpen]);
  const [sizes, setSizes] = useState(() => savedRecord<Record<string, number>>('friend:panes', {}));
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [finder, setFinder] = useState<{
    id: string;
    term?: string;
    messageId?: string;
    version: number;
    startInFile?: boolean;
  }>();
  const [fileSpot, setFileSpot] = useState<FileSpot>();
  const [palette, setPalette] = useState<SearchTab>();
  const [handoff, setHandoff] = useState<Session>();
  const [projectDialog, setProjectDialog] = useState<Session>();
  const prior = useRef<string[]>([]),
    later = useRef<string[]>([]);
  const moving = useRef(false);
  const finderVersion = useRef(0);
  const closeFinder = useCallback(() => {
    setFinder(undefined);
    setFileSpot(undefined);
    // The composer stays mounted. A deferred focus can steal keystrokes from a reopened finder.
    document
      .querySelector<HTMLTextAreaElement>('.pi-chat-area:not(.pi-side-chat) textarea[aria-label="输入消息"]')
      ?.focus({ preventScroll: true });
  }, []);
  const [terminalState, setTerminalState] = useState<'open' | 'hidden' | 'closed'>('closed');
  const terminalOpen = terminalState === 'open';
  function toggleTerminal() {
    setTerminalState((state) => (state === 'open' ? 'hidden' : 'open'));
    if (terminalOpen)
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>('.pi-chat-area textarea[aria-label="输入消息"]')
          ?.focus({ preventScroll: true }),
      );
  }
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const panelVisibility = useRef(new Map<string, boolean>());
  const prefs = desktopPrefs(snapshot?.settings);
  const ownerId = rawSnapshot?.assistantId;
  const boardPage = mode === 'personal' && personalPage === 'board';
  const decisionFeed = usePersonalDecisionFeed(prefs.assistantEnabled ? ownerId : undefined, mode === 'personal');
  const [railOpen,setRailOpen] = useState(dockAssistantOnEntry);
  const [railWide,setRailWide] = useState(false);
  const [railTab,setRailTab] = useState<'matters' | 'files'>('matters');
  // A rail selection lives only while its detail is visible. Never persist it
  // in the one-message draft cache or restore it on another launch.
  const [railLink, setRailLink] = useState<{ owner: string; key: string }>();
  const leaveDetail = useCallback((key: string) => {
    setRailLink(link => link?.key === key ? undefined : link);
  }, []);
  const linkedMatter = railLink && railLink.owner === ownerId && mode === 'personal' &&
    !boardPage && railOpen && selectedId === ownerId ? railLink.key : undefined;
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 950px)');
    const onResize = () => { if (narrow.matches) setRailOpen(false); };
    narrow.addEventListener('change',onResize);
    return () => narrow.removeEventListener('change',onResize);
  }, []);
  const [assistantNavOverride, setAssistantNav] = useState<boolean>();
  const assistantNav = assistantNavOverride ?? !prefs.collapseOnAssistant;
  useLayoutEffect(() => setAssistantNav(undefined), [prefs.collapseOnAssistant]);
  function keyHint(id: ShortcutId) {
    const binding = shortcutLabel(id, prefs);
    return binding ? ' · ' + binding : '';
  }
  const [inspectedFile, setInspectedFile] = useState<TaskFileRef>();
  const [inspectThreadId, setInspectThreadId] = useState<string>();
  const [displayedThread, setDisplayedThread] = useState<string>();
  const [maximized, setMaximized] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  // The old assistant desk is never mounted by a task entry: only an explicit
  // choice mounts it, and closing the panel or leaving Personal drops it again.
  const [legacyDesk, setLegacyDesk] = useState(false);
  const [boardEntry, setBoardEntry] = useState<BoardEntry>();
  // A new epoch remounts the panel, so a manual re-selection returns to the list
  // even when the board is already mounted on a detail or a thread view.
  const [boardEpoch, setBoardEpoch] = useState(0);
  const boardRequest = useRef<number | undefined>(undefined);
  const boardReturn = useRef<{ ownerId: string; sessionId: string; entry: Omit<BoardEntry, 'request'> } | undefined>(undefined);
  useEffect(() => {
    if (workbenchOpen) setCapSession(undefined);
  }, [workbenchOpen]);
  useEffect(() => {
    if (workbenchOpen && mode === 'personal') return;
    setLegacyDesk(false);
    setDisplayedThread(undefined);
  }, [workbenchOpen, mode]);
  useLayoutEffect(() => {
    if (selectedId && !invalidSessions.current.has(selectedId))
      panelVisibility.current.set(selectedId, workbenchOpen);
  }, [selectedId, workbenchOpen]);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [sessionNotice, setSessionNotice] = useState('');
  useEffect(() => {
    if (!sessionNotice) return;
    const timer = setTimeout(() => setSessionNotice(''), 2000);
    return () => clearTimeout(timer);
  }, [sessionNotice]);
  async function copySession(session: Session, kind: 'id' | 'workspace' | 'export') {
    setSessionMenuOpen(false);
    try {
      if (kind === 'export') {
        const result = await bridge.exportSession(session.id);
        if (result?.path) setSessionNotice('已导出到 ' + result.path);
        return;
      }
      await navigator.clipboard.writeText(session[kind]);
      setSessionNotice(kind === 'id' ? '已复制会话 ID' : '已复制工作目录');
    } catch {
      setSessionNotice(kind === 'export' ? '导出失败，请重试。' : '复制失败，请重试。');
    }
  }
  const [decks, setDecks] = useState<Record<string, Deck>>({});
  const [workspaceWidths, setWorkspaceWidths] = useState<Record<string, number>>({});
  const reading = useRef(new Map<string, ReadingState>());
  const trees = useRef(new Map<string, TreeState>());
  function projectTree(id: string) {
    const key =
      selectedId && ordinaryOwner(snapshot?.sessions.find((session) => session.id === selectedId))
        ? workspaceKey(selectedId, id)
        : id;
    let state = trees.current.get(key);
    if (!state) {
      state = { visible: false, folders: new Set() };
      if (trees.current.size >= 80) trees.current.delete(trees.current.keys().next().value!);
      trees.current.set(key, state);
    }
    return state;
  }
  // A streaming delta changes the snapshot every few milliseconds. Only persist
  // when workspace state or session ownership changes, never on every token.
  const cacheSessions = useRef(snapshot?.sessions);
  cacheSessions.current = snapshot?.sessions;
  const restoreEnabled = desktopPrefs(snapshot?.settings).restoreWorkbench;
  const cacheMembership = snapshot?.sessions
    .map((s) => [s.id, s.kind, s.archived, s.taskId, s.parentId, s.isChild, s.workspace].join('\0'))
    .sort()
    .join('\n');
  const persistWorkbench = useCallback(() => {
    if (!cacheSessions.current) return;
    if (!restoreEnabled) {
      clearWorkspace(localStorage);
      return;
    }
    persistWorkspace(localStorage, cacheSessions.current, {
      decks,
      visible: panelVisibility.current,
      reading: reading.current,
      trees: trees.current,
      widths: workspaceWidths,
    });
  }, [restoreEnabled, cacheMembership, decks, workspaceWidths]);
  const persistLatest = useRef(persistWorkbench);
  persistLatest.current = persistWorkbench;
  const workbenchSave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const workspaceMemoryChanged = useCallback(() => {
    clearTimeout(workbenchSave.current);
    workbenchSave.current = setTimeout(() => persistLatest.current(), 120);
  }, []);
  useLayoutEffect(() => {
    persistWorkbench();
  }, [persistWorkbench, selectedId, workbenchOpen]);
  useEffect(() => {
    const flush = () => {
      clearTimeout(workbenchSave.current);
      persistLatest.current();
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      clearTimeout(workbenchSave.current);
    };
  }, []);
  const storedDeck = (selectedId && decks[selectedId]) || emptyDeck;
  const deck = mode === 'work'
    ? { ...storedDeck, tabs: storedDeck.tabs.filter((tab) => workIds.has(tab.sessionId)) }
    : storedDeck;
  const activeTab = currentTab(deck, selectedId ?? '');
  // A tab never surfaces a session the current mode does not show.
  const tabVisible = mode !== 'work' || workIds.has(activeTab.sessionId);
  const sideId = activeTab.type !== 'work' && tabVisible ? activeTab.sessionId : undefined;
  const fileSelection = activeTab.selection;
  const workbenchSessionId =
    activeTab.type === 'work' && fileSelection && tabVisible ? activeTab.sessionId : undefined;
  const secondarySession =
    sideId ||
    (selectedId === snapshot?.assistantId && legacyDesk && workbenchOpen && !workbenchSessionId
      ? displayedThread
      : undefined);
  function visit(tab: WorkspaceTab, replace = false) {
    if (!selectedId) return;
    setDecks((existing) => ({
      ...existing,
      [selectedId]: visitTab(
        existing[selectedId] ?? emptyDeck,
        tab,
        desktopPrefs(snapshot?.settings).separateFiles,
        replace,
      ),
    }));
    setWorkbenchOpen(true);
  }
  function closeWorkspaceTab(id: string) {
    if (!selectedId) return;
    reading.current.delete(JSON.stringify([selectedId, id]));
    setDecks((existing) => ({ ...existing, [selectedId]: closeTab(existing[selectedId] ?? emptyDeck, id) }));
  }
  function readingMemory() {
    const key = JSON.stringify([selectedId, activeTab.id]);
    const items = reading.current;
    if (!items.has(key)) {
      if (items.size >= 80) items.delete(items.keys().next().value!);
      items.set(key, {});
    }
    return items.get(key)!;
  }
  const [seen, setSeen] = useState(() => savedRecord<Record<string, string>>('friend:seen-replies', {}));
  // Manual unread marks live in the same receipt map, keyed to the reply they were marked against.
  const isManualUnreadMark = (value: string | undefined) =>
    typeof value === 'string' && value.startsWith('\u0000unread:');
  function updateSeen(change: (previous: Record<string, string>) => Record<string, string>) {
    setSeen((previous) => {
      const next = change(previous);
      if (next === previous) return previous;
      saveRecord('friend:seen-replies', next);
      return next;
    });
  }
  function markSessionUnread(id: string, replyId: string) {
    if (!replyId) return;
    updateSeen((previous) =>
      previous[id] === manualUnreadMark(replyId)
        ? previous
        : { ...previous, [id]: manualUnreadMark(replyId) },
    );
  }
  function markSessionRead(id: string, replyId: string) {
    if (!replyId) return;
    updateSeen((previous) => (previous[id] === replyId ? previous : { ...previous, [id]: replyId }));
  }
  const [error, setError] = useState('');
  const [focusVersions, setFocusVersions] = useState<Record<string, number>>({});

  const [rename, setRename] = useState<Session>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draftBuffers = useRef(new Map<string,DraftBuffer>());
  const draftScopes = useRef(new Map<string,string>());
  const recoveredQuotes = useRef(new Map<string,MessageQuote>());
  const [draftNotices,setDraftNotices] = useState<Record<string,DraftNotice>>({});
  const [attachments, setAttachments] = useState<Record<string, string[]>>({});
  const [restoredAttachments, setRestoredAttachments] =
    useState<Record<string, string[]>>(savedAttachmentDrafts);
  const [taskRefs, setTaskRefs] = useState<Record<string, string>>(() => savedRecord(TASK_REF_CACHE, {}));
  const [quotes, setQuotes] = useState<Record<string, MessageQuote>>(() =>
    Object.fromEntries(
      Object.entries(savedRecord<Record<string, MessageQuote>>(QUOTE_CACHE, {})).filter(([, value]) =>
        isQuote(value) && !('draftRef' in value),
      ),
    ),
  );
  const quotesLive = useRef(quotes);
  function saveQuotes(next: Record<string, MessageQuote>) {
    quotesLive.current = next;
    // Recovered references are owned and revalidated by the main process on every reopen.
    saveRecord(QUOTE_CACHE, Object.fromEntries(Object.entries(next).filter(([id,value]) =>
      value !== recoveredQuotes.current.get(id) && !('draftRef' in value))));
    setQuotes(next);
  }
  function setQuote(id: string, quote?: MessageQuote) {
    if (invalidSessions.current.has(id)) return;
    const next = { ...quotesLive.current };
    if (quote) next[id] = quote;
    else delete next[id];
    saveQuotes(next);
  }
  const taskRefsLive = useRef<Record<string, string>>({ ...taskRefs });
  const [resetOpen, setResetOpen] = useState(false);
  const supply = usePersonalSupply(ownerId, decisionFeed, ownerId ? attachments[ownerId] ?? [] : [],
    ownerId ? taskRefs[ownerId] ?? linkedMatter : undefined, !!ownerId && !!drafts[ownerId]?.trim(), !!ownerId && !!quotes[ownerId]);
  const [newMatter, setNewMatter] = useState<boolean | MatterRecord>(false);
  const editingMatter = typeof newMatter === 'object' ? newMatter : undefined;
  const matterSubmit = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const [locateMatter, setLocateMatter] = useState<{ id: string; version: number }>();
  const [fileLocation, setFileLocation] = useState<{ id: string; version: string }>();
  const [reportLocation, setReportLocation] = useState<{
    owner: string; id: string; modeToken: number; itemId: string; title: string; version?: number;
  }>();
  const [adopting, setAdopting] = useState(false);
  const [scheduleId, setScheduleId] = useState<string>();
  const [scheduleDirectory, setScheduleDirectory] = useState(false);
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget>();
  const invalidSessions = useRef(new Set<string>());
  const resettingAssistant = useRef(false);
  const [assistantInspectTaskId, setAssistantInspectTaskId] = useState<string>();
  const [assistantInspection, setAssistantInspection] = useState({ version: 0, activity: false });
  const [rewind, setRewind] = useState<{ session: Session; message: Message }>();
  const selectedRef = useRef(selectedId),
    sideRef = useRef(secondarySession),
    initialized = useRef(false);
  const refreshSequence = useRef(0),
    viewSequences = useRef<Record<string, number>>({});
  const draftValues = useRef<Record<string, string>>({ ...drafts });
  sideRef.current = secondarySession;
  const knownIds = useMemo(
    () => new Set((rawSnapshot?.sessions ?? []).map((session) => session.id)),
    [rawSnapshot],
  );
  const policy = useRef({
    mode: 'work' as ProductMode,
    workIds: new Set<string>(),
    knownIds: new Set<string>(),
    assistantId: undefined as string | undefined,
  });
  policy.current = { mode, workIds, knownIds, assistantId: rawSnapshot?.assistantId };
  const canSelect = useCallback((id: string) => {
    const current = policy.current;
    return selectionAllowed({
      mode: current.mode,
      id,
      known: current.knownIds.has(id),
      workIds: current.workIds,
      assistantId: current.assistantId,
    });
  }, []);
  const select = useCallback((id: string, keepSettings = false, force = false) => {
    const current = policy.current;
    // A known session of the other mode is never selected, so no link, history
    // step or board thread can move the shell across modes.
    if (
      !force &&
      !selectionAllowed({
        mode: current.mode,
        id,
        known: current.knownIds.has(id),
        workIds: current.workIds,
        assistantId: current.assistantId,
      })
    )
      return;
    if (current.mode === 'work' && current.workIds.has(id)) {
      lastWorkSession.current = id;
      saveRecord(productModeKey, {
        mode: current.mode,
        page: personalPageRef.current,
        workSession: id,
      });
    }
    if (!moving.current && selectedRef.current && selectedRef.current !== id) {
      prior.current = [...prior.current.slice(-59), selectedRef.current];
      later.current = [];
    }
    setPalette(undefined);
    setTraceSession(undefined);
    if (selectedRef.current !== id) setWaitOwner(undefined);
    selectedRef.current = id;
    setHandoff(undefined);
    setSelectedId(id);
    setAssistantNav(undefined);
    setInspectedFile(undefined);
    setInspectThreadId(undefined);
    rememberSelection(id);
    setAdopting(false);
    setNewMatter(false);
    setLocateMatter(undefined);
    setMaximized(false);
    if (!keepSettings) setSettingsOpen(false);
    setFinder(undefined);
    setFileSpot(undefined);
    setSessionMenuOpen(false);
    setWorkbenchOpen(panelVisibility.current.get(id) ?? false);
    setTerminalState('closed');

    setFocusVersions((v) => ({ ...v, [id]: (v[id] || 0) + 1 }));
  }, []);
  function draftEvents(id: string) {
    return {
      cache(local?: import('./draft-buffer').PendingDraft) {
        if (invalidSessions.current.has(id)) return;
        const cached = savedRecord<Record<string,unknown>>(DRAFT_CACHE,{});
        if (local) cached[id] = local;
        else if (id in cached) delete cached[id];
        else return;
        saveRecord(DRAFT_CACHE,cached);
      },
      update(text: string, state: DraftNotice, recovered?: import('../shared').DraftSnapshot) {
        if (invalidSessions.current.has(id)) return;
        draftValues.current[id] = text;
        setDrafts(d => ({ ...d, [id]: text }));
        setDraftNotices(current => ({ ...current, [id]: state }));
        if (!recovered || (!recovered.opId && !recoveredQuotes.current.has(id))) return;
        if (recovered.replyTo) {
          recoveredQuotes.current.set(id,recovered.replyTo);
          setQuote(id,recovered.replyTo);
        } else if (recoveredQuotes.current.has(id)) {
          if (quotesLive.current[id] === recoveredQuotes.current.get(id)) setQuote(id);
          recoveredQuotes.current.delete(id);
        }
        setAttachments(a => ({ ...a, [id]: [...new Set([...(a[id] ?? []).filter(p => !draftToken(p)),...recovered.attachments])] }));
      },
      error(e: unknown) {
        if (!resettingAssistant.current && !invalidSessions.current.has(id)) setError(messageError(e));
      },
    };
  }
  const refreshView = useCallback(async (id: string) => {
    if (invalidSessions.current.has(id)) return;
    const source = rawSnapshotRef.current;
    const inWork = modeRef.current === 'work';
    const work = inWork ? scopeSnapshot(source, 'work') : undefined;
    if (inWork && source?.sessions.some((session) => session.id === id) &&
      !work?.sessions.some((session) => session.id === id)) return;
    const workExecution = work?.workExecutions?.find((link) => link.sessionId === id);
    const seq = (viewSequences.current[id] || 0) + 1;
    viewSequences.current[id] = seq;
    try {
      const data = await bridge.view(id, workExecution);
      if (invalidSessions.current.has(id) || viewSequences.current[id] !== seq) return;
      const scope = draftScope(data.session,workExecution);
      if (draftScopes.current.get(id) !== scope) {
        draftBuffers.current.get(id)?.close();
        draftBuffers.current.delete(id);
        draftScopes.current.set(id,scope);
      }
      const buffer = draftBuffers.current.get(id);
      if (buffer) buffer.link = workExecution;
      else if (!data.session.archived && !data.session.privateAssignmentHistory) {
        const local = pendingDraft(savedRecord<Record<string,unknown>>(DRAFT_CACHE,{})[id]);
        const open = await DraftBuffer.open(bridge,data.session,draftEvents(id),workExecution,local);
        if (invalidSessions.current.has(id) || viewSequences.current[id] !== seq) return;
        draftBuffers.current.set(id,open());
      }
      setViews((old) => ({ ...old, [id]: data }));
      if (inWork && modeRef.current === 'work' && selectedRef.current === id) setWaitOwner(id);
    } catch (e) {
      if (
        !resettingAssistant.current &&
        !invalidSessions.current.has(id) &&
        viewSequences.current[id] === seq &&
        selectedRef.current === id
      ) {
        setWaitOwner(undefined);
        setError(messageError(e));
      }
    }
  }, []);
  const refresh = useCallback(async () => {
    const seq = ++refreshSequence.current;
    try {
      const source = await bridge.snapshot();
      if (seq !== refreshSequence.current) return;
      pruneTrials(source.sessions);
      pruneWidgetStates(source.sessions);
      pruneTurnMarks(localStorage, source.sessions);
      const result = visibleSnapshot(source);
      const paused = result !== source;
      rawSnapshotRef.current = result;
      setSnapshot(result);
      if (!initialized.current) {
        const initial = resolveInitialMode({
          saved: savedMode.current.mode,
          startupView: desktopPrefs(result.settings).startupView,
          assistantEnabled: desktopPrefs(result.settings).assistantEnabled,
        });
        modeRef.current = initial;
        setMode(initial);
      }
      const scoped = scopeSnapshot(result, modeRef.current) ?? result;
      let id = selectedRef.current;
      if (!initialized.current) {
        const enabled = desktopPrefs(result.settings).restoreWorkbench;
        if (enabled) {
          const memory = restoreWorkspace(localStorage, result.sessions);
          const legacy = savedRecord<Record<string, number>>('friend:panes', {}).ordinary;
          if (
            id &&
            ordinaryOwner(result.sessions.find((session) => session.id === id)) &&
            Number.isFinite(legacy) &&
            memory.widths[id] === undefined
          )
            memory.widths[id] = Math.min(70, Math.max(30, legacy));
          panelVisibility.current = memory.visible;
          reading.current = memory.reading;
          trees.current = memory.trees;
          setDecks(memory.decks);
          setWorkspaceWidths(memory.widths);
          if (id) setWorkbenchOpen(memory.visible.get(id) ?? false);
        } else clearWorkspace(localStorage);
        // Migrate the formerly global ordinary-chat divider once; preserve the assistant width.
        const legacy = savedRecord<Record<string, number>>('friend:panes', {});
        if (Object.hasOwn(legacy, 'ordinary')) {
          delete legacy.ordinary;
          saveRecord('friend:panes', legacy);
        }
      }
      if (!resettingAssistant.current && (!id || !scoped.sessions.some((s) => s.id === id))) {
        id =
          modeRef.current === 'personal'
            ? result.assistantId
            : resolveWorkSession(scoped.sessions, { last: lastWorkSession.current });
        if (!id && modeRef.current === 'work' && paused && initialized.current) {
          const created = await bridge.act({ type: 'new' });
          id = created.id;
        }
        if (id) select(id, paused);
      }
      if (!initialized.current) {
        initialized.current = true;
        const existingIds = new Set(source.sessions.map((s) => s.id));
        function existingOnly<T>(record: Record<string, T>) {
          return Object.fromEntries(Object.entries(record).filter(([key]) => existingIds.has(key)));
        }
        draftValues.current = existingOnly(draftValues.current);
        setDrafts(existingOnly);
        saveQuotes(existingOnly(quotesLive.current));
        setAttachments(existingOnly);
        setRestoredAttachments(existingOnly);
        saveRecord(DRAFT_CACHE, existingOnly(savedRecord(DRAFT_CACHE, {})));
        saveRecord(ATTACHMENT_CACHE, existingOnly(savedRecord(ATTACHMENT_CACHE, {})));
        const activeTasks = new Set(source.tasks.flatMap((task) => [task.id, 'matter:' + task.matterId]));
        for (const record of source.matters ?? []) activeTasks.add('matter:' + record.id);
        const refs = Object.fromEntries(
          Object.entries(existingOnly(taskRefsLive.current)).filter(
            ([owner, taskId]) =>
              activeTasks.has(taskId) ||
              (owner === source.assistantId && typeof taskId === 'string' && taskId.startsWith('delivery:')),
          ),
        );
        taskRefsLive.current = refs;
        setTaskRefs(refs);
        saveRecord(TASK_REF_CACHE, refs);
        const defaultProfile = result.settings.profiles.find((p) => p.active);
        if (!result.settings.profiles.length || (defaultProfile?.locked && !defaultProfile.unlockOnStart))
          setConnectionOpen(true);
        const landing = desktopPrefs(result.settings).startupView;
        if (modeRef.current === 'personal') {
          // The single assistant is used or initialised once. Nothing is sent and
          // no task or project operation is started.
          const created = result.assistantId
            ? { id: result.assistantId }
            : await bridge.act({ type: 'assistant' });
          if (created.id) {
            select(created.id, false, true);
            setAssistantNav(true);
            void refreshView(created.id);
            void refresh();
          }
        } else if (landing === 'new' || (!id && scoped.sessions.length === 0)) {
          const created = await bridge.act({ type: 'new' });
          if (created.id) {
            select(created.id);
            void refreshView(created.id);
            void refresh();
          }
        }
        if (result.settings.profiles.length && !defaultProfile) openSettings('model');
      }
      if (id) void refreshView(id);
      if (sideRef.current) void refreshView(sideRef.current);
    } catch (e) {
      if (!resettingAssistant.current) setError(messageError(e));
    }
  }, [select, refreshView]);
  useEffect(() => {
    void refresh();
    const stopNotification = bridge.openSession((id) => {
      // Tray entries stay inside the current mode instead of moving the shell.
      if (!canSelect(id)) return;
      select(id);
      void refresh();
    });
    const stop = bridge.changed((id) => {
      if (id && id !== selectedRef.current && id !== sideRef.current) {
        void refresh();
      } else {
        if (id) void refreshView(id);
        void refresh();
      }
    });
    return () => {
      stopNotification();
      stop();
      for (const buffer of draftBuffers.current.values()) buffer.close();
      draftBuffers.current.clear();
      draftScopes.current.clear();
    };
  }, [refresh, refreshView]);
  useEffect(() => {
    if (selectedId) void refreshView(selectedId);
  }, [selectedId, refreshView]);
  useEffect(() => {
    if (secondarySession) void refreshView(secondarySession);
    if (workbenchSessionId && workbenchSessionId !== selectedId) void refreshView(workbenchSessionId);
  }, [secondarySession, workbenchSessionId, selectedId, refreshView]);
  function forgetLocalSession(id: string) {
    invalidSessions.current.add(id);
    delete draftValues.current[id];
    viewSequences.current[id] = (viewSequences.current[id] || 0) + 1;
    draftBuffers.current.get(id)?.close();
    draftBuffers.current.delete(id);
    draftScopes.current.delete(id);
    recoveredQuotes.current.delete(id);
    forgetWorkspaceKeys(reading.current, trees.current, id);
    panelVisibility.current.delete(id);
    prior.current = prior.current.filter((value) => value !== id);
    later.current = later.current.filter((value) => value !== id);
    setDrafts((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    const nextQuotes = { ...quotesLive.current };
    delete nextQuotes[id];
    saveQuotes(nextQuotes);
    setAttachments((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setRestoredAttachments((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    const refs = { ...taskRefsLive.current };
    delete refs[id];
    taskRefsLive.current = refs;
    setTaskRefs(refs);
    saveRecord(TASK_REF_CACHE, refs);
    setViews((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setFocusVersions((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setDecks((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    const cachedDrafts = savedRecord<Record<string, string>>(DRAFT_CACHE, {});
    if (id in cachedDrafts) {
      delete cachedDrafts[id];
      saveRecord(DRAFT_CACHE, cachedDrafts);
    }
    const cachedAttachments = savedRecord<Record<string, string[]>>(ATTACHMENT_CACHE, {});
    if (id in cachedAttachments) {
      delete cachedAttachments[id];
      saveRecord(ATTACHMENT_CACHE, cachedAttachments);
    }
    setDisplayedThread((current) => (current === id ? undefined : current));
    setRewind((current) => (current?.session.id === id ? undefined : current));
    setFinder((current) => (current?.id === id ? undefined : current));
    setScheduleId((current) => (current === id ? undefined : current));
    updateSeen((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
    try {
      const raw = JSON.parse(localStorage.getItem('friend:sidebar-organization-v1') || 'null') as {
        sessionSection?: Record<string, string>;
      } | null;
      if (raw && typeof raw === 'object' && raw.sessionSection && id in raw.sessionSection) {
        delete raw.sessionSection[id];
        localStorage.setItem('friend:sidebar-organization-v1', JSON.stringify(raw));
      }
    } catch {}
    if (selectedRef.current === id) {
      selectedRef.current = '';
      setSelectedId(undefined);
      rememberSelection(undefined);
      setTerminalState('closed');
    }
  }
  const act: Act = useCallback(
    async (action: Action) => {
      try {
        const result = await bridge.act(action);
        if (action.type === 'deleteArchivedSession') {
          forgetLocalSession(action.id);
          await refresh();
          return result;
        }
        if (action.type === 'reloadInstructions' || (action.type === 'agentMode' && action.op === 'switch'))
          await refreshView(action.id);
        if (
          action.type === 'settings' ||
          action.type === 'model' ||
          action.type === 'assistantPlugin' ||
          action.type === 'assignmentModel' ||
          action.type === 'thinking' ||
          (action.type === 'update' && action.patch.profileId !== undefined)
        )
          await refresh();
        else void refresh();
        return result;
      } catch (e) {
        // These forms keep the input and present failures next to the control.
        if (action.type === 'edit' || action.type === 'assistantPlugin' || action.type === 'handoff' ||
            (action.type === 'send' && 'waitSummary' in action && action.waitSummary === true))
          throw Error(messageError(e));
        if (!resettingAssistant.current && (!('id' in action) || !invalidSessions.current.has(action.id)))
          setError(messageError(e));
        throw e;
      }
    },
    [refresh],
  );
  async function create(workspace?: string, choose = false, agentId?: string) {
    try {
      // Ordinary sessions belong to Work, so an explicit create also leaves Personal.
      if (modeRef.current !== 'work') enterWork();
      const result = await act({ type: 'new', workspace, choose, agentId, fromWork: true });
      if (result.id) {
        select(result.id);
        void refreshView(result.id);
      }
    } catch {}
  }
  async function assistant(inspectTaskId?: string, thread = false) {
    if (!prefs.assistantEnabled) return;
    try {
      const existing = snapshot?.assistantId;
      const id = existing ?? (await act({ type: 'assistant' })).id;
      if (id) {
        select(id);
        setWorkbenchOpen(!!inspectTaskId || dockAssistantOnEntry());
        setInspectedFile(undefined);
        setAssistantInspectTaskId(thread ? undefined : inspectTaskId);
        if (thread) setInspectThreadId(inspectTaskId);
        if (inspectTaskId) {
          setDecks((before) => ({ ...before, [id]: visitTab(before[id] ?? emptyDeck, workTab(id)) }));
          setAssistantInspection((v) => ({ version: v.version + 1, activity: false }));
        }
        void refreshView(id);
      }
    } catch {}
  }
  function persistMode() {
    saveRecord(productModeKey, {
      mode: modeRef.current,
      page: personalPageRef.current,
      workSession: lastWorkSession.current,
    });
  }

  /** Work returns to the requested or last visible session, preserving its existing drafts. */
  function enterWork(sessionId?: string) {
    modeToken.current++;
    modeRef.current = 'work';
    setMode('work');
    setAssistantNav(undefined);
    // The mounted board drops its old view and only an explicit jump can restore it later.
    resetBoard();
    const target = resolveWorkSession(scopeSnapshot(rawSnapshotRef.current, 'work')?.sessions ?? [], {
      requested: sessionId,
      last: lastWorkSession.current,
    });
    lastWorkSession.current = target;
    persistMode();
    if (target) select(target, false, true);
    else {
      // No ordinary session exists yet. Drop the assistant selection instead of
      // rendering it inside Work; the Work empty state offers the real entries.
      selectedRef.current = '';
      setSelectedId(undefined);
      rememberSelection(undefined);
      setWorkbenchOpen(false);
      setTerminalState('closed');
      setFinder(undefined);
      setFileSpot(undefined);
    }
  }

  /** Reuses the controlled assistant action once; repeated entries never create a session. */
  async function ensureAssistant(): Promise<string | undefined> {
    if (!desktopPrefs(rawSnapshotRef.current?.settings).assistantEnabled) return undefined;
    const existing = rawSnapshotRef.current?.assistantId;
    if (existing) return existing;
    if (!assistantEntry.current)
      assistantEntry.current = (async () => {
        try {
          return (await act({ type: 'assistant' })).id;
        } catch {
          return undefined;
        } finally {
          assistantEntry.current = undefined;
        }
      })();
    return assistantEntry.current;
  }

  async function enterPersonal(page: PersonalPage = personalPageRef.current, entry?: BoardEntry) {
    if (!desktopPrefs(rawSnapshotRef.current?.settings).assistantEnabled) {
      setSessionNotice('个人助理已在设置中停用');
      return;
    }
    const token = ++modeToken.current;
    boardReturn.current = undefined;
    modeRef.current = 'personal';
    setWaitOwner(undefined);
    setMode('personal');
    personalPageRef.current = page;
    setPersonalPage(page);
    persistMode();
    // Only an explicit deep link survives a shell-level entry; everything else
    // remounts the board on its list, and a newer navigation always wins.
    if (entry) setBoardEntry(entry);
    else resetBoard();
    const id = await ensureAssistant();
    // A newer switch wins, so a late answer never moves the shell or the selection.
    if (token !== modeToken.current || modeRef.current !== 'personal') return;
    if (!id) {
      enterWork();
      return;
    }
    select(id, false, true);
    setAssistantNav(true);
    void refreshView(id);
  }

  async function openWorkFromBoard(
    link: WorkExecutionLink,
    entry: Omit<BoardEntry, 'request'>,
    current: () => boolean,
  ) {
    const navigation = modeToken.current;
    const alive = () => current() && navigation === modeToken.current && modeRef.current === 'personal' &&
      personalPageRef.current === 'board' && rawSnapshotRef.current?.assistantId === link.ownerId;
    if (!alive()) return;
    const canOpen = (source: Snapshot | undefined) => scopeSnapshot(source, 'work')?.workExecutions?.some(
      (execution) => execution.sessionId === link.sessionId && execution.taskId === link.taskId &&
        execution.ownerId === link.ownerId && execution.token === link.token,
    );
    if (!canOpen(rawSnapshotRef.current)) {
      const previous = rawSnapshotRef.current;
      const fresh = visibleSnapshot(await bridge.snapshot());
      if (!alive()) return;
      if (rawSnapshotRef.current === previous && canOpen(fresh)) {
        rawSnapshotRef.current = fresh;
        setSnapshot(fresh);
      }
    }
    const opened = await bridge.view(link.sessionId, link);
    if (!alive()) return;
    if (!canOpen(rawSnapshotRef.current) || opened.session.id !== link.sessionId ||
      opened.session.taskId !== link.taskId || opened.session.takeover)
      throw Error('执行会话的入口已失效，请刷新任务详情。');
    viewSequences.current[link.sessionId] = (viewSequences.current[link.sessionId] || 0) + 1;
    setViews((before) => ({ ...before, [link.sessionId]: opened }));
    boardReturn.current = { ownerId: link.ownerId, sessionId: link.sessionId, entry };
    enterWork(link.sessionId);
  }

  function returnToPersonal() {
    const destination = boardReturn.current;
    if (destination && destination.ownerId === rawSnapshotRef.current?.assistantId)
      return openBoardEntry(destination.entry);
    return enterPersonal();
  }

  useEffect(() => {
    if (mode === 'personal' && !prefs.assistantEnabled) enterWork();
  }, [mode, prefs.assistantEnabled]);

  function quoteTask(task: Task, file?: TaskFile) {
    const assistantId = snapshot?.assistantId;
    if (!assistantId) return;
    updateTaskRef(assistantId, file ? draftDelivery(task.id, file) : task.id);
    setFocusVersions((v) => ({ ...v, [assistantId]: (v[assistantId] || 0) + 1 }));
  }
  function quoteMatter(matterId: string) {
    const id = snapshot?.assistantId;
    if (!id) return;
    updateTaskRef(id, 'matter:' + matterId);
    setFocusVersions((v) => ({ ...v, [id]: (v[id] || 0) + 1 }));
  }
  function updateTaskRef(id: string, taskId?: string) {
    setRailLink(link => link?.owner === id ? undefined : link);
    const refs = { ...taskRefsLive.current };
    if (taskId) refs[id] = taskId;
    else delete refs[id];
    taskRefsLive.current = refs;
    setTaskRefs(refs);
    saveRecord(TASK_REF_CACHE, refs);
  }
  async function resetAssistant() {
    resettingAssistant.current = true;
    setError('');
    try {
      const before = await bridge.snapshot();
      const id = before.assistantId ?? (await bridge.act({ type: 'assistant' })).id;
      if (!id) throw Error('无法取得助理会话');
      const candidates = new Set([
        id,
        ...before.sessions
          .filter((s) => s.kind === 'assistant' || s.kind === 'task' || !!s.taskId)
          .map((s) => s.id),
        ...before.tasks.map((t) => t.sessionId),
        ...before.tasks.flatMap((t) => t.runs.map((r) => r.sessionId)),
      ]);
      const result = await bridge.act({ type: 'reset', assistantId: id });
      if (!result.id) throw Error('初始化未返回助理会话');
      const after = await bridge.snapshot().catch(() => undefined);
      const retained = new Set(
        (after?.sessions ?? before.sessions.filter((s) => !candidates.has(s.id))).map((s) => s.id),
      );
      const cachedSessionIds = [
        ...candidates,
        ...Object.keys(viewSequences.current),
        ...Object.keys(draftValues.current),
        ...Object.keys(taskRefsLive.current),
        ...Object.keys(quotesLive.current),
        ...Object.keys(savedRecord(ATTACHMENT_CACHE, {})),
        ...Object.keys(savedRecord(DRAFT_CACHE, {})),
      ];
      const stale = new Set(
        cachedSessionIds.filter((candidate) => candidate !== result.id && !retained.has(candidate)),
      );
      for (const staleId of stale) {
        invalidSessions.current.add(staleId);
        delete draftValues.current[staleId];
        viewSequences.current[staleId] = (viewSequences.current[staleId] || 0) + 1;
        draftBuffers.current.get(staleId)?.close();
        draftBuffers.current.delete(staleId);
        draftScopes.current.delete(staleId);
        recoveredQuotes.current.delete(staleId);
      }
      function prune<T>(record: Record<string, T>) {
        return Object.fromEntries(Object.entries(record).filter(([key]) => !stale.has(key)));
      }
      clearAssistantDesk();
      // A new owner starts the board from its list, without the previous deep link.
      resetBoard();
      setDisplayedThread(undefined);
      setInspectThreadId(undefined);
      for (const id of stale) {
        trees.current.delete(id);
        panelVisibility.current.delete(id);
      }
      setDecks(prune);
      for (const key of reading.current.keys())
        if (stale.has(JSON.parse(key)[0])) reading.current.delete(key);
      setDrafts(prune);
      saveQuotes(prune(quotesLive.current));
      setAttachments(prune);
      setRestoredAttachments(prune);
      setViews(prune);
      setFocusVersions(prune);
      saveRecord(DRAFT_CACHE, prune(savedRecord(DRAFT_CACHE, {})));
      saveRecord(ATTACHMENT_CACHE, prune(savedRecord(ATTACHMENT_CACHE, {})));
      const activeTasks = new Set((after?.tasks ?? []).map((t) => t.id));
      const refs = Object.fromEntries(
        Object.entries(prune(taskRefsLive.current)).filter(([, taskId]) => activeTasks.has(taskId)),
      );
      taskRefsLive.current = refs;
      setTaskRefs(refs);
      saveRecord(TASK_REF_CACHE, refs);
      refreshSequence.current++;
      if (after) setSnapshot(after);
      setAssistantInspectTaskId(undefined);
      setAssistantInspection((v) => ({ version: v.version + 1, activity: false }));
      select(result.id);
      setWorkbenchOpen(dockAssistantOnEntry());
      setError('');
      void refreshView(result.id);
      void refresh();
    } finally {
      resettingAssistant.current = false;
    }
  }
  function appendDraft(id: string, text: string, fallback?: string) {
    const before = draftValues.current[id] ?? fallback ?? '';
    const body = [before, text].filter(Boolean).join('\n');
    if (body.length > 180000) {
      setSessionNotice('草稿过长，请先缩短已有内容。');
      return;
    }
    updateDraft(id, body);
    setFocusVersions((v) => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
  }
  function updateDraft(id: string, text: string) {
    if (invalidSessions.current.has(id)) return;
    const buffer = draftBuffers.current.get(id);
    if (buffer) buffer.edit(text);
    else {
      // An action from the task panel can precede the first conversation view.
      const session = rawSnapshotRef.current?.sessions.find(s => s.id === id);
      if (!session || session.archived) return;
      const events = draftEvents(id);
      events.update(text,{});
      events.cache({ text, revision: session.draftRevision ?? 0 });
      void refreshView(id);
    }
  }
  useEffect(() => {
    for (const [id,buffer] of draftBuffers.current) {
      buffer.retainMaterials(attachments[id] ?? [],!!quotes[id] && quotes[id] === recoveredQuotes.current.get(id));
    }
  },[attachments,quotes]);
  // Personal keeps its conversation across project switches. Never retarget
  // unsent @ references to same-named files in the newly selected project.
  const assistantFileRoot = useRef<{id: string; root: string} | undefined>(undefined);
  const assistantDraft = snapshot?.assistantId && views[snapshot.assistantId]?.session;
  const projectRoot = assistantDraft ? attachmentProject(assistantDraft) : undefined;
  useLayoutEffect(() => {
    const id = snapshot?.assistantId;
    if (!id || !projectRoot) return;
    const prior = assistantFileRoot.current;
    assistantFileRoot.current = {id, root: projectRoot};
    if (prior?.id !== id || prior.root === projectRoot) return;
    const refs = attachments[id]?.filter(path => !path.startsWith('/') && !draftToken(path));
    if (!refs?.length) return;
    setRestoredAttachments(a => ({...a, [id]: [...new Set([...(a[id] ?? []), ...refs])]}));
    setAttachments(a => ({...a, [id]: (a[id] ?? []).filter(path => !refs.includes(path))}));
  }, [snapshot?.assistantId, projectRoot, attachments]);
  useEffect(() => {
    const ids = new Set([...Object.keys(restoredAttachments), ...Object.keys(attachments)]);
    const all = Object.fromEntries(
      [...ids]
        .map((id): [string, string[]] => [
          id,
          [...new Set([...(restoredAttachments[id] || []), ...(attachments[id] || [])])].filter(p => !draftToken(p)),
        ])
        .filter(([, paths]) => paths.length),
    );
    const restoredOnly = Object.fromEntries(
      // A relative @ reference has no independently picked file identity. Leave
      // it pending until the person reselects the original or removes the chip.
      Object.entries(restoredAttachments)
        .map(([id, paths]): [string, string[]] => [id, [...new Set(paths.filter(p => p.startsWith('/')))]])
        .filter(([, paths]) => paths.length),
    );
    saveRecord(ATTACHMENT_CACHE, all);
    let cancelled = false;
    void (async () => {
      try {
        const [captured, external] = await Promise.all([
          bridge.syncCaptures(all),
          Object.keys(restoredOnly).length
            ? bridge.verifyDraftAttachments(restoredOnly)
            : Promise.resolve<Record<string, string[]>>({}),
        ]);
        if (cancelled) return;
        const recovered = new Map<string, Set<string>>();
        for (const [id, paths] of [...Object.entries(captured), ...Object.entries(external)]) {
          const restored = new Set(restoredAttachments[id] ?? []);
          for (const path of paths) {
            if (!restored.has(path)) continue;
            (recovered.get(id) ?? recovered.set(id, new Set()).get(id)!).add(path);
          }
        }
        if (recovered.size) {
          setAttachments((current) => {
            const next = { ...current };
            for (const [id, paths] of recovered) next[id] = [...new Set([...(current[id] ?? []), ...paths])];
            return next;
          });
        }
        if (Object.keys(restoredOnly).length) {
          setRestoredAttachments((current) => {
            const next = { ...current };
            for (const [id, paths] of Object.entries(restoredOnly)) {
              const remaining = (current[id] ?? []).filter((path) => !paths.includes(path));
              if (remaining.length) next[id] = remaining;
              else delete next[id];
            }
            return next;
          });
        }
        const invalid = Object.entries(restoredOnly).flatMap(([id, paths]) =>
          paths.filter((path) => !recovered.get(id)?.has(path)),
        );
        if (invalid.length) {
          const names = invalid
            .slice(0, 3)
            .map((path) => (path.split(/[\\/]/).pop() || '附件').replace(/[\u0000-\u001f\u007f]/g, ' '));
          setError('附件已变化或找不到，请重新选择：' + names.join('、') + (invalid.length > 3 ? ' 等' : ''));
        }
      } catch (e) {
        if (!cancelled && ids.size) setError(messageError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachments, restoredAttachments]);
  async function send(id: string, text: string, mode: Mode, paths: string[], workExecution?: WorkExecutionLink, waitSummary?: true) {
    const replyTo = quotesLive.current[id];
    if (waitSummary && (modeRef.current !== 'work' || selectedRef.current !== id || waitOwner !== id || !policy.current.workIds.has(id) ||
        workExecution || replyTo || paths.length || !text.trim() || !views[id] || !waitSummaryScope(views[id])))
      throw Error('会话或材料已变化，请重新核对本轮汇总选项。');
    const original = draftValues.current[id],
      cachedTask = taskRefsLive.current[id];
    // If the reference expired, the manager must reject it instead of sending an unscoped request.
    const reference = id === snapshot?.assistantId ? cachedTask ?? linkedMatter : undefined;
    const hint = id === ownerId && modeRef.current === 'personal' && paths.length && cachedTask === taskRefs[id]
      ? supply.pendingSupply() : undefined;
    const isMatter = reference?.startsWith('matter:');
    const delivery = resolveDraftDelivery(reference, snapshot?.tasks ?? []);
    if (reference?.startsWith('delivery:') && !delivery) throw Error('交付快照已失效，请移除后重新引用。');
    if (reference && !delivery) {
      if (isMatter) {
        const matterId = reference.slice('matter:'.length);
        const live =
          (snapshot?.matters ?? []).some((record) => record.id === matterId) ||
          (snapshot?.tasks ?? []).some((task) => task.matterId === matterId);
        if (!live) throw Error('原事项已失效，请移除引用后重新选择。');
      } else if (!(snapshot?.tasks ?? []).some((task) => task.id === reference)) {
        throw Error('原任务已失效，请移除引用后重新选择。');
      }
    }
    await act({
      type: 'send',
      id,
      text,
      mode,
      attachments: paths,
      ...(paths.some(p => !p.startsWith('/') && !draftToken(p)) && views[id] && {attachmentProject: attachmentProject(views[id].session)}),
      replyTo,
      taskId: isMatter ? undefined : (delivery?.taskId ?? reference),
      fileRef: delivery?.file,
      matterId: isMatter ? reference?.slice('matter:'.length) : !reference ? hint?.matterId : undefined,
      ...(id === ownerId && modeRef.current === 'personal' && {personalChat:true as const}),
      ...(hint && {supply:{decisionId:hint.decisionId,token:hint.token}}),
      requestId: crypto.randomUUID(),
      ...(workExecution && { workExecution }),
      ...(waitSummary && { waitSummary }),
    });
    if (invalidSessions.current.has(id)) return;
    if (cachedTask && taskRefsLive.current[id] === cachedTask) updateTaskRef(id);
    if (replyTo && quotesLive.current[id] === replyTo) setQuote(id);
    if (draftValues.current[id] === original) {
      const buffer = draftBuffers.current.get(id);
      if (buffer) {
        buffer.edit('');
        void buffer.flush().catch(draftEvents(id).error);
      }
    }
    setAttachments((a) => ({ ...a, [id]: (a[id] || []).filter((path) => !paths.includes(path)) }));
  }
  function quote(view: View, message: Message, text: string) {
    if (draftBuffers.current.get(view.session.id)?.restoring) {
      setSessionNotice('请等消息取回后再添加引用。');
      return;
    }
    if (!text.trim() && !message.widget) return;
    const ref = quoteMessage(message, text);
    if (ref.widget) {
      const id = view.session.id;
      const draft = draftValues.current[id] ?? view.session.draft ?? '';
      if (!draft.trim()) updateDraft(id, '请继续编辑这张交互卡片，');
    }
    setQuote(view.session.id, ref);
    setFinder(undefined);
    setFocusVersions((v) => ({ ...v, [view.session.id]: (v[view.session.id] || 0) + 1 }));
  }
  async function fork(id: string, entryId?: string, side = false) {
    try {
      const result = await act({ type: 'fork', id, entryId, side });
      if (result.id) {
        if (side) {
          visit(chatTab(result.id, false));
          setFocusVersions((v) => ({ ...v, [result.id!]: (v[result.id!] || 0) + 1 }));
          setWorkbenchOpen(true);
        } else select(result.id);
        void refreshView(result.id);
      }
    } catch {}
  }
  function openFile(id: string, path: string, messageId?: string) {
    visit(workTab(id, { path, messageId, tab: 'files' }));
  }
  async function followLink(id: string | undefined, url: string, fromSettings = false) {
    if (!id) throw Error('请先打开一个会话。');
    const mode = await bridge.browserFollow(id, url);
    if (mode !== 'preview' || selectedRef.current !== selectedId) return;
    if (fromSettings) leaveSettings();
    setMaximized(false);
    visit(workTab(id, { tab: 'browser', url }));
  }
  async function switchProject(session: Session, target: string | null) {
    const id = session.id;
    await act({
      type: 'switchProject',
      id,
      from: session.workspace,
      workspace: target,
    });
    // Same session keeps its draft, selection and messages. Everything tied to the old project resets.
    viewSequences.current[id] = (viewSequences.current[id] || 0) + 1;
    const moved = (attachments[id] ?? []).filter(p => !draftToken(p));
    if (moved.length)
      setRestoredAttachments((current) => ({
        ...current,
        [id]: [...new Set([...(current[id] ?? []), ...moved])],
      }));
    // The next view revalidates controlled references in the new project before displaying them.
    setAttachments(current => ({ ...current, [id]: (current[id] ?? []).filter(draftToken) }));
    const refs = { ...taskRefsLive.current };
    delete refs[id];
    taskRefsLive.current = refs;
    setTaskRefs(refs);
    saveRecord(TASK_REF_CACHE, refs);
    setDecks((current) => (current[id] ? { ...current, [id]: emptyDeck } : current));
    forgetWorkspaceKeys(reading.current, trees.current, id);
    setViews((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setFinder(undefined);
    setFileSpot(undefined);
    setTerminalState('closed');
    setInspectedFile(undefined);
    setFileLocation(undefined);
    workspaceMemoryChanged();
    await refresh();
    await refreshView(id);
  }
  function openSessionSearch(tab: SearchTab = 'all') {
    setSessionMenuOpen(false);
    setPalette(tab);
  }
  function openSettings(target?: SettingsTarget) {
    settingsOpenedWide.current = dockAssistantOnEntry();
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSettingsTarget(target);
    setSessionMenuOpen(false);
    document.querySelector<HTMLElement>('#friend-tab-picker:popover-open')?.hidePopover();
    setSettingsOpen(true);
  }
  useEffect(
    () =>
      bridge.navigate((target) => {
        if (document.querySelector('dialog[open],.pi-modal-backdrop')) return;
        setConnectionOpen(false);
        if (target === 'settings') openSettings();
        else void enterPersonal('chat');
      }),
    [prefs.assistantEnabled],
  );
  function leaveSettings() {
    // A docked inspector becomes an overlay in a compact window. Preserve intentional drawer navigation.
    if (
      settingsOpenedWide.current &&
      !dockAssistantOnEntry() &&
      !returnFocus.current?.closest('.pi-right-panel') &&
      !maximized
    )
      setWorkbenchOpen(false);
    setSettingsOpen(false);
  }
  function doFind() {
    if (!selectedId) return;
    const field = document.querySelector<HTMLInputElement>('.pi-conversation-finder-bar input');
    if (field) {
      field.focus();
      field.select();
      return;
    }
    const narrow = window.matchMedia('(max-width: 950px)').matches;
    const file = [...document.querySelectorAll<HTMLElement>('.pi-right-panel [data-read-file]')].find(
      (el) => el.getClientRects().length,
    );
    const startInFile =
      !!file && (narrow || maximized || !!document.activeElement?.closest('.pi-right-panel'));
    if (!startInFile) {
      setMaximized(false);
      if (narrow) setWorkbenchOpen(false);
    }
    setFileSpot(undefined);
    setFinder({ id: selectedId, version: ++finderVersion.current, startInFile });
  }
  function availableHistory(id: string) {
    return id !== selectedId && !!snapshot?.sessions.some((s) => s.id === id);
  }
  function historyStep(back: boolean) {
    const from = back ? prior.current : later.current,
      to = back ? later.current : prior.current;
    while (from.length) {
      const id = from.pop()!;
      if (!availableHistory(id)) continue;
      if (selectedId) to.push(selectedId);
      moving.current = true;
      select(id);
      moving.current = false;
      break;
    }
  }
  function navigateAction(action: ShortcutId | 'schedule', session?: Session) {
    if (action === 'newTask') void create();
    else if (action === 'project') void create(undefined, true);
    else if (action === 'assistant') void enterPersonal('chat');
    else if (action === 'search' || action === 'conversationSearch')
      openSessionSearch(action === 'search' ? 'all' : 'chat');
    else if (action === 'back' || action === 'forward') historyStep(action === 'back');
    else if (action === 'previousTask' || action === 'nextTask') {
      const sessions =
        snapshot?.sessions
          .filter((s) => !s.archived && s.kind !== 'assistant')
          .sort((a, b) => b.updated - a.updated) ?? [];
      const index = sessions.findIndex((s) => s.id === selectedId);
      const chosen =
        sessions[
          index < 0 ? 0 : (index + (action === 'previousTask' ? -1 : 1) + sessions.length) % sessions.length
        ];
      if (chosen && chosen.id !== selectedId) select(chosen.id);
    } else if (action === 'schedule') setScheduleDirectory(true);
    else if (action === 'settings' || action === 'shortcuts')
      openSettings(action === 'shortcuts' ? 'keys' : undefined);
    else if (action === 'find') doFind();
    else if (action === 'leftPanel') {
      if (modeRef.current === 'personal') setAssistantNav(!assistantNav);
      else setSidebarHidden((x) => !x);
    } else if (action === 'rightPanel') {
      // Personal has one task entry: the standalone board.
      if (modeRef.current === 'personal') void openBoardEntry();
      else setWorkbenchOpen((x) => !x);
    }
    else if (session && session.kind !== 'assistant') {
      if (action === 'sideChat' && session.kind === 'chat' && !session.isChild && !session.archived)
        void fork(session.id, undefined, true);
      else if (action === 'openFile' || action === 'browser')
        visit(workTab(session.id, { tab: action === 'openFile' ? 'files' : 'browser' }));
      else if (action === 'terminal' && !session.archived) toggleTerminal();
      else if (action === 'pin')
        void act({ type: 'toggleSessionFlag', id: session.id, flag: 'pinned' }).catch(() => {});
      else if (action === 'rename') setRename(session);
      else if (action === 'copyId' || action === 'copyPath')
        void copySession(session, action === 'copyId' ? 'id' : 'workspace');
      else if (
        action === 'archive' &&
        !session.taskId &&
        !['starting', 'running', 'waiting'].includes(session.status)
      )
        void act({ type: 'toggleSessionFlag', id: session.id, flag: 'archived' }).catch(() => {});
      else return false;
    } else return false;
    return true;
  }
  function chooseResult(item: PaletteAction) {
    setPalette(undefined);
    if (item.type === 'command')
      navigateAction(
        item.id,
        snapshot?.sessions.find((s) => s.id === selectedId),
      );
    if (item.type === 'setting') openSettings(item.target);
    if (item.type === 'session') {
      const target = snapshot?.sessions.find((s) => s.id === item.id);
      if (!target) return;
      if (target.kind === 'assistant') {
        void enterPersonal('chat');
        return;
      }
      if (selectedId !== item.id) {
        if (!canSelect(item.id)) return;
        select(item.id);
      }
      if (item.messageId && item.term) {
        if (window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
        setMaximized(false);
        setFinder({
          id: item.id,
          term: item.term,
          messageId: item.messageId,
          version: ++finderVersion.current,
        });
      } else setFinder(undefined);
    }
    if (item.type === 'matter' && snapshot?.assistantId) {
      // The standalone board owns matter navigation in Personal, by this matter's own id.
      const known = snapshot.matters?.some((matter) => matter.id === item.id);
      void openBoardEntry(known ? { itemId: item.id } : undefined);
    }
  }
  const locationView = selectedId ? views[selectedId] : undefined;
  useEffect(() => {
    if (!fileLocation || !locationView || fileLocation.id !== selectedId) return;
    const frame = requestAnimationFrame(() => {
      if (selectedRef.current !== fileLocation.id) return;
      if (!document.getElementById('msg-' + fileLocation.version)) setError('这份资料的原始消息已不可用。');
      else locate(fileLocation.version);
      setFileLocation(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [fileLocation, locationView, selectedId]);
  // The conversation owns its scroll position. A board link must never scroll a
  // hidden trace, another session, or a stale report with a similar title.
  const activeReport = reportLocation && reportLocation.modeToken === modeToken.current &&
    mode === 'personal' && personalPage === 'chat' &&
    reportLocation.owner === ownerId && selectedId === ownerId ? reportLocation : undefined;
  function locate(messageId: string) {
    const target = document.getElementById('msg-' + messageId);
    if (!target) return;
    let ancestor = target.closest('details');
    while (ancestor) {
      ancestor.open = true;
      ancestor = ancestor.parentElement?.closest('details') ?? null;
    }
    // Navigation is already in a scheduled frame. Commit the local filter change before measuring.
    if (target.hidden) flushSync(() => revealFilteredStep(target));
    if (!target.isConnected || target.hidden) return;
    target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target.classList.add('pi-message-highlight');
    setTimeout(() => target.classList.remove('pi-message-highlight'), 1500);
  }
  useLayoutEffect(() => {
    function key(event: KeyboardEvent) {
      if (
        connectionOpen ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector('dialog[open],[aria-modal="true"],.pi-shortcut-recording')
      )
        return;
      const key = event.key.toLowerCase();
      const action = matchShortcut(event, prefs);
      if (settingsOpen) {
        if (key === 'escape') leaveSettings();
        if (action === 'find') {
          event.preventDefault();
          document.querySelector<HTMLInputElement>('.pi-settings-search input')?.select();
        }
        return;
      }
      if (!action) return;
      const terminalTarget = event.target instanceof Element && event.target.closest('.xterm');
      if (terminalTarget && (!event.metaKey || action !== 'terminal')) return;
      const session =
        snapshot?.sessions.find((s) => s.id === selectedId) ??
        (selectedId ? views[selectedId]?.session : undefined);
      if (!navigateAction(action, session)) return;
      setSessionMenuOpen(false);
      event.preventDefault();
      if (terminalTarget) event.stopPropagation();
    }
    // Preserve xterm's own Ctrl key combinations, handling only the terminal toggle before xterm.
    const captureTerminal = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest('.xterm')) key(event);
    };
    window.addEventListener('keydown', captureTerminal, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', captureTerminal, true);
      window.removeEventListener('keydown', key);
    };
  }, [
    snapshot,
    connectionOpen,
    settingsOpen,
    selectedId,
    selectedId && views[selectedId]?.session.kind,
    assistantNav,
    terminalState,
  ]);
  useEffect(() => {
    if (!sessionMenuOpen) return;
    function close(event: MouseEvent) {
      if (!(event.target instanceof Element) || !event.target.closest('.pi-session-actions'))
        setSessionMenuOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setSessionMenuOpen(false);
    }
    window.addEventListener('click', close);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', escape);
    };
  }, [sessionMenuOpen]);
  const snapshotReply = (id: string | undefined) =>
    id ? snapshot?.sessions.find((session) => session.id === id)?.lastReplyId : undefined;
  const visibleReply = selectedId && views[selectedId]?.session.lastReplyId;
  useEffect(() => {
    if (!workbenchOpen) setMaximized(false);
  }, [workbenchOpen]);
  const visibleSideId = workbenchOpen && selectedId && views[selectedId] ? secondarySession : undefined;
  const sideReply = visibleSideId && views[visibleSideId]?.session.lastReplyId;
  const selectedSnapshotReply = snapshotReply(selectedId);
  const sideSnapshotReply = snapshotReply(visibleSideId);
  useEffect(() => {
    function acknowledge() {
      if (settingsOpen || connectionOpen || document.hidden || !document.hasFocus()) return;
      setSeen((prev) => {
        const mainReply = selectedSnapshotReply ?? visibleReply;
        const sideTargetReply = sideSnapshotReply ?? sideReply;
        const mainHeld = !!selectedId && !!mainReply && prev[selectedId] === manualUnreadMark(mainReply);
        const sideHeld =
          !!visibleSideId && !!sideTargetReply && prev[visibleSideId] === manualUnreadMark(sideTargetReply);
        const mainChanged = selectedId && visibleReply && prev[selectedId] !== visibleReply && !mainHeld;
        const sideChanged = visibleSideId && sideReply && prev[visibleSideId] !== sideReply && !sideHeld;
        if (!mainChanged && !sideChanged) return prev;
        const next = { ...prev };
        if (mainChanged) next[selectedId] = visibleReply;
        if (sideChanged) next[visibleSideId] = sideReply;
        saveRecord('friend:seen-replies', next);
        return next;
      });
    }
    acknowledge();
    window.addEventListener('focus', acknowledge);
    document.addEventListener('visibilitychange', acknowledge);
    return () => {
      window.removeEventListener('focus', acknowledge);
      document.removeEventListener('visibilitychange', acknowledge);
    };
  }, [
    selectedId,
    visibleReply,
    visibleSideId,
    sideReply,
    selectedSnapshotReply,
    sideSnapshotReply,
    settingsOpen,
    connectionOpen,
  ]);
  const previousSelection = useRef(selectedId);
  const pendingEntry = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousSelection.current !== selectedId) {
      previousSelection.current = selectedId;
      pendingEntry.current = selectedId;
    }
    const id = pendingEntry.current;
    if (!id) return;
    const replyId = snapshotReply(id) ?? views[id]?.session.lastReplyId;
    if (!replyId) return;
    pendingEntry.current = undefined;
    updateSeen((previous) => {
      if (!isManualUnreadMark(previous[id])) return previous;
      return { ...previous, [id]: replyId };
    });
  }, [selectedId, snapshot, views]);
  const selected = snapshot?.sessions.find((session) => session.id === selectedId);
  const personalMessages = mode === 'personal' && selected?.kind === 'assistant' ? views[selected.id]?.messages : undefined;
  const reportTasks = snapshot?.tasks;
  const reportTimes = useMemo(() => new Map(personalMessages?.filter(m => m.personalDelivery)
    .map(m => [m.id, m.at])), [personalMessages]);
  const reports = useMemo(
    () => personalMessages && reportTasks ? reportCards(personalMessages, reportTasks) : undefined,
    [personalMessages, reportTasks],
  );
  if (!snapshot)
    return (
      <div className="pi-loading">
        <div>
          <FriendMark size={42} />
          Friend
          {error && (
            <small className="pi-danger">
              {error}
              <button onClick={() => void refresh()}>重试</button>
            </small>
          )}
        </div>
      </div>
    );
  const quitNotice = (
    <QuitWaiting waiting={snapshot.quitWaiting} cancel={() => bridge.act({ type: 'cancelQuit' })} />
  );
  if (connectionOpen)
    return (
      <>
        {quitNotice}
        <FirstConnection
          profile={snapshot.settings.profiles.find((profile) => profile.active)}
          onDone={async (manage) => {
            await refresh();
            setConnectionOpen(false);
            if (manage) openSettings('model');
            else if (selectedId) setFocusVersions((v) => ({ ...v, [selectedId]: (v[selectedId] || 0) + 1 }));
          }}
        />
      </>
    );
  const preferences = settingsOpen && (
    <SettingsPanel
      modes={snapshot.modes}
      capabilities={snapshot.capabilities}
      defaultAgentMode={snapshot.defaultAgentMode}
      onStartAgent={(agentId) => void create(undefined, false, agentId)}
      target={settingsTarget}
      settings={snapshot.settings}
      sessions={snapshot.sessions}
      onOpenSession={select}
      act={async (action) => {
        // Settings displays its own inline errors. Do not leave a second stale banner over chat.
        const result = await bridge.act(action);
        if (action.type === 'deleteArchivedSession') forgetLocalSession(action.id);
        await refresh();
        return result;
      }}
      onClose={leaveSettings}
    />
  );
  const loadedView = selectedId && (mode !== 'work' || workIds.has(selectedId)) ? views[selectedId] : undefined;
  const loadedSideView = sideId ? views[sideId] : undefined;
  const view = mode === 'work' ? scopeWorkView(loadedView) : loadedView;
  const sideView = mode === 'work' ? scopeWorkView(loadedSideView) : loadedSideView;
  const panels =
    selected?.kind === 'chat' &&
    !selected.archived &&
    !selected.isChild &&
    !selected.taskId &&
    !selected.agentModeDefinition
      ? (snapshot.capabilities ?? []).filter((c) => c.enabled && c.hasPanel)
      : [];
  const showingCapability = !!selectedId && capSession === selectedId && panels.length > 0 && !workbenchOpen;
  const viewingChild = activeTab.type === 'child' && !!sideView;
  const assistantPage = selected?.kind === 'assistant';
  const personalMode = mode === 'personal';
  const canShowRail = personalMode && !boardPage && assistantPage && !!ownerId && view?.session.id === ownerId &&
    !workbenchOpen && !showingCapability;
  const showRail = canShowRail && railOpen;
  const railGroups = personalMode && assistantPage ? groupTasksByMatter(snapshot.tasks, snapshot.matters) : [];
  // Archived sessions cannot be entered, so they never count as something to open.
  const workEmpty = mode === 'work' && enterableWorkSessions(workScope?.sessions ?? []).length === 0;
  const collapsed = personalMode ? !assistantNav : sidebarHidden;
  // Exactly one instance is mounted: the sidebar row while it is visible, the
  // title bar while it is collapsed.
  const modeSwitch = (
    <ProductModeSwitch
      mode={mode}
      personalDisabled={!prefs.assistantEnabled}
      personalHint="个人助理已在设置中停用"
      pendingDecisions={decisionFeed.status === 'unavailable' ? undefined : decisionFeed.count}
      decisionsUnavailable={decisionFeed.status === 'unavailable'}
      onOpenDecisions={() => void enterPersonal('board')}
      onChange={(next) => (next === 'work' ? enterWork() : void returnToPersonal())}
    />
  );
  const linkedTasks = assistantPage && view ? relatedTasks(view.messages, snapshot.tasks) : undefined;
  function reportFor(task: Task) {
    const lastReport = Array.from(reports ?? []).findLast(([, cards]) =>
      cards.some((card) => card.task.id === task.id),
    );
    return (
      lastReport?.[0] ??
      Array.from(linkedTasks ?? []).findLast(([, tasks]) => tasks.some((t) => t.id === task.id))?.[0]
    );
  }
  const feed = assistantPage ? assistantFeed(snapshot.tasks, snapshot.sessions) : undefined;
  const progressLabel = feed && personalChatProgress(feed);
  function inspectTask(task: Task | undefined, file?: TaskFile, activity = false) {
    setInspectThreadId(undefined);
    setLocateMatter(undefined);
    visit(workTab(view!.session.id));
    setInspectedFile(task && file ? { ...file, taskId: task.id } : undefined);
    setAssistantInspectTaskId(task?.id);
    setAssistantInspection((v) => ({ version: v.version + 1, activity }));
    setWorkbenchOpen(true);
  }
  /**
   * Task, thread and matter references open the standalone board. Only a definite
   * item id is handed over and the board re-validates it, so an entry can never
   * open an unrelated session; anything unknown falls back to the board list.
   * A plain open carries no deep link at all, so leaving and re-entering the board
   * never jumps back to an old detail.
   */
  function openBoardEntry(target?: Omit<BoardEntry, 'request'>) {
    if (!target) return enterPersonal('board');
    boardRequest.current = nextBoardRequest(boardRequest.current);
    return enterPersonal('board', { ...target, request: boardRequest.current });
  }
  /** Any shell-level entry into Personal starts the board from its list. */
  function resetBoard() {
    setBoardEntry(undefined);
    setBoardEpoch((epoch) => epoch + 1);
  }
  /** Only a session the shell still sees is definite; anything else opens the item alone. */
  function definiteSessionId(sessionId: string | undefined) {
    return sessionId && snapshot?.sessions.some((session) => session.id === sessionId) ? sessionId : undefined;
  }
  /** A report or task reference opens the item itself; only an explicit file carries its session and version. */
  function openTaskEntry(
    task: Task | undefined,
    file?: { sessionId?: string; path?: string; version?: string },
    reportId?: string,
  ) {
    if (!task) return void openBoardEntry();
    if (!file) return void openBoardEntry({ itemId: boardItemId(task) });
    return void openBoardEntry({
      itemId: boardItemId(task),
      sessionId: definiteSessionId(file.sessionId),
      version: file.version,
      ...(reportId && { reportId, path: file.path }),
    });
  }
  /** 「打开任务对话」is the only entry that may go straight to an execution session. */
  function openThreadEntry(task: Task) {
    return void openBoardEntry({ itemId: boardItemId(task), sessionId: definiteSessionId(task.sessionId) });
  }
  function inspectSession(id: string) {
    const item = snapshot!.sessions.find((s) => s.id === id);
    if (!item || item.parentId !== selectedId) return select(id);
    visit(chatTab(id, true));
  }
  const selectedTask = snapshot.tasks.find((task) => task.id === selected?.taskId);
  const selectedWorkExecution = workScope?.workExecutions?.find((execution) => execution.sessionId === selected?.id);
  const selectedSchedule = snapshot.chatSchedules?.find((schedule) => schedule.sessionId === selected?.id);
  const scheduleSession = snapshot.sessions.find((s) => s.id === scheduleId);
  const sessionProjects = [
    ...new Set(
      snapshot.sessions
        .filter((session) => session.kind === 'chat' && !session.temporary && !session.archived)
        .sort((a, b) => b.updated - a.updated)
        .map((session) => session.workspace),
    ),
  ];
  const recentProjects = sessionProjects.slice(0, 6);
  const handoffEnabled = prefs.handoffEnabled !== false;
  const canSwitchProject = independentChat(selected);
  const canContinueElsewhere =
    !!selected &&
    selected.kind === 'chat' &&
    !selected.archived &&
    !selected.isChild &&
    !selected.taskId &&
    !selected.managed &&
    handoffEnabled &&
    !!view &&
    view.session.id === selected.id &&
    view.messages.length > 0 &&
    !isBusy(view);
  const matterProjects = [
    ...new Set([
      ...snapshot.sessions
        .filter((s) => s.kind !== 'assistant' && !s.temporary && !s.archived)
        .map((s) => s.workspace),
      ...(snapshot.matters ?? []).flatMap((record) => record.projects),
    ]),
  ];
  function renderChat(current: View, side = false, embeddedTask?: Task) {
    const id = current.session.id,
      assistantChat = current.session.kind === 'assistant';
    const workExecution = mode === 'work'
      ? workScope?.workExecutions?.find((link) => link.sessionId === id)
      : undefined;
    const workPlan = workExecution && workDeliveryPlan(rawSnapshot?.tasks ?? [], workScope?.workExecutions ?? [], workExecution);
    const mainPersonal = !side && assistantChat && personalMode && id === ownerId;
    const following = mainPersonal && !taskRefs[id] ? linkedMatter : undefined;
    const ref = taskRefs[id] ?? following;
    const selectedMatter = ref?.startsWith('matter:');
    const reference = snapshot!.tasks.find((t) => t.id === ref || 'matter:' + t.matterId === ref);
    const matterGroups = new Map(
      assistantChat
        ? railGroups.map((group) => [group.key, group])
        : [],
    );
    const group = selectedMatter ? matterGroups.get(ref) : undefined;
    const deliveryRef = ref?.startsWith('delivery:');
    const draftDeliveryRef = deliveryRef ? resolveDraftDelivery(ref, snapshot!.tasks) : undefined;
    const referenceTitle = !ref
      ? undefined
      : deliveryRef
        ? (draftDeliveryRef?.title ?? '交付快照已失效，请移除')
        : selectedMatter
          ? group
            ? matterLabel(group)
            : '原事项已失效，请移除'
          : reference
            ? reference.title
            : '原任务已失效，请移除';
    const draftDeliveryTask = draftDeliveryRef
      ? snapshot!.tasks.find((task) => task.id === draftDeliveryRef.taskId)
      : undefined;
    const draftDeliveryVersions =
      draftDeliveryRef && draftDeliveryTask
        ? taskFileVersions(draftDeliveryTask, draftDeliveryRef.file.path)
        : [];
    // Match the exact original version in the draft reference, never the newest file.
    const draftDeliveryFile =
      draftDeliveryRef && draftDeliveryTask
        ? draftDeliveryVersions.find(
            (file) =>
              file.sessionId === draftDeliveryRef.file.sessionId &&
              file.path === draftDeliveryRef.file.path &&
              file.version === draftDeliveryRef.file.version,
          )
        : undefined;
    const draftDeliveryLive = !!(
      draftDeliveryFile && snapshot!.sessions.some((s) => s.id === draftDeliveryFile.sessionId)
    );
    const referenceInvalid = !ref
      ? false
      : deliveryRef
        ? !draftDeliveryLive
        : selectedMatter
          ? !group
          : !(reference && snapshot!.sessions.some((s) => s.id === reference.sessionId));
    const referenceMeta = deliveryRef
      ? draftDeliveryLive && draftDeliveryFile
        ? fileVersionLabel(draftDeliveryFile, draftDeliveryVersions)
        : undefined
      : selectedMatter
        ? group
          ? group.tasks.length + ' 个任务'
          : undefined
        : reference
          ? matterTaskState(
              reference,
              snapshot!.sessions.find((s) => s.id === reference.sessionId),
            ).label
          : undefined;
    const ordinary = !side && current.session.kind === 'chat' && !current.session.taskId;
    const workRoot = ordinary && mode === 'work' && !workExecution && waitOwner === id && selected?.id === id &&
      isWaitOwner(current.session) && isWaitOwner(selected) && current.session.workspace === selected.workspace &&
      current.session.permission === selected.permission;
    const traceOpen = !side && traceSession?.id === id;
    const currentMode =
      current.session.agentModeDefinition ?? snapshot!.modes?.find((m) => m.id === current.session.agentMode);
    const canPickAction =
      ordinary &&
      !current.session.archived &&
      currentMode &&
      (currentMode.id === 'create' || !!currentMode.actions?.length);
    const empty =
      ordinary &&
      !current.session.archived &&
      current.session.status === 'idle' &&
      !current.messages.length &&
      !current.delta &&
      !current.pending.length &&
      !current.queue.length &&
      !current.unresolved?.length;
    const locateReference = assistantChat
      ? () => {
          if (!ref) return;
          if (deliveryRef) {
            if (draftDeliveryLive && draftDeliveryTask && draftDeliveryFile)
              openTaskEntry(draftDeliveryTask, draftDeliveryFile);
            return;
          }
          if (selectedMatter) {
            // A matter with a record opens its own item; anything unknown shows the list.
            const matterId = ref.slice('matter:'.length);
            if (matterGroups.has(ref) || snapshot!.matters?.some((matter) => matter.id === matterId))
              return void openBoardEntry({ itemId: matterId });
            return void openBoardEntry();
          }
          if (reference) openThreadEntry(reference);
        }
      : undefined;
    return (
      <div
        data-visible-session={id}
        className={
          'pi-chat-area' +
          (side ? ' pi-side-chat' : '') +
          (assistantChat ? ' pi-manager-chat' : '') +
          (ordinary ? ' pi-ordinary-chat' : '') +
          (traceOpen ? ' pi-showing-trace' : empty ? ' pi-start-chat' : '')
        }
      >
        {!side && !mainPersonal && <ChatTabs trace={traceOpen} onChange={(v) => setTraceSession(v ? { id } : undefined)} />}
        {traceOpen && <TraceView key={id} sessionId={id} initialMessage={traceSession?.messageId} />}
        {!side && !traceOpen && activeReport && activeReport.owner === id && (
          <div className="pi-report-location" role="status">
            <button type="button" onClick={() => void openBoardEntry({ itemId: activeReport.itemId })}>
              <Icon name="back" size={14} />返回原事项
            </button>
            <span>{activeReport.title} · {activeReport.version ? '第 ' + activeReport.version + ' 版' : '交付汇报'}</span>
            <button type="button" aria-label="退出汇报定位" onClick={() => setReportLocation(undefined)}>×</button>
          </div>
        )}
        <DeliveryReader reports={personalMode && assistantChat && !side && !traceOpen && id === ownerId ? reports : undefined}
          readOnly={!!current.session.archived}>
        <Conversation
          act={act}
          onTrace={ordinary && !side ? (messageId) => setTraceSession({ id, messageId }) : undefined}
          onDraft={
            current.session.archived
              ? undefined
              : (text) => {
                  // Viewing progress opens the standalone board; it never sends a message.
                  if (assistantChat && isTaskProgressEntry(text)) {
                    void openBoardEntry();
                    return;
                  }
                  appendDraft(id, text, current.session.draft);
                }
          }
          plainTextInput={prefs.plainTextInput}
          expandTools={snapshot!.settings.desktop?.expandTools}
          view={current}
          personalMainChat={personalMode && assistantChat && !side && id === ownerId}
          reportReceipts={assistantChat ? reports : undefined}
          reportJump={!side && !traceOpen && activeReport?.owner === id ? activeReport : undefined}
          onReportMissing={() => {
            setReportLocation(undefined);
            setError('未能定位这份汇报，请返回原事项检查历史版本。');
          }}
          onQuote={(message, text) => quote(current, message, text)}
          onEdit={
            ordinary && !selected?.isChild && !current.session.archived
              ? async (message, text) => {
                  const result = await act({ type: 'edit', id, messageId: message.id, text });
                  if (!result.id) throw Error('未创建新分支，请检查消息后重试。');
                  if (selectedRef.current === id) select(result.id);
                  else setSessionNotice('已在新分支发送');
                  void refreshView(result.id);
                }
              : undefined
          }
          onRetry={
            ordinary && !selected?.isChild && !current.session.archived
              ? async (message) => {
                  const result = await act({ type: 'retry', id, messageId: message.id });
                  if (!result.id) throw Error('未创建重试分支，请稍后重试。');
                  if (selectedRef.current === id) select(result.id);
                  else setSessionNotice('已在新分支重试');
                  void refreshView(result.id);
                }
              : undefined
          }
          onRetryWithoutImages={
            ordinary && !selected?.isChild && !current.session.archived
              ? async (message) => {
                  const result = await act({ type: 'retryWithoutImages', id, messageId: message.id });
                  if (!result.id) throw Error('未创建去图重试分支，请稍后重试。');
                  if (selectedRef.current === id) select(result.id);
                  else setSessionNotice('已在新分支去掉图片重试');
                  void refreshView(result.id);
                }
              : undefined
          }
          onRetryWithoutReadImage={
            ordinary && !selected?.isChild && !current.session.archived
              ? async (message) => {
                  const result = await act({ type: 'retryWithoutReadImage', id, messageId: message.id });
                  if (!result.id) throw Error('未创建禁用读图重试分支，请稍后重试。');
                  if (selectedRef.current === id) select(result.id);
                  else setSessionNotice('已在新分支禁用读图工具并重试');
                  void refreshView(result.id);
                }
              : undefined
          }
          onFork={!assistantChat && !workExecution ? (message, asSide) => void fork(id, message.entryId, asSide) : undefined}
          allowSideFork={!embeddedTask}
          onOpenChanges={
            assistantChat
              ? undefined
              : (turnId) => {
                  if (id !== selectedId) void refreshView(id);
                  visit(workTab(id, { tab: 'changes', turnId }));
                }
          }
          onRewind={
            !isBusy(current) && !current.session.archived && current.session.kind === 'chat'
              ? (message) => setRewind({ session: current.session, message })
              : undefined
          }
          onOpenFile={(path, messageId) => {
            const delivery = assistantChat && messageId ? reports?.get(messageId)?.[0]?.presentation : undefined;
            // A link in a frozen receipt must resolve through that receipt's own archived files.
            const file = delivery ? personalDeliveryFile(delivery, path) :
              reportedFile(current, snapshot!.tasks, path, messageId);
            if (!file) {
              // An assistant delivery that cannot be located falls back to the board list.
              if (assistantChat) openBoardEntry();
              setError('无法唯一定位这份交付，请在对应事项的「资料」中打开。');
              return;
            }
            if (assistantChat) {
              // The board re-validates the item and this exact version; no match stays on the list.
              const task = delivery?.build.task ?? snapshot!.tasks.find((t) => t.sessionId === file.sessionId);
              openTaskEntry(task, file, delivery ? messageId : undefined);
              return;
            }
            if (embeddedTask) {
              const task = snapshot!.tasks.find((t) => t.sessionId === file.sessionId);
              const matched = task?.files.find((f) => f.version === file.version && f.path === file.path);
              if (matched) {
                inspectTask(task, matched);
                return;
              }
            }
            if (file.sessionId !== id) void refreshView(file.sessionId);
            openFile(file.sessionId, file.path, file.version);
          }}
          onOpenUrl={(url) => void followLink(id, url).catch((e) => setError(messageError(e)))}
          onNewProject={!side && !assistantChat ? () => void create(undefined, true) : undefined}
          sessions={snapshot!.sessions}
          onSelectSession={inspectSession}
          renderMention={
            assistantChat
              ? (message, text) =>
                  deliveryNumbers(message, reports?.get(message.id),
                    renderTaskMention(text, linkedTasks?.get(message.id), openThreadEntry, quoteTask))
              : undefined
          }
          renderRelated={
            assistantChat
              ? (message) => {
                  const tasks = linkedTasks?.get(message.id);
                  return tasks?.length ? (
                    <RelatedTasks tasks={tasks} open={openThreadEntry} quote={quoteTask} />
                  ) : null;
                }
              : undefined
          }
          renderReference={
            assistantChat
              ? (ref) => {
                  const task = snapshot!.tasks.find((t) =>
                    ref.kind === 'task' ? t.id === ref.id : t.matterId === ref.id,
                  );
                  const parent = ref.kind === 'matter' ? matterGroups.get('matter:' + ref.id) : undefined;
                  const versions =
                    ref.kind === 'task' && task && ref.file ? taskFileVersions(task, ref.file.path) : [];
                  const file =
                    ref.kind === 'task' && ref.file
                      ? versions.find(
                          (v) => v.version === ref.file?.version && v.sessionId === ref.file?.sessionId,
                        )
                      : undefined;
                  return (
                    <button
                      className="pi-quoted-task"
                      disabled={
                        !task && !(ref.kind === 'matter' && snapshot!.matters?.some((m) => m.id === ref.id))
                      }
                      onClick={() => {
                        if (ref.kind === 'matter') void openBoardEntry({ itemId: ref.id });
                        else openTaskEntry(task, file);
                      }}
                    >
                      <Icon name="reply" size={14} />
                      {parent?.title === ref.title ? matterLabel(parent) : ref.title}
                      {ref.kind === 'matter'
                        ? ref.count
                          ? ' · 当时 ' + ref.count + ' 项任务'
                          : ' · 事项'
                        : file
                          ? ' · 基于 v' + (versions.length - versions.indexOf(file))
                          : ref.file
                            ? ' · 旧版不可用'
                            : ''}
                    </button>
                  );
                }
              : undefined
          }
          renderExtra={
            assistantChat
              ? (message) => {
                  const items = reports?.get(message.id);
                  return items?.length ? (
                    <>
                    <DeliveryBodies message={message} cards={items} />
                    <ReportLinks
                      reportId={message.personalDelivery?.id === message.id ? message.id : undefined}
                      items={items}
                      inspect={(task, file) => openTaskEntry(task, file, message.personalDelivery?.id)}
                      onQuoteTask={quoteTask}
                      openSource={(url) => void followLink(id, url).catch((e) => setError(messageError(e)))}
                    />
                    </>
                  ) : null;
                }
              : undefined
          }
        />
        </DeliveryReader>
        {empty && !traceOpen && (
          <div className="pi-start-welcome">
            <FriendMark size={36} />
            <h1>今天想完成什么？</h1>
          </div>
        )}
        {!traceOpen && canPickAction && currentMode && !empty && (
          <ModeActions
            sessionId={id}
            mode={currentMode}
            onPick={(text) => {
              updateDraft(
                id,
                [draftValues.current[id] ?? current.session.draft ?? '', text].filter(Boolean).join('\n'),
              );
              setFocusVersions((v) => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
            }}
          />
        )}
        {workExecution && workPlan && !traceOpen && (
          <WorkDeliveryEditor key={JSON.stringify([id, workPlan.id, workPlan.version, !!workPlan.canReturn, workExecution.token])}
            plan={workPlan} onSend={async (deliveryEdit, text) => {
              await act({ type:'send', id, workExecution, mode:'steer', text, deliveryEdit, requestId:crypto.randomUUID() });
            }} />
        )}
        {workRoot && !traceOpen && <WaitResults view={current} />}
        {embeddedTask?.status === 'cancelled' ? (
          <div className="pi-archived-notice">此任务已取消，可查看原记录。</div>
        ) : current.session.archived ? (
          <div className="pi-archived-notice">
            <Icon name="archive" size={16} />
            此会话已归档
            <button
              className="pi-button"
              onClick={() => void act({ type: 'update', id, patch: { archived: false } }).catch(() => {})}
            >
              恢复会话
            </button>
          </div>
        ) : (
          <Composer
            workRoot={workRoot && selected?.status === 'idle' && !selected.quota}
            onSelectSession={inspectSession}
            key={JSON.stringify([id, current.session.workspace])}
            allowSuggestions={
              !side &&
              !settingsOpen &&
              !connectionOpen &&
              !palette &&
              !handoff &&
              !newMatter &&
              !selected?.isChild &&
              !maximized &&
              !current.session.taskId &&
              ((ordinary && !current.session.managed) || assistantChat)
            }
            side={side}
            view={current}
            personalMain={mainPersonal}
            personalStatus={mainPersonal && !traceOpen && <>
              <PersonalStatusStrip ownerId={id} reference={ref} feed={decisionFeed} progress={progressLabel} supplying={supply.pendingSupply()?.decisionId}
                onPick={async decision => {
                  try {
                    const paths = await bridge.pickFiles(id);
                    if (!paths.length || rawSnapshotRef.current?.assistantId !== id || modeRef.current !== 'personal') return;
                    const files = mergeDraftPaths(attachmentProject(current.session), [...(attachments[id] ?? []), ...paths]);
                    if (files.length > 8) return setSessionNotice('一次最多补 8 份文件，也可以直接放进项目目录。');
                    if (decision.matterId && following !== 'matter:' + decision.matterId) quoteMatter(decision.matterId);
                    supply.bind(id, files, decision);
                    setAttachments(a => ({ ...a, [id]:mergeDraftPaths(attachmentProject(current.session), [...(a[id] ?? []), ...paths]) }));
                  } catch (error) { setSessionNotice(String(error)); }
                }} />
              {supply.hint}
            </>}
            tracking={
              !mainPersonal && assistantChat && progressLabel
                ? {
                    label: progressLabel,
                    attention: false,
                    open: () => void openBoardEntry(),
                  }
                : undefined
            }
            settings={snapshot!.settings}
            skillNames={snapshot!.sessions.find((s) => s.id === id)?.availableSkills}
            groups={assistantChat ? Array.from(matterGroups.values()) : undefined}
            onTaskMention={assistantChat ? (key) => updateTaskRef(id, key) : undefined}
            onLocateTaskReference={locateReference}
            act={act}
            draft={drafts[id] ?? current.session.draft ?? ''}
            setDraft={(text) => updateDraft(id, text)}
            attachments={attachments[id] ?? []}
            setAttachments={(update) =>
              setAttachments((a) =>
                invalidSessions.current.has(id)
                  ? a
                  : { ...a, [id]: typeof update === 'function' ? update(a[id] ?? []) : update },
              )
            }
            onCommand={
              ordinary && !selected?.isChild && !current.session.managed
                ? (name) => {
                    if (name === 'handoff') setHandoff(current.session);
                    else if (name === 'new') void create();
                    else if (name === 'mcp') openSettings('mcp');
                    else if (name === 'agents') openSettings({ section: 'Agents' });
                    else if (name === 'fork' || name === 'side') void fork(id, undefined, name === 'side');
                  }
                : undefined
            }
            onSettings={() =>
              snapshot!.settings.profiles.length ? openSettings('model') : setConnectionOpen(true)
            }
            recentProjects={ordinary ? recentProjects : undefined}
            conversations={
              ordinary && !current.session.managed && !current.session.isChild
                ? snapshot!.sessions
                : undefined
            }
            onNewProject={ordinary ? (workspace) => void create(workspace, !workspace) : undefined}
            taskReference={
              assistantChat && referenceTitle
                ? {
                    id: ref,
                    matter: selectedMatter,
                    following: !!following,
                    file: deliveryRef,
                    title: referenceTitle,
                    meta: referenceMeta,
                    invalid: referenceInvalid,
                  }
                : undefined
            }
            onClearTaskReference={() => updateTaskRef(id)}
            messageQuote={quotes[id]}
            onQuoteChange={(value) => setQuote(id, value)}
            restoredAttachments={restoredAttachments[id] || []}
            draftNotice={draftNotices[id]}
            onConfirmMissing={() => draftBuffers.current.get(id)?.retainMaterials(attachments[id] ?? [],
              !!quotes[id] && quotes[id] === recoveredQuotes.current.get(id),true)}
            onRestoreDraft={async item => {
              const buffer = draftBuffers.current.get(id);
              if (!buffer) throw Error('请先重新打开原会话。');
              await buffer.restore(item);
              if (!invalidSessions.current.has(id)) void refreshView(id);
            }}
            onResolveRestored={(paths) => {
              setRestoredAttachments((r) => {
                const next = { ...r };
                delete next[id];
                return next;
              });
              if (paths.length)
                setAttachments((a) => ({ ...a, [id]: mergeDraftPaths(attachmentProject(current.session), [...(a[id] || []), ...paths]) }));
            }}
            focusVersion={!side && finder?.id === id ? 0 : focusVersions[id] || 0}
            onSend={(text, mode, paths, waitSummary) => send(id, text, mode, paths, workExecution, waitSummary)}
          />
        )}
        {!traceOpen && empty && canPickAction && currentMode && (
          <ModeActions
            sessionId={id}
            mode={currentMode}
            onPick={(text) => {
              updateDraft(
                id,
                [draftValues.current[id] ?? current.session.draft ?? '', text].filter(Boolean).join('\n'),
              );
              setFocusVersions((v) => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
            }}
          />
        )}
        {empty &&
          !traceOpen &&
          !canPickAction &&
          !current.session.agentModeDefinition &&
          desktopPrefs(snapshot!.settings).examples && (
            <div className="pi-examples">
              {[
                ['globe', '查资料', '检索这个主题的原始资料，核对后给出带链接的摘要。主题是'],
                ['file', '整理材料', '阅读我提供的材料，按结论、依据和待办整理为一份 Markdown 文档。'],
                ['swarm', '并行分析', '请安排两个子任务，分别梳理支持和反对的证据，核对来源后汇总。问题是'],
              ].map(([icon, title, text]) => (
                <button
                  key={icon}
                  title={text}
                  onClick={() => {
                    const before = draftValues.current[id] ?? current.session.draft ?? '';
                    updateDraft(id, [before, text].filter(Boolean).join('\n'));
                    setFocusVersions((v) => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
                  }}
                >
                  <Icon name={icon as 'globe' | 'file' | 'swarm'} size={16} />
                  {title}
                </button>
              ))}
            </div>
          )}
        {!side && current.session.kind !== 'assistant' && !current.session.archived && (
          <TerminalPanel
            key={JSON.stringify(['terminal', id, current.session.workspace])}
            sessionId={id}
            shortcut={keyHint('terminal')}
            codeFont={desktopPrefs(snapshot!.settings).codeFont}
            codeSize={desktopPrefs(snapshot!.settings).codeSize}
            open={terminalState !== 'closed'}
            hidden={!terminalOpen}
            onHide={toggleTerminal}
            onClose={() => setTerminalState('closed')}
          />
        )}
      </div>
    );
  }
  // Only the persistent workspace occupies the window title row. The summary
  // card and narrow-screen drawer stay below it.
  const docked =
    !boardPage &&
    workbenchOpen &&
    view &&
    !error &&
    !maximized &&
    (assistantPage && legacyDesk ? !workbenchSessionId : deck.tabs.length > 0);
  const sizeKey = assistantPage ? 'assistant' : 'ordinary';
  const ownerSize = ordinaryOwner(selected) ? selected.id : undefined;
  const storedWidth = ownerSize ? workspaceWidths[ownerSize] : sizes[sizeKey];
  const ratio = Number.isFinite(storedWidth) ? Math.max(30, Math.min(70, storedWidth)) : 49.5;
  function resizePanel(width: number) {
    const bounded = Math.min(70, Math.max(30, width));
    if (ownerSize) setWorkspaceWidths((s) => ({ ...s, [ownerSize]: bounded }));
    else setSizes((s) => ({ ...s, [sizeKey]: bounded }));
  }
  function rememberAssistantWidth(width: number) {
    if (assistantPage) saveRecord('friend:panes', { assistant: Math.min(70, Math.max(30, width)) });
  }
  return (
    <BrowserLinkContext.Provider value={followLink}>
      {quitNotice}
      {preferences}
      {handoff && (
        <HandoffDialog
          session={handoff}
          act={act}
          projects={sessionProjects}
          onClose={() => setHandoff(undefined)}
          onCreated={(id) => {
            select(id);
            void refreshView(id);
          }}
        />
      )}
      {projectDialog && (
        <ProjectDialog
          session={projectDialog}
          sessions={snapshot.sessions}
          onClose={() => setProjectDialog(undefined)}
          onChange={(target) => switchProject(projectDialog, target)}
        />
      )}
      {palette && (
        <GlobalSearch
          snapshot={snapshot}
          current={selected}
          start={palette}
          onClose={() => setPalette(undefined)}
          onPick={chooseResult}
          canBack={prior.current.some(availableHistory)}
          canForward={later.current.some(availableHistory)}
        />
      )}
      {sessionNotice && !settingsOpen && (
        <div className="pi-session-notice" role="status">
          {sessionNotice}
        </div>
      )}
      <div
        data-mode={desktopPrefs(snapshot.settings).displayMode}
        inert={settingsOpen}
        className={
          'pi-app' + (collapsed ? ' pi-sidebar-hidden' : '') + (assistantPage ? ' pi-assistant-page' : '')
        }
      >
        <WorkspaceSidebar
          seen={seen}
          snapshot={snapshot}
          selectedId={selectedId}
          act={act}
          select={select}
          onNew={(workspace, choose) => void create(workspace, choose)}
          mode={mode}
          personalPage={personalPage}
          modeSwitch={collapsed ? undefined : modeSwitch}
          onMainChat={() => {setRailTab('matters'); void enterPersonal('chat');}}
          onTaskBoard={() => void openBoardEntry()}
          onPersonalFiles={() => {
            if (boardPage) void enterPersonal('chat');
            setWorkbenchOpen(false);
            setRailTab('files');
            setRailOpen(true);
          }}
          viewingFiles={!!showRail && railTab === 'files'}
          onResources={() => openSettings('Skill')}
          onStartAgent={(agentId) => void create(undefined, false, agentId)}
          onSchedules={() => setScheduleDirectory(true)}
          onSchedule={(session) => setScheduleId(session.id)}
          onSettings={openSettings}
          onSearch={() => openSessionSearch()}
          onCollapse={() => (personalMode ? setAssistantNav(false) : setSidebarHidden(true))}
          onRename={setRename}
          onFork={(s) => void fork(s.id)}
          onCopy={copySession}
          onHandoff={setHandoff}
          onSwitchProject={setProjectDialog}
          onMarkRead={markSessionRead}
          onMarkUnread={markSessionUnread}
        />
        <main
          className={docked ? 'pi-content has-desk' : 'pi-content'}
          style={{ '--pane-width': ratio + '%' } as React.CSSProperties}
        >
          <header className="pi-titlebar">
            {collapsed && modeSwitch}
            {collapsed && (
              <button
                className="pi-icon-button"
                aria-label="展开侧栏"
                title="展开侧栏"
                onClick={() => (personalMode ? setAssistantNav(true) : setSidebarHidden(false))}
              >
                <Icon name="sidebar" />
              </button>
            )}
            {collapsed && (
              <button
                className="pi-icon-button"
                aria-label="搜索会话"
                title={'搜索会话' + keyHint('search')}
                onClick={() => openSessionSearch()}
              >
                <Icon name="search" size={18} />
              </button>
            )}
            <span
              className="pi-title-project"
              title={selected?.temporary ? '临时工作区' : selected?.workspace}
            >
              {assistantPage ? (
                <FriendMark size={22} />
              ) : (
                !selected?.temporary && <Icon name="folder" size={19} />
              )}
              <span
                className="pi-title"
                title={selected?.title}
                onContextMenu={
                  assistantPage
                    ? (e) => {
                        e.preventDefault();
                        setResetOpen(true);
                      }
                    : undefined
                }
              >
                {selected?.kind === 'assistant' ? '个人助理' : selected?.title || 'Friend'}
              </span>
              {selected?.kind === 'chat' &&
                !selected.taskId &&
                !selected.isChild &&
                !selected.parentId &&
                !selected.archived &&
                snapshot.modes && (
                  <ModePicker
                    key={'mode:' + selected.id}
                    modes={snapshot.modes}
                    current={selected.agentMode ?? 'standard'}
                    disabled={
                      !!view &&
                      (isBusy(view) || !!view.pending.length || !!view.queue.length || !!view.session.quota)
                    }
                    onSwitch={async (mode) => {
                      await act({ type: 'agentMode', op: 'switch', id: selected.id, mode });
                    }}
                  />
                )}
              {selected && (
                <SessionRolePicker
                  key={'role:' + selected.id}
                  session={selected}
                  view={view}
                  settings={snapshot.settings}
                  act={act}
                />
              )}
            </span>
            <div className="pi-spacer" />
            <div className="pi-toolbar">
              {personalMode && assistantPage && !boardPage && view && <>
                <ChatTabs trace={traceSession?.id === view.session.id}
                  onChange={v => setTraceSession(v ? { id:view.session.id } : undefined)} />
                <PersonalRunInfo key={view.session.id} view={view} settings={snapshot.settings} />
              </>}
              {!!panels.length && (
                <button
                  type="button"
                  className="pi-icon-button"
                  title="我的能力"
                  aria-label="打开能力面板"
                  aria-pressed={showingCapability}
                  onClick={() => {
                    setCapSession(showingCapability ? undefined : selectedId);
                    setWorkbenchOpen(false);
                    setMaximized(false);
                  }}
                >
                  <Icon name="skills" size={17} />
                </button>
              )}
              {!boardPage && workbenchOpen && (
                <button
                  aria-label={maximized ? '还原工作台' : '放大工作台'}
                  className="pi-icon-button pi-fit-panel"
                  title={maximized ? '还原工作台' : '放大工作台'}
                  onClick={() => setMaximized((v) => !v)}
                >
                  <svg
                    aria-hidden="true"
                    width="17"
                    height="17"
                    viewBox="0 0 20 20"
                    fill="none"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.5"
                  >
                    <path
                      d={
                        maximized
                          ? 'M2 8h6V2m4 16v-6h6M8 8 2 2m10 10 6 6'
                          : 'M2 8V2h6m4 16h6v-6M2 2l6 6m10 10-6-6'
                      }
                    />
                  </svg>
                </button>
              )}
              {prefs.assistantEnabled && selected?.taskId && (
                <button
                  className="pi-owner-button"
                  disabled={selectedTask?.status === 'cancelled'}
                  onClick={() =>
                    void act({
                      type: 'task',
                      taskId: selected.taskId!,
                      op: (selectedTask?.takeover ?? selected.takeover) ? 'return' : 'takeover',
                      ...(selectedWorkExecution && { workExecution: selectedWorkExecution }),
                    }).catch(() => {})
                  }
                >
                  {selectedTask?.status === 'cancelled'
                    ? '事项已取消'
                    : (selectedTask?.takeover ?? selected.takeover)
                      ? '你已接管 · 交还个人助理'
                      : '助理托管 · 我来接管'}
                </button>
              )}
              {mode === 'work' && selected && boardReturn.current?.sessionId === selected.id &&
                boardReturn.current.ownerId === ownerId && (
                  <button className="pi-button" onClick={() => void returnToPersonal()}>
                    返回任务面板
                  </button>
                )}
              {mode !== 'work' && prefs.assistantEnabled && selected?.taskId && (
                <button
                  className="pi-button pi-assistant-link"
                  title="去助理查看此事项"
                  onClick={() => void assistant(selected.taskId)}
                >
                  去助理查看
                </button>
              )}
              {view && !view.hidePersonalActivity && !view.session.quota && view.session.status === 'interrupted' && (
                <button
                  className="pi-button"
                  onClick={() => void act({ type: 'resume', id: view.session.id }).catch(() => {})}
                >
                  恢复执行
                </button>
              )}
              {selected && selected.kind !== 'assistant' && !selected.archived && (
                <button
                  className="pi-icon-button"
                  aria-label="终端"
                  title={
                    (terminalOpen ? '隐藏终端' : terminalState === 'hidden' ? '恢复终端' : '打开会话终端') +
                    keyHint('terminal')
                  }
                  data-hidden-terminal={terminalState === 'hidden' || undefined}
                  aria-pressed={terminalOpen}
                  onClick={toggleTerminal}
                >
                  <span className="pi-terminal-icon" aria-hidden="true">
                    ›_
                  </span>
                </button>
              )}
              {view && (
                <div className="pi-session-actions">
                  <button
                    className="pi-icon-button pi-session-actions-button"
                    aria-label="当前会话操作"
                    title="当前会话操作"
                    aria-expanded={sessionMenuOpen}
                    onClick={() => setSessionMenuOpen((open) => !open)}
                  >
                    ···
                  </button>
                  {sessionMenuOpen && (
                    <div className="pi-popover pi-session-actions-menu">
                      {mode === 'work' && selectedWorkExecution && (
                        <>
                          <button onClick={() => {
                            setSessionMenuOpen(false);
                            void act({ type: 'task', op: 'cancel', taskId: selectedWorkExecution.taskId,
                              workExecution: selectedWorkExecution }).catch(() => {});
                          }}>
                            取消此项委托
                          </button>
                          <button onClick={() => {
                            setSessionMenuOpen(false);
                            void act({ type: 'workExecution', op: 'exclude', link: selectedWorkExecution }).catch(() => {});
                          }}>
                            排除本会话
                          </button>
                          <button onClick={() => {
                            setSessionMenuOpen(false);
                            void act({ type: 'workExecution', op: 'revokeProject', link: selectedWorkExecution }).catch(() => {});
                          }}>
                            撤回本项目协作权限
                          </button>
                        </>
                      )}
                      {selected && selected.kind !== 'assistant' && (
                        <button
                          onClick={() => {
                            setSessionMenuOpen(false);
                            void act({
                              type: 'update',
                              id: selected.id,
                              patch: { pinned: !selected.pinned },
                            }).catch(() => {});
                          }}
                        >
                          <Icon name="pin" size={16} />
                          {selected.pinned ? '取消置顶' : '置顶'}
                        </button>
                      )}
                      {selected?.kind !== 'assistant' && selected && (
                        <button
                          onClick={() => {
                            setRename(selected);
                            setSessionMenuOpen(false);
                          }}
                        >
                          <Icon name="compose" size={16} />
                          重命名
                        </button>
                      )}
                      <button
                        onClick={() => {
                          if (finder?.id === selectedId) closeFinder();
                          else doFind();
                          setSessionMenuOpen(false);
                        }}
                      >
                        <Icon name="search" size={16} />
                        搜索当前会话
                      </button>
                      {prefs.assistantEnabled &&
                        selected?.kind === 'chat' &&
                        !selected.taskId &&
                        !selected.isChild &&
                        !selected.archived && (
                          <button
                            disabled={isBusy(view)}
                            title="把这一个会话交给个人助理跟进，确认后界面会切入 Personal"
                            onClick={() => {
                              setSessionMenuOpen(false);
                              setAdopting(true);
                            }}
                          >
                            <Icon name="smart" size={16} />
                            交给个人助理跟进
                          </button>
                        )}
                      {selected?.kind === 'chat' && !selected.taskId && (
                        <button
                          title={selectedSchedule?.enabled ? '定时任务已启用' : '会话定时任务'}
                          onClick={() => {
                            setScheduleId(selected.id);
                            setSessionMenuOpen(false);
                          }}
                        >
                          <Icon name="schedule" size={16} />
                          定时任务
                          {selectedSchedule?.enabled && <Icon name="check" size={14} />}
                        </button>
                      )}
                      {view.session.kind !== 'assistant' && !selectedWorkExecution && (
                        <button
                          onClick={() => {
                            void fork(view.session.id);
                            setSessionMenuOpen(false);
                          }}
                        >
                          <Icon name="swarm" size={16} />
                          新建分支
                        </button>
                      )}
                      <button
                        disabled={isBusy(view)}
                        onClick={() => {
                          void act({ type: 'compact', id: view.session.id }).catch(() => {});
                          setSessionMenuOpen(false);
                        }}
                      >
                        <Icon name="context" size={16} />
                        压缩上下文
                      </button>
                      {selected?.kind === 'assistant' &&
                        selected.id === snapshot?.assistantId &&
                        !selected.isChild &&
                        !selected.taskId && (
                          <>
                            <button onClick={() => void copySession(selected, 'export')}>
                              <Icon name="file" size={16} />
                              导出会话为 Markdown…
                            </button>
                            <button
                              onClick={() => {
                                setSessionMenuOpen(false);
                                // Only this choice mounts the old desk; a task entry never does.
                                if (legacyDesk && workbenchOpen) setWorkbenchOpen(false);
                                else {
                                  setLegacyDesk(true);
                                  setWorkbenchOpen(true);
                                }
                              }}
                            >
                              <Icon name="workbench" size={16} />
                              助理工作台（高级功能）
                            </button>
                            <button
                              onClick={() => {
                                setSessionMenuOpen(false);
                                setResetOpen(true);
                              }}
                            >
                              <Icon name="archive" size={16} />
                              初始化助理
                            </button>
                          </>
                        )}
                      {selected && selected.kind !== 'assistant' && (
                        <>
                          <hr />
                          <button
                            onClick={() => {
                              setSessionMenuOpen(false);
                              void bridge.open(selected.id, '.').catch((e) => setError(messageError(e)));
                            }}
                          >
                            <Icon name="folder" size={16} />
                            在文件夹中显示
                          </button>
                          <SessionCopyMenu prefs={prefs} copy={(kind) => void copySession(selected, kind)} />
                          {canSwitchProject && (
                            <button
                              onClick={() => {
                                setSessionMenuOpen(false);
                                setProjectDialog(selected);
                              }}
                            >
                              <Icon name="folder" size={16} />
                              项目
                            </button>
                          )}
                          {canContinueElsewhere && (
                            <button
                              onClick={() => {
                                setSessionMenuOpen(false);
                                setHandoff(selected);
                              }}
                            >
                              <Icon name="folder" size={16} />
                              在其他项目继续
                            </button>
                          )}
                          {!selected.taskId && (
                            <>
                              <hr />
                              <button
                                disabled={isBusy(view)}
                                onClick={() => {
                                  setSessionMenuOpen(false);
                                  void act({
                                    type: 'update',
                                    id: selected.id,
                                    patch: { archived: !selected.archived },
                                  }).catch(() => {});
                                }}
                              >
                                <Icon name="archive" size={16} />
                                {selected.archived ? '恢复会话' : '归档'}
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
              {canShowRail && <button className="pi-icon-button" title={railOpen ? '隐藏我的事项' : '显示我的事项'}
                aria-label={railOpen ? '隐藏我的事项' : '显示我的事项'} aria-pressed={railOpen}
                onClick={() => setRailOpen(v => !v)}><Icon name="sidebar" /></button>}
              {!boardPage &&
                (personalMode ? (
                  // The sidebar already owns this entry, so the title bar only
                  // replaces it while the sidebar is collapsed.
                  collapsed ? (
                    <button
                      className="pi-icon-button pi-workbench-toggle"
                      aria-label={personalEntryLabels.board}
                      title={personalEntryLabels.board + keyHint('rightPanel')}
                      onClick={() => void openBoardEntry()}
                    >
                      <Icon name="workbench" />
                    </button>
                  ) : null
                ) : (
                  <button
                    className="pi-icon-button pi-workbench-toggle"
                    aria-label={workbenchOpen ? '关闭工作台' : '工作台'}
                    title={(workbenchOpen ? '关闭工作台' : '工作台') + keyHint('rightPanel')}
                    aria-pressed={workbenchOpen}
                    onClick={() => setWorkbenchOpen((x) => !x)}
                  >
                    <Icon name="workbench" />
                  </button>
                ))}
            </div>
          </header>
          <QuotaInbox
            sessions={snapshot.sessions}
            selectedId={view?.session.id}
            act={act}
            openSession={(id) => select(id)}
          />
          {view && finder?.id === view.session.id && (
            <ConversationFinder
              key={JSON.stringify([view.session.id, view.session.workspace, finder.version])}
              view={view}
              initialQuery={finder.term}
              initialMessageId={finder.messageId}
              startInFile={finder.startInFile}
              onRevealChat={() => {
                setMaximized(false);
                if (window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
              }}
              onProjectMatch={(match) => {
                setFileSpot(match);
                if (match && selectedRef.current === view.session.id) {
                  setMaximized(false);
                  visit(workTab(view.session.id, { tab: 'files', path: match.path }));
                }
              }}
              onClose={closeFinder}
            />
          )}
          {error && (
            <div className="pi-error" role="alert">
              {error}
              <button aria-label="关闭错误" onClick={() => setError('')}>
                ×
              </button>
            </div>
          )}
          {boardPage ? (
            <div className="pi-personal-board-page">
              {ownerId ? (
                <PersonalTaskBoard
                  key={boardMountKey(ownerId, boardEpoch)}
                  ownerId={ownerId}
                  decisionFeed={decisionFeed}
                  entry={boardEntry}
                  onOpenWork={openWorkFromBoard}
                  onOpenSource={(id, workspace) => {
                    const snapshot = rawSnapshotRef.current;
                    if (modeRef.current !== 'personal' || personalPageRef.current !== 'board' || snapshot?.assistantId !== ownerId ||
                      !scopeSnapshot(snapshot, 'work')?.sessions.some((s) => s.id === id && s.workspace === workspace &&
                        s.kind === 'chat' && !s.archived && !s.temporary && !s.takeover && !s.parentId))
                      throw Error('原 Work 会话入口已失效，请刷新后核对。');
                    enterWork(id);
                  }}
                  onNewMatter={() => {
                    matterSubmit.current = undefined;
                    setNewMatter(true);
                  }}
                  onMainChat={() => void enterPersonal('chat')}
                  onOpenReport={async (id, itemId, title, version) => {
                    const opening = enterPersonal('chat');
                    const token = modeToken.current;
                    await opening;
                    if (modeToken.current === token && selectedRef.current === ownerId) {
                      setTraceSession(undefined);
                      setMaximized(false);
                      if (window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
                      setReportLocation({ owner: ownerId, id, itemId, title, version, modeToken: token });
                    }
                  }}
                />
              ) : (
                <div className="pi-loading">正在载入任务面板…</div>
              )}
            </div>
          ) : (
          <div className={'pi-main-layout' + (showRail ? ' has-personal-rail' + (railWide ? ' pa-wide' : '') : '') + (maximized && workbenchOpen ? ' is-maximized' : '')}>
            {view ? (
              renderChat(view)
            ) : (
              <div className="pi-empty">
                <div>
                  <FriendMark size={54} />
                  <h1>
                    {error ? '暂时未能载入会话' : workEmpty ? '还没有普通会话' : '正在载入会话…'}
                  </h1>
                  {error && !selected && (
                    <button className="pi-primary" onClick={() => void create()}>
                      重试创建
                    </button>
                  )}
                  {!error && workEmpty && (
                    <div className="pi-empty-actions">
                      <button className="pi-primary" onClick={() => void create()}>
                        新建会话
                      </button>
                      <button className="pi-button" onClick={() => void create(undefined, true)}>
                        打开项目
                      </button>
                    </div>
                  )}
                  {!error && workEmpty && (workScope?.sessions.length ?? 0) > 0 && (
                    <p className="pi-empty-hint">已归档的会话可在左侧「查看归档」中恢复。</p>
                  )}
                </div>
              </div>
            )}
            {showRail && ownerId && linkedMatter && <MatterGuide owner={ownerId} reference={linkedMatter} />}
            {showRail && ownerId && <MatterRail key={ownerId} groups={railGroups} projects={matterProjects}
              tab={railTab} setTab={setRailTab} activeReport={activeReport?.id}
              reportTimes={reportTimes}
              reports={reports} reference={taskRefs[ownerId] ?? linkedMatter} onLeave={leaveDetail} expanded={railWide}
              decisions={decisionFeed.status === 'ready' ? decisionFeed.decisions ?? [] : []}
              onQuote={group => {
                setTraceSession(undefined);
                const docked = dockAssistantOnEntry();
                if (group.key.startsWith('task:')) quoteTask(group.tasks[0]);
                else if (!docked) quoteMatter(group.id);
                else {
                  updateTaskRef(ownerId);
                  setRailLink({owner:ownerId, key:group.key});
                  setFocusVersions(v => ({...v,[ownerId]:(v[ownerId] || 0) + 1}));
                }
                if (!docked) setRailOpen(false);
              }}
              onOpenReport={(id,group,version) => {
                setTraceSession(undefined);
                setReportLocation({owner:ownerId,id,itemId:group.id,title:matterLabel(group),version,modeToken:modeToken.current});
                if (!dockAssistantOnEntry()) setRailOpen(false);
              }}
              onEdit={group => { matterSubmit.current = undefined; setNewMatter(matterRecord(group, matterProjects)); }}
              onNew={() => { matterSubmit.current = undefined; setNewMatter(true); }}
              onOpenTask={openThreadEntry} onFile={openTaskEntry}
              onSettings={() => openSettings('model')} onExpand={() => setRailWide(v => !v)}
              onClose={() => setRailOpen(false)} />}
            {view && showingCapability && (
              <CapabilityDock
                key={view.session.id}
                items={panels}
                onClose={() => setCapSession(undefined)}
                onDraft={(text) => {
                  const id = view.session.id;
                  if (selectedRef.current !== id) return;
                  updateDraft(
                    id,
                    [draftValues.current[id] ?? view.session.draft ?? '', text].filter(Boolean).join('\n'),
                  );
                  setFocusVersions((f) => ({ ...f, [id]: (f[id] ?? 0) + 1 }));
                }}
              />
            )}
            {!boardPage && workbenchOpen && view && (
              <button
                className="pi-workbench-shade"
                aria-label="收起工作台抽屉"
                onClick={() => setWorkbenchOpen(false)}
              />
            )}
            {!boardPage && view && workbenchOpen && (
              <aside className="pi-right-panel" hidden={!workbenchOpen}>
                {docked && (
                  <div
                    className="pi-resizer"
                    role="separator"
                    aria-label="调整工作台宽度"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-valuenow={Math.round(ratio)}
                    aria-valuemin={30}
                    aria-valuemax={70}
                    title="拖动调整宽度，双击复原"
                    onPointerDown={(e) => {
                      if (e.button === 0) {
                        e.preventDefault();
                        e.currentTarget.setPointerCapture(e.pointerId);
                      }
                    }}
                    onPointerMove={(e) => {
                      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                      const area = e.currentTarget.closest('.pi-main-layout')!.getBoundingClientRect();
                      resizePanel(((area.right - e.clientX) * 100) / area.width);
                    }}
                    onLostPointerCapture={() => rememberAssistantWidth(ratio)}
                    onDoubleClick={() => {
                      resizePanel(49.5);
                      rememberAssistantWidth(49.5);
                    }}
                    onKeyDown={(e) => {
                      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
                      e.preventDefault();
                      const size = e.key === 'Home' ? 49.5 : ratio + (e.key === 'ArrowLeft' ? 3 : -3);
                      resizePanel(size);
                      rememberAssistantWidth(size);
                    }}
                  />
                )}
                {!assistantPage && (
                  <WorkspaceTabs
                    owner={view.session.id}
                    deck={deck}
                    active={activeTab.id}
                    sessions={snapshot.sessions}
                    views={views}
                    visit={visit}
                    close={closeWorkspaceTab}
                    pin={(id) =>
                      setDecks((existing) => ({
                        ...existing,
                        [view.session.id]: toggleFilePin(existing[view.session.id] ?? emptyDeck, id),
                      }))
                    }
                    move={(id, to) =>
                      setDecks((existing) => ({
                        ...existing,
                        [view.session.id]: reorderTab(existing[view.session.id] ?? emptyDeck, id, to),
                      }))
                    }
                  />
                )}
                {sideId ? (
                  <>
                    <div className="pi-side-heading">
                      <Icon name="chat" />
                      <strong>{viewingChild ? sideView.session.title : '侧边对话'}</strong>
                      <button
                        className="pi-icon-button"
                        aria-label={viewingChild ? '在主区域打开子任务' : '在主区域打开侧聊'}
                        title="在主区域打开"
                        onClick={() => select(sideId)}
                      >
                        <Icon name="forward" />
                      </button>
                      <button
                        className="pi-icon-button"
                        aria-label={viewingChild ? '关闭子任务' : '关闭侧聊'}
                        onClick={() => {
                          closeWorkspaceTab(activeTab.id);
                        }}
                      >
                        ×
                      </button>
                    </div>
                    {sideView && renderChat(sideView, true)}
                  </>
                ) : null}
                {assistantPage && legacyDesk && feed && (
                  <div className="pi-assistant-desk-slot" hidden={!!workbenchSessionId}>
                    <AssistantPanel
                      key={view.session.id}
                      onDraft={(text) => {
                        if (isTaskProgressEntry(text)) {
                          void openBoardEntry();
                          return;
                        }
                        setTraceSession(undefined);
                        appendDraft(view.session.id, text, view.session.draft);
                      }}
                      inspectThreadId={inspectThreadId}
                      onThreadChange={setDisplayedThread}
                      renderThread={(task) => {
                        const current = views[task.sessionId];
                        return current ? (
                          renderChat(current, true, task)
                        ) : (
                          <div className="pi-loading">正在打开任务对话…</div>
                        );
                      }}
                      feed={feed}
                      inspectVersion={assistantInspection.version}
                      inspectActivity={assistantInspection.activity}
                      canLocateReport={(task) => !!reportFor(task)}
                      onLocateReport={(task) => {
                        const message = reportFor(task);
                        if (!message) {
                          setError('这个任务还没有对应的汇报。');
                          return;
                        }
                        setMaximized(false);
                        if (window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
                        requestAnimationFrame(() => locate(message));
                      }}
                      onLocateFile={(task, file) => {
                        const found = Array.from(reports ?? []).find(([, cards]) =>
                          cards.some(
                            (card) =>
                              card.task.id === task.id &&
                              card.files.some((f) => fileKey(f) === fileKey(file)),
                          ),
                        );
                        if (!found) {
                          setError('这份资料暂时没有对应的汇报。');
                          return;
                        }
                        setMaximized(false);
                        if (window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
                        requestAnimationFrame(() => locate(found[0]));
                      }}
                      snapshot={snapshot}
                      act={act}
                      inspectTaskId={assistantInspectTaskId}
                      inspectFile={inspectedFile}
                      onClose={() => setWorkbenchOpen(false)}
                      onSelectSession={select}
                      onQuoteTask={quoteTask}
                      onManageModels={(target) => openSettings(target ?? 'model')}
                      onQuoteMatter={quoteMatter}
                      locateMatter={locateMatter}
                      onLocateDelivery={(id, version) => {
                        if (!snapshot.sessions.some((s) => s.id === id)) {
                          setError('未找到交付文件所在的会话。');
                          return;
                        }
                        select(id);
                        setWorkbenchOpen(false);
                        setFileLocation({ id, version });
                        void refreshView(id);
                      }}
                      projects={matterProjects}
                      onEditMatter={setNewMatter}
                      onNewMatter={() => {
                        matterSubmit.current = undefined;
                        setNewMatter(true);
                      }}
                    />
                  </div>
                )}
                {!sideId &&
                  (!assistantPage || workbenchSessionId || !legacyDesk) &&
                  (workbenchSessionId && !views[workbenchSessionId] ? (
                    <div className="pi-loading">正在载入工作台…</div>
                  ) : (
                    <Workbench
                      spot={
                        finder &&
                        fileSelection?.path &&
                        !fileSelection.messageId &&
                        fileSpot?.path === fileSelection.path &&
                        workbenchSessionId === selectedId
                          ? fileSpot
                          : undefined
                      }
                      key={JSON.stringify([
                        view.session.id,
                        selected?.workspace ?? view.session.workspace,
                        activeTab.id,
                      ])}
                      prefs={desktopPrefs(snapshot.settings)}
                      memory={readingMemory()}
                      tree={projectTree(workbenchSessionId ?? view.session.id)}
                      onMemoryChange={ordinaryOwner(selected) ? workspaceMemoryChanged : undefined}
                      navigate={(selection?: WorkbenchSelection, replace?: boolean) =>
                        visit(workTab(selection ? activeTab.sessionId : view.session.id, selection), replace)
                      }
                      sessions={snapshot.sessions}
                      onSelectSession={inspectSession}
                      view={workbenchSessionId ? views[workbenchSessionId] : view}
                      onClose={assistantPage ? () => visit(workTab(view.session.id)) : undefined}
                      selection={fileSelection}
                      onLocate={(id) => {
                        if (workbenchSessionId && workbenchSessionId !== selectedId) {
                          select(workbenchSessionId);
                          requestAnimationFrame(() => requestAnimationFrame(() => locate(id)));
                        } else {
                          setMaximized(false);
                          requestAnimationFrame(() => locate(id));
                        }
                      }}
                    />
                  ))}
              </aside>
            )}
          </div>
          )}
        </main>
        {newMatter && personalMode && view && view.session.kind === 'assistant' && (
          <NewMatter
            project={view.session.delegationRoot}
            record={editingMatter}
            projects={matterProjects}
            onClose={() => setNewMatter(false)}
            submit={async (form) => {
              if (editingMatter) {
                const { title, goal, files, projects } = form;
                const patch = {
                  ...(title !== editingMatter.title && { title }),
                  ...(goal !== editingMatter.goal && { goal }),
                  ...(JSON.stringify(projects) !== JSON.stringify(editingMatter.projects) && { projects }),
                  ...(files.length > 0 && { files }),
                };
                if (Object.keys(patch).length) {
                  await bridge.act({
                    type: 'updateMatter',
                    id: view.session.id,
                    matterId: editingMatter.id,
                    patch,
                  });
                  await refresh();
                }
                return;
              }
              const key = JSON.stringify([view.session.id, form]);
              if (matterSubmit.current?.key !== key)
                matterSubmit.current = { key, requestId: crypto.randomUUID() };
              const result = await bridge.act({
                type: 'createMatter',
                personalChat: true,
                id: view.session.id,
                ...form,
                requestId: matterSubmit.current.requestId,
              });
              matterSubmit.current = undefined;
              await refresh();
              if (selectedRef.current !== view.session.id) return;
              // The standalone board owns its own navigation.
              if (personalPageRef.current === 'board') return;
              // Creating or editing in the side rail must not replace the conversation.
              if (result.id && showRail) {
                if (!form.dispatch) quoteMatter(result.id);
              } else if (result.id) void openBoardEntry({ itemId: result.id });
              if (form.dispatch && window.matchMedia('(max-width: 950px)').matches) setWorkbenchOpen(false);
              setMaximized(false);
            }}
          />
        )}
        {adopting && view && (
          <AdoptDialog
            key={view.session.id}
            view={view}
            scheduled={!!selectedSchedule}
            onCancel={() => setAdopting(false)}
            submit={async (goal) => {
              await bridge.act({ type: 'adopt', id: view.session.id, goal });
              setAdopting(false);
              await refresh();
              // The session now belongs to the assistant, so the shell moves to Personal.
              await openBoardEntry();
            }}
          />
        )}
        {scheduleDirectory && (
          <ScheduleDirectory
            snapshot={snapshot}
            onClose={() => setScheduleDirectory(false)}
            onOpen={(id) => {
              setScheduleDirectory(false);
              setScheduleId(id);
            }}
            onNew={() => {
              setScheduleDirectory(false);
              void create();
            }}
          />
        )}
        {scheduleSession && (
          <ChatSchedule
            session={scheduleSession}
            schedules={snapshot.chatSchedules ?? []}
            act={act}
            onClose={() => setScheduleId(undefined)}
          />
        )}
        {resetOpen && (
          <ResetAssistantDialog
            snapshot={snapshot}
            onClose={() => setResetOpen(false)}
            onReset={resetAssistant}
          />
        )}
        {rewind && (
          <RewindDialog
            session={rewind.session}
            message={rewind.message}
            onClose={() => setRewind(undefined)}
            onApply={async () => {
              const result = await act({
                type: 'rewind',
                id: rewind.session.id,
                messageId: rewind.message.id,
              });
              if (result.id) {
                select(result.id);
                void refreshView(result.id);
              }
            }}
          />
        )}
        {rename && (
          <RenameDialog
            session={rename}
            onClose={() => setRename(undefined)}
            onSave={async (title) => {
              await act({ type: 'update', id: rename.id, patch: { title } });
            }}
          />
        )}
      </div>
    </BrowserLinkContext.Provider>
  );
}
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
