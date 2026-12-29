import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { ModelUsage, SessionMetrics } from './shared';
import type { ContextStamp } from './context-usage';

function stampOf(message: AssistantMessage): ContextStamp | undefined {
  return (message as AssistantMessage & { forestContext?: ContextStamp }).forestContext;
}

function usableTotal(stamp: ContextStamp) {
  const receipt=stamp.receipt;
  if (!receipt || !tokenCount(receipt.total) || !receipt.total || !tokenCount(receipt.prompt) ||
      !tokenCount(receipt.output) || receipt.prompt+receipt.output!==receipt.total) return;
  return receipt;
}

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
  const stamp = stampOf(message);
  const normalized = recordedUsage(message.usage);
  const usage = stamp && (!stamp.cacheReported || !stamp.complete ||
    (stamp.receipt !== undefined && usableTotal(stamp)?.total !== normalized?.total)) ? undefined : normalized;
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
  let uncachedTotal = 0;
  let cacheWriteTotal = 0;
  let outputTotal = 0;
  let missingTotals = 0, missingCache = 0, combinedInput = 0;
  let usageSumsSafe = true, splitKnown = true;
  for (const entry of entries) {
    const assistant=entry.type==='message' && entry.message.role==='assistant' ? entry.message : undefined;
    const stamp=assistant && stampOf(assistant);
    const usage = recordedUsage(
      entry.type === 'usage' || entry.type === 'branch_summary' || entry.type === 'compaction'
        ? entry.usage
        : entry.type === 'message' &&
            (entry.message.role === 'assistant' || entry.message.role === 'toolResult')
          ? entry.message.usage
          : undefined,
    );
    // Non-chat records and historical rows without a stamp keep their original
    // accounting semantics. New receipts never fall back to SDK zero defaults.
    const checked = stamp?.receipt !== undefined;
    const receipt = checked ? usableTotal(stamp) : undefined;
    const amount = checked ? receipt?.total : usage?.total;
    const hasCache = usage && (!stamp || stamp.cacheReported === true) &&
      (!receipt || usage.total-usage.output===receipt.prompt);
    if (amount !== undefined) {
      total = (total ?? 0) + amount;
      combinedInput += receipt?.prompt ?? (usage!.total - usage!.output);
      outputTotal += receipt?.output ?? usage!.output;
      if (usage && hasCache && usage.total === amount) {
        uncachedTotal += usage.input;
        cacheWriteTotal += usage.cacheWrite;
      } else splitKnown = false;
    } else if (checked) missingTotals++;
    if (usage && hasCache) {
      const nextInput = inputTotal + usage.input + usage.cacheRead + usage.cacheWrite;
      const nextCacheRead = cacheReadTotal + usage.cacheRead;
      if (Number.isSafeInteger(nextInput) && Number.isSafeInteger(nextCacheRead)) {
        inputTotal = nextInput;
        cacheReadTotal = nextCacheRead;
      } else usageSumsSafe = false;
      if (amount === undefined) splitKnown = false;
    } else if (stamp) missingCache++;
  }
  let rounds = 0;
  let steps = 0;
  let internal = false;
  let turnStart: number | undefined;
  let turnMs: number | undefined;
  let modelMs = 0;
  let toolMs: number | undefined;
  let firstOutputSum = 0;
  let firstOutputCount = 0;
  let outputTokens = 0;
  let decodeTotal = 0;
  for (const entry of branch) {
    if (entry.type !== 'message') continue;
    if (entry.message.role === 'user') {
      const flags = (entry.message as { forestTrace?: { internal?: boolean; goal?: boolean } }).forestTrace;
      internal = flags?.internal === true && !flags.goal;
      if (!flags?.internal) rounds++;
      if (!internal) {
        // Goal continuations start their own timing window. A manual resume may
        // follow a long pause, which is not model or tool work.
        turnStart = entry.message.timestamp;
        turnMs = undefined;
      }
      continue;
    }
    if (internal) continue;
    if (entry.message.role === 'toolResult') {
      // Native Pi duration includes child calls. Never add nested records again.
      const ms = entry.message.durationMs;
      if (ms !== undefined && Number.isFinite(ms) && ms >= 0) toolMs = (toolMs ?? 0) + ms;
    }
    if (entry.message.role !== 'assistant') continue;
    turnMs = undefined;
    if (!['stop', 'length', 'toolUse'].includes(entry.message.stopReason)) continue;
    steps++;
    const { usage, durationMs, firstOutputMs } = latestResponse(entry.message);
    if (durationMs !== undefined) {
      modelMs += durationMs;
      if (turnStart !== undefined && entry.message.stopReason !== 'toolUse' &&
          entry.message.timestamp >= turnStart && Number.isFinite(entry.message.timestamp - turnStart))
        turnMs = entry.message.timestamp - turnStart + durationMs;
    }
    if (firstOutputMs !== undefined) {
      firstOutputSum += firstOutputMs;
      firstOutputCount++;
    }
    const elapsed = decodeMs(entry.message);
    const stamp = stampOf(entry.message);
    const output = stamp?.receipt !== undefined ? usableTotal(stamp)?.output : usage?.output;
    if (output !== undefined && output > 0 && elapsed !== undefined) {
      outputTokens += output;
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
  if (metrics.total !== undefined) {
    if (splitKnown) {
      metrics.uncachedTotal = uncachedTotal;
      metrics.cacheWriteTotal = cacheWriteTotal;
    } else metrics.combinedInput = combinedInput;
    metrics.outputTotal = outputTotal;
  }
  if (missingTotals) metrics.missingTotals = missingTotals;
  if (missingCache) metrics.missingCache = missingCache;
  if (modelMs > 0 && Number.isFinite(modelMs)) metrics.modelMs = modelMs;
  if (toolMs !== undefined && Number.isFinite(toolMs)) metrics.toolMs = toolMs;
  if (turnMs !== undefined && Number.isFinite(turnMs)) metrics.turnMs = turnMs;
  if (firstOutputCount > 0 && Number.isFinite(firstOutputSum))
    metrics.firstOutputAverageMs = firstOutputSum / firstOutputCount;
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
