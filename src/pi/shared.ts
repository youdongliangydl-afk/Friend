import type { ProjectChangeReceipt } from '../tools/project-integration';
import type { TraceRow } from './trajectory-types';
import type { AgentMode } from './mode-types';
export type { AgentMode } from './mode-types';
import type { ProjectSearchResult } from './project-search';
import type { WallpaperOptions, WallpaperState } from './wallpaper';
import type { ChatScheduleAction, ChatScheduleView } from './chat-schedule';
import { validDiscoveryPath, type PlanStep } from '../contracts';
import type { AgentProfile } from './agent-profiles';
import type { BrowserClearOptions, BrowserPreferences, BrowserSettingsState } from './browser-settings';
import type { StorageReport } from './storage';
import type { CaptureInfo } from './capture-cache';
import type { ReplySuggestions } from './suggestions';
import type { McpServerStatus } from '../mcp/types';
// Only public, serializable values cross the desktop bridge.
export type Mode = 'steer' | 'followUp';
export type Permission = 'ask' | 'auto' | 'allPermissions';
export type Risk = 'write' | 'execute' | 'external' | 'delete' | 'plan';
export interface Source {
  title: string;
  url: string;
}
export type SearchAttemptSource = 'crossref' | 'arxiv' | 'arxiv_web';
export type SearchAttemptState = 'matched' | 'empty' | 'error';
export type SearchAttemptReason = 'verification' | 'rate_limited' | 'unavailable' | 'access' | 'invalid';
/** Sanitized summary of one academic_search source attempt; never contains raw errors or keys. */
export interface SearchAttempt {
  source: SearchAttemptSource;
  state: SearchAttemptState;
  reason?: SearchAttemptReason;
}
export type TaskReference =
  | { kind: 'task'; id: string; title: string; file?: { sessionId: string; path: string; version: string } }
  | { kind: 'matter'; id: string; title: string; count: number };
export interface PlanDocument {
  id: string;
  title: string;
  summary: string;
  stepCount: number;
  markdown: string;
  hash: string;
  stored: boolean;
}
export interface Message {
  /** Set only by ask_user after an automatic host decision, never inferred from reply text. */
  automaticChoice?: { question: string; option: string };
  companionRef?: import('./companion-contract').CompanionRef;
  planDocument?: PlanDocument;
  widget?: import('./widget').WidgetSpec;
  widgetReview?: import('./widget').WidgetReviewResult;
  replyTo?: MessageQuote;
  taskReference?: TaskReference;
  batchEvidence?: import('./delivery-batch-source').BatchEvidence;
  /** Internal metadata removed by the Personal transcript projection. */
  personalTurn?: import('./personal-delivery').PersonalTurn;
  /** UI provenance only. Never a command, grant or authorization. */
  voiceInput?: true;
  personalDelivery?: import('./personal-delivery').PersonalDeliveryReport;
  localDeliveryReport?: { id: string; matterId?: string };
  taskOrigin?: 'assistant' | 'scheduled' | 'retry' | 'folder' | 'calendar' | 'feishu' | 'wechat';
  id: string;
  role: 'user' | 'assistant' | 'tool';
  /** Main Agent that handled this message; null means the default assistant at that time. */
  agentName?: string | null;
  text: string;
  at: number;
  tool?: string;
  callId?: string;
  error?: boolean;
  emptyFailure?: boolean;
  running?: boolean;
  /** Assistant message persisted with Pi stopReason === 'stop'. */
  finalAnswer?: true;
  /** Assistant stopped because the output token limit was reached. */
  lengthTruncated?: true;
  outcome?: string;
  resultStatus?: 'empty' | 'matched';
  httpStatus?: number;
  truncated?: boolean;
  failureKind?: string;
  backgroundStart?: number;
  sources?: Source[];
  /** Whitelisted academic_search attempts (at most two); only present on academic_search receipts. */
  searchAttempts?: SearchAttempt[];
  file?: string;
  /** Validated workspace-relative path of a failed read call only; never a delivery file. */
  targetPath?: string;
  before?: string;
  after?: string;
  steps?: string[];
  planSteps?: PlanStep[];
  materials?: { name: string; text?: string; image?: string }[];
  tokens?: number;
  entryId?: string;
  /** Recorded before this session switched projects; never valid in the current workspace. */
  priorWorkspace?: boolean;
  projectChange?: ProjectChangeReceipt;
  projectTestVersion?: string;
  /** Host receipt identity and approved project test manifest, never parsed from stdout. */
  testOperationId?: string;
  testManifestHash?: string;
  workTestReceipt?: import('./work-check-contract').WorkTestReceipt;
  /** Local Personal presentation only. Never part of a model's history or a Work transcript. */
  workDesk?: import('./work-desk-contract').WorkDeskReply;
  /** Terminal command metadata from run_shell started and completed messages. */
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  startedAt?: number;
  durationMs?: number;
  termination?: string;
  exitCode?: number | null;
  applied?: boolean;
  beforeHash?: string | null;
  afterHash?: string;
  /** Digest of the published file identity verified against the staged object. */
  afterIdentity?: string;
  hash?: string;
}
/** A failed read may expose its target only when it is a plain, in-workspace relative path. */
export function safeReadTargetPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !validDiscoveryPath(value) ||
    value !== value.trim() ||
    /^(?:\/|\\|~|[a-zA-Z]:)/.test(value) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  )
    return false;
  const parts = value.split(/[\\/]/);
  return (
    parts.every(
      (part) => part === part.trim() && !part.endsWith('.') && part !== '..' && part.toLowerCase() !== '.git',
    ) && parts.some((part) => part !== '' && part !== '.')
  );
}

export interface Pending {
  /** Only projected from a live Personal file approval. */
  personalFile?: { modified: number; destination?: string };
  /** Set by the host for a one-time write to the previous project. */
  previousProject?: true;
  planDocument?: PlanDocument;
  recommendedOption?: string;
  automaticAnswerAllowed?: boolean;
  questionDeadline?: number;
  questionPolicy?: 'auto';
  id: string;
  kind: 'approval' | 'question';
  critical?: boolean;
  consequence?: string;
  consequenceTarget?: string;
  consequenceItems?: readonly string[];
  executionVersion?: string;
  criticalEffectObserved?: boolean;
  revision?: number;
  title: string;
  detail: string;
  tool?: string;
  callId?: string;
  target?: string;
  risk?: Risk;
  options?: string[];
  before?: string;
  after?: string;
}
export const GOAL_STALL_ROUNDS = 3;
export interface SessionGoal {
  version: string;
  objective: string;
  status: 'active' | 'paused' | 'completed' | 'blocked';
  attempts: number;
  unchanged?: number;
  progress?: { entryId: string; tool: string };
  checkpoint?: {
    plan?: { entryId: string; steps: PlanStep[] };
    correction?: string;
    subtasks?: { id: string; status: string; entryId?: string }[];
    subtaskTotal?: number;
    subtaskDone?: number;
    issues?: { kind: string; text: string }[];
    recent?: { entryId: string; tool: string; file?: string; child?: string;
      batch?: { first:string; total:number; succeeded:number; cached:number } }[];
  };
  updated: number;
  reason?: string;
  summary?: string;
  evidence?: string;
  entryId?: string;
  callId?: string;
}
export type GoalAction = {
  type: 'sessionGoal';
  id: string;
  version: string;
  op: 'pause' | 'resume' | 'edit' | 'clear';
  objective?: string;
};
export interface Session {
  draftDictated?: true;
  /** Display only. A fresh plan limit on this Personal turn, never a new billing route. */
  personalQuotaUntil?: number;
  /** A display-only label for a live Work step. Never persisted or an authorization. */
  workActivity?: string;
  /** Live, user-actionable Work request. Display only, never an approval or a durable flag. */
  workReview?: true;
  goal?: SessionGoal;
  quota?: { resetAt: number; queuedAt: number; state: 'waiting' | 'confirm' | 'blocked'; reason?: string; token?: string };
  advisorProfileId?: string;
  advisorThinkingChoice?: string;
  advisorStale?: boolean;
  agent?: AgentProfile;
  thinkingChoice?: string;
  isChild?: boolean;
  /** Display-only name of an Agent-managed Git checkout. */
  delegationWorktreeName?: string;
  /** Background, read-only project diagnosis, shown through its authorized follow-up record. */
  projectDiagnosis?: true;
  managed?: boolean;
  id: string;
  kind: 'chat' | 'assistant' | 'task';
  title: string;
  workspace: string;
  /** Display only. Access is checked by the host using both directory identities. */
  previousWorkspace?: string;
  created: number;
  updated: number;
  model: string;
  profileId?: string;
  permission: Permission;
  pinned: boolean;
  archived: boolean;
  status: 'idle' | 'starting' | 'running' | 'waiting' | 'interrupted' | 'failed';
  branch?: string;
  temporary?: boolean;
  agentMode?: string;
  agentModeDefinition?: AgentMode;
  workMode?: 'normal' | 'plan' | 'goal';
  delegationRoot?: string;
  /** Only on the manager. Existing tasks keep their own Pi session binding. */
  assignmentModel?: { profileId: string; model: string; choice?: string };
  /** Resolve the global default profile only when creating a new assignment. */
  assignmentFollowsDefault?: true;
  availableSkills?: string[];
  assistantPluginPolicy?: { skills: Record<string, boolean>; servers: Record<string, boolean> };
  error?: string;
  taskId?: string;
  takeover?: boolean;
  /** Public only after a live check of the explicitly reclaimed Work fork. */
  reclaimedFork?: true;
  /** A former assignment root whose internal descendants remain private. */
  detachedAssignment?: true;
  /** Retained history of a withdrawn assignment after the assistant has been reset. */
  privateAssignmentHistory?: true;
  parentId?: string;
  /** Last copied transcript entry in a side chat, not a live parent pointer. */
  sideHistoryEnd?: string;
  /** Explicit even if the copied transcript has no entry ID. */
  sideChat?: true;
  draft?: string;
  draftRevision?: number;
  draftEditId?: string;
  restoredDraft?: true;
  lastReplyId?: string;
}
export interface MessageQuote {
  /** Opaque binding for an explicitly restored quote. Never forwarded to Pi. */
  draftRef?: string;
  /** Source is attached by the host only, never accepted from the draft. */
  widget?: { selection: string; source?: string };
  id: string;
  role: 'user' | 'assistant';
  text: string;
  clipped?: boolean;
  visualOnly?: true;
  visuals?: import('./answer-visual-contract').ResolvedVisualReference[];
}
export interface DraftRestoreRequest {
  draftDictated?: true;
  withdraw?: true;
  opId: string;
  requestId: string;
  queueRevision: number;
  draftRevision: number;
  draft: string;
}
export interface DraftSave {
  draftDictated?: true;
  editId: string;
  revision: number;
  draft: string;
  retain?: { attachments: string[]; quote: boolean; clearMissing?: boolean };
}
export interface DraftSnapshot {
  draftDictated?: true;
  editId?: string;
  status: 'current' | 'restored' | 'conflict' | 'unknown';
  opId?: string;
  revision: number;
  draft: string;
  appendAt?: number;
  attachments: string[];
  replyTo?: MessageQuote;
  missing: number;
}
export interface QueueItem {
  /** Content is transient and will need a fresh selection if this message is taken back. */
  conversationReference?: true;
  companionRef?: import('./companion-contract').CompanionRef;
  /** A revision-bound rejection or native withdrawal. Missing receipts never set this. */
  unconsumed?: true;
  /** Absent on legacy rows. Independent of tool approval generations. */
  revision?: number;
  replyTo?: MessageQuote;
  /** Projected acknowledgement only for an uncertain, bound Personal panel continuation. */
  resumedQuestion?: true;
  id: string;
  text: string;
  mode: Mode;
  status: 'queued' | 'uncertain';
  attachments: string[];
}
export interface AdvisorReview {
  status: 'running' | 'clear' | 'advice' | 'skipped';
  text: string;
  model: string;
  mode: 'demand' | 'steps' | 'timer';
  at: number;
}
export interface ProjectInstructionsStatus {
  path?: string;
  name?: string;
  bytes?: number;
  warning?: string;
}

export interface CompactionInfo {
  at: number;
  reason?: 'manual' | 'threshold' | 'overflow';
  summary: string;
}
export interface View {
  waitStatus?: import('./wait-view').WaitStatus[];
  teamTasks?: import('./team-board').TeamTask[];
  compaction?: CompactionInfo;
  projectInstructions?: ProjectInstructionsStatus;
  reloadingInstructions?: boolean;
  reactions?: Record<string, string[]>;
  replyFeedback?: Record<string, string>;
  reviews?: Record<string, AdvisorReview[]>;
  /** Last Pi image projection, also available while the worker is inactive. */
  imageUsage?: { count: number; bytes: number };
  context?: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
    images?: { count: number; bytes: number };
    compaction?: CompactionInfo;
  };
  /** Last completed chat request and cache counters with provider evidence on this branch. */
  contextUsage?: {
    window?: { tokens: number; limit: number; parts?: import('./context-usage').ContextParts };
    cache?: { read: number; input: number; samples: number; missing: number };
  };
  metrics?: SessionMetrics;
  session: Session;
  messages: Message[];
  delta: string;
  /** Live main-model generation only, independent of visible text and tool/approval waits. */
  modelActive?: boolean;
  /** Personal buffers an active answer until the turn's actions determine whether it is shown. */
  hidePersonalActivity?: true;
  widgetPreview?: Pick<import('./widget').WidgetSpec,'title'|'html'>;
  pending: Pending[];
  queue: QueueItem[];
  /** First user input of this run, until Pi produces output. Never part of the transcript. */
  submission?: { id: string; at: number; recorded: boolean };
  tools: string[];
  /** Tools trusted for write/edit approvals only for the rest of this ordinary chat session. */
  toolAllowlist?: string[];
  unresolved?: { id: string; target: string; at: number }[];
}
export interface ModelUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}
export interface SessionMetrics {
  contextPercent?: number;
  /** Tokens in persisted Pi usage records, including tools and compaction. */
  total?: number;
  /** Newly observed requests missing a reliable whole-response total or cache split. */
  missingTotals?: number;
  missingCache?: number;
  /** Input total where only a combined prompt, not its subdivisions, is reliable. */
  combinedInput?: number;
  /** User-visible turns on the selected branch, excluding internal Friend triggers. */
  rounds?: number;
  /** Completed assistant inference steps on the selected branch, including toolUse. */
  steps?: number;
  /** Cumulative cache read share of input+cacheRead+cacheWrite, 0-100. */
  cacheHitPercent?: number;
  /** Denominator and numerator, including Pi usage entries outside the visible branch. */
  inputTotal?: number;
  cacheReadTotal?: number;
  /** Non-overlapping Pi usage categories, across the same entries as total. */
  uncachedTotal?: number;
  cacheWriteTotal?: number;
  outputTotal?: number;
  /** Completed main steps and top-level calls on the selected branch, in milliseconds. */
  modelMs?: number;
  toolMs?: number;
  firstOutputAverageMs?: number;
  /** Latest user input or goal continuation to its final response, including tool and wait time. */
  turnMs?: number;
  /** Aggregate output tokens per second over valid completed decode timing. */
  tokensPerSecond?: number;
  latest?: {
    usage?: ModelUsage;
    firstOutputMs?: number;
    durationMs?: number;
  };
}
export type ModelApi =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';
export type ThinkingMode =
  | 'default'
  | 'thinking-enabled'
  | 'thinking-disabled'
  | 'enable-thinking'
  | 'disable-thinking'
  | 'reasoning-effort';
/** Token limits Friend passes to Pi when a profile leaves them unset. */
export const defaultContextWindow = 32_768;
export const defaultMaxOutputTokens = 4_096;
export interface ModelOptions {
  api?: ModelApi;
  thinkingMode?: ThinkingMode;
  reasoningEffort?: string;
  reasoningEffortLevels?: string[];
  disableThinking?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  outputTokenField?: 'max_tokens' | 'max_completion_tokens';
  supportsImages?: boolean;
  /** Extra request headers attached to this model's provider requests. */
  headers?: Record<string, string>;
}
export interface Profile extends ModelOptions {
  accountId?: string;
  modelLabel?: string;
  id: string;
  model: string;
  baseUrl: string;
  locked: boolean;
  unlocking?: boolean;
  active: boolean;
  provider?: string;
  /** Local display label only. The provider ID still identifies the service. */
  providerName?: string;
  status?: 'untested' | 'passed' | 'failed';
  testedAt?: string;
  testError?: string;
}
export interface Settings {
  modelAccounts?: import('./account-contract').AccountSnapshot;
  agents?: AgentProfile[];
  skillLibrary?: import('./work-skill').LibrarySkill[];
  pluginCatalog?: { skills: { name: string; description: string }[]; servers: string[] };
  personalization?: { instructions: string; about: string };
  desktop?: Partial<import('./preferences').DesktopPreferences>;
  profiles: Profile[];
  defaultMode: Mode;
  permission: Permission;
  resources?: { skills: string[]; servers: string[] };
  webProvider: string;
  webConfigured: boolean;
}
export interface ToolActivity {
  tool: string;
  category: string;
  count: number;
  failed: number;
}
export interface Task {
  /** Verified entry of the original request in the owner's main conversation. */
  personalOriginEntryId?: string;
  handoff?: import('./adoption').Handoff;
  matterControl?: import('./matter-control').MatterControlState;
  /** Desktop-only, process-local authority for exactly one running assignment. */
  pauseTicket?: string;
  pausePending?: true;
  pausedByOwner?: true;
  reviewProgress?: import('./review-progress').ReviewProgress;
  runProgress?: import('./run-progress').RunProgress;
  dependencyState?: 'waiting' | 'pinned' | 'blocked';
  deliveryProgress?: import('./delivery-journal').DeliveryProgress;
  /** A scoped delivery whose projection can be hidden or awaiting verification. */
  deliveryScoped?: true;
  /** Only a newly delegated project task can participate in Work. */
  projectParticipation?: {
    ownerId: string;
    token: string;
    directory: { dev: number; ino: number };
    withdrawn?: true;
  };
  executionDate?:string;
  createdTools?: { id: string; name: string; version: number; testCount: number }[];
  creatingTool?: boolean;
  id: string;
  /** Manager's exact current run id; avoids inferring the current run from array order. */
  currentRunId?: string;
  terminalRestriction?: 'task' | 'run';
  matterId: string;
  reviewInterrupted?: boolean;
  needsVerification?: boolean;
  delegationId: string;
  topic: string;
  title: string;
  goal: string;
  sessionId: string;
  workspace: string;
  status:
    | 'running'
    | 'waiting'
    | 'review'
    | 'done'
    | 'failed'
    | 'paused'
    | 'stopped'
    | 'missed'
    | 'scheduled'
    | 'cancelled';
  summary: string;
  created: number;
  updated: number;
  next?: number;
  schedule?: string;
  paused?: boolean;
  takeover: boolean;
  pending: Pending[];
  files: {
    path: string;
    sessionId: string;
    at: number;
    version?: string;
    /** Original successful project integration message for a terminal-generated document. */
    projectWrite?:string;
    runId?: string;
    snapshotAvailable?: boolean;
    characters?: number;
    lines?: number;
  }[];
  runs: {
    executionDate?: string;
    id: string;
    activity?: ToolActivity[];
    at: number;
    status: string;
    summary: string;
    sessionId: string;
    delegationId?: string;
    kind?: 'scheduled' | 'manual' | 'folder' | 'calendar' | 'feishu' | 'wechat';
    revisionOf?: string;
    missedCount?: number;
  }[];
}
export interface MatterRecord {
  /** A materialized legacy matter still follows the current default project until explicitly edited. */
  inheritedProject?: boolean;
  pinned?: boolean;
  status?: 'todo' | 'doing' | 'done';
  id: string;
  title: string;
  goal: string;
  projects: string[];
  references: { name: string; bytes: number; at?: number }[];
  created: number;
  updated: number;
}
export type TerminalTaskState = 'running' | 'approval';
export interface TerminalTaskSummary {
  interactive?: true;
  sessionId: string;
  sessionTitle: string;
  messageId: string;
  command: string;
  cwd?: string;
  startedAt: number;
  timeoutMs?: number;
  state: TerminalTaskState;
}

export interface Snapshot {
  workProjects?: {path: string; name: string}[];
  /** Some members are readable, but a whole-matter reference is no longer valid. */
  unavailableMatterIds?: string[];
  workExecutions?: import('./personal-board-contract').WorkExecutionLink[];
  doroBrief?: import('./doro-brief').BriefView;
  capabilities?: import('./capability-types').CapabilitySummary[];
  modes?: AgentMode[];
  defaultAgentMode?: string;
  terminalTasks?: TerminalTaskSummary[];
  quitWaiting?: true;
  matters?: MatterRecord[];
  continuity?: import('./personal-continuity-contract').PersonalContinuityView[];
  freefallSession?: import('./doro-mac-types').FreefallSession;
  computerPaused?: true;
  freefallActivity?: import('./doro-mac-types').FreefallActivity;
  personalRevisions?: import('./personal-continuity-contract').PersonalRevisionView[];
  chatSchedules?: ChatScheduleView[];
  sessions: Session[];
  tasks: Task[];
  settings: Settings;
  assistantId?: string;
}
export type Action =
  | import('./account-contract').ModelAccountAction
  | { type: 'agentMode'; op: 'switch'; mode: string; id: string }
  | { type: 'agentMode'; op: 'default' | 'remove'; mode: string }
  | { type: 'quota'; id: string; op: 'cancel' | 'resume'; token?: string }
  | { type: 'quotaConfirm'; ids: string[]; tokens?: string[] }
  | { type: 'waitQuestion'; id: string; requestId: string }
  | ChatScheduleAction
  | { type: 'cancelQuit' }
  | { type: 'createProject'; name: string; directory?: string }
  | { type: 'new'; draftFiles?: string[]; workspace?: string; choose?: boolean; title?: string; agentId?: string; fromWork?: true }
  | { type: 'sessionRole'; id: string; agentId: string | null }
  | { type: 'agentProfile'; op: 'save'; agent: AgentProfile }
  | { type: 'agentProfile'; op: 'remove' | 'reset'; id: string }
  | { type: 'handoff'; id: string; op: 'prepare'; focus?: string }
  | { type: 'handoff'; id: string; op: 'cancel' }
  | { type: 'handoff'; id: string; op: 'create'; text: string; revision: string; targetWorkspace?: string }
  | { type: 'switchProject'; id: string; workspace: string | null; from: string; retainSource?: true; restoreArchived?: true }
  | { type: 'assistant' }
  | { type: 'assistantPlugin'; id: string; kind: 'skill' | 'mcp'; name: string; enabled: boolean | null }
  | { type: 'edit'; id: string; messageId: string; text: string }
  | {
      type: 'createMatter';
      personalChat?: true;
      id: string;
      title: string;
      goal: string;
      projects: string[];
      files: string[];
      requestId: string;
      dispatch: boolean;
    }
  | { type: 'revealMatterFile'; matterId: string; index: number }
  | {
      type: 'updateMatter';
      id: string;
      matterId: string;
      patch: {
        title?: string;
        goal?: string;
        projects?: string[];
        files?: string[];
        pinned?: boolean;
        status?: 'todo' | 'doing' | 'done' | null;
      };
    }
  | { type: 'thinking'; id: string; profileId: string; choice: string }
  | { type: 'advisor'; id: string; profileId: string; choice?: string }
  | { type: 'react'; id: string; messageId: string; emoji: string }
  | { type: 'replyFeedback'; id: string; messageId: string; note: string }
  | GoalAction
  | { type: 'adopt'; id: string; goal: string; permissions?: import('./adoption').HandoffPermission[] }
  | { type: 'workExecution'; op: 'exclude' | 'revokeProject'; link: import('./personal-board-contract').WorkExecutionLink }
  | {
      type: 'assignmentModel';
      id: string;
      binding: Session['assignmentModel'] | { followDefault: true } | null;
    }
  | {
      type: 'send';
      dictationIds?: string[];
      restoredDictation?: true;
      materialToken?: string;
      conversationRefs?: import('./conversation-reference').ConversationRef[];
      overlayReference?: string;
      companionRef?: import('./companion-contract').CompanionRef;
      waitSummary?: true;
      id: string;
      text: string;
      replyTo?: MessageQuote;
      mode?: Mode;
      attachments?: string[];
      attachmentProject?: string;
      personalChat?: true;
      supply?: { decisionId: string; token: string };
      taskId?: string;
      fileRef?: NonNullable<Extract<TaskReference, { kind: 'task' }>['file']>;
      matterId?: string;
      requestId?: string;
      workExecution?: import('./personal-board-contract').WorkExecutionLink;
      deliveryEdit?: import('./delivery-change').DeliveryEdit;
    }
  | { type: 'pauseMatter'; id: string; ticket: string; matterId?: string }
  | { type: 'matterControl'; id: string; matterId: string; op: import('./matter-control').MatterControlOp; version: number }
  | { type: 'stop' | 'compact'; id: string }
  | { type: 'resume'; id: string; checkReceipt?: string }
  | { type: 'fork'; id: string; entryId?: string; side?: boolean }
  | { type: 'promoteSide'; id: string; parentId: string }
  | { type: 'savePersonalCopy'; id: string; requestId: string }
  | { type: 'answer'; id: string; requestId: string; value: string | boolean; alwaysAllowTool?: boolean }
  | { type: 'revokeToolAllowance'; id: string; tool: string }
  | { type: 'toggleSessionFlag'; id: string; flag: 'archived' | 'pinned' }
  | {
      type: 'update';
      id: string;
      chatOnce?: import('./model-turn').ModelSelection;
      patch: Partial<
        Pick<
          Session,
          'title' | 'pinned' | 'archived' | 'draft' | 'permission' | 'workspace' | 'profileId' | 'workMode'
        >
      >;
    }
  | { type: 'dequeue'; id: string; requestId: string }
  | {
      type: 'queueEdit';
      id: string;
      revision?: number;
      requestId: string;
      op: 'edit' | 'remove' | 'steer';
      text?: string;
    }
  | { type: 'verified'; id: string; requestId: string }
  | {
      type: 'settings';
      patch: Partial<Pick<Settings, 'permission' | 'defaultMode' | 'desktop' | 'personalization'>> & {};
    }
  | {
      type: 'task';
      taskId: string;
      op: 'stop' | 'pause' | 'resume' | 'retry' | 'reviewAgain' | 'cancel' | 'takeover' | 'return';
      workExecution?: import('./personal-board-contract').WorkExecutionLink;
    }
  | { type: 'reset'; assistantId: string }
  | (ModelOptions & {
      type: 'model';
      op:
        | 'save'
        | 'testAndSave'
        | 'testDraft'
        | 'listModels'
        | 'select'
        | 'test'
        | 'remove'
        | 'connect'
        | 'importEnvironment';
      profileId?: string;
      model?: string;
      baseUrl?: string;
      apiKey?: string;
      provider?: string;
      providerName?: string;
      reuseProfileId?: string;
    })
  | { type: 'resource'; op: 'toggleSkill'; name: string; hash: string; enabled: boolean }
  | {
      type: 'resource';
      op: 'installSkill' | 'removeSkill' | 'saveMcp' | 'testMcp';
      expectedHash?: string;
      value?: string;
    }
  | { type: 'resource'; op: 'previewMcp'; value: string; replace: boolean }
  | { type: 'resource'; op: 'applyMcp'; value: string; reviewId: string; confirmReplace?: boolean }
  | { type: 'rewind'; id: string; messageId: string }
  | { type: 'retry'; id: string; messageId: string }
  | { type: 'retryWithoutImages'; id: string; messageId: string }
  | { type: 'retryWithoutReadImage'; id: string; messageId: string }
  | { type: 'deleteArchivedSession'; id: string }
  | { type: 'reloadInstructions'; id: string }
  | { type: 'web'; provider: string; apiKey?: string };
export interface FileResult {
  path: string;
  text: string;
  hash?: string;
}
export type DocumentPreviewKind = 'pdf' | 'docx' | 'xlsx' | 'pptx';
export type DocumentBlock = { kind: 'paragraph'; text: string } | { kind: 'table'; rows: string[][] };
export interface DocumentSection {
  id: string;
  title: string;
  blocks: DocumentBlock[];
}
export type WorkPdfRequest = { path: string; version?: string; page: number; hash?: string; thumbnails?: boolean };
export type WorkPdfPage = {
  page: number; pageCount: number; data: string; hash: string; thumbnails?: Record<number, string>;
};
export interface DocumentPreviewResult {
  hash?: string;
  path: string;
  name: string;
  kind: DocumentPreviewKind;
  label: string;
  summary: string;
  notice: string;
  sections: DocumentSection[];
  truncated: boolean;
}
/** Plain-text preview formats only; binary Office/PDF content never goes through FilePreview. */
export function documentPreviewKind(path: string): DocumentPreviewKind | undefined {
  if (typeof path !== 'string') return undefined;
  const match = /\.([A-Za-z0-9]+)$/.exec(path);
  if (!match) return undefined;
  switch (match[1].toLowerCase()) {
    case 'pdf':
      return 'pdf';
    case 'docx':
      return 'docx';
    case 'xlsx':
      return 'xlsx';
    case 'pptx':
      return 'pptx';
    default:
      return undefined;
  }
}
export type SearchHit = {
  id: string;
  messageId: string;
  excerpt: string;
  at: number;
  role: 'user' | 'assistant';
};
export interface SearchPage {
  hits: SearchHit[];
  skipped: number;
}
export interface ShellJob {
  jobId: string;
  command: string;
  cwd: string;
  status: 'running' | 'completed' | 'failed' | 'stopped' | 'timeout';
  startedAt: number;
  timeoutMs: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  projectChange?: ProjectChangeReceipt;
}

export interface ShellJobOutput extends ShellJob {
  output: string;
  truncated: boolean;
}

export interface Bridge {
  answerVisual(request: import('./answer-visual-contract').AnswerVisualRequest):
    Promise<import('./answer-visual-contract').AnswerVisual | null | void>;
  companion(request: import('./companion-contract').CompanionRequest): Promise<import('./companion-contract').CompanionView>;
  companionChanged(cb: () => void): () => void;
  assistantWork<R extends import('./assistant-work-access').AssistantWorkRequest>(
    request: R,
  ): Promise<import('./assistant-work-access').AssistantWorkResultMap[R['op']]>;
  deliveryView(input: import('./delivery-view-contract').DeliveryRef & {preview?:{version:string;page:number;thumbnails?: boolean}; summaryOnly?: boolean}): Promise<import('./delivery-view-contract').DeliveryView>;
  reworkDelivery(input: import('./delivery-view-contract').DeliveryReworkInput): Promise<void>;
  waitResult(input: import('./wait-view').WaitResultInput): Promise<import('./wait-view').WaitPeek>;
  restoreDraft(id: string, request: DraftRestoreRequest, link?: import('./personal-board-contract').WorkExecutionLink): Promise<DraftSnapshot>;
  readDraft(id: string, opId?: string, link?: import('./personal-board-contract').WorkExecutionLink): Promise<DraftSnapshot>;
  saveDraft(id: string, input: DraftSave, link?: import('./personal-board-contract').WorkExecutionLink): Promise<DraftSnapshot>;
  projectCandidate<R extends import('./project-candidate-contract').ProjectCandidateRequest>(
    request: R,
  ): Promise<import('./project-candidate-contract').ProjectCandidateResponses[R['op']]>;
  personalCollaboration(
    request: import('./personal-collaboration-contract').CollaborationRequest,
  ): Promise<import('./personal-collaboration-contract').CollaborationView>;
  localDesk(request: import('./local-desk-contract').LocalDeskRequest): Promise<import('./local-desk-contract').LocalDeskView>;
  projectFollowup(request: import('./project-followup-contract').ProjectFollowupRequest): Promise<import('./project-followup-contract').ProjectFollowupView>;
  personalContinuity(request: import('./personal-continuity-contract').PersonalContinuityRequest): Promise<void>;
  personalTasks<R extends import('./personal-board-contract').PersonalBoardRequest>(
    request: R,
  ): Promise<import('./personal-board-contract').PersonalBoardResultMap[R['op']]>;
  chatWindows(arg: {ownerId:string; channel:'wechat'|'feishuWindow'}):Promise<string[]>;
  inboxChats(arg: { ownerId: string }): Promise<import('./secretary-types').InboxChats>;
  secretary(arg: import('./secretary-types').InboxRequest):Promise<import('./secretary-types').InboxView>;
  doroMac(arg: import('./doro-mac-types').MacSettingAction): Promise<import('./doro-mac-types').MacState>;
  showMicrophonePrivacy(): Promise<void>;
  workVoice(request: import('./work-voice-contract').WorkVoiceRequest): Promise<void | import('./work-voice-contract').WorkVoiceStatus>;
  workVoiceEvent(cb: (event: import('./work-voice-contract').WorkVoiceEvent) => void): () => void;
  personalVoice(request: import('./personal-voice-contract').VoiceActionRequest): Promise<import('./personal-voice-contract').VoiceControlsResult>;
  voiceEvent(cb: (event: import('./personal-voice-contract').VoiceSignal)=>void):()=>void;
  voiceWindowVisibility(cb:(visible:boolean)=>void):()=>void;
  doroVoice(arg: import('./doro-mac-types').VoiceAction): Promise<{ text?: string; dictationId?: string }>;
  workDictation(arg: import('./doro-mac-types').VoiceAction, workspace: string): Promise<{ text?: string; dictationId?: string }>;
  spaceRecords(
    arg: import('./capability-types').SpaceRecordsArg,
  ): Promise<import('./capability-types').SpaceRecordsResponse>;
  workSkill(request: import('./work-skill').WorkSkillRequest): Promise<import('./work-skill').WorkSkillResponse>;
  inspectCapability(id: string): Promise<import('./capability-types').CapabilityDetail>;
  manageCapability(arg: import('./capability-types').CapabilityManagement): Promise<unknown>;
  runCapability(
    arg: import('./capability-types').CapabilityRun,
  ): Promise<{ id: string; version: number; output: unknown }>;
  textMemory(
    action: import('./text-memory-types').NoteAction,
  ): Promise<import('./text-memory-types').NoteResult>;
  listJobs(id: string): Promise<ShellJob[]>;
  readJob(id: string, jobId: string): Promise<ShellJobOutput>;
  stopJob(id: string, jobId: string): Promise<ShellJob>;
  jobsChanged(cb: (id: string) => void): () => void;
  wallpaper(op?: 'get' | 'pick' | 'save' | 'remove', patch?: WallpaperOptions): Promise<WallpaperState>;
  searchProject(id: string, query: string, token: string): Promise<ProjectSearchResult>;
  cancelProjectSearch(token: string): Promise<void>;
  suggestions(id: string, reply: string): Promise<ReplySuggestions | undefined>;
  dismissSuggestions(id: string, reply: string): Promise<void>;
  storage(): Promise<StorageReport>;
  clearPreviewCache(expected: number): Promise<void>;
  storageArchive(id: string): Promise<void>;
  archivedUnavailable(): Promise<string[]>;
  openStorageFolder(): Promise<void>;
  revealDelivery(id: string, version: string): Promise<void>;
  openDelivery(id: string, version: string): Promise<void>;
  browserSettings(): Promise<BrowserSettingsState>;
  browserSettingsUpdate(patch: Partial<BrowserPreferences>): Promise<BrowserSettingsState>;
  browserDataClear(options: BrowserClearOptions): Promise<BrowserSettingsState>;
  exportWidget(sessionId: string, messageId: string, values: unknown, format?: 'html' | 'copy' | 'png' | 'svg'): Promise<{canceled: boolean}>;
  exportSession(id: string): Promise<{ canceled?: boolean; path?: string }>;
  browserFollow(id: string, url: string): Promise<'preview' | 'internal' | 'system'>;
  pasteImage(id: string, data: Uint8Array, mime: string): Promise<string>;
  pasteText(id: string, text: string): Promise<string>;
  unavailableDraftFiles(id: string, paths: string[]): Promise<string[]>;
  attachmentImage(id: string, path: string): Promise<string>;
  syncCaptures(drafts: Record<string, string[]>): Promise<Record<string, string[]>>;
  verifyDraftAttachments(drafts: Record<string, string[]>): Promise<Record<string, string[]>>;
  captureInfo(): Promise<CaptureInfo>;
  captureClean(): Promise<CaptureInfo>;
  openCaptures(): Promise<void>;
  searchMessages(query: string, ids: string[]): Promise<SearchPage>;
  pickWorktreePath(id: string): Promise<string | undefined>;
  openWorktreeProject(id: string, path: string): Promise<void>;
  workChecks(request: import('./work-check-contract').WorkCheckRequest): Promise<import('./work-check-contract').WorkCheckResults>;
  workDesk(request: import('./work-desk-contract').WorkDeskAction): Promise<void>;
  workGit(id: string, request: import('./work-git-contract').WorkGitRequest):
    Promise<import('./work-git-contract').WorkGitResult>;
  terminal(
    id: string,
    op: 'start' | 'write' | 'resize' | 'close',
    input?: string,
    cols?: number,
    rows?: number,
  ): Promise<void>;
  terminalEvent(cb: (id: string, kind: 'data' | 'exit', data: string) => void): () => void;
  snapshot(): Promise<Snapshot>;
  retryCheckpoint(id:string, entryId:string, paths:string[]):Promise<string>;
  conversationSources(target: string): Promise<import('./conversation-reference').ConversationSource[]>;
  conversationPreview(target: string, ref: import('./conversation-reference').ConversationRef):
    Promise<import('./conversation-reference').ConversationLine[]>;
  view(id: string, workExecution?: import('./personal-board-contract').WorkExecutionLink): Promise<View>;
  trajectory(id: string): Promise<TraceRow[]>;
  /** Warm code for an existing session. Only the session id crosses the bridge. */
  prepareSession(id: string): Promise<void>;
  act(action: Action): Promise<import('./account-contract').AccountReply & {
    voiceGoal?: import('./voice-goal').VoiceGoal;
    id?: string;
    message?: string;
    models?: string[];
    text?: string;
    mcp?: McpServerStatus[];
    review?: import('../mcp/types').McpReview;
  }>;
  openSession(cb: (id: string) => void): () => void;
  navigate(cb: (target: 'assistant' | 'settings', alertId?: string, draft?: import('./companion-window-contract').OverlayDraft) => void): () => void;
  acceptOverlayDraft(owner: string, ticket: string): Promise<void>;
  removeOverlayReference(owner: string, id: string): Promise<void>;
  changed(cb: (id?: string) => void): () => void;
  image(id: string, path: string, expectedHash?: string): Promise<string>;
  browserOpen(id: string, url: string): Promise<void>;
  rewind(
    id: string,
    messageId: string,
  ): Promise<{ path: string; action: 'restore' | 'delete' | 'skip'; reason?: string }[]>;
  browserFetch(
    id: string,
    url: string,
  ): Promise<{ url: string; finalUrl: string; title: string; text: string; truncated: boolean }>;
  pickFiles(sessionId?: string): Promise<string[]>;
  pickMatterProjects(): Promise<string[]>;
  pickCreationFiles(): Promise<string[]>;
  pickHandoffProject(purpose?: 'restore' | 'create'): Promise<string | undefined>;
  matterPreview(matterId: string, index: number): Promise<{ name: string; text?: string; image?: string }>;
  loginItem(enabled?: boolean): Promise<'on' | 'off' | 'approval' | 'unsupported'>;
  systemSettings(section: 'login'): Promise<void>;
  filePath(file: File, sessionId?: string): string;
  list(id: string, dir?: string): Promise<string[]>;
  read(id: string, path: string, workspace?: string): Promise<FileResult>;
  workFileHash(id: string, path: string, workspace: string): Promise<string>;
  workPdfPage(id: string, request: WorkPdfRequest): Promise<WorkPdfPage>;
  documentPreview(id: string, path: string): Promise<DocumentPreviewResult>;
  open(id: string, path: string): Promise<void>;
}
declare global {
  interface Window {
    friendPi: Bridge;
  }
}

/** Entry-point guard for storage-page archival. Main additionally checks queued,
 * unresolved and scheduled work against the current catalog before updating. */
export function canArchiveStorageSession(s: Session): boolean {
  return (
    s.kind === 'chat' &&
    s.status === 'idle' &&
    !s.archived &&
    !s.pinned &&
    !s.isChild &&
    !s.managed &&
    !s.agent &&
    !s.parentId &&
    !s.taskId &&
    !s.delegationRoot &&
    !s.takeover &&
    (!s.workMode || s.workMode === 'normal') &&
    !s.restoredDraft &&
    !s.draft?.trim()
  );
}
