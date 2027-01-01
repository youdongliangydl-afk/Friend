import type { MessagePort } from 'node:worker_threads';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { containsModelCredential } from './companion-work-artifact';
import { contextCounters, requestCounters, type ReceiptTotals } from './context-counters';
import { connectModelRuntime } from './engine-session';
import type { OpenAIConfig } from './model-config';
import { ProviderUsage, type UsageEvent } from './provider-usage';
import { recordedUsage } from './session-metrics';
import type { VoiceIntent, VoiceInterpretation } from './voice-intent';
import { voiceRequest } from './voice-model-tools';

export type VoiceInput = Omit<VoiceInterpretation, 'callId'|'ownerId'|'signal'>;
type Request = { input:VoiceInput; config:OpenAIConfig; requestId:string; timeout:number };
export type VoiceModelReceipt = {
  requestId:string;
  model:string;
  elapsedMs:number;
  stopReason:AssistantMessage['stopReason'];
  tokens:ReceiptTotals;
  calls:number;
  tool?:string;
  cacheRead?:number;
  cacheWrite?:number;
};
export type VoiceModelEvent =
  | { type:'authorize'|'error' }
  | ({ type:'usage' } & Pick<Extract<UsageEvent,{phase:'finish'}>,'httpStatus'|'tokens'|'balance'>)
  | { type:'result'; intent?:VoiceIntent; receipt:VoiceModelReceipt };

export async function runVoiceModel(port: MessagePort, { input, config, requestId, timeout }: Request) {
  const started = performance.now();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
  const send = (event:VoiceModelEvent) => port.postMessage(event);
  const request = voiceRequest(input);
  if (!request || containsModelCredential(JSON.stringify(request.context.messages), config)) {
    send({type:'error'});
    return;
  }
  const usage = new ProviderUsage(event => {
    if (event.phase === 'finish') send({type:'usage', httpStatus:event.httpStatus, tokens:event.tokens, balance:event.balance});
  });
  usage.bind({ ...(config.mmx && {mmxInteractive:true as const}), id:requestId, inputRevision:1, inputOperation:requestId });
  // Recheck the account, model route and active grants immediately before the
  // SDK dispatches. A second transport attempt needs a fresh utterance.
  const authorize = () => async () => {
    const ready = new Promise(resolve => port.once('message', resolve));
    send({type:'authorize'});
    if (await ready !== 'authorized') throw Error('模型不可用');
    port.once('message', () => controller.abort());
    signal.throwIfAborted();
  };
  const {modelRuntime, model, thinkingLevel} = await connectModelRuntime(
    config, undefined, usage, 'agent', undefined, authorize, (_context, options) => {
      if (options) requestCounters.set(options, counters);
      return options;
    });
  const counters = contextCounters(model.api);
  try {
    signal.throwIfAborted();
    const reply = await modelRuntime.completeSimple(model, request.context, {
      signal, timeoutMs:timeout, maxRetries:0, transport:'sse', cacheRetention:'none', disableContinuation:true,
      maxTokens:Math.min(model.maxTokens, thinkingLevel && thinkingLevel !== 'off' ? 2048 : 768),
      reasoning:thinkingLevel === 'off' ? undefined : thinkingLevel,
      onProviderStreamEvent:counters.observe,
    });
    signal.throwIfAborted();
    const calls = reply.content.filter(p => p.type === 'toolCall');
    const intent = reply.model === model.id && reply.provider === model.provider && reply.api === model.api &&
       !containsModelCredential(JSON.stringify(calls), config) ? request.read(reply) : undefined;
    const receipt:VoiceModelReceipt = {
      requestId, model:model.id, elapsedMs:Math.round(performance.now() - started),
      stopReason:reply.stopReason, tokens:counters.totals(), calls:calls.length,
      ...(intent && {tool:calls[0].name}),
    };
    const stats = recordedUsage(reply.usage);
    if (stats && counters.check(stats).cacheReported) {
      receipt.cacheRead = stats.cacheRead;
      receipt.cacheWrite = stats.cacheWrite;
    }
    send({type:'result', intent, receipt});
  } finally { await modelRuntime.dispose(); }
}
