import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { ModelUsage, SessionMetrics } from './shared';

function tokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function recordedUsage(usage?: Usage): ModelUsage | undefined {
  if (!usage) return;
  const { input, output, cacheRead, cacheWrite } = usage;
  if (![input, output, cacheRead, cacheWrite].every(tokenCount)) return;
  // Pi's SessionStats sums these four non-overlapping fields. An all-zero usage
  // object is also Pi's default when the provider supplies no telemetry.
  const total = input + output + cacheRead + cacheWrite;
  if (!Number.isSafeInteger(total) || total <= 0) return;
  return { input, output, cacheRead, cacheWrite, total };
}

function decodeMs(message: AssistantMessage): number | undefined {
  const durationMs = message.durationMs;
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return;
  const firstOutputMs = (message as AssistantMessage & { forestFirstOutputMs?: number }).forestFirstOutputMs;
  const validFirst =
    firstOutputMs !== undefined &&
    Number.isFinite(firstOutputMs) &&
    firstOutputMs >= 0 &&
    firstOutputMs <= durationMs;
  const elapsed = validFirst ? durationMs - firstOutputMs : durationMs;
  return elapsed > 0 ? elapsed : undefined;
}

function latestResponse(message: AssistantMessage): NonNullable<SessionMetrics['latest']> {
  const usage = recordedUsage(message.usage);
  const completed = ['stop', 'length', 'toolUse'].includes(message.stopReason);
  const durationMs = message.durationMs;
  const firstOutputMs = (message as AssistantMessage & { forestFirstOutputMs?: number }).forestFirstOutputMs;
  const timed = completed && durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0;
  return {
    usage,
    durationMs: timed ? durationMs : undefined,
    firstOutputMs:
      timed &&
      firstOutputMs !== undefined &&
      Number.isFinite(firstOutputMs) &&
      firstOutputMs >= 0 &&
      firstOutputMs <= durationMs
        ? firstOutputMs
        : undefined,
  };
}

/** Same usage categories as Pi's getSessionStats(), including compacted and retried entries. */
export function sessionMetrics(
  entries: readonly SessionEntry[],
  branch: readonly SessionEntry[],
): SessionMetrics {
  let total: number | undefined;
  let inputTotal = 0;
  let cacheReadTotal = 0;
  let usageSumsSafe = true;
  for (const entry of entries) {
    const usage = recordedUsage(
      entry.type === 'usage' || entry.type === 'branch_summary' || entry.type === 'compaction'
        ? entry.usage
        : entry.type === 'message' &&
            (entry.message.role === 'assistant' || entry.message.role === 'toolResult')
          ? entry.message.usage
          : undefined,
    );
    if (usage) {
      total = (total ?? 0) + usage.total;
      const nextInput = inputTotal + usage.input + usage.cacheRead + usage.cacheWrite;
      const nextCacheRead = cacheReadTotal + usage.cacheRead;
      if (Number.isSafeInteger(nextInput) && Number.isSafeInteger(nextCacheRead)) {
        inputTotal = nextInput;
        cacheReadTotal = nextCacheRead;
      } else {
        usageSumsSafe = false;
      }
    }
  }
  let rounds = 0;
  let steps = 0;
  let internal = false;
  let outputTokens = 0;
  let decodeTotal = 0;
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') {
      const flags = (entry.message as { forestTrace?: { internal?: boolean; goal?: boolean } }).forestTrace;
      internal = flags?.internal === true && !flags.goal;
      if (!flags?.internal) rounds++;
      continue;
    }
    if (entry.message.role !== 'assistant' || internal) continue;
    if (!['stop', 'length', 'toolUse'].includes(entry.message.stopReason)) continue;
    steps++;
    const usage = recordedUsage(entry.message.usage);
    const elapsed = decodeMs(entry.message);
    if (usage && usage.output > 0 && elapsed !== undefined) {
      outputTokens += usage.output;
      decodeTotal += elapsed;
    }
  }
  const latest = branch.findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant');
  const metrics: SessionMetrics = {
    total: total !== undefined && Number.isSafeInteger(total) ? total : undefined,
    latest:
      latest?.type === 'message' && latest.message.role === 'assistant'
        ? latestResponse(latest.message)
        : undefined,
  };
  if (rounds > 0) metrics.rounds = rounds;
  if (steps > 0) metrics.steps = steps;
  if (usageSumsSafe && inputTotal > 0) {
    metrics.inputTotal = inputTotal;
    metrics.cacheReadTotal = cacheReadTotal;
    const percent = (cacheReadTotal * 100) / inputTotal;
    if (Number.isFinite(percent)) metrics.cacheHitPercent = Math.min(100, Math.max(0, percent));
  }
  if (outputTokens > 0 && decodeTotal > 0) {
    const rate = (outputTokens * 1000) / decodeTotal;
    if (Number.isFinite(rate) && rate > 0) metrics.tokensPerSecond = rate;
  }
  return metrics;
}
