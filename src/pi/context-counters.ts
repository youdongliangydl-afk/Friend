import type { Api } from '@earendil-works/pi-ai';
import type { ModelUsage } from './shared';

// Public totals and cache shares have independent evidence. Do not retain
// provider text, prices, or the raw event stream in the conversation.
export type ReceiptTotals = { total?:number; prompt?:number; output?:number };
export const requestCounters = new WeakMap<object,ReturnType<typeof contextCounters>>();

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function sum(a: unknown, b: unknown) {
  return count(a) && count(b) && count(a + b) ? a + b : undefined;
}

type Report = {
  input?: unknown;
  output?: unknown;
  total?: unknown;
  reads: unknown[];
  miss?: unknown;
  write?: unknown;
  fiveMinutes?: unknown;
  oneHour?: unknown;
};

function chatReport(value: unknown): Report {
  const usage = object(value);
  const details = object(usage.prompt_tokens_details);
  return {
    input: usage.prompt_tokens,
    output: usage.completion_tokens,
    total: usage.total_tokens,
    reads: [details.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens],
    miss: usage.prompt_cache_miss_tokens,
    write: details.cache_write_tokens,
  };
}

// Anthropic's input excludes cache reads and writes. The TTL breakdown, if
// supplied, describes the same writes and must never be added a second time.
function anthropicInput(report: Report, usage: ModelUsage) {
  const { input, reads, write, fiveMinutes, oneHour } = report;
  // Unlike Chat, input_tokens is only the uncached remainder. Pi defaults
  // missing counters to zero, but neither that nor a partial TTL breakdown
  // proves the full denominator. Keep explicit zero distinct from absence.
  if (input !== usage.input || reads[0] !== usage.cacheRead || write !== usage.cacheWrite) return false;
  if (fiveMinutes != null && oneHour != null) return sum(fiveMinutes, oneHour) === usage.cacheWrite;
  const partial = fiveMinutes ?? oneHour;
  return partial == null || (count(partial) && partial <= usage.cacheWrite);
}

/** Per request. Keep only counters, not provider payloads, model text or prices.
 * Pi normalizes missing fields to zero and picks one alias; neither proves
 * that the provider reported a cache hit (or an explicit zero) consistently. */
export function contextCounters(api: Api) {
  let report: Report | undefined;
  // Keep bounded per-field evidence from other terminal reports. Once a
  // counter conflicts it cannot become trustworthy by repeating the last frame.
  const prior: Report = { reads: [] };
  const conflict = Symbol('conflicting terminal counters');
  function agree(previous: unknown, value: unknown) {
    if (previous == null) return value;
    return value == null || previous === value ? previous : conflict;
  }
  function remember(other: Report) {
    for (const key of ['input', 'output', 'total', 'miss', 'write'] as const)
      prior[key] = agree(prior[key], other[key]);
    for (const read of other.reads) prior.reads[0] = agree(prior.reads[0], read);
  }
  function terminal(next: Report) {
    if (report) remember(report);
    report = next;
  }

  let lastOutput: number | undefined;
  let outputConflict = false;
  let stopped = false;
  let ended = false;

  function observe(data: unknown) {
    const event = object(data);
    if (api === 'openai-completions') {
      const choice = object(Array.isArray(event.choices) ? event.choices[0] : undefined);
      if (choice.finish_reason) ended = true;
      // Usage may be on the terminal choice, or in a following choices: [] chunk.
      // Ignore provisional snapshots seen before the finish reason.
      const usage = event.usage ?? choice.usage;
      if (ended && usage) {
        terminal(chatReport(usage));
        // Pi prefers the top-level usage. A simultaneous choice report may
        // contradict it but cannot supply missing tokens or a second sample.
        if (event.usage && choice.usage) remember(chatReport(choice.usage));
      }
    } else if (api === 'openai-responses') {
      if (event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
      const response = object(event.response);
      ended = event.type === 'response.completed' ? response.status === 'completed' :
        response.status === 'incomplete' && object(response.incomplete_details).reason === 'max_output_tokens';
      const usage = object(response.usage);
      const details = object(usage.input_tokens_details);
      terminal({ input: usage.input_tokens, output: usage.output_tokens, total: usage.total_tokens,
        reads: [details.cached_tokens], write: details.cache_write_tokens });
    } else if (api === 'anthropic-messages') {
      if (event.type === 'message_stop') {
        ended = stopped;
        return;
      }
      const start = event.type === 'message_start';
      if (!start && event.type !== 'message_delta') return;
      if (start) {
        if (ended && report) remember(report);
        report = { reads: [] };
        ended = stopped = false;
      }
      if (!report) return;
      if (stopped) remember(report);
      const usage = object(start ? object(event.message).usage : event.usage);
      report.input = usage.input_tokens ?? report.input;
      report.reads[0] = usage.cache_read_input_tokens ?? report.reads[0];
      report.write = usage.cache_creation_input_tokens ?? report.write;
      const ttl = object(usage.cache_creation);
      report.oneHour = ttl.ephemeral_1h_input_tokens ?? report.oneHour;
      report.fiveMinutes = ttl.ephemeral_5m_input_tokens ?? report.fiveMinutes;
      // message_start.output_tokens is provisional. Deltas are cumulative.
      // An earlier larger cumulative delta makes the terminal output ambiguous,
      // even when the smaller terminal value is repeated.
      if (!start && usage.output_tokens != null) {
        const n = usage.output_tokens;
        if (!count(n) || (lastOutput !== undefined && n < lastOutput)) outputConflict = true;
        else lastOutput = n;
      }
      if (!start && object(event.delta).stop_reason) {
        stopped = true;
        report.output = usage.output_tokens;
        report.total = usage.total_tokens;
      }
    } else if (api === 'google-generative-ai') {
      const candidate = object(Array.isArray(event.candidates) ? event.candidates[0] : undefined);
      if (candidate.finishReason) ended = true;
      if (!ended || !event.usageMetadata) return;
      const usage = object(event.usageMetadata);
      terminal({ input: usage.promptTokenCount, reads: [usage.cachedContentTokenCount],
        output: sum(usage.candidatesTokenCount, usage.thoughtsTokenCount ?? 0), total: usage.totalTokenCount });
    }
  }

  function check(usage: ModelUsage) {
    const prompt = usage.total - usage.output;
    const base = api === 'anthropic-messages' ? usage.input : prompt;
    if (!ended || !report || prompt <= 0 || (prior.input != null && prior.input !== base) ||
        (api === 'anthropic-messages' ? !anthropicInput(report, usage) : report.input !== prompt)) {
      return { complete: false, cacheReported: false };
    }
    // A conflicting output/total does not invalidate independent input evidence.
    // Conversely an ambiguous hit does not invalidate a verified prompt total.
    const reports = [report, prior];
    const complete = !outputConflict && report.output === usage.output && reports.every(({ output, total }) =>
      (output == null || output === usage.output) && (total == null || total === usage.total));
    const cacheReported = report.reads.some(value => value != null) && reports.every(({ reads, miss, write }) =>
      reads.every(value => value == null || value === usage.cacheRead) &&
      (write == null || write === usage.cacheWrite) &&
      (miss == null || miss === prompt - usage.cacheRead));
    return { complete, cacheReported };
  }

  function totals(): ReceiptTotals {
    if (!ended || !report || outputConflict) return {};
    const { input, output, reads, write, fiveMinutes, oneHour } = report;
    if (!count(input) || !count(output)) return {};
    let prompt = input;
    if (api === 'anthropic-messages') {
      // A breakdown is corroboration, not a substitute for an absent total.
      const read = reads[0];
      const combined = sum(sum(input,read),write);
      if (!count(combined) || !count(read) || !count(write) ||
          !anthropicInput(report, {input,output,cacheRead:read,cacheWrite:write,total:combined}) ||
          (prior.reads[0] != null && prior.reads[0] !== read) ||
          (prior.write != null && prior.write !== write) ||
          (fiveMinutes != null && !count(fiveMinutes)) || (oneHour != null && !count(oneHour))) return {};
      prompt = combined;
    }
    // Chat / Responses already include cached input. A malformed cache
    // subdivision cannot inflate an independently corroborated total.
    const total = sum(prompt,output);
    if (!total || (prior.input != null && prior.input !== input) ||
        (prior.output != null && prior.output !== output) ||
        (prior.total != null && prior.total !== total) ||
        (report.total != null && report.total !== total)) return {};
    return {total,prompt,output};
  }

  return { observe, check, totals };
}
