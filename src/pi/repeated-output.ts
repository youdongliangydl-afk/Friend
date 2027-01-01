import { createHash } from 'node:crypto';
import { SHELL_TIMEOUT_MS } from '../tools/shell';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';

type Model = { api: string; id: string; provider: string };
type Fields = Record<string, unknown>;
const large = (s: unknown): s is string => typeof s === 'string' && s.length >= 1024;
const keys = (o: Fields, allowed: string[]) => Object.keys(o).every(k => allowed.includes(k));

function receipt(call: ToolCall, message: AgentMessage) {
  if (message?.role !== 'toolResult' || message.isError !== false || message.toolCallId !== call.id ||
      message.toolName !== call.name || message.nestedCalls !== undefined || message.usage !== undefined ||
      !call.arguments || call.argumentsError || call.namespace !== undefined || call.thoughtSignature !== undefined ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(call.id) || message.content.length !== 1) return;
  const part = message.content[0], d = message.details as Fields | undefined;
  if (part?.type !== 'text' || typeof part.text !== 'string' || Object.keys(part).length !== 2 ||
      !d || d.status !== 'ok' || d.tool !== call.name || d.callId !== call.id) return;
  return { message, d, text: part.text };
}

function replaceText(result: ToolResultMessage, text: string): ToolResultMessage {
  return { ...result, content: [{ type: 'text', text }] };
}

// Match the canonical, already de-echoed shell receipt. In particular, an omitted
// cwd or timeout must still be present in the corresponding tool arguments.
function shell(call: ToolCall, message: AgentMessage) {
  const proof = receipt(call, message);
  if (!proof) return;
  const { d, text } = proof;
  const args = call.arguments;
  if (!large(d.output) || d.exitCode !== 0 || d.truncated !== false || d.signal !== null ||
      typeof d.command !== 'string' || !d.command || args.command !== d.command ||
      !keys(args, ['command','cwd','timeoutMs']) || d.cwd !== (args.cwd ?? '.') ||
      d.timeoutMs !== (args.timeoutMs ?? SHELL_TIMEOUT_MS) || !Number.isSafeInteger(d.startedAt) || !Number.isSafeInteger(d.durationMs) ||
      !keys(d, ['tool','callId','status','operationId','exitCode','signal','output','truncated',
        'durationMs','command','cwd','timeoutMs','startedAt'])) return;
  const { durationMs, startedAt, cwd, timeoutMs, output } = d;
  const metadata = { truncated: false, durationMs, ...(args.cwd === undefined && { cwd }),
    ...(args.timeoutMs === undefined && { timeoutMs }), startedAt };
  if (text !== JSON.stringify({ exitCode: 0, signal: null, output, ...metadata })) return;
  return { result: proof.message, output, metadata };
}

// Use a path only within this completed batch. The first full copy stays in
// the same tool result, even when a later session summary removes other turns.
function batch(call: ToolCall, message: AgentMessage) {
  const proof = receipt(call, message);
  if (!proof) return;
  const { d, text } = proof, paths = call.arguments.paths;
  if (!Array.isArray(paths) || paths.length < 2 || paths.length > 24 || !keys(call.arguments, ['paths']) ||
      !Array.isArray(d.items) || d.failed !== 0 || d.succeeded !== paths.length || d.items.length !== paths.length ||
      !keys(d, ['tool','callId','status','items','failed','succeeded','numericColumns'])) return;
  const sources = new Map<string, string>();
  const items: Fields[] = [];
  let changed = false;
  for (const [i, item] of d.items.entries()) {
    if (!item || item.ok !== true || typeof item.path !== 'string' || !item.path || item.path !== paths[i] ||
        typeof item.content !== 'string' || !keys(item, ['path','content','sha256','size','ok'])) return;
    const original = large(item.content) && sources.get(item.content);
    if (original) {
      const { path, sha256, size, ok } = item;
      items.push({ path, contentSameAsPath: original, sha256, size, ok });
      changed = true;
    } else {
      if (large(item.content)) sources.set(item.content, item.path);
      items.push(item);
    }
  }
  if (!changed || new Set(paths).size !== paths.length) return;
  const counts = { succeeded: d.succeeded, failed: d.failed,
    ...(d.numericColumns !== undefined && { numericColumns: d.numericColumns }) };
  if (JSON.stringify({ items: d.items, ...counts }) !== text ||
      d.items.some(x => Buffer.byteLength(x.content) !== x.size ||
        createHash('sha256').update(x.content).digest('hex') !== x.sha256)) return;
  const compact = JSON.stringify({ items, ...counts });
  if (Buffer.byteLength(compact) < Buffer.byteLength(text)) return replaceText(proof.message, compact);
}

// Avoid parsing or re-encoding a long transcript unless it can benefit.
// A candidate must still pass every pairing and receipt check below.
function hasCandidate(messages: AgentMessage[]) {
  let previous: string | undefined;
  for (const m of messages) {
    if (m.role === 'assistant') continue;
    if (m.role === 'toolResult' && m.isError === false) {
      const d = m.details as Fields | undefined;
      if (m.toolName === 'read_batch' && Array.isArray(d?.items) && d.items.length > 1 &&
          d.items.some(item => large(item?.content))) return true;
      if (m.toolName === 'run_shell' && large(d?.output)) {
        if (previous === d.output) return true;
        previous = d.output;
        continue;
      }
    }
    previous = undefined;
  }
  return false;
}

// OpenAI may shorten long IDs or normalize pipe-separated IDs during replay.
// An ambiguous reference anywhere in the request invalidates the projection.
function stableIds(messages: AgentMessage[], model: Model) {
  const calls = new Set<string>(), results = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      for (const c of m.content) {
        if (c.type !== 'toolCall') continue;
        if (typeof c.id !== 'string' || !c.id || calls.has(c.id) || c.id.includes('|') || (model.provider === 'openai' && c.id.length > 40)) return false;
        calls.add(c.id);
      }
    } else if (m.role === 'toolResult') {
      if (results.has(m.toolCallId)) return false;
      results.add(m.toolCallId);
    }
  }
  return true;
}

/** Only the provider request copy. Do not cache results, run tools, or change
 * the completion reviewer, approval ledger, progress checks or saved history. */
export function compactWorkOutputs(messages: AgentMessage[], model: Model): AgentMessage[] {
  if (model.api !== 'openai-completions' || !hasCandidate(messages) || !stableIds(messages, model)) return messages;
  let anchor: { id: string; output: string } | undefined;
  let out: AgentMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'assistant' || m.stopReason !== 'toolUse' || m.errorMessage ||
        m.model !== model.id || m.api !== model.api || m.provider !== model.provider) {
      anchor = undefined;
      continue;
    }
    const calls = m.content.filter(c => c.type === 'toolCall');
    const end = i + calls.length;
    if (!calls.length || end >= messages.length || messages[end + 1]?.role === 'toolResult') {
      anchor = undefined;
      continue;
    }
    if (calls.length === 1 && calls[0].name === 'read_batch') {
      const next = batch(calls[0], messages[end]);
      if (next) (out ??= messages.slice())[end] = next;
      anchor = undefined;
    } else if (calls.every(c => c.name === 'run_shell')) {
      const group = calls.map((c, j) => shell(c, messages[i+j+1]));
      if (group.includes(undefined)) { anchor = undefined; continue; }
      for (const [j, entry] of group.entries()) {
        if (!entry) break;
        if (anchor?.output === entry.output) {
          const text = JSON.stringify({ exitCode: 0, signal: null, outputSameAsToolCallId: anchor.id, ...entry.metadata });
          (out ??= messages.slice())[i+j+1] = replaceText(entry.result, text);
        } else anchor = { id: calls[j].id, output: entry.output };
      }
    } else anchor = undefined;
    i = end;
  }
  return out ?? messages;
}
