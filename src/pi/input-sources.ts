import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession, AgentSessionEvent, SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type { ToWorker } from './wire';

type Send = Extract<ToWorker, { type: 'send' }>;
type AgentQueue = Pick<AgentSession['agent'], 'peekQueuedMessages'>;
type UserMessage = Extract<SessionMessageEntry['message'], { role: 'user' }>;
type Source = Pick<Send, 'mode' | 'text' | 'recall' | 'inputRevision' | 'inputOperation'> & {
  input?: Send;
  message?: UserMessage;
  cancelledBeforePrompt?: boolean;
};

function snapshot(entry: Pick<Send, 'mode' | 'text'>, input?: Send): Source {
  return {
    input, mode: entry.mode, text: entry.text, recall: input?.recall,
    inputRevision: input?.inputRevision, inputOperation: input?.inputOperation,
  };
}

// Pi 1.11 emits queue_update during enqueue, immediately before inserting the message
// object. Its public queue strings cannot distinguish duplicate texts or a follow-up
// already selected for delivery before compaction. Track the native queue head by
// reference without touching the message, queue text, or SDK methods.
export class InputSources {
  private readonly dispatch = new AsyncLocalStorage<{ source?: Source }>();
  private readonly delivered = new WeakMap<UserMessage, Source>();
  private readonly queue: Source[] = [];
  private selected?: Source;
  private prompt?: Source;

  constructor(private readonly pending: readonly Send[]) {}

  started(input: Send, aborting: boolean) {
    this.prompt = {
      ...snapshot(input, input),
      cancelledBeforePrompt: aborting && !input.internal && !input.taskOrigin,
    };
  }

  enqueue<T>(entry: Pick<Send, 'mode' | 'text'>, submit: () => T) {
    const input = this.pending.find(item => item === entry);
    return this.dispatch.run({ source: snapshot(entry, input) }, submit);
  }

  private rememberHead(visible: ReturnType<AgentQueue['peekQueuedMessages']>[number] | undefined) {
    if (!visible && !this.queue.length) return;
    if (visible?.role !== 'user' || !this.queue.length) throw Error('无法核对排队消息的来源');
    this.queue[0].message = visible;
  }

  // Both queues drain one at a time. At most one user message can be in transit
  // between the native dequeue and message_start. Before a new enqueue or clear:
  //   - a known head that disappeared was selected;
  //   - a newly inserted head is still unknown. If it overtook a follow-up, seeing
  //     that known follow-up again proves the new head was selected.
  private beforeChange(agent: AgentQueue) {
    const [first, second] = this.queue;
    const [visible] = agent.peekQueuedMessages();
    if (first && (!visible || (first.message && first.message !== visible) || second?.message === visible)) {
      if (this.selected) throw Error('Pi 已选取的排队消息数量与预期不符');
      this.selected = this.queue.shift();
    }
    this.rememberHead(visible);
  }

  observe(event: AgentSessionEvent, agent: AgentQueue) {
    if (event.type === 'queue_update') {
      const current = this.dispatch.getStore();
      if (!current?.source) return; // removal, clear or a previously observed enqueue
      const { source } = current;
      current.source = undefined;
      this.beforeChange(agent);
      const next = source.mode === 'steer' ? this.queue.findIndex(item => item.mode === 'followUp') : -1;
      this.queue.splice(next < 0 ? this.queue.length : next, 0, source);
    } else if (event.type === 'message_start' && event.message.role === 'user') {
      const source = this.prompt ?? this.selected ?? this.queue.shift();
      this.prompt = this.selected = undefined;
      if (!source || (source.message && source.message !== event.message))
        throw Error('无法核对 Pi 实际选取的输入');
      this.delivered.set(event.message, source);
      this.rememberHead(agent.peekQueuedMessages()[0]);
    }
  }

  clear(session: Pick<AgentSession, 'clearQueue'> & { agent: AgentQueue }) {
    this.beforeChange(session.agent);
    this.queue.length = 0;
    return session.clearQueue();
  }

  settled() {
    this.prompt = this.selected = undefined;
    this.queue.length = 0;
  }

  source(message: UserMessage) {
    const source = this.delivered.get(message);
    if (!source?.input || !this.pending.includes(source.input)) return;
    const { input } = source;
    // A queue edit may have changed or replaced the revision after Pi selected it.
    if (source.mode === input.mode && source.text === input.text && source.recall === input.recall &&
        source.inputRevision === input.inputRevision && source.inputOperation === input.inputOperation)
      return source;
  }

  forget(message: UserMessage) {
    this.delivered.delete(message);
  }
}
