import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { InMemoryCredentialStore, lazyStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, AssistantMessageEvent, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  CURRENT_SESSION_VERSION,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { nativeModel, streamConfiguredModel, type OpenAIConfig } from './model-config';
import { contextBinding } from './context-binding';
import { companionToolHistory } from './companion-model';
import { captureContext, type InjectedFacts } from './context-capture';
import { readTranscript } from './engine-history';
import { editBoundary } from './edit-input';
import { loadInlineExtensions } from './inline-extensions';
import { compactionTiming } from './compaction-timing';
import { loadProjectInstructions } from './project-instructions';
import {
  callableFromCodemode,
  codemodeName,
  friendCodemodeExtension,
  programmaticToolScope,
} from './codemode';
import type { ProviderUsage, UsageSource } from './provider-usage';
import type { ToWorker } from './wire';

export type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
export type Init = Extract<ToWorker, { type: 'init' }>;
type FinalizeReply = (message: AssistantMessage) => AssistantMessage;
export type BeforeStream = (context: TranscriptContext, options?: SimpleStreamOptions,
  onReply?: (fn: FinalizeReply) => void) => SimpleStreamOptions | undefined;

async function* finalizeStream(stream: AsyncIterable<AssistantMessageEvent>, finish: FinalizeReply) {
  for await (const event of stream) {
    yield event.type === 'done' ? { ...event, message: finish(event.message) } : event;
  }
}
type ModelAuthorization = (config: OpenAIConfig, context: TranscriptContext) => (signal?: AbortSignal) => Promise<void>;

function ensureDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('会话目录无效');
}

export function openTranscript({ workspace, dataDir, file, piSessionId, transcriptCwd }: Init) {
  ensureDirectory(dataDir);
  if (file) {
    readTranscript(file, dataDir, transcriptCwd ?? workspace, piSessionId);
    return SessionManager.open(file, dataDir, workspace);
  }
  if (piSessionId) throw new Error('缺少原始会话文件');
  // Reserve Pi's own header before ready. By default Pi delays creation until the first user entry.
  const manager = SessionManager.create(workspace, dataDir);
  const path = manager.getSessionFile()!;
  writeFileSync(path, JSON.stringify(manager.getHeader()) + '\n', { flag: 'wx', mode: 0o600 });
  return SessionManager.open(path, dataDir, workspace);
}

export interface ForkSource {
  file: string;
  dataDir: string;
  workspace: string;
  piSessionId: string;
  transcriptCwd?: string;
}
export function forkTranscript(source: ForkSource, targetDir: string, entryId?: string, beforeUser = false) {
  const { file, workspace: cwd, dataDir, piSessionId, transcriptCwd } = source;
  if (resolve(targetDir) === resolve(dataDir)) throw new Error('分支需要独立目录');
  const { branch, header } = readTranscript(file, dataDir, transcriptCwd ?? cwd, piSessionId);
  if (beforeUser) {
    if (header.version !== CURRENT_SESSION_VERSION) throw Error('原会话版本不支持安全编辑');
    const boundary = editBoundary(branch, entryId ?? '');
    ensureDirectory(targetDir);
    const copy =
      boundary.parentId === null
        ? SessionManager.create(cwd, targetDir, { parentSession: file })
        : SessionManager.open(file, targetDir, cwd);
    if (boundary.parentId !== null) copy.createBranchedSession(boundary.parentId);
    // Pi defers writing branches containing only setup entries. Reserve its own generated
    // header and entries, as openTranscript does for a newly created empty conversation.
    const path = copy.getSessionFile()!;
    if (!existsSync(path)) {
      const entries = [copy.getHeader(), ...copy.getEntries()];
      writeFileSync(path, entries.map((row) => JSON.stringify(row)).join('\n') + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
    }
    return copy;
  }
  const boundary =
    entryId === undefined
      ? branch.findLast((row) => row.type === 'message')
      : branch.find((row) => row.id === entryId);
  if (
    boundary?.type !== 'message' ||
    (boundary.message.role !== 'user' &&
      !(
        boundary.message.role === 'assistant' &&
        boundary.message.stopReason === 'stop' &&
        !boundary.message.content.some((block) => block.type === 'toolCall')
      ))
  ) {
    throw new Error('请从用户消息或完整的助手回复创建分支');
  }
  ensureDirectory(targetDir);
  if (entryId === undefined) return SessionManager.forkFrom(file, cwd, targetDir);
  // createBranchedSession switches its receiver, so always use an independent manager.
  const copy = SessionManager.open(file, targetDir, cwd);
  copy.createBranchedSession(entryId);
  return copy;
}

// Never discover project/global prompts, settings, extensions, packages or MCP servers.
// The launcher owns the project-instruction source. Refreshing this source
// must leave the loaded extensions, providers and running worker untouched.
interface ProjectResources extends ResourceLoader {
  refreshInstructions(): void;
}

async function resources(
  system: () => string | undefined,
  factories: ExtensionFactory[],
  cwd: string,
  projectInstructions: boolean,
): Promise<ProjectResources> {
  let loaded = await loadInlineExtensions(factories, cwd);
  const readInstructions = () => projectInstructions ? loadProjectInstructions(cwd) : { files: [] };
  let instructions = readInstructions();
  const refreshInstructions = () => { instructions = readInstructions(); };
  return {
    getExtensions: () => loaded,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: instructions.files }),
    getSystemPrompt: system,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () =>
      instructions.warning
        ? [`${instructions.files.length ? '项目说明提示' : '项目说明未加载'}：${instructions.warning}`]
        : [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    refreshInstructions,
    async reload() {
      loaded = await loadInlineExtensions(factories, cwd);
      refreshInstructions();
    },
  };
}

export function refreshSessionInstructions(session: AgentSession, activeTools: string[]) {
  if (session.isStreaming || session.isCompacting) throw Error('请等待当前会话空闲后再重新读取项目说明。');
  const loader = session.resourceLoader;
  if (!('refreshInstructions' in loader) || typeof loader.refreshInstructions !== 'function')
    throw Error('当前会话未提供项目说明读取入口。');
  loader.refreshInstructions();
  // The public tool selector rebuilds the instruction prompt from ResourceLoader.
  // AgentSession.reload also resets the process's provider registry and extensions.
  session.setActiveToolsByName(activeTools);
}

export async function connectModelRuntime(
  config: OpenAIConfig,
  captureQuota?: (at: number | undefined) => void,
  usage?: ProviderUsage,
  source?: UsageSource,
  injected?: () => InjectedFacts | undefined,
  authorize?: ModelAuthorization,
  beforeStream?: BeforeStream,
) {
  const { model: selectedModel, thinkingLevel } = nativeModel(config);
  const { id, provider, api, baseUrl } = selectedModel;
  const binding = injected && contextBinding(config);
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  try {
    modelRuntime.registerProvider(provider, {
      api,
      baseUrl,
      models: [selectedModel],
      streamSimple: (model, context, options) => {
        // Run the session guard before capturing or dispatching a request. Pi may
        // recover from an extension error by continuing with the original context.
        let finish: FinalizeReply | undefined;
        if (beforeStream) options = beforeStream(context, options, fn => { finish = fn; });
        const attempts = usage?.stream(source);
        const capture = injected && captureContext(model, context, injected(), binding?.service);
        const streamOptions = capture?.options(options) ?? options;
        const authorizeDispatch = authorize?.(config, context);
        return lazyStream(
          model,
          async () => {
            const stream = await streamConfiguredModel(model, context, streamOptions, captureQuota, config.modelProxy, attempts, authorizeDispatch, config.mmx);
            return finish ? finalizeStream(stream,finish) : stream;
          },
          capture && { onEvent: event => {
            if (event.type === 'done') capture.finish(event.message);
          } },
          options?.signal,
        );
      },
    });
    await modelRuntime.setRuntimeApiKey(provider, config.apiKey);
    const model = modelRuntime.getModel(provider, id);
    if (!model || model.baseUrl !== baseUrl || model.api !== api || !modelRuntime.hasConfiguredAuth(provider))
      throw new Error('无法绑定所选模型');
    return { modelRuntime, model, thinkingLevel };
  } catch (error) {
    await modelRuntime.dispose();
    throw error;
  }
}

const companionCompaction: ExtensionFactory = pi => {
  pi.on('session_before_compact', ({ preparation }) => {
    // Native compaction builds a new prompt from these entries without the turn projection.
    preparation.messagesToSummarize = preparation.messagesToSummarize.map(companionToolHistory);
    preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(companionToolHistory);
  });
};

export async function connectSession(
  manager: SessionManager,
  config: OpenAIConfig,
  tools: ToolDefinition[],
  system: () => string | undefined,
  extensions: ExtensionFactory[] = [],
  sandboxEnabled?: boolean,
  captureQuota?: (at: number | undefined) => void,
  projectInstructions = true,
  ptcRecovery = false,
  usage?: ProviderUsage,
  injected?: () => InjectedFacts | undefined,
  authorize?: ModelAuthorization,
  authorizeReference?: ModelAuthorization,
  beforeStream?: BeforeStream,
) {
  const names = tools.map((t) => t.name);
  if (sandboxEnabled) names.push(codemodeName);
  if (new Set(names).size !== names.length || names.some((name) => !/^[a-zA-Z_][\w-]*$/.test(name))) {
    throw new Error('工具名重复或无效');
  }
  const { modelRuntime, model, thinkingLevel } =
    await connectModelRuntime(config, captureQuota, usage, undefined, injected, authorize ?? authorizeReference, beforeStream);
  let session: AgentSession | undefined;
  let resourceLoader: ResourceLoader | undefined;
  try {
    const { id, provider, api, baseUrl, contextWindow, maxTokens } = model;
    const { timeoutMs = 90_000 } = config;
    const settingsManager = SettingsManager.inMemory(
      {
        httpIdleTimeoutMs: timeoutMs,
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 800, provider: { maxRetries: 0 } },
        compaction: {
          enabled: true,
          ...compactionTiming(contextWindow, maxTokens),
        },
      },
      { projectTrusted: false },
    );
    // Native Pi compaction uses a standalone summary prompt with cacheRetention "none".
    // The native summary always uses this session's current main model.
    const factories = [...extensions, ...(authorize ? [companionCompaction] : [])];
    if (sandboxEnabled) factories.push(friendCodemodeExtension(ptcRecovery));
    resourceLoader = await resources(system, factories, manager.getCwd(), projectInstructions);
    const created = await createAgentSession({
      cwd: manager.getCwd(),
      agentDir: manager.getSessionDir(),
      resourceLoader,
      modelRuntime,
      model,
      thinkingLevel,
      settingsManager,
      sessionManager: manager,
      tools: names,
      customTools: sandboxEnabled ? programmaticToolScope(tools) : tools,
    });
    session = created.session;
    if (factories.length) await session.bindExtensions({ mode: 'rpc' });
    if (sandboxEnabled) {
      const callable = session.getCallableToolNames();
      if (
        callable.length !== names.filter(callableFromCodemode).length ||
        callable.some((name) => !callableFromCodemode(name)) ||
        session.getToolDefinition(codemodeName)?.exposure !== 'model-only'
      )
        throw new Error('Pi 程序化工具范围不匹配');
    }
    if (
      created.modelFallbackMessage ||
      session.model?.provider !== provider ||
      session.model.id !== id ||
      session.model.api !== api ||
      session.model.baseUrl !== baseUrl ||
      session.thinkingLevel !== thinkingLevel ||
      session.getActiveToolNames().length !== names.length ||
      session.getAllTools().some((t) => !names.includes(t.name))
    ) {
      throw new Error('Pi 模型或工具与所选配置不匹配');
    }
    return session;
  } catch (error) {
    if (session) await disposeSession(session);
    else {
      resourceLoader?.getExtensions().runtime.invalidate();
      await modelRuntime.dispose();
    }
    throw error;
  }
}

// Pi disposes the agent, extensions and cache warmer. The injected runtime
// belongs to Friend and must be retired as well, including on model changes.
export async function disposeSession(session: AgentSession): Promise<void> {
  try {
    session.dispose();
  } finally {
    await session.modelRuntime.dispose();
  }
}
