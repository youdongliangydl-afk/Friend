import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { recordedUsage } from './session-metrics';
import type { ContextBinding } from './context-binding';
import type { View } from './shared';

export const contextKeys = ['messages', 'tools', 'skills', 'system', 'memory', 'other'] as const;
export type ContextParts = Record<(typeof contextKeys)[number], number>;
export interface ContextStamp {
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
export function contextUsage(branch: readonly SessionEntry[], binding?: ContextBinding): View['contextUsage'] {
  let latest: { stamp: ContextStamp; tokens: number } | undefined;
  let window: NonNullable<View['contextUsage']>['window'];
  let read = 0, input = 0, samples = 0, missing = 0;
  for (const entry of branch) {
    // A pre-compaction response no longer describes the active window.
    if (entry.type === 'compaction' || entry.type === 'context_edit') latest = undefined;
    if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
    const message = entry.message as AssistantMessage & { forestContext?: ContextStamp };
    if (!['stop', 'toolUse', 'length'].includes(message.stopReason)) continue;
    latest = undefined;
    const stamp = message.forestContext;
    const usage = recordedUsage(message.usage);
    if (!usage || usage.total === usage.output) {
      missing++;
      continue;
    }
    // Legacy rows can prove positive cache reads but cannot distinguish zero from unknown.
    if (stamp ? stamp.cacheReported === true : usage.cacheRead > 0) {
      read += usage.cacheRead;
      input += usage.total - usage.output;
      samples++;
    } else missing++;
    if (stamp?.complete === true && binding && message.model === binding.model &&
        stamp.service && stamp.service === binding.service && stamp.limit === binding.limit) {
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
