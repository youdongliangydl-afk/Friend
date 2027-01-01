import type { EffectCommand, EffectReply } from './tool-effect-contract';
import type { ProjectExecution, ProjectPublication } from '../tools/project-integration';
import type { FileProposal, McpKernelPort, PlanStep, ProjectTestProposal } from '../contracts';
import type { SkillRef, TurnSkills } from '../core/skills';
import type { WebPort, WebSettings } from '../web/types';

export interface PiApprovalRequest {
  planDocument?: import('./shared').PlanDocument;
  callId: string;
  tool: string;
  title: string;
  detail: string;
  target: string;
  risk: 'write' | 'execute' | 'external' | 'delete' | 'plan';
  before?: string;
  after?: string;
  proposal?: FileProposal | ProjectTestProposal;
  executionVersion?: string;
  criticalEffectObserved?: boolean;
}

export interface PiAskRequest {
  callId: string;
  question: string;
  options?: string[];
  recommendedOption?: string;
  automaticAnswerAllowed?: boolean;
}

export interface PiToolReceipt {
  tool: string;
  callId: string;
  status: 'ok' | 'error' | 'rejected' | 'superseded' | 'cancelled' | 'conflict' | 'unknown';
  error?: string;
  sources?: { title: string; url: string }[];
  file?: string;
  before?: string;
  after?: string;
  steps?: string[];
  [key: string]: unknown;
}

export interface PiToolsOptions {
  editSeries?: import('./edit-series').EditSeries;
  continueRead?: import('./read-continuation').ContinueRead;
  isolatedShell?: boolean;
  projectExecution?: ProjectExecution;
  projectCommit?: (signal: AbortSignal, source?: 'file') => (changed: boolean, paths?: readonly string[], review?: ProjectPublication) => Promise<boolean>;
  workspace: string;
  projectTransfer?: import('./project-transfer').ProjectTransfer;
  allowedTools?: readonly string[];
  standardBatch?: boolean;
  captureBatchRead?: import('./delivery-batch-source').NestedBatchReads['capture'];
  /** Text-only delegation: a strict subset of ordinary read access, never a grant. */
  readFiles?: readonly string[];
  generativeUI?: boolean;
  readOnly?: boolean;
  planning?: boolean;
  authorize?: (request: PiApprovalRequest, signal: AbortSignal) => Promise<boolean>;
  askUser?: (request: PiAskRequest, signal: AbortSignal) => Promise<string | { message: string; automaticChoice: string }>;
  proposePlan?: (plan: import('./work-plan').PlanProposal) => import('./shared').PlanDocument;
  onPlan?: (callId: string, steps: PlanStep[]) => void | Promise<void>;
  effect?: (command: EffectCommand, signal?: AbortSignal) => Promise<EffectReply>;
  registeredMcpRead?: (server: string, tool: string) => boolean;
  onReceipt?: (receipt: PiToolReceipt) => void | Promise<void | EffectReply>;
  web?: WebSettings | WebPort;
  skills?: {
    catalog: TurnSkills['catalog'];
    turnId?: () => string | undefined;
    read: (ref: SkillRef) => string | undefined;
  };
  mcp?: McpKernelPort;
}
