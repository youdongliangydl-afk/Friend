import { usePersonalVoice,VoiceBar } from './PersonalVoice';
import type { OverlayDraft, CompanionWindowReference } from '../companion-window-contract';
import { OverlayReference } from './OverlayReference';
import { attachmentProject, mergeDraftPaths } from './mention-options';
import { FriendMark } from './FriendMark';
import { restoreBrandPreferences } from './brand-storage';
import { CapabilityDock } from './CapabilityDock';
import { ModePicker, ModeActions } from './ModePicker';
import { TraceView, ChatTabs } from './TraceView';
import {
  draftDelivery,
  fileVersionLabel,
  resolveDraftDelivery,
  taskFileVersions,
  reportCards,
  groupTasksByMatter,
  matterLabel,
  type MatterGroup,
  type TaskFile,
} from './assistant-desk';
import { personalDeliveryFile } from './personal-delivery-report';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { desktopPrefs } from '../preferences';
import { isQuote, quoteMessage, replaceTextQuote, withVisualQuote } from '../message-quote';
import type { ResolvedVisualReference } from '../answer-visual-contract';
import type { CompanionProps, CompanionRef, Goal, MaterialSelection, Preparation } from '../companion-contract';
import type { MessageQuote } from '../shared';
import { matchShortcut, shortcutLabel, type ShortcutId } from '../shortcuts';
import { applyAppearance } from './Appearance';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Action, MatterRecord, Message, Mode, Session, Snapshot, Task, View } from '../shared';
import { type Act, type ConversationReading, Conversation, isBusy, nameOf } from './Conversation';
import type { TreeState } from './ProjectTree';
import './handoff-review.css';
import './handoff-receipt.css';
import { HandoffReceipt, HandoffScope } from './HandoffReceipt';
import { handoffId, handoffTimeline, mainIndex } from './handoff-projection';
import { HandoffDialog } from './HandoffDialog';
import { ProjectDialog } from './ProjectDialog';
import { conversationLink, type ConversationRef } from '../conversation-reference';
import { pruneConversationDrafts } from './conversation-draft';
import { Composer } from './Composer';
import { useCodeDraft } from './code-references';
import { checkPageAreas, type DraftArea, type PageAreaReference } from './page-area-reference';
import { verificationAnchor } from '../work-resume';
import { stoppedChat } from './stopped-chat';
import { WaitResults } from './WaitResults';
import { isWaitOwner, waitSummaryScope } from './work-wait';
import { DraftBuffer, draftScope, draftToken, pendingDraft, type DraftNotice } from './draft-buffer';
import { BrowserLinkContext } from './FilePreview';
import { clearAssistantDesk } from './AssistantPanel';
import { WorkspaceSidebar, manualUnreadMark } from './WorkspaceSidebar';
import ChatSchedule from './ChatSchedule';
import { ScheduleDirectory } from './ScheduleDirectory';
import { TerminalPanel } from './Terminal';
import { WorkTerminals } from './WorkTerminals';
import {
  pruneTerminalLayouts, setTerminalLayout, terminalLayout, terminalOwnerKey, type TerminalLayout,
  type TerminalLayouts, type TerminalOwner, type TerminalVisibility,
} from './work-terminal-layout';
import { ShowInteractiveTerminal } from './TerminalTasksOverview';
import { SettingsPanel, type SettingsTarget } from './SettingsPanel';
import { assistantToolOwner } from './assistant-tool-owner';
import { GlobalSearch, type PaletteAction, type SearchTab } from './GlobalSearch';
import { projectSessionAvailable, WorkVisits, type WorkFile } from './work-search';
import { pruneWidgetStates } from './WidgetFrame';
import { pruneTrials } from './GeneratedUI';
import { pruneTurnMarks } from './turn-preview';
import { QuotaInbox } from './QuotaStatus';
import { ConversationFinder } from './ConversationFinder';
import { revealFilteredStep } from './reveal-search';
import type { FileSpot } from './ProjectMatches';
import { AppearancePreview } from './AppearancePreview';
import { themePatch, type FeaturedTheme } from './appearance-palettes';
import { FirstConnection, hasSavedConnection, needsFirstConnection } from './FirstConnection';
import { QuitWaiting } from './QuitWaiting';
import { Workbench, type WorkbenchSelection, type ReadingState } from './Workbench';
import { OpenWorkPlan, WorkPlanDecision } from './WorkPlanDocument';
import { WorkspaceTabs } from './WorkspaceTabs';
import { contentForWork, coverWorkChat, workRoute } from './work-content';
import { isAppliedFileChange } from './workbench-diff-model';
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
import { usePersonalDecisionFeed } from './personal-decision-feed';
import type { PersonalDecision } from '../personal-board-contract';
import { canDraftAnswer, matchingQuestion, pendingChoice, replyReference, usePersonalReply } from './personal-reply';
import { fileCitation, fileReferenceLabel, publishedTimes } from './personal-editions';
import { ChoiceReminder, PersonalReplyPrompt } from './PersonalReplyPrompt';
import { PersonalFollowups } from './PersonalContinuity';
import type { PersonalContinuityRequest } from '../personal-continuity-contract';
import type { WatchTarget } from '../companion-contract';
import { anchoredOnce, onceMessageId, watchCards, watchDraft, watchRequest, withWatchCards,
  type WatchEdit } from './personal-watch';
import { WatchConversation, WatchRevision } from './WatchResult';
import './personal-watch.css';
import './personal-invitation.css';
import './personal-matter-pause.css';
import './personal-roster-draft.css';
import './preparation-change.css';
import { PersonalInvitationCard, PersonalInvitationChanges } from './PersonalInvitation';
import { PersonalRosterOnceCard } from './PersonalRosterOnceCard';
import { PersonalReplyWatch } from './PersonalReplyWatch';
import { PersonalMatterPauseButton, PersonalMatterPauseCards } from './PersonalMatterPause';
import { isReplyWatchDelegation } from '../companion-reply-intent';
import { meetingSupplement } from './personal-meeting-draft';
import { watchSupplement } from './personal-watch';
import { WatchAuthor } from './PersonalWatch';
import { reportFileEntry } from './delivery-reader';
import { SideChatHistory } from './SideChatHistory';
import { isSideChat } from '../side-chat';
import { SessionRolePicker } from './SessionRolePicker';
import { WorkDetails } from './WorkDetails';
import { canOpenWorkRepository } from '../work-repository-guard';
import { StudioHome, PanelIcon } from './StudioHome';
import { WorkCreation, NewProjectDialog, type Creation } from './WorkCreation';
import { StartProjectPicker, WorkProjectLabel } from './WorkProjectLabel';
import { newChatWorkspace } from './sidebar-row';
import { NavigationGlyph } from './SidebarChrome';
import { ProductModeSwitch } from './ProductModeSwitch';
import { BotsEntry, botsEntryKey, restoreBotsEntry } from './BotsEntry';
import { BotsWorkspace } from './BotsWorkspace';
import {
  enterableWorkSessions,
  isTaskProgressEntry,
  parseSavedProductMode,
  productModeKey,
  resolveInitialMode,
  resolveWorkSession,
  scopeProductSnapshot as scopeSnapshot,
  scopeWorkView,
  selectionAllowed,
  type ProductMode,
} from './product-workspace-mode';
import './app.css';
import './app-chat.css';
import './ordinary-shell.css';
import './assistant-shell.css';
import '../../renderer/markdown-code.css';
import './friend-brand.css';
import { OutgoingContext, CompanionOutgoing } from './CompanionOutgoing';
import { RecoveredQuestionContext } from './RecoveredQuestion';
import { outgoingCards } from './outgoing-drafts';
import { useWorkPdf } from './PdfReader';
import { DeliveryReader, DeliveryBodies, PersonalReportFiles, type DeliveryReaderHandle } from './DeliveryReader';
import './delivery-reader.css';
import { MatterRail } from './MatterRail';
import { CompanionAbout } from './CompanionAbout';
import { CompanionMaterials } from './CompanionMaterials';
import { PersonalAccessRequest, PersonalFeeRequest } from './PersonalConsent';
import { mainGoalRequest, type GoalRequest } from './goal-proposal';
import { CompanionChat, CompanionPrepared } from './CompanionPages';
import { CompanionWelcome, companionWelcomeStep, FirstDeliveryOffer } from './CompanionSettings';
import { firstConfirmedDelivery } from './first-delivery';
import { CompanionSearch, CompanionTimelineCard, CompanionUnavailable } from './CompanionShell';
import {
  companionChatEntries, companionEntryText, companionReference, mergeCompanionEntries, parseCompanionReference,
  personalPages, resolveCompanionReference, useCompanion, type PersonalDestination, type PersonalSearchRecord,
} from './useCompanion';
import { useWorkCall } from './useWorkCall';
import { workVoiceSession } from '../work-voice-policy';
import { WorkSpeech } from './WorkSpeech';
import { FreefallControls, FreefallMessageSlot, FreefallSessionDock, freefallMessage } from './FreefallControls';
import { PersonalStatusStrip } from './PersonalStatusStrip';
import { supplyPairs } from '../personal-supply';
import { usePersonalSupply } from './useMatterSupply';
import { matterBackground, personalMatterGroups, reviewGrant } from './personal-matter-view';
import {
  draftKey, draftMatter, editableMatter, historicalMatter, indexMatters, matterReferenceIssue,
  pauseMatchesDraft, personalSendContext, type MatterLocation,
} from './personal-navigation';
import { AssistantWorkProject, useAssistantWork } from './AssistantWorkProject';
import { NewMatter } from './NewMatter';
import { PersonalProjectAccess } from './PersonalProjectAccess';
import './personal-rail.css';
import './personal-air.css';
import './personal-evolution.css';
import './personal-receipts.css';
import './companion-shell.css';
import './companion-pages.css';
import { confirmationCount, usePreparationGallery } from './preparation-gallery';
import './preparation-gallery.css';
import { PersonalFileHistory } from './PersonalFileHistory';
import { PreferenceReceipt } from './PreferenceReceipt';
import { matterTimeline, PersonalMatterStatus } from './PersonalMatterStatus';
import { outgoingItems } from './outgoing-drafts';
import './personal-matters.css';
import './companion-outgoing.css';
import './freefall.css';
import './freefall-review.css';
import { WorkTools, WorkOutput } from './WorkTools';
import { WorkPagePreview } from './WorkPagePreview';
import { WorkIssuePanel } from './WorkIssuePanel';
import { SkillLibrary } from './SkillLibrary';
import { WorkDraftCard } from './WorkSkillPreview';
import { workPreview, workSkillSession } from '../work-skill';
import { htmlChanges, htmlPath, ordinaryWorkDisplay, workProject } from './work-preview-model';
import { safeReadTargetPath } from '../shared';
import './work-studio.css';
import './work-polish.css';
import './work-focus.css';
import './work-layout.css';
import { WorkspaceReading } from './workspace-reading';
import './desktop-home.css';
import './navigation.css';
import './work-desk.css';
import './work-quote-card.css';
import './quote-watch.css';

const bridge = window.friendPi;
const botsAvailable = !!bridge?.bots && !!bridge?.botsChanged;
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
  TASK_REF_CACHE = 'friend-pi-task-refs',
  COMPANION_REF_CACHE = 'friend-pi-companion-refs';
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
function AdoptDialog({
  view,
  scheduled,
  submit,
  onCancel,
}: {
  view: View;
  scheduled: boolean;
  submit: (goal: string, permissions: import('../adoption').HandoffPermission[]) => Promise<void>;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [permissions, setPermissions] = useState<import('../adoption').HandoffPermission[]>([]);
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
            await submit(goal.trim(), permissions);
          } catch (error) {
            setFailure(messageError(error));
            setSending(false);
          }
        }}
      >
        <h2>交给助理跟进</h2>
        <div className="pi-ho-project"><Icon name="folder" size={16}/>
          {view.session.temporary ? '临时工作区' : nameOf(view.session.workspace)}
          <span aria-hidden="true">›</span><strong>{view.session.title}</strong>
        </div>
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
        <HandoffScope value={permissions} onChange={setPermissions} busy={sending}/>
        <p>确认后进入个人助理主对话，原会话留在当前项目。</p>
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
            {permissions.length ? '开始跟进' : '开始只读跟进'}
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
  const [trialTheme, setTrialTheme] = useState<FeaturedTheme>();
  const [rawSnapshot, setSnapshot] = useState<Snapshot>();
  const savedMode = useRef(parseSavedProductMode(savedRecord(productModeKey, null)));
  const [mode, setMode] = useState<ProductMode>(savedMode.current.mode ?? 'work');
  const [botsOpen, setBotsOpen] = useState(false);
  const botsOpenRef = useRef(false);
  const [botsCollapsed, setBotsCollapsed] = useState(false);
  const toggleBotsSidebar = useCallback(() => setBotsCollapsed(previous => !previous), []);
  const assistantWork = useAssistantWork(mode === 'work' ? rawSnapshot : undefined);
  const closeAssistantWork = assistantWork.close;
  const assistantWorkTargetRef = useRef(assistantWork.target);
  assistantWorkTargetRef.current = assistantWork.target;
  const inAssistantProject = mode === 'work' && !!assistantWork.target;
  const inAssistantProjectRef = useRef(inAssistantProject);
  inAssistantProjectRef.current = inAssistantProject;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const lastWorkSession = useRef<string | undefined>(savedMode.current.workSession);
  const modeToken = useRef(0);
  const selectionSequence = useRef(0);
  const [creating, setCreating] = useState(false);
  const creationOpen = useRef(false);
  const [creation, setCreation] = useState<Creation>({text:'',paths:[]});
  const [projectModal, setProjectModal] = useState(false);
  const leaveCreation = useCallback(() => { creationOpen.current = false; setCreating(false); }, []);
  const assistantEntry = useRef<Promise<string | undefined> | undefined>(undefined);
  const [assistantEntryFailed, setAssistantEntryFailed] = useState(false);
  // Before the assistant exists we cannot use a normal session-bound DraftBuffer.
  // Never assign this text to the previously selected Work conversation.
  const entryDraft = useRef<{owner?: string; text: string} | undefined>(undefined);
  const entryEditor = useRef<HTMLTextAreaElement>(null);
  const workScope = useMemo(() => scopeSnapshot(rawSnapshot, 'work'), [rawSnapshot]);
  const personalScope = useMemo(() => scopeSnapshot(rawSnapshot, 'personal'), [rawSnapshot]);
  const workIds = useMemo(
    () => new Set((workScope?.sessions ?? []).map((session) => session.id)),
    [workScope],
  );
  const snapshot = mode === 'work' ? workScope : personalScope;
  const rawSnapshotRef = useRef(rawSnapshot);
  rawSnapshotRef.current = rawSnapshot;
  // A fresh profile has no saved desktop keys. Snapshot readiness must also
  // trigger the first palette application and system-theme subscription.
  useLayoutEffect(() => {
    if (!snapshot) return;
    const prefs = desktopPrefs(snapshot.settings);
    if (trialTheme) Object.assign(prefs, themePatch(trialTheme));
    const sync = () => applyAppearance(prefs);
    sync();
    if (prefs.theme !== 'system') return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [!!snapshot, snapshot?.settings.desktop, trialTheme]);
  const [selectedId, setSelectedId] = useState<string | undefined>(savedSelection);
  const [capSession, setCapSession] = useState<string>();
  const [traceSession, setTraceSession] = useState<{id: string; messageId?: string}>();
  const [views, setViews] = useState<Record<string, View>>({});
  const [workPdf, openWorkPdf] = useWorkPdf(!botsOpen && mode === 'work' ? selectedId : undefined,
    selectedId ? views[selectedId]?.session.workspace : undefined);
  // A cached conversation is enough to start reading chat history. Waits require a current lookup.
  const [waitOwner, setWaitOwner] = useState<string>();
  const [skillsOpen, setSkillsOpen] = useState(false);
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
  // A host change notification can arrive before connect resolves. Keep the
  // submitted form mounted until a current snapshot confirms its saved model.
  const [connectionRequested, setConnectionOpen] = useState<boolean | 'saving'>(false);
  const connectionOpen = !!connectionRequested && !!snapshot &&
    (connectionRequested === 'saving' || needsFirstConnection(snapshot.settings));
  const connectionRead = useRef<((settings?: Snapshot['settings']) => void) | undefined>(undefined);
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
  const [legacyTerminalState, setLegacyTerminalState] = useState<TerminalVisibility>('closed');
  const [terminalLayouts, setTerminalLayouts] = useState<TerminalLayouts>(() => new Map());
  const terminalLayoutsRef = useRef(terminalLayouts);
  terminalLayoutsRef.current = terminalLayouts;
  const [terminalFocus, setTerminalFocus] = useState<{ key: string }>();
  const terminalCandidate = mode === 'work' && !creating && !inAssistantProject
    ? workScope?.sessions.find(s => s.id === selectedId) : undefined;
  const terminalOwner = ordinaryWorkDisplay(terminalCandidate) ? terminalCandidate : undefined;
  const workTerminal = terminalLayout(terminalLayouts, terminalOwner);
  const terminalState = terminalOwner ? workTerminal.visibility : legacyTerminalState;
  const terminalBottom = workTerminal.placement === 'bottom';
  const [studioLanding, setStudioLanding] = useState(false);
  const terminalOpen = terminalState === 'open' && (!terminalOwner || !terminalBottom);
  const bottomOpen = !!terminalOwner && terminalState === 'open' && terminalBottom;
  useLayoutEffect(() => {
    if (workScope) setTerminalLayouts(previous => pruneTerminalLayouts(previous, workScope.sessions.filter(ordinaryWorkDisplay)));
  }, [workScope]);
  function changeWorkTerminal(owner: TerminalOwner, change: Partial<Omit<TerminalLayout, 'launch'>>) {
    setTerminalLayouts(previous => setTerminalLayout(previous, owner, change));
  }
  function setTerminalState(visibility: TerminalVisibility) {
    if (terminalOwner) changeWorkTerminal(terminalOwner, { visibility });
    else setLegacyTerminalState(visibility);
  }
  function landing() {
    if (!terminalBottom && terminalState==='open') setTerminalState('hidden');
    setStudioLanding(true); setWorkbenchOpen(true);
  }
  function dockTerminal(bottom: boolean, owner = terminalOwner) {
    if (!owner) return;
    changeWorkTerminal(owner, { placement: bottom ? 'bottom' : 'right', visibility: 'open' });
    setTerminalFocus({ key: terminalOwnerKey(owner) });
    if (!bottom) { setStudioLanding(false); setWorkbenchOpen(true); }
    else {
      setMaximized(false);
      if (owner.id === selectedId && !deck.tabs.length && !studioLanding) setWorkbenchOpen(false);
    }
  }
  const [terminalSlot, setTerminalSlot] = useState<HTMLDivElement | null>(null);
  function toggleTerminal() {
    setLegacyTerminalState(state => (state === 'open' ? 'hidden' : 'open'));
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
  const companion = useCompanion(prefs.assistantEnabled ? ownerId : undefined);
  const gallery = usePreparationGallery(companion.view, companion.run, personalScope?.continuity);
  const [personalPage, setPersonalPage] = useState<PersonalDestination>('chat');
  const [historyOwner, setHistoryOwner] = useState<string>();
  const [personalSearchOpen, setPersonalSearchOpen] = useState(false);
  const [companionFocus, setCompanionFocus] = useState<{ owner: string; id: string }>();
  const [creatingGoalFor, setCreatingGoalFor] = useState<string>();
  const [goalRequest, setGoalRequest] = useState<GoalRequest>();
  const watchAsk = companion.view?.pendingWatch;
  const dismissWatchAsk = () => {
    if (watchAsk) void companion.run({ op: 'dismissWatchProposal', anchor: watchAsk.anchor }).catch(() => {});
  };
  const [watchEdit, setWatchEdit] = useState<WatchEdit>();
  const [onceTargets, setOnceTargets] = useState<WatchTarget[]>();
  const watchRows = useMemo(() => watchCards(companion.view, personalScope?.continuity, watchAsk),
    [companion.view, personalScope?.continuity, watchAsk]);
  const [pendingAlert, setPendingAlert] = useState<{ owner: string; id: string }>();
  const [incomingOverlay, setIncomingOverlay] = useState<OverlayDraft>();
  const [overlayRef, setOverlayRef] = useState<{owner:string; reference:CompanionWindowReference}>();

  const [pendingPersonalFile, setPendingPersonalFile] = useState<{ owner: string; task: string; file: TaskFile; report?: string }>();
  const modelTurn = useRef<{
    owner: string; profile: string; identity: string; revision: number; requestId: string;
  } | undefined>(undefined);
  const [modelGrantNotice, setModelGrantNotice] = useState<{ owner: string; profile?: string }>();
  const [materialsFor, setMaterialsFor] = useState<string>();
  const [selectedMaterials, setSelectedMaterials] = useState<MaterialSelection>();
  const materialsLive = useRef<MaterialSelection | undefined>(undefined);
  const materials = selectedMaterials?.owner === ownerId ? selectedMaterials : undefined;
  function chooseMaterials(selection?: MaterialSelection) {
    const old = materialsLive.current;
    materialsLive.current = selection;
    setSelectedMaterials(selection);
    if (old && old.owner === ownerId && old.token !== selection?.token)
      void companion.run({op:'materialClear',token:old.token}).catch(() => {});
  }
  const [editingPreferenceFor, setEditingPreferenceFor] = useState<string>();
  const [companionRefs, setCompanionRefs] = useState<Record<string, unknown>>(() => savedRecord(COMPANION_REF_CACHE, {}));
  const companionRefsLive = useRef(companionRefs);
  const companionDraftRef = ownerId ? parseCompanionReference(companionRefs[ownerId]) : undefined;
  const companionDraftItem = resolveCompanionReference(companion.view, companionDraftRef);
  // The goal can have a new result before the creator sees the confirmation.
  // Only advance an empty draft. An existing draft stays pinned to the version the user saw.
  useEffect(() => {
    if (!ownerId || companionDraftRef?.kind !== 'goal' || !companionDraftItem || 'sessionId' in companionDraftItem ||
      companionDraftRef.version>=companionDraftItem.version || draftValues.current[ownerId]?.trim() ||
      attachments[ownerId]?.length || quotesLive.current[ownerId] || creatingGoalFor===ownerId) return;
    const selected = parseCompanionReference(companionRefsLive.current[ownerId]);
    if (selected?.kind==='goal' && selected.id===companionDraftItem.id && selected.version===companionDraftRef.version)
      updateCompanionRef(ownerId,companionReference(companionDraftItem));
  },[ownerId, companionDraftItem, companionDraftRef?.version, creatingGoalFor]);
  const welcomeStep = companion.view && companionWelcomeStep(companion.view.prefs);
  const companionEntries = useMemo(() => companionChatEntries(companion.view), [companion.view]);
  const companionEntriesById = useMemo(() => new Map(companionEntries.map(entry => [entry.id, entry])), [companionEntries]);
  const personalReading = useRef<ConversationReading | undefined>(undefined);
  const [workReading] = useState(() => new WorkspaceReading());
  useEffect(() => { if (workScope) workReading.retain(workIds); }, [workReading, workScope, workIds]);
  const deliveryReader = useRef<DeliveryReaderHandle>(null);
  const railGroups = useMemo(() => mode === 'personal' && snapshot && ownerId
    ? personalMatterGroups(groupTasksByMatter(snapshot.tasks, snapshot.matters)) : [],
    [mode, snapshot, ownerId]);
  const matterIndex = useMemo(() => indexMatters(railGroups), [railGroups]);
  const decisionFeed = usePersonalDecisionFeed(prefs.assistantEnabled ? ownerId : undefined, !botsOpen && mode === 'personal');
  const replying = usePersonalReply(ownerId);
  const [followupId, setFollowupId] = useState<string>();
  const [railOpen,setRailOpen] = useState(false);
  const [railWide,setRailWide] = useState(false);
  const [railTab,setRailTab] = useState<'matters' | 'files' | 'history'>('matters');
  // Looking at an old message must never retarget what the person is writing.
  const [browse, setBrowse] = useState<MatterLocation>();
  const [projectAccessOwner, setProjectAccessOwner] = useState<string>();
  const [editing, setEditing] = useState<MatterLocation & { record: MatterRecord }>();
  const browseKey = browse && browse.owner === ownerId ? browse.key : undefined;
  const setBrowseKey = useCallback((key?: string) => {
    setBrowse(key && ownerId ? { owner: ownerId, key } : undefined);
  }, [ownerId]);
  const workMain = useRef<HTMLElement>(null);
  const [narrowWork, setNarrowWork] = useState(() => coverWorkChat(window.innerWidth));
  useLayoutEffect(() => {
    // The user can widen the sidebar without resizing the window. Measure the
    // conversation plus dock, never the dock itself, to avoid a resize loop.
    const main = workMain.current;
    const resize = () => setNarrowWork(coverWorkChat(window.innerWidth, main?.clientWidth));
    const observer = new ResizeObserver(resize);
    if (main) observer.observe(main);
    window.addEventListener('resize', resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [!!snapshot, connectionOpen, inAssistantProject, mode, botsOpen]);
  useEffect(() => {
    const personal = window.matchMedia('(max-width: 950px)');
    const onRailResize = () => { if (personal.matches) setRailOpen(false); };
    personal.addEventListener('change', onRailResize);
    return () => personal.removeEventListener('change', onRailResize);
  }, []);
  const [assistantNavOverride, setAssistantNav] = useState<boolean>();
  const assistantNav = assistantNavOverride ?? !prefs.collapseOnAssistant;
  useLayoutEffect(() => setAssistantNav(undefined), [prefs.collapseOnAssistant]);
  function keyHint(id: ShortcutId) {
    const binding = shortcutLabel(id, prefs);
    return binding ? ' · ' + binding : '';
  }
  const [maximized, setMaximized] = useState(false);
  const [areaRequest, requestArea] = useState<DraftArea>();
  const [checkRequest, requestCheck] = useState<{ sessionId: string; workspace: string; id: string }>();
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  useLayoutEffect(() => {
    // Closing the right pane is a deliberate hide. Switching owners restores their layout.
    if (terminalOwner && workTerminal.placement === 'right' && workTerminal.visibility === 'open' && !workbenchOpen)
      changeWorkTerminal(terminalOwner, { visibility: 'hidden' });
  }, [terminalOwner?.id, terminalOwner?.workspace, workTerminal.placement, workTerminal.visibility, workbenchOpen]);
  useEffect(() => {
    if (workbenchOpen) setCapSession(undefined);
  }, [workbenchOpen]);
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
      await navigator.clipboard.writeText(kind === 'id' ? conversationLink(session.id) : session.workspace);
      setSessionNotice(kind === 'id' ? '已复制会话链接' : '已复制工作目录');
    } catch {
      setSessionNotice(kind === 'export' ? '导出失败，请重试。' : '复制失败，请重试。');
    }
  }
  const [decks, setDecks] = useState<Record<string, Deck>>({});
  const [workspaceWidths, setWorkspaceWidths] = useState<Record<string, number>>({});
  const reading = useRef(new Map<string, ReadingState>());
  const [, signalContent] = useState(0);
  const onPanelContent = useCallback(() => signalContent(epoch => epoch + 1), []);
  const trees = useRef(new Map<string, TreeState>());
  function projectTree(id: string) {
    const key =
      selectedId && ordinaryOwner(snapshot?.sessions.find((session) => session.id === selectedId))
        ? workspaceKey(selectedId, id)
        : id;
    let state = trees.current.get(key);
    if (!state) {
      state = { visible: true, folders: new Set() };
      if (trees.current.size >= 80) trees.current.delete(trees.current.keys().next().value!);
      trees.current.set(key, state);
    }
    return state;
  }
  // A streaming delta changes the snapshot every few milliseconds. Only persist
  // when workspace state or session ownership changes, never on every token.
  const cacheSessions = useRef(workScope?.sessions);
  cacheSessions.current = workScope?.sessions;
  const restoreEnabled = desktopPrefs(snapshot?.settings).restoreWorkbench;
  const cacheMembership = workScope?.sessions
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
  const selected = creating || inAssistantProject || (mode === 'personal' && selectedId !== ownerId)
    ? undefined : snapshot?.sessions.find((session) => session.id === selectedId);
  const ordinaryDeck = mode === 'work' && selected && ordinaryWorkDisplay(selected) && !inAssistantProject;
  const codeDraft = useCodeDraft(ordinaryDeck ? selected : undefined, workScope?.sessions);
  const activeTab = ordinaryDeck
    ? workRoute(deck, selected.id, !!scopeWorkView(views[selected.id])?.messages.some(isAppliedFileChange))
    : currentTab(deck, selectedId ?? '');
  // A tab never surfaces a session the current mode does not show.
  const tabVisible = !inAssistantProject && (mode === 'work' ? workIds.has(activeTab.sessionId)
    : activeTab.sessionId === ownerId && activeTab.type === 'work' && activeTab.selection?.tab === 'browser');
  const sideId = activeTab.type !== 'work' && tabVisible ? activeTab.sessionId : undefined;
  const fileSelection = activeTab.selection;
  const workbenchSessionId =
    activeTab.type === 'work' && fileSelection && tabVisible ? activeTab.sessionId : undefined;
  const pageTab = ordinaryDeck && workbenchOpen && !terminalOpen && !studioLanding &&
    workbenchSessionId === selectedId && fileSelection?.tab === 'render' ? activeTab.id : undefined;
  const pageTarget = useRef({ pageTab, items: codeDraft?.items });
  pageTarget.current = { pageTab, items: codeDraft?.items };
  const planOwner = mode === 'work' && fileSelection?.tab === 'plan' && workbenchSessionId
    ? snapshot?.sessions.find(session => session.id === workbenchSessionId) : undefined;
  const secondarySession = sideId;
  const [workVisits] = useState(() => new WorkVisits());
  const pendingProjectVisit = useRef<string | undefined>(undefined);
  const [searchFile, setSearchFile] = useState<WorkFile>();
  useLayoutEffect(() => {
    if (botsOpenRef.current || mode !== 'work' || !selected) return;
    if (pendingProjectVisit.current === selected.id) {
      pendingProjectVisit.current = undefined;
      workVisits.rememberProject(selected);
    }
    if (selected.archived) return;
    workVisits.remember('chat:' + selected.id);
    // A create can return its ID before the snapshot includes it. Record the
    // committed, Work-visible selection, never a pending ID or a background update.
    if (lastWorkSession.current !== selected.id) {
      lastWorkSession.current = selected.id;
      persistMode();
    }
  }, [mode, selected?.id, selected?.archived, workVisits, botsOpen]);
  const visitedPath = ordinaryDeck && workbenchOpen && !terminalOpen && workbenchSessionId === selected?.id &&
    fileSelection?.tab === 'files' && !fileSelection.messageId ? fileSelection.path : undefined;
  useLayoutEffect(() => {
    if (visitedPath && selected) {
      workVisits.rememberFile({ id: selected.id, workspace: selected.workspace, path: visitedPath });
    }
  }, [selected?.id, selected?.workspace, visitedPath, workVisits]);
  useLayoutEffect(() => {
    if (!searchFile) return;
    setSearchFile(undefined);
    if (ordinaryDeck && selected.id === searchFile.id && selected.workspace === searchFile.workspace) {
      visit(workTab(searchFile.id, { tab: 'files', path: searchFile.path }));
    } else setSessionNotice('文件所在的会话或目录已经变化，请重新搜索。');
  }, [searchFile]);

  function visit(tab: WorkspaceTab, replace = false) {
    if (!selectedId || botsOpenRef.current || inAssistantProjectRef.current) return;
    if (modeRef.current === 'personal' &&
      (tab.sessionId !== rawSnapshotRef.current?.assistantId || tab.type !== 'work' || tab.selection?.tab !== 'browser')) return;
    setStudioLanding(false);
    if (modeRef.current === 'work' && terminalOpen && ordinaryDeck) setTerminalState('hidden');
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
    if (ordinaryDeck && activeTab.id === id && deck.tabs.length <= 1 && !terminalOpen)
      visit(workTab(selectedId, { tab: 'files' }));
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
  const currentAttachments = useRef(attachments);
  currentAttachments.current = attachments;
  const [verifiedCaptures, setVerifiedCaptures] = useState<Record<string, string[]>>({});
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
    ownerId ? taskRefs[ownerId] : undefined, !!ownerId && !!drafts[ownerId]?.trim(), !!ownerId && !!quotes[ownerId], railGroups);
  const [textJump, setTextJump] = useState<{ owner: string; id: string; textOnly: true }>();
  const [reportLocation, setReportLocation] = useState<{
    owner: string; id: string; modeToken: number; itemId: string; key: string; title: string; version?: number;
  }>();
  useLayoutEffect(() => {
    personalReading.current = undefined;
    setMaterialsFor(undefined);
    setWatchEdit(undefined);
    setOnceTargets(undefined);
    if (ownerId) setPersonalPage('chat');
    setRailOpen(false);
    setTextJump(undefined);
    setFollowupId(undefined);
    setBrowse(undefined);
    setEditing(undefined);
    setProjectAccessOwner(undefined);
    setReportLocation(undefined);
    setRailTab('matters');
    setPalette(undefined);
    setSessionNotice('');
  }, [ownerId]);
  const [adopting, setAdopting] = useState(false);
  const [scheduleId, setScheduleId] = useState<string>();
  const [scheduleDirectory, setScheduleDirectory] = useState(false);
  const preferenceConflict = !!ownerId && editingPreferenceFor === ownerId &&
    !!(replying.active || taskRefs[ownerId] || companionDraftRef || quotes[ownerId] || attachments[ownerId]?.length || materials);
  useEffect(() => {
    if (!preferenceConflict) setEditingPreferenceFor(undefined);
  }, [preferenceConflict, editingPreferenceFor]);
  useEffect(() => {
    if (materialsLive.current && (ownerId !== materialsLive.current.owner || !prefs.assistantEnabled))
      chooseMaterials();
  }, [ownerId, prefs.assistantEnabled]);
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget>();
  const [settingsModelRequest, setSettingsModelRequest] = useState<string>();
  const invalidSessions = useRef(new Set<string>());
  const resettingAssistant = useRef(false);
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
  useEffect(() => { if (rawSnapshot) pruneConversationDrafts(knownIds); }, [knownIds, rawSnapshot]);
  const policy = useRef({
    mode: 'work' as ProductMode,
    workIds: new Set<string>(),
    knownIds: new Set<string>(),
    assistantId: undefined as string | undefined,
  });
  policy.current = { mode, workIds, knownIds, assistantId: rawSnapshot?.assistantId };
  const canSelect = useCallback((id: string) => {
    if (botsOpenRef.current) return false;
    const current = policy.current;
    return selectionAllowed({
      mode: current.mode,
      id,
      known: current.knownIds.has(id),
      workIds: current.workIds,
      assistantId: current.assistantId,
    });
  }, []);
  const select = useCallback((id: string, keepSettings = false, force = false, fromUser = true) => {
    if (botsOpenRef.current) return;
    const current = policy.current;
    // A delayed create or link must not displace the sole Personal conversation.
    if (!force && modeRef.current === 'personal' && id !== rawSnapshotRef.current?.assistantId) return;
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
    pendingProjectVisit.current = fromUser && modeRef.current === 'work' ? id : undefined;
    // Clicking the already open conversation does not produce a new selection.
    if (pendingProjectVisit.current && id === selectedRef.current) {
      const currentSession = cacheSessions.current?.find(session => session.id === id);
      if (currentSession) {
        workVisits.rememberProject(currentSession);
        pendingProjectVisit.current = undefined;
      }
    }
    selectionSequence.current++;
    leaveCreation();
    closeAssistantWork();
    if (!moving.current && selectedRef.current && selectedRef.current !== id) {
      prior.current = [...prior.current.slice(-59), selectedRef.current];
      later.current = [];
    }
    setPalette(undefined);
    setTraceSession(undefined);
    if (selectedRef.current !== id) setWaitOwner(undefined);
    selectedRef.current = id;
    setHandoff(undefined);
    setEditing(undefined);
    setProjectAccessOwner(undefined);
    setSelectedId(id);
    rememberSelection(id);
    setAdopting(false);
    setMaximized(false);
    if (!keepSettings) setSettingsOpen(false);
    setFinder(undefined);
    setFileSpot(undefined);
    setSessionMenuOpen(false);
    const owner = modeRef.current === 'work' ? rawSnapshotRef.current?.sessions.find(s => s.id === id) : undefined;
    const layout = terminalLayout(terminalLayoutsRef.current, owner);
    const showRightTerminal = ordinaryWorkDisplay(owner) && layout.visibility === 'open' && layout.placement === 'right';
    setWorkbenchOpen(modeRef.current === 'work' && (showRightTerminal || (panelVisibility.current.get(id) ?? false)));
    setLegacyTerminalState('closed'); setTerminalFocus(undefined); setStudioLanding(false);

    setFocusVersions((v) => ({ ...v, [id]: (v[id] || 0) + 1 }));
  }, [closeAssistantWork, workVisits]);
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
    if (botsOpenRef.current || invalidSessions.current.has(id)) return;
    const source = rawSnapshotRef.current;
    const token = modeToken.current;
    const inWork = modeRef.current === 'work';
    if (!source || (inWork ? inAssistantProjectRef.current : source.assistantId !== id)) return;
    const work = inWork ? scopeSnapshot(source, 'work') : undefined;
    // Newly created sessions get their first read after the host includes them in a fresh snapshot.
    if (inWork && !work?.sessions.some(session => session.id === id)) return;
    const seq = (viewSequences.current[id] || 0) + 1;
    viewSequences.current[id] = seq;
    const current = () => {
      if (botsOpenRef.current || token !== modeToken.current || invalidSessions.current.has(id) || viewSequences.current[id] !== seq) return false;
      const live = rawSnapshotRef.current;
      return inWork ? !inAssistantProjectRef.current && !!scopeSnapshot(live, 'work')?.sessions.some(session => session.id === id)
        : live?.assistantId === id;
    };
    try {
      const data = await bridge.view(id);
      if (data.session.id !== id || (!inWork && data.session.kind !== 'assistant')) return;
      if (!current()) return;
      const scope = draftScope(data.session);
      if (draftScopes.current.get(id) !== scope) {
        draftBuffers.current.get(id)?.close();
        draftBuffers.current.delete(id);
        draftScopes.current.set(id,scope);
      }
      if (!draftBuffers.current.has(id) && !data.session.archived && !data.session.privateAssignmentHistory) {
        const local = pendingDraft(savedRecord<Record<string,unknown>>(DRAFT_CACHE,{})[id]);
        const open = await DraftBuffer.open(bridge, data.session, draftEvents(id), undefined, local);
        if (!current()) return;
        draftBuffers.current.set(id,open());
      }
      if (!inWork && data.session.kind === 'assistant') {
        setAssistantEntryFailed(false);
        const note = entryDraft.current;
        const target = draftBuffers.current.get(id);
        if (note && target && (!note.owner || note.owner === id)) {
          const text = [target.text, note.text].filter(Boolean).join('\n');
          if (text.length <= 180000) {
            if (note.text) target.edit(text);
            entryDraft.current = undefined;
          } else {
            setSessionNotice('原稿和补充文字合计过长，请缩短补充内容。');
            setAssistantEntryFailed(true);
            return;
          }
        }
      }
      setViews((old) => ({ ...old, [id]: data }));
      if (inWork && modeRef.current === 'work' && selectedRef.current === id) setWaitOwner(id);
    } catch (e) {
      if (
        !resettingAssistant.current &&
        current() &&
        selectedRef.current === id
      ) {
        setWaitOwner(undefined);
        if (inWork) setError(messageError(e));
        else setAssistantEntryFailed(true);
      }
    }
  }, []);
  const ensureAssistant = useCallback(async (): Promise<string | undefined> => {
    const current = rawSnapshotRef.current;
    if (!current || !desktopPrefs(current.settings).assistantEnabled) return undefined;
    if (current.assistantId) return current.assistantId;
    // Startup, the mode switch and retries share the same in-flight request.
    assistantEntry.current ??= bridge.act({ type: 'assistant' }).then(result => result.id)
      .catch(() => undefined).finally(() => { assistantEntry.current = undefined; });
    return assistantEntry.current;
  }, []);
  const refresh = useCallback(async () => {
    const seq = ++refreshSequence.current;
    let loaded: Snapshot | undefined;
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
      loaded = result;
      if (!initialized.current) {
        const initial = resolveInitialMode({
          saved: savedMode.current.mode,
          // An absent preference is distinct from a deliberate “last session”.
          startupView: result.settings.desktop?.startupView,
          hasPreviousWork: !!savedMode.current.workSession || source.sessions.some(s => s.kind === 'chat' && !s.isChild && !s.taskId),
          assistantEnabled: desktopPrefs(result.settings).assistantEnabled,
        });
        modeRef.current = initial;
        setMode(initial);
        const savedBots = savedRecord(botsEntryKey, false);
        if (restoreBotsEntry(savedBots, result.settings.desktop?.startupView, botsAvailable)) {
          botsOpenRef.current = true;
          setBotsOpen(true);
        } else if (savedBots && botsAvailable) saveRecord(botsEntryKey, false);
      }
      const scoped = scopeSnapshot(result, modeRef.current) ?? result;
      let id = selectedRef.current;
      if (!initialized.current) {
        const enabled = desktopPrefs(result.settings).restoreWorkbench;
        if (enabled) {
          const ordinarySessions = scopeSnapshot(result, 'work')!.sessions;
          const memory = restoreWorkspace(localStorage, ordinarySessions);
          const legacy = savedRecord<Record<string, number>>('friend:panes', {}).ordinary;
          if (
            id &&
            ordinaryOwner(ordinarySessions.find((session) => session.id === id)) &&
            Number.isFinite(legacy) &&
            memory.widths[id] === undefined
          )
            memory.widths[id] = Math.min(70, Math.max(30, legacy));
          panelVisibility.current = memory.visible;
          reading.current = memory.reading;
          trees.current = memory.trees;
          setDecks(memory.decks);
          setWorkspaceWidths(memory.widths);
          if (id && modeRef.current === 'work') setWorkbenchOpen(memory.visible.get(id) ?? false);
        } else clearWorkspace(localStorage);
        // Migrate the formerly global ordinary-chat divider once; preserve the assistant width.
        const legacy = savedRecord<Record<string, number>>('friend:panes', {});
        if (Object.hasOwn(legacy, 'ordinary')) {
          delete legacy.ordinary;
          saveRecord('friend:panes', legacy);
        }
      }
      if (!botsOpenRef.current && !creationOpen.current && !resettingAssistant.current && !inAssistantProjectRef.current && (!id || !scoped.sessions.some((s) => s.id === id && !isSideChat(s)))) {
        id =
          modeRef.current === 'personal'
            ? result.assistantId
            : resolveWorkSession(scoped.sessions, { last: lastWorkSession.current });
        if (!id && modeRef.current === 'work' && paused && initialized.current) {
          const token = modeToken.current;
          const selection = selectionSequence.current;
          const created = await bridge.act({ type: 'new' });
          if (token !== modeToken.current || selection !== selectionSequence.current) return;
          id = created.id;
        }
        if (id) select(id, paused, false, false);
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
        // Keep an expired owner-bound draft visibly invalid until explicitly removed.
        // Silently dropping it could send a restored message without its intended scope.
        const refs = Object.fromEntries(
          Object.entries(existingOnly(taskRefsLive.current)).filter(
            ([owner, taskId]) => owner === source.assistantId && typeof taskId === 'string' && !!taskId,
          ),
        );
        taskRefsLive.current = refs;
        setTaskRefs(refs);
        saveRecord(TASK_REF_CACHE, refs);
        setConnectionOpen(needsFirstConnection(result.settings));
        if (botsOpenRef.current) return;
        const landing = desktopPrefs(result.settings).startupView;
        if (modeRef.current === 'personal') {
          const token = modeToken.current;
          const assistant = await ensureAssistant();
          if (modeRef.current !== 'personal' || token !== modeToken.current) return;
          if (!assistant) setAssistantEntryFailed(!rawSnapshotRef.current?.assistantId);
          else {
            select(assistant, false, true);
            setAssistantNav(true);
            if (rawSnapshotRef.current?.assistantId === assistant) {
              id = assistant;
            } else void refresh();
          }
        } else if (landing === 'new' || (!id && scoped.sessions.length === 0)) {
          const token = modeToken.current;
          const selection = selectionSequence.current;
          const created = await bridge.act({ type: 'new' });
          if (token !== modeToken.current || selection !== selectionSequence.current) return;
          if (created.id) {
            select(created.id, false, false, false);
            void refreshView(created.id);
            void refresh();
          }
        }
      }
      if (!inAssistantProjectRef.current) {
        if (id) void refreshView(id);
        if (sideRef.current) void refreshView(sideRef.current);
      }
    } catch (e) {
      if (seq === refreshSequence.current && !connectionRead.current && !resettingAssistant.current)
        setError(messageError(e));
    } finally {
      // Superseded reads cannot resolve or fail a pending first connection.
      if (seq === refreshSequence.current && connectionRead.current) {
        connectionRead.current(loaded?.settings);
        connectionRead.current = undefined;
      }
    }
  }, [select, refreshView, ensureAssistant]);
  useEffect(() => {
    void refresh();
    const stopNotification = bridge.openSession((id) => {
      // Tray entries stay inside the current mode instead of moving the shell.
      if (botsOpenRef.current || !policy.current.knownIds.has(id) || !canSelect(id) || inAssistantProjectRef.current) return;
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
    if (!botsOpen && selectedId && !inAssistantProject) void refreshView(selectedId);
  }, [selectedId, refreshView, inAssistantProject, botsOpen]);
  useEffect(() => {
    if (botsOpen) return;
    if (secondarySession) void refreshView(secondarySession);
    if (workbenchSessionId && workbenchSessionId !== selectedId) void refreshView(workbenchSessionId);
  }, [secondarySession, workbenchSessionId, selectedId, refreshView, botsOpen]);
  function forgetLocalSession(id: string) {
    invalidSessions.current.add(id);
    delete draftValues.current[id];
    viewSequences.current[id] = (viewSequences.current[id] || 0) + 1;
    draftBuffers.current.get(id)?.close();
    draftBuffers.current.delete(id);
    draftScopes.current.delete(id);
    recoveredQuotes.current.delete(id);
    forgetWorkspaceKeys(reading.current, trees.current, id);
    workReading.delete(id);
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
    if (id in companionRefsLive.current) updateCompanionRef(id);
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
      setLegacyTerminalState('closed');
    }
  }
  const act: Act = useCallback(
    async (action: Action) => {
      if (action.type === 'pauseMatter') {
        const live = scopeSnapshot(rawSnapshotRef.current, 'personal');
        if (modeRef.current !== 'personal' || selectedRef.current !== action.id ||
          !pauseMatchesDraft(live, action.id, replying.live.current?.owner === action.id ?
            replyReference(replying.live.current) : taskRefsLive.current[action.id], action))
          throw Error('事项或当前引用已变化，请核对进度后重试。');
      }
      try {
        const changedRecipient = action.type === 'update' && action.id === rawSnapshotRef.current?.assistantId &&
          action.patch.profileId !== undefined &&
          action.patch.profileId !== rawSnapshotRef.current?.sessions.find(s => s.id === action.id)?.profileId;
        const result = await bridge.act(action);
        if (action.type === 'update' && action.patch.profileId) {
          if (changedRecipient && materialsLive.current?.owner === action.id) {
            // Preserve the expired indicator so the draft cannot silently lose its reference.
            const stale = { ...materialsLive.current, expires: 0 };
            materialsLive.current = stale;
            setSelectedMaterials(stale);
          }
          if (action.chatOnce) {
            const { identity, revision, requestId } = action.chatOnce;
            modelTurn.current = { owner: action.id, profile: action.patch.profileId, identity, revision, requestId };
            setModelGrantNotice(previous => previous?.owner === action.id ? undefined : previous);
          } else if (modelTurn.current?.owner === action.id) modelTurn.current = undefined;
        }
        if (action.type === 'deleteArchivedSession') {
          forgetLocalSession(action.id);
          await refresh();
          return result;
        }
        if (action.type === 'reloadInstructions' || (action.type === 'agentMode' && action.op === 'switch'))
          await refreshView(action.id);
        if (
          action.type === 'settings' ||
          action.type === 'pauseMatter' ||
          action.type === 'model' ||
          action.type === 'assistantPlugin' ||
          action.type === 'assignmentModel' ||
          action.type === 'thinking' ||
          action.type === 'promoteSide' ||
          action.type === 'sessionRole' ||
          (action.type === 'update' && action.patch.profileId !== undefined)
        )
          await refresh();
        else void refresh();
        return result;
      } catch (e) {
        if (action.type === 'pauseMatter') {
          void refresh();
          throw Error('未能确认暂停，请核对当前进度。');
        }
        // These forms keep the input and present failures next to the control.
        if (action.type === 'switchProject' || action.type === 'rewind' ||
            action.type === 'edit' || action.type === 'assistantPlugin' || action.type === 'handoff' ||
            (action.type === 'send' && (action.personalChat || ('waitSummary' in action && action.waitSummary === true))))
          throw Error(messageError(e));
        if (!resettingAssistant.current && (!('id' in action) || !invalidSessions.current.has(action.id)))
          setError(messageError(e));
        throw e;
      }
    },
    [refresh],
  );
  function beginCreation(workspace?: string, project = false) {
    if (botsOpenRef.current || modeRef.current !== 'work') enterWork();
    if (project) { setProjectModal(true); return; }
    selectionSequence.current++;
    closeAssistantWork();
    setCreation(current => ({...current, workspace}));
    creationOpen.current = true;
    setCreating(true);
    setPalette(undefined); setSettingsOpen(false); setTraceSession(undefined); setSessionMenuOpen(false);
    setWorkbenchOpen(false); setLegacyTerminalState('closed'); setTerminalFocus(undefined); setFinder(undefined); setError('');
  }
  async function startConversation(draft: Creation, delivery: import('../shared').Mode) {
    const request = ++selectionSequence.current;
    const {id} = await bridge.act({type:'new', fromWork:true, workspace:draft.workspace, draftFiles:draft.paths});
    if (!id) throw Error('未能创建会话，请重试。');
    let failure: unknown;
    try {
      if (draft.profileId) await bridge.act({type:'update',id,patch:{profileId:draft.profileId}});
      if (draft.profileId && draft.choice !== undefined) await bridge.act({type:'thinking',id,profileId:draft.profileId,choice:draft.choice});
      await bridge.act({type:'send',id,text:draft.text.trim(),mode:delivery,attachments:draft.paths,requestId:crypto.randomUUID()});
    } catch (e) { failure=e; }
    await refresh();
    if (failure) {
      updateDraft(id,draft.text);
      setAttachments(current=>({...current,[id]:draft.paths}));
      setError(messageError(failure));
    }
    setCreation(current => current.text===draft.text && current.paths===draft.paths ? {text:'',paths:[]} : current);
    if (selectionSequence.current===request && creationOpen.current && modeRef.current==='work' && !inAssistantProjectRef.current) {
      select(id, false, true); void refreshView(id);
    }
  }
  async function create(workspace?: string, choose = false, agentId?: string) {
    try {
      closeAssistantWork();
      // Ordinary sessions belong to Work, so an explicit create also leaves Personal.
      if (botsOpenRef.current || modeRef.current !== 'work') enterWork();
      const token = modeToken.current;
      const request = ++selectionSequence.current;
      const result = await act({ type: 'new', workspace, choose, agentId, fromWork: true });
      // The host can finish creating the session after a later click or mode switch.
      // Keep the new row, but do not navigate away from the user's newer choice.
      if (request !== selectionSequence.current || token !== modeToken.current || inAssistantProjectRef.current) return;
      if (result.id) {
        select(result.id);
        void refreshView(result.id);
        return result.id;
      }
    } catch {}
  }
  function persistMode() {
    saveRecord(productModeKey, {
      mode: modeRef.current,
      page: 'chat',
      workSession: lastWorkSession.current,
    });
  }

  function leaveBots() {
    if (!botsOpenRef.current) return;
    ++modeToken.current;
    botsOpenRef.current = false;
    setBotsOpen(false);
    saveRecord(botsEntryKey, false);
  }

  function enterBots() {
    if (!botsAvailable || botsOpenRef.current) return;
    ++modeToken.current;
    ++selectionSequence.current;
    botsOpenRef.current = true;
    setBotsOpen(true);
    setSessionMenuOpen(false);
    setSessionNotice('');
    saveRecord(botsEntryKey, true);
  }

  function changeEntry(next: ProductMode | 'bots') {
    if (next === 'bots') enterBots();
    else if (botsOpenRef.current && next === modeRef.current &&
      (next === 'work' || selectedRef.current === rawSnapshotRef.current?.assistantId)) {
      // Keep the existing selection and draft, including an unsent new Work conversation.
      leaveBots();
      void refresh();
    } else if (next === 'work') enterWork();
    else void enterPersonal(true);
  }

  /** Work returns to the requested or last visible session, preserving its existing drafts. */
  function enterWork(sessionId?: string) {
    leaveBots();
    closeAssistantWork();
    setPalette(undefined);
    setError('');
    setSessionNotice('');
    modeToken.current++;
    modeRef.current = 'work';
    setTextJump(undefined);
    setPersonalSearchOpen(false);
    setMode('work');
    setMaterialsFor(undefined);
    const target = resolveWorkSession(scopeSnapshot(rawSnapshotRef.current, 'work')?.sessions ?? [], {
      requested: sessionId,
      last: lastWorkSession.current,
    });
    lastWorkSession.current = target;
    persistMode();
    if (target) select(target, false, true, sessionId === target);
    else {
      // No ordinary session exists yet. Drop the assistant selection instead of
      // rendering it inside Work; the Work empty state offers the real entries.
      selectedRef.current = '';
      setSelectedId(undefined);
      rememberSelection(undefined);
      setWorkbenchOpen(false);
      setLegacyTerminalState('closed');
      setFinder(undefined);
      setFileSpot(undefined);
    }
  }

  async function enterPersonal(restorePage = false) {
    if (!desktopPrefs(rawSnapshotRef.current?.settings).assistantEnabled) {
      setSessionNotice('个人助理已在设置中停用');
      return;
    }
    leaveBots();
    leaveCreation();
    closeAssistantWork();
    const token = ++modeToken.current;
    modeRef.current = 'personal';
    setPalette(undefined);
    // Explicit navigation (notifications, a result, or a keyboard shortcut)
    // goes to chat. The segmented switch resumes the last Personal page.
    if (!restorePage) {
      setPersonalPage('chat');
      setCompanionFocus(undefined);
    }
    setPersonalSearchOpen(false);
    setError('');
    setAssistantEntryFailed(false);
    setSessionNotice('');
    setWaitOwner(undefined);
    setMode('personal');
    setWorkbenchOpen(false);
    persistMode();
    const assistant = await ensureAssistant();
    // A newer switch wins, so a late answer never moves the shell or the selection.
    if (token !== modeToken.current || modeRef.current !== 'personal') return;
    const id = rawSnapshotRef.current?.assistantId ?? assistant;
    if (!id) {
      setAssistantEntryFailed(true);
      setPersonalPage('chat');
      return;
    }
    select(id, false, true);
    setAssistantNav(restorePage ? assistantNavOverride ?? true : true);
    if (rawSnapshotRef.current?.assistantId === id) void refreshView(id);
    else await refresh();
    return token === modeToken.current && modeRef.current === 'personal' ? id : undefined;
  }

  useEffect(() => {
    if (!botsOpen && mode === 'personal' && !prefs.assistantEnabled) enterWork();
  }, [mode, prefs.assistantEnabled, botsOpen]);

  function updateTaskRef(id: string, taskId?: string) {
    const refs = { ...taskRefsLive.current };
    if (taskId) refs[id] = taskId;
    else delete refs[id];
    taskRefsLive.current = refs;
    setTaskRefs(refs);
    saveRecord(TASK_REF_CACHE, refs);
  }
  function updateCompanionRef(owner: string, reference?: CompanionRef) {
    const refs = { ...companionRefsLive.current };
    if (reference) refs[owner] = reference;
    else delete refs[owner];
    companionRefsLive.current = refs;
    setCompanionRefs(refs);
    saveRecord(COMPANION_REF_CACHE, refs);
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
      entryDraft.current = undefined;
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
        ...Object.keys(companionRefsLive.current),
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
      setBrowse(undefined);
      setReportLocation(undefined);
      setPendingAlert(undefined);
      setGoalRequest(undefined);
      setCreatingGoalFor(undefined);
      setCompanionFocus(undefined);
      setPersonalPage('chat');
      if (id in companionRefsLive.current) updateCompanionRef(id);
      const retainedCompanionRefs = prune(companionRefsLive.current);
      companionRefsLive.current = retainedCompanionRefs;
      setCompanionRefs(retainedCompanionRefs);
      saveRecord(COMPANION_REF_CACHE, retainedCompanionRefs);
      personalReading.current = undefined;
      for (const id of stale) {
        trees.current.delete(id);
        workReading.delete(id);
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
      select(result.id, false, true);
      setWorkbenchOpen(false);
      setRailOpen(false);
      setError('');
      void refreshView(result.id);
      void refresh();
    } finally {
      resettingAssistant.current = false;
    }
  }
  function appendDraft(id: string, text: string, fallback?: string) {
    const reply = replying.active?.owner === id ? replying.active : undefined;
    const before = reply?.text ?? draftValues.current[id] ?? fallback ?? '';
    const body = [before, text].filter(Boolean).join('\n');
    if (body.length > 180000) {
      setSessionNotice('草稿过长，请先缩短已有内容。');
      return;
    }
    if (reply) replying.change({ text: body });
    else updateDraft(id, body);
    setFocusVersions((v) => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
  }
  function updateDraft(id: string, text: string) {
    if (invalidSessions.current.has(id)) return;
    if (!text.trim()) setModelGrantNotice(previous => previous?.owner === id ? undefined : previous);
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
        // Keep temporary captures alive, without restoring them into the parked draft on restart.
        const reply = replying.active;
        const captures = reply?.paths.length ? { ...all, [reply.owner]: [...new Set([
          ...(all[reply.owner] ?? []), ...reply.paths.filter(p => !draftToken(p)),
        ])] } : all;
        const [captured, external] = await Promise.all([
          bridge.syncCaptures(captures),
          Object.keys(restoredOnly).length
            ? bridge.verifyDraftAttachments(restoredOnly)
            : Promise.resolve<Record<string, string[]>>({}),
        ]);
        if (cancelled) return;
        setVerifiedCaptures(captured);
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
          // Unverified entries stay visible and block submission until the user
          // explicitly removes or reselects each one, even after another restart.
          setRestoredAttachments(current => {
            const next = { ...current };
            for (const [id, paths] of recovered) {
              const remaining = (current[id] ?? []).filter(path => !paths.has(path));
              if (remaining.length) next[id] = remaining;
              else delete next[id];
            }
            return next;
          });
        }
      } catch (e) {
        if (!cancelled && ids.size) setError(messageError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attachments, restoredAttachments, replying.active?.owner, replying.active?.paths, cacheMembership]);
  async function send(id: string, text: string, mode: Mode, paths: string[], waitSummary?: true,
    conversationRefs?: ConversationRef[], codeProject?: string) {
    if (botsOpenRef.current) throw Error('当前会话已切换，请返回原对话后再发送。');
    if (codeProject !== undefined && (modeRef.current !== 'work' || selectedRef.current !== id ||
        rawSnapshotRef.current?.sessions.find(s => s.id === id)?.workspace !== codeProject ||
        views[id]?.session.workspace !== codeProject || !workStudio))
      throw Error('会话或项目已切换，请返回原对话后再发送。');
    const reply = replying.active?.owner === id ? replying.active : undefined;
    const replyTo = reply ? reply.quote : quotesLive.current[id];
    if (waitSummary && (modeRef.current !== 'work' || selectedRef.current !== id || waitOwner !== id || !policy.current.workIds.has(id) ||
        replyTo || paths.length || !text.trim() || !views[id] || !waitSummaryScope(views[id])))
      throw Error('会话或材料已变化，请重新核对本轮汇总选项。');
    const original = draftValues.current[id],
      cachedTask = reply ? replyReference(reply) : taskRefsLive.current[id];
    const personal = id === ownerId && modeRef.current === 'personal';
    if (inAssistantProjectRef.current || (modeRef.current === 'personal' && !personal) ||
      (modeRef.current === 'work' && !policy.current.workIds.has(id)))
      throw Error('当前会话已切换，请返回原对话后再发送。');
    if (personal && replying.live.current !== reply) throw Error('草稿已变化，请查看当前输入后再发送。');
    const companionRef = personal && !reply ? parseCompanionReference(companionRefsLive.current[id]) : undefined;
    if (personal && preferenceConflict) throw Error('先移除引用和附件，再修改关注偏好。');
    const overlayReference = personal && !reply && overlayRef?.owner === id ? overlayRef.reference.id : undefined;
    if (overlayReference && (companionRef || cachedTask || replyTo || materialsLive.current))
      throw Error('本次悬浮窗引用不能和其他引用合用，请先移除其中一项。');
    const once = personal && !reply ? materialsLive.current : undefined;
    if (once && once.expires <= Date.now()) throw Error('本次资料已失效，请移除后重新选择。');
    if (personal && !reply && watchEdit?.owner === id) {
      if (selectedRef.current !== id || !companion.view || !watchDraft(companion.view, watchEdit))
        throw Error('成果已更新或到期，请重新预览。');
      if (replyTo || paths.length || companionRef || cachedTask || overlayReference || conversationRefs || once ||
          personalSearchOpen || creatingGoalFor === id || settingsOpen || personalPage !== 'chat')
        throw Error('请单独填写这份成果的修改要求。');
      if (!text.trim() || text.trim().length > 2000) throw Error('修改要求请填写 1 至 2000 字。');
      setWatchEdit({ ...watchEdit, text: text.trim() });
      return;
    }
    if (conversationRefs && (reply || companionRef || cachedTask || once || waitSummary || overlayReference))
      throw Error('请先移除其他事项或本次资料，再单独引用完整会话。');
    if (once && (once.owner !== id || once.token !== materials?.token || companionRef || cachedTask ||
        replyTo || paths.length || !text.trim() || personalSearchOpen || creatingGoalFor === id ||
        settingsOpen || !companion.view || personalPage !== 'chat'))
      throw Error('本次资料需要单独使用。请回到主对话，移除其他引用和附件后再发送。');
    if (companionRef) {
      const item = resolveCompanionReference(companion.view, companionRef);
      if (companion.view?.owner !== id || !item || item.version !== companionRef.version || cachedTask)
        throw Error('事项引用已变化，请核对或移除后再发送。');
    }
    if (reply) {
      if (!personal || selectedRef.current !== id || !views[id] || attachmentProject(views[id].session) !== reply.project)
        throw Error('资料位置已变化，请回到原稿重新选择。');
      if (reply.target.kind === 'answer' && !matchingQuestion(reply.target, decisionFeed))
        throw Error('待办已变化，请重新查看。');
      if (reply.target.kind === 'file' && !currentFileReply(reply.target.reference, reply.target.reportId))
        throw Error('这版文件暂时无法引用，请重新选择。');
    }
    if (personal && selectedRef.current === id && personalPage === 'chat' && !personalSearchOpen && !welcomeStep &&
        companion.view?.owner === id && !reply && !replyTo && !cachedTask && !once && !paths.length &&
        !overlayReference && !conversationRefs &&
        !attachments[id]?.length && !restoredAttachments[id]?.length &&
        (!companionRef || (companionRef.kind === 'goal' && creatingGoalFor !== id))) {
      const direct = !companionRef && creatingGoalFor !== id && !isReplyWatchDelegation(text);
      const supplement = direct && watchAsk && (watchAsk.meeting
        ? meetingSupplement(watchAsk, text) : watchSupplement(watchAsk, text));
      if (supplement || (direct && watchRequest(id, text))) {
        const next = await companion.run({ op: 'watchProposal', text, anchor: watchAsk?.anchor });
        if (selectedRef.current !== id || !next.pendingWatch) return;
        if (draftValues.current[id] === original) updateDraft(id, '');
        setTextJump({ owner: id, id: 'watch-' + next.pendingWatch.anchor, textOnly: true });
        return;
      }
      const target = companionRef && companion.view.goals.find(item => item.id === companionRef.id);
      const request = mainGoalRequest(id, text, creatingGoalFor === id, target);
      if (request) {
        if (!target) setCreatingGoalFor(id);
        setGoalRequest(request);
        setModelGrantNotice(previous => previous?.owner === id ? undefined : previous);
        if (draftValues.current[id] === original) updateDraft(id, '');
        return;
      }
    }
    const draftPaths = attachments[id] ?? [];
    const hint = personal && !reply && !companionRef && paths.length && cachedTask === taskRefs[id] &&
      paths.length === draftPaths.length && paths.every((path, i) => path === draftPaths[i])
      ? supply.pendingSupply() : undefined;
    let approval = personal && modelTurn.current?.owner === id &&
      modelTurn.current.profile === views[id]?.session.profileId ? modelTurn.current : undefined;
    const modelView = companion.view;
    // A later persistent grant invalidates the one-turn request at the host.
    if (approval && modelView?.owner === id && modelView.revision > approval.revision &&
        modelView.mainProfileId === approval.profile &&
        modelView.profiles.find(profile => profile.id === modelView.mainProfileId)?.identity === approval.identity &&
        modelView.prefs.modelGrants[approval.identity]?.includes('chat')) {
      modelTurn.current = undefined;
      approval = undefined;
    }
    const context = personal
      ? personalSendContext(scopeSnapshot(rawSnapshotRef.current, 'personal'), id, cachedTask, hint) : {};
    try {
      await act({
        type: 'send',
        id,
        text,
        mode,
        attachments: paths,
        ...(codeProject !== undefined ? {attachmentProject: codeProject} :
          paths.some(p => !p.startsWith('/') && !draftToken(p)) && views[id] && {attachmentProject: attachmentProject(views[id].session)}),
        replyTo,
        ...context,
        ...(companionRef && { companionRef }),
        ...(overlayReference && { overlayReference }),
        ...(once && {materialToken:once.token}),
        ...(conversationRefs && { conversationRefs }),
        requestId: approval?.requestId ?? crypto.randomUUID(),
        ...(waitSummary && { waitSummary }),
      });
    } catch (error) {
      const detail = messageError(error);
      if (approval && modelTurn.current === approval &&
          detail === '这次模型选择或附件已变化，请重新选择模型并核对本轮范围。')
        modelTurn.current = undefined;
      if (personal && /模型.*(?:对话与附件|数据使用范围)/u.test(detail))
        setModelGrantNotice({ owner: id, profile: companion.view?.mainProfileId });
      throw error;
    }
    if (approval && modelTurn.current === approval) modelTurn.current = undefined;
    if (once && once.token === materialsLive.current?.token) chooseMaterials();
    if (overlayReference) setOverlayRef(prev => prev?.reference.id === overlayReference ? undefined : prev);
    if (invalidSessions.current.has(id)) return;
    if (personal) setModelGrantNotice(previous => previous?.owner === id ? undefined : previous);
    if (personal && replying.live.current === reply)
      replying.remember(pendingChoice(decisionFeed, cachedTask, reply));
    if (reply) {
      replying.sent(reply);
      return;
    }
    // Explicit matters stay selected across turns. Only a legacy version pin is single-use.
    if (cachedTask?.startsWith('delivery:') && taskRefsLive.current[id] === cachedTask) updateTaskRef(id);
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
    if (replying.active?.owner === view.session.id) {
      replying.change({ quote: replaceTextQuote(ref, replying.active.quote) });
      setFinder(undefined);
      focusPersonalDraft();
      return;
    }
    if (ref.widget) {
      const id = view.session.id;
      const draft = draftValues.current[id] ?? view.session.draft ?? '';
      if (!draft.trim()) updateDraft(id, '请继续编辑这张交互卡片，');
    }
    setQuote(view.session.id, replaceTextQuote(ref, quotesLive.current[view.session.id]));
    setFinder(undefined);
    setFocusVersions((v) => ({ ...v, [view.session.id]: (v[view.session.id] || 0) + 1 }));
  }
  function quoteVisual(id: string, ref: ResolvedVisualReference) {
    if (draftBuffers.current.get(id)?.restoring) throw Error('请等消息取回后再添加引用。');
    const reply = replying.live.current;
    if (reply?.owner === id) {
      if (reply.quote?.draftRef) throw Error('请先发送或移除已恢复的引用。');
      replying.change({ quote: withVisualQuote(reply.quote, ref) });
      focusPersonalDraft();
    } else {
      if (quotesLive.current[id]?.draftRef) throw Error('请先发送或移除已恢复的引用。');
      setQuote(id, withVisualQuote(quotesLive.current[id], ref));
      setFocusVersions(current => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
    }
    setFinder(undefined);
  }
  const pendingSides = useRef(new Set<string>());
  const [openingSide, setOpeningSide] = useState<string>();
  const promoting = useRef(new Set<string>());
  async function promoteSide(session: Session) {
    const {id, parentId} = session;
    if (!selectedId || !parentId || !isSideChat(session) || promoting.current.has(id) ||
        !policy.current.workIds.has(id) || !policy.current.workIds.has(parentId)) return;
    const sequence = selectionSequence.current;
    promoting.current.add(id);
    try {
      await act({ type: 'promoteSide', id, parentId });
      setDecks(existing => Object.fromEntries(Object.entries(existing).map(([owner, tabs]) =>
        [owner, tabs.tabs.some(t => t.type === 'side' && t.sessionId === id) ? closeTab(tabs, chatTab(id, false).id) : tabs])));
      if (sequence === selectionSequence.current && selectedRef.current === selectedId && modeRef.current === 'work') {
        select(id);
        void refreshView(id);
      }
    } catch { /* act reports the host error */ }
    finally { promoting.current.delete(id); }
  }
  async function fork(id: string, entryId?: string, side = false) {
    if (side) {
      if (pendingSides.current.has(id)) return;
      pendingSides.current.add(id);
      setOpeningSide(id);
    }
    try {
      const result = await act({ type: 'fork', id, entryId, side });
      if (result.id) {
        if (side) {
          if (selectedRef.current !== id || modeRef.current !== 'work' || inAssistantProjectRef.current) return;
          visit(chatTab(result.id, false));
          setFocusVersions((v) => ({ ...v, [result.id!]: (v[result.id!] || 0) + 1 }));
          setWorkbenchOpen(true);
        } else select(result.id);
        void refreshView(result.id);
      }
    } catch {} finally {
      if (side) {
        pendingSides.current.delete(id);
        setOpeningSide(previous => previous === id ? undefined : previous);
      }
    }
  }
  function openFile(id: string, path: string, messageId?: string, line?: number) {
    visit(workTab(id, { path, messageId, line, tab: 'files' }));
  }
  async function followLink(id: string | undefined, url: string, fromSettings = false) {
    if (!id) throw Error('请先打开一个会话。');
    const mode = await bridge.browserFollow(id, url);
    if (mode !== 'preview' || selectedRef.current !== selectedId) return;
    if (fromSettings) leaveSettings();
    setMaximized(false);
    visit(workTab(id, { tab: 'browser', url }));
  }
  async function switchProject(session: Session, target: string | null, retainSource = false) {
    const id = session.id;
    await act({
      type: 'switchProject',
      id,
      from: session.workspace,
      workspace: target,
      ...(retainSource && { retainSource: true as const }),
    });
    await refreshProjectView(id);
  }
  async function refreshProjectView(id: string) {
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
    workReading.delete(id);
    setViews((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    if (selectedRef.current === id) {
      setFinder(undefined);
      setFileSpot(undefined);
      setLegacyTerminalState('closed');
    }
    workspaceMemoryChanged();
    await refresh();
    await refreshView(id);
  }
  function openSessionSearch(tab: SearchTab = 'all') {
    setSessionMenuOpen(false);
    if (modeRef.current === 'personal') {
      setPalette(undefined);
      setPersonalPage('chat');
      setWorkbenchOpen(false);
      setFinder(undefined);
      setReportLocation(undefined);
      setTextJump(undefined);
      setPersonalSearchOpen(true);
      document.querySelector<HTMLInputElement>('.companion-search-input input')?.focus();
      return;
    }
    setPalette(tab);
  }
  function openSettings(target?: SettingsTarget, modelRequest?: string) {
    settingsOpenedWide.current = dockAssistantOnEntry();
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSettingsTarget(target);
    setSettingsModelRequest(modelRequest);
    setSessionMenuOpen(false);
    document.querySelector<HTMLElement>('#friend-tab-picker:popover-open')?.hidePopover();
    setSettingsOpen(true);
  }
  useEffect(
    () =>
      bridge.navigate((target, alertId, draft) => {
        if (document.querySelector('dialog[open],.pi-modal-backdrop')) return;
        setConnectionOpen(false);
        if (target === 'settings') openSettings();
        else {
          if (settingsOpen) leaveSettings();
          void enterPersonal().then(id => {
            if (id && alertId) setPendingAlert({ owner: id, id: alertId });
            if (id && draft?.owner === id) setIncomingOverlay(draft);
          });
        }
      }),
    [prefs.assistantEnabled, settingsOpen, maximized],
  );
  useEffect(() => {
    if (overlayRef && overlayRef.owner !== ownerId) setOverlayRef(undefined);
    if (!incomingOverlay) return;
    const {owner, ticket, text, reference, attachments: files} = incomingOverlay;
    if (owner !== ownerId || mode !== 'personal' || selectedId !== owner) {
      setIncomingOverlay(undefined);
      return;
    }
    const buffer = draftBuffers.current.get(owner);
    if (!buffer || !views[owner]) return;
    setIncomingOverlay(undefined);
    if (replying.live.current || materialsLive.current || taskRefsLive.current[owner] || companionRefsLive.current[owner] ||
        quotesLive.current[owner] || overlayRef || buffer.restoring || invalidSessions.current.has(owner) ||
        [buffer.text, text].filter(Boolean).join('\n').length > 180000 ||
        new Set([...(attachments[owner] ?? []), ...(restoredAttachments[owner] ?? []), ...files]).size > 20) {
      setSessionNotice('请先处理主对话中的草稿或引用。原稿仍在悬浮窗中。');
      return;
    }
    void bridge.acceptOverlayDraft(owner, ticket).then(() => {
      if (invalidSessions.current.has(owner) || rawSnapshotRef.current?.assistantId !== owner) return;
      if (reference) setOverlayRef({owner, reference});
      if (files.length) setAttachments(prev => ({...prev, [owner]: [...new Set([...(prev[owner] ?? []), ...files])]}));
      if (text) updateDraft(owner, [draftValues.current[owner] ?? buffer.text, text].filter(Boolean).join('\n'));
      setFocusVersions(prev => ({...prev,[owner]:(prev[owner] ?? 0)+1}));
    }).catch(() => setSessionNotice('悬浮窗或权限已变化，请重新打开悬浮窗核对原稿。'));
  }, [incomingOverlay, ownerId, selectedId, mode, views, overlayRef]);
  useEffect(() => {
    function authorizeModel(event: Event) {
      const profile = event instanceof CustomEvent && event.detail?.id;
      if (typeof profile === 'string' && profile) openSettings({ section: '外部模型' }, profile);
    }
    window.addEventListener('friend:authorize-model', authorizeModel);
    return () => window.removeEventListener('friend:authorize-model', authorizeModel);
  }, []);
  function leaveSettings() {
    // A docked inspector becomes an overlay in a compact window. Preserve intentional drawer navigation.
    if (
      !botsOpenRef.current && settingsOpenedWide.current &&
      !dockAssistantOnEntry() &&
      !returnFocus.current?.closest('.pi-right-panel') &&
      !maximized
    )
      setWorkbenchOpen(false);
    setSettingsOpen(false);
  }
  function doFind() {
    if (!selectedId) return;
    if (modeRef.current === 'personal' && !workbenchOpen) return openSessionSearch('chat');
    const field = document.querySelector<HTMLInputElement>('.pi-conversation-finder-bar input');
    if (field) {
      if (field.closest('[data-scope="chat"]')) {
        setTraceSession(undefined);
        setMaximized(false);
        if (modeRef.current === 'work' ? narrowWork : !dockAssistantOnEntry()) setWorkbenchOpen(false);
      }
      field.focus();
      field.select();
      return;
    }
    const narrow = modeRef.current === 'work' ? narrowWork : !dockAssistantOnEntry();
    const file = [...document.querySelectorAll<HTMLElement>('.pi-right-panel [data-read-file]')].find(
      (el) => el.getClientRects().length,
    );
    const startInFile =
      !!file && (narrow || maximized || !!document.activeElement?.closest('.pi-right-panel'));
    if (!startInFile) {
      setTraceSession(undefined);
      setMaximized(false);
      if (narrow) setWorkbenchOpen(false);
    }
    setFileSpot(undefined);
    setFinder({ id: selectedId, version: ++finderVersion.current, startInFile });
  }
  function availableHistory(id: string) {
    return mode === 'work' && id !== selectedId && workIds.has(id);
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
    // A read-only project must not lend its keyboard focus to the last editable chat.
    if (inAssistantProject && !['assistant', 'search', 'conversationSearch', 'settings', 'shortcuts',
      'leftPanel', 'newTask', 'project'].includes(action)) return false;
    if (mode === 'personal' && ['previousTask', 'nextTask', 'back', 'forward', 'schedule'].includes(action)) return false;
    if (action === 'newTask') beginCreation();
    else if (action === 'project') beginCreation(undefined, true);
    else if (action === 'assistant') void enterPersonal();
    else if (action === 'search' || action === 'conversationSearch')
      openSessionSearch(action === 'search' ? 'all' : 'chat');
    else if (action === 'back' && creationOpen.current) leaveCreation();
    else if (action === 'back' || action === 'forward') historyStep(action === 'back');
    else if (action === 'previousTask' || action === 'nextTask') {
      const sessions =
        snapshot?.sessions
          .filter((s) => !s.archived && s.kind !== 'assistant' && !isSideChat(s))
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
      if (modeRef.current === 'personal') {
        setPersonalPage('chat');
        setPersonalSearchOpen(false);
        setWorkbenchOpen(false);
        setRailOpen(open => personalPage !== 'chat' || !open);
      }
      else if (workStudio && !workbenchOpen) landing();
      else setWorkbenchOpen((x) => !x);
    }
    else if (session && session.kind !== 'assistant') {
      if (action === 'sideChat' && session.kind === 'chat' && !session.isChild && !session.archived)
        void fork(session.id, undefined, true);
      else if (action === 'openFile' || action === 'browser')
        visit(workTab(session.id, { tab: action === 'openFile' ? 'files' : 'browser' }));
      else if (action === 'terminal' && !session.archived) {
        if (workStudio) toggleStudioTerminal();
        else toggleTerminal();
      }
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
    if (item.type === 'session' && item.project) {
      const live = scopeSnapshot(rawSnapshotRef.current, 'work')?.sessions.find(s => s.id === item.id);
      if (modeRef.current !== 'work' || !projectSessionAvailable(live, item.project) || !canSelect(item.id)) return;
    }
    setPalette(undefined);
    if (item.type === 'command')
      navigateAction(
        item.id,
        snapshot?.sessions.find((s) => s.id === selectedId),
      );
    if (item.type === 'setting') openSettings(item.target);
    if ((item.type === 'terminalTasks' || item.type === 'skills') && mode === 'work') {
      setSidebarHidden(false);
      requestAnimationFrame(() => {
        if (modeRef.current !== 'work') return;
        const selector = item.type === 'terminalTasks' ? '.pi-terminal-overview-trigger'
          : '.work-navigation-tools :is([aria-label="插件与技能"], [aria-label="插件 · 技能"])';
        const button = document.querySelector<HTMLButtonElement>(selector);
        if (button) button.click();
        else setSessionNotice('入口暂时不可用，请重新打开侧栏。');
      });
    }
    if (item.type === 'file' && mode === 'work') {
      const target = snapshot?.sessions.find(s => s.id === item.id);
      if (!target || !ordinaryWorkDisplay(target) || target.workspace !== item.workspace ||
          !safeReadTargetPath(item.path) || !canSelect(item.id)) {
        setSessionNotice('文件所在的会话或目录已经变化，请重新搜索。');
        return;
      }
      if (selectedId !== item.id || inAssistantProject) select(item.id);
      else workVisits.rememberProject(target);
      setFinder(undefined);
      setFileSpot(undefined);
      setSearchFile(item);
    }
    if (item.type === 'session') {
      const target = snapshot?.sessions.find((s) => s.id === item.id);
      if (!target) return;
      if (target.kind === 'assistant') {
        void enterPersonal();
        return;
      }
      if (selectedId !== item.id || inAssistantProject) {
        if (!canSelect(item.id)) return;
        select(item.id);
      } else if (modeRef.current === 'work') workVisits.rememberProject(target);
      if (item.messageId && item.term) {
        if (modeRef.current === 'work' ? narrowWork : !dockAssistantOnEntry()) setWorkbenchOpen(false);
        setMaximized(false);
        setTraceSession(undefined);
        setFinder({
          id: item.id,
          term: item.term,
          messageId: item.messageId,
          version: ++finderVersion.current,
        });
      } else setFinder(undefined);
    }
    if (item.type === 'matter' && mode === 'personal') {
      if (item.reportId) locatePersonalText(item.reportId);
      else browseMatter(item.id, true);
    }
  }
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
    target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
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
        document.querySelector('dialog[open],[aria-modal="true"]:not(.pi-preferences),.pi-shortcut-recording')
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
      if (botsOpenRef.current) {
        if (action === 'leftPanel') toggleBotsSidebar();
        else if (action === 'settings' || action === 'shortcuts') openSettings(action === 'shortcuts' ? 'keys' : undefined);
        else if (action === 'assistant') void enterPersonal();
        else return;
        event.preventDefault();
        return;
      }
      const terminalTarget = event.target instanceof Element && event.target.closest('.xterm');
      if (terminalTarget && (!event.metaKey || action !== 'terminal')) return;
      const session = creationOpen.current ? undefined :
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
    terminalBottom,
    studioLanding,
    creating,
    narrowWork,
    inAssistantProject,
    mode,
    personalPage,
    workbenchOpen,
  ]);
  useEffect(() => {
    if (!sessionMenuOpen) return;
    function close(event: MouseEvent) {
      if (!(event.target instanceof Element) || !event.target.closest('.pi-session-actions,.mp-pop'))
        setSessionMenuOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('.mp-pop')) setSessionMenuOpen(false);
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
  const visibleSideId = workbenchOpen && !terminalOpen && selectedId && views[selectedId] ? secondarySession : undefined;
  const sideReply = visibleSideId && views[visibleSideId]?.session.lastReplyId;
  const selectedSnapshotReply = snapshotReply(selectedId);
  const sideSnapshotReply = snapshotReply(visibleSideId);
  useEffect(() => {
    function acknowledge() {
      if (botsOpenRef.current || inAssistantProject || settingsOpen || connectionOpen || document.hidden || !document.hasFocus() ||
        (mode === 'personal' && (personalPage !== 'chat' || personalSearchOpen || welcomeStep === 'questionnaire'))) return;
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
    inAssistantProject,
    settingsOpen,
    connectionOpen,
    botsOpen,
    mode,
    personalPage,
    personalSearchOpen,
    welcomeStep,
  ]);
  const previousSelection = useRef(selectedId);
  const pendingEntry = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousSelection.current !== selectedId) {
      previousSelection.current = selectedId;
      pendingEntry.current = selectedId;
    }
    const id = pendingEntry.current;
    if (!id || botsOpenRef.current || inAssistantProject) return;
    const replyId = snapshotReply(id) ?? views[id]?.session.lastReplyId;
    if (!replyId) return;
    pendingEntry.current = undefined;
    updateSeen((previous) => {
      if (!isManualUnreadMark(previous[id])) return previous;
      return { ...previous, [id]: replyId };
    });
  }, [selectedId, snapshot, views, inAssistantProject, botsOpen]);
  const personalMessages = mode === 'personal' && selected?.kind === 'assistant' ? views[selected.id]?.messages : undefined;
  const outgoingByReply = useMemo(() => outgoingCards(personalMessages, companion.view), [personalMessages, companion.view]);
  const reportTasks = snapshot?.tasks;
  const reportTimes = useMemo(() => publishedTimes(personalMessages), [personalMessages]);
  const reports = useMemo(
    () => personalMessages && reportTasks ? reportCards(personalMessages, reportTasks) : undefined,
    [personalMessages, reportTasks],
  );
  const firstDelivery = useMemo(() => personalMessages && reports && !companion.view?.prefs.proactiveConsent
    ? firstConfirmedDelivery(personalMessages, reports) : undefined, [personalMessages, reports, companion.view?.prefs.proactiveConsent]);
  const receiptTimeline = useMemo(() => personalMessages && reportTasks ?
    handoffTimeline(personalMessages, reportTasks) : undefined, [personalMessages, reportTasks]);
  const readableText = useMemo(() => personalMessages && reports ?
    mainIndex(personalMessages, reports, snapshot?.unavailableMatterIds) : undefined,
    [personalMessages, reports, snapshot?.unavailableMatterIds]);
  const liveDecisions = decisionFeed.status === 'ready' ? decisionFeed.decisions : undefined;
  const outgoingMatters = useMemo(() => {
    const reachable = new Set(readableText?.conversation.map(message => message.id));
    return outgoingItems(personalMessages, companion.view)
      .filter(row => reachable.has(row.id) || companionEntriesById.has(row.id));
  }, [personalMessages, companion.view, readableText, companionEntriesById]);
  const progressTimeline = useMemo(() => receiptTimeline && reports ?
    matterTimeline(receiptTimeline.messages, railGroups, reports, reportTimes, liveDecisions ?? [], snapshot?.unavailableMatterIds)
    : undefined, [receiptTimeline, railGroups, reports, reportTimes, liveDecisions, snapshot?.unavailableMatterIds]);
  const invitations = useMemo(() => new Map(companion.view?.invitations?.map(item => [item.anchor, item])),
    [companion.view?.invitations]);
  const timelineRows = useMemo(() => {
    const rows: {id: string; title: string; at: number}[] = [...watchRows.values()];
    for (const item of companion.view?.rosterOnce ?? []) rows.push({id:'roster:'+item.id, title:item.roster.title, at:item.at});
    for (const item of invitations.values()) rows.push({ id: item.anchor, title: item.title, at: item.at });
    return new Map(rows.sort((a,b) => a.at-b.at).map(row => [row.id, row]));
  }, [watchRows, invitations, companion.view?.rosterOnce]);
  const companionMessages = useMemo(() => progressTimeline && (progressTimeline.cards.size || companionEntries.length || timelineRows.size)
    ? withWatchCards(mergeCompanionEntries(progressTimeline.messages, companionEntries), timelineRows) : undefined,
    [progressTimeline, companionEntries, timelineRows]);
  const searchRecords = useMemo(() => {
    const messages = new Map(personalMessages?.map(message => [message.id, message]));
    const rows: PersonalSearchRecord[] = (readableText?.conversation ?? []).map(hit => {
      const message = messages.get(hit.id);
      const report = reports?.get(hit.id);
      const firstTask = report?.[0]?.task;
      const taskGroup = firstTask && report?.every(card => card.task.matterId === firstTask.matterId)
        ? matterIndex.byTask.get(firstTask.id) : undefined;
      const reference = message?.taskReference ? historicalMatter(matterIndex, message.taskReference) : undefined;
      const group = taskGroup ?? reference;
      const companionItem = resolveCompanionReference(companion.view, message?.companionRef);
      const version = report?.[0]?.deliveryVersion;
      return { ...hit, report: !!report?.length, version: report?.every(card => card.deliveryVersion === version) ? version : undefined,
        matter: group ? { id: group.key, label: matterLabel(group) } : companionItem ? {
          id: 'companion:' + companionItem.id, label: companionItem.title,
        } : undefined };
    });
    for (const entry of companionEntries) {
      const target = entry.kind === 'adoption' ? entry.item : companion.view?.goals.find(goal => goal.id === entry.alert.target);
      rows.push({ id: entry.id, at: entry.at, text: companionEntryText(entry), report: entry.kind === 'adoption',
        matter: target ? { id: 'companion:' + target.id, label: target.title } : undefined });
    }
    return rows.sort((left, right) => right.at - left.at);
  }, [personalMessages, readableText, reports, matterIndex, companion.view, companionEntries]);
  const canLocate = (id: string) => timelineRows.has(id) || progressTimeline?.cards.has(id) || companionEntriesById.has(id) || receiptTimeline?.cards.has(id) ||
    readableText?.conversation.some(m => m.id === id);
  function locatePersonalText(id: string) {
    if (!ownerId || modeRef.current !== 'personal' || selectedRef.current !== ownerId ||
        rawSnapshotRef.current?.assistantId !== ownerId || !canLocate(id)) {
      setSessionNotice('这条主对话记录暂时无法查看。');
      return;
    }
    deliveryReader.current?.close();
    setPersonalPage('chat');
    setPersonalSearchOpen(false);
    setReportLocation(undefined);
    setTextJump({ owner: ownerId, id, textOnly: true });
    if (!dockAssistantOnEntry()) setRailOpen(false);
  }
  useEffect(() => {
    if (!pendingAlert || pendingAlert.owner !== ownerId || selectedId !== ownerId || mode !== 'personal' ||
      !personalMessages || welcomeStep === 'questionnaire') return;
    const alert = companion.view?.alerts.find(item => item.id === pendingAlert.id);
    const alertId = 'companion-alert-' + pendingAlert.id;
    const id = companionEntriesById.has(alertId) ? alertId : alert?.category === 'adoption' && alert.target
      ? 'companion-adoption-' + alert.target : undefined;
    if (!id || !companionEntriesById.has(id)) return;
    setPendingAlert(undefined);
    locatePersonalText(id);
  }, [pendingAlert, ownerId, selectedId, mode, personalMessages, companion.view, companionEntriesById, welcomeStep]);
  useEffect(() => {
    function openAbout() {
      if (settingsOpen) leaveSettings();
      if (!botsOpenRef.current && modeRef.current === 'personal' && rawSnapshotRef.current?.assistantId === selectedRef.current) showPersonalPage('about');
      else void enterPersonal().then(id => { if (id) showPersonalPage('about'); });
    }
    window.addEventListener('friend:about', openAbout);
    return () => window.removeEventListener('friend:about', openAbout);
  }, [ownerId, settingsOpen, mode]);
  useEffect(() => {
    if (!pendingPersonalFile || pendingPersonalFile.owner !== ownerId || selectedId !== ownerId ||
      mode !== 'personal' || personalPage !== 'chat' || !deliveryReader.current) return;
    const task = snapshot?.tasks.find(item => item.id === pendingPersonalFile.task);
    setPendingPersonalFile(undefined);
    if (!task || !matterIndex.byTask.has(task.id) || !deliveryReader.current.onFile(task, pendingPersonalFile.file, pendingPersonalFile.report))
      setSessionNotice('暂时无法查看这版交付文件。');
  }, [pendingPersonalFile, ownerId, selectedId, mode, personalPage, snapshot?.tasks, matterIndex, welcomeStep]);
  const voiceOwner=!botsOpen && mode==='personal' && personalPage === 'chat' && welcomeStep !== 'questionnaire' &&
    ownerId && selected?.id===ownerId && !selected.archived &&
    !settingsOpen && !connectionOpen && !inAssistantProject && prefs.assistantEnabled ? ownerId : undefined;
  const voiceRef=replying.active?replyReference(replying.active):voiceOwner?taskRefs[voiceOwner]:undefined;
  const workOwner=!botsOpen && mode==='work' && selected && workIds.has(selected.id) &&
    !settingsOpen && !connectionOpen && !inAssistantProject && workVoiceSession(selected) &&
    views[selected.id]?.session.workspace===selected.workspace && workVoiceSession(views[selected.id]?.session)
    ? selected : undefined;
  const inspecting=workbenchOpen && !terminalOpen && !!workOwner && workbenchSessionId===workOwner.id && fileSelection?.tab==='checks';
  const workCall=useWorkCall(workOwner,inspecting);
  const voiceOnPanel = workbenchOpen && (maximized || narrowWork);
  const voiceOnChecks = inspecting &&
    (voiceOnPanel || workCall?.consent === 'locate' || workCall?.call?.scope === 'locate');
  const personalCall=usePersonalVoice({
    owner:voiceOwner,scopeKey:voiceRef,reader:deliveryReader,
    privateStep:snapshot?.freefallActivity?.phase === 'private' || snapshot?.freefallActivity?.phase === 'checking',
    scope:()=>{
      if(!voiceOwner||botsOpenRef.current||modeRef.current!=='personal'||selectedRef.current!==voiceOwner)
        throw Error('请返回主对话。');
      const {matterId,taskId,fileRef}=personalSendContext(scopeSnapshot(rawSnapshotRef.current,'personal'),voiceOwner,voiceRef);
      return {matterId,taskId,fileRef};
    },
    toDraft:text=>{
      if(!voiceOwner||botsOpenRef.current||modeRef.current!=='personal'||selectedRef.current!==voiceOwner||
          replying.live.current||draftValues.current[voiceOwner]?.trim()||attachments[voiceOwner]?.length||
          draftBuffers.current.get(voiceOwner)?.restoring||quotesLive.current[voiceOwner])return false;
      deliveryReader.current?.close();
      updateDraft(voiceOwner,text);
      focusPersonalDraft();
      return true;
    },settings:()=>openSettings(),
  });
  const activeReport = reportLocation && reportLocation.modeToken === modeToken.current &&
    mode === 'personal' && reportLocation.owner === ownerId && selectedId === ownerId &&
    matterIndex.byKey.has(reportLocation.key) && reports?.get(reportLocation.id)?.some(card =>
      matterIndex.byTask.get(card.task.id)?.key === reportLocation.key) ? reportLocation : undefined;
  const companionProps: CompanionProps | undefined = companion.view ? {
    view: companion.view,
    run: async command => {
      const next = await companion.run(command);
      if (command.op === 'goalUpdate' || command.op === 'revise') {
        const ref = parseCompanionReference(companionRefsLive.current[next.owner]);
        const kind = command.op === 'goalUpdate' ? 'goal' : 'preparation';
        if (ref?.kind === kind && ref.id === command.id && ref.version === command.version) {
          const item = resolveCompanionReference(next, ref);
          if (item) updateCompanionRef(next.owner, companionReference(item));
        }
      }
      if (command.op === 'data' && (command.action === 'clear' || command.action === 'delete')) {
        const ref = parseCompanionReference(companionRefsLive.current[next.owner]);
        if (ref && !resolveCompanionReference(next, ref)) updateCompanionRef(next.owner);
        await refresh();
        if (modeRef.current === 'personal') await refreshView(next.owner);
      }
      return next;
    },
    onChat: openCompanionChat,
  } : undefined;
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
        <FirstConnection settings={snapshot.settings}
          accountDone={async id=>{
            const settings = await new Promise<Snapshot['settings'] | undefined>(resolve=>{
              connectionRead.current=resolve;
              void refresh();
            });
            if(!settings?.modelAccounts?.services.some(i=>i.accountId===id))throw Error('模型已保存，请重新读取连接。');
            setConnectionOpen(false);
            if(selectedId)setFocusVersions(v=>({...v,[selectedId]:(v[selectedId]||0)+1}));
          }}
          onSaving={saving => setConnectionOpen(open => open && (saving ? 'saving' : true))}
          onDone={async saved => {
            if (saved) {
              const settings = await new Promise<Snapshot['settings'] | undefined>(resolve => {
                connectionRead.current = resolve;
                void refresh();
              });
              if (!settings || !hasSavedConnection(settings, saved)) throw Error('未读取到已保存的默认模型');
            } else await refresh();
            setConnectionOpen(false);
            if (selectedId) setFocusVersions((v) => ({ ...v, [selectedId]: (v[selectedId] || 0) + 1 }));
          }}
        />
      </>
    );
  async function insertSkillDraft(text: string) {
    let session = !botsOpen && mode === 'work' ? selected : undefined;
    if (session && (session.id !== selectedRef.current || !workSkillSession(session)))
      throw Error('请先选择一个普通 Work 会话。');
    if (!session) {
      const result = await bridge.act({ type: 'new', fromWork: true });
      await refresh();
      session = rawSnapshotRef.current?.sessions.find(s => s.id === result.id);
      if (!session || !workSkillSession(session)) throw Error('请在普通 Work 会话中使用技能。');
      enterWork(session.id);
    }
    if (settingsOpen) leaveSettings();
    setSkillsOpen(false);
    const { id } = session;
    updateDraft(id, [draftValues.current[id] ?? session.draft ?? '', text].filter(Boolean).join('\n'));
    setFocusVersions(f => ({ ...f, [id]: (f[id] ?? 0) + 1 }));
  }
  const preferences = settingsOpen && (
    <SettingsPanel
      currentSession={botsOpen ? undefined : selected}
      key={JSON.stringify([settingsTarget, settingsModelRequest])}
      toolOwner={assistantToolOwner(personalScope, rawSnapshot?.sessions ?? [])}
      companionAvailable={!!ownerId && prefs.assistantEnabled}
      companionError={companion.error}
      onCompanionRetry={() => void companion.refresh()}
      modelRequest={settingsModelRequest}
      companion={companionProps && { ...companionProps, onChat: item => {
        if (!item) setEditingPreferenceFor(ownerId);
        leaveSettings();
        if (!botsOpenRef.current && modeRef.current === 'personal' && ownerId === selectedRef.current) {
          if (item) openCompanionChat(item);
          else showPersonalPage('chat');
        } else void enterPersonal();
      } }}
      onOpenPersonal={() => {
        leaveSettings();
        void enterPersonal();
      }}
      modes={snapshot.modes}
      capabilities={snapshot.capabilities}
      defaultAgentMode={snapshot.defaultAgentMode}
      onSkillDraft={insertSkillDraft}
      roleProjects={[...new Set(workScope?.sessions.filter(s => workProject(s) && !s.temporary).map(s => s.workspace))]}
      onStartAgent={(agentId, workspace) => void create(workspace ?? (workProject(selected) && !selected?.temporary ? selected?.workspace : undefined), false, agentId)}
      target={settingsTarget}
      settings={snapshot.settings}
      sessions={botsOpen ? [] : snapshot.sessions}
      onOpenSession={select}
      act={async (action) => {
        // Settings displays its own inline errors. Do not leave a second stale banner over chat.
        const result = await bridge.act(action);
        if (action.type === 'deleteArchivedSession') forgetLocalSession(action.id);
        if (action.type === 'switchProject') await refreshProjectView(action.id);
        else await refresh();
        return result;
      }}
      onClose={leaveSettings}
    />
  );
  const loadedView = selected && (mode === 'work' ? workIds.has(selected.id) :
    selected.kind === 'assistant' && selected.id === ownerId) ? views[selected.id] : undefined;
  const loadedSideView = sideId ? views[sideId] : undefined;
  const view = mode === 'work' ? scopeWorkView(loadedView) : loadedView;
  const workStudio = mode === 'work' && !!view && !!selected && view.session.id === selected.id &&
    view.session.workspace === selected.workspace && ordinaryWorkDisplay(view.session) && ordinaryWorkDisplay(selected) && view.session.parentId === selected.parentId &&
    workIds.has(selected.id) && !inAssistantProject;
  const currentTool = workStudio && workbenchSessionId === selectedId ? fileSelection : undefined;
  const studioTerminal = workStudio && terminalOpen;
  const visibleWorkTerminal = bottomOpen || (studioTerminal && workbenchOpen);
  function toggleStudioTerminal() {
    if (!workStudio || !view || view.session.archived) return;
    if (visibleWorkTerminal) {
      setTerminalState('hidden');
      setTerminalFocus(undefined);
      if (document.activeElement?.closest('.pi-terminal')) {
        const id = view.session.id;
        setFocusVersions(versions => ({ ...versions, [id]: (versions[id] ?? 0) + 1 }));
      }
      if (!terminalBottom && !deck.tabs.length) setWorkbenchOpen(false);
    } else {
      dockTerminal(terminalBottom);
    }
  }
  const workItems = workStudio && view && workbenchOpen ? contentForWork({
    view, deck, current:activeTab, terminal:terminalBottom?'closed':terminalState,
    titles: new Map(snapshot?.sessions.map(s => [s.id, s.title])),
    memory:id => reading.current.get(JSON.stringify([view.session.id,id])),
    showTerminal:()=>dockTerminal(false),
    visit:tab=>visit(tab), close:closeWorkspaceTab,
  }) : [];
  if (workStudio && workbenchOpen && view) {
    for (const tab of deck.tabs) {
      if (workItems.some(item=>item.id===tab.id) || tab.type!=='work') continue;
      const tool=tab.selection?.tab;
      if(!tool) continue;
      const title=({browser:'网页',files:'文件',changes:'变更',repository:'Git',jobs:'后台任务',render:'页面预览',checks:'检查记录',plan:'计划',table:'表格',delivery:'交付',activity:'活动'})[tool];
      workItems.push({id:tab.id,kind:tool==='browser'?'browser':tool==='jobs'?'terminal':'files',title,
        selected:!studioTerminal && activeTab.id===tab.id,onSelect:()=>visit(tab),onClose:()=>closeWorkspaceTab(tab.id)});
    }
    for (const item of workItems) {
      if (studioLanding) item.selected=false;
      if (item.id==='active-terminal') item.onClose=()=>{setTerminalState('hidden'); if(!deck.tabs.length) landing();};
      else if (!item.onClose && deck.tabs.some(t=>t.id===item.id)) item.onClose=()=>closeWorkspaceTab(item.id);
    }
  }
  function showWorkTool(tab: 'files'|'changes'|'render'|'checks'|'repository') {
    if (!workStudio || !view) return;
    if (!studioLanding && !studioTerminal && workbenchOpen && currentTool?.tab === tab && !(tab === 'files' && currentTool.path)) return;
    const page = currentTool?.tab === 'files' && !currentTool.messageId &&
      htmlPath(currentTool.path) ? currentTool.path :
      tab === 'render' ? htmlChanges(view.messages).keys().next().value : undefined;
    visit(workTab(view.session.id, tab === 'render' && page ? { tab, previewPath: page } : { tab }));
  }
  function showSideTool() {
    if (!workStudio || !view || sideId && !studioTerminal && !studioLanding) return;
    const previous = deck.history.slice().reverse()
      .map(key => deck.tabs.find(t => t.id === key)).find(t => t?.type === 'side');
    if (previous) visit(previous);
    else if (!view.messages.length) setSessionNotice('请先在主对话提问，再开启侧边对话。');
    else void fork(view.session.id, undefined, true);
  }
  function inspectCheck(id: string) {
    if (!workStudio || !view || selectedRef.current !== view.session.id) return;
    requestCheck({ sessionId: view.session.id, workspace: view.session.workspace, id });
    showWorkTool('checks');
  }
  function returnToWorkChat(id: string) {
    setMaximized(false);
    if (modeRef.current === 'work' ? narrowWork : !dockAssistantOnEntry()) setWorkbenchOpen(false);
    setTraceSession(previous => previous?.id === id ? undefined : previous);
  }
  async function quoteArea(area: PageAreaReference) {
    if (!workStudio || !view || !codeDraft || !pageTab) return false;
    const id = view.session.id;
    const sequence = selectionSequence.current;
    await checkPageAreas(view.session, [area], bridge);
    const owner = rawSnapshotRef.current?.sessions.find(s => s.id === id);
    if (modeRef.current !== 'work' || selectedRef.current !== id || selectionSequence.current !== sequence ||
        inAssistantProjectRef.current || !policy.current.workIds.has(id) || invalidSessions.current.has(id) ||
        !ordinaryWorkDisplay(owner) || owner?.workspace !== area.workspace || pageTarget.current.pageTab !== pageTab ||
        pageTarget.current.items !== codeDraft.items)
      throw Error('会话、项目或引用已变化，请重新核对。');
    const buffer = draftBuffers.current.get(id);
    if (buffer?.restoring) throw Error('正在取回草稿，请稍后再试。');
    const before = draftValues.current[id] ?? view.session.draft ?? '';
    const text = codeDraft.addArea(area, before);
    if (text !== before) updateDraft(id, text);
    returnToWorkChat(id);
    setFocusVersions(v => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
    return true;
  }
  function reselectArea(item: DraftArea) {
    if (!workStudio || selectedRef.current !== item.sessionId || modeRef.current !== 'work' ||
        !codeDraft?.items.includes(item) || view?.session.workspace !== item.workspace) return;
    requestArea(item);
    visit(workTab(item.sessionId, { tab: 'render', previewPath: item.path }));
  }
  function continueWork(text: string) {
    if (!workStudio || !view || selectedRef.current !== view.session.id || modeRef.current !== 'work' ||
        inAssistantProjectRef.current || !policy.current.workIds.has(view.session.id)) return;
    returnToWorkChat(view.session.id);
    appendDraft(view.session.id, text, view.session.draft);
  }
  function showWorkTrace(messageId: string) {
    if (!workStudio || !view) return;
    returnToWorkChat(view.session.id);
    setTraceSession({ id: view.session.id, messageId });
  }
  function showWorkFile(path?: string, line?: number) {
    if (!workStudio || !view || (path && !safeReadTargetPath(path))) return;
    if (!path) {
      projectTree(view.session.id).visible = true;
      const recent = view.messages.filter(isAppliedFileChange).at(-1)?.file;
      if (recent && safeReadTargetPath(recent)) path = recent;
    }
    visit(workTab(view.session.id, { tab: 'files', path, line }));
  }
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
  const activeReference = replying.active ? replyReference(replying.active) : ownerId ? taskRefs[ownerId] : undefined;
  const cited = assistantPage && ownerId ? draftMatter(matterIndex, activeReference) : undefined;
  const editable = cited && rawSnapshot ? editableMatter(cited, rawSnapshot) : undefined;
  const personalMode = mode === 'personal';
  const canShowRail = personalMode && personalPage === 'chat' && !personalSearchOpen && !welcomeStep &&
    assistantPage && !!ownerId && view?.session.id === ownerId && !workbenchOpen && !showingCapability;
  const showRail = canShowRail && railOpen;
  // Archived sessions cannot be entered, so they never count as something to open.
  const workEmpty = mode === 'work' && enterableWorkSessions(workScope?.sessions ?? []).length === 0;
  const collapsed = personalMode ? !assistantNav : sidebarHidden;
  // The full rail can collapse without changing either product mode.
  const modeSwitch = (
    <ProductModeSwitch
      mode={botsOpen ? 'bots' : mode}
      botsAvailable={botsAvailable}
      personalDisabled={!prefs.assistantEnabled}
      personalHint="个人助理已在设置中停用"
      pendingDecisions={decisionFeed.status === 'unavailable' ? undefined :
        (decisionFeed.count ?? 0) + (personalScope?.continuity?.filter(p => p.status === 'proposed').length ?? 0)}
      decisionsUnavailable={decisionFeed.status === 'unavailable'}
      onOpenDecisions={personalMode ? () => showPersonalPage('matters') : undefined}
      onChange={changeEntry}
    />
  );
  function showPersonalPage(page: PersonalDestination, target?: string) {
    if (modeRef.current !== 'personal') return;
    setPersonalPage(page);
    setMaterialsFor(undefined);
    setPersonalSearchOpen(false);
    setFinder(undefined);
    setSessionMenuOpen(false);
    setWorkbenchOpen(false);
    if (page === 'matters') {
      setRailTab('matters');
      setBrowseKey(undefined);
    }
    const live = rawSnapshotRef.current?.assistantId;
    setCompanionFocus(target && live ? { owner: live, id: target } : undefined);
    if (page !== 'chat') {
      deliveryReader.current?.close();
      setTextJump(undefined);
      setReportLocation(undefined);
    }
  }
  function openCompanionChat(item?: Preparation | Goal) {
    if (!ownerId || modeRef.current !== 'personal' || ownerId !== selectedRef.current ||
      rawSnapshotRef.current?.assistantId !== ownerId) return;
    if (replying.live.current) {
      showPersonalPage('chat');
      setSessionNotice('正在单独回复，请先发送或回到原稿。');
      return;
    }
    showPersonalPage('chat');
    setGoalRequest(undefined);
    if (!item) {
      setCreatingGoalFor(ownerId);
      return;
    }
    if ('sessionId' in item && item.state !== 'adopted') return;
    setCreatingGoalFor(undefined);
    setReportLocation(undefined);
    if ('sessionId' in item) setTextJump({ owner: ownerId, id: 'companion-adoption-' + item.id, textOnly: true });
    updateTaskRef(ownerId);
    updateCompanionRef(ownerId, companionReference(item));
    focusPersonalDraft();
  }
  function openCompanionTarget(target: string) {
    if (companion.view?.goals.some(item => item.id === target) ||
      companion.view?.preparations.some(item => item.id === target && item.state === 'adopted'))
      showPersonalPage('matters', target);
    else if (companion.view?.preparations.some(item => item.id === target && item.state === 'ready'))
      showPersonalPage('prepared', target);
    else setSessionNotice('这件事暂时无法查看。');
  }
  function showPersonalRail(tab: 'matters' | 'files' | 'history', key?: string) {
    if (modeRef.current !== 'personal' || !ownerId || rawSnapshotRef.current?.assistantId !== ownerId) return;
    setWorkbenchOpen(false);
    setRailTab(tab);
    setBrowseKey(key);
    setRailOpen(true);
  }
  function browseMatter(key?: string, leaveReport = false) {
    if (!key || !matterIndex.byKey.has(key)) {
      setSessionNotice('暂时无法查看这件事');
      return;
    }
    if (leaveReport) setReportLocation(undefined);
    showPersonalRail('matters', key);
  }
  function focusPersonalDraft() {
    if (!ownerId || modeRef.current !== 'personal' || selectedRef.current !== ownerId) return;
    if (!dockAssistantOnEntry()) setRailOpen(false);
    setFocusVersions(v => ({ ...v, [ownerId]: (v[ownerId] || 0) + 1 }));
  }
  // Only a deliberate choice in the list, pending strip, search or composer can change the target.
  function chooseMatter(key: string) {
    if (replying.active) {
      if (key !== activeReference) setSessionNotice('正在单独回复，请先发送或回到原稿。');
      else focusPersonalDraft();
      return;
    }
    const group = matterIndex.byKey.get(key);
    if (!group || !ownerId || modeRef.current !== 'personal' || selectedRef.current !== ownerId ||
      rawSnapshotRef.current?.assistantId !== ownerId) {
      setSessionNotice('暂时无法查看这件事');
      return;
    }
    if (group.key.startsWith('matter:')) {
      const scope = scopeSnapshot(rawSnapshotRef.current, 'personal');
      if (matterReferenceIssue(scope, group.id)) {
        if (scope?.unavailableMatterIds?.includes(group.id)) {
          browseMatter(group.key);
          setSessionNotice('部分资料授权已变化，这件事暂时只能查看。');
        } else setSessionNotice('暂时无法查看这件事');
        return;
      }
    }
    browseMatter(group.key, true);
    showPersonalPage('chat');
    updateCompanionRef(ownerId);
    updateTaskRef(ownerId, draftKey(group));
    focusPersonalDraft();
  }
  function answerQuestion(decision: PersonalDecision, text = '') {
    const issue = matterReferenceIssue(scopeSnapshot(rawSnapshotRef.current, 'personal'), decision.matterId ?? '');
    if (!ownerId || !view || modeRef.current !== 'personal' || selectedRef.current !== ownerId ||
        rawSnapshotRef.current?.assistantId !== ownerId || !decision.matterId || issue ||
        !canDraftAnswer(decision) || decisionFeed.status !== 'ready' || !decisionFeed.decisions?.includes(decision) ||
        (text && !decision.choices.some(choice => choice.label === text))) {
      setSessionNotice('待办或权限已变化，请重新查看。');
      return;
    }
    if (replying.active) {
      if (matchingQuestion(replying.active.target, decisionFeed) !== decision)
        return setSessionNotice('正在单独回复，请先发送或回到原稿。');
    } else if (!replying.start(attachmentProject(view.session), {
      kind: 'answer', id: decision.id, token: decision.token, matterId: decision.matterId,
    }, text)) return;
    setReportLocation(undefined);
    setFollowupId(undefined);
    setBrowseKey('matter:' + decision.matterId);
    showPersonalPage('chat');
    focusPersonalDraft();
  }
  function currentFileReply(reference: string, reportId: string) {
    const scope = scopeSnapshot(rawSnapshotRef.current, 'personal');
    const target = scope && resolveDraftDelivery(reference, scope.tasks);
    if (!scope || !target || !reports || ownerId !== scope.assistantId) return;
    const task = scope.tasks.find(t => t.id === target.taskId);
    if (!task || (task.matterId && matterReferenceIssue(scope, task.matterId))) return;
    const exact = task.files.find(f => f.path === target.file.path && f.version === target.file.version &&
      f.sessionId === target.file.sessionId);
    return exact && reportFileEntry(reports, task, exact, reportId);
  }
  function openPersonalFile(task: Task | undefined, file?: TaskFile, reportId?: string) {
    if (!task || !file || !ownerId || !matterIndex.byTask.has(task.id)) {
      setSessionNotice('暂时无法查看这版交付文件。');
      return;
    }
    setRailOpen(false);
    if (personalPage !== 'chat' || personalSearchOpen) {
      showPersonalPage('chat');
      setPendingPersonalFile({ owner: ownerId, task: task.id, file, report: reportId });
    } else if (!deliveryReader.current?.onFile(task, file, reportId)) setSessionNotice('暂时无法查看这版交付文件。');
  }
  function inspectSession(id: string) {
    if (modeRef.current !== 'work' || inAssistantProjectRef.current || !policy.current.workIds.has(id)) return;
    const item = snapshot!.sessions.find((s) => s.id === id);
    if (!item || item.parentId !== selectedId) return select(id);
    visit(chatTab(id, !isSideChat(item)));
  }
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
  const canSwitchProject = independentChat(selected);
  function renderChat(current: View, side = false) {
    const id = current.session.id,
      assistantChat = current.session.kind === 'assistant';
    const mainPersonal = !side && assistantChat && personalMode && id === ownerId;
    const reviewPermission = mainPersonal && companion.view?.owner === id && !welcomeStep
      ? reviewGrant(companion.view, railGroups) : undefined;
    const reviewGroup = reviewPermission && railGroups.find(group => reviewGrant(companion.view!, [group]));
    const turn = modelTurn.current;
    const chatRequest = turn?.owner === id && turn.profile === current.session.profileId &&
      turn.revision === companion.view?.revision && companion.view.profiles.some(p =>
        p.id === turn.profile && p.identity === turn.identity) ? turn.requestId : undefined;
    const searching = mainPersonal && personalSearchOpen && welcomeStep !== 'questionnaire';
    const questionnaire = mainPersonal && welcomeStep === 'questionnaire';
    // A completed handoff card can outlive its request. Never apply its
    // status to the next message or a different owner.
    const operation = mainPersonal ? snapshot?.freefallActivity : undefined;
    const anchor = operation && freefallMessage(operation, current.messages);
    const personalOperation = operation && anchor && !anchor.priorWorkspace &&
      current.messages.findLast(m => m.role === 'user') === anchor ? operation.phase : undefined;
    const reply = mainPersonal ? replying.active : undefined;
    const ref = mainPersonal ? activeReference : undefined;
    const group = draftMatter(matterIndex, ref);
    const referenceIssue = ref?.startsWith('matter:') ? matterReferenceIssue(snapshot, ref.slice(7)) : undefined;
    const deliveryRef = ref?.startsWith('delivery:');
    const draftDeliveryRef = deliveryRef ? resolveDraftDelivery(ref, snapshot!.tasks) : undefined;
    const referenceTitle = !ref ? undefined : referenceIssue ?? (deliveryRef
      ? draftDeliveryRef?.file.path.split('/').pop() ?? '交付快照已失效，请移除'
      : group ? matterLabel(group) : '暂时无法查看这件事，请移除引用');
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
    const referenceInvalid = !!ref && (!!referenceIssue || (deliveryRef ? !draftDeliveryFile : !group));
    const question = reply && matchingQuestion(reply.target, decisionFeed);
    const held = !reply && mainPersonal && replying.continued?.kind === 'answer' ? replying.continued : undefined;
    const continuing = held && (!ref || ref === 'matter:' + held.matterId) && !matterReferenceIssue(snapshot, held.matterId)
      ? matchingQuestion(held, decisionFeed) : undefined;
    const replyIssue = reply && (attachmentProject(current.session) !== reply.project ?
      '资料位置已变化，请回到原稿重新选择。' : referenceInvalid ? '引用已不可用，请重新选择。' :
      reply.target.kind === 'file' ? currentFileReply(reply.target.reference, reply.target.reportId) ?
        undefined : '这版文件暂时无法引用。' :
      question ? undefined : decisionFeed.status === 'loading' ? '正在核对待办…' : '待办已变化，请重新查看。');
    const leaveReply = () => { replying.close(); focusPersonalDraft(); };
    const citation = reply?.target.kind === 'file' && !replyIssue && draftDeliveryFile && draftDeliveryTask ?
      fileCitation(draftDeliveryTask, draftDeliveryFile, reply.target.reportId, matterIndex.byTask.get(draftDeliveryTask.id),
        reports, reportTimes) : undefined;
    const originalFile = citation?.original;
    const hasPriorDraft = !!((drafts[id] ?? current.session.draft) || attachments[id]?.length || quotes[id] || taskRefs[id] ||
      (mainPersonal && companionDraftRef));
    const reading = !replyIssue && draftDeliveryFile && draftDeliveryTask && reports &&
      (!reply || (reply.target.kind === 'file' && reply.target.reference === ref && reply.target.reportId)) ?
        reportFileEntry(reports, draftDeliveryTask, draftDeliveryFile,
          reply?.target.kind === 'file' ? reply.target.reportId : undefined) : undefined;
    const referenceMeta = draftDeliveryFile ? fileReferenceLabel(
      fileVersionLabel(draftDeliveryFile, draftDeliveryVersions), citation?.label, reading, personalCall.notice,
    ) : undefined;
    const ordinary = !side && current.session.kind === 'chat' && !current.session.taskId;
    const workRoot = ordinary && mode === 'work' && waitOwner === id && selected?.id === id &&
      isWaitOwner(current.session) && isWaitOwner(selected) && current.session.workspace === selected.workspace &&
      current.session.permission === selected.permission;
    const workflow = ordinary && mode === 'work' && workStudio && selected?.id === id
      ? workPreview(current, prefs.nextStepCard) : undefined;
    const chatTabs = !side && !mainPersonal && <ChatTabs trace={traceSession?.id === id} onChange={(v) => setTraceSession(v ? { id } : undefined)} />;
    const traceOpen = !mainPersonal && !side && traceSession?.id === id;
    const currentMode =
      current.session.agentModeDefinition ?? snapshot!.modes?.find((m) => m.id === current.session.agentMode);
    const canPickAction =
      ordinary &&
      !current.session.archived &&
      currentMode &&
      !!currentMode.actions?.length;
    async function submitFollowup(request: PersonalContinuityRequest) {
      const scope = scopeSnapshot(rawSnapshotRef.current, 'personal');
      if (modeRef.current !== 'personal' || selectedRef.current !== id ||
          scope?.assistantId !== request.ownerId || !scope.continuity?.some(
            p => p.id === request.id && p.token === request.token))
        throw Error('跟进范围已变化。');
      try { await bridge.personalContinuity(request); }
      finally { await refresh(); }
    }
    const editingWatch = watchEdit?.owner === id ? watchEdit : undefined;
    const canAddPersonal = mainPersonal && !reply && !searching && !welcomeStep && !!companionProps && !editingWatch &&
      !companionDraftRef && !taskRefs[id] && !quotes[id] && creatingGoalFor !== id && !materials;
    const canPickMaterials = canAddPersonal && !attachments[id]?.length;
    const greeting = mainPersonal && canAddPersonal && !companionEntries.length && !timelineRows.size && !current.session.error &&
      !current.session.quota && !reviewPermission && !materialsFor && !modelGrantNotice && !current.session.archived;
    const empty =
      (ordinary || greeting) &&
      !current.session.archived &&
      current.session.status === 'idle' &&
      !current.messages.length &&
      !current.delta &&
      !current.pending.length &&
      !current.queue.length &&
      !current.unresolved?.length;
    const locateReference = mainPersonal ? () => {
      if (deliveryRef) openPersonalFile(draftDeliveryTask, draftDeliveryFile,
        reply?.target.kind === 'file' && reply.target.reference === ref ? reply.target.reportId : undefined);
      else browseMatter(group?.key);
    } : undefined;
    const openPlan = current.session.kind === 'chat' && mode === 'work' ? (version: string) => {
      if (modeRef.current !== 'work' || !policy.current.workIds.has(id) || selectedRef.current !== selectedId) return;
      visit(workTab(id, { tab: 'plan', messageId: version }));
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('[data-plan-view="' + CSS.escape(version) + '"]')?.focus({ preventScroll: true });
      });
    } : undefined;
    return (
      <OpenWorkPlan.Provider value={openPlan}>
      <RecoveredQuestionContext.Provider value={mainPersonal && id === ownerId ? decisionFeed : undefined}>
      <OutgoingContext.Provider value={mainPersonal && companionProps ? { ...companionProps, cards: outgoingByReply,
        receiptExtra: receiptId => <PersonalReplyWatch view={companionProps.view} run={companion.run} receiptId={receiptId}/> } : undefined}>
      <div
        inert={!side && workStudio && narrowWork && workbenchOpen && !finder || undefined}
        data-visible-session={id}
        className={
          'pi-chat-area' +
          (side ? ' pi-side-chat' : '') +
          (assistantChat ? ' pi-manager-chat' : '') +
          (ordinary ? ' pi-ordinary-chat' : '') +
          (traceOpen ? ' pi-showing-trace' : empty ? ' pi-start-chat' : '')
        }
      >
        {traceOpen && (workStudio && ordinary && id === selectedId ? <div className="work-nav">{chatTabs}</div> : chatTabs)}
        {!side && finder?.id === id && (
          <ConversationFinder
            key={JSON.stringify([id, current.session.workspace, finder.version])}
            view={current}
            initialQuery={finder.term}
            initialMessageId={finder.messageId}
            startInFile={finder.startInFile}
            onRevealChat={() => {
              setMaximized(false);
              setTraceSession(undefined);
              if (modeRef.current === 'work' ? narrowWork : !dockAssistantOnEntry()) setWorkbenchOpen(false);
            }}
            onProjectMatch={(match) => {
              setFileSpot(match);
              if (match && selectedRef.current === id) {
                setMaximized(false);
                visit(workTab(id, { tab: 'files', path: match.path }));
              }
            }}
            onClose={closeFinder}
          />
        )}
        {traceOpen && <TraceView key={id} sessionId={id} initialMessage={traceSession?.messageId} />}
        {!side && !traceOpen && activeReport && activeReport.owner === id && (
          <div className="pi-report-location" role="status">
            <button type="button" onClick={() => browseMatter(activeReport.key, true)}>
              <Icon name="back" size={14} />返回原事项
            </button>
            <span>{activeReport.title} · {activeReport.version ? '第 ' + activeReport.version + ' 版' : '交付汇报'}</span>
            <button type="button" aria-label="退出汇报定位" onClick={() => setReportLocation(undefined)}>×</button>
          </div>
        )}
        {mainPersonal && snapshot?.freefallSession &&
          <FreefallSessionDock ownerId={id} grant={snapshot.freefallSession}/>}
        {mainPersonal && snapshot?.freefallActivity &&
          <FreefallControls key={snapshot.freefallActivity.token} ownerId={id} activity={snapshot.freefallActivity}
            messages={current.messages} call={personalCall} />}
        {questionnaire && companionProps && <div className="companion-welcome-slot" data-step={welcomeStep}>
          <CompanionWelcome key={id} {...companionProps} onClose={focusPersonalDraft} />
        </div>}
        {searching && <CompanionSearch records={searchRecords} onLocate={locatePersonalText}
          onClose={() => { setPersonalSearchOpen(false); focusPersonalDraft(); }} />}
        {!searching && !questionnaire && <DeliveryReader reports={mainPersonal ? reports : undefined}
          readerRef={mainPersonal ? deliveryReader : undefined}
          onOpenTable={workStudio && ordinary && id === selectedId && !side ? selection => visit(workTab(id, selection)) : undefined}
          voiceBar={mainPersonal && personalCall.active ? <VoiceBar call={personalCall} floating/> : undefined}
          onVoiceFile={mainPersonal?personalCall.setReader:undefined}
          onAsk={mainPersonal ? focusPersonalDraft : undefined}
          onSupplement={mainPersonal && !reply ? matter => chooseMatter('matter:' + matter) : undefined}
          onAskVersion={mainPersonal && !reply ? (task, file, reportId) => {
            const reference = draftDelivery(task.id, file);
            if (modeRef.current !== 'personal' || selectedRef.current !== id || !currentFileReply(reference, reportId)) {
              setSessionNotice('暂时无法引用这版文件。');
              return false;
            }
            return replying.start(attachmentProject(current.session), { kind: 'file', reportId, reference });
          } : undefined}
          readOnly={!!current.session.archived}>
        <SideChatHistory key={side ? id : undefined} active={side && !viewingChild}
          view={current} parent={side ? view : undefined} sessions={snapshot!.sessions}>
        {messageView => (
        <Conversation
          act={act}
          workReview={workStudio && ordinary && id === selectedId && !side ? {
            active: workbenchOpen ? currentTool?.tab : undefined,
            daily: prefs.displayMode === 'daily',
            checks: inspectCheck,
            preview: (path) => visit(workTab(id, { tab: 'render', previewPath: path })),
          } : undefined}
          onTrace={ordinary && !side ? (messageId) => setTraceSession({ id, messageId }) : undefined}
          onDraft={
            current.session.archived
              ? undefined
              : (text) => {
                  // Viewing progress never sends a message or edits the draft.
                  if (assistantChat && isTaskProgressEntry(text)) {
                    showPersonalRail('matters');
                    return;
                  }
                  appendDraft(id, text, current.session.draft);
                }
          }
          plainTextInput={prefs.plainTextInput}
          expandTools={snapshot!.settings.desktop?.expandTools}
          view={mainPersonal && receiptTimeline ? { ...messageView, messages: receiptTimeline.messages } : messageView}
          personalMainChat={mainPersonal}
          companionTimeline={mainPersonal && companionMessages ? {
            messages: companionMessages,
            render: messageId => {
              const roster = messageId.startsWith('roster:') && companionProps?.view.rosterOnce?.find(row=>'roster:'+row.id===messageId);
              if(roster && companionProps)return <div data-message-id={messageId} id={'msg-'+messageId}>
                <PersonalRosterOnceCard view={companionProps.view} run={companion.run} item={roster}/>
              </div>;
              const item = invitations.get(messageId);
              if (item && companionProps) {
                const {view, run} = companionProps;
                const support = () => openSettings({section:'应用与服务'});
                const key = item.outgoingAnchor ?? item.anchor;
                const draft = outgoingByReply.get(key);
                const original = key !== item.anchor ? outgoingByReply.get(item.anchor)?.receipt : undefined;
                const target = {kind:'invitation' as const, id:item.id};
                const held = view.matterPauses?.some(p => p.target.id === item.id && p.phase !== 'resumed' && p.phase !== 'closed');
                const extra = (receiptId:string) => <PersonalReplyWatch view={view} run={run} receiptId={receiptId}/>;
                const outgoing = draft && <CompanionOutgoing key={key} view={view} run={run} card={draft}
                  receiptExtra={extra} reviewDetails={item.changes?.length && draft.draft.body === item.body
                    ? <PersonalInvitationChanges changes={item.changes} unchangedLocation={item.location}/> : undefined}/>;
                return <article className="watch-message" data-message-id={messageId} id={'msg-'+messageId}>
                  <WatchAuthor at={item.at}/>
                  <div className="watch-content">
                    {original && extra(original.id)}
                    {held && draft?.receipt && <CompanionOutgoing key={key} view={view} run={run} card={draft}/>}
                    {!held && <PersonalInvitationCard item={item} run={run} outgoing={outgoing}
                      canInspectEvidence onVoiceInput={personalCall.active ? undefined :
                        () => personalCall.startInvitation({id:item.id,version:item.version})}/>}
                    {(held || (draft?.receipt && view.replyWatches?.some(row => row.receiptId===draft.receipt?.id &&
                      ['waiting','received','reschedule','paused'].includes(row.state)))) &&
                      <PersonalMatterPauseButton view={view} run={run} target={target}
                        settings={support} paused={!!held}/>}
                  </div>
                </article>;
              }
              const card = watchRows.get(messageId);
              if (card?.type === 'once') return <article id={'msg-' + messageId} data-message-id={messageId} className="watch-once">
                <PersonalFollowups ownerId={id} plans={[card.plan]} selected={card.plan.id}
                  show={setFollowupId} inline submit={submitFollowup}/>
              </article>;
              if (card && companionProps) return <WatchConversation card={card} view={companionProps.view} run={companion.run}
                gallery={gallery} settings={section => openSettings({ section })}
                onOpen={watchId => showPersonalPage('matters', watchId)}
                close={() => dismissWatchAsk()}
                once={targets => {
                  if (card.type !== 'ask') return;
                  if (!canPickMaterials || overlayRef?.owner === id || (draftValues.current[id] ?? current.session.draft)?.trim()) {
                    setSessionNotice('请先处理输入框里的草稿或引用。');
                    return;
                  }
                  dismissWatchAsk();
                  setOnceTargets(targets.length ? targets : undefined);
                  setMaterialsFor(id);
                  updateDraft(id, '仅核对这一次的资料。原要求为「' + card.request.title + '」');
                  focusPersonalDraft();
                }}
                revise={item => {
                  if (!canPickMaterials || overlayRef?.owner === id || materialsFor === id ||
                      (draftValues.current[id] ?? current.session.draft)?.trim()) {
                    setSessionNotice('请先处理输入框里的草稿或引用。');
                    return;
                  }
                  setWatchEdit(item);
                  focusPersonalDraft();
                }}/>;

              const status = progressTimeline?.cards.get(messageId);
              if (status) return <PersonalMatterStatus card={status} onQuote={chooseMatter}
                onOpen={browseMatter} onFile={openPersonalFile} />;
              const entry = companionEntriesById.get(messageId);
              if (entry?.kind === 'alert' && entry.alert.preference && ownerId)
                return <PreferenceReceipt key={entry.id + ':' + entry.alert.preference.version}
                  id={entry.id} owner={ownerId} alert={entry.alert} />;
              return entry && companionProps ? <CompanionTimelineCard entry={entry} run={companionProps.run} onView={openCompanionTarget} onGoal={openCompanionChat} /> : undefined;
            },
          } : undefined}
          handoffCards={mainPersonal ? receiptTimeline?.cards : undefined}
          renderHandoff={mainPersonal ? task => <HandoffReceipt task={task}
            browse={() => browseMatter('matter:' + task.matterId, true)}
            stopFollowup={async () => {
              const live = scopeSnapshot(rawSnapshotRef.current, 'personal');
              const version = task.handoff?.controlVersion;
              if (!version || modeRef.current !== 'personal' || live?.assistantId !== id ||
                  !live.tasks.some(t => t.handoff?.controlVersion === version &&
                    t.id === task.id && t.sessionId === task.sessionId && t.matterId === task.matterId))
                throw Error('交接状态已变化，请重新核对。');
              await window.friendPi.assistantWork({ op: 'stopHandoff', ownerId: id, itemId: task.matterId,
                taskId: task.id, sessionId: task.sessionId, version });
              void refresh();
            }}/> : undefined}
          readingMemory={mainPersonal ? personalReading : ordinary && !side ? workReading.forSession(id) : undefined}
          reportReceipts={assistantChat ? reports : undefined}
          reportJump={!side && !traceOpen ? activeReport?.owner === id ? activeReport :
            textJump?.owner === id && canLocate(textJump.id) ? textJump : undefined : undefined}
          onReportMissing={() => {
            setTextJump(undefined);
            setReportLocation(undefined);
            setError('未能定位这份汇报，请返回原事项检查历史版本。');
          }}
          onQuote={(message, text) => quote(current, message, text)}
          answerVisualScope={mainPersonal ? { surface: 'personal', conversationId: id } :
            ordinary && !current.session.archived && !inAssistantProjectRef.current ? { surface: 'work', conversationId: id } : undefined}
          onVisualQuote={reference => quoteVisual(id, reference)}
          onModelSettings={() => openSettings('model')}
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
          onFork={!assistantChat && !side && !current.session.projectDiagnosis ? (message, asSide) => void fork(id, message.entryId, asSide) : undefined}
          onPromote={side && !viewingChild && isSideChat(current.session) && !current.session.archived
            ? () => void promoteSide(current.session) : undefined}
          allowSideFork={false}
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
          onOpenFile={(path, messageId, line) => {
            const delivery = assistantChat && messageId ? reports?.get(messageId)?.[0]?.presentation : undefined;
            // A link in a frozen receipt must resolve through that receipt's own archived files.
            const file = delivery ? personalDeliveryFile(delivery, path) :
              reportedFile(current, snapshot!.tasks, path, messageId);
            if (!file) {
              setSessionNotice('暂时无法查看这版交付文件。');
              return;
            }
            if (assistantChat) {
              const task = delivery?.build.task ?? snapshot!.tasks.find(t => t.sessionId === file.sessionId);
              const exact = task?.files.find(saved => saved.sessionId === file.sessionId &&
                saved.path === file.path && saved.version === file.version);
              openPersonalFile(task, exact, messageId && reports?.has(messageId) ? messageId : undefined);
              return;
            }
            if (workStudio && !side && openWorkPdf(file.sessionId, file.path, file.version)) return;
            if (file.sessionId !== id) void refreshView(file.sessionId);
            openFile(file.sessionId, file.path, file.version, line);
          }}
          onOpenUrl={(url) => void followLink(id, url).catch((e) => setError(messageError(e)))}
          onNewProject={!side && !assistantChat ? () => beginCreation(undefined, true) : undefined}
          sessions={snapshot!.sessions}
          onSelectSession={mainPersonal ? undefined : inspectSession}
          renderCompanionReference={mainPersonal ? reference => {
            const item = resolveCompanionReference(companion.view, reference);
            return <button type="button" className="pi-quoted-task" disabled={!item}
              title="查看事项" onClick={() => item && openCompanionTarget(item.id)}>
              <Icon name="reply" size={14} />{item ? item.title : '引用事项暂不可查看'}
              {item?.version !== reference.version && item && ' · 第 ' + reference.version + ' 版'}
            </button>;
          } : undefined}
          renderReference={mainPersonal ? reference => {
            const target = historicalMatter(matterIndex, reference);
            return (
              <button type="button" className="pi-quoted-task"
                onClick={() => browseMatter(target?.key)}>
                <Icon name="reply" size={14} />
                {target ? matterLabel(target) : '暂时无法查看这件事'}
              </button>
            );
          } : undefined}
          renderExtra={
            assistantChat
              ? (message) => {
                  if (mainPersonal && snapshot?.freefallActivity && message.role === 'user')
                    return <FreefallMessageSlot message={message} />;
                  const items = reports?.get(message.id);
                  return items?.length ? (
                    <>
                    <PersonalReportFiles
                      reportId={message.personalDelivery?.id === message.id ? message.id : undefined}
                      items={items}
                      openSource={(url) => void followLink(id, url).catch((e) => setError(messageError(e)))}
                    />
                    <DeliveryBodies message={message} cards={items} />
                    {mainPersonal && message.id === firstDelivery && companionProps?.view.owner === id &&
                      <FirstDeliveryOffer {...companionProps} onBudget={() => openSettings({ section: '主动工作' })} />}
                    </>
                  ) : null;
                }
              : workflow ? message => message.id === current.messages.at(-1)?.id &&
                <WorkDraftCard key={message.id} id={id} reply={message.id} initial={workflow}
                  onLibrary={() => setSkillsOpen(true)} /> : undefined
          }
        />
        )}
        </SideChatHistory>
        </DeliveryReader>}
        {workStudio && !side && workPdf}
        {empty && !traceOpen && (
          <div className="pi-start-welcome">
            <h1>{mainPersonal ? <>
              {companionProps?.view.prefs.name && <>{companionProps.view.prefs.name}，</>}想让我帮你做什么？
            </> : '这次想完成什么？'}</h1>
          </div>
        )}
        {empty && !traceOpen && workStudio && canSwitchProject && (
          <StartProjectPicker key={id} session={current.session} sessions={snapshot!.sessions}
            change={async (session, next) => {
              try { await switchProject(session, next); }
              catch (error) { setError(messageError(error)); }
            }} browse={setProjectDialog} />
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
        {workRoot && !traceOpen && <WaitResults view={current} />}
        {!questionnaire && (current.session.archived ? (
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
            workCall={workStudio && ordinary && !side && !voiceOnPanel && id===selectedId ? workCall : undefined}
            compactWork={workStudio && ordinary && id === selectedId}
            onPreviewRewind={workStudio && !side && ordinary && id === selectedId && terminalState === 'closed' &&
              !isBusy(current) ? message => setRewind({ session: current.session, message }) : undefined}
            onInspectCheck={workStudio && ordinary && id === selectedId ? inspectCheck : undefined}
            workRoot={workRoot && selected?.status === 'idle' && !selected.quota}
            onSelectSession={mainPersonal ? undefined : inspectSession}
            key={JSON.stringify([id, current.session.workspace])}
            allowSuggestions={
              !workflow &&
              !side &&
              !settingsOpen &&
              !connectionOpen &&
              !palette &&
              !handoff &&
              !selected?.isChild &&
              !maximized &&
              !current.session.taskId &&
              ((ordinary && !current.session.managed) || assistantChat)
            }
            side={side}
            view={current}
            personalMain={mainPersonal}
            onPersonalGoal={canAddPersonal ? () => openCompanionChat() : undefined}
            onPersonalMaterials={canPickMaterials ? () => { setOnceTargets(undefined); setMaterialsFor(id); } : undefined}
            personalOperation={personalOperation}
            onQuestionSettings={() => openSettings({ section: '通用', anchor: '倒计时后自动代答' })}
            onComputerSettings={mainPersonal && snapshot?.computerPaused ?
              () => openSettings({ section: '助理工具', anchor: '电脑操作' }) : undefined}
            personalCall={mainPersonal&&voiceOwner?personalCall:undefined}
            personalStatus={mainPersonal && !traceOpen && <div className="pa-handling">
              {!reply && overlayRef?.owner === id && <OverlayReference key={overlayRef.reference.id}
                reference={overlayRef.reference} remove={() => {
                  void bridge.removeOverlayReference(id, overlayRef.reference.id).catch(() => {});
                  setOverlayRef(undefined);
                }}/>}
              {preferenceConflict && <div className="companion-model-request" role="alert">
                <span>先移除引用和附件，再修改关注偏好。</span>
                <button type="button" className="pi-button" onClick={() => setEditingPreferenceFor(undefined)}>继续原对话</button>
              </div>}
              {!searching && !welcomeStep && !current.messages.slice(-1).some(m =>
                m.workDesk?.kind === 'quote' && m.workDesk.row.card.state === 'route') && <PersonalFeeRequest
                key={JSON.stringify([id, current.session.profileId, current.session.personalQuotaUntil])}
                session={current.session} settings={snapshot!.settings} />}
              {!searching && !welcomeStep && companionProps && (reviewPermission || modelGrantNotice?.owner === id) &&
                <PersonalAccessRequest key={JSON.stringify([id, reviewGroup?.key, companionProps.view.revision,
                  companionProps.view.mainProfileId, modelGrantNotice?.profile])}
                  view={companionProps.view} settings={snapshot!.settings}
                  review={reviewPermission && { title: reviewGroup?.title || '这件事', missing: reviewPermission.missing }}
                  chatRequest={chatRequest} selecting={!!materials || materialsFor === id}
                  pick={canPickMaterials ? () => { setOnceTargets(undefined); setMaterialsFor(id); } : undefined}
                  manage={() => openSettings({ section: '外部模型' }, reviewPermission?.profile ?? modelGrantNotice?.profile)}
                  keep={() => { setModelGrantNotice(undefined); focusPersonalDraft(); }} />}
              {!reply && !searching && !welcomeStep && companionProps && <>
                {editingWatch && <WatchRevision view={companionProps.view} run={companion.run} edit={editingWatch}
                  text={drafts[id] ?? current.session.draft ?? ''}
                  back={() => { setWatchEdit({ ...editingWatch, text: undefined }); focusPersonalDraft(); }}
                  close={saved => {
                    if (saved && editingWatch.text === draftValues.current[id]?.trim()) updateDraft(id, '');
                    setWatchEdit(previous => previous === editingWatch ? undefined : previous);
                    focusPersonalDraft();
                  }}/>}
                {companionDraftRef && (!companionDraftItem || companionDraftItem.version !== companionDraftRef.version) &&
                <div className="companion-draft-issue" role="status">
                  <span>{companionDraftItem ? '引用版本已更新' : '引用事项暂不可查看'}</span>
                  {companionDraftItem && <button type="button" className="pi-button" onClick={() =>
                    openCompanionChat(companionDraftItem)}>引用最新版本</button>}
                  {!companionDraftItem && <button type="button" className="pi-button" onClick={() => updateCompanionRef(id)}>移除引用</button>}
                </div>}
                {companionProps.view.matterPauses?.some(p => p.target.kind !== 'invitation') &&
                  <PersonalMatterPauseCards view={companionProps.view} run={companion.run}
                    target={companionProps.view.matterPauses.find(p => p.target.kind !== 'invitation')?.target}
                    settings={() => openSettings({section:'应用与服务'})}/>}
                <CompanionChat key={id} {...companionProps} item={companionDraftItem} createGoal={creatingGoalFor === id}
                  goalRequest={goalRequest?.owner === id ? goalRequest : undefined} onGoalHandled={() => setGoalRequest(undefined)}
                  materials={(materials || (canPickMaterials && materialsFor === id)) &&
                    <CompanionMaterials view={companionProps.view} run={companion.run}
                    targets={materialsFor === id ? onceTargets : undefined}
                    settings={snapshot!.settings} chatRequest={chatRequest}
                    onClose={() => setMaterialsFor(undefined)} selection={materials} onSelect={chooseMaterials}
                    onSettings={() => openSettings({ section:'应用与服务' })}
                    onManual={() => { setSessionNotice('可直接补充文字或添加附件。'); focusPersonalDraft(); }} />}
                  onDismiss={() => {
                    setGoalRequest(undefined);
                    if (creatingGoalFor === id) setCreatingGoalFor(undefined);
                    else updateCompanionRef(id);
                    focusPersonalDraft();
                  }} />
              </>}
              {!!snapshot!.continuity?.length && (!reply || !!followupId) && (
                <PersonalFollowups ownerId={id} plans={snapshot!.continuity.filter(plan => !anchoredOnce(plan))}
                  selected={followupId} show={setFollowupId} submit={submitFollowup} />
              )}
              {reply ?
              <PersonalReplyPrompt reply={reply} question={question} unavailable={replyIssue}
                hasDraft={hasPriorDraft}
                fill={text => { replying.change({ text }); focusPersonalDraft(); }} close={leaveReply} /> :
              continuing ? <ChoiceReminder question={continuing}
                busy={decisionFeed.status !== 'ready' || decisionFeed.refreshing}
                fill={text => answerQuestion(continuing, text)} later={() => replying.remember()} /> : <>
              <PersonalStatusStrip ownerId={id} reference={ref} feed={decisionFeed} groups={railGroups}
                onAnswer={answerQuestion}
                supplying={supply.pendingSupply()?.decisionId}
                onQuote={matterId => chooseMatter('matter:' + matterId)}
                onPick={async decision => {
                  try {
                    const canPick = () => {
                      if (!decision.matterId) return true;
                      const scope = scopeSnapshot(rawSnapshotRef.current, 'personal');
                      if (!matterReferenceIssue(scope, decision.matterId)) return true;
                      setSessionNotice(scope?.unavailableMatterIds?.includes(decision.matterId)
                        ? '部分资料授权已变化，请重新选择事项。' : '暂时无法查看这件事');
                      return false;
                    };
                    if (!canPick()) return;
                    const token = modeToken.current;
                    const originalRef = taskRefsLive.current[id];
                    const paths = await bridge.pickFiles(id);
                    if (!paths.length) return;
                    const { decisions } = await bridge.personalTasks({ op:'decisions', ownerId:id });
                    if (token !== modeToken.current || rawSnapshotRef.current?.assistantId !== id ||
                      modeRef.current !== 'personal' || originalRef !== taskRefsLive.current[id] || !canPick()) return;
                    const live = decisions.find(d => d.id === decision.id && d.token === decision.token);
                    if (!live || live.state !== 'pending' || live.kind !== 'missing' ||
                        currentAttachments.current[id] !== attachments[id])
                      return setSessionNotice('待办或附件已变化，请重新核对。');
                    const files = mergeDraftPaths(attachmentProject(current.session), [...(attachments[id] ?? []), ...paths]);
                    if (files.length > 8) return setSessionNotice('一次最多补 8 份文件。');
                    if (!supplyPairs(live,files))
                      return setSessionNotice('请按待补清单选择同名文件，或放回对应的文件夹。');
                    if (decision.matterId) chooseMatter('matter:' + decision.matterId);
                    supply.bind(id, files, decision);
                    setAttachments(a => ({ ...a, [id]:mergeDraftPaths(attachmentProject(current.session), [...(a[id] ?? []), ...paths]) }));
                  } catch (error) { setSessionNotice(String(error)); }
                }} />
              </>}
            </div>}
            supplyHint={mainPersonal && !reply ? supply.hint : undefined}
            replyMode={reply && (replyIssue ? 'unavailable' : reply.target.kind)}
            settings={snapshot!.settings}
            skillNames={snapshot!.sessions.find((s) => s.id === id)?.availableSkills}
            groups={mainPersonal ? railGroups : undefined}
            unavailableMatterIds={mainPersonal ? snapshot!.unavailableMatterIds : undefined}
            onTaskMention={mainPersonal ? chooseMatter : undefined}
            onLocateTaskReference={locateReference}
            act={act}
            draft={reply?.text ?? drafts[id] ?? current.session.draft ?? ''}
            draftEditor={!side && !reply ? draftBuffers.current.get(id) : undefined}
            setDraft={(text) => reply ? replying.change({ text }) : updateDraft(id, text)}
            attachments={reply?.paths ?? attachments[id] ?? []}
            verifiedCaptures={verifiedCaptures[id]}
            setAttachments={reply ? replying.attach : (update) =>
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
                    else if (name === 'new') beginCreation();
                    else if (name === 'mcp') openSettings('mcp');
                    else if (name === 'agents') openSettings({ section: 'Agents' });
                    else if (name === 'fork' || name === 'side') void fork(id, undefined, name === 'side');
                  }
                : undefined
            }
            modelPermissions={mainPersonal && companion.view ? {
              owner: companion.view.owner, revision: companion.view.revision, profiles: companion.view.profiles,
              grants: companion.view.prefs.modelGrants,
            } : undefined}
            onModelOptions={section => openSettings({ section })}
            onSettings={() =>
              needsFirstConnection(snapshot!.settings) ? setConnectionOpen(true) : openSettings('model')
            }
            recentProjects={ordinary ? recentProjects : undefined}
            personalConversationReferences={mainPersonal && !reply}
            onOpenConversation={ordinary ? source => {
              if (!scopeSnapshot(rawSnapshotRef.current, 'work')?.sessions.some(s => s.id === source && !s.archived)) {
                setSessionNotice('来源会话暂时无法查看。');
                return;
              }
              enterWork(source);
            } : undefined}
            conversations={
              ordinary && !current.session.managed && !current.session.isChild
                ? snapshot!.sessions
                : undefined
            }
            onNewProject={ordinary ? (workspace) => beginCreation(workspace, !workspace) : undefined}
            taskReference={
              assistantChat && ref && referenceTitle
                ? {
                    id: ref,
                    matter: !deliveryRef,
                    following: !reply && !deliveryRef && !referenceInvalid,
                    file: deliveryRef,
                    title: referenceTitle,
                    meta: referenceMeta,
                    fileReply: reply?.target.kind === 'file' && !replyIssue ? {
                      exit: hasPriorDraft ? '回到原稿' : '取消追问',
                      original: originalFile && { label: originalFile.label,
                        open: () => openPersonalFile(originalFile.task, originalFile.file, originalFile.reportId) },
                    } : undefined,
                    invalid: referenceInvalid,
                  }
                : undefined
            }
            onClearTaskReference={reply ? leaveReply : () => updateTaskRef(id)}
            codeDraft={workStudio && ordinary && id === selectedId ? codeDraft : undefined}
            onReselectArea={workStudio && !side && ordinary && id === selectedId ? reselectArea : undefined}
            messageQuote={reply ? reply.quote : quotes[id]}
            onQuoteChange={(value) => reply ? replying.change({quote: value}) : setQuote(id, value)}
            restoredAttachments={reply ? [] : restoredAttachments[id] || []}
            draftNotice={reply ? undefined : draftNotices[id]}
            onConfirmMissing={() => draftBuffers.current.get(id)?.retainMaterials(attachments[id] ?? [],
              !!quotes[id] && quotes[id] === recoveredQuotes.current.get(id),true)}
            onRestoreDraft={async item => {
              const buffer = draftBuffers.current.get(id);
              if (!buffer) throw Error('请先重新打开原会话。');
              await buffer.restore(item);
              if (!invalidSessions.current.has(id)) void refreshView(id);
            }}
            onResolveRestored={(original, replacement) => {
              setRestoredAttachments((r) => {
                const next = { ...r };
                const remaining = (r[id] ?? []).filter(path => path !== original);
                if (remaining.length) next[id] = remaining;
                else delete next[id];
                return next;
              });
              if (replacement)
                setAttachments((a) => ({ ...a, [id]: mergeDraftPaths(attachmentProject(current.session), [...(a[id] || []), replacement]) }));
            }}
            focusVersion={!side && (finder?.id === id || searching) ? 0 : focusVersions[id] || 0}
            onSend={(text, mode, paths, waitSummary, refs, project) => send(id, text, mode, paths, waitSummary, refs, project)}
          />
        ))}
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
        {workStudio && !side && !current.session.archived && terminalBottom && terminalState!=='closed' &&
          <div className="wc-bottom-terminal" ref={setTerminalSlot} data-terminal-owner={terminalOwnerKey(current.session)}/>}
        {!workStudio && !side && current.session.kind !== 'assistant' && !current.session.archived && (
          <TerminalPanel
            key={JSON.stringify(['terminal', id, current.session.workspace])}
            sessionId={id}
            shortcut={keyHint('terminal')}
            codeFont={desktopPrefs(snapshot!.settings).codeFont}
            codeSize={desktopPrefs(snapshot!.settings).codeSize}
            open={legacyTerminalState !== 'closed'}
            hidden={legacyTerminalState !== 'open'}
            onHide={toggleTerminal}
            onClose={() => setLegacyTerminalState('closed')}
          />
        )}
      </div>
      </OutgoingContext.Provider>
      </RecoveredQuestionContext.Provider>
      </OpenWorkPlan.Provider>
    );
  }
  const fitPanel = (
    <button
      aria-label={maximized ? '还原工作台' : '放大工作台'}
      className="pi-icon-button pi-fit-panel"
      title={maximized ? '还原工作台' : '放大工作台'}
      aria-pressed={maximized}
      type="button"
      onClick={() => { setSessionMenuOpen(false); setMaximized((v) => !v); }}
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
  );
  // Only the persistent workspace occupies the window title row. The summary
  // card and narrow-screen drawer stay below it.
  const docked =
    workbenchOpen &&
    view &&
    !error &&
    !maximized && !(workStudio && narrowWork) &&
    (workStudio || deck.tabs.length > 0);
  const sizeKey = assistantPage ? 'assistant' : 'ordinary';
  const ownerSize = ordinaryOwner(selected) ? selected.id : undefined;
  const resizingRightTerminal = !!terminalOwner && studioTerminal && workbenchOpen;
  const storedWidth = resizingRightTerminal ? workTerminal.rightWidth : ownerSize ? workspaceWidths[ownerSize] : sizes[sizeKey];
  const ratio = typeof storedWidth === 'number' && Number.isFinite(storedWidth)
    ? Math.max(30, Math.min(70, storedWidth)) : 49.5;
  function resizePanel(width: number) {
    if (resizingRightTerminal && terminalOwner) {
      changeWorkTerminal(terminalOwner, { rightWidth: width === 0 ? undefined : Math.min(70, Math.max(30, width)) });
      return;
    }
    if (ownerSize && workStudio && width === 0) {
      setWorkspaceWidths(s => { const next = {...s}; delete next[ownerSize]; return next; });
      return;
    }
    const bounded = Math.min(70, Math.max(30, width));
    if (ownerSize) setWorkspaceWidths((s) => ({ ...s, [ownerSize]: bounded }));
    else setSizes((s) => ({ ...s, [sizeKey]: bounded }));
  }
  function rememberAssistantWidth(width: number) {
    if (assistantPage) saveRecord('friend:panes', { assistant: Math.min(70, Math.max(30, width)) });
  }
  const sessionControls = <>
              {selected?.kind === 'chat' &&
                !selected.taskId &&
                !selected.isChild &&
                !selected.parentId &&
                !selected.archived &&
                snapshot.modes && (
                  <>
                    {workStudio && <span className="pi-role-tool-title">工具方式</span>}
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
                  </>
                )}
              {!personalMode && selected && (
                <SessionRolePicker
                  key={'role:' + selected.id}
                  session={selected}
                  view={view}
                  settings={snapshot.settings}
                  act={act}
                />
              )}
  </>;
  const personalTitle = personalPages.find(page => page.id === personalPage)!;
  const unreadCompanionAlerts = companionEntries.filter(entry => entry.kind === 'alert' && !entry.alert.read).length;
  const awaitingConfirmation = confirmationCount(
    liveDecisions ?? [], personalScope?.continuity ?? [], personalScope?.unavailableMatterIds ?? [], gallery.now) +
    outgoingMatters.filter(row => row.pending).length;
  function openPersonalReport(id: string, group: MatterGroup, version?: number) {
    if (!ownerId || rawSnapshotRef.current?.assistantId !== ownerId || !reports?.get(id)?.some(card => matterIndex.byTask.get(card.task.id)?.key === group.key)) {
      setSessionNotice('暂时无法查看这份汇报。');
      return;
    }
    deliveryReader.current?.close();
    showPersonalPage('chat');
    setTextJump(undefined);
    setReportLocation({ owner: ownerId, id, itemId: group.id, key: group.key,
      title: matterLabel(group), version, modeToken: modeToken.current });
    if (!dockAssistantOnEntry()) setRailOpen(false);
  }
  function renderMatterRail(standalone: boolean) {
    if (!ownerId) return;
    return <MatterRail key={ownerId} groups={railGroups} standalone={standalone}
      companion={companionProps} companionFocus={companionFocus?.owner === ownerId ? companionFocus.id : undefined}
      onCompanionSettings={() => openSettings({ section: '主动工作' })}
      readableText={readableText} onLocate={locatePersonalText}
      unavailableMatterIds={snapshot!.unavailableMatterIds}
      background={browseKey && railTab === 'matters'
        ? matterBackground(matterIndex.byKey.get(browseKey), personalMessages, snapshot!.unavailableMatterIds)
        : undefined}
      tab={railTab} setTab={setRailTab} activeReport={activeReport?.id}
      reportTimes={reportTimes} reports={reports} reference={activeReference} replying={!!replying.active}
      onAnswer={answerQuestion}
      continuity={snapshot!.continuity} revisions={snapshot!.personalRevisions}
      onFollowup={plan => {
        if (anchoredOnce(plan)) {
          locatePersonalText(onceMessageId(plan));
          return;
        }
        showPersonalPage('chat');
        setFollowupId(plan.id);
        focusPersonalDraft();
      }}
      browseKey={browseKey} onBrowse={setBrowseKey} expanded={railWide}
      decisions={decisionFeed.status === 'ready' ? decisionFeed.decisions ?? [] : []}
      onQuote={group => chooseMatter(group.key)}
      onOpenReport={openPersonalReport}
      onHistory={() => setHistoryOwner(ownerId)} messages={personalMessages} handoffCards={receiptTimeline?.cards}
      outgoing={outgoingMatters}
      onFile={openPersonalFile} onExpand={() => setRailWide(v => !v)} onClose={() => setRailOpen(false)} />;
  }
  return (
    <BrowserLinkContext.Provider value={followLink}>
      {quitNotice}
      <AppearancePreview theme={trialTheme} setTheme={setTrialTheme}
        showSettings={anchor => openSettings({section: '外观', anchor})} showSession={leaveSettings}
        saveTheme={async desktop => {
          await bridge.act({type: 'settings', patch: {desktop}});
          await refresh();
        }}>
        {preferences}
      </AppearancePreview>
      <WorkTerminals sessions={workScope?.sessions ?? []} layouts={terminalLayouts} slot={terminalSlot}
        current={!botsOpen && workStudio && terminalState !== 'closed' ? view.session : undefined}
        shortcut={keyHint('terminal')} codeFont={prefs.codeFont} codeSize={prefs.codeSize}
        focusRequest={terminalOwner && terminalFocus?.key === terminalOwnerKey(terminalOwner) ? terminalFocus : undefined}
        hidden={terminalBottom ? !bottomOpen : !studioTerminal || !workbenchOpen}
        onHide={toggleStudioTerminal} onMove={() => dockTerminal(!terminalBottom)}
        onResizeBottom={bottomHeight => { if (terminalOwner) changeWorkTerminal(terminalOwner, { bottomHeight }); }}
        onClose={owner => {
          changeWorkTerminal(owner, { visibility: 'closed' });
          if (selectedRef.current !== owner.id || modeRef.current !== 'work') return;
          setTerminalFocus(undefined);
          if (!terminalBottom && !deck.tabs.length) setWorkbenchOpen(false);
        }} />
      {botsOpen ? (
        <div className={'pi-app' + (botsCollapsed ? ' pi-sidebar-hidden' : '')}
          data-mode={prefs.displayMode} data-workspace-mode="work" data-bots inert={settingsOpen}>
          <BotsEntry call={bridge.bots!} subscribe={bridge.botsChanged!} modeSwitch={modeSwitch}
            collapsed={botsCollapsed} onCollapse={toggleBotsSidebar}>
            {(state, botAct) => <BotsWorkspace state={state} act={botAct} settings={snapshot.settings}
              modeSwitch={modeSwitch} collapsed={botsCollapsed} onCollapse={toggleBotsSidebar}
              onSettings={() => openSettings()} />}
          </BotsEntry>
        </div>
      ) : <>
      {projectModal && <NewProjectDialog close={()=>setProjectModal(false)} created={workspace=>{
        setProjectModal(false);
        if (creationOpen.current) setCreation(old=>({...old,workspace}));
        void refresh();
      }}/>}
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
          key={JSON.stringify([mode, ownerId])}
          mode={mode}
          assistantWork={assistantWork}
          readableText={readableText}
          decisions={personalMode && decisionFeed.status === 'ready' ? decisionFeed.decisions ?? [] : []}
          snapshot={snapshot}
          current={selected}
          start={palette}
          visits={workVisits}
          onClose={() => setPalette(undefined)}
          onPick={chooseResult}
          canBack={prior.current.some(availableHistory)}
          canForward={later.current.some(availableHistory)}
        />
      )}
      {skillsOpen && mode === 'work' && (
        <SkillLibrary project={selected} installed={snapshot.settings.skillLibrary ?? []} tools={snapshot.capabilities}
          act={act} onDraft={insertSkillDraft} onClose={() => setSkillsOpen(false)}
          manageTools={() => { setSkillsOpen(false); openSettings('Skill'); }} />
      )}
      {sessionNotice && !settingsOpen && (
        <div className="pi-session-notice" role="status">
          {sessionNotice}
        </div>
      )}
      <div
        data-mode={desktopPrefs(snapshot.settings).displayMode}
        data-workspace-mode={mode}
        inert={settingsOpen}
        className={
          'pi-app' + (collapsed ? ' pi-sidebar-hidden' : '') + (assistantPage ? ' pi-assistant-page' : '')
        }
      >
        {personalMode && ownerId && historyOwner === ownerId && <PersonalFileHistory
          groups={railGroups} reports={reports} reportTimes={reportTimes} unavailableMatterIds={snapshot.unavailableMatterIds}
          onFile={(task, file, id) => {
            const group = matterIndex.byTask.get(task.id);
            if (group) openPersonalReport(id, group);
            openPersonalFile(task, file, id);
          }} onOpenReport={openPersonalReport} onClose={() => setHistoryOwner(undefined)} />}
        <ShowInteractiveTerminal.Provider value={task => {
          const target = snapshot.sessions.find(s => s.id === task.sessionId);
          if (mode !== 'work' || !target || !ordinaryWorkDisplay(target) || !canSelect(target.id) ||
              !snapshot.terminalTasks?.some(t => t.interactive && t.sessionId === task.sessionId &&
                t.startedAt === task.startedAt)) {
            setSessionNotice('终端任务已变化，请重新查看。');
            return;
          }
          if (selectedId !== target.id || inAssistantProject) select(target.id);
          dockTerminal(true, target);
          setMaximized(false);
        }}>
        <WorkspaceSidebar
          currentView={mode === 'work' ? view : undefined}
          meterProfile={mode==='personal' ? companion.view?.mainProfileId : creating ? creation.profileId : selected?.profileId}
          seen={seen}
          snapshot={snapshot}
          selectedId={selected?.id}
          assistantWork={assistantWork}
          act={act}
          select={select}
          onNew={(workspace, choose) => beginCreation(workspace, choose)}
          mode={mode}
          personalPage={personalPage}
          modeSwitch={collapsed ? undefined : modeSwitch}
          onPersonalPage={page => {
            showPersonalPage(page);
            if (page === 'chat') focusPersonalDraft();
          }}
          unreadCompanionAlerts={unreadCompanionAlerts}
          hasNewPreparations={gallery.unread.size > 0}
          confirmationCount={awaitingConfirmation}
          onResources={() => mode === 'work' ? setSkillsOpen(true) : openSettings('Skill')}
          onStartAgent={(agentId) => void create(workProject(selected) && !selected?.temporary ? selected?.workspace : undefined, false, agentId)}
          onSchedules={() => setScheduleDirectory(true)}
          onSchedule={(session) => setScheduleId(session.id)}
          onSettings={openSettings}
          onSearch={() => openSessionSearch()}
          onCollapse={() => (personalMode ? setAssistantNav(false) : setSidebarHidden(true))}
          onFork={(s) => void fork(s.id)}
          onCopy={copySession}
          onSwitchProject={setProjectDialog}
          onMoveSession={(session, workspace) => switchProject(session, workspace, !session.temporary && workspace !== null && snapshot.sessions.some(s=>!s.archived && !s.temporary && s.workspace===workspace))}
          onMarkRead={markSessionRead}
          onMarkUnread={markSessionUnread}
        />
        </ShowInteractiveTerminal.Provider>
        {inAssistantProject ? (
          <AssistantWorkProject controller={assistantWork} modeSwitch={collapsed ? modeSwitch : undefined}
            onExpand={collapsed ? () => setSidebarHidden(false) : undefined} onSearch={() => openSessionSearch()}
            onTakeover={async id => {
              const origin = assistantWork.target;
              if (!origin || origin !== assistantWorkTargetRef.current || modeRef.current !== 'work') return;
              await refresh();
              const reclaimed = rawSnapshotRef.current?.sessions.find(session => session.id === id);
              if (modeRef.current === 'work' && origin === assistantWorkTargetRef.current &&
                  reclaimed?.takeover && !reclaimed.archived) {
                select(id, false, true);
                void refresh();
              }
            }} />
        ) : (
        <main
          ref={workMain}
          data-work-studio={workStudio || undefined}
          data-studio-drawer={(workStudio && narrowWork) || undefined}
          data-studio-expanded={(workStudio && workbenchOpen && maximized) || undefined}
          className={docked ? 'pi-content has-desk' : 'pi-content'}
          style={{ '--pane-width': workStudio && !Number.isFinite(storedWidth)
            ? '50%' : ratio + '%' } as React.CSSProperties}
        >
          <header className="pi-titlebar">
            {collapsed && (
              <button
                className="pi-icon-button"
                aria-label="展开侧栏"
                title={'展开侧栏' + keyHint('leftPanel')}
                onClick={() => (personalMode ? setAssistantNav(true) : setSidebarHidden(false))}
              >
                <Icon name="sidebar" size={17} />
              </button>
            )}
            <span className="pi-title-project">
              {!personalMode && selected && (
                <>
                  <WorkProjectLabel session={selected} registered={snapshot.workProjects?.find(p=>p.path===selected.workspace)?.name} />
                  <NavigationGlyph name="right" size={14} />
                </>
              )}
              <span
                className="pi-title"
                title={personalMode ? personalTitle.label : selected?.title}
                onContextMenu={
                  assistantPage && personalPage === 'chat'
                    ? (e) => {
                        e.preventDefault();
                        setResetOpen(true);
                      }
                    : undefined
                }
              >
                {personalMode ? (personalPage === 'chat' ? personalTitle.label : '') : creating ? '新建会话' : selected?.title || 'Friend'}
              </span>
              {personalMode&&personalCall.active&&<span className="pv-live-badge">
                {['muted','offline','reconnect','ending'].includes(personalCall.state!.mode)?'麦克风已关':'语音通话中'}
              </span>}
              {!workStudio && sessionControls}
            </span>
            <div className="pi-spacer" />
            <div className="pi-toolbar">
              {botsAvailable && collapsed && !view && (!personalMode || personalPage === 'chat') && modeSwitch}
              {(personalMode || view) && (
                <button className="pi-icon-button pi-header-search" aria-expanded={personalMode ? personalSearchOpen : finder?.id === selectedId}
                  aria-label={personalMode ? '搜索主对话' : '在会话内查找'}
                  title={personalMode ? '搜索主对话' + keyHint('search') : '在会话内查找' + keyHint('find')}
                  onClick={() => {
                    if (personalMode) openSessionSearch();
                    else if (finder?.id === selectedId) closeFinder();
                    else doFind();
                  }}>
                  <Icon name="search" size={18} />
                </button>
              )}
              {workbenchOpen && !workStudio && fitPanel}
              {personalMode && personalPage !== 'chat' && (
                <div className="pi-session-actions">
                  <button className="pi-icon-button pi-session-actions-button" title="更多操作" aria-label="更多操作"
                    aria-expanded={sessionMenuOpen} onClick={() => setSessionMenuOpen(open => !open)}>
                    <NavigationGlyph name="more" size={19} />
                  </button>
                  {sessionMenuOpen && (
                    <div className="pi-popover pi-session-actions-menu">
                      {collapsed && <div className="pi-hidden-nav-switch">{modeSwitch}</div>}
                      <button onClick={() => showPersonalPage('chat')}><Icon name="chat" size={16} />返回主对话</button>
                      <button onClick={() => { setSessionMenuOpen(false); openSettings(); }}>
                        <NavigationGlyph name="settings" />设置
                      </button>
                    </div>
                  )}
                </div>
              )}
              {view && (!personalMode || personalPage === 'chat') && (
                <div className="pi-session-actions">
                  <button
                    className="pi-icon-button pi-session-actions-button"
                    aria-label="当前会话操作"
                    title="当前会话操作"
                    aria-expanded={sessionMenuOpen}
                    onClick={() => setSessionMenuOpen((open) => !open)}
                  >
                    <NavigationGlyph name="more" size={19} />
                  </button>
                  {sessionMenuOpen && (
                    <div className="pi-popover pi-session-actions-menu">
                      {collapsed && <div className="pi-hidden-nav-switch">{modeSwitch}</div>}
                      {prefs.assistantEnabled && mode === 'work' && selected?.taskId && selected.takeover && (
                        <button onClick={() => {
                          setSessionMenuOpen(false);
                          if (window.confirm('把「' + selected.title + '」交还个人助理？仅交还这条会话，后续操作需要重新核对权限。'))
                            void act({ type: 'task', taskId: selected.taskId!, op: 'return' }).catch(() => {});
                        }}>
                          <Icon name="smart" size={16} />你已接管 · 交还个人助理
                        </button>
                      )}
                      {!stoppedChat(view) && !view.hidePersonalActivity && !view.session.quota && view.session.status === 'interrupted' &&
                        !(workStudio && (verificationAnchor(view) || view.unresolved?.length || view.queue.length)) && (
                        <button onClick={() => {
                          setSessionMenuOpen(false);
                          void act({ type: 'resume', id: view.session.id }).catch(() => {});
                        }}>
                          <Icon name="history" size={16} />{personalMode ? '继续处理' : '恢复执行'}
                        </button>
                      )}
                      {canShowRail && (
                        <button aria-pressed={railOpen}
                          onClick={() => { setSessionMenuOpen(false); setRailOpen(open => !open); }}>
                          <Icon name="sidebar" size={16} />{railOpen ? '隐藏我的事项' : '显示我的事项'}
                        </button>
                      )}
                      {workStudio && (
                        <div className="work-session-options">
                          <strong>{selected?.title}</strong>
                          {sessionControls}
                        </div>
                      )}
                      {!personalMode && (
                        <button onClick={() => {
                          setSessionMenuOpen(false);
                          setTraceSession(traceSession?.id === view.session.id ? undefined : { id: view.session.id });
                        }}>
                          <Icon name="history" size={16} />{traceSession?.id === view.session.id ? '返回对话' : '查看轨迹'}
                        </button>
                      )}
                      {!!panels.length && (
                        <button aria-label="打开能力面板" aria-pressed={showingCapability}
                          onClick={() => {
                            setSessionMenuOpen(false);
                            setCapSession(showingCapability ? undefined : selectedId);
                            setWorkbenchOpen(false);
                            setMaximized(false);
                          }}>
                          <Icon name="skills" size={16} />我的能力
                        </button>
                      )}
                      {!workStudio && selected && selected.kind !== 'assistant' && !selected.archived && (
                        <button aria-label="终端" title={'会话终端' + keyHint('terminal')}
                          data-hidden-terminal={terminalState === 'hidden' || undefined} aria-pressed={terminalOpen}
                          onClick={() => { setSessionMenuOpen(false); toggleTerminal(); }}>
                          <Icon name="terminal" size={16} />
                          {terminalOpen ? '隐藏终端' : terminalState === 'hidden' ? '恢复终端' : '打开会话终端'}
                        </button>
                      )}
                      {workStudio && !view.session.archived && (
                        <button onClick={() => { setSessionMenuOpen(false); toggleStudioTerminal(); }}>
                          <Icon name="terminal" size={16} />
                          {visibleWorkTerminal ? '隐藏终端' : '打开终端'}
                        </button>
                      )}
                      {workStudio && (
                        <button onClick={() => { setSessionMenuOpen(false); visit(workTab(view.session.id,{tab:'browser'})); }}>
                          <Icon name="globe" size={16} />打开网页
                        </button>
                      )}
                      {personalMode && (
                        <button onClick={() => {
                          if (finder?.id === selectedId) closeFinder();
                          else doFind();
                          setSessionMenuOpen(false);
                        }}>
                          <Icon name="search" size={16} />搜索主对话
                        </button>
                      )}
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
                      {personalMode && (
                        <button disabled={isBusy(view)} onClick={() => {
                          void act({ type: 'compact', id: view.session.id }).catch(() => {});
                          setSessionMenuOpen(false);
                        }}>
                          <Icon name="context" size={16} />压缩上下文
                        </button>
                      )}
                      {selected?.kind === 'assistant' &&
                        selected.id === snapshot?.assistantId &&
                        !selected.isChild &&
                        !selected.taskId && (
                          <>
                            {personalMode && <button onClick={() => {
                              setSessionMenuOpen(false);
                              setHistoryOwner(selected.id);
                            }}><Icon name="history" size={16} />历史成果</button>}
                            {editable && cited && (
                              <button onClick={() => {
                                setSessionMenuOpen(false);
                                setEditing({ owner: selected.id, key: cited.key, record: editable });
                              }}>
                                <Icon name="file" size={16} />
                                编辑引用事项的资料
                              </button>
                            )}
                            <button onClick={() => {
                              setSessionMenuOpen(false);
                              setProjectAccessOwner(selected.id);
                            }}>
                              <Icon name="folder" size={16} />
                              资料访问授权
                            </button>
                            <button onClick={() => void copySession(selected, 'export')}>
                              <Icon name="file" size={16} />
                              导出会话为 Markdown…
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
                    </div>
                  )}
                </div>
              )}
              {workStudio && view && !view.session.archived && <button className="pi-icon-button wc-terminal-toggle"
                aria-label={visibleWorkTerminal ? '隐藏项目终端' : '打开项目终端'}
                title={(visibleWorkTerminal ? '隐藏终端' : '打开终端')+keyHint('terminal')}
                aria-pressed={visibleWorkTerminal} onClick={toggleStudioTerminal}><Icon name="terminal" size={19}/></button>}
              {workStudio && view && <WorkDetails key={view.session.id} view={view} sessions={snapshot.sessions}
                jobs={()=>visit(workTab(view.session.id,{tab:'jobs'}))} side={id=>visit(chatTab(id,false))}
                child={inspectSession} file={showWorkFile} progress={()=>setTraceSession({id:view.session.id})}/>}
              {!personalMode && !creating && !!view && (
                  <button
                    className="pi-icon-button pi-workbench-toggle"
                    aria-label={workbenchOpen ? '收起工作台' : '工作台'}
                    title={(workbenchOpen ? '关闭工作台' : '工作台') + keyHint('rightPanel')}
                    aria-pressed={workbenchOpen}
                    onClick={() => {
                      if (workStudio && !workbenchOpen) landing();
                      else setWorkbenchOpen((x) => !x);
                    }}
                  >
                    <PanelIcon />
                  </button>
                )}
            </div>
          </header>
          <QuotaInbox
            sessions={snapshot.sessions}
            selectedId={view?.session.id}
            act={act}
            openSession={(id) => select(id)}
          />
          {error && (
            <div className="pi-error" role="alert">
              {error}
              <button aria-label="关闭错误" onClick={() => setError('')}>
                ×
              </button>
            </div>
          )}
          <div className={'pi-main-layout' + (showRail ? ' has-personal-rail' + (railWide ? ' pa-wide' : '') : '') + (maximized && workbenchOpen ? ' is-maximized' : '')}>
            {personalMode && personalPage !== 'chat' ? (
              <div className="companion-destination" data-page={personalPage}>
                {personalPage === 'matters' ? renderMatterRail(true) : companionProps ? (
                  personalPage === 'prepared' ? <CompanionPrepared {...companionProps} gallery={gallery}
                    focusedId={companionFocus?.owner === ownerId ? companionFocus?.id : undefined}
                    onMatters={target => showPersonalPage('matters',target)} /> : <CompanionAbout key={ownerId} {...companionProps} onChat={() => {
                      setEditingPreferenceFor(ownerId);
                      showPersonalPage('chat');
                      focusPersonalDraft();
                    }} />
                ) : <CompanionUnavailable error={companion.error} retry={() => void companion.refresh()} />}
              </div>
            ) : creating && mode==='work' ? (
              <WorkCreation snapshot={snapshot} draft={creation} change={patch=>setCreation(old=>({...old,...patch}))}
                newProject={()=>setProjectModal(true)} back={leaveCreation} send={startConversation}
                settings={()=>needsFirstConnection(snapshot.settings) ? setConnectionOpen(true) : openSettings('model')}/>
            ) : view ? (
              renderChat(view)
            ) : (
              <div className="pi-empty">
                <div>
                  <FriendMark size={54} />
                  <h1>
                    {personalMode ? (assistantEntryFailed || error ? '暂时打不开主对话' : '正在打开主对话…') :
                      error ? '暂时未能载入会话' : workEmpty ? '还没有普通会话' : '正在载入会话…'}
                  </h1>
                  {personalMode && (assistantEntryFailed || error) && (
                    <div className="personal-entry-recovery">
                      <p>可以先继续写，重新打开后再发送。</p>
                      <textarea aria-label="主对话临时草稿" ref={entryEditor} rows={3} maxLength={180000}
                        placeholder="说说你想做的事…"
                        defaultValue={entryDraft.current?.owner && entryDraft.current.owner !== ownerId ? '' : entryDraft.current?.text}
                        onChange={event => { entryDraft.current = { owner: ownerId, text: event.target.value }; }} />
                      <div className="pi-empty-actions">
                        <button className="pi-button pi-primary" onClick={() => void enterPersonal(true)}>重新打开</button>
                        <button className="pi-button" onClick={() => entryEditor.current?.focus()}>继续写草稿</button>
                      </div>
                    </div>
                  )}
                  {!personalMode && error && !selected && (
                    <button className="pi-primary" onClick={() => beginCreation()}>
                      重试创建
                    </button>
                  )}
                  {!error && workEmpty && (
                    <div className="pi-empty-actions">
                      <button className="pi-primary" onClick={() => beginCreation()}>
                        新建会话
                      </button>
                      <button className="pi-button" onClick={() => beginCreation(undefined, true)}>
                        打开项目
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
            {showRail && renderMatterRail(false)}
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
            {workbenchOpen && view && (
              <button
                className="pi-workbench-shade"
                aria-label="收起工作台抽屉"
                onClick={() => setWorkbenchOpen(false)}
              />
            )}
            {view && (workbenchOpen || (workStudio && terminalState !== 'closed')) && (!personalMode || workbenchSessionId === ownerId) && (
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
                      resizePanel(workStudio ? 0 : 49.5);
                      rememberAssistantWidth(49.5);
                    }}
                    onKeyDown={(e) => {
                      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(e.key)) return;
                      e.preventDefault();
                      const area = e.currentTarget.closest('.pi-main-layout')!.getBoundingClientRect();
                      const current = e.currentTarget.parentElement!.getBoundingClientRect().width * 100 / area.width;
                      const size = e.key === 'Home' ? workStudio ? 0 : 49.5 : current + (e.key === 'ArrowLeft' ? 3 : -3);
                      resizePanel(size);
                      rememberAssistantWidth(size);
                    }}
                  />
                )}
                {assistantPage && (
                  <div className="pi-side-heading">
                    <strong>网页预览</strong>
                    <button className="pi-icon-button" aria-label="关闭网页预览" onClick={() => setWorkbenchOpen(false)}>×</button>
                  </div>
                )}
                {workStudio && !terminalBottom && !view.session.archived && terminalState !== 'closed' && (
                  <div className="pi-work-terminal-slot" ref={setTerminalSlot}
                    key={JSON.stringify([view.session.id, view.session.workspace])}
                    data-terminal-owner={terminalOwnerKey(view.session)} />
                )}
                {workbenchOpen && <>
                {!assistantPage && (
                  <div className={workStudio ? 'studio-head studio-strip' : 'studio-head-pass'}>
                  {workStudio && <button type="button" className="studio-new" title="新标签页" aria-label="新标签页" aria-pressed={studioLanding} onClick={landing}><Icon name="plus" size={17}/>{studioLanding && '新标签页'}</button>}
                  <WorkTools key={view.session.id} sessionId={view.session.id} active={workStudio} items={workItems}
                    >
                  <WorkspaceTabs
                    compact={workStudio && !!deck.tabs.length}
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
                  </WorkTools>
                  {workStudio && (
                    <div className="studio-actions">
                      {fitPanel}
                      <button type="button" className="pi-icon-button pi-workbench-toggle"
                        aria-label="关闭工作台" title={'关闭工作台' + keyHint('rightPanel')}
                        aria-pressed="true" onClick={()=>setWorkbenchOpen(false)}>
                        <span aria-hidden="true">×</span>
                      </button>
                    </div>
                  )}
                  </div>
                )}
                {voiceOnPanel && workCall && !inspecting && (workCall.call || workCall.consent) &&
                  <WorkSpeech model={workCall} context="panel" onChat={()=>returnToWorkChat(workCall.session.id)} />}
                {workStudio && studioLanding ? <StudioHome key={view.session.id} id={view.session.id} page={url=>visit(workTab(view.session.id,{tab:'browser',url}))} side={showSideTool} terminal={()=>dockTerminal(false)} files={showWorkFile} changes={()=>showWorkTool('changes')}
                  repository={canOpenWorkRepository(view.session) ? () => showWorkTool('repository') : undefined} pending={openingSide===view.session.id} archived={view.session.archived} recent={deck.tabs.flatMap(t=>t.sessionId===view.session.id && t.selection?.path ? [t.selection.path]:[]).reverse()}/> : !studioTerminal && <>
                {sideId ? (
                  <>
                    <div className="pi-side-heading">
                      <Icon name="chat" />
                      <strong>{viewingChild ? sideView.session.title : '侧边对话'}</strong>
                      {viewingChild && <button
                        className="pi-icon-button"
                        aria-label="在主区域打开子任务"
                        title="在主区域打开"
                        onClick={() => select(sideId)}
                      >
                        <Icon name="forward" />
                      </button>}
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
                {!sideId &&
                  (fileSelection?.tab === 'checks' || fileSelection?.tab === 'render' ? (
                    !currentTool ? <div className="pi-loading">请重新打开当前项目会话</div> :
                    currentTool.tab === 'checks' ? (
                      <section className="work-diagnostics" aria-label="检查记录" key={JSON.stringify([view.session.id, view.session.workspace])}>
                        {inspecting && workCall?.checkId && !workCall.call && !workCall.consent &&
                          <button className="pi-button studio-locate" onClick={()=>workCall.ask('locate')}>语音定位</button>}
                        {voiceOnChecks && workCall && <WorkSpeech model={workCall} context="checks" onChat={()=>returnToWorkChat(view.session.id)} />}
                        <WorkIssuePanel voice={inspecting ? workCall : undefined} view={view} onLocate={showWorkFile} onContinue={continueWork}
                          request={checkRequest?.sessionId === view.session.id && checkRequest.workspace === view.session.workspace ? checkRequest : undefined}
                          onRequestShown={() => requestCheck(undefined)}
                          onSnapshot={(path, line, messageId) => visit(workTab(view.session.id, { tab: 'files', path, line, messageId }))}
                          onTrace={(m) => showWorkTrace(m.entryId ?? m.id)} />
                      </section>
                    ) : (
                      <WorkPagePreview key={JSON.stringify([view.session.id, view.session.workspace, activeTab.id])}
                        view={view} initial={currentTool.previewPath} onSource={showWorkFile}
                        onQuoteArea={pageTab && codeDraft ? quoteArea : undefined}
                        areaToReselect={areaRequest && codeDraft?.items.includes(areaRequest) &&
                          areaRequest.path === currentTool.previewPath ? areaRequest : undefined}
                        onReselectHandled={() => requestArea(undefined)}
                        onSelect={(path) => visit(workTab(view.session.id, { tab: 'render', previewPath: path }))}
                        onContinue={continueWork} />
                    )
                  ) : workbenchSessionId && !views[workbenchSessionId] ? (
                    <div className="pi-loading">正在载入工作台…</div>
                  ) : (
                    <WorkPlanDecision.Provider value={planOwner ? {
                      session: planOwner,
                      act,
                      onRevisePlan: workStudio && planOwner.id === selectedId ? text => {
                        const owner = rawSnapshotRef.current?.sessions.find(s => s.id === planOwner.id);
                        if (!owner || owner.archived || owner.workspace !== planOwner.workspace) return;
                        appendDraft(owner.id, text, views[owner.id]?.session.draft);
                        if (modeRef.current === 'work' && selectedRef.current === owner.id) {
                          setMaximized(false);
                          setWorkbenchOpen(false);
                        }
                      } : undefined,
                    } : undefined}>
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
                      onPlanBack={() => {
                        if (workbenchSessionId && workbenchSessionId !== selectedId) {
                          visit(chatTab(workbenchSessionId, !!views[workbenchSessionId]?.session.isChild));
                        } else {
                          setMaximized(false);
                          setWorkbenchOpen(false);
                        }
                        const version = fileSelection?.messageId;
                        if (version) requestAnimationFrame(() => {
                          document.querySelector<HTMLElement>('[data-plan-id="' + CSS.escape(version) + '"]')?.focus();
                        });
                      }}
                      tree={projectTree(workbenchSessionId ?? view.session.id)}
                      onContentChange={workStudio ? onPanelContent : undefined}
                      studio={workStudio && workbenchSessionId === selectedId ? {
                        quoteCode: codeDraft && (item => {
                          const id = item.owner;
                          if (modeRef.current !== 'work' || selectedRef.current !== id || inAssistantProjectRef.current ||
                              !policy.current.workIds.has(id) || rawSnapshotRef.current?.sessions.find(s => s.id === id)?.workspace !== item.workspace)
                            throw Error('会话或项目已切换，请重新选择代码。');
                          codeDraft.add(item);
                          returnToWorkChat(id);
                          setFocusVersions(v => ({ ...v, [id]: (v[id] ?? 0) + 1 }));
                        }),
                        openTerminal: toggleStudioTerminal,
                        terminalHidden: terminalState === 'hidden',
                        preview: path => visit(workTab(view.session.id, { tab: 'render', previewPath: path })),
                      } : undefined}
                      onMemoryChange={ordinaryOwner(selected) ? workspaceMemoryChanged : undefined}
                      navigate={(selection?: WorkbenchSelection, replace?: boolean) =>
                        visit(workTab(selection ? activeTab.sessionId : view.session.id, selection), replace)
                      }
                      sessions={snapshot.sessions}
                      onSelectSession={personalMode ? undefined : inspectSession}
                      view={workbenchSessionId ? views[workbenchSessionId] : view}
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
                    </WorkPlanDecision.Provider>
                  ))}
              {currentTool?.tab === 'changes' && <WorkOutput view={view} onTrace={showWorkTrace} />}
                </>}
                </>}
              </aside>
            )}
          </div>
        </main>
        )}
        {assistantPage && ownerId && rawSnapshot && projectAccessOwner === ownerId && (
          <PersonalProjectAccess key={ownerId} owner={ownerId} snapshot={rawSnapshot}
            refresh={refresh} close={() => setProjectAccessOwner(undefined)} />
        )}
        {assistantPage && ownerId && editing?.owner === ownerId && editing.key === cited?.key && editable && (
          <NewMatter key={JSON.stringify([ownerId, editing.key])}
            record={editing.record}
            projects={view?.session.delegationRoot ? [view.session.delegationRoot] : []}
            onClose={() => setEditing(undefined)}
            submit={async ({ title, goal, projects, files }) => {
              const before = editing.record;
              if (modeRef.current !== 'personal' || rawSnapshotRef.current?.assistantId !== ownerId ||
                before.id !== editable.id || before.title !== editable.title || before.goal !== editable.goal ||
                JSON.stringify([before.projects, before.references]) !== JSON.stringify([editable.projects, editable.references]))
                throw Error('事项或授权范围已变化，请重新打开后再保存。');
              const patch = {
                ...(title !== before.title && { title }),
                ...(goal !== before.goal && { goal }),
                ...(JSON.stringify(projects) !== JSON.stringify(before.projects) && { projects }),
                ...(files.length && { files }),
              };
              if (!Object.keys(patch).length) return;
              await bridge.act({ type: 'updateMatter', id: ownerId, matterId: before.id, patch });
              await refresh();
            }} />
        )}
        {adopting && view && (
          <AdoptDialog
            key={view.session.id}
            view={view}
            scheduled={!!selectedSchedule}
            onCancel={() => setAdopting(false)}
            submit={async (goal, permissions) => {
              const accepted = await bridge.act({ type: 'adopt', id: view.session.id, goal, permissions });
              setAdopting(false);
              await refresh();
              // Jump to this exact receipt, even if the user was reading older history.
              await enterPersonal();
              const owner = rawSnapshotRef.current?.assistantId;
              if (accepted.id && owner && modeRef.current === 'personal') {
                setReportLocation(undefined);
                setTextJump({ owner, id: handoffId({ id: accepted.id }), textOnly: true });
              }
            }}
          />
        )}
        {scheduleDirectory && (
          <ScheduleDirectory
            snapshot={snapshot}
            act={act}
            onClose={() => setScheduleDirectory(false)}
            onOpen={(id) => {
              setScheduleDirectory(false);
              setScheduleId(id);
            }}
            onNew={() => {
              setScheduleDirectory(false);
              void create(newChatWorkspace(selected)).then(id => {
                if (id && modeRef.current === 'work' && selectedRef.current === id) setScheduleId(id);
              });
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
      </>}
    </BrowserLinkContext.Provider>
  );
}
const root = document.getElementById('root');
if (new URLSearchParams(window.location.search).get('companion') === 'overlay') {
  void import('./CompanionWindow').then(module => module.mountCompanionWindow());
} else if (root) createRoot(root).render(<App />);
