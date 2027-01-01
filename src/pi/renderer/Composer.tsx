import { interruptedTurnStart, verificationAnchor } from '../work-resume';
import { WorkExecution } from './WorkExecution';
import { ReviewPause } from './WorkCheckParts';
import { pendingCheck } from './work-issue-model';
import type { DraftBuffer, DraftNotice } from './draft-buffer';
import { toolName } from '../tool-labels';
import { GoalPanel } from './GoalPanel';
import { VoiceBar,type CallModel } from './PersonalVoice';
import { DoroVoice } from './DoroVoice';
import { ModelPicker } from './ModelPicker';
import { ContextUsage } from './ContextUsage';
import type { ModelBoundary } from './ModelSwitchConfirmation';
import { fullToolMode } from '../mode-types';
import { canPreview, UserText } from './UserText';
import { MessageQuoteCard } from './MessageQuoteCard';
import { removeVisualQuote, withoutTextQuote } from '../message-quote';
import { NextStep, NextSentence, useSuggestions } from './Suggestions';
import { DraftChip, isPicture } from './Capture';
import { CodeReferences } from './CodeReferences';
import { isArea, withWorkReferences, type CodeDraft } from './code-references';
import { AreaVersionError, checkPageAreas, type DraftArea } from './page-area-reference';
import { DraftFileProblems, replaceDraftFile, useDraftFiles } from './DraftFiles';
import { restoredCaptureSource } from './composer-capture';
import { composerKeys, draftAction, enterChords, inputAction } from '../composer-keys';
import './composer-toolbar.css';
import type { MessageQuote, QueueItem, ProjectInstructionsStatus } from '../shared';
import { desktopPrefs, sendShortcut } from '../preferences';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { listenForChatDrops, personalMentions } from './chat-input';
import { personalPauseTarget } from './personal-pause-target';
import type { KeyboardEvent, DragEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Mode, Permission, Session, Settings, View } from '../shared';
import { attachmentProject, botMentionOptions, mergeDraftPaths, mentionAtCaret, mentionOptions, type MentionOption } from './mention-options';
import { MentionPicker } from './MentionPicker';
import { conversationChoices } from './conversation-excerpt';
import { conversationSubmission } from './conversation-draft';
import { conversationEditor } from './conversation-editor';
import { useConversationReferences } from './ConversationReferences';
import { ConversationExcerpt } from './ConversationExcerpt';
import type { MatterGroup } from './assistant-desk';
import { type Act, isBusy, isManagedSession, nameOf, PendingRequests, SessionStatus } from './Conversation';
import { WorkSpeech, WorkDeliveryWarnings } from './WorkSpeech';
import { WorkQuestion, useWorkQuestions } from './WorkQuestion';
import { CardDraftTray, useCardDraft } from './CardDraftTray';
import { returnToDraft } from './VoicePrompt';
import { WorkVoicePicker } from './WorkVoicePicker';
import { adjustmentReview, endedWithCheck, ownsQueuedCall, voiceQueueText } from './voice-review';
import { workVoiceKind } from '../work-voice-policy';
import { voicePrefix } from '../personal-voice-contract';
import type { FreefallActivity } from '../doro-mac-types';
import { ComputerPauseHint } from './ComputerPauseHint';
import type { WorkCall } from './useWorkCall';
import { WorkUsage } from './WorkUsage';
import { ComposerMetrics } from './SessionMetrics';
import { conversationImageMediaUsage, IMAGE_MEDIA_BUDGET_BYTES, imageMediaMiB } from '../image-budget';
import { longPasteDecision } from '../long-paste';
import {
  ComposerCommands,
  ComposerOptions,
  commandId,
  matchCommands,
  stagedCommand,
  slashCommandQuery,
  type ComposerCommand,
  type DesktopCommand,
} from './ComposerCommands';
import './session-metrics.css';
import './queue-edit.css';
import { stoppedChat, stoppedCount } from './stopped-chat';
import './stopped-chat.css';
import { waitSummaryScope } from './work-wait';
import './work-wait.css';
import { DraftSizeControl, useExpandedDraft } from './ExpandedDraft';
import './composer-layout.css';

type QueueOp = 'edit' | 'remove' | 'steer' | 'acknowledge';
type QueueEntry = {
  item: QueueItem;
  pendingOp: QueueOp | undefined;
  manageable: boolean;
  editing: { sessionId: string; id: string; text: string; original: string; revision: number } | undefined;
};
const queueKey = (sessionId: string, itemId: string) => sessionId + ':' + itemId;
const delegateInstruction = '请在适合的情况下委派独立子任务，等待其返回并核对实际结果。';
function projectInstructionsState(status?: ProjectInstructionsStatus) {
  if (status?.warning) return status.warning;
  if (status?.name) return `${status.name} · ${status.bytes} 字节`;
  return '未找到';
}
const modeName = (mode: Mode) => (mode === 'steer' ? '即时纠偏' : '下一轮');
const workModeNames = { normal: '普通', plan: '规划', goal: '目标' } as const;
const workModeDescriptions = {
  normal: '按会话权限执行任务。',
  plan: '只读分析，确认方案后进入执行。',
  goal: '按目标执行，检查交付结果并继续。',
} as const;
const permissionNames: Record<Permission, string> = {
  ask: '逐项审批',
  auto: '智能审批',
  allPermissions: '完全授权',
};
type Props = {
  personalOperation?: FreefallActivity['phase'];
  onComputerSettings?: () => void;
  onQuestionSettings?: () => void;
  workCall?: WorkCall;
  compactWork?: boolean;
  onInspectCheck?: (id: string) => void;
  onPreviewRewind?: (message: View['messages'][number]) => void;
  workRoot?: boolean;
  allowSuggestions?: boolean;
  side?: boolean;
  view: View;
  settings: Settings;
  skillNames?: string[];
  act: Act;
  draft: string;
  draftEditor?: Pick<DraftBuffer, 'text' | 'selection'>;
  setDraft: (text: string) => void;
  attachments: string[];
  verifiedCaptures?: readonly string[];
  setAttachments: (paths: string[] | ((current: string[]) => string[])) => void;
  onSettings: () => void;
  modelPermissions?: ModelBoundary['personal'];
  modelDisabled?: boolean;
  onModelOptions?: (section: '顾问') => void;
  onAdopt?: () => void;
  onCommand?: (name: DesktopCommand) => void;
  recentProjects?: string[];
  conversations?: Session[];
  personalConversationReferences?: boolean;
  onOpenConversation?: (id: string) => void;
  onSelectSession?: (id:string)=>void;
  onNewProject?: (workspace?: string) => void;
  tracking?: { label: string; attention: boolean; open: () => void };
  personalMain?: boolean;
  personalCall?:CallModel;
  personalStatus?: React.ReactNode;
  onPersonalGoal?: () => void;
  onPersonalMaterials?: () => void;
  supplyHint?: React.ReactNode;
  replyMode?: 'answer' | 'file' | 'unavailable';
  taskReference?: {
    id: string;
    title: string;
    matter?: boolean;
    following?: boolean;
    fileReply?: { exit: string; original?: { label: string; open: () => void } };
    file?: boolean;
    meta?: string;
    invalid?: boolean;
  };
  onClearTaskReference?: () => void;
  onLocateTaskReference?: () => void;
  groups?: MatterGroup[];
  unavailableMatterIds?: readonly string[];
  onTaskMention?: (key: string) => void;
  codeDraft?: CodeDraft;
  onReselectArea?: (area: DraftArea) => void;
  messageQuote?: MessageQuote;
  quoteAuthor?: string;
  onQuoteChange: (value?: MessageQuote) => void;
  botMembers?: readonly Pick<import('../bots-contract').Bot, 'id' | 'name' | 'duty'>[];
  restoredAttachments?: string[];
  draftNotice?: DraftNotice;
  onRestoreDraft?: (item: QueueItem) => Promise<void>;
  onConfirmMissing?: () => void;
  onResolveRestored?: (original: string, replacement?: string) => void;
  focusVersion: number;
  onSend: (text: string, mode: Mode, attachments: string[], waitSummary?: true,
    refs?: import('../conversation-reference').ConversationRef[], codeProject?: string) => Promise<void>;
};
export function Composer({
  personalOperation,
  onComputerSettings,
  onQuestionSettings,
  workCall,
  compactWork,
  onInspectCheck,
  onPreviewRewind,
  workRoot = false,
  allowSuggestions = false,
  side = false,
  view,
  settings,
  skillNames,
  act,
  draft: rawDraft,
  draftEditor,
  setDraft: updateDraft,
  attachments,
  verifiedCaptures,
  setAttachments,
  onSettings,
  onModelOptions,
  modelPermissions,
  modelDisabled,
  onAdopt,
  onCommand,
  recentProjects,
  conversations,
  personalConversationReferences,
  onOpenConversation,
  onSelectSession,
  onNewProject,
  tracking,
  personalMain,
  personalCall,
  personalStatus,
  onPersonalGoal,
  onPersonalMaterials,
  supplyHint,
  replyMode,
  taskReference,
  onClearTaskReference,
  onLocateTaskReference,
  groups,
  unavailableMatterIds,
  onTaskMention,
  codeDraft,
  onReselectArea,
  messageQuote,
  quoteAuthor,
  onQuoteChange,
  botMembers,
  restoredAttachments = [],
  draftNotice,
  onRestoreDraft,
  onConfirmMissing,
  onResolveRestored,
  focusVersion,
  onSend,
}: Props) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const composeRoot = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const caretRef = useRef(0);
  const session = view.session;
  const botRoom = botMembers !== undefined;
  const links = useCardDraft(session.id, botRoom ? '' : rawDraft, updateDraft);
  const [referenceRevision, refreshReferences] = useState(0);
  const projection = useMemo(() => conversationEditor(session.id, links.body, !!personalMain),
    [session.id, links.body, personalMain, referenceRevision]);
  const draft = botRoom ? rawDraft : projection.text;
  const setDraft = (text: string, caret?: number, inserted?: string | null) =>
    botRoom ? updateDraft(text) : links.setBody(projection.write(text, caret, inserted));
  const workQuestions = useWorkQuestions(view, isManagedSession(session));
  const answering = workQuestions.answering && !workCall?.review;
  const fileProject = attachmentProject(session);
  const files = useDraftFiles(session.id, fileProject, attachments, restoredAttachments);
  const voiceDrafts = useRef(new Set<string>());
  useEffect(() => {
    if (!draft.trim()) voiceDrafts.current.delete(session.id);
    else if (session.kind === 'assistant' && draft.includes('【语音转写】'))
      voiceDrafts.current.add(session.id);
  }, [draft, session.id, session.kind]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const sessionIdRef = useRef(view.session.id);
  sessionIdRef.current = view.session.id;
  const [dictating, setDictating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const sending = useRef(false);
  const [waitGrant, setWaitGrant] = useState<{ scope: string }>();
  const claimedGrant = useRef<typeof waitGrant>(undefined);
  const [excerpt, setExcerpt] = useState<{
    sessionId: string;
    sourceId: string;
    draft: string;
    start: number;
    end: number;
  }>();
  const [processing, setProcessing] = useState(0);
  const [error, setError] = useState('');
  const [reviewModel, setReviewModel] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [picker, setPicker] = useState<'files' | 'model' | 'permission' | 'voice' | 'project' | 'delegation'>();
  const [mention, setMention] = useState<{ start: number; search: string; filesOnly?: boolean }>();
  const [mentionIndex, setMentionIndex] = useState(0);
  const [listing, setListing] = useState<{ dir?: string; paths: string[]; loading: boolean }>();
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [selectedShortcut, setSelectedShortcut] = useState<{id: string; at: number}>();
  const [queueEditing, setQueueEditing] = useState<{
    sessionId: string;
    id: string;
    text: string;
    original: string;
    revision: number;
  }>();
  const [queueBusy, setQueueBusy] = useState<Record<string, QueueOp>>({});
  const [queueExpanded, setQueueExpanded] = useState(true);
  const queuePendingRef = useRef<Record<string, { op: QueueOp; token: number }>>({});
  const queueTokenRef = useRef(0);
  const queueComposing = useRef(false);
  const queueEditButtons = useRef(new Map<string, HTMLButtonElement>());
  const busy = isBusy(view) || view.reloadingInstructions === true;
  const review = workCall?.review;
  const editor = useExpandedDraft(textarea, !!review || !!answering);
  const [wrapped, setWrapped] = useState(false);
  const code = !side && session.kind === 'chat' && codeDraft?.items.length ? codeDraft : undefined;
  const [areaIssue, setAreaIssue] = useState<AreaVersionError>();
  const liveDraft = useRef({ rawDraft, attachments, items: code?.items });
  liveDraft.current = { rawDraft, attachments, items: code?.items };
  const hasContent = review ? !!review.text.trim() : !!rawDraft.trim() || attachments.length > 0 || !!code;
  const voiceAvailable = workCall && !workCall.call && !workCall.consent && !queueEditing && !processing && !submitting;
  const availableGroups = useMemo(() => unavailableMatterIds?.length
    ? (groups ?? []).filter(group => !unavailableMatterIds.includes(group.id)) : groups ?? [],
  [groups, unavailableMatterIds]);
  const controlledMatter = personalMain && !busy && !hasContent && taskReference?.matter &&
    !taskReference.file && !taskReference.invalid
    ? availableGroups.find(group => group.key === taskReference.id && group.tasks.length > 0)
    : undefined;
  const matterState = controlledMatter?.tasks.find(task => task.matterControl)?.matterControl;
  const matterAction = (op: 'pause'|'resume'|'cancel') => {
    if (!controlledMatter) return;
    setError('');
    void act({type:'matterControl', id: session.id, matterId: controlledMatter.id, op, version: matterState?.version ?? 0})
      .catch(e => setError(String(e)));
  };
  const [pauseRequest, setPauseRequest] = useState<ReturnType<typeof personalPauseTarget>>();
  const pause = personalMain && session.kind === 'assistant' && session.status === 'idle' && !session.archived &&
    !busy && !hasContent && !session.quota && !view.pending.length && !view.queue.length && !view.submission &&
    !restoredAttachments.length && !draftNotice?.restoring && !draftNotice?.missing && !processing && !dictating
    ? personalPauseTarget(availableGroups, taskReference) : undefined;
  const pauseReceipt = pauseRequest && !pause ? availableGroups
    .filter(group => !taskReference || group.key === taskReference.id)
    .flatMap(group => group.tasks)
    .find(task => task.id === pauseRequest.taskId && task.currentRunId === pauseRequest.runId) : undefined;
  const showStop = busy || !!pause;
  const stopLabel = pause ? '暂停事项「' + pause.title + '」' : personalMain ? '停止本轮回复' : '终止当前执行';
  const stopCurrent = () => {
    setPicker(undefined);
    if (!pause) {
      if (busy) void act({ type: 'stop', id: session.id }).catch((e) => setError(String(e)));
      return;
    }
    if (pause.ticket === pauseRequest?.ticket) return;
    setPauseRequest(pause);
    setError('');
    void act({
      type: 'pauseMatter', id: session.id, ticket: pause.ticket,
      ...(pause.matterId && { matterId: pause.matterId }),
    }).catch(() => {
      setPauseRequest(value => value?.ticket === pause.ticket ? undefined : value);
      setError('未能确认暂停结果，请核对事项进展。');
    });
  };
  const instructionsDisabled =
    busy || view.pending.length > 0 || view.queue.length > 0 || !!view.unresolved?.length;
  const instructionsState = projectInstructionsState(view.projectInstructions);
  const mediaUsage = useMemo(() => {
    const projected = view.imageUsage;
    if (projected)
      return {
        count: projected.count,
        bytes: projected.bytes,
        overBudget: projected.bytes > IMAGE_MEDIA_BUDGET_BYTES,
      };
    return conversationImageMediaUsage(view.messages);
  }, [view.messages, view.imageUsage]);
  const stopped = stoppedChat(view);
  const recheck = compactWork && !side ? verificationAnchor(view) : undefined;
  const rewindStart = recheck && stopped && onPreviewRewind ? interruptedTurnStart(view) : undefined;
  const [resuming, setResuming] = useState(false);
  // Only the accepted, in-flight primary message moves up into the conversation.
  const received = workCall?.receipt?.status==='received' ? workCall.receipt.requestId : undefined;
  const queued = view.submission || received
    ? view.queue.filter((item) => item.status !== 'queued' || (item.id !== view.submission?.id && item.id!==received))
    : view.queue;
  const ordinaryCommands = session.kind === 'chat' && !session.taskId && !isManagedSession(session);
  const usageRow = !personalMain && !side && (compactWork || ordinaryCommands) &&
    !session.isChild && !session.managed && !session.taskId && !session.takeover;
  const queueManageable =
    session.kind === 'chat' &&
    !session.isChild &&
    !session.parentId &&
    !session.taskId &&
    !session.takeover &&
    !session.managed &&
    !session.delegationRoot &&
    !isManagedSession(session);
  const canManageQueueItem = (item: QueueItem) =>
    queueManageable &&
    item.status === 'queued' &&
    !item.resumedQuestion && !item.conversationReference &&
    item.id !== view.submission?.id &&
    item.text.trim().length > 0 &&
    item.attachments.length === 0 &&
    !item.replyTo;
  const queueCollapsible = busy && ordinaryCommands && queued.length > 1;
  const queueExpandedVisible = !queueCollapsible || queueExpanded || !!queueEditing;
  const queueEntries = [...queued]
    .sort((a, b) => Number(b.mode === 'steer') - Number(a.mode === 'steer'))
    .map((item): QueueEntry => {
      const key = queueKey(session.id, item.id);
      const manageable = canManageQueueItem(item);
      const editing =
        manageable &&
        queueEditing &&
        queueEditing.sessionId === session.id &&
        queueEditing.id === item.id
          ? queueEditing
          : undefined;
      return { item, pendingOp: queueBusy[key], manageable, editing };
    });
  const queueCollapsedEntries =
    queueCollapsible && !queueExpandedVisible
      ? queueEntries.filter((entry) => !entry.manageable)
      : queueEntries;
  const liveVoice = !answering && !stopped && queueCollapsedEntries.find(({item})=>ownsQueuedCall(workCall,item));
  const queuePreview = queueCollapsible && !queueExpandedVisible && queueEntries[0]?.manageable
    ? queueEntries[0]
    : undefined;
  const queueListId = 'pi-queue-list-' + (side ? 'side-' : '') + session.id;
  const queueSummary = (['steer', 'followUp'] as const).map((mode) => {
    const items = queued.filter((item) => item.mode === mode);
    return {
      mode,
      count: items.length,
      delivered: items.filter((item) => item.status !== 'queued').length,
    };
  });
  const [skillQuery, setSkillQuery] = useState('');
  const keys = composerKeys(settings);
  const keyLabel = editor.expanded ? enterChords.modEnter : sendShortcut(settings);
  const prefs = desktopPrefs(settings);
  const suggestion = useSuggestions({
    id: session.id,
    reply: session.lastReplyId,
    prefs,
    allowed:
      allowSuggestions &&
      !replyMode &&
      !review &&
      !busy &&
      !draft &&
      !submitting &&
      !processing &&
      !dragging &&
      !picker &&
      !taskReference &&
      !messageQuote &&
      !code &&
      !attachments.length &&
      !restoredAttachments.length &&
      !draftNotice?.restoring &&
      !draftNotice?.missing &&
      !view.pending.length &&
      !view.queue.length &&
      !view.delta &&
      session.status === 'idle',
  });
  function fillSuggestion(text: string) {
    const input = textarea.current;
    if (!input || draft || input.value || composing.current || busy || submitting || processing) return;
    suggestion.dismiss();
    setDraft(text);
    requestAnimationFrame(() => {
      if (input.isConnected) {
        input.focus();
        input.setSelectionRange(text.length, text.length);
      }
    });
  }
  const [preview, setPreview] = useState(false);
  const showPreview = !prefs.plainTextInput && canPreview(draft);
  useEffect(() => {
    if (!showPreview) setPreview(false);
  }, [showPreview]);
  const activeModel = settings.profiles.find((p) => p.active);
  const skills = skillNames ?? (botRoom || session.kind === 'assistant' ? [] : (settings.resources?.skills ?? []));
  const workMode = session.workMode || 'normal';
  function chooseMode(mode: typeof workMode) {
    setPicker(undefined);
    textarea.current?.focus();
    void act({ type: 'update', id: session.id, patch: { workMode: mode } }).catch(e => setError(String(e)));
  }
  const canDelegate =
    !botRoom && session.kind !== 'assistant' &&
    workMode !== 'plan' &&
    (view.tools.includes('spawn_agent') || (!view.tools.length && !session.parentId));
  const references = useConversationReferences({
    id: session.id, draft: links.body, projection, input: textarea, personal: !!personalMain,
    enabled: !!personalConversationReferences || !!onOpenConversation, open: onOpenConversation, fail: setError,
    query: mention?.filesOnly || mention?.search.includes('/') ? undefined : mention?.search,
    edit: value => {
      // Replacing a selection with a newer source can leave the same saved title.
      if (value === links.body) refreshReferences(n => n + 1);
      links.setBody(value);
      setMention(undefined);
      setSlashOpen(false);
      setPicker(undefined);
    },
  });
  const mentionOpen = mention !== undefined;
  const mattersOnly = personalMain && !mention?.filesOnly;
  const mentionId = 'pi-mention-' + (side ? 'side-' : '') + session.id;
  const mentionDir = mention
    ? mention.search.includes('/')
      ? mention.search.slice(0, mention.search.lastIndexOf('/') + 1)
      : undefined
    : undefined;
  const mentionPaths = mention && listing && listing.dir === mentionDir ? listing.paths : [];
  const mentionLoading = !botRoom && !!mention && (references.loading ||
    (!mattersOnly && (!listing || listing.dir !== mentionDir || listing.loading)));
  const mentionOptionsList = useMemo(() => {
    if (!mention) return [];
    if (botMembers) return botMentionOptions(botMembers, mention.search);
    if (mattersOnly) return [...personalMentions(availableGroups, mention.search), ...references.options];
    const list = mentionOptions({
      query: mention.search,
      paths: mentionPaths,
      settings,
      skills,
      delegate: session.kind !== 'assistant' && !session.isChild && canDelegate,
      profileId: session.profileId || activeModel?.id,
      workspace: session.workspace,
      groups: session.kind === 'assistant' ? groups : undefined,
      filesOnly: mention.filesOnly,
    });
    if (!conversations || mention.filesOnly || mention.search.includes('/')) return list;
    list.unshift(...references.options);
    const extra: MentionOption[] = conversationChoices(session, conversations, mention.search).map(
      (source): MentionOption => ({
        key: 'conversation:' + source.id,
        kind: 'conversation',
        label: source.title,
        value: source.id,
        group: '对话',
        detail: '仅摘录 · ' + new Date(source.updated).toLocaleString('zh-CN', {
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }),
      }),
    );
    if (!extra.length) return list;
    // Keep the local-file action last, after the referenceable conversations.
    const local = list.findIndex((option) => option.kind === 'local');
    return local < 0 ? [...list, ...extra] : [...list.slice(0, local), ...extra, ...list.slice(local)];
  }, [mention, botMembers, mattersOnly, mentionPaths, settings, skills, session, canDelegate, activeModel?.id, groups, availableGroups, conversations, references.options]);
  const mentionActive = mentionOptionsList.length ? mentionIndex % mentionOptionsList.length : 0;
  // Assistant references are listed before files and stay stable while files load.
  const assistantMentionReady =
    session.kind === 'assistant' &&
    mentionOptionsList.some(
      (option) => option.kind === 'matter' || option.kind === 'task' || option.kind === 'delivery',
    );
  const mentionReady = !mentionLoading || assistantMentionReady;
  const currentProfile = session.profileId
    ? settings.profiles.find((p) => p.id === session.profileId)
    : activeModel;
  const waitScope = workRoot && !side && !code && !references.count && !taskReference && !messageQuote && !attachments.length &&
    !restoredAttachments.length && !draftNotice?.restoring && !draftNotice?.missing &&
    currentProfile && !currentProfile.locked && !currentProfile.unlocking
    ? waitSummaryScope(view, currentProfile.id)
    : undefined;
  const waitSelected = !!waitGrant && waitGrant.scope === waitScope;
  useEffect(() => {
    if (waitGrant && waitGrant.scope !== waitScope) setWaitGrant(undefined);
  }, [waitGrant, waitScope]);
  const prepareEligible =
    !botRoom && !side &&
    !submitting &&
    !busy &&
    session.status === 'idle' &&
    !session.archived &&
    !session.quota &&
    currentProfile !== undefined &&
    !currentProfile.locked &&
    !currentProfile.unlocking &&
    !view.pending.length &&
    !view.queue.length &&
    !view.unresolved?.length &&
    (session.kind === 'assistant'
      ? settings.desktop?.assistantEnabled !== false
      : session.kind === 'chat' &&
        !session.isChild &&
        !session.parentId &&
        !session.taskId &&
        !session.takeover &&
        !session.managed &&
        !session.delegationRoot);
  useEffect(() => {
    if (!prepareEligible) return;
    const input = textarea.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    function cancel() {
      clearTimeout(timer);
      timer = undefined;
    }
    function run() {
      last = Date.now();
      void window.friendPi.prepareSession(session.id).catch(() => {});
    }
    function prepare() {
      if (timer || document.hidden || !document.hasFocus() || Date.now() - last < 30_000) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (document.hidden || !document.hasFocus()) return;
        run();
      }, 220);
    }
    function onInput(event: Event) {
      if ((event as InputEvent).isComposing || composing.current) return prepare();
      if (document.hidden || !document.hasFocus() || Date.now() - last < 30_000) return prepare();
      // First non-composing input bypasses the pending 220ms debounce and prepares now.
      cancel();
      run();
    }
    prepare();
    input?.addEventListener('input', onInput);
    input?.addEventListener('focus', prepare);
    window.addEventListener('focus', prepare);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      input?.removeEventListener('input', onInput);
      input?.removeEventListener('focus', prepare);
      window.removeEventListener('focus', prepare);
      window.removeEventListener('blur', cancel);
    };
  }, [prepareEligible, session.id, currentProfile?.id]);
  const needsVision = currentProfile?.supportsImages === false && attachments.some(isPicture);
  const eligibleForAdvisor =
    session.kind === 'chat' && !session.taskId && !session.isChild && !session.managed &&
    !session.projectDiagnosis && fullToolMode(session.agentMode);
  const canChooseAdvisor = eligibleForAdvisor && prefs.advisorEnabled;
  const delegateSelected = draft.includes(delegateInstruction);
  const hasHistory = view.messages.some((message) => message.role === 'user' || message.role === 'assistant');
  function reloadInstructions() {
    return act({ type: 'reloadInstructions', id: session.id }).catch((error) =>
      setError(error instanceof Error ? error.message : String(error)),
    );
  }
  function openReference(text: string, filesOnly: boolean) {
    const next = text + (text && !/\s$/.test(text) ? ' @' : '@');
    changeDraft(next, next.length, filesOnly);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(next.length, next.length);
    });
  }
  const commands: ComposerCommand[] = botRoom ? [
    { key: 'mention', group: '命令', label: '点名成员', aliases: ['@'], icon: 'agent',
      execute: text => openReference(text, false) },
  ] : [
    { key: 'file', group: '添加文件', label: '添加文件', aliases: ['添加本地文件'], icon: 'file',
      execute: () => void pickFiles() },
    { key: 'mention', group: '添加文件', label: '引用资料', aliases: ['@', '引用事项', '引用会话'], icon: 'source',
      execute: text => openReference(text, false) },
    { key: 'project', group: '添加文件', label: '项目文件', aliases: ['引用项目文件'], icon: 'folder',
      execute: text => openReference(text, true) },
  ];
  if (personalMain && onPersonalMaterials) commands.push({
    key: 'materials', group: '命令', label: '本次资料', icon: 'folder', execute: onPersonalMaterials,
  });
  if (personalMain && !replyMode) {
    commands.push({ key: 'plan', group: '命令', label: '规划', icon: 'plan',
      description: '先拟定步骤，确认后再开始工作',
      execute: text => setDraft([text, '请先拟定步骤，等我确认后再执行。'].filter(Boolean).join('\n')) });
    if (onPersonalGoal) commands.push({
      key: 'personal-goal', group: '命令', label: '长期目标', aliases: ['goal'], icon: 'goal', execute: onPersonalGoal,
    });
  }
  if (ordinaryCommands && onCommand) {
    const desktopActions = [
      { key: 'side', label: '侧边对话', icon: 'sidebar' },
      { key: 'new', label: '新建会话', icon: 'compose' },
      { key: 'mcp', label: 'MCP 管理', icon: 'settings' },
      { key: 'agents', label: 'Agents 设置', icon: 'agent' },
    ] as const;
    commands.push(
      ...desktopActions.map(({ key, label, icon }) => ({
        key,
        label,
        icon,
        group: '命令' as const,
        disabled: key === 'side' && !hasHistory,
        execute: () => onCommand(key),
      })),
    );
  }
  if (!botRoom && session.kind !== 'assistant' && view.messages.length) {
    commands.push({
      key: 'compact',
      group: '命令',
      label: '压缩上下文',
      icon: 'context',
      disabled: busy,
      execute: () =>
        void act({ type: 'compact', id: session.id }).catch((error) => setError(String(error))),
    });
  }
  if (ordinaryCommands || session.kind === 'assistant') {
    commands.push({
      key: 'reload-instructions',
      group: '命令',
      label: '重新读取项目说明',
      icon: 'file',
      aliases: ['instructions'],
      description: '当前：' + instructionsState,
      disabled: instructionsDisabled,
      execute: () => void reloadInstructions(),
    });
  }
  if (ordinaryCommands) {
    commands.push({
      key: 'export',
      group: '命令',
      label: '导出会话为 Markdown',
      icon: 'file',
      aliases: ['export'],
      execute: () => {
        void window.friendPi.exportSession(session.id).catch((error) => setError(String(error)));
      },
    });
    if (onCommand && hasHistory) {
      if (settings.desktop?.handoffEnabled !== false) {
        commands.push({
          key: 'handoff',
          group: '命令',
          label: '转至新会话继续',
          icon: 'forward',
          disabled: busy,
          aliases: ['交接'],
          execute: () => onCommand('handoff'),
        });
      }
      commands.push({
        key: 'fork',
        group: '命令',
        label: '复制为新会话',
        icon: 'copy',
        disabled: busy,
        execute: () => onCommand('fork'),
      });
    }
  }
  if (!botRoom && session.kind === 'chat') {
    for (const mode of ['plan', 'goal', 'normal'] as const) {
      commands.push({
        key: mode,
        group: '命令',
        label: workModeNames[mode] + '模式',
        icon: mode === 'goal' ? 'goal' : mode === 'plan' ? 'plan' : 'chat',
        aliases: mode === 'plan' ? ['计划'] : undefined,
        description: workModeDescriptions[mode],
        checked: workMode === mode,
        disabled: busy,
        execute: () => chooseMode(mode),
      });
    }
  }
  if (onAdopt) {
    commands.push({
      key: 'adopt',
      group: '命令',
      label: '交给助理跟进',
      icon: 'smart',
      disabled: busy,
      execute: onAdopt,
    });
  }
  if (canDelegate) {
    commands.push({
      key: 'delegate',
      group: '命令',
      label: '委派子任务',
      icon: 'swarm',
      checked: delegateSelected,
      execute: (text) =>
        setDraft(
          text.includes(delegateInstruction)
            ? text.replace(delegateInstruction, '').trimStart()
            : [text, delegateInstruction].filter(Boolean).join('\n'),
        ),
    });
  }
  // Project selection and the single-turn permission are explicit slash
  // actions. Merely matching text or choosing /delegate never grants access.
  if (ordinaryCommands && onNewProject) commands.push({
    key: 'new-project',
    group: '命令',
    label: '在其他项目新建会话',
    icon: 'folder',
    slashOnly: true,
    execute: () => setPicker('project'),
  });
  if (ordinaryCommands && waitScope) commands.push({
    key: 'delegate-options',
    group: '命令',
    label: '委派选项',
    icon: 'swarm',
    aliases: ['只读汇总'],
    slashOnly: true,
    execute: () => setPicker('delegation'),
  });
  if (!isManagedSession(session)) commands.push({
    key: 'permissions', group: '命令', icon: 'shield', slashOnly: true,
    label: '会话权限 · ' + permissionNames[session.permission],
    execute: () => setPicker('permission'),
  });
  commands.push(
    ...skills.map((name) => ({
      key: name,
      group: '技能' as const,
      label: name,
      icon: 'skills' as const,
      execute: (text: string) =>
        setDraft([text, '请使用「' + name + '」技能。'].filter(Boolean).join('\n')),
    })),
  );
  const shortcut = slashOpen ? slashCommandQuery(draft, caretRef.current) : undefined;
  const slashQuery = shortcut?.query;
  const slashVisible = slashOpen && slashQuery !== undefined && !picker;
  const matchingCommands = slashVisible ? matchCommands(commands, slashQuery) : [];
  const enabledCommands = matchingCommands.filter((command) => !command.disabled);
  const selectedCommand = enabledCommands.length
    ? enabledCommands[slashIndex % enabledCommands.length]
    : undefined;
  const staged = stagedCommand(draft, selectedShortcut?.id, commands, selectedShortcut?.at);
  function selectCommand(command: ComposerCommand, fromSlash: boolean) {
    if (command.disabled) return;
    setPreview(false);
    setSlashOpen(false);
    setPicker(undefined);
    setMention(undefined);
    setSkillQuery('');
    const id = commandId(command);
    setSelectedShortcut(undefined);
    textarea.current?.focus({ preventScroll: true });
    if (fromSlash && shortcut) {
      // Completing a shortcut cannot open files, start actions, or change permissions.
      const token = command.group === '技能' ? '请使用「' + command.key + '」技能。' : '/' + command.key + ' ';
      const position = shortcut.start + token.length;
      setDraft(draft.slice(0, shortcut.start) + token + draft.slice(caretRef.current));
      if (command.group !== '技能') setSelectedShortcut({ id, at: shortcut.start });
      requestAnimationFrame(() => textarea.current?.setSelectionRange(position, position));
    } else if (!fromSlash) command.execute(draft);
  }
  function toggleDelegate() {
    setPicker(undefined);
    setDraft(
      delegateSelected
        ? draft.replace(delegateInstruction, '').trimStart()
        : [draft, delegateInstruction].filter(Boolean).join('\n'),
    );
    textarea.current?.focus();
  }
  useEffect(() => {
    composing.current = false;
    setPicker(undefined);
    setMention(undefined);
    setListing(undefined);
    setExcerpt(undefined);
    setError('');
    setSubmitting(false);
    setSlashOpen(false);
    setQueueEditing(undefined);
    setQueueExpanded(true);
    setSelectedShortcut(undefined);
    setQueueBusy({});
    queuePendingRef.current = {};
    queueComposing.current = false;
  }, [session.id]);
  useEffect(() => {
    setQueueEditing((current) => {
      if (!current) return current;
      if (current.sessionId !== session.id || !queueManageable) return undefined;
      const item = view.queue.find((queuedItem) => queuedItem.id === current.id);
      if (!item || !canManageQueueItem(item) || voiceQueueText(item) !== current.original ||
          (item.revision ?? 0) !== current.revision) return undefined;
      return current;
    });
    // canManageQueueItem is derived from these inputs; avoid rerunning on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id, queueManageable, view.queue, view.submission]);
  useEffect(() => {
    // A composition interrupted by losing focus may never deliver compositionend.
    function clearStaleComposition() {
      composing.current = false;
    }
    window.addEventListener('blur', clearStaleComposition);
    return () => window.removeEventListener('blur', clearStaleComposition);
  }, []);
  useEffect(() => {
    if (!slashOpen) return;
    function close(event: MouseEvent) {
      if (!(event.target instanceof Element) || !event.target.closest('.pi-slash-menu,textarea')) {
        setSlashOpen(false);
      }
    }
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [slashOpen]);
  useEffect(() => {
    if (picker === 'voice' && !voiceAvailable) setPicker(undefined);
  }, [busy, picker, voiceAvailable]);
  useEffect(() => {
    if ((picker === 'delegation' && !waitScope) || (picker === 'project' && !onNewProject)) setPicker(undefined);
  }, [picker, waitScope, onNewProject]);
  useEffect(() => {
    if (!picker || picker === 'model') return;
    function close(event: MouseEvent) {
      // A submenu may already have replaced its trigger by the time this bubbles to window.
      const path = event.composedPath();
      if (
        !composeRoot.current ||
        !path.includes(composeRoot.current) ||
        !path.some((node) => node instanceof Element && node.matches('.pi-picker-anchor,.pi-active-mode,.pi-slash-menu'))
      ) {
        setPicker(undefined);
      }
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setPicker(undefined);
      textarea.current?.focus();
    }
    window.addEventListener('click', close);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', escape);
    };
  }, [picker]);
  useEffect(() => {
    if (focusVersion) textarea.current?.focus();
    setPicker(undefined);
    setSlashOpen(false);
  }, [focusVersion]);
  // Keep the inline draft's measured height while the popover fills its own
  // panel. On close even the first layout read must see the original height,
  // or Chromium clamps the transcript before the new measurement is ready.
  useLayoutEffect(() => {
    const el = textarea.current;
    const wrapper = el?.parentElement;
    if (editor.expanded || !el || !wrapper) return;
    const previous = wrapper.style.minHeight;
    wrapper.style.minHeight = wrapper.getBoundingClientRect().height + 'px';
    el.style.setProperty('--draft-height', '0px');
    const measured = el.scrollHeight;
    setWrapped(measured > 2.5 * parseFloat(getComputedStyle(el).lineHeight));
    el.style.setProperty('--draft-height', Math.min(176, Math.max(53, measured)) + 'px');
    wrapper.style.minHeight = previous;
  }, [draft, session.kind, preview, answering, editor.expanded]);
  // Switching modes remounts the keyed editor. Restore once, after sizing and
  // before auto-focus. A later save, snapshot or focus must not move the caret.
  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input || !draftEditor || draftEditor.text !== rawDraft) return;
    const saved = draftEditor.selection;
    if (saved && saved.end <= input.value.length) {
      input.setSelectionRange(saved.start, saved.end, saved.direction);
      input.scrollTop = saved.scrollTop;
    }
    draftEditor.selection = undefined;
    return () => {
      if (!draft || draftEditor.text !== rawDraft || input.value !== draft) return;
      draftEditor.selection = {
        start: input.selectionStart, end: input.selectionEnd,
        direction: input.selectionDirection, scrollTop: input.scrollTop,
      };
    };
  }, [draftEditor, rawDraft, draft]);
  useEffect(() => {
    if (!mentionOpen || mattersOnly || botRoom) return;
    let valid = true;
    const dir = mentionDir;
    setListing({ dir, paths: [], loading: true });
    void window.friendPi
      .list(session.id, dir)
      .then((paths) => {
        if (valid) setListing({ dir, paths, loading: false });
      })
      .catch((e) => {
        if (valid) {
          setError(String(e));
          setListing({ dir, paths: [], loading: false });
        }
      });
    return () => {
      valid = false;
    };
  }, [session.id, fileProject, mentionOpen, mentionDir, mattersOnly, botRoom]);
  useEffect(() => {
    if (!mentionOpen) return;
    function close(event: MouseEvent) {
      const path = event.composedPath();
      if (
        (textarea.current && path.includes(textarea.current)) ||
        path.some((node) => node instanceof Element && node.id === mentionId)
      )
        return;
      setMention(undefined);
    }
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [mentionOpen, mentionId]);
  function attach(paths: string[]) {
    if (!paths.length) return;
    setAttachments((current) => {
      const next = mergeDraftPaths(fileProject, [...current, ...paths]);
      if (new Set([...restoredAttachments, ...next]).size > 20) {
        queueMicrotask(() => setError('最多添加 20 份附件。'));
        return current;
      }
      return next;
    });
  }
  async function collect(load: () => Promise<string[]>) {
    setProcessing((n) => n + 1);
    setError('');
    try {
      attach(await load());
    } catch (error) {
      setError(
        String(error)
          .replace(/^Error: (?:Error invoking remote method '[^']+': Error: )?/, '')
          .trim(),
      );
    } finally {
      setProcessing((n) => n - 1);
      textarea.current?.focus();
    }
  }
  function focusDraft() {
    if (sessionIdRef.current === session.id && !document.querySelector('dialog[open]'))
      textarea.current?.focus({ preventScroll: true });
  }
  function paste(files: File[]) {
    if (botRoom) return setError('讨论组可引用本组交付文件。');
    void collect(async () => {
      const inputs = files.map(file => ({file, selected: window.friendPi.filePath(file, session.id)}));
      const selectedPaths = inputs.flatMap(({selected}) => selected ? [selected] : []);
      const count = mergeDraftPaths(fileProject, [...attachments, ...selectedPaths]).length;
      if (count + restoredAttachments.length + inputs.length - selectedPaths.length > 20)
        throw Error('最多添加 20 份附件。');
      const paths: string[] = [];
      for (const {file, selected} of inputs) {
        if (selected) {
          paths.push(selected);
          continue;
        }
        if (!file.type.startsWith('image/')) throw Error('请通过添加附件选择这个文件。');
        if (file.size > 10 * 1024 * 1024) throw Error('每张图片最多 10 MiB。');
        paths.push(
          await window.friendPi.pasteImage(session.id, new Uint8Array(await file.arrayBuffer()), file.type),
        );
      }
      return paths;
    });
  }
  async function pickFiles() {
    try {
      attach(await window.friendPi.pickFiles(session.id));
      textarea.current?.focus();
    } catch (e) {
      setError(String(e));
    }
  }
  function resolveFile(original: string, replacement?: string) {
    const live = files.live.current;
    if (!composeRoot.current || live.id !== session.id || live.project !== fileProject) return;
    if (live.restored.includes(original)) onResolveRestored?.(original, replacement);
    else setAttachments(current => replaceDraftFile(fileProject, current, original, replacement));
    files.recheck();
    setError('');
    focusDraft();
  }
  async function reselectFile(path: string) {
    setProcessing(n => n + 1);
    try {
      const selected = await window.friendPi.pickFiles(session.id);
      if (selected.length > 1) throw Error('一次仅替换一份资料，请只选择一个文件。');
      if (selected.length) resolveFile(path, selected[0]);
    } catch (error) { setError(String(error)); }
    finally { setProcessing(n => n - 1); }
  }
  const dropInChat = useEffectEvent((files: File[]) => paste(files));
  useEffect(() => {
    if (!personalMain) return;
    const shell = composeRoot.current?.parentElement?.querySelector<HTMLElement>(':scope > .pi-scroll-shell');
    if (shell) return listenForChatDrops(shell, setDragging, dropInChat);
  }, [personalMain, session.id]);
  function dropped(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length) paste(Array.from(e.dataTransfer.files));
  }
  function changeDraft(text: string, position: number, filesOnly?: boolean, inserted?: string | null) {
    setDraft(text, position, inserted);
    setPicker(undefined);
    caretRef.current = position;
    const prefix = text.slice(0, position);
    if (selectedShortcut && !stagedCommand(text, selectedShortcut.id, commands, selectedShortcut.at)) setSelectedShortcut(undefined);
    setSlashOpen(slashCommandQuery(text, position) !== undefined);
    setSlashIndex(0);
    const found = mentionAtCaret(botRoom ? prefix.replace(/＠/gu, '@') : prefix);
    if (found && !mention) setListing(undefined);
    setMention(found ? { ...found, filesOnly: Boolean(filesOnly ?? mention?.filesOnly) } : undefined);
    setMentionIndex(0);
  }
  function selectMention(option: MentionOption) {
    if (!mention) return;
    const start = mention.start;
    const end = start + mention.search.length + 1;
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const focusAt = (position: number) => {
      caretRef.current = position;
      requestAnimationFrame(() => {
        const input = textarea.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(position, position);
      });
    };
    setPicker(undefined);
    setSlashOpen(false);
    if (option.kind === 'bot') {
      const member = botMembers?.find(bot => bot.id === option.value);
      if (!member) return;
      const inserted = (before && !/\s$/u.test(before) ? ' ' : '') + '@' + member.name + ' ';
      setDraft(before + inserted + after);
      setMention(undefined);
      setMentionIndex(0);
      focusAt(start + inserted.length);
      return;
    }
    if (option.kind === 'wholeConversation') {
      setMention(undefined);
      setMentionIndex(0);
      references.insert(option.value, start, end, 'mention');
      return;
    }
    if (option.kind === 'conversation') {
      setMention(undefined);
      setMentionIndex(0);
      setExcerpt({ sessionId: session.id, sourceId: option.value, draft, start, end });
      return;
    }
    if (option.kind === 'file' && option.value.endsWith('/')) {
      const position = start + option.value.length + 1;
      changeDraft(before + '@' + option.value + after, position, mention.filesOnly);
      focusAt(position);
      return;
    }
    if (option.kind === 'file' || option.kind === 'local') {
      setDraft(before + after);
      setMention(undefined);
      setMentionIndex(0);
      if (option.kind === 'local') void pickFiles();
      else attach([option.value]);
      focusAt(start);
      return;
    }
    if (option.kind === 'matter' || option.kind === 'task' || option.kind === 'delivery') {
      setDraft(before + after);
      setMention(undefined);
      setMentionIndex(0);
      onTaskMention?.(option.value);
      focusAt(start);
      return;
    }
    const inserted =
      option.kind === 'agent'
        ? `请委派给「${option.label}」（agentId=${option.value}）。`
        : `请使用「${option.value}」技能。`;
    setDraft(before + inserted + after);
    setMention(undefined);
    setMentionIndex(0);
    focusAt(start + inserted.length);
  }
  function cancelExcerpt() {
    setExcerpt(undefined);
    requestAnimationFrame(() => textarea.current?.focus());
  }
  function insertExcerpt(text: string) {
    const pending = excerpt;
    if (!pending) return;
    const input = textarea.current;
    // The draft, session or textarea may have changed while the excerpt was being confirmed.
    if (
      !input ||
      !input.isConnected ||
      sessionIdRef.current !== pending.sessionId ||
      input.value !== pending.draft ||
      draftRef.current !== pending.draft
    ) {
      setExcerpt(undefined);
      setError('引用期间草稿或会话已改变，未插入对话摘录。请重新引用。');
      return;
    }
    const head = pending.draft.slice(0, pending.start);
    const tail = pending.draft.slice(pending.end);
    const lead = !head
      ? ''
      : head.endsWith('\n\n')
        ? head
        : head.endsWith('\n')
          ? head + '\n'
          : head + '\n\n';
    const trail = !tail
      ? ''
      : tail.startsWith('\n\n')
        ? tail
        : tail.startsWith('\n')
          ? '\n' + tail
          : '\n\n' + tail;
    const next = lead + text + trail;
    const position = lead.length + text.length;
    setExcerpt(undefined);
    setMention(undefined);
    setMentionIndex(0);
    setPicker(undefined);
    setSlashOpen(false);
    setDraft(next);
    caretRef.current = position;
    const target = input;
    requestAnimationFrame(() => {
      if (!target.isConnected) return;
      target.focus();
      target.setSelectionRange(position, position);
    });
  }
  async function send(alternate = false) {
    if (answering || links.blocked || !references.readyToSend()) return;
    if (slashVisible) {
      if (selectedCommand && !alternate) selectCommand(selectedCommand, true);
      return;
    }
    if (replyMode === 'unavailable' || dictating || sending.current || submitting || processing || needsVision || draftNotice?.restoring ||
        draftNotice?.missing || (!rawDraft.trim() && !attachments.length && !code)) return;
    if (staged) {
      if (staged.command.disabled) return setError('暂时不能执行这条命令，草稿已保留。');
      setSelectedShortcut(undefined);
      setDraft(staged.rest);
      staged.command.execute(staged.rest);
      return;
    }
    if (currentProfile?.unlocking) return;
    if (files.failed.length) {
      setError('请重选失效的附件，或移除后再发送。');
      return;
    }
    if (!settings.profiles.some((p) => p.id === (session.profileId || activeModel?.id) && !p.locked)) {
      onSettings();
      return;
    }
    // Two send events can run before React paints the disabled button. Reserve this choice synchronously.
    if (waitSelected) {
      if (claimedGrant.current === waitGrant) return;
      claimedGrant.current = waitGrant;
    }
    sending.current = true;
    setError('');
    setSubmitting(true);
    setPicker(undefined);
    setMention(undefined);
    setSlashOpen(false);
    const mode = workQuestions.following ? 'followUp' : alternate ? (settings.defaultMode === 'steer' ? 'followUp' : 'steer') : settings.defaultMode;
    try {
      const {text: message, conversationRefs} = botRoom
        ? {text: rawDraft.trim()}
        : conversationSubmission(session.id, rawDraft.trim());
      const labelNeeded = message && voiceDrafts.current.has(session.id) && !message.includes('【语音转写】');
      const body = labelNeeded ? '【语音转写】' + message : message;
      if (code) {
        const outgoing = withWorkReferences(session, body, code.items);
        const areas = code.items.filter(isArea);
        if (areas.length) {
          setAreaIssue(undefined);
          await checkPageAreas(session, areas, window.friendPi);
          const live = liveDraft.current;
          if (!composeRoot.current || live.items !== code.items || live.rawDraft !== rawDraft ||
              (draftEditor && draftEditor.text !== rawDraft) || live.attachments.length !== attachments.length ||
              live.attachments.some((path, n) => path !== attachments[n]))
            throw Error('草稿已变化，请核对后再发送。');
        }
        await onSend(outgoing, mode, attachments, undefined, conversationRefs, session.workspace);
        code.remove(code.items);
      } else await onSend(body, mode, attachments, waitSelected ? true : undefined, conversationRefs);
      editor.collapse();
      if (workQuestions.following) workQuestions.switchTo(false);
      if (waitSelected) setWaitGrant((current) => current === waitGrant ? undefined : current);
    } catch (e) {
      if (attachments.length) files.recheck();
      if (claimedGrant.current === waitGrant) claimedGrant.current = undefined;
      const detail = e instanceof Error ? e.message : String(e);
      if (personalMain && modelPermissions && !busy && !session.quota &&
          /当前模型可以使用对话与附件|这次模型选择或附件已变化/u.test(detail)) {
        setReviewModel(true);
        setPicker('model');
      } else if (e instanceof AreaVersionError) setAreaIssue(e);
      else setError(detail);
    } finally {
      sending.current = false;
      setSubmitting(false);
      if (!personalMain || document.activeElement === document.body || composeRoot.current?.contains(document.activeElement))
        textarea.current?.focus({ preventScroll: true });
    }
  }
  function keydown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    if (references.count && references.erase(event.key)) { event.preventDefault(); return; }
    const action = draftAction(keys, event.nativeEvent, editor.expanded, slashVisible || !!mention);
    if (action === 'newline') {
      // Keep the native editing and undo path for ordinary Enter/Shift+Enter.
      if (event.metaKey || event.ctrlKey || event.altKey) {
        event.preventDefault();
        const field = event.currentTarget;
        field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end');
        changeDraft(field.value, field.selectionStart);
      }
      return;
    }
    if (!event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !event.currentTarget.value) {
      if (suggestion.sentence && ['Tab', 'ArrowRight', 'Enter'].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) fillSuggestion(suggestion.sentence);
        return;
      }
      if (event.key === 'Escape' && (suggestion.card || suggestion.sentence)) {
        event.preventDefault();
        event.stopPropagation();
        suggestion.dismiss();
        return;
      }
    }
    if (event.repeat && event.key === 'Enter') {
      event.preventDefault();
      return;
    }
    if (slashVisible) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setSlashOpen(false);
        return;
      }
      if (enabledCommands.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        setSlashIndex((index) => (index + direction + enabledCommands.length) % enabledCommands.length);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (selectedCommand && action !== 'alternate') selectCommand(selectedCommand, true);
        return;
      }
    }
    if (mention) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMention(undefined);
        return;
      }
      const confirm = event.key === 'Tab' || (event.key === 'Enter' && action !== 'alternate');
      if (!mentionReady) {
        // The directory listing is still in flight: never send or select a stale row.
        if (
          confirm ||
          event.key === 'Enter' ||
          event.key === 'ArrowDown' ||
          event.key === 'ArrowUp'
        ) {
          event.preventDefault();
          return;
        }
      } else if (mentionOptionsList.length) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const direction = event.key === 'ArrowDown' ? 1 : -1;
          setMentionIndex(
            (index) =>
              ((index % mentionOptionsList.length) + direction + mentionOptionsList.length) %
              mentionOptionsList.length,
          );
          return;
        }
        if (confirm) {
          event.preventDefault();
          event.stopPropagation();
          const selected = mentionOptionsList[mentionActive] || mentionOptionsList[0];
          if (selected) selectMention(selected);
          return;
        }
      } else if (event.key === 'Enter') {
        // Empty result: keep the draft instead of sending it.
        event.preventDefault();
        return;
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault();
        return;
      }
    }
    if (event.key === 'Escape') {
      setMention(undefined);
      setPicker(undefined);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (action === 'send' || (action === 'alternate' && busy)) void send(action === 'alternate');
    }
  }
  const update = async (permission: Permission) => {
    setPicker(undefined);
    try {
      await act({ type: 'update', id: session.id, patch: { permission } });
    } catch (e) {
      setError(String(e));
    }
  };
  function startQueueEdit(item: QueueItem) {
    if (!canManageQueueItem(item) || queueEditing) return;
    if (queuePendingRef.current[queueKey(session.id, item.id)]) return;
    setQueueExpanded(true);
    queueComposing.current = false;
    setError('');
    const text = voiceQueueText(item);
    setQueueEditing({ sessionId: session.id, id: item.id, text, original: text, revision: item.revision ?? 0 });
  }
  function cancelQueueEdit() {
    if (!queueEditing) return;
    const key = queueKey(queueEditing.sessionId, queueEditing.id);
    if (queuePendingRef.current[key]) return;
    queueComposing.current = false;
    setQueueEditing(undefined);
    requestAnimationFrame(() => {
      const button = queueEditButtons.current.get(key);
      if (button?.isConnected && !button.disabled) button.focus();
    });
  }
  function queueAction(item: QueueItem, op: QueueOp, text?: string) {
    const allowed = op === 'acknowledge'
      ? item.resumedQuestion === true && item.status === 'uncertain'
      : canManageQueueItem(item);
    if (!allowed) return;
    const key = queueKey(session.id, item.id);
    if (queuePendingRef.current[key]) return;
    const requestSession = session.id;
    const editText = (text ?? item.text).trim();
    if (op === 'edit' && (!editText || editText === item.text.trim())) return;
    const token = ++queueTokenRef.current;
    queuePendingRef.current[key] = { op, token };
    setError('');
    setQueueBusy((current) => ({ ...current, [key]: op }));
    const request = op === 'acknowledge'
      ? act({ type: 'dequeue', id: requestSession, requestId: item.id })
      : act({ type: 'queueEdit', id: requestSession, requestId: item.id, op,
          ...(op === 'edit' ? { text: editText, revision: queueEditing?.revision ?? item.revision ?? 0 }
            : { revision: item.revision ?? 0 }) });
    void request
      .then(() => {
        if (sessionIdRef.current !== requestSession || queuePendingRef.current[key]?.token !== token) return;
        if (op === 'remove' && workVoiceKind(item.id)) workCall?.withdraw(item.id);
        if (op === 'edit') {
          if (workVoiceKind(item.id)==='adjust') workCall?.revised(item.id,voiceQueueText({id:item.id,text:editText}));
          setQueueEditing((current) =>
            current && current.sessionId === requestSession && current.id === item.id ? undefined : current,
          );
          queueComposing.current = false;
        }
      })
      .catch((error) => {
        if (sessionIdRef.current === requestSession && queuePendingRef.current[key]?.token === token) {
          setError(op === 'acknowledge' ? '暂时无法清除续接提示，请核对任务面板。' :
            error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (queuePendingRef.current[key]?.token !== token) return;
        delete queuePendingRef.current[key];
        setQueueBusy((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      });
  }
  function saveQueueEdit(item: QueueItem) {
    if (!queueEditing || queueEditing.sessionId !== session.id || queueEditing.id !== item.id) return;
    if (queueComposing.current) return;
    if (workVoiceKind(item.id)==='adjust') {
      if (adjustmentReview(queueEditing.text).blocked) {
        setError('请写清要调整的对象和范围，提问或敏感操作请分开处理。');
        return;
      }
      queueAction(item,'edit',voicePrefix+queueEditing.text.trim());
    } else queueAction(item, 'edit', queueEditing.text);
  }
  function queueEditKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!queueEditing) return;
    if (queueComposing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      if (event.key === 'Escape') event.stopPropagation();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelQueueEdit();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || queuePendingRef.current[queueKey(session.id, queueEditing.id)]) return;
      const item = queued.find((queuedItem) => queuedItem.id === queueEditing.id);
      if (item) saveQueueEdit(item);
    }
  }
  const modelControlDisabled = busy || !!session.quota || !!modelDisabled;
  const contextActions = {
    compact: !botRoom && hasHistory ? () => act({ type: 'compact', id: session.id }) : undefined,
  };
  const modelControl = <ModelPicker
              key={'model-' + session.id}
              label="会话模型"
              profiles={settings.profiles}
              active={picker === 'model'}
              onOpen={(v) => { setReviewModel(false); setPicker(v ? 'model' : undefined); }}
              reviewCurrent={reviewModel}
              disabled={modelControlDisabled}
              binding={{ profileId: session.profileId, model: session.model, choice: session.thinkingChoice }}
              boundary={{
                owner: session.kind === 'assistant' ? session.id : undefined,
                personal: modelPermissions,
                hasContent: hasHistory || hasContent || !!messageQuote || !!taskReference,
                attachments,
                fileNames: attachments.map(nameOf),
              }}
              choose={async (profile, chatOnce) => {
                await act({ type: 'update', id: session.id, patch: { profileId: profile.id },
                  ...(chatOnce && { chatOnce }) });
                if (reviewModel) {
                  setReviewModel(false);
                  setPicker(undefined);
                  textarea.current?.focus({ preventScroll: true });
                }
              }}
              adjust={(choice, p) => act({ type: 'thinking', id: session.id, profileId: p.id, choice })}
              advisor={
                canChooseAdvisor
                  ? {
                      id: session.advisorProfileId || '',
                      choice: session.advisorThinkingChoice,
                      stale: session.advisorStale,
                      choose: (id, choice) => act({ type: 'advisor', id: session.id, profileId: id, choice }),
                    }
                  : undefined
              }
              advisorUnavailable={eligibleForAdvisor
                ? { reason: '尚未启用', manage: onModelOptions && (() => onModelOptions('顾问')) }
                : { reason: '仅普通 Work 对话可用' }}
              context={{
                usage: view.contextUsage,
                showUsage: prefs.showContext,
                ...contextActions,
              }}
              manage={onSettings}
            />;

  function receiveTranscript(text: string) {
    const current = textarea.current?.value ?? draft;
    const body = [current, voicePrefix + text].filter(Boolean).join('\n');
    if (body.length > 180000) {
      setError('草稿过长，请先缩短已有内容。');
      return;
    }
    setPicker(undefined);
    suggestion.dismiss();
    setDraft(body);
    requestAnimationFrame(() => textarea.current?.focus());
  }
  return (
    <div className="pi-compose-wrap" ref={composeRoot}>
      {personalStatus}
      {personalCall && <VoiceBar call={personalCall} prompt={{
        model: session.model || currentProfile?.model,
        draft: !!draft.trim() || !!messageQuote,
        attachments: new Set([...attachments, ...restoredAttachments]).size,
        reference: taskReference,
        disabled: !!processing || submitting || !!queueEditing || dictating || !!currentProfile?.unlocking,
        input: textarea,
      }}/>}
      {excerpt && (
        <ConversationExcerpt
          sourceId={excerpt.sourceId}
          targetId={session.id}
          onCancel={cancelExcerpt}
          onInsert={insertExcerpt}
        />
      )}
      <PendingRequests view={workQuestions.remaining} act={act} onRevisePlan={compactWork && !side ? text => {
        if (sessionIdRef.current !== session.id) return;
        const next = [draftRef.current, text].filter(Boolean).join('\n\n');
        setDraft(next);
        requestAnimationFrame(() => {
          const input = textarea.current;
          if (!input?.isConnected || input.value !== next) return;
          input.focus({ preventScroll: true });
          input.setSelectionRange(next.length, next.length);
        });
      } : undefined} />
      {workQuestions.current && !review && (
        <WorkQuestion view={view} state={workQuestions} act={act} focus={!side} actionForKey={event => inputAction(keys, event)}
          onQuestionSettings={onQuestionSettings}
          focusNext={() => textarea.current?.focus({ preventScroll: true })} stop={stopCurrent} />
      )}
      {answering && workCall && <WorkSpeech model={workCall} context="chat" hasDraft={!!rawDraft.trim() || !!code} />}
      {review && workCall && <WorkSpeech model={workCall} context="chat"
        disabled={!!processing || submitting || !!currentProfile?.unlocking || !!queueEditing} />}
      {ordinaryCommands && !session.isChild && !session.takeover && workMode === 'goal' && (
        <GoalPanel
          key={session.id + session.goal?.version}
          sessions={conversations}
          onSelectSession={onSelectSession}
          session={session}
          act={act}
          busy={busy}
          onError={setError}
        />
      )}
      {currentProfile?.unlocking && (
        <div className="pi-key-status" role="status">
          <Icon name="shield" size={15} />
          <span>正在恢复模型连接，可先查看会话或编辑草稿。</span>
          <button type="button" onClick={onSettings}>模型设置</button>
        </div>
      )}
      {!busy &&
        view.unresolved?.map((call) => {
          const row = onInspectCheck && pendingCheck(view, call);
          if (row && onInspectCheck) return (
            <ReviewPause key={call.id} view={view} row={row} onOpen={() => onInspectCheck(row.id)}
              verify={async () => {
                try { await act({ type: 'verified', id: session.id, requestId: call.id }); }
                catch (e) { setError(String(e)); }
              }} />
          );
          return (
            <div key={call.id} className="pi-pending-card pi-effect-check" role="status">
              <div className="pi-pending-heading">
                <Icon name="shield" size={16} />
                <strong>操作待核实</strong>
                <span title={call.target}>{toolName(call.target)}</span>
                <time dateTime={new Date(call.at).toISOString()}>{new Date(call.at).toLocaleString()}</time>
              </div>
              <div className="pi-pending-body">
                <span>操作可能已生效，请核对实际文件或目标服务。确认后只解除暂停，不会重新提交。</span>
                <button
                  className="pi-button"
                  onClick={() =>
                    void act({ type: 'verified', id: session.id, requestId: call.id }).catch((e) =>
                      setError(String(e)),
                    )
                  }
                >
                  我已核实结果
                </button>
              </div>
            </div>
          );
        })}
      {recheck ? (
        <section className="we-resume" aria-label="恢复检查">
          <div><strong>{stopped ? '已暂停' : '检查中断'}</strong><span>已记录写入 · {recheck.file}</span></div>
          <small>从上次检查继续，不重复写入或外发。执行项目测试前会请你核对脚本。</small>
          {rewindStart && onPreviewRewind && (
            <button type="button" className="pi-button" disabled={resuming || submitting || !!draftNotice?.restoring}
              onClick={() => onPreviewRewind(rewindStart)}>预览本轮回退</button>
          )}
          <button type="button" className="pi-button pi-primary" disabled={resuming || submitting || !!draftNotice?.restoring}
            onClick={() => {
              setResuming(true);
              void act({ type: 'resume', id: session.id, checkReceipt: recheck.id }).catch(e => setError(String(e)))
                .finally(() => setResuming(false));
            }}>继续复核</button>
        </section>
      ) : stopped && (
        <div className="stopped-chat" role="status">
          <strong>已停止</strong>
          <span>·　{stoppedCount(queued)}</span>
          {!queued.length && !(workMode === 'goal' && session.goal && session.goal.status !== 'completed') && (
            <button type="button" className="pi-button" disabled={resuming || submitting || !!draftNotice?.restoring}
              onClick={() => {
                setResuming(true);
                void act({ type: 'resume', id: session.id }).catch(e => setError(String(e)))
                  .finally(() => setResuming(false));
              }}>
              <span aria-hidden="true">▷</span> 恢复执行
            </button>
          )}
        </div>
      )}
      {compactWork && !side && !answering && !review && (
        <WorkExecution view={view} inspect={onInspectCheck} pause={stopCurrent} />
      )}
      {queued.length > 0 && (
        <div className="pi-queue" data-stopped={stopped || undefined}>
          {!stopped && !(queued.length===1 && queued[0].status==='queued' && workVoiceKind(queued[0].id)==='adjust') &&
          <div className="pi-queue-heading">
            <Icon name="rounds" size={15} />
            {queueCollapsible ? (
              <div className="pi-queue-summary" aria-label="待处理消息分类摘要">
                {queueSummary.filter(item => item.count > 0).map(({ mode, count, delivered }) => (
                  <span key={mode}>
                    <b>{modeName(mode)} {count} 条</b>
                    {delivered > 0 && <small>{delivered} 条需核对 · 不可编辑</small>}
                  </span>
                ))}
              </div>
            ) : (
              <>待处理消息 <span>{queued.length}</span></>
            )}
            {queueCollapsible && (
              <button
                type="button"
                className="pi-queue-toggle"
                aria-expanded={queueExpandedVisible}
                aria-controls={queueListId}
                aria-label={
                  (queueExpandedVisible ? '收起' : '展开') +
                  '待处理消息 · ' +
                  queueSummary.map(({ mode, count }) => modeName(mode) + ' ' + count + ' 条').join('，')
                }
                title={
                  queueEditing
                    ? '编辑消息时保持队列展开'
                    : queueExpandedVisible
                      ? '收起待处理消息'
                      : '展开待处理消息'
                }
                disabled={!!queueEditing}
                onClick={() => setQueueExpanded((current) => !current)}
              >
                <span aria-hidden="true">{queueExpandedVisible ? '收起' : '展开'}</span>
              </button>
            )}
          </div>}
          {queuePreview && (
            <button
              type="button"
              className="pi-queue-preview"
              title={queuePreview.item.text.slice(0, 500)}
              aria-label={
                '编辑下一条' + modeName(queuePreview.item.mode) + '消息 ' + queuePreview.item.text.slice(0, 100)
              }
              disabled={!!queuePreview.pendingOp}
              onClick={() => startQueueEdit(queuePreview.item)}
            >
              <span className="pi-queue-preview-label">
                下一条 · {modeName(queuePreview.item.mode)}
              </span>
              <span className="pi-queue-preview-text">{queuePreview.item.text.slice(0, 500)}</span>
              <span className="pi-queue-preview-action" aria-hidden="true">编辑</span>
            </button>
          )}
          <div className="pi-queue-items" id={queueListId} tabIndex={-1}>
            {queueCollapsedEntries.map(({ item, pendingOp, manageable, editing }) => {
              const voice = item.status==='queued' && workVoiceKind(item.id)==='adjust';
              const shown=voiceQueueText(item);
              const take = item.status === 'queued' && !!item.revision && busy && !editing &&
                !voice && !item.companionRef && !item.resumedQuestion && !replyMode &&
                (queueManageable || (personalMain && session.kind === 'assistant'));
              if (item.resumedQuestion) {
                const noteId = queueListId + '-resumed-' + item.id;
                return (
                  <div className="pi-queued-item is-delivered" key={item.id}>
                    <span className="pi-queue-mode">需核对</span>
                    <span id={noteId} role="status" style={{ whiteSpace: 'normal' }}>{item.text}</span>
                    <button type="button" className="pi-queue-action" aria-describedby={noteId}
                      title="清除此提示" disabled={!!pendingOp} onClick={() => queueAction(item, 'acknowledge')}>
                      {pendingOp === 'acknowledge' ? '处理中' : '已核对'}
                    </button>
                  </div>
                );
              }
              return (
                <div
                  className={
                    'pi-queued-item' +
                    (voice ? ' wf-queued' : '') +
                    (editing ? ' is-editing' : '') +
                    (item.status === 'uncertain' ? ' is-delivered' : '')
                  }
                  key={item.id}
                >
                  <span className="pi-queue-mode" role={voice ? "status" : undefined}>
                    {voice && <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7">
                      <circle cx="10" cy="10" r="8"/><path d="M10 5v5l4 2"/>
                    </svg>}
                    {voice ? '已排队，等待工作会话确认' : item.status === 'uncertain' ? item.unconsumed ? '未发出' : '待核对' : modeName(item.mode)}
                  </span>
                  {editing ? (
                    <>
                      <textarea
                        className="pi-queue-edit-input"
                        aria-label="编辑待处理消息"
                        value={editing.text}
                        disabled={!!pendingOp}
                        autoFocus
                        rows={1}
                        onChange={(event) => {
                          const text = event.target.value;
                          setQueueEditing((current) =>
                            current && current.sessionId === session.id && current.id === item.id
                              ? { ...current, text }
                              : current,
                          );
                        }}
                        onKeyDown={queueEditKeyDown}
                        onCompositionStart={() => {
                          queueComposing.current = true;
                        }}
                        onCompositionEnd={() => {
                          queueComposing.current = false;
                        }}
                        onBlur={() => {
                          queueComposing.current = false;
                        }}
                      />
                      <button
                        type="button"
                        className="pi-queue-action pi-queue-save"
                        title="保存修改并提交主机确认（Enter）"
                        disabled={
                          !!pendingOp ||
                          !editing.text.trim() ||
                          editing.text.trim() === editing.original.trim()
                        }
                        onClick={() => saveQueueEdit(item)}
                      >
                        {pendingOp === 'edit' ? '保存中' : '保存'}
                      </button>
                      <button
                        type="button"
                        className="pi-queue-action pi-queue-cancel"
                        title="放弃修改（Esc）"
                        disabled={!!pendingOp}
                        onClick={cancelQueueEdit}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <span
                        className={queueCollapsible && !manageable ? 'pi-queue-locked' : undefined}
                        title={shown}
                      >
                        {shown || item.attachments.map(nameOf).join('、')}
                        {stopped && !!item.text && !!item.attachments.length && (
                          <small>附件 · {item.attachments.map(nameOf).join('、')}</small>
                        )}
                        {take && <small className="pi-queue-state">排队中，尚未送达</small>}
                        {queueCollapsible && !manageable && !take && (
                          <small
                            className="pi-queue-notice"
                            title={item.status === 'uncertain' ? '投递结果需核对，不能编辑' : '不可编辑'}
                          >
                            {item.status === 'uncertain' ? '投递结果需核对 · 不可编辑' : '不可编辑'}
                          </small>
                        )}
                      </span>
                      {manageable && (
                        <>
                          <button
                            ref={(button) => {
                              const key = queueKey(session.id, item.id);
                              if (button) queueEditButtons.current.set(key, button);
                              else queueEditButtons.current.delete(key);
                            }}
                            type="button"
                            className="pi-queue-action pi-queue-edit"
                            title="编辑这条待处理消息"
                            disabled={!!pendingOp || !!draftNotice?.restoring || (!!queueEditing && !editing)}
                            onClick={() => startQueueEdit(item)}
                          >
                            编辑
                          </button>
                          {item.mode === 'followUp' && (
                            <button
                              type="button"
                              className="pi-queue-action pi-queue-steer"
                              title="插入当前轮次并优先处理"
                              disabled={!!pendingOp || !!draftNotice?.restoring}
                              onClick={() => queueAction(item, 'steer')}
                            >
                              {pendingOp === 'steer' ? '插入中' : '本轮优先'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="pi-queue-action pi-queue-remove"
                            title="移除这条待处理消息"
                            disabled={!!pendingOp || !!draftNotice?.restoring}
                            onClick={() => queueAction(item, 'remove')}
                          >
                            {voice ? pendingOp==='remove'?'撤回中':'撤回' : pendingOp === 'remove' ? '移除中' : '移除'}
                          </button>
                        </>
                      )}
                    </>
                  )}
                  {workCall && liveVoice && liveVoice.item===item && <WorkSpeech model={workCall} context="chat" queued
                    hasDraft={!!rawDraft.trim() || !!attachments.length || !!messageQuote || !!code}/>}
                  {(take || item.status === 'uncertain') && onRestoreDraft && (
                    <button
                      type="button"
                      title="取回消息到草稿"
                      aria-label={take ? '取回编辑' : '取回'}
                      className="pi-queue-action pi-queue-retrieve"
                      data-restore-draft={item.id}
                      disabled={!!draftNotice?.restoring || !!pendingOp || !!queueEditing || submitting ||
                        (busy && !take) || !!session.quota}
                      onClick={() => {
                        if (taskReference || messageQuote || references.count || code) {
                          setError('当前草稿已有引用，请先手动移除引用，再取回这条消息。');
                          return;
                        }
                        if (new Set([...attachments,...restoredAttachments,...item.attachments]).size > 20) {
                          setError('合并后附件超过 20 个，请先整理草稿。');
                          return;
                        }
                        setError('');
                        void onRestoreDraft(item).then(focusDraft)
                          .catch(e => setError(e instanceof Error ? e.message : String(e)));
                      }}
                    >
                      {draftNotice?.restoring === item.id ? '取回中' : take ? '取回编辑' : '取回到草稿'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {draftNotice?.message && (
        <div className="pi-draft-status" data-draft-status role="status">
          {draftNotice.message}
          {session.kind === 'assistant' && !draftNotice.restoring && ' 如需引用事项，请重新选择。'}
        </div>
      )}
      {error && !editor.expanded && (
        <div className="pi-compose-error" role="alert">
          {error}
          <button onClick={() => setError('')} aria-label="关闭错误">
            ×
          </button>
        </div>
      )}
      {suggestion.card && (
        <NextStep
          input={textarea}
          card={suggestion.card}
          choose={fillSuggestion}
          dismiss={suggestion.dismiss}
        />
      )}
      {suggestion.sentence && (
        <NextSentence text={suggestion.sentence} choose={fillSuggestion} dismiss={suggestion.dismiss} />
      )}
      <section
        ref={editor.box}
        className={'pi-composer' + (dragging ? ' is-dragging' : '')}
        data-expanded={editor.expanded || undefined}
        popover={editor.expanded ? 'manual' : undefined}
        role={editor.expanded ? 'dialog' : undefined}
        aria-label={editor.expanded ? '编辑草稿' : '消息输入框'}
        onKeyDown={event => {
          if (editor.expanded && event.key === 'Escape' && !event.defaultPrevented && !picker &&
              !event.nativeEvent.isComposing && !(event.target instanceof Element && event.target.closest('dialog[open]'))) {
            event.preventDefault();
            event.stopPropagation();
            editor.close();
          }
        }}
        data-answering={answering || undefined}
        inert={answering}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={dropped}
      >
        {!review && (editor.expanded || (draft.trim() && (wrapped || draft.length > 120 || /\n.*\n/.test(draft)))) &&
          <DraftSizeControl draft={draft} editor={editor} />}
        {editor.expanded && error && <div className="pi-compose-error" role="alert">
          {error}<button onClick={() => setError('')} aria-label="关闭错误">×</button>
        </div>}
        {session.kind === 'chat' && workMode !== 'normal' && (
          <button type="button" className="pi-active-mode" disabled={busy}
            title={busy ? workModeDescriptions[workMode] : '退出' + workModeNames[workMode] + '模式'}
            aria-label={'退出' + workModeNames[workMode] + '模式'}
            onClick={() => chooseMode('normal')}>
            <Icon name={workMode === 'goal' ? 'goal' : 'plan'} size={14} />
            {workModeNames[workMode]}模式
            {!busy && <span aria-hidden="true">×</span>}
          </button>
        )}
        {!review && references.summary}
        {!review && code && <CodeReferences draft={code} disabled={submitting || !!draftNotice?.restoring}
          focus={focusDraft} areaIssue={areaIssue} onReselect={onReselectArea && (item => {
            editor.collapse();
            onReselectArea(item);
          })} />}
        {!review && <CardDraftTray links={links} error={setError} disabled={submitting || !!draftNotice?.restoring} />}
        {workCall && <WorkDeliveryWarnings model={workCall} pending={()=> {
          if(!queued.length) return false;
          setQueueExpanded(true);
          requestAnimationFrame(()=>document.getElementById(queueListId)?.focus());
          return true;
        }} />}
        {workCall && !answering && !review && !liveVoice && <WorkSpeech model={workCall} context="chat"
          completedCheck={typeof workCall.notice==='object' && endedWithCheck(view.messages)}
          disabled={!!processing || submitting || !!currentProfile?.unlocking || !!queueEditing}
          onCancel={()=>{setPreview(false);returnToDraft(textarea.current)}}
          hasDraft={!!draft.trim() || !!attachments.length || !!messageQuote || !!code} />}
        {waitSelected && (
          <button
            type="button"
            className="pi-wait-grant"
            data-wait-summary-active=""
            aria-label="取消本轮重开后只读汇总"
            disabled={submitting}
            onClick={() => {
              setWaitGrant(undefined);
              textarea.current?.focus();
            }}
          >
            <Icon name="eye" size={14} />
            本轮 · 重开后只读汇总
            <span aria-hidden="true">×</span>
          </button>
        )}
        {!!draftNotice?.missing && (
          <div className="pi-restored-attachments" role="alert" data-draft-missing={draftNotice.missing}>
            <Icon name="file" size={14} />
            <div>
              <strong>有 {draftNotice.missing} 处附件或引用无法恢复</strong>
              <small>正文已保留。请重新添加缺少的材料，或确认不再需要。</small>
            </div>
            <button type="button" onClick={onConfirmMissing}>已核对</button>
          </div>
        )}
        <DraftFileProblems failed={files.failed} ready={files.available.length}
          disabled={submitting || !!processing} retry={reselectFile} remove={path => resolveFile(path)} />
        {messageQuote && (
          <MessageQuoteCard
            key={messageQuote.id}
            quote={messageQuote}
            author={quoteAuthor}
            onRemove={() => {
              onQuoteChange(withoutTextQuote(messageQuote));
              textarea.current?.focus();
            }}
            onRemoveVisual={index => {
              onQuoteChange(removeVisualQuote(messageQuote, index));
              textarea.current?.focus();
            }}
          />
        )}
        {taskReference?.fileReply ? (
          <div className="pi-task-reference pa-version-pin" data-kind="file">
            <button className="pi-reference-locate" type="button" onClick={onLocateTaskReference}
              aria-label={'查看引用快照 ' + taskReference.title + ' · ' + taskReference.meta}>
              <Icon name="file" size={15}/>
              <strong>{taskReference.title}</strong>
              <span>{taskReference.meta}</span>
              <span>仅本次引用这版快照</span>
            </button>
            {taskReference.fileReply.original && <button type="button" onClick={taskReference.fileReply.original.open}>
              <Icon name="eye" size={14}/>{taskReference.fileReply.original.label}
            </button>}
            <button type="button" className="pa-version-exit" onClick={() => {
              onClearTaskReference?.();
              textarea.current?.focus();
            }}>
              <Icon name="back" size={14}/>{taskReference.fileReply.exit}
            </button>
          </div>
        ) : taskReference &&
          (() => {
            const kind = taskReference.file ? 'file' : personalMain || taskReference.matter ? 'matter' : 'task';
            const prefix = taskReference.following ? '持续引用' : kind === 'file' ? '引用文件' : kind === 'matter' ? '引用整个事项' : '引用任务';
            const locateLabel =
              kind === 'file' ? '定位引用文件 ' : kind === 'matter' ? '定位引用事项 ' : '定位引用任务 ';
            const removeLabel =
              kind === 'file' ? '移除文件引用' : kind === 'matter' ? '移除事项引用' : '移除任务引用';
            const icon = kind === 'file' ? 'file' : kind === 'matter' ? 'reply' : 'rounds';
            return (
              <div
                className="pi-task-reference"
                data-kind={kind}
                data-following={taskReference.following || undefined}
                data-invalid={taskReference.invalid || undefined}
              >
                <button
                  type="button"
                  className="pi-reference-locate"
                  title={taskReference.following ? '后续消息都将引用「' + taskReference.title + '」，点 × 解除' : taskReference.title}
                  aria-label={locateLabel + taskReference.title}
                  aria-description={personalMain ? '在右侧查看事项，不改变草稿' : taskReference.meta}
                  disabled={taskReference.invalid}
                  onClick={onLocateTaskReference}
                >
                  <Icon name={icon} size={14} />
                  <span className="pi-reference-title" title={taskReference.title}>
                    {taskReference.following ? taskReference.title : prefix + ' · ' + taskReference.title}
                  </span>
                  {taskReference.following && <span className="pa-following">持续引用</span>}
                </button>
                {(!personalMain || taskReference.file) && taskReference.meta && (
                  <small className="pi-reference-meta" title={taskReference.meta}>
                    {taskReference.meta}
                  </small>
                )}
                <button
                  type="button"
                  className="pi-reference-remove"
                  aria-label={removeLabel}
                  title={removeLabel}
                  onClick={() => {
                    onClearTaskReference?.();
                    textarea.current?.focus();
                  }}
                >
                  ×
                </button>
              </div>
            );
          })()}
        {files.available.length > 0 && (
          <div className="pi-attachments">
            {files.available.map((path) => (
              <DraftChip
                key={path}
                id={session.id}
                path={path}
                source={restoredCaptureSource(path, verifiedCaptures)}
                onReturn={focusDraft}
                onRemove={() => setAttachments((current) => current.filter((p) => p !== path))}
              />
            ))}
            {supplyHint}
          </div>
        )}
        {mediaUsage.overBudget && (
          <div
            className="pi-image-budget is-over"
            role="alert"
            data-image-budget="over"
            data-image-budget-source={view.imageUsage ? 'context' : 'estimate'}
          >
            <span className="pi-image-budget-label">图片媒体预算</span>
            <span>
              {view.imageUsage ? '当前上下文图片' : '会话图片（含历史，估算）'} {mediaUsage.count} 张 · 约{' '}
              {imageMediaMiB(mediaUsage.bytes)} / {imageMediaMiB(IMAGE_MEDIA_BUDGET_BYTES)} MiB
              {view.imageUsage ? '（含工具图片）' : ''}
            </span>
            <span>
              {view.imageUsage
                ? '当前上下文图片已超限，过大请求可能被拒绝；「去掉图片重试」只处理最后一条用户消息中的图片。'
                : '会话图片估算可能超限，过大请求可能被拒绝。超限估算包含历史图片；「去掉图片重试」只处理最后一条用户消息中的图片。'}
            </span>
          </div>
        )}
        {view.toolAllowlist?.length ? (
          <div className="pi-tool-allowlist" role="group" aria-label="本会话始终允许的工具">
            <span className="pi-tool-allowlist-label">本会话始终允许</span>
            {view.toolAllowlist.map((tool) => (
              <button
                type="button"
                key={tool}
                className="pi-tool-allowance"
                title={'点击撤销本会话始终允许 ' + tool}
                aria-label={'撤销本会话始终允许 ' + tool}
                onClick={() => void act({ type: 'revokeToolAllowance', id: session.id, tool })}
              >
                {tool} <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        ) : null}
        {view.projectInstructions?.warning && (
          <div
            className="pi-project-instructions is-warning"
            data-project-instructions="warning"
            role="status"
            aria-live="polite"
          >
            <span className="pi-project-instructions-label">项目说明</span>
            <span>{view.projectInstructions.warning}</span>
          </div>
        )}
        {!!processing && (
          <div role="status" className="pi-picture-note">
            正在添加附件…
          </div>
        )}
        {needsVision && (
          <div className="pi-picture-note" role="alert">
            当前模型仅支持文本，请切换到支持图片的模型或移除图片。
            <button type="button" onClick={() => setPicker('model')}>
              切换模型
            </button>
          </div>
        )}
        {showPreview && (
          <div className="pi-draft-tools">
            <button
              type="button"
              aria-pressed={preview}
              onClick={() => {
                setPreview(!preview);
                setPicker(undefined);
                setMention(undefined);
                setSlashOpen(false);
                if (preview) requestAnimationFrame(() => textarea.current?.focus());
              }}
            >
              {preview ? '继续编辑' : '预览排版'}
            </button>
          </div>
        )}
        {onComputerSettings && !review && !replyMode && !session.archived &&
          <ComputerPauseHint draft={draft} open={onComputerSettings}/>}
        {!review && preview && showPreview && (
          <div className="pi-draft-preview" aria-label="消息预览">
            <UserText text={draft} />
          </div>
        )}
        {staged && <div className="pi-shortcut-hint" role="status">
          <span>{keyLabel} 执行「{staged.command.label}」，不会发送正文</span>
          <button type="button" onClick={() => { setSelectedShortcut(undefined); setDraft(staged.rest); focusDraft(); }}>取消命令</button>
        </div>}
        <div className="pi-compose-input" hidden={!!review || (preview && showPreview)}>
          <textarea
            ref={textarea}
            onPaste={(event) => {
              const files = Array.from(event.clipboardData.files);
              if (files.length) {
                event.preventDefault();
                paste(files);
                return;
              }
              const text = event.clipboardData.getData('text/plain');
              if (botRoom) {
                if (/^friend:\/\/conversation\//i.test(text.trim())) {
                  event.preventDefault();
                  setError('讨论组只能引用本组消息。');
                }
                return;
              }
              if (references.paste(text)) { event.preventDefault(); return; }
              const decision = longPasteDecision(text);
              if (decision === 'inline') return;
              event.preventDefault();
              if (decision === 'too-large') {
                setError('粘贴文本超过 96 KiB，未加入对话。可保存为文件后用 @ 引用，或缩小后重试。');
                return;
              }
              if (new Set([...attachments, ...restoredAttachments]).size >= 20) {
                setError('最多添加 20 份附件。');
                return;
              }
              void collect(async () => [await window.friendPi.pasteText(session.id, text)]);
            }}
            rows={2}
            aria-label={side ? '侧栏输入消息 · ' + session.title : '输入消息'}
            aria-description={references.description}
            aria-controls={mention ? mentionId : undefined}
            aria-activedescendant={
              mention && mentionReady && mentionOptionsList.length
                ? mentionId + '-' + mentionActive
                : undefined
            }
            value={draft}
            placeholder={
              dragging
                  ? '将文件放在此处'
                  : workQuestions.following ? '补充下一轮要求，当前任务完成后发送…'
                  : replyMode === 'answer' ? '说说你的选择，或先问我…'
                  : replyMode === 'file' ? '想问什么？'
                  : supplyHint ? '补充说明…'
                  : messageQuote || taskReference
                    ? taskReference?.following && !messageQuote
                      ? '继续说说「' + taskReference.title + '」…'
                      : '回复…'
                    : botRoom ? '发送消息，或输入 @ 点名成员…'
                    : side && (session.kind === 'task' || session.taskId)
                      ? '补充给这个任务…'
                      : busy && !personalMain
                        ? '继续补充，或输入 / 选择技能'
                        : session.kind === 'assistant'
                          ? '说说你想做的事…'
                          : side
                            ? '在侧边对话中提问…'
                            : ordinaryCommands
                              ? workMode === 'plan'
                                ? '描述任务即可，先生成计划，等你批准后再执行…'
                                : workMode === 'goal'
                                  ? '描述目标和完成条件…'
                                  : '描述任务，或输入 / 选择技能'
                              : '发送消息，或输入 @ 引用文件…'
            }
            onChange={(e) => changeDraft(e.target.value, e.target.selectionStart, undefined, (e.nativeEvent as InputEvent).data)}
            onKeyDown={keydown}
            onSelect={(e) => {
              if (mention && e.currentTarget.selectionStart !== caretRef.current) setMention(undefined);
              if (slashOpen && e.currentTarget.selectionStart !== caretRef.current) setSlashOpen(false);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onBlur={() => {
              composing.current = false;
            }}
          />
          {references.inline}
          {slashVisible && (
            <ComposerCommands
              slash
              commands={matchingCommands}
              selected={selectedCommand}
              onSelect={(command) => selectCommand(command, true)}
            />
          )}
          {mention && (
            <MentionPicker
              id={mentionId}
              options={mentionOptionsList}
              index={mentionActive}
              select={selectMention}
              loading={mentionLoading}
              filesOnly={!!mention.filesOnly}
            />
          )}
        </div>
        <div className="pi-composer-bar pi-input-tools">
          <div className="pi-composer-left">
            <div className="pi-picker-anchor">
              <button
                className="pi-icon-button"
                title={botRoom ? '讨论组选项' : '添加附件与工作模式'}
                aria-label={botRoom ? '讨论组选项' : '添加附件与工作模式'}
                aria-expanded={picker === 'files'}
                onClick={() => {
                  setPreview(false);
                  setPicker((p) => (p === 'files' ? undefined : 'files'));
                }}
              >
                <Icon name="plus" size={21} />
              </button>
              {picker === 'files' && (
                <ComposerCommands
                  commands={commands}
                  usage={usageRow && prefs.showUsage && <WorkUsage view={view} />}
                  onSelect={(command) => selectCommand(command, false)}
                  skillQuery={skillQuery}
                  onSkillQuery={setSkillQuery}
                />
              )}
              {picker === 'project' && ordinaryCommands && onNewProject && (
                <ComposerOptions label="在其他项目新建会话">
                  {recentProjects?.filter(path => path !== session.workspace).map(path => (
                    <button type="button" key={path} title={path} onClick={() => {
                      setPicker(undefined);
                      onNewProject(path);
                    }}>
                      <Icon name="folder" size={15} />
                      <span>在 {nameOf(path)} 新建会话</span>
                    </button>
                  ))}
                  <button type="button" onClick={() => {
                    setPicker(undefined);
                    onNewProject();
                  }}>
                    <Icon name="plus" size={15} />
                    选择项目并新建会话
                  </button>
                </ComposerOptions>
              )}
              {picker === 'delegation' && ordinaryCommands && waitScope && (
                <ComposerOptions label="本轮委派选项">
                  <button type="button" onClick={() => {
                    setPicker(undefined);
                    textarea.current?.focus();
                  }}>返回草稿</button>
                  <button
                    className="pi-wait-option"
                    type="button"
                    aria-label="重开后只读汇总"
                    aria-description="仅本轮，重开后可调用模型汇总已有结果，不重跑子任务。"
                    aria-pressed={waitSelected}
                    disabled={submitting}
                    onClick={() => {
                      setWaitGrant(waitSelected ? undefined : { scope: waitScope });
                      setPicker(undefined);
                      textarea.current?.focus();
                    }}
                  >
                    <Icon name="eye" size={16} />
                    <span>
                      重开后只读汇总
                      <small>仅本轮，调用模型汇总已有结果，不重跑子任务</small>
                    </span>
                    {waitSelected && <Icon name="check" size={14} />}
                  </button>
                </ComposerOptions>
              )}
            </div>
            {!isManagedSession(session) && <div className="pi-picker-anchor pi-permission-anchor">
              <button type="button" className="pi-compact-button pi-permission-button"
                aria-label={'会话权限 · ' + permissionNames[session.permission]} aria-expanded={picker === 'permission'}
                onClick={() => {
                  setPreview(false);
                  setPicker(p => p === 'permission' ? undefined : 'permission');
                }}>
                <span>{permissionNames[session.permission]}</span>
                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12"><path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.4" fill="none" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </button>
              {picker === 'permission' && (
                <ComposerOptions label="会话权限">
                  {(Object.keys(permissionNames) as Permission[]).map((p) => (
                    <button key={p} type="button" aria-pressed={session.permission === p} onClick={() => void update(p)}>
                      <span>{permissionNames[p]}</span>
                      {session.permission === p && <Icon name="check" size={14} />}
                    </button>
                  ))}
                </ComposerOptions>
              )}
            </div>}
            {delegateSelected && canDelegate && (
              <button
                className="pi-compact-button pi-delegate-button"
                aria-label="取消委派子任务"
                aria-pressed={true}
                onClick={toggleDelegate}
              >
                <Icon name="swarm" size={17} />
                <span>子任务 ×</span>
              </button>
            )}
          </div>
          {!personalMain && !side && prefs.showUsage && <ComposerMetrics view={view} />}
          <div className="pi-composer-right">
            {prefs.showContext && <ContextUsage key={session.id} view={view}
              actions={contextActions} compactDisabled={modelControlDisabled} />}
            {modelControl}
            {workCall && !review && !workCall.call && !workCall.consent && (
              <WorkVoicePicker busy={busy} disabled={!voiceAvailable} open={picker==='voice'}
                dictating={dictating}
                dictate={<DoroVoice key={'voice-' + session.id} inline ownerId={session.id} disabled={!voiceAvailable}
                  inputRef={textarea} onBusyChange={setDictating} onText={receiveTranscript}
                  invoke={request=>window.friendPi.workDictation(request,session.workspace)} />}
                toggle={()=>setPicker(previous=>previous==='voice'?undefined:'voice')}
                choose={scope=>{setPicker(undefined);workCall.ask(scope)}} />
            )}
            {session.kind === 'assistant' && !session.archived && !personalCall?.active && !personalCall?.notice && (
              <DoroVoice
                key={'voice-' + session.id}
                ownerId={session.id}
                disabled={!!processing || submitting || !!queueEditing}
                inputRef={textarea}
                onBusyChange={setDictating}
                onCall={personalCall?.start}
                onText={receiveTranscript}
              />
            )}
            {!review && showStop && (
              <button
                type="button"
                key={pause?.ticket ?? 'stop'}
                className="pi-stop-button"
                title={stopLabel}
                aria-label={stopLabel}
                disabled={submitting || (!!pause && pauseRequest?.ticket === pause.ticket)}
                onClick={(event) => {
                  // Do not treat the second click of a double-click on Send as Stop.
                  if (event.detail < 2) stopCurrent();
                }}
              >
                <span />
              </button>
            )}
            {!review && (!showStop || hasContent) && (
              <button
                type="button"
                key="send"
                className="pi-send-button"
                title={staged ? '执行 ' + staged.command.label : workQuestions.following ? "发送 · 下一轮 · " + keyLabel : busy ? '发送 · ' + modeName(settings.defaultMode) + ' · ' + keyLabel : '发送 · ' + keyLabel}
                aria-label={staged ? '执行 ' + staged.command.label : '发送'}
                disabled={
                  links.blocked || answering || replyMode === 'unavailable' || dictating || submitting ||
                  !!processing ||
                  needsVision ||
                  currentProfile?.unlocking ||
                  !!draftNotice?.restoring || !!draftNotice?.missing ||
                  !!files.failed.length ||
                  !hasContent
                }
                onClick={() => void send()}
              >
                <svg
                  width="18"
                  height="18"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 19V5m-7 7 7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </section>
      {/* Keep the spacer mounted until the section is back in flow. Removing
          a focused close button can trigger layout during the DOM update. */}
      <div aria-hidden="true" style={{ height: editor.reserved }} />
      <div className="pi-composer-footer">
        {controlledMatter && matterState?.phase !== 'cancelled' && (
          <span className="pi-tracking">
            {matterState?.phase === 'paused' ? (
              <>
                <button type="button" onClick={() => matterAction('resume')}>恢复跟进</button>
                <button type="button" onClick={() => matterAction('cancel')}>取消整个事项</button>
              </>
            ) : <button type="button" onClick={() => matterAction('pause')}>暂停整个事项</button>}
          </span>
        )}
        {personalMain && !busy && !hasContent && pauseReceipt?.pausePending ? (
          <span role="status">正在暂停「{pauseRequest?.title}」…</span>
        ) : personalMain && !busy && !hasContent && pauseReceipt?.pausedByOwner && pauseReceipt.status === 'stopped' ? (
          <span role="status">「{pauseRequest?.title}」已暂停</span>
        ) : currentProfile?.unlocking ? (
          <span>正在恢复模型连接</span>
        ) : tracking ? (
          <span className="pi-tracking" role="status">
            <button
              type="button"
              data-attention={tracking.attention}
              title={tracking.label + ' · 查看任务动态'}
              aria-label="查看任务动态"
              aria-description={tracking.label}
              onClick={tracking.open}
            >
              <span>{tracking.label}</span>
              <Icon name="forward" size={12} />
            </button>
            {!busy && <small>可以继续说</small>}
          </span>
        ) : personalMain && personalOperation && personalOperation !== 'active' &&
          session.status === 'running' && !session.quota && !session.error &&
          !view.pending.length && !view.unresolved?.length ? (
          <span className="pi-session-status running" role="status">
            <span className="pi-status-dot is-running" />
            助理仍在处理
          </span>
        ) : stopped || (!busy && !!view.unresolved?.length) ? null
          : session.status !== 'idle' || session.quota ? (
            <SessionStatus view={view} />
          ) : null}
      </div>
    </div>
  );
}
