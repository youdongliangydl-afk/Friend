import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { PiToolReceipt } from './tool-types';

const page = 40_000;
const maxTailBytes = 4096;

export type ContinueRead = (callId: string, path: string, hash: string, offset: number, encodedBytes: number) => boolean;

// Only the final short tail of an already requested continuation. Explicit
// limits and line ranges are never changed. The caller already checked the hash.
export function readPageSize(
  input: { maxChars?: number; startLine?: number; endLine?: number; expectedHash?: string; project?: string },
  source: string, offset: number, path: string, callId: string, allow?: ContinueRead,
) {
  if (input.maxChars !== undefined) return input.maxChars;
  const remaining = source.length - offset;
  if (!allow || !input.expectedHash || input.project !== undefined || offset < page ||
      input.startLine !== undefined || input.endLine !== undefined ||
      remaining <= page || remaining > page + maxTailBytes) return page;
  const tail = JSON.stringify(source.slice(offset + page));
  if (Buffer.byteLength(tail) - 2 > maxTailBytes) return page;
  const encodedBytes = Buffer.byteLength(JSON.stringify(source.slice(offset)));
  return allow(callId, path, input.expectedHash, offset, encodedBytes) ? remaining : page;
}

// Do not turn a first read into a single-step delivery. Both successful reads
// must remain available to the ordinary delivery reviewer and to history.
export function continuesLastPage(session: AgentSession, ...args: Parameters<ContinueRead>) {
  const [callId, path, hash, offset, bytes] = args;
  const model = session.model;
  if (!model || model.api !== 'openai-completions' || model.provider === 'friend-mmx') return false;
  const leaf = session.sessionManager.getLeafEntry();
  if (leaf?.type !== 'message' || leaf.message.role !== 'assistant' || !leaf.parentId ||
      leaf.message.stopReason !== 'toolUse' || leaf.message.model !== model.id ||
      leaf.message.provider !== model.provider || leaf.message.api !== model.api) return false;
  const calls = leaf.message.content.filter(c => c.type === 'toolCall');
  if (calls.length !== 1 || calls[0].id !== callId || calls[0].name !== 'read') return false;
  const prior = session.sessionManager.getEntry(leaf.parentId);
  if (prior?.type !== 'message' || prior.message.role !== 'toolResult') return false;
  const result = prior.message;
  const d = result.details as PiToolReceipt | undefined;
  if (result.toolName !== 'read' || result.isError !== false || !d || d.tool !== 'read' ||
      d.status !== 'ok' || d.callId !== result.toolCallId || result.toolCallId === callId ||
      d.truncated !== true || d.nextOffset !== offset || d.path !== path || d.hash !== hash ||
      d.priorWorkspace || d.documentText || typeof d.content !== 'string' ||
      typeof d.offset !== 'number' || d.offset + d.content.length !== offset) return false;
  // Preserve room for the next response and the protocol envelope. No
  // additional projection, summary or model call is needed on the usual path.
  try {
    const usage = session.getContextUsage();
    return !!usage && usage.tokens !== null && usage.contextWindow === model.contextWindow &&
      usage.tokens >= 0 && usage.contextWindow - usage.tokens >= bytes + model.maxTokens + 8192;
  } catch {
    return false;
  }
}
