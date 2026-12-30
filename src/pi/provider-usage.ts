import type { Balance } from './subscription';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Usage } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { recordedUsage } from './session-metrics';

export type UsageSource = 'agent' | 'compression' | 'advisor' | 'delivery-review' | 'widget-review';
type Input = { interactive?:true; requestId: string; revision: number; operationId: string };
type Attempt = Input & {
  streamId: string;
  sequence: number;
  source: UsageSource;
  transportRetry: boolean;
  startedAt: number;
};

export type UsageEvent = Attempt &
  ({ phase: 'start' } | { phase: 'finish'; elapsedMs: number; httpStatus?: number; tokens?: number; balance?: Balance });

type Emit = (event: UsageEvent) => void;
const sourceContext = new AsyncLocalStorage<UsageSource | 'unrelated'>();

export function withUsageSource<T>(source: UsageSource | 'unrelated', call: () => T): T {
  return sourceContext.run(source, call);
}

// One provider invocation can make several transport attempts. SDK usage
// belongs only to the final attempt. The callback never receives a payload,
// response body, endpoint, model credential or the user's instructions.
export class ProviderAttempts {
  private readonly streamId = randomUUID();
  private sequence = 0;
  private active?: { key: Attempt; start: number; httpStatus?: number; balance?: Balance };

  constructor(
    private readonly input: Input,
    private readonly source: UsageSource,
    private readonly retry: boolean,
    private readonly emit: Emit,
  ) {}

  get interactive(){return this.source==='agent'&&!this.retry&&this.input.interactive===true;}

  start() {
    this.finish();
    const key: Attempt = {
      requestId:this.input.requestId,revision:this.input.revision,operationId:this.input.operationId,
      streamId: this.streamId,
      sequence: ++this.sequence,
      source: this.source,
      transportRetry: this.retry || this.sequence > 1,
      startedAt: Date.now(),
    };
    this.active = { key, start: performance.now() };
    this.emit({ ...key, phase: 'start' });
  }

  response(status: number, balance?: Balance) {
    if (this.active && balance) this.active.balance = balance;
    if (this.active) this.active.httpStatus = status;
    // Do not charge the adapter's backoff timer to a failed request.
    if (status < 200 || status >= 300) this.finish();
  }

  finish(usage?: Usage, receipt?: import('./context-counters').ReceiptTotals) {
    const attempt = this.active;
    if (!attempt) return;
    this.active = undefined;
    const tokens = receipt ? receipt.total : recordedUsage(usage)?.total;
    this.emit({
      ...attempt.key,
      phase: 'finish',
      elapsedMs: Math.max(0, Math.round(performance.now() - attempt.start)),
      httpStatus: attempt.httpStatus,
      ...(attempt.balance && { balance: attempt.balance }),
      tokens,
    });
  }
}

/** Worker-local bookkeeping. A retry notification alone is never a request. */
export class ProviderUsage {
  private input?: Input;
  private retry = false;
  private summaryRetry = false;
  private compacting = false;

  constructor(private readonly deliver: Emit) {}

  bind(input?: { mmxInteractive?:true; id: string; inputRevision?: number; inputOperation?: string }) {
    const next =
      input?.inputOperation && input.inputRevision
        ? { interactive: input.mmxInteractive, requestId: input.id, revision: input.inputRevision, operationId: input.inputOperation }
        : undefined;
    if (this.input?.operationId !== next?.operationId) this.retry = this.summaryRetry = false;
    this.input = next;
  }

  observe(event: AgentSessionEvent) {
    if (event.type === 'auto_retry_start') this.retry = true;
    if (event.type === 'auto_retry_end') this.retry = false;
    if (event.type === 'compaction_start') this.compacting = true;
    if (event.type === 'compaction_end') this.compacting = this.summaryRetry = false;
    if (event.type === 'summarization_retry_attempt_start' && event.source === 'compaction')
      this.summaryRetry = true;
    if (event.type === 'summarization_retry_finished') this.summaryRetry = false;
  }

  stream(explicit?: UsageSource) {
    const source = explicit ?? sourceContext.getStore() ?? (this.compacting ? 'compression' : 'agent');
    if (!this.input || source === 'unrelated') return;
    const retry = source === 'compression' ? this.summaryRetry : source === 'agent' && this.retry;
    if (source === 'compression') this.summaryRetry = false;
    if (source === 'agent') this.retry = false;
    return new ProviderAttempts(this.input, source, retry, (event) => {
      try {
        this.deliver(event);
      } catch {
        /* Accounting never retries or cancels a model call. */
      }
    });
  }
}
