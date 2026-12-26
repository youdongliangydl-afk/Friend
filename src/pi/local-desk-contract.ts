import type { Task } from './shared';

// Public to the trusted local UI only. These are not Agent tools or capability-panel APIs.
export type LocalDeskRequest = { sessionId: string } & (
  | { op: 'read' }
  | ({ ownerId: string } & (
    | { op: 'project'; enabled: boolean }
    | { op: 'exclude'; excluded: boolean }
    | { op: 'add'; text: string }
    | { op: 'check'; itemId: string; checked: boolean }
    | { op: 'remove'; itemId: string }
    | { op: 'bind'; sourceId: string; bound: boolean }
    | { op: 'locate'; sourceId: string }
    | { op: 'openFile'; sourceId: string; version: string }
  ))
);
export interface LocalDeskRow {
  id: string;
  sessionId: string;
  taskId?: string;
  title: string;
  group: 'attention' | 'working' | 'finished';
  statusLabel: string;
  updated: number;
  relation: 'managed' | 'observed';
  owner: string;
  next: string;
  files: Task['files'];
}
export interface ObservedProjectPage {
  scope: string;
  untrusted: true;
  sessions: { title:string; status:string; updated:number; role:string }[];
  nextOffset?: number;
}
export interface LocalDeskView {
  ownerId: string | null;
  canObserveProject: boolean;
  projectAllowed: boolean;
  sessionExcluded: boolean;
  rows: LocalDeskRow[];
  items: { id: string; text: string; checked: boolean }[];
  sources: string[];
  /** Only returned on the explicit openFile request. Plain text of a pinned receipt, not a file-system path to open. */
  preview?: { path: string; version: string; text: string; truncated: boolean };
}
