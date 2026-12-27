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
export interface FreefallActivity {
  token: string;
  app: string;
  bundle: string;
  title?: string;
  phase: 'confirm' | 'active';
}
export interface MacState {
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
  paused: boolean;
  lastAction?: { at: number; label: string };
}
export interface MacSettingAction {
  ownerId: string;
  token?: string;
  action:
    | 'freefallAllow'
    | 'freefallStop'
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
