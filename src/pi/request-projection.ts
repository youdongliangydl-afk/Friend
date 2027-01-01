import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentSession, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { BeforeStream } from './engine-session';

type Projection = { messages: AgentMessage[]; beforeStream?: BeforeStream };
const pass: BeforeStream = (_, options) => options;

function invalid(): never {
  throw Error('本次模型请求的上下文已变化，请重试。');
}

/**
 * Pi catches extension exceptions and otherwise keeps the original conversation.
 * Pair each projection with its provider dispatch so a failed or missing projection
 * cannot send that conversation. The signal belongs to one agent run. Each tool
 * round consumes a separate projection before the next round can prepare one.
 */
export function requestProjection(session: () => AgentSession, project: (messages: AgentMessage[]) => Projection) {
  const pending = new WeakMap<AbortSignal, BeforeStream>();
  const extension: ExtensionFactory = pi => {
    pi.on('context_with_system', ({ messages }, { signal }) => {
      if (!signal) return { messages: [] };
      try {
        signal.throwIfAborted();
        if (pending.has(signal)) invalid();
        const result = project(messages);
        pending.set(signal, result.beforeStream ?? pass);
        return { messages: result.messages };
      } catch (error) {
        pending.set(signal, () => { throw error; });
        return { messages: [] };
      }
    });
  };
  const beforeStream: BeforeStream = (context, options, onReply) => {
    const current = session();
    // Pi gives native compaction its own routing id. Titles and reviews call
    // ModelRuntime independently and never consume a conversation projection.
    if (options?.sessionId !== current.sessionId) return options;
    const signal = options.signal;
    if (!signal || signal !== current.agent.signal) invalid();
    signal.throwIfAborted();
    const dispatch = pending.get(signal);
    pending.delete(signal);
    if (!dispatch) invalid();
    return dispatch(context, options, onReply);
  };
  return { extension, beforeStream };
}
