import type { MacPolicy } from './doro-mac-policy';
export type { MacPolicy } from './doro-mac-policy';
export type ChatSource = 'feishu' | 'wechat';
export type WatchSource = 'folder' | ChatSource;
export type ChatSignal = {
  enabled: boolean;
  state: 'off' | 'waiting' | 'unavailable' | 'sampled';
  observedAt?: number;
  lastIncrease?: number;
};
export interface WatchChoice {
  taskId: string;
  title: string;
  goal: string;
  schedule: string;
  stamp: string;
}
export interface WatchBinding {
  choices: WatchChoice[];
  linked?: { taskId: string; queuedAt?: number; lastRun?: number };
}
export type WatchChange = { source: WatchSource } & (
  | { taskId: string; stamp: string }
  | { taskId: null }
);
export const foregroundIssues = ['permission', 'locked', 'changed', 'expired', 'unavailable', 'stopped', 'restarted'] as const;
export type ForegroundIssue = typeof foregroundIssues[number];
export interface MacForegroundActivity {
  requestId: string;
  matterId?: string;
  taskId?: string;
  state: 'preparing' | 'waiting' | 'active' | 'blocked' | 'released';
  at: number;
  issue?: ForegroundIssue;
}
/** Revocable, process-local permission. No typed payload, request or device handle. */
export interface FreefallSession {
  token: string;
  app: string;
  title?: string;
  actions: string[];
  expiresAt?: number;
  taskLabel?: string;
}
export interface FreefallTicketPermission {
  token: string;
  app: string;
  title?: string;
  label: string;
  expiresAt: number;
  status: 'active' | 'revoked' | 'expired' | 'windowChanged' | 'ended';
}
export interface FreefallTicketActivity {
  label: string;
  stage: 'review' | 'opening' | 'reading' | 'complete' | 'handedBack' | 'ambiguous';
  result?: string;
  canRemember?: true;
  choices?: readonly { id: string; label: string }[];
}
export interface FreefallActivity {
  ticket?: FreefallTicketActivity;
  similarAction?: string;
  reused?: true;
  token: string;
  app: string;
  bundle: string;
  title?: string;
  /** Only the trusted host projects these values. Never infer consent from a message. */
  phase: 'confirm' | 'active' | 'stopping' | 'stopped' | 'private' | 'checking' | 'changed';
  requestId?: string;
  entryId?: string;
  action?: string;
  input?: string;
  taskLabel?: string;
  scopeLabel?: string;
  modelLabel?: string;
  perception?: 'controls' | 'region' | 'window' | 'screen';
  perceptionRegion?: {
    x: number;
    y: number;
    width: number;
    height: number;
    windowWidth: number;
    windowHeight: number;
  };
  perceptionOnly?: true;
  allowOnce?: true;
  allowSensitive?: boolean;
  expiresAt?: number;
  voice?: boolean;
  rechecked?: boolean;
  muted?: boolean;
  uncertain?: boolean;
  reason?: string;
}
export interface MacState {
  freefallTicketPermission?: FreefallTicketPermission;
  freefallSession?: FreefallSession;
  freefallReady?: boolean;
  chatSignals?: Partial<Record<ChatSource, ChatSignal>>;
  triggers?: Partial<Record<WatchSource, WatchBinding>>;
  sharedDesktop?: boolean;
  folder?: string;
  folderError?: string;
  lastArrival?: number;
  policy: MacPolicy;
  virtualPointer?: boolean;
  voiceReady?: boolean;
  inputMonitoring?: boolean;
  inputPosting?: boolean;
  authenticatedBridge?: { helperId: string };
  foregroundState?: Exclude<MacForegroundActivity['state'], 'released'>;
  foregroundActivity?: MacForegroundActivity;
  accessibility: boolean;
  screenCapture: boolean;
  screenModel?: {
    readable?: boolean;
    label: string;
    destination: 'local' | 'remote' | 'unknown';
    vision: boolean;
    granted: boolean;
  };
  paused: boolean;
  lastAction?: { at: number; label: string };
}
export interface MacSettingAction {
  allowSimilar?: boolean;
  rememberTicket?: boolean;
  choiceId?: string;
  ownerId: string;
  token?: string;
  action:
    | 'perceptionAllow'
    | 'perceptionDeny'
    | 'perceptionStop'
    | 'freefallRevoke'
    | 'freefallTicketRevoke'
    | 'freefallTicketChoose'
    | 'freefallAllow'
    | 'freefallStop'
    | 'freefallRecheck'
    | 'freefallDismiss'
    | 'read'
    | 'save'
    | 'halt'
    | 'access'
    | 'inputAccess'
    | 'screenAccess'
    | 'reveal'
    | 'installVoice'
    | 'shareDesktop'
    | 'unshareDesktop'
    | 'connectFolder'
    | 'disconnectFolder'
    | 'watchChat'
    | 'linkTask';
  chat?: { source: ChatSource; enabled: boolean };
  link?: WatchChange;
  patch?: Partial<MacPolicy>;
}
export interface VoiceAction {
  ownerId: string;
  action: 'start' | 'stop' | 'cancel';
  token: string;
}
