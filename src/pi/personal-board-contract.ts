/** Public, owner-scoped projection of personal matters, assignments and decisions. */

export type PersonalDecisionResponse =
  | { kind: 'choice'; choiceId: string; attachments?: string[] }
  | { kind: 'reject' }
  | { kind: 'supplement'; text: string };

export interface PersonalDecisionChoice {
  id: string;
  label: string;
  detail?: string;
  effect?: string;
}

export interface PersonalDecisionStep {
  title: string;
  statusLabel: string;
}

/** The main process projects only the parts of this decision the owner can still see. */
export interface PersonalDecisionImpact {
  kind: 'project' | 'missing' | 'conflict' | 'trash';
  trashPreviews?: Record<string, string>;
  blockedSteps: PersonalDecisionStep[];
  independentSteps?: PersonalDecisionStep[];
  paths?: string[];
  inputProject?: string;
  chatReply?: 'answer' | 'project' | 'files';
  version?: number;
  rejectEffect?: string;
  supplementEffect?: string;
  compare?: import('./project-candidate-contract').ProjectConflict;
}

export interface PersonalDecision extends Partial<PersonalDecisionImpact> {
  /** Display only. The original visible Personal message, never a decision credential. */
  recoveryEntryId?: string;
  /** The previously displayed scope is no longer actionable. */
  updated?: boolean;
  id: string;
  token: string;
  matterId?: string;
  title: string;
  detail: string;
  choices: PersonalDecisionChoice[];
  recommendedChoiceId?: string;
  recommendation?: string;
  allowReject?: boolean;
  allowSupplement?: boolean;
  state: 'pending' | 'submitting' | 'uncertain';
  canCheck: boolean;
  canStopChecking?: boolean;
  canRevealProject?: boolean;
}

export interface PersonalDecisionResult {
  status: 'resolved' | 'pending' | 'uncertain';
  message?: string;
}

export type PersonalBoardPhase = 'planning' | 'active' | 'done' | 'closed';

export interface PersonalBoardItem {
  handoff?: import('./adoption').Handoff;
  id: string;
  title: string;
  phase: PersonalBoardPhase;
  statusLabel: string;
  owner: string;
  updated: number;
  executionCount: number;
  /** A narrowed or prioritized delivery may differ from the original matter title. */
  scopeSummary?: string;
}

export interface PersonalExecution {
  runProgress?: import('./run-progress').RunProgress;
  reviewProgress?: import('./review-progress').ReviewProgress;
  candidates?: Array<{ messageId: string; state: 'conflict' | 'retained'; count: number; at: number }>;
  dependencyState?: 'waiting' | 'pinned' | 'blocked';
  sessionId: string;
  taskId: string;
  title: string;
  statusLabel: string;
  owner: string;
  updated: number;
  files: { path: string; version: string }[];
  workToken?: string;
}

/** Identifies the currently openable root execution, with no matter or project details. */
export interface WorkExecutionLink {
  ownerId: string;
  sessionId: string;
  taskId: string;
  token: string;
}

export interface PersonalBoardThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  agentName?: string | null;
}

export interface PersonalBoardScopeTarget {
  sessionId: string;
  title: string;
  workspace: string;
  temporary: boolean;
  excluded: boolean;
  projectAllowed: boolean;
}

export interface PersonalBoardListResult {
  items: PersonalBoardItem[];
}

export interface PersonalBoardReportFile {
  sessionId: string;
  path: string;
  version: string;
}

export interface PersonalBoardReportLink {
  id: string;
  at: number;
  outcome?: 'partial' | 'failed';
  files: PersonalBoardReportFile[];
  /** Both endpoints must still be visible in this matter. */
  transfers?: (PersonalBoardReportFile & {consumerId:string})[];
}

export type PersonalBoardReportFileResult = PersonalBoardReportFile & (
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'archive' }
);

export interface PersonalBoardActivity {
  state: string;
  at: number;
  label: string;
  detail?: string;
  reportId?: string;
  local?: {
    intent: 'draft' | 'simulate';
    taskId?: string;
    recipient: string;
    body: string;
    version: string;
    receipt?: { id: string; received: number };
    note: string;
  };
}

export interface PersonalBoardDetailResult {
  /** Live standalone assignments alongside joint delivery records in this matter. */
  currentWork?: { sessionId: string; goal: string }[];
  /** Terminal delivery groups when other assignments are still in progress. */
  closedDeliveryIds?: string[];
  deliveries?: import('./delivery-journal').DeliveryProgress[];
  activities?: PersonalBoardActivity[];
  item: PersonalBoardItem;
  goal: string;
  summary: string;
  executions: PersonalExecution[];
  reports?: PersonalBoardReportLink[];
}

export interface PersonalBoardThreadResult {
  sessionId: string;
  title: string;
  messages: PersonalBoardThreadMessage[];
  truncated: boolean;
  workToken?: string;
}

export interface PersonalBoardScopeTargetsResult {
  targets: PersonalBoardScopeTarget[];
}

export type PersonalBoardRequest =
  | { op: 'list'; ownerId: string }
  | { op: 'detail'; ownerId: string; itemId: string; progressAfter?: import('./run-progress').RunProgressCursor[] }
  | { op: 'thread'; ownerId: string; itemId: string; sessionId: string }
  | { op: 'openWork'; ownerId: string; itemId: string; sessionId: string; token: string }
  | { op: 'scopeTargets'; ownerId: string }
  | { op: 'decisionCount'; ownerId: string }
  | { op: 'decisions'; ownerId: string }
  | { op: 'resolveDecision'; ownerId: string; decisionId: string; token: string; response: PersonalDecisionResponse }
  | { op: 'stopDecisionCheck'; ownerId: string; decisionId: string; token: string }
  | { op: 'checkDecision'; ownerId: string; decisionId: string; token: string }
  | { op: 'revealDecisionProject'; ownerId: string; decisionId: string; token: string }
  | ({ op: 'savedFile'; ownerId: string; itemId: string } & PersonalBoardReportFile)
  | ({ op: 'reportFile'; ownerId: string; itemId: string; reportId: string } & PersonalBoardReportFile);

export interface PersonalBoardResultMap {
  list: PersonalBoardListResult;
  detail: PersonalBoardDetailResult;
  thread: PersonalBoardThreadResult;
  openWork: WorkExecutionLink;
  scopeTargets: PersonalBoardScopeTargetsResult;
  decisionCount: { count: number };
  decisions: { decisions: PersonalDecision[] };
  resolveDecision: PersonalDecisionResult;
  checkDecision: PersonalDecisionResult;
  stopDecisionCheck: PersonalDecisionResult;
  revealDecisionProject: PersonalDecisionResult;
  savedFile: PersonalBoardReportFileResult;
  reportFile: PersonalBoardReportFileResult;
}

export type PersonalBoardResult = PersonalBoardResultMap[keyof PersonalBoardResultMap];

export type PersonalBoardResultFor<R extends PersonalBoardRequest> = PersonalBoardResultMap[R['op']];
