import { parseCheckpoint } from './ptc-receipt';
import { createHash } from 'node:crypto';
import { documentPreviewKind, type Message } from './shared';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

type Receipt = {
  path: string;
  sha256: string;
  size: number;
  offset: 0;
  content: string;
  extracted?: true;
};

type Evidence = Receipt & { toolCallId: string };

const SHA256 = /^[a-f0-9]{64}$/;
const RECEIPT_KEYS = ['path', 'sha256', 'size', 'offset', 'content'];
const COMPACT_NOTE = '与本轮前一次读取相同，请复用已有内容，无需重新读取。';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A read result is plain single-text content: one text part and nothing else (no images). */
function singleText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const part = record(content[0]);
  if (!part || part.type !== 'text' || typeof part.text !== 'string') return undefined;
  return part.text;
}

/** Only coverage can accept a text projection. It must never qualify for plain-byte compaction. */
function parseReceipt(text: string, allowExtracted = false): Receipt | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = record(value);
  if (!parsed) return undefined;
  const document = allowExtracted ? record(parsed.documentText) : undefined;
  if (Object.keys(parsed).length !== RECEIPT_KEYS.length + (document ? 1 : 0)) return undefined;
  if (!RECEIPT_KEYS.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))) return undefined;
  const { path, sha256, size, offset, content } = parsed;
  if (typeof path !== 'string' || !path || typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return undefined;
  if (offset !== 0) return undefined;
  if (typeof content !== 'string') return undefined;
  if (document && (Object.keys(document).length !== 2 || !document.kind ||
    documentPreviewKind(path) !== document.kind || !content ||
    createHash('sha256').update(content).digest('hex') !== document.sha256)) return undefined;
  return { path, sha256, size, offset: 0, content, ...(document && { extracted: true as const }) };
}

/** Success must be verified by details.status=ok and must not contradict the receipt text. */
function verified(details: unknown, receipt: Receipt): boolean {
  const d = record(details);
  if (!d || d.status !== 'ok') return false;
  if (d.truncated === true || d.nextOffset !== undefined) return false;
  if (d.path !== undefined && d.path !== receipt.path) return false;
  if (d.file !== undefined && d.file !== receipt.path) return false;
  if (d.sha256 !== undefined && d.sha256 !== receipt.sha256) return false;
  if (d.hash !== undefined && d.hash !== receipt.sha256) return false;
  if (d.size !== undefined && d.size !== receipt.size) return false;
  if (d.offset !== undefined && d.offset !== 0) return false;
  if (d.content !== undefined && d.content !== receipt.content) return false;
  return true;
}

function sameContent(a: Evidence, b: Receipt): boolean {
  return (
    a.path === b.path &&
    a.sha256 === b.sha256 &&
    a.size === b.size &&
    a.offset === b.offset &&
    a.content === b.content
  );
}

function compactReceipt(evidence: Evidence): string {
  return JSON.stringify({
    path: evidence.path,
    toolCallId: evidence.toolCallId,
    unchanged: true,
    note: COMPACT_NOTE,
  });
}

function withText(message: AgentMessage, original: unknown, text: string): AgentMessage {
  const content = typeof original === 'string' ? text : [{ type: 'text', text }];
  return {
    ...(message as unknown as Record<string, unknown>),
    content,
  } as unknown as AgentMessage;
}

/**
 * Remove repeated, verified-identical full `read` receipts from the Pi model context.
 * Pure: never mutates the input array or its messages. Only the latest kept full read is
 * remembered, so any intervening user/system message, non-read result, failure, truncated
 * or paginated read, or different file version breaks reuse (A -> B -> A never reuses A).
 */
export function compactReadEvidence(messages: AgentMessage[], scope?: readonly string[]): AgentMessage[] {
  // A single read between boundaries cannot reuse any earlier content. Avoid
  // reparsing potentially large JSON receipts every time another step is sent.
  // Delegated reads still need their per-file completeness annotation.
  if (!scope?.length) {
    let previous: Record<string, unknown> | undefined;
    let pair = false;
    for (const m of messages) {
      if (m.role === 'assistant') continue;
      const current = m.role === 'toolResult' && m.toolName === 'read' && m.isError !== true
        ? record(m.details) : undefined;
      // verified() requires any supplied file to equal the receipt path. Missing
      // file fields on legacy receipts are ambiguous, so keep the full check.
      if (previous && current && (previous.file === undefined || current.file === undefined ||
          previous.file === current.file)) { pair = true; break; }
      previous = current;
    }
    if (!pair) return messages;
  }
  let evidence: Evidence | undefined;
  const output: AgentMessage[] = [];
  let changed = false;

  for (const message of messages) {
    const raw = message as unknown as Record<string, unknown>;
    const role = raw.role;

    // Assistant steps (including tool calls) stay inside the same tool loop and keep reuse.
    if (role === 'assistant') {
      output.push(message);
      continue;
    }
    // User turns, system/compaction summaries and any other message type break reuse.
    if (role !== 'toolResult') {
      evidence = undefined;
      output.push(message);
      continue;
    }

    // Any non-read result breaks reuse.
    if (raw.toolName !== 'read') {
      evidence = undefined;
      output.push(message);
      continue;
    }

    const text = singleText(raw.content);
    const callId = typeof raw.toolCallId === 'string' && raw.toolCallId ? raw.toolCallId : undefined;
    const receipt =
      raw.isError === true || callId === undefined || text === undefined ? undefined : parseReceipt(text);
    if (!receipt || text === undefined || callId === undefined || !verified(raw.details, receipt)) {
      // Failed, incomplete, paginated, image or malformed reads break reuse and are not kept.
      evidence = undefined;
      output.push(message);
      continue;
    }

    if (evidence && sameContent(evidence, receipt)) {
      const compact = compactReceipt(evidence);
      if (compact.length < text.length) {
        changed = true;
        output.push(withText(message, raw.content, compact));
        continue;
      }
      output.push(message);
      continue;
    }

    // First full receipt for this content becomes the only retained reference (bounded to one).
    evidence = { ...receipt, toolCallId: callId };
    // Help a scoped child distinguish a full small document from a partial page.
    // Only annotate the model-facing copy. Never alter the saved file receipt or
    // let the parent see file content outside the child's own answer.
    if (
      scope?.includes(receipt.path) &&
      Buffer.byteLength(receipt.content) === receipt.size &&
      createHash('sha256').update(receipt.content).digest('hex') === receipt.sha256
    ) {
      output.push(withText(message, raw.content, JSON.stringify({ ...receipt, complete: true })));
      changed = true;
    } else output.push(message);
  }

  return changed ? output : messages;
}

/**
 * Show only what was actually read in the delegated turn ending at this frozen reply.
 * Never forward the underlying file, later activity, or the child's reasoning.
 */
export function readCoverage(messages: readonly Message[], replyId: string, paths: readonly string[]) {
  const end = messages.findIndex((m) => m.role === 'assistant' && m.entryId === replyId);
  if (end < 0) return;
  const last = new Map<string, 'complete' | 'extracted' | 'unconfirmed'>();
  for (let i = end - 1; i >= 0; i--) {
    const step = messages[i];
    if (step.role === 'user') {
      const complete = paths.filter((path) => last.get(path) === 'complete');
      const extracted = paths.filter((path) => last.get(path) === 'extracted');
      const unconfirmed = paths.filter((path) => !last.has(path) || last.get(path) === 'unconfirmed');
      return { complete, ...(extracted.length && { extracted }), unconfirmed };
    }
    if (step.role !== 'tool' || step.tool !== 'read') continue;
    const path = step.file ?? step.targetPath;
    if (!path || !paths.includes(path) || last.has(path)) continue;
    const item = parseReceipt(step.text, true);
    last.set(path, 'unconfirmed');
    if (!item || step.priorWorkspace || step.error || step.running || step.truncated ||
        step.outcome !== 'ok' || item.path !== path || step.hash !== item.sha256) continue;
    if (item.extracted) last.set(path, 'extracted');
    else if (Buffer.byteLength(item.content) === item.size &&
             createHash('sha256').update(item.content).digest('hex') === item.sha256) last.set(path, 'complete');
  }
}

/**
 * A fully reused batch repeats one 64-character hash per file. Keep those
 * hashes on the first receipt and point later identical versions back to it.
 * This one-way projection never edits an earlier prefix or persisted evidence.
 */
export function compactCheckpointEvidence(messages: AgentMessage[]): AgentMessage[] {
  let first: { versions: string; call: string } | undefined;
  let projected: AgentMessage[] | undefined;
  for (const [index,message] of messages.entries()) {
    if (message.role === 'assistant') continue;
    if (message.role !== 'toolResult' || message.toolName !== 'ptc_checkpoint' ||
        message.isError || record(message.details)?.status !== 'ok' || !message.toolCallId) {
      first = undefined;
      continue;
    }
    const text = singleText(message.content);
    const parsed = text && parseCheckpoint({role:'tool',tool:message.toolName,id:message.toolCallId,at:0,text});
    if (!parsed || parsed.failed || parsed.items.length < 2 || parsed.relatedCount ||
        parsed.items.some(item=>!item.ok || ('truncated' in item && item.truncated?.length))) {
      first = undefined;
      continue;
    }
    const versions = JSON.stringify(parsed.items.map(item=>item.ok && [item.path,item.sha256]));
    if (!first || first.versions !== versions || parsed.cached !== parsed.items.length) {
      first = {versions,call:message.toolCallId};
      continue;
    }
    if (first.call === message.toolCallId) continue;
    const receipt = JSON.parse(text);
    for (const item of receipt.items) delete item.sha256;
    receipt.sameFileHashesAsToolCall = first.call;
    const compact = JSON.stringify(receipt);
    if (compact.length >= text.length) continue;
    projected ??= messages.slice();
    projected[index] = withText(message,message.content,compact);
  }
  return projected ?? messages;
}
