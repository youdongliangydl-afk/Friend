export type InboxChannel = 'feishu' | 'feishuWindow' | 'wechat' | 'manual';
export interface InboxWatch {
  id: string;
  channel: Exclude<InboxChannel, 'manual'>;
  target: string;
  label: string;
  goal: string;
  paused: boolean;
  checked?: number;
  problem?: string;
}
export interface InboxMessage {
  actor?: string;
  id: string;
  sender: string;
  body: string;
  at: number;
}
export interface Advice {
  summary: string;
  action: string;
  draft: string;
  due?: number;
  important: boolean;
  related?: string;
  relation?: 'update' | 'correction' | 'resolved';
}
export interface InboxItem extends Advice {
  id: string;
  version: number;
  source: string;
  channel: InboxChannel;
  label: string;
  sender: string;
  at: number;
  excerpt: string;
  history?: {
    at: number;
    sender: string;
    excerpt: string;
    summary: string;
    deadline?: number;
    sessionId?: string;
    draft?: string;
  }[];
  evidence?: { at: number; sender: string; excerpt: string }[];
  state: 'open' | 'done' | 'dismissed';
  delivery: 'none' | 'sending' | 'sent' | 'uncertain';
  reminded?: number;
  sessionId?: string;
  sessionStatus?: string;
  /** Inferred from the source. due is the separately editable next reminder. */
  deadline?: number;
  reminderOrigin?: 'inferred_deadline' | 'user';
  work?: { summary: string; files: string[]; at: number };
}
export interface InboxChats {
  chats: { id: string; name: string; kind: 'p2p' | 'group' }[];
  more: boolean;
}
export interface InboxView {
  watches: InboxWatch[];
  items: InboxItem[];
  busy: boolean;
  suspended: boolean;
}
export type InboxRequest = { ownerId: string } & (
  | { op: 'read' | 'refresh' }
  | { op: 'watch'; channel: InboxWatch['channel']; target: string; label: string; goal: string }
  | { op: 'pause' | 'resume' | 'disconnect'; id: string }
  | { op: 'analyze'; previous?: { id: string; version: number }; body: string; label: string; goal: string }
  | { op: 'done' | 'dismiss' | 'reopen' | 'forget' | 'prepare'; id: string; version: number }
  | { op: 'snooze'; id: string; version: number; until: number }
  | { op: 'draft'; id: string; version: number; text: string }
  | { op: 'send'; id: string; version: number; text: string }
);
