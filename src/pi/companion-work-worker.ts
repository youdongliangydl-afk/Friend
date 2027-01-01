import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { MessagePort } from 'node:worker_threads';
import {
  InMemoryCredentialStore,
  lazyStream,
  normalizeContext,
  type AssistantMessage,
  type AssistantMessageEvent,
} from '@earendil-works/pi-ai';
import {
  createAgentSession, ModelRuntime, SessionManager, SettingsManager, type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { contextCounters } from './context-counters';
import { readTranscript } from './engine-history';
import { loadInlineExtensions } from './inline-extensions';
import { nativeModel, streamConfiguredModel, type OpenAIConfig } from './model-config';
import { recordedUsage } from './session-metrics';
import {
  containsModelCredential, regularText, transcriptLimit, transcriptReference, type PrivateTranscript,
} from './companion-work-artifact';

export interface CompanionWorkerInput {
  directory: string;
  config: OpenAIConfig;
  task: string;
  prompt: string;
  system: string;
  timeout: number;
  maxTokens?: number;
  verifiedUsage?: true;
  previous?: PrivateTranscript;
  transport: MessagePort;
}
export type CompanionWorkerResult = {
  type: 'done';
  transcript: PrivateTranscript;
  text: string;
  usage?: number;
} | {
  type: 'error';
  usage?: number;
};
export type CompanionFetchRequest = { url: string; headers: [string, string][]; body: string };
export type CompanionFetchReply = {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ReadableStream<Uint8Array> | null;
};

function fetchThroughHost(port: MessagePort, input: Parameters<typeof fetch>[0], init?: RequestInit) {
  const request = new Request(input, init);
  if (request.method !== 'POST') throw new Error('Work 模型请求方法无效');
  return request.text().then((body) => new Promise<Response>((resolve, reject) => {
    const signal = request.signal;
    const abort = () => {
      port.off('message', receive);
      reject(new Error('Work 模型请求已停止'));
    };
    const receive = (response: CompanionFetchReply | undefined) => {
      signal.removeEventListener('abort', abort);
      if (!response) reject(new Error('Work 模型请求未完成'));
      else resolve(new Response(response.body, response));
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    port.once('message', receive);
    // Only main can actually perform a provider request. The signal is handled in
    // both processes, including while the transferred body is being consumed.
    port.postMessage({ url: request.url, headers: [...request.headers], body } satisfies CompanionFetchRequest);
  }));
}

function openWork(input: CompanionWorkerInput) {
  const { directory, previous } = input;
  if (previous) {
    const identity = transcriptReference(previous);
    const file = join(directory, identity.file);
    regularText(file, transcriptLimit);
    const { entries } = readTranscript(file, directory, directory, identity.id);
    if (!entries.some((entry) => entry.id === identity.leaf &&
      entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'stop'))
      throw new Error('原成果的会话位置无效');
    const manager = SessionManager.open(file, directory, directory);
    if (manager.getLeafId() !== identity.leaf) manager.branch(identity.leaf);
    return manager;
  }
  const manager = SessionManager.create(directory, directory);
  const file = manager.getSessionFile();
  if (!file) throw new Error('无法创建私有 Work 会话');
  writeFileSync(file, JSON.stringify(manager.getHeader()) + '\n', { flag: 'wx', mode: 0o600 });
  return SessionManager.open(file, directory, directory);
}

async function isolatedResources(input: CompanionWorkerInput): Promise<ResourceLoader> {
  const extensions = await loadInlineExtensions([], input.directory);
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => input.system,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  };
}

function privateReply(message: AssistantMessage, config: OpenAIConfig): AssistantMessage {
  const text = message.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n').trim();
  const success = message.stopReason === 'stop' && text && text.length <= 60_000 &&
    !message.content.some((block) => block.type === 'toolCall') &&
    !containsModelCredential(text, config);
  // Only the final validated text reaches the SDK transcript. Provider errors
  // and stream metadata can include connection details or supplied credentials.
  return {
    role: 'assistant',
    model: message.model,
    api: message.api,
    provider: message.provider,
    timestamp: message.timestamp,
    usage: message.usage,
    stopReason: success ? 'stop' : message.stopReason === 'aborted' ? 'aborted' : 'error',
    content: success ? [{ type: 'text', text }] : [],
    ...(success ? {} : { errorMessage: 'Work 模型未返回可核验的成果' }),
  };
}

export async function runCompanionWorker(parent: MessagePort, input: CompanionWorkerInput) {
  let usage: number | undefined;
  let runtime: ModelRuntime | undefined;
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  let result: CompanionWorkerResult = { type: 'error' };
  try {
    const { config, directory } = input;
    const { model, thinkingLevel } = nativeModel(config);
    runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    runtime.registerProvider(model.provider, {
      api: model.api,
      baseUrl: model.baseUrl,
      models: [model],
      streamSimple: (selected, context, options) => lazyStream(selected, async () => {
        // The fresh prompt already includes the approved prior artifact where
        // applicable. Do not replay historical source payloads back to a model.
        const latest = context.messages.findLast((message) => message.role === 'user');
        if (!latest) throw new Error('缺少本次 Work 请求');
        const requestContext = normalizeContext({
          systemPrompt: input.system,
          messages: [{ role: 'user', content: input.prompt, timestamp: latest.timestamp }],
        });
        const inputBound = Buffer.byteLength(JSON.stringify([input.system, input.prompt])) + 256;
        const maxTokens = Math.min(model.maxTokens, (input.maxTokens ?? model.contextWindow) - inputBound);
        if (maxTokens < 16) throw new Error('Work 输入已超过模型用量上限');
        const counters = input.verifiedUsage ? contextCounters(selected.api) : undefined;
        // The host owns the proxy dispatcher. Only relay whether the route is direct.
        const reply = await streamConfiguredModel(selected, requestContext, {
          ...options,
          maxTokens,
          maxRetries: 0,
          timeoutMs: input.timeout,
          transport: 'sse',
          cacheRetention: 'none',
          disableContinuation: true,
          fetch: (request, init) => fetchThroughHost(input.transport, request, init),
          ...(counters && { onProviderStreamEvent: counters.observe }),
        }, undefined, config.modelProxy ? { handledByHost: true } : undefined);
        const message = privateReply(await reply.result(), config);
        usage = counters ? counters.totals().total : recordedUsage(message.usage)?.total;
        return (async function* (): AsyncGenerator<AssistantMessageEvent> {
          if (message.stopReason === 'stop') {
            yield { type: 'start', partial: message };
            yield { type: 'done', reason: 'stop', message };
          } else {
            yield { type: 'error', reason: message.stopReason === 'aborted' ? 'aborted' : 'error', error: message };
          }
        })();
      }, undefined, options?.signal),
    });
    await runtime.setRuntimeApiKey(model.provider, config.apiKey);
    if (!runtime.hasConfiguredAuth(model.provider)) throw new Error('未能绑定私有 Work 模型连接');
    const manager = openWork(input);
    const connected = await createAgentSession({
      cwd: directory,
      agentDir: directory,
      resourceLoader: await isolatedResources(input),
      sessionManager: manager,
      modelRuntime: runtime,
      model,
      thinkingLevel,
      noTools: 'all',
      tools: [],
      settingsManager: SettingsManager.inMemory({
        httpIdleTimeoutMs: input.timeout,
        cacheWarming: 'off',
        transport: 'sse',
        compaction: { enabled: false },
        retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      }, { projectTrusted: false }),
    });
    session = connected.session;
    if (connected.modelFallbackMessage ||
      session.model?.id !== model.id || session.model?.provider !== model.provider ||
      session.model?.api !== model.api || session.model?.baseUrl !== model.baseUrl ||
      session.getActiveToolNames().length || session.getAllTools().length)
      throw new Error('私有 Work 执行范围不匹配');
    // Keep the actual user objective and model result in Pi history. The approved
    // raw material is scoped to this dispatch and need not be retained with them.
    await session.prompt(input.task, { expandPromptTemplates: false });
    const leaf = manager.getLeafEntry();
    const file = manager.getSessionFile();
    if (!file || leaf?.type !== 'message' || leaf.message.role !== 'assistant' || leaf.message.stopReason !== 'stop')
      throw new Error('Work 成果未写入会话');
    result = {
      type: 'done',
      transcript: transcriptReference({ file: basename(file), id: manager.getSessionId(), leaf: leaf.id }),
      text: leaf.message.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n'),
      usage,
    };
  } catch {
    result = { type: 'error', usage };
  } finally {
    try {
      session?.dispose();
      await runtime?.dispose();
    } finally {
      input.transport.close();
      parent.postMessage(result);
    }
  }
}
