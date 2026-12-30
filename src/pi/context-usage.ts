import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { recordedUsage } from './session-metrics';
import type { ContextBinding } from './context-binding';
import type { View } from './shared';

export const contextKeys = ['messages', 'tools', 'skills', 'system', 'memory', 'other'] as const;
export type ContextParts = Record<(typeof contextKeys)[number], number>;
export interface ContextStamp {
  /** Absent on pre-validation history. An empty object is a checked but unknown total. */
  receipt?: import('./context-counters').ReceiptTotals;
  /** No binding on legacy rows. Never infer it from a model name alone. */
  service?: string;
  limit: number;
  /** An explicit zero and an omitted counter normalize to the same SDK value. */
  cacheReported: boolean;
  /** The input and output counters were actually supplied by the adapter. */
  complete: boolean;
  /** Estimated token counts, apportioned to the two reported totals. */
  parts?: ContextParts;
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function readParts(value: ContextParts | undefined, tokens: number) {
  if (!value || !contextKeys.every(key => count(value[key]))) return;
  if (contextKeys.reduce((sum, key) => sum + value[key], 0) !== tokens) return;
  // Never forward arbitrary custom transcript properties to the renderer.
  return Object.fromEntries(contextKeys.map(key => [key, value[key]])) as ContextParts;
}

/** Selected branch only. Compression and auxiliary jobs do not consume the chat window. */
export function contextUsage(branch: readonly SessionEntry[], binding?: ContextBinding, cacheAfter?: string): View['contextUsage'] {
  // No profile/endpoint identity means no attribution, even for historical
  // positive hits. The independent all-session usage ledger is unaffected.
  if (!binding?.model || !binding.service) return;
  let background = false;
  let latest: { stamp: ContextStamp; tokens: number } | undefined;
  let window: NonNullable<View['contextUsage']>['window'];
  let read = 0, input = 0, samples = 0, missing = 0;
  // The outer ring describes the full context, including the copied prefix.
  // The inner rate belongs to requests made here. Do not guess if the anchor is lost.
  let inherited = !!cacheAfter;
  for (const entry of branch) {
    const ownRequest = !inherited;
    if (entry.id === cacheAfter) inherited = false;
    // A pre-compaction response no longer describes the active window.
    if (entry.type === 'compaction' || entry.type === 'context_edit') latest = undefined;
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') {
      // Match the turn scope in sessionMetrics. Automatic goal continuations
      // are main turns, unlike internal coordination and recovery reviews.
      const trace = (entry.message as { forestTrace?: { internal?: boolean; goal?: boolean } }).forestTrace;
      background = trace?.internal === true && trace.goal !== true;
    }
    if (background || entry.message.role !== 'assistant') continue;
    const message = entry.message as AssistantMessage & { forestContext?: ContextStamp; forestChildReport?: boolean };
    if (message.forestChildReport || !['stop', 'toolUse', 'length'].includes(message.stopReason)) continue;
    // A later main response supersedes the window even when the model has
    // since changed back. Its cache sample belongs only to its own service.
    latest = undefined;
    const stamp = message.forestContext;
    if (message.model !== binding.model || stamp?.service !== binding.service) continue;
    const usage = recordedUsage(message.usage);
    if (!usage || usage.total === usage.output) {
      if (ownRequest) missing++;
      continue;
    }
    if (ownRequest) {
      if (stamp.cacheReported === true) {
        read += usage.cacheRead;
        input += usage.total - usage.output;
        samples++;
      } else missing++;
    }
    // Responses and Google normalize an omitted total to zero. An explicit
    // conflicting total invalidates the window, not a separately verified hit.
    const total = message.usage.totalTokens;
    if (stamp.complete === true && (total === undefined || total === 0 || total === usage.total) &&
        count(stamp.limit) && stamp.limit > 0 && stamp.limit === binding.limit) {
      latest = { stamp, tokens: usage.total };
    }
  }
  if (latest) {
    const { stamp, tokens } = latest;
    const parts = readParts(stamp.parts, tokens);
    window = { tokens, limit: stamp.limit, ...(parts && { parts }) };
  }
  const cache = samples && count(read) && count(input) ? { read, input, samples, missing } : undefined;
  if (window || cache) return { ...(window && { window }), ...(cache && { cache }) };
}
