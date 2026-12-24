import type { MacPolicy } from './doro-mac-policy';
export type { MacPolicy } from './doro-mac-policy';
export type ChatSource = 'feishu' | 'wechat';
export type WatchSource = 'folder' | 'calendar' | ChatSource;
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
export interface MacState {
  chatSignals?: Partial<Record<ChatSource, ChatSignal>>;
  triggers?: Partial<Record<WatchSource, WatchBinding>>;
  sharedDesktop?: boolean;
  folder?: string;
  folderError?: string;
  lastArrival?: number;
  policy: MacPolicy;
  virtualPointer?: boolean;
  voiceReady?: boolean;
  accessibility: boolean;
  screenCapture: boolean;
  paused: boolean;
  watchConnected: boolean;
  lastAction?: { at: number; label: string };
}
export interface MacSettingAction {
  ownerId: string;
  action:
    | 'read'
    | 'save'
    | 'halt'
    | 'access'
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
  continuous?: boolean;
  ownerId: string;
  action: 'start' | 'stop' | 'cancel';
  token: string;
}
