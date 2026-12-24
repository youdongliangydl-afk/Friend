import type { Message, Pending } from '../shared';
import { toolStatus } from './progress';

const tailCache = new WeakMap<Message, string | null>();

function cachedOutputTail(message: Message) {
  if (tailCache.has(message)) return tailCache.get(message) ?? undefined;
  const tail = message.text ? shellOutputTail(message.text) : undefined;
  tailCache.set(message, tail ?? null);
  return tail;
}

export interface TerminalRunView {
  id: string;
  command: string;
  cwd?: string;
  status: string;
  elapsedMs?: number;
  outputTail?: string;
  message: Message;
}

/** Completed shell output is captured as one JSON receipt; show only its tail in the card. */
export function shellOutputTail(text: string, limit = 4000) {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || !('output' in value) || typeof value.output !== 'string') return;
    return value.output.length > limit ? '…' + value.output.slice(-limit) : value.output;
  } catch {
    return;
  }
}

/** Current-session run_shell rows for the Workbench 「进度」 section. */
export function terminalRunViews(
  messages: readonly Message[],
  pending: readonly Pending[],
  now = Date.now(),
): TerminalRunView[] {
  return messages
    .filter((message) => message.tool === 'run_shell' && message.startedAt !== undefined)
    .map((message) => {
      const request = message.callId
        ? pending.find((item) => item.callId && item.callId === message.callId)
        : undefined;
      const timed = message.running
        ? message.startedAt ?? message.at
        : message.durationMs ??
          (message.startedAt !== undefined ? Math.max(0, message.at - message.startedAt) : undefined);
      return {
        id: message.id,
        command: message.command ?? request?.detail ?? '',
        ...(message.cwd && { cwd: message.cwd }),
        status: toolStatus(message, pending as Pending[]),
        ...(timed !== undefined && { elapsedMs: Math.max(0, message.running ? now - timed : timed) }),
        ...(!message.running && { outputTail: cachedOutputTail(message) }),
        message,
      };
    });
}
