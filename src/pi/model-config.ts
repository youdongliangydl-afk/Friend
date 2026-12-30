import { createHash } from 'node:crypto';
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  ModelThinkingLevel,
  SimpleStreamOptions,
  ThinkingLevelMap,
  TranscriptContext,
} from '@earendil-works/pi-ai';
import { defaultContextWindow, defaultMaxOutputTokens } from './shared';
import type { ModelApi, ModelOptions, ThinkingMode } from './shared';
import { modelApi, nativeBaseUrl } from './model-endpoint';
import { validReasoningEffort } from './session-thinking';
import { planRequest } from './plan-request';
import { requestCounters } from './context-counters';
import { chatPlanBalance } from './subscription';
import { quotaResetAt } from './quota-signal';
import { withModelProxy } from './model-proxy';

export { modelApi, nativeBaseUrl };

// Retain the existing config name for session, worker and environment callers.
export interface OpenAIConfig extends ModelOptions {
  baseUrl: string;
  model: string;
  modelProfileId?: string;
  mmx?: import('./mmx-cli').MmxBinding;
  apiKey: string;
  provider?: string;
  /** Desktop model-request proxy URL; loopback hosts are always direct. */
  modelProxy?: string;
}

export const modelApis = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
] as const;
const thinkingModes = [
  'default',
  'thinking-enabled',
  'thinking-disabled',
  'enable-thinking',
  'disable-thinking',
  'reasoning-effort',
] as const;
const nativeLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const defaultProvider = 'openai-compatible';

const forbiddenHeaderNames = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'transfer-encoding',
  'upgrade',
]);

export function validateRequestHeaders(value: unknown): asserts value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('自定义请求头无效');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) throw new Error('自定义请求头最多 32 条');
  for (const [name, headerValue] of entries) {
    if (
      name.length > 128 ||
      !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) ||
      forbiddenHeaderNames.has(name.toLowerCase())
    ) {
      throw new Error(`自定义请求头名称无效：${name.slice(0, 40)}`);
    }
    if (typeof headerValue !== 'string' || headerValue.length > 4096 || /[\r\n\0]/.test(headerValue)) {
      throw new Error(`自定义请求头值无效：${name.slice(0, 40)}`);
    }
  }
}

export function thinkingMode(config: ModelOptions): ThinkingMode {
  return (
    config.thinkingMode ??
    (config.disableThinking ? 'thinking-disabled' : config.reasoningEffort ? 'reasoning-effort' : 'default')
  );
}

function outputField(value?: string): ModelOptions['outputTokenField'] {
  if (!value || value === 'max_tokens') return 'max_tokens';
  if (value === 'max_completion_tokens') return value;
  throw new Error('Invalid model output token parameter.');
}

export function configFromEnv(env = process.env): OpenAIConfig | undefined {
  // Treat an older connection as a unit. Do not send an old API key to a new URL.
  if (env.FRIEND_BASE_URL === undefined && env.FRIEND_MODEL === undefined && env.FRIEND_API_KEY === undefined) {
    env = Object.fromEntries(Object.entries(env)
      .filter(([name]) => name.startsWith('FOREST_'))
      .map(([name, value]) => ['FRIEND_' + name.slice(7), value]));
  }
  const baseUrl = env.FRIEND_BASE_URL?.trim();
  const model = env.FRIEND_MODEL?.trim();
  const apiKey = env.FRIEND_API_KEY?.trim();
  if (!baseUrl && !model && !apiKey) return undefined;
  if (!baseUrl || !model || !apiKey) throw new Error('Incomplete model connection settings.');
  const contextWindow = env.FRIEND_CONTEXT_WINDOW?.trim();
  const maxOutputTokens = env.FRIEND_MAX_OUTPUT_TOKENS?.trim();
  const timeoutMs = env.FRIEND_TIMEOUT_MS?.trim();
  const outputTokenField = env.FRIEND_OUTPUT_TOKEN_FIELD?.trim();
  return {
    baseUrl,
    model,
    apiKey,
    ...(env.FRIEND_PROVIDER?.trim() && { provider: env.FRIEND_PROVIDER.trim() }),
    ...(env.FRIEND_API?.trim() && { api: env.FRIEND_API.trim() as ModelApi }),
    ...(env.FRIEND_THINKING_MODE?.trim() && {
      thinkingMode: env.FRIEND_THINKING_MODE.trim() as ThinkingMode,
    }),
    ...(env.FRIEND_REASONING_EFFORT?.trim() && { reasoningEffort: env.FRIEND_REASONING_EFFORT.trim() }),
    ...(env.FRIEND_SUPPORTS_IMAGES !== undefined && { supportsImages: env.FRIEND_SUPPORTS_IMAGES === '1' }),
    disableThinking: env.FRIEND_DISABLE_THINKING === '1',
    contextWindow: contextWindow ? Number(contextWindow) : undefined,
    maxOutputTokens: maxOutputTokens ? Number(maxOutputTokens) : undefined,
    timeoutMs: timeoutMs ? Number(timeoutMs) : undefined,
    outputTokenField: outputTokenField ? outputField(outputTokenField) : undefined,
  };
}

/** Validate the token limits and explicitly selected request parameters for both paths. */
export function validateModelConfig(config: OpenAIConfig) {
  const {
    contextWindow = defaultContextWindow,
    maxOutputTokens = defaultMaxOutputTokens,
    timeoutMs = 90_000,
  } = config;
  const api = modelApi(config);
  const mode = thinkingMode(config);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(contextWindow) ||
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    contextWindow <= maxOutputTokens ||
    (config.disableThinking !== undefined && typeof config.disableThinking !== 'boolean') ||
    (config.supportsImages !== undefined && typeof config.supportsImages !== 'boolean') ||
    (config.api !== undefined && !modelApis.includes(config.api)) ||
    (config.thinkingMode !== undefined && !thinkingModes.includes(config.thinkingMode)) ||
    !modelApis.includes(api) ||
    !thinkingModes.includes(mode) ||
    (config.headers !== undefined && validateRequestHeaders(config.headers)) ||
    typeof config.model !== 'string' ||
    !config.model.trim() ||
    typeof config.apiKey !== 'string' ||
    !config.apiKey.trim() ||
    /[\r\n]/.test(config.apiKey)
  )
    throw new Error('模型配置无效');
  if (
    config.outputTokenField !== undefined &&
    !['max_tokens', 'max_completion_tokens'].includes(config.outputTokenField)
  )
    throw new Error('模型输出参数无效');
  if (api !== 'openai-completions' && mode !== 'default' && mode !== 'reasoning-effort') {
    throw new Error('所选接口不支持此思考参数，请选择供应商默认或推理档位');
  }
  if (mode === 'reasoning-effort') {
    const effort = config.reasoningEffort;
    if (typeof effort !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,31}$/.test(effort)) {
      throw new Error('请输入有效的推理档位');
    }
    if (
      (api === 'anthropic-messages' || api === 'google-generative-ai') &&
      !validReasoningEffort(api, effort)
    ) {
      throw new Error(
        api === 'anthropic-messages'
          ? 'Anthropic Messages 推理档位需为 none、low、medium、high、xhigh 或 max'
          : 'Google Generative AI 推理档位需为 none、low、medium 或 high',
      );
    }
    const levels = config.reasoningEffortLevels;
    if (levels !== undefined) {
      if (
        !Array.isArray(levels) ||
        levels.length === 0 ||
        !Array.from(levels).every((level) => validReasoningEffort(api, level)) ||
        new Set(levels).size !== levels.length
      ) {
        throw new Error('请指定至少一个有效且不重复的可用推理档位');
      }
      if (!levels.includes(effort)) throw new Error('默认推理档位必须属于可用推理档位');
    }
  } else if (config.reasoningEffort !== undefined || config.reasoningEffortLevels !== undefined) {
    throw new Error('请先选择推理档位模式');
  }
  nativeBaseUrl(config);
}

/** Configure the same native Pi model for a test request and a real session. */
export function nativeModel(config: OpenAIConfig): {
  model: Model<ModelApi>;
  thinkingLevel: ModelThinkingLevel;
} {
  validateModelConfig(config);
  const api = modelApi(config);
  const mode = thinkingMode(config);
  const baseUrl = nativeBaseUrl(config);
  const effort = mode === 'reasoning-effort' ? config.reasoningEffort : undefined;
  const enabled = mode === 'thinking-enabled' || mode === 'enable-thinking';
  let thinkingLevel: ModelThinkingLevel = enabled ? 'low' : 'off';
  let thinkingLevelMap: ThinkingLevelMap | undefined;
  if (effort) {
    thinkingLevel =
      effort === 'none' || effort === 'off'
        ? 'off'
        : nativeLevels.includes(effort as (typeof nativeLevels)[number])
          ? (effort as (typeof nativeLevels)[number])
          : 'medium';
    // Pi's public levels can be mapped to a provider's literal value, including custom tiers.
    thinkingLevelMap = { [thinkingLevel]: effort };
  }
  const reasoning = mode !== 'default';
  const mmx=config.provider==='friend-mmx';
  if(mmx!==!!config.mmx || (mmx && (api!=='anthropic-messages'||config.headers||
     baseUrl!==(config.mmx?.region==='cn'?'https://api.minimax.cn/anthropic':'https://api.minimax.io/anthropic') ||
     mode!=='default'||config.supportsImages!==false))) throw Error('请重新核对 MiniMax 套餐连接。');
  const subscription = config.provider === 'friend-chatgpt';
  if (subscription && (api !== 'openai-responses' || baseUrl !== 'https://api.openai.com/v1' || config.headers))
    throw Error('请重新核对 ChatGPT 套餐连接。');
  const provider = mmx?'friend-mmx':subscription ? 'friend-chatgpt' :
    config.api || (config.provider && config.provider !== defaultProvider)
      ? 'friend-' +
        createHash('sha256')
          .update(JSON.stringify([config.provider ?? defaultProvider, api, baseUrl]))
          .digest('hex')
          .slice(0, 16)
      : 'friend';
  const common = {
    provider,
    id: config.model,
    name: config.model,
    baseUrl,
    reasoning,
    thinkingLevelMap,
    input: (config.supportsImages === false ? ['text'] : ['text', 'image']) as Model<ModelApi>['input'],
    contextWindow: config.contextWindow ?? defaultContextWindow,
    maxTokens: config.maxOutputTokens ?? defaultMaxOutputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(config.headers && Object.keys(config.headers).length ? { headers: { ...config.headers } } : {}),
  };
  if (api === 'openai-completions') {
    const objectThinking = mode === 'thinking-enabled' || mode === 'thinking-disabled';
    const booleanThinking = mode === 'enable-thinking' || mode === 'disable-thinking';
    const isDeepSeek = /deepseek/i.test(
      `${config.provider ?? ''} ${config.model} ${URL.parse(baseUrl)?.hostname}`,
    );
    const officialGPT5 =
      URL.parse(baseUrl)?.origin === 'https://api.openai.com' && /^gpt-5/.test(config.model);
    const model: Model<'openai-completions'> = {
      ...common,
      api,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: mode === 'reasoning-effort',
        thinkingFormat: objectThinking ? 'deepseek' : booleanThinking ? 'qwen' : 'openai',
        maxTokensField: config.outputTokenField ?? (officialGPT5 ? 'max_completion_tokens' : 'max_tokens'),
        requiresReasoningContentOnAssistantMessages:
          isDeepSeek && (enabled || (effort !== undefined && thinkingLevel !== 'off')),
      },
    };
    return { model, thinkingLevel };
  }
  if (api === 'anthropic-messages') {
    const model: Model<'anthropic-messages'> = {
      ...common,
      api,
      compat: { forceAdaptiveThinking: mode === 'reasoning-effort' && thinkingLevel !== 'off' },
    };
    return { model, thinkingLevel };
  }
  if (api === 'google-generative-ai') {
    const model: Model<'google-generative-ai'> = { ...common, api };
    return { model, thinkingLevel };
  }
  const model: Model<'openai-responses'> = { ...common, api };
  return { model, thinkingLevel };
}

/** Delegate to Pi's installed adapter and keep credentials on the configured endpoint. */
export async function streamConfiguredModel(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
  captureQuota?: (at: number | undefined) => void,
  modelProxy?: string | { handledByHost: true },
  attempts?: import('./provider-usage').ProviderAttempts,
  authorize?: (signal?: AbortSignal) => Promise<void>,
  mmx?: import('./mmx-cli').MmxBinding,
) {
  captureQuota?.(undefined);
  if((model.provider==='friend-mmx')!==!!mmx || (mmx&&!attempts?.interactive))
    throw Error('MiniMax 套餐仅用于你主动发起的文本对话。请为自动任务或辅助工作选择其他服务。');
  const upstreamFetch = mmx?undefined:typeof modelProxy === 'object'
    ? options?.fetch
    : withModelProxy(modelProxy, options?.fetch ?? globalThis.fetch);
  if (!upstreamFetch&&!mmx) throw Error('缺少主进程模型请求通道');
  const requestOptions: SimpleStreamOptions = {
    ...options,
    ...(mmx?{maxRetries:0}:{}),
    fetch: async (input, init) => {
      captureQuota?.(undefined);
      if (authorize) {
        const signal = init?.signal ?? options?.signal ?? undefined;
        await authorize(signal);
        signal?.throwIfAborted();
      }
      if(mmx){
        const {mmxRequest,MmxError}=await import('./mmx-cli');
        const {mmxInput,mmxResponse}=await import('./mmx-messages');
        if(init?.method!=='POST'||typeof init.body!=='string'||!String(input).startsWith(model.baseUrl+'/v1/messages'))
          throw Error('MiniMax 请求格式不受支持。');
        const body=mmxInput(JSON.parse(init.body),model.id);
        const signal=init.signal??options?.signal??undefined;
        signal?.throwIfAborted();
        attempts?.start();
        try{
          const reply=await mmxRequest(mmx,model.id,body,signal);
          signal?.throwIfAborted();
          const response=mmxResponse(reply,model.id);
          attempts?.response(200);
          return response;
        }catch(error){
          const state=error instanceof MmxError?error.state:'offline';
          const status=state==='expired'||state==='mismatch'?401:state==='limited'?429:state==='denied'?403:400;
          attempts?.response(status);
          signal?.throwIfAborted();
          // A local failure is terminal for this user action. No HTTP fallback.
          const message=error instanceof MmxError?error.message:'官方工具未返回完整文本，请核对模型和响应。';
          return Response.json({type:'error',error:{type:'invalid_request_error',message}},{status:400});
        }
      }
      if(!upstreamFetch)throw Error('缺少模型请求通道');
      const request = model.provider === 'friend-chatgpt' ? planRequest(input,init) : init;
      const send = upstreamFetch(input, { ...request, redirect: 'manual' });
      attempts?.start();
      try {
        const response = await send;
        attempts?.response(response.status, model.provider === 'friend-chatgpt' && (response.ok || response.status === 429)
          ? chatPlanBalance(response.headers) : undefined);
        if (captureQuota && !options?.signal?.aborted && !init?.signal?.aborted)
          captureQuota(quotaResetAt(response));
        return response;
      } catch (error) {
        attempts?.finish();
        throw error;
      }
    },
  };
  // The catalog describes the protocol for this exact native route only.
  // Keep user-defined endpoints, proxied requests and registered models intact.
  const matchesRoute = (entry: Model<Api>) =>
    entry.api === model.api && entry.baseUrl === model.baseUrl && entry.id === model.id;
  let stream: AssistantMessageEventStream;
  switch (model.api) {
    case 'openai-completions': {
      let target = model as Model<'openai-completions'>;
      // DeepSeek uses its switch for explicit none. Keep all literal ranks
      // and explicitly configured switch formats on their original paths.
      if (!modelProxy && target.reasoning && !options?.reasoning && target.thinkingLevelMap?.off === 'none' &&
          target.compat?.thinkingFormat === 'openai' && target.compat.supportsReasoningEffort) {
        const { DEEPSEEK_MODELS } = await import('@earendil-works/pi-ai/providers/deepseek.models');
        const thinkingFormat = Object.values(DEEPSEEK_MODELS).find(matchesRoute)?.compat?.thinkingFormat;
        if (thinkingFormat === 'deepseek') target = { ...target, compat: { ...target.compat, thinkingFormat } };
      }
      stream = (await import('@earendil-works/pi-ai/api/openai-completions')).streamSimple(
        target,
        context,
        requestOptions,
      );
      break;
    }
    case 'openai-responses':
      stream = (await import('@earendil-works/pi-ai/api/openai-responses')).streamSimple(
        model as Model<'openai-responses'>,
        context,
        requestOptions,
      );
      break;
    case 'anthropic-messages':
      stream = (await import('@earendil-works/pi-ai/api/anthropic-messages')).streamSimple(
        model as Model<'anthropic-messages'>,
        context,
        requestOptions,
      );
      break;
    case 'google-generative-ai': {
      let target = model as Model<'google-generative-ai'>;
      // Versionless Google aliases can fall back to an automatic budget in Pi
      // when the registered model lacks the catalog's discrete-level format.
      if (!modelProxy && target.reasoning && options?.reasoning && target.compat?.thinkingConfig === undefined) {
        const { GOOGLE_MODELS } = await import('@earendil-works/pi-ai/providers/google.models');
        const thinkingConfig = Object.values(GOOGLE_MODELS).find(matchesRoute)?.compat?.thinkingConfig;
        if (thinkingConfig === 'level') target = { ...target, compat: { ...target.compat, thinkingConfig } };
      }
      stream = (await import('@earendil-works/pi-ai/api/google-generative-ai')).streamSimple(
        target,
        context,
        requestOptions,
      );
      break;
    }
    default:
      throw new Error('模型接口协议无效');
  }
  if (captureQuota || attempts) {
    void stream.result().then((message) => {
      // Capture is bound to this request before Pi starts streaming. The
      // usage event may reach the host before the assistant entry is saved.
      attempts?.finish(message.usage, options && requestCounters.get(options)?.totals());
      if (message.stopReason === 'aborted' || options?.signal?.aborted) captureQuota?.(undefined);
    }, () => attempts?.finish());
  }
  return stream;
}
