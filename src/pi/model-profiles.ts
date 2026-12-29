import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { modelProxyBypasses, withModelProxy } from './model-proxy';
import { join } from 'node:path';
import type { SafeStorage } from 'electron';
import {
  defaultProvider,
  modelApi,
  nativeBaseUrl,
  nativeModel,
  streamConfiguredModel,
  validateModelConfig,
  type OpenAIConfig,
} from './model-config';
import type { ModelOptions, Profile } from './shared';

type ModelConfig = Pick<OpenAIConfig, 'baseUrl' | 'model'> & { configured: boolean };
type ModelProfile = Profile & {
  provider: string;
  source: 'saved' | 'environment';
  status: 'untested' | 'passed' | 'failed';
  testedAt?: string;
  testError?: string;
};
type OpenAIRequestFailure =
  | 'dns'
  | 'refused'
  | 'tls'
  | 'timeout'
  | 'network'
  | 'proxy'
  | 'stream'
  | { httpStatus: number; endpointOrModelNotFound?: true };
type ModelMetadata = Omit<OpenAIConfig, 'apiKey'>;
type ConnectionFailure = OpenAIRequestFailure | 'configuration' | 'empty';
type ConnectionTest = Pick<ModelProfile, 'status' | 'testedAt'> & { failure?: ConnectionFailure };
type SavedModel = ConnectionTest & {
  id: string;
  provider: string;
  providerName?: string;
  baseUrl: string;
  model: string;
  credential: string;
  options?: ModelOptions;
};
type SavedModels = { version: 2; selected: string | null; profiles: SavedModel[] };
const genericProvider = defaultProvider;
const environmentId = 'environment';
const modelLimit = 64;
const credentialReadError = '无法读取已保存的 API Key。请在模型设置中重试连接或重新保存密钥。';

const connectionFailureMessages = {
  configuration: '模型连接配置无效，请检查地址、型号 ID 和请求参数。',
  dns: '无法解析模型服务器域名，请检查地址和网络。',
  refused: '模型服务器拒绝连接，请检查服务是否运行及地址和端口是否正确。',
  tls: '模型服务器的 TLS 连接失败，请检查 HTTPS 地址和证书配置。',
  timeout: '连接测试超时，请检查网络和模型服务后重试。',
  network: '无法连接模型服务器，请检查地址、网络和代理设置。',
  proxy: '模型请求代理连接失败，请检查代理地址和网络。',
  stream: '未收到完整的模型流式响应，请确认所选接口支持流式输出。',
  empty: '模型未返回文本，请确认此型号支持文本输出。',
} satisfies Record<Extract<ConnectionFailure, string>, string>;

const httpFailureMessages: Partial<Record<number, string>> = {
  400: '服务无法处理请求，请核对型号 ID、接口协议及请求参数。',
  401: '鉴权失败，请核对供应商和 API Key。',
  402: '账户可能欠费或额度不足，请检查供应商账户。',
  403: '访问被拒绝，请检查 API Key 是否有权调用此型号。',
  404: '服务器未找到请求资源，请核对接口地址、协议路径和型号 ID。',
  405: '接口拒绝请求方法，请核对所选协议的地址。',
  407: '代理要求鉴权，请检查代理设置。',
  408: '服务器等待请求超时，请检查网络后重试。',
  415: '接口不支持请求格式，请确认所选接口协议。',
  422: '接口无法处理请求参数，请核对型号 ID 和接口兼容性。',
  429: '请求受限，请检查调用频率或账户额度。',
};

function readConnectionFailure(value: unknown): ConnectionFailure | undefined {
  if (typeof value === 'string' && Object.hasOwn(connectionFailureMessages, value)) {
    return value as keyof typeof connectionFailureMessages;
  }
  if (
    value &&
    typeof value === 'object' &&
    'httpStatus' in value &&
    typeof value.httpStatus === 'number' &&
    Number.isInteger(value.httpStatus) &&
    value.httpStatus >= 300 &&
    value.httpStatus <= 599
  ) {
    const endpointOrModelNotFound =
      value.httpStatus === 404 &&
      'endpointOrModelNotFound' in value &&
      value.endpointOrModelNotFound === true;
    return {
      httpStatus: value.httpStatus,
      endpointOrModelNotFound: endpointOrModelNotFound ? true : undefined,
    };
  }
}

function testSummary({
  status,
  testedAt,
  failure,
}: ConnectionTest): Pick<ModelProfile, 'status' | 'testedAt' | 'testError'> {
  if (!failure) return { status, testedAt };
  if (typeof failure === 'string') return { status, testedAt, testError: connectionFailureMessages[failure] };
  const { httpStatus } = failure;
  const fallback =
    httpStatus < 400 ? '接口返回重定向，请填写最终的接口地址。' : '请求被服务器拒绝，请核对供应商配置。';
  const hint = failure.endpointOrModelNotFound
    ? '接入点或型号不存在或未授权，请检查「型号 ID」及其访问权限。'
    : (httpFailureMessages[httpStatus] ??
      (httpStatus >= 500 ? '模型服务或网关异常，请稍后重试。' : fallback));
  return { status, testedAt, testError: `HTTP ${httpStatus} · ${hint}` };
}

function connectionTest(failure: ConnectionFailure | undefined): ConnectionTest {
  const testedAt = new Date().toISOString();
  return { status: failure ? 'failed' : 'passed', testedAt, failure };
}

export type CredentialStorage = Pick<
  SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'
> &
  Partial<Pick<SafeStorage, 'getSelectedStorageBackend'>>;

interface Options {
  dataDir: string;
  safeStorage: CredentialStorage;
  defaultModel?: OpenAIConfig;
  modelProxy?: () => string;
}

export function baseUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('模型地址无效');
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请输入有效的模型地址');
  }
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    (isIPv4(url.hostname) && url.hostname.startsWith('127.'));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('模型地址需要 HTTPS，本机回环地址可使用 HTTP');
  }
  if (url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new Error('模型地址不能包含用户信息、查询参数或片段');
  }
  return url.href.replace(/\/+$/, '');
}

export function modelId(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('型号 ID 无效');
  }
  return value.trim();
}

function modelSummary({ baseUrl, model }: Pick<OpenAIConfig, 'baseUrl' | 'model'>): ModelConfig {
  return { baseUrl, model, configured: true };
}

function credentialIdentity({ id, baseUrl, provider, credential, options }: SavedModel): string {
  return JSON.stringify([id, provider, baseUrl, modelApi(options ?? {}), credential]);
}

export function providerId(value: unknown) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) {
    throw new Error('供应商 ID 须由小写字母、数字、点、下划线或连字符组成');
  }
  return value;
}

// A local label is deliberately separate from modelOptions, credentials and wire metadata.
export function providerDisplayName(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.trim().length > 64 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
    throw new Error('供应商名称无效，请使用不超过 64 个字符的单行名称');
  return value.trim() || undefined;
}

export function modelOptions(config: ModelOptions): ModelOptions {
  const {
    api,
    thinkingMode,
    reasoningEffort,
    reasoningEffortLevels,
    timeoutMs,
    contextWindow,
    maxOutputTokens,
    disableThinking,
    outputTokenField,
    supportsImages,
    headers,
  } = config;
  return Object.fromEntries(
    Object.entries({
      api,
      thinkingMode,
      reasoningEffort,
      reasoningEffortLevels,
      timeoutMs,
      contextWindow,
      maxOutputTokens,
      disableThinking,
      outputTokenField,
      supportsImages,
      headers,
    }).filter(([, value]) => value !== undefined),
  );
}

function readSavedModel(value: unknown): SavedModel {
  if (!value || typeof value !== 'object') throw new Error();
  const data = value as Record<string, unknown>;
  if (typeof data.credential !== 'string' || !data.credential) throw new Error();
  const url = baseUrl(data.baseUrl);
  const model = modelId(data.model);
  if (
    typeof data.id !== 'string' ||
    !/^[a-z0-9-]{1,80}$/.test(data.id) ||
    data.id === environmentId ||
    (data.status !== 'untested' && data.status !== 'passed' && data.status !== 'failed') ||
    (data.testedAt !== undefined &&
      (typeof data.testedAt !== 'string' || !Number.isFinite(Date.parse(data.testedAt))))
  ) {
    throw new Error();
  }
  const options =
    data.options && typeof data.options === 'object' ? modelOptions(data.options as ModelOptions) : undefined;
  if (options) {
    if (options.disableThinking !== undefined && typeof options.disableThinking !== 'boolean')
      throw new Error();
    validateModelConfig({ ...options, baseUrl: url, model, apiKey: 'validation' });
  }
  return {
    id: data.id,
    provider: providerId(data.provider),
    providerName: providerDisplayName(data.providerName),
    baseUrl: url,
    model,
    credential: data.credential,
    status: data.status,
    testedAt: data.testedAt,
    options,
    failure: data.status === 'failed' ? readConnectionFailure(data.failure) : undefined,
  };
}

function readSavedModels(file: string): SavedModels {
  let contents: string;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { version: 2, selected: null, profiles: [] };
    throw new Error('无法读取模型设置');
  }
  try {
    const data = JSON.parse(contents);
    if (data.version !== 2 || !Array.isArray(data.profiles) || data.profiles.length > modelLimit)
      throw new Error();
    const profiles = data.profiles.map(readSavedModel) as SavedModel[];
    if (
      new Set(profiles.map((profile) => profile.id)).size !== profiles.length ||
      (data.selected !== null && !profiles.some((profile) => profile.id === data.selected))
    )
      throw new Error();
    return { version: 2, selected: data.selected, profiles };
  } catch {
    throw new Error('模型设置无法读取，请重新保存');
  }
}

function networkFailure(error: unknown): ConnectionFailure {
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns';
  if (code === 'ECONNREFUSED') return 'refused';
  if (
    ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)
  )
    return 'timeout';
  return /^(ERR_TLS_|ERR_SSL_|CERT_|UNABLE_TO_GET_ISSUER_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|(?:DEPTH_ZERO_)?SELF_SIGNED_CERT)/.test(
    code,
  )
    ? 'tls'
    : 'network';
}

async function missingEndpointOrModel(body: ReadableStream<Uint8Array> | null): Promise<boolean> {
  if (!body) return false;
  const reader = body.getReader();
  const bytes: Uint8Array[] = [];
  let length = 0,
    expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 250);
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 4096) return false;
      bytes.push(part.value);
    }
    if (expired) return false;
    return (
      JSON.parse(Buffer.concat(bytes).toString('utf8'))?.error?.code === 'InvalidEndpointOrModel.NotFound'
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function testConnection(
  config: OpenAIConfig,
  cancelled: AbortSignal,
  modelProxy: string,
): Promise<ConnectionFailure | undefined> {
  let binding: ReturnType<typeof nativeModel>;
  try {
    baseUrl(config.baseUrl);
    binding = nativeModel(config);
  } catch {
    return 'configuration';
  }
  const { model, thinkingLevel } = binding;
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(config.timeoutMs ?? 15_000)]);
  let failure: ConnectionFailure | undefined;
  const bypassesProxy = (() => {
    try {
      return modelProxyBypasses(new URL(config.baseUrl).hostname);
    } catch {
      return true;
    }
  })();
  const classifyFailure = (outcome: ConnectionFailure): ConnectionFailure =>
    modelProxy &&
    !bypassesProxy &&
    typeof outcome === 'string' &&
    ['dns', 'refused', 'tls', 'timeout', 'network'].includes(outcome)
      ? 'proxy'
      : outcome;
  try {
    const { normalizeContext } = await import('@earendil-works/pi-ai/utils/transcript');
    const stream = await streamConfiguredModel(
      model,
      normalizeContext({ messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }] }),
      {
        apiKey: config.apiKey,
        reasoning: thinkingLevel === 'off' ? undefined : thinkingLevel,
        maxTokens: config.maxOutputTokens ?? (thinkingLevel === 'off' ? 128 : model.maxTokens),
        signal,
        maxRetries: 0,
        timeoutMs: config.timeoutMs ?? 15_000,
        fetch: async (input, init) => {
          failure = undefined;
          let response: Response;
          try {
            response = await fetch(input, init);
          } catch (error) {
            failure = networkFailure(error);
            throw error;
          }
          if (!response.ok) {
            const endpointOrModelNotFound =
              response.status === 404 && (await missingEndpointOrModel(response.clone().body));
            failure = {
              httpStatus: response.status,
              ...(endpointOrModelNotFound && { endpointOrModelNotFound: true }),
            };
            return response;
          }
          if (!response.body) return response;
          let received = 0;
          const body = response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                received += chunk.byteLength;
                if (received > 4 * 1024 * 1024) controller.error(new Error('测试响应超出限制'));
                else controller.enqueue(chunk);
              },
            }),
          );
          return new Response(body, { status: response.status, headers: response.headers });
        },
      },
      undefined,
      modelProxy,
    );
    const result = await stream.result();
    if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError')
      return classifyFailure('timeout');
    if (failure) return classifyFailure(failure);
    if (result.stopReason !== 'stop' && result.stopReason !== 'length') return 'stream';
    if (result.content.some((block) => block.type === 'toolCall')) return 'stream';
    return result.content.some((block) => block.type === 'text' && block.text.trim()) ? undefined : 'empty';
  } catch {
    if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError')
      return classifyFailure('timeout');
    return classifyFailure(failure ?? 'stream');
  }
}

export function createModelProfiles(options: Options) {
  const file = join(options.dataDir, 'model-settings.json');
  const modelTests = new Map<string, AbortController>();
  const credentials = new Map<string, { apiKey: string }>();
  const reading = new Map<string, Promise<{ apiKey: string }>>();
  const restoring = new Set<string>();
  const readyCredentials = new Set<string>();
  let disposed = false;
  let credentialAccessPaused = false;
  let credentialOperations = 0;
  let credentialIdle = Promise.resolve();
  let resolveCredentialIdle: (() => void) | undefined;
  let environmentTest: ConnectionTest = { status: 'untested' };

  // An outstanding native Keychain query can block Chromium's process shutdown.
  // Track the full transaction, including initialization followed by encryption.
  async function withCredentialAccess<T>(operation: () => Promise<T>): Promise<T> {
    if (disposed) throw Error('桌面服务已关闭');
    if (credentialAccessPaused) throw Error('正在等待系统密钥存储完成退出，请取消退出后重试。');
    if (credentialOperations++ === 0)
      credentialIdle = new Promise<void>((resolve) => {
        resolveCredentialIdle = resolve;
      });
    try {
      return await operation();
    } finally {
      if (--credentialOperations === 0) {
        resolveCredentialIdle?.();
        resolveCredentialIdle = undefined;
      }
    }
  }

  function pauseCredentialAccess() {
    credentialAccessPaused = true;
    return credentialOperations ? credentialIdle : undefined;
  }

  function resumeCredentialAccess() {
    if (!disposed) credentialAccessPaused = false;
  }

  const encryptionAvailable = async () =>
    (await options.safeStorage.isAsyncEncryptionAvailable()) &&
    (process.platform !== 'linux' || options.safeStorage.getSelectedStorageBackend?.() !== 'basic_text');

  function environmentConnection() {
    const preset = options.defaultModel;
    if (preset?.baseUrl && preset.model && preset.apiKey) {
      return {
        ...preset,
        provider: providerId(preset.provider ?? genericProvider),
        baseUrl: baseUrl(preset.baseUrl),
        model: modelId(preset.model),
      };
    }
  }

  function savedMetadata(saved: SavedModel): ModelMetadata {
    return { ...saved.options, provider: saved.provider, baseUrl: saved.baseUrl, model: saved.model };
  }

  // Only startup restoration and explicit configuration operations access the OS key store.
  function readCredential(saved: SavedModel): Promise<{ apiKey: string }> {
    return withCredentialAccess(async () => {
      try {
        if (process.platform === 'linux' && !(await encryptionAvailable())) throw new Error();
        const { result } = await options.safeStorage.decryptStringAsync(
          Buffer.from(saved.credential, 'base64'),
        );
        const credential = JSON.parse(result);
        const validKey = (key: unknown): key is string =>
          typeof key === 'string' && key.length <= 8192 && /^[\x21-\x7e]+$/.test(key);
        if (
          credential.baseUrl === saved.baseUrl &&
          (credential.provider ?? genericProvider) === saved.provider &&
          (credential.api ?? 'openai-completions') === modelApi(saved.options ?? {}) &&
          validKey(credential.apiKey)
        )
          return { apiKey: credential.apiKey };
      } catch {
        // Never forward operating-system errors or credential details to the renderer.
      }
      throw new Error(credentialReadError);
    });
  }

  async function settingsConnection(saved: SavedModel): Promise<OpenAIConfig> {
    const identity = credentialIdentity(saved);
    let credential = credentials.get(identity);
    if (disposed) throw Error('桌面服务已关闭');
    if (!credential) {
      let pending = reading.get(identity);
      if (!pending) {
        pending = readCredential(saved).finally(() => reading.delete(identity));
        reading.set(identity, pending);
      }
      credential = await pending;
      // The user can replace or remove a profile while the system prompt is open.
      if (disposed || !readSavedModels(file).profiles.some((row) => credentialIdentity(row) === identity))
        throw Error('型号配置已更改，请重新选择');
      credentials.set(identity, credential);
    }
    return { ...savedMetadata(saved), ...credential };
  }

  function markReady(saved: SavedModel) {
    readyCredentials.add(credentialIdentity(saved));
  }

  // All runtime paths, including interactive turns and resumption, are cache-only.
  function savedKey(saved: SavedModel) {
    const identity = credentialIdentity(saved);
    return readyCredentials.has(identity) ? credentials.get(identity) : undefined;
  }

  function resolveSelectedModel(selection: { profileId: string }): OpenAIConfig {
    const state = readSavedModels(file);
    if (selection.profileId === environmentId) {
      const config = environmentConnection();
      if (!config) throw new Error('所选模型不可用，请重新选择');
      validateModelConfig(config);
      return config;
    }
    const saved = findProfile(state, selection.profileId);
    if (saved.id !== state.selected && saved.status !== 'passed') throw new Error('请先通过连接测试');
    const credential = savedKey(saved);
    if (!credential)
      throw new Error(
        restoring.has(credentialIdentity(saved))
          ? '模型正在恢复，请稍后再试。'
          : '模型暂不可用，请在模型设置中检查配置或重新测试。',
      );
    return { ...savedMetadata(saved), modelProfileId: saved.id, ...credential };
  }

  function publicProfile(state: SavedModels, saved: SavedModel): ModelProfile {
    return {
      ...modelSummary(saved),
      ...saved.options,
      id: saved.id,
      provider: saved.provider,
      ...(saved.providerName && { providerName: saved.providerName }),
      source: 'saved',
      active: saved.id === state.selected,
      locked: !savedKey(saved),
      ...(restoring.has(credentialIdentity(saved)) && { unlocking: true }),
      ...testSummary(saved),
    };
  }

  function environmentProfile(state: SavedModels, config: OpenAIConfig): ModelProfile {
    return {
      ...modelSummary(config),
      ...modelOptions(config),
      id: environmentId,
      provider: config.provider ?? genericProvider,
      source: 'environment',
      active: state.selected === null,
      locked: false,
      ...testSummary(environmentTest),
    };
  }

  function listModelProfiles() {
    const saved = readSavedModels(file);
    const environment = environmentConnection();
    const rows = saved.profiles.map((profile) => publicProfile(saved, profile));
    if (environment) rows.push(environmentProfile(saved, environment));
    return rows;
  }

  function writeSavedModels(data: SavedModels) {
    const temporary = file + '.' + randomUUID();
    try {
      mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(data) + '\n', {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      });
      renameSync(temporary, file);
    } catch {
      rmSync(temporary, { force: true });
      throw new Error('无法保存模型设置');
    }
    const valid = new Set(data.profiles.map(credentialIdentity));
    for (const identity of credentials.keys())
      if (!valid.has(identity)) {
        credentials.delete(identity);
        readyCredentials.delete(identity);
      }
  }

  function findProfile(state: SavedModels, id: unknown) {
    const saved = state.profiles.find((profile) => profile.id === id);
    if (!saved) throw new Error('找不到已保存的型号');
    return saved;
  }

  function draft(input: unknown, listing = false) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('模型设置无效');
    const data = input as Record<string, unknown> & ModelOptions;
    const current = readSavedModels(file);
    const previous = data.id !== undefined ? findProfile(current, data.id) : undefined;
    const reuse =
      data.reuseProfileId === undefined
        ? undefined
        : data.reuseProfileId === environmentId
          ? environmentConnection()
          : findProfile(current, data.reuseProfileId);
    if (data.reuseProfileId !== undefined && !reuse) throw new Error('找不到要复用的型号');
    const provider = providerId(data.provider ?? previous?.provider ?? reuse?.provider ?? genericProvider);
    const url = baseUrl(data.baseUrl);
    const model = listing ? 'models-list' : modelId(data.model);
    const previousOptions =
      previous?.baseUrl === url && previous.provider === provider ? previous.options : undefined;
    const requestedOptions = modelOptions(data);
    const settings = { ...previousOptions, ...requestedOptions };
    // Electron preserves own undefined fields when the editor clears an override.
    // Partial updates omit unchanged fields entirely.
    for (const key of ['contextWindow', 'maxOutputTokens', 'timeoutMs', 'outputTokenField'] as const) {
      if (Object.hasOwn(data, key) && data[key] === undefined) delete settings[key];
    }
    // An explicitly empty headers object clears the previously saved extra headers.
    if (requestedOptions.headers && !Object.keys(requestedOptions.headers).length) delete settings.headers;
    if (modelApi(previousOptions ?? {}) !== modelApi(settings)) {
      for (const key of [
        'thinkingMode',
        'reasoningEffort',
        'reasoningEffortLevels',
        'disableThinking',
      ] as const) {
        if (requestedOptions[key] === undefined) delete settings[key];
      }
    }
    if (requestedOptions.thinkingMode !== undefined) {
      delete settings.disableThinking;
      if (requestedOptions.reasoningEffort === undefined) delete settings.reasoningEffort;
      if (requestedOptions.reasoningEffortLevels === undefined) delete settings.reasoningEffortLevels;
    }
    if (modelApi(settings) !== 'openai-completions') delete settings.outputTokenField;
    const metadata: ModelMetadata = { ...settings, provider, baseUrl: url, model };
    if (listing) {
      validateModelConfig({ api: metadata.api, baseUrl: url, model, apiKey: 'validation' });
    } else {
      validateModelConfig({ ...metadata, apiKey: 'validation' });
    }
    if (data.apiKey !== undefined && typeof data.apiKey !== 'string') throw new Error('API Key 无效');
    const suppliedKey = typeof data.apiKey === 'string' ? data.apiKey.trim() : '';
    if (suppliedKey && (suppliedKey.length > 8192 || !/^[\x21-\x7e]+$/.test(suppliedKey)))
      throw new Error('API Key 无效');
    if (suppliedKey && reuse) throw new Error('请输入新密钥或选择复用，二者择一');
    function sameDestination(candidate: SavedModel | OpenAIConfig | undefined) {
      return Boolean(
        candidate &&
          candidate.baseUrl === url &&
          candidate.provider === provider &&
          modelApi('credential' in candidate ? (candidate.options ?? {}) : candidate) === modelApi(settings),
      );
    }
    if (reuse && !sameDestination(reuse)) throw new Error('仅可复用同一供应商、地址和接口协议的密钥');
    const keepCredential = Boolean(
      previous &&
        sameDestination(previous) &&
        (!reuse || reuse === previous) &&
        (!suppliedKey || suppliedKey === credentials.get(credentialIdentity(previous))?.apiKey),
    );
    const source = reuse ?? (keepCredential ? previous : undefined);
    if (!suppliedKey && !source) throw new Error('请为此模型地址输入 API Key');
    const providerName = data.providerName === undefined && sameDestination(previous)
      ? previous?.providerName
      : providerDisplayName(data.providerName);
    return {
      current,
      previous,
      providerName,
      metadata,
      settings,
      suppliedKey,
      source,
      keepCredential,
    };
  }

  type Draft = ReturnType<typeof draft>;
  async function draftKey(value: Draft): Promise<string> {
    if (value.suppliedKey) return value.suppliedKey;
    if (!value.source) throw new Error('请为此模型地址输入 API Key');
    return 'credential' in value.source
      ? (await settingsConnection(value.source)).apiKey
      : value.source.apiKey;
  }

  function prepareProfile(input: unknown) {
    const value = draft(input);
    const { current, previous, metadata, settings, keepCredential } = value;
    if (!previous && current.profiles.length >= modelLimit) throw new Error('已达到保存型号的数量上限');
    if (
      current.profiles.some(
        (profile) =>
          profile.id !== previous?.id &&
          profile.baseUrl === metadata.baseUrl &&
          profile.model === metadata.model &&
          profile.provider === metadata.provider &&
          modelApi(profile.options ?? {}) === modelApi(settings),
      )
    ) {
      throw new Error('该型号已保存，可从列表编辑');
    }
    const sameConnection = Boolean(
      keepCredential &&
        previous &&
        metadata.model === previous.model &&
        JSON.stringify(modelOptions(previous.options ?? {})) === JSON.stringify(modelOptions(settings)),
    );
    const saved: SavedModel = {
      id: previous?.id ?? randomUUID(),
      provider: metadata.provider ?? genericProvider,
      providerName: value.providerName,
      baseUrl: metadata.baseUrl,
      model: metadata.model,
      credential: keepCredential && previous ? previous.credential : '',
      options: Object.keys(settings).length ? modelOptions(settings) : undefined,
      status: sameConnection && previous ? previous.status : 'untested',
      testedAt: sameConnection ? previous?.testedAt : undefined,
      failure: sameConnection ? previous?.failure : undefined,
    };
    const next: SavedModels = {
      ...current,
      selected: !sameConnection && current.selected === saved.id ? null : current.selected,
      profiles: previous
        ? current.profiles.map((profile) => (profile.id === saved.id ? saved : profile))
        : [...current.profiles, saved],
    };
    return { ...value, next, saved, sameConnection };
  }

  async function saveProfile(input: unknown): Promise<ModelProfile> {
    const prepared = prepareProfile(input);
    const { next, saved, sameConnection, previous } = prepared;
    if (previous?.status === 'passed' && !sameConnection)
      throw new Error('请使用测试并保存更新已通过测试的型号');
    const priorIdentity = credentialIdentity(saved);
    const wasUnlocked = credentials.has(priorIdentity);
    const wasReady = readyCredentials.has(priorIdentity);
    const apiKey = await draftKey(prepared);
    if (!saved.credential) {
      saved.credential = await encryptCredential(saved, apiKey);
    }
    if (disposed || JSON.stringify(readSavedModels(file)) !== JSON.stringify(prepared.current))
      throw Error('保存期间模型列表已改变，请重新确认');
    writeSavedModels(next);
    if (wasUnlocked) {
      credentials.set(credentialIdentity(saved), { apiKey });
      if (wasReady) readyCredentials.add(credentialIdentity(saved));
    }
    if (!sameConnection) modelTests.get(saved.id)?.abort();
    return publicProfile(next, saved);
  }

  // Shared timed core for single retests.
  async function runConnectionTest(key: string, config: OpenAIConfig) {
    if (disposed) throw Error('桌面服务已关闭');
    if (modelTests.has(key)) throw new Error('该型号正在测试连接');
    const controller = new AbortController();
    modelTests.set(key, controller);
    let failure: ConnectionFailure | undefined;
    try {
      failure = await testConnection(config, controller.signal, options.modelProxy?.() ?? '');
    } finally {
      modelTests.delete(key);
    }
    if (disposed) throw new Error('桌面服务已关闭');
    return connectionTest(failure);
  }

  async function runDraft(config: OpenAIConfig, pending: string) {
    if (disposed) throw Error('桌面服务已关闭');
    if (modelTests.has(pending)) throw Error('正在测试连接，请稍候');
    const controller = new AbortController();
    modelTests.set(pending, controller);
    try {
      const failure = await testConnection(config, controller.signal, options.modelProxy?.() ?? '');
      if (disposed || controller.signal.aborted) throw Error('模型测试已取消');
      if (failure) throw Error(testSummary({ status: 'failed', failure }).testError);
    } finally {
      modelTests.delete(pending);
    }
  }

  async function testDraft(input: unknown) {
    const value = draft(input);
    await runDraft({ ...value.metadata, apiKey: await draftKey(value) }, value.previous?.id ?? 'test-draft');
  }

  async function testAndSave(input: unknown, forceDefault = false) {
    const prepared = prepareProfile(input);
    const { current, next, previous, saved, metadata } = prepared;
    const apiKey = await draftKey(prepared);
    await runDraft({ ...metadata, apiKey }, previous?.id ?? 'connect-default');
    if (!saved.credential) {
      saved.credential = await encryptCredential(saved, apiKey);
    }
    if (disposed) throw Error('桌面服务已关闭');
    if (JSON.stringify(readSavedModels(file)) !== JSON.stringify(current))
      throw Error('测试期间模型列表已改变，请重新确认');
    saved.status = 'passed';
    saved.testedAt = new Date().toISOString();
    saved.failure = undefined;
    if (forceDefault || current.selected === saved.id || (!current.selected && !environmentConnection()))
      next.selected = saved.id;
    writeSavedModels(next);
    credentials.set(credentialIdentity(saved), { apiKey });
    markReady(saved);
    return publicProfile(next, saved);
  }

  // The renderer never receives an imported environment secret or selects its destination.
  async function connectDefault(input: (OpenAIConfig & Pick<Profile, 'providerName'>) | 'environment') {
    const config = input === 'environment' ? environmentConnection() : input;
    if (!config) throw Error('未找到环境模型');
    return testAndSave(config, true);
  }

  async function listModels(input: unknown): Promise<string[]> {
    const value = draft(input, true);
    const apiKey = await draftKey(value);
    const api = modelApi(value.metadata);
    const endpoint =
      nativeBaseUrl(value.metadata) + (api === 'anthropic-messages' ? '/v1/models' : '/models');
    const pending = 'list-models';
    if (disposed || modelTests.has(pending)) throw new Error('正在获取型号列表，请稍候');
    const controller = new AbortController();
    modelTests.set(pending, controller);
    try {
      const baseHeaders: Record<string, string> =
        api === 'google-generative-ai'
          ? { 'x-goog-api-key': apiKey }
          : api === 'anthropic-messages' && !apiKey.includes('sk-ant-oat')
            ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
            : {
                Authorization: 'Bearer ' + apiKey,
                ...(api === 'anthropic-messages' && { 'anthropic-version': '2023-06-01' }),
              };
      const ids: string[] = [];
      let pageToken: string | undefined;
      const proxiedFetch = withModelProxy(options.modelProxy?.() ?? '', fetch);
      for (let page = 0; page < 20; page++) {
        const pageUrl = new URL(endpoint);
        if (api === 'google-generative-ai') {
          pageUrl.searchParams.set('pageSize', '1000');
          if (pageToken) pageUrl.searchParams.set('pageToken', pageToken);
        }
        const response = await proxiedFetch(pageUrl, {
          redirect: 'manual',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          headers: { ...baseHeaders, ...value.metadata.headers },
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new Error('HTTP ' + response.status + ' · 供应商未能提供型号列表，可手动填写型号 ID');
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > 1024 * 1024) throw new Error();
            chunks.push(part.value);
          }
        } finally {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!data || typeof data !== 'object') throw new Error();
        const rows =
          'data' in data && Array.isArray(data.data)
            ? data.data
            : 'models' in data && Array.isArray(data.models)
              ? data.models
              : undefined;
        if (!rows) throw new Error();
        ids.push(
          ...rows.flatMap((item: unknown) => {
            if (!item || typeof item !== 'object') return [];
            const value =
              'id' in item && typeof item.id === 'string'
                ? item.id
                : 'name' in item && typeof item.name === 'string'
                  ? item.name.replace(/^models\//, '')
                  : undefined;
            if (value === undefined) return [];
            try {
              const id = modelId(value);
              return id.includes(apiKey) ? [] : [id];
            } catch {
              return [];
            }
          }),
        );
        if (api !== 'google-generative-ai' || ids.length >= 512) break;
        const next =
          'nextPageToken' in data && typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
        if (!next || next === pageToken) break;
        pageToken = next;
      }
      if (!ids.length) throw new Error();
      return [...new Set(ids)].sort().slice(0, 512);
    } catch (error) {
      if (error instanceof Error && /^HTTP [345]\d\d ·/.test(error.message)) throw error;
      throw new Error('无法获取该供应商的型号列表，可手动填写型号 ID');
    } finally {
      modelTests.delete(pending);
    }
  }

  // Restore once, default first. Pinned conversations, assistants and advisors
  // can use different profiles. Never probe an endpoint or promote a draft here.
  async function restoreProfiles() {
    let state: SavedModels;
    try {
      state = readSavedModels(file);
    } catch {
      return; // get() reports malformed configuration without changing the file.
    }
    const queue = state.profiles
      .filter((profile) => profile.status === 'passed')
      .sort((a, b) => Number(b.id === state.selected) - Number(a.id === state.selected));
    for (const profile of queue) restoring.add(credentialIdentity(profile));
    try {
      for (const saved of queue) {
        if (disposed || credentialAccessPaused) break;
        const identity = credentialIdentity(saved);
        const stillCurrent = () =>
          readSavedModels(file).profiles.some(
            (p) => p.status === 'passed' && p.model === saved.model && credentialIdentity(p) === identity,
          );
        try {
          if (savedKey(saved) || !stillCurrent()) continue;
          await settingsConnection(saved);
          if (!disposed && stillCurrent()) markReady(saved);
        } catch {
          // A missing key must not change the selected model or erase any configuration.
          // A failed read is never retried by rendering, scheduling or sending a message.
        } finally {
          if (!readyCredentials.has(identity)) credentials.delete(identity);
          restoring.delete(identity);
        }
      }
    } finally {
      restoring.clear();
    }
  }

  function encryptCredential(saved: SavedModel, apiKey: string) {
    return withCredentialAccess(async () => {
      try {
        if (!(await encryptionAvailable()) || disposed) throw new Error();
        return (
          await options.safeStorage.encryptStringAsync(
            JSON.stringify({
              baseUrl: saved.baseUrl,
              provider: saved.provider,
              api: modelApi(saved.options ?? {}),
              apiKey,
            }),
          )
        ).toString('base64');
      } catch {
        throw new Error('系统密钥存储不可用，模型设置未保存');
      }
    });
  }

  function selectModelProfile(id: unknown): ModelConfig {
    const state = readSavedModels(file);
    const saved = id === environmentId ? undefined : findProfile(state, id);
    const connection = saved ?? environmentConnection();
    if (!connection) throw new Error('请先配置型号的 API Key');
    if (saved && saved.status !== 'passed' && state.selected !== saved.id)
      throw new Error('请先通过连接测试');
    const selected = saved?.id ?? null;
    if (state.selected !== selected) {
      writeSavedModels({ ...state, selected });
    }
    return modelSummary(connection);
  }

  function removeModelProfile(id: unknown) {
    const state = readSavedModels(file);
    const saved = findProfile(state, id);
    const wasActive = state.selected === saved.id;
    writeSavedModels({
      ...state,
      selected: wasActive ? null : state.selected,
      profiles: state.profiles.filter((profile) => profile.id !== saved.id),
    });
    modelTests.get(saved.id)?.abort();
  }

  async function testModelProfile(id: unknown): Promise<ModelProfile> {
    const original = readSavedModels(file);
    const saved = id === environmentId ? undefined : findProfile(original, id);
    const key = saved?.id ?? environmentId;
    if (modelTests.has(key)) throw new Error('该型号正在测试连接');
    const config = saved ? await settingsConnection(saved) : environmentConnection();
    if (!config) throw new Error('请先配置型号的 API Key');
    if (disposed || modelTests.has(key)) throw Error('该型号暂不可测试');
    const test = await runConnectionTest(key, config);
    const latest = readSavedModels(file);
    if (!saved) {
      environmentTest = test;
      return environmentProfile(latest, config);
    }
    const profile = findProfile(latest, key);
    if (
      profile.credential !== saved.credential ||
      profile.baseUrl !== saved.baseUrl ||
      profile.provider !== saved.provider ||
      profile.model !== saved.model ||
      JSON.stringify(modelOptions(profile.options ?? {})) !==
        JSON.stringify(modelOptions(saved.options ?? {}))
    ) {
      throw new Error('型号配置已更改，请重新测试');
    }
    const tested = { ...profile, ...test };
    // A failed retest is reported to its caller without invalidating a previously usable binding.
    if (test.failure && profile.status === 'passed') return publicProfile(latest, tested);
    const next = {
      ...latest,
      selected:
        test.status === 'passed' && latest.selected === null && !environmentConnection()
          ? key
          : latest.selected,
      profiles: latest.profiles.map((item) => (item.id === key ? tested : item)),
    };
    writeSavedModels(next);
    if (test.status === 'passed') markReady(tested);
    else readyCredentials.delete(credentialIdentity(tested));
    return publicProfile(next, tested);
  }

  function dispose() {
    disposed = true;
    credentialAccessPaused = true;
    credentials.clear();
    readyCredentials.clear();
    for (const test of modelTests.values()) test.abort();
  }

  return {
    ready: restoreProfiles(),
    listModelProfiles,
    connectDefault,
    testAndSave,
    testDraft,
    listModels,
    saveProfile,
    testModelProfile,
    removeModelProfile,
    selectModelProfile,
    resolveSelectedModel,
    withCredentialAccess,
    pauseCredentialAccess,
    resumeCredentialAccess,
    dispose,
  };
}
