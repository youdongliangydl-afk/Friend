import type { ProjectExecution, ProjectPublication } from '../tools/project-integration';
import type { InstalledSkill } from '../core/skills';
import type { McpServerConfig } from '../mcp/types';
import type { CompactionThreshold } from './compaction-timing';
import type { OpenAIConfig } from './model-config';
import type { WebSettings } from '../web/types';
import type { DataClass } from './companion-contract';
import type { AgentMode, AdvisorReview, Message, Pending, View } from './shared';

export interface AdvisorConfig {
  config: OpenAIConfig;
  mode: AdvisorReview['mode'];
  interval: number;
  timeoutSeconds: number;
}

export interface RemoteTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export type ToWorker =
  | {
      type: 'init';
      id: string;
      workspace: string;
      dataDir: string;
      file?: string;
      piSessionId?: string;
      transcriptCwd?: string;
      workMode?: 'normal' | 'plan' | 'goal';
      disabledTools?: string[];
      /** Empty means the existing conversation only, with no tool calls. */
      handoffPermissions?: import('./adoption').HandoffPermission[];
      projectTransfer?: import('./project-transfer').ProjectTransfer;
      config: OpenAIConfig;
      /** Reconfirm the live route and categories immediately before provider requests. */
      companionModelGuard?: true;
      advisor?: AdvisorConfig;
      agentMode?: AgentMode;
      disableSandbox?: boolean;
      allowTaskBatch?: boolean;
      /** Use host-side reservations and synchronous effect acknowledgements. */
      durableEffects?: true;
      usageReceipts?: true;
      /** Stable clock anchor for replaying ordinary conversations. */
      sessionCreated?: number;
      readFiles?: string[];
      projectDiagnosis?: true;
      isolatedShell?:boolean;
      projectExecution?: ProjectExecution;
      generativeUI?: boolean;
      widgetCheck?: boolean;
      /** Optional dedicated academic retrieval tool. Defaults to enabled for existing sessions. */
      academicSearch?: boolean;
      compression?: OpenAIConfig;
      /** Independent Work summaries require a separate grant, never a grant for ordinary Work chat. */
      compressionGuard?: true;
      compactionThreshold?: CompactionThreshold;
      web: WebSettings;
      kind: 'chat' | 'assistant' | 'task';
      system?: string;
      remote?: RemoteTool[];
      mcpServers?: McpServerConfig[];
      skills?: (InstalledSkill & { instructions: string })[];
    }
  | {
      type: 'send';
      id: string;
      inputRevision?: number;
      inputOperation?: string;
      mmxInteractive?: true;
      context?: string;
      transientContext?: string;
      recheckContext?: true;
      companionData?: DataClass[];
      recall?: string;
      text: string;
      mode: 'steer' | 'followUp';
      /** Host-generated background input (e.g. task events); it does not start a new user turn. */
      internal?: true;
      childReport?: true;
      /** Host-only, one-shot delivery on an already verified waiting branch. */
      durableWait?: string;
      durableUserEntry?: string;
      durableAnchor?: string;
      durableSeal?: string;
      personalTurn?: import('./personal-delivery').PersonalTurnKind;
      /** Host-approved inspection of the existing task only. */
      recoveryReview?: true;
      taskReference?: Message['taskReference'];
      replyTo?: Message['replyTo'];
      taskOrigin?: Message['taskOrigin'];
      noTerminal?: boolean;
      materialIndex?: {
        length: number;
        files: { name: string; start: number; size: number; image?: number }[];
      };
      revision?: number;
      images?: { data: string; mimeType: string }[];
    }
  | {
      type: 'queueEdit';
      withdraw?: true;
      inputRevision?: number;
      editId: string;
      requestId: string;
      op: 'edit' | 'remove' | 'steer';
      text?: string;
      recall?: string;
      revision?: number;
    }
  | { type: 'model'; id: string; config: OpenAIConfig; compactionThreshold?: CompactionThreshold }
  | { type: 'quotaResume'; workVoiceRequestId?: string; entryId: string; context?: string; noTerminal?: boolean; revision: number }
  | { type: 'advisorOff' }
  | { type: 'suggestTitle'; text: string }
  | { type: 'fork'; id: string; targetDir: string; entryId?: string; beforeUser?: boolean }
  | { type: 'reloadInstructions'; id: string }
  | { type: 'abort' | 'compact' | 'close' }
  | {
      type: 'answer';
      id: string;
      value: unknown;
      error?: string;
      outcome?: 'superseded' | 'rejected' | 'unknown' | 'conflict';
      confirmedBy?: 'user' | 'manager';
      automaticChoice?: string;
      acknowledge?: true;
    };

export type FromWorker =
  | ({ type: 'advisor'; userEntryId?: string } & Pick<AdvisorReview, 'status' | 'text'>)
  | { type: 'context'; usage?: View['context']; contextUsage?: View['contextUsage']; metrics?: View['metrics'] }
  | { type: 'ready'; inputReceipts?: true; effectReceipts?: true; companionModelGuard?: true; compressionGuard?: true; file: string; piSessionId: string; messages: Message[]; tools: string[] }
  | { type: 'mode'; mode: 'normal'; tools: string[] }
  | { type: 'tools'; tools: string[] }
  | { type: 'message'; message: Message }
  | { type: 'delta'; text: string }
  | { type: 'widgetPreview'; widget: NonNullable<View['widgetPreview']> }
  | { type: 'modelActivity'; at?: number }
  | { type: 'modelUsage'; event: import('./provider-usage').UsageEvent }
  | { type: 'modelDispatch'; perceptionTickets?: string[]; id: string; profileId: string; route: string; classes: DataClass[]; contextRequestId?: string }
  | { type: 'suggestedTitle'; title: string }
  | {
      type: 'settled';
      aborted: boolean;
      error?: string;
      quotaResetAt?: number;
      entryId?: string;
      context?: string;
      noTerminal?: boolean;
      autoCompacted?: boolean;
    }
  | { type: 'started' }
  | {
      type: 'ack';
      id: string;
      entryId?: string;
      inputRevision?: number;
      inputOperation?: string;
      status: 'queued' | 'sent' | 'consumed' | 'cancelled' | 'rejected';
      error?: string;
    }
  | { type: 'queueEdited'; id: string; ok: boolean; error?: string }
  | { type: 'request'; request: Pending }
  | { type: 'toolEffect'; id: string; revision: number; command: import('./tool-effect-contract').EffectCommand }
  | { type: 'projectCommit'; id: string; revision: number; changed: boolean; file?: true; paths?: readonly string[]; review?: ProjectPublication }
  | {
      type: 'remote';
      id: string;
      callId?: string;
      name: string;
      args: Record<string, unknown>;
      revision?: number;
    }
  | { type: 'cancel'; id: string }
  | { type: 'fatal'; error: string }
  | { type: 'forked'; id: string; file: string; piSessionId: string }
  | { type: 'compacted'; summary?: string; error?: string }
  | { type: 'retry'; attempt: number; maxAttempts: number; delayMs: number };
