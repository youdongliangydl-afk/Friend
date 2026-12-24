import { searchableBody } from '../message-quote';
import type { Message, Session, View } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';

type TurnSession = Pick<Session, 'kind' | 'taskId'>;

export function supportsTurnPreviews(session: TurnSession): boolean {
  return session.kind === 'chat' && !session.taskId;
}

export function isTurnQuestion(message: Message): boolean {
  return message.role === 'user' && (!!message.text || !!message.materials?.length);
}

export interface TurnPreview {
  question: string;
  at: number;
  reply: string;
  status?: 'replying' | 'interrupted';
  files: string[];
}

function excerpt(text: string, limit: number, markdown = false): string {
  const trimmed = text.trim();
  // The hover card only needs a small leading excerpt, even for a very long document.
  const sample = trimmed.slice(0, 4096).replace(/[\uD800-\uDBFF]$/, '');
  const plain = markdown ? searchableBody({ id: '', at: 0, role: 'assistant', text: sample }) : sample;
  const chars = Array.from(plain.replace(/\s+/gu, ' ').trim());
  return chars.length > limit || sample.length < trimmed.length
    ? chars.slice(0, limit).join('') + '…'
    : chars.join('');
}

// A turn ends at the next user message or an explicitly separated background run.
// Keep only the latest visible assistant text and explicitly applied file receipts.
export function previewTurn(
  view: Pick<View, 'messages' | 'delta' | 'session'>,
  id: string,
): TurnPreview | undefined {
  const { messages, session, delta } = view;
  const start = messages.findIndex((message) => message.id === id && isTurnQuestion(message));
  if (start < 0) return;
  const user = messages[start];
  const files = new Set<string>();
  let lastAssistant: Message | undefined;
  let reply: Message | undefined;
  let end = start + 1;
  for (; end < messages.length; end++) {
    const message = messages[end];
    if (message.role === 'user' || message.backgroundStart !== undefined) break;
    if (message.role === 'assistant') {
      lastAssistant = message;
      if (!message.error && !message.running && message.text.trim()) reply = message;
    }
    if (isAppliedFileChange(message)) files.add(message.file);
  }
  const latest = end === messages.length;
  const running = latest && ['starting', 'running', 'waiting'].includes(session.status);
  const streamed = running && delta.trim() ? excerpt(delta, 300, true) : '';
  const tail = messages[end - 1];
  const replying = running && (!!streamed || tail.role !== 'assistant' || !!tail.running || !!tail.error);
  const interrupted =
    !!lastAssistant?.error || (latest && !reply && ['interrupted', 'failed'].includes(session.status));
  const attachmentNames = user.materials?.map((material) => material.name).filter(Boolean) ?? [];
  return {
    question:
      excerpt(user.text, 240) ||
      (attachmentNames.length ? '附件 · ' + excerpt(attachmentNames.join('、'), 220) : '空白消息'),
    at: user.at,
    reply: streamed || (reply ? excerpt(reply.text, 300, true) : ''),
    status: replying ? 'replying' : interrupted ? 'interrupted' : undefined,
    files: [...files],
  };
}

// This is a renderer preference, keyed by stable session and user message IDs.
// No question, reply, attachment, tool output or workspace path is persisted here.
export const TURN_MARKS = 'friend.pi.turn-marks.v1';
type MarkStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type Marks = Map<string, Set<string>>;

function identifier(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 512 && !/[\s\x00-\x1f]/.test(value);
}

function readMarks(storage: MarkStorage): Marks {
  const marks: Marks = new Map();
  try {
    const data: unknown = JSON.parse(storage.getItem(TURN_MARKS) || 'null');
    if (!data || typeof data !== 'object' || Array.isArray(data)) return marks;
    for (const [sessionId, values] of Object.entries(data)) {
      if (!identifier(sessionId) || !Array.isArray(values)) continue;
      const ids = new Set(values.filter(identifier));
      if (ids.size) marks.set(sessionId, ids);
    }
  } catch {
    // The rail can still work with in-memory marks if local storage is unavailable.
  }
  return marks;
}

function writeMarks(storage: MarkStorage, marks: Marks) {
  try {
    if (!marks.size) storage.removeItem(TURN_MARKS);
    else
      storage.setItem(
        TURN_MARKS,
        JSON.stringify(Object.fromEntries([...marks].map(([sessionId, ids]) => [sessionId, [...ids]]))),
      );
  } catch {
    // A preference write should never interfere with navigation or sending a message.
  }
}

export function loadTurnMarks(storage: MarkStorage, sessionId: string): Set<string> {
  return readMarks(storage).get(sessionId) ?? new Set();
}

export function saveTurnMarks(storage: MarkStorage, sessionId: string, ids: ReadonlySet<string>) {
  if (!identifier(sessionId)) return;
  const marks = readMarks(storage);
  const valid = new Set([...ids].filter(identifier));
  if (valid.size) marks.set(sessionId, valid);
  else marks.delete(sessionId);
  writeMarks(storage, marks);
}

/** Call only with the complete session snapshot. Archived ordinary chats retain marks. */
export function pruneTurnMarks(storage: MarkStorage, sessions: readonly (TurnSession & { id: string })[]) {
  const marks = readMarks(storage);
  const available = new Set(sessions.filter(supportsTurnPreviews).map((session) => session.id));
  let changed = false;
  for (const id of marks.keys()) {
    if (!available.has(id)) {
      marks.delete(id);
      changed = true;
    }
  }
  if (changed) writeMarks(storage, marks);
}
