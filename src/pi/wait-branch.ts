import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { readTranscript } from './engine-history';
import type { InputStamp } from './input-handoff';

export type Transcript = ReturnType<typeof readTranscript>;
export type Branch = SessionEntry[];

export function plainText(content: unknown) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' &&
    typeof content[0].text === 'string' && Object.keys(content[0]).every(k => k === 'type' || k === 'text'))
    return content[0].text as string;
}

// A request copied into a fork, hidden by a context edit, or combined with
// attachments, recall, managed facts or any other input is not this clean turn.
export function originalInput(t: Transcript, owner: string, entry: string) {
  const i = t.branch.findIndex(e => e.id === entry);
  const at = t.branch[i];
  if (!at || at.type !== 'message' || at.message.role !== 'user' ||
    t.entries.length - t.entries.indexOf(at) !== t.branch.length - i) return;
  const m = at.message as typeof at.message & { forestInput?: InputStamp };
  const stamp = m.forestInput;
  const text = plainText(m.content);
  if (!stamp || !text?.trim() || stamp.sid !== owner || stamp.piSessionId !== t.header.id ||
    stamp.parentId !== at.parentId || stamp.revision !== 1 || stamp.cancelled !== undefined ||
    typeof stamp.operationId !== 'string' || !stamp.operationId ||
    typeof stamp.requestId !== 'string' || !stamp.requestId ||
    Object.keys(m).some(k => !['role', 'timestamp', 'content', 'forestInput'].includes(k))) return;
  for (const e of t.entries) {
    if (e.type !== 'message' || e.message.role !== 'user' || e === at) continue;
    const other = (e.message as { forestInput?: InputStamp }).forestInput;
    if (other?.requestId === stamp.requestId || other?.operationId === stamp.operationId) return;
  }
  return { i, stamp, text, timestamp: m.timestamp };
}

export function toolCalls(e: SessionEntry) {
  if (e.type !== 'message' || e.message.role !== 'assistant' || e.message.stopReason !== 'toolUse' ||
    'forestChildReport' in e.message || !Array.isArray(e.message.content) ||
    e.message.content.some(c => !['text', 'thinking', 'toolCall'].includes(c.type))) return;
  const calls = e.message.content.filter((c): c is ToolCall => c.type === 'toolCall');
  if (!calls.length || calls.some(c => !c.id || typeof c.id !== 'string' || !c.arguments ||
    Array.isArray(c.arguments) || typeof c.arguments !== 'object')) return;
  return calls;
}

// Parallel calls may return in either order. Never skip an unpaired or failed step.
export function readSteps(entries: Branch, spawn?: (call: ToolCall, body: string) => boolean, paths?: string[]) {
  const ids = new Set<string>();
  const pending = new Map<string, ToolCall>();
  const versions = new Map<string, string>();
  for (const e of entries) {
    if (e.type !== 'message') return;
    if (e.message.role === 'assistant') {
      const calls = toolCalls(e);
      if (!calls || pending.size) return;
      for (const c of calls) {
        if (ids.has(c.id) || (c.name !== 'read' && !(spawn && c.name === 'spawn_agent'))) return;
        ids.add(c.id);
        pending.set(c.id, c);
      }
      continue;
    }
    const m = e.message;
    if (m.role !== 'toolResult' || m.isError !== false) return;
    const c = pending.get(m.toolCallId);
    const body = plainText(m.content);
    if (!c || c.name !== m.toolName || !body) return;
    if (c.name === 'read') {
      const d = m.details as Record<string, unknown> | undefined;
      const path = c.arguments.path;
      const read = JSON.parse(body);
      if (typeof path !== 'string' || !path || (paths && !paths.includes(path)) ||
        d?.tool !== 'read' || d.callId !== c.id || d.status !== 'ok' || d.path !== path ||
        d.file !== path || read.path !== path || typeof read.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(read.sha256) || d.hash !== read.sha256 || d.sha256 !== read.sha256 ||
        d.content !== read.content || d.size !== read.size || d.offset !== read.offset ||
        d.truncated !== read.truncated || d.nextOffset !== read.nextOffset ||
        (c.arguments.expectedHash !== undefined && c.arguments.expectedHash !== read.sha256) ||
        (versions.has(path) && versions.get(path) !== read.sha256)) return;
      versions.set(path, read.sha256);
    } else if (!spawn?.(c, body)) return;
    pending.delete(c.id);
  }
  if (!pending.size) return ids;
}

function cancelled(m: ToolResultMessage, call: ToolCall) {
  return m.toolName === call.name && m.toolCallId === call.id && m.isError === true &&
    !!m.details && typeof m.details === 'object' && !Array.isArray(m.details) && !Object.keys(m.details).length &&
    Array.isArray(m.content) && plainText(m.content) === '操作已取消';
}

function aborted(m: AssistantMessage, anchor: SessionEntry) {
  return anchor.type === 'message' && anchor.message.role === 'assistant' &&
    m.provider === anchor.message.provider && m.model === anchor.message.model && m.api === anchor.message.api &&
    m.stopReason === 'aborted' && m.errorMessage === 'This operation was aborted' &&
    Array.isArray(m.content) && !m.content.length && m.usage?.totalTokens === 0 &&
    [m.usage.input, m.usage.output, m.usage.cacheRead, m.usage.cacheWrite].every(n => n === 0);
}

// Disconnected workers can append these two entries after the host has died.
// The exact same tail also occurs on user stop. Only the host can decide whether
// an externally recorded cancellation, timeout or revocation won the race.
export function afterDisconnect(tail: Branch, call: ToolCall, anchor: SessionEntry) {
  const [a, b] = tail;
  return a?.type === 'message' && a.message.role === 'toolResult' && cancelled(a.message, call) &&
    b?.type === 'message' && b.message.role === 'assistant' && aborted(b.message, anchor) ? tail.slice(2) : tail;
}

// Host and worker independently hash a fresh read of the same physical file.
// Include the full ancestor chain. Entries appended by Pi after the call are
// checked separately and can never change which user instruction was selected.
export function waitSeal(t: Transcript, file: string, workspace: string, user: string, index: number) {
  function identity(path: string, directory: boolean) {
    const st = lstatSync(path, { bigint: true });
    if (realpathSync.native(path) !== path || (directory ? !st.isDirectory() : !st.isFile()))
      throw Error('等待来源已变化');
    return [path, String(st.dev), String(st.ino), String(st.birthtimeNs)];
  }
  return createHash('sha256').update(JSON.stringify([
    'wait-v1', identity(file, false), identity(workspace, true), t.header, user, t.branch.slice(0, index + 1),
  ])).digest('hex');
}

export function reportEvent(t: Transcript, tail: Branch, id: string) {
  const matches = t.entries.filter(e => e.type === 'custom_message' &&
    e.customType === 'forest_child_report' && e.details === id);
  if (matches.length !== 1) return;
  // Pi may restore missing thinking metadata on open and persist an active-tool
  // delta immediately before the new custom entry. Neither goes to the model.
  let i = tail[0]?.type === 'thinking_level_change' ? 1 : 0;
  const delta = tail[i];
  if (delta?.type === 'message' && delta.message.role === 'system') i++;
  const e = tail[i];
  if (!e || e !== matches[0] || e.type !== 'custom_message' || e.display !== false ||
    e.content !== '[Friend · 子任务已结束]') return;
  return { id: e.id, after: tail.slice(i + 1) };
}
