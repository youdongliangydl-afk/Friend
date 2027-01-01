import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import electron from 'electron';
import { createModelAccounts } from './model-accounts';
import { companyKey } from './model-services';
import { createModelProfiles, type CredentialStorage } from './model-profiles';
import { configFromEnv, type OpenAIConfig } from './model-config';
import { readWebSettings, saveWebSettings, publicWebSettings } from '../web/config';
import type { WebSettings } from '../web/types';
import type { Action, Settings } from './shared';
import { defaultWorkPermission } from './work-permissions';
import { createPiResources } from './resources';
import type { McpReview, McpServerStatus } from '../mcp/types';

import { desktopPatch, desktopPrefs, type DesktopPreferences } from './preferences';
import {
  removeAgentProfile,
  resetAgentProfile,
  saveAgentProfile,
  validateAgentProfiles,
} from './agent-profiles';
type Preferences = Pick<Settings, 'defaultMode' | 'permission' | 'desktop' | 'personalization' | 'agents'>;
type SettingsAction = Extract<Action, { type: 'settings' | 'web' | 'model' | 'resource' | 'agentProfile' }>;

const defaults: Preferences = { defaultMode: 'steer', permission: defaultWorkPermission };

function validatePreferences(input: unknown): Partial<Preferences> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('设置无效');
  const patch = input as Partial<Preferences>;
  const result: Partial<Preferences> = {};
  if (patch.defaultMode !== undefined) {
    if (patch.defaultMode !== 'steer' && patch.defaultMode !== 'followUp')
      throw new Error('消息队列模式无效');
    result.defaultMode = patch.defaultMode;
  }
  if (patch.permission !== undefined) {
    if (!['ask', 'auto', 'allPermissions'].includes(patch.permission)) throw new Error('权限模式无效');
    result.permission = patch.permission;
  }
  if (patch.personalization !== undefined) {
    if (!patch.personalization) throw Error('个性化设置无效');
    const { instructions, about } = patch.personalization;
    if ([instructions, about].some((v) => typeof v !== 'string' || v.length > 4000 || v.includes('\0')))
      throw Error('个性化内容每项最多 4000 字');
    result.personalization = { instructions: instructions.trim(), about: about.trim() };
  }
  if (patch.desktop !== undefined) result.desktop = desktopPatch(patch.desktop);
  // Old preference files may still contain a summary. It is imported once by the memory store.
  return result;
}

function readPreferences(file: string): Preferences {
  try {
    const input = JSON.parse(readFileSync(file, 'utf8'));
    const patch = validatePreferences(input);
    // Legacy settings saved the resolved default alongside explicit choices.
    // Any stored permission must therefore take precedence over the new default.
    const prefs = { ...defaults, ...patch };
    return input.agents === undefined ? prefs : { ...prefs, agents: validateAgentProfiles(input.agents) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaults };
    throw new Error('无法读取 Friend 偏好设置');
  }
}

function writePreferences(dir: string, file: string, data: Preferences) {
  const temporary = `${file}.${randomUUID()}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temporary, file);
  } catch {
    rmSync(temporary, { force: true });
    throw new Error('无法保存 Friend 偏好设置');
  }
}

export function createPiSettings(
  dataDir: string,
  onChanged: () => void,
  options: {
    safeStorage?: CredentialStorage;
    env?: NodeJS.ProcessEnv;
    localArk?: OpenAIConfig;
    open?: (url:string)=>Promise<void>;
    renewed?: (id:string)=>void;
    expired?: (profileIds:string[])=>void;
  } = {},
) {
  const dir = join(dataDir, 'pi-settings');
  const file = join(dir, 'preferences.json');
  const resourceStore = createPiResources(join(dir, 'resources'));
  const desktopListeners = new Set<(patch: Partial<DesktopPreferences>) => void>();
  const modelServices = createModelProfiles({
    dataDir: dir,
    safeStorage: options.safeStorage ?? electron.safeStorage,
    defaultModel: options.localArk ?? configFromEnv(options.env),
    modelProxy: () => readPreferences(file).desktop?.modelProxy ?? '',
  });

  const accounts = createModelAccounts({
    dir, safeStorage:options.safeStorage??electron.safeStorage, withAccess:modelServices.withCredentialAccess,
    legacy:modelServices.listModelProfiles, open:options.open??(url=>electron.shell.openExternal(url)),
    changed:onChanged,renewed:options.renewed, expired:options.expired, proxy:()=>readPreferences(file).desktop?.modelProxy??'',
  });

  function web(): WebSettings {
    return readWebSettings(dir);
  }

  function get(): Settings {
    const publicWeb = publicWebSettings(web());
    const pluginCatalog = resourceStore.catalog();
    const skillLibrary = resourceStore.library();
    const resources = pluginCatalog && {
      skills: pluginCatalog.skills.map(({ name }) => name),
      servers: pluginCatalog.servers,
    };
    const accountView=accounts.snapshot();
    return {
      ...readPreferences(file),
      ...((options.open || accountView.services.length || accountView.locked || accountView.loading) && {modelAccounts:accountView}),
      profiles: accounts.profiles(modelServices.listModelProfiles().map((profile) => {
        // Keep the legacy unconfigured row shape while exposing configured model options and test status.
        const {
          id,
          model,
          baseUrl,
          locked,
          unlocking,
          active,
          source,
          provider,
          providerName,
          status,
          testedAt,
          testError,
          api,
          thinkingMode,
          reasoningEffort,
          reasoningEffortLevels,
          disableThinking,
          contextWindow,
          maxOutputTokens,
          timeoutMs,
          outputTokenField,
          supportsImages,
          headers,
        } = profile;
        const advanced =
          profile.api !== undefined || profile.thinkingMode !== undefined || provider !== 'openai-compatible';
        return {
          id,
          model,
          baseUrl,
          locked: Boolean(locked),
          ...(unlocking && { unlocking }),
          active,
          ...Object.fromEntries(
            Object.entries({
              api,
              thinkingMode,
              reasoningEffort,
              reasoningEffortLevels,
              disableThinking,
              contextWindow,
              maxOutputTokens,
              timeoutMs,
              outputTokenField,
              supportsImages,
              headers,
            }).filter(([, value]) => value !== undefined),
          ),
          ...(advanced && { provider }),
          ...(providerName && { providerName }),
          ...(source==='environment' && options.localArk && {modelLabel:'DeepSeek-V4.1-Flash · 300万 TPM',providerName:'Ark'}),
          ...((advanced || status !== 'untested' || source === 'environment') && { status }),
          ...(testedAt && { testedAt }),
          ...(testError && { testError }),
        };
      })),
      webProvider: publicWeb.provider,
      webConfigured: publicWeb.provider === 'duckduckgo' || publicWeb.hasKey,
      ...(resources && { resources }),
      ...(skillLibrary.length && { skillLibrary }),
      ...(pluginCatalog && { pluginCatalog }),
    };
  }

  // Model profiles resolve only from the authorized in-memory key cache.
  // Explicit session bindings must still exist even if the default has changed.
  function model(modelId?: string): OpenAIConfig {
    const accountStatus=accounts.snapshot();
    if(accountStatus.locked||accountStatus.loading)throw Error('模型账号尚未解锁，请在模型服务中检查。');
    const profiles = accounts.profiles(modelServices.listModelProfiles());
    const profile =
      modelId === undefined
        ? profiles.find((item) => item.active)
        : profiles.find((item) => item.id === modelId);
    if (!profile)
      throw new Error(modelId === undefined ? '请先在设置中配置模型' : '所选模型不可用，请重新选择');
    if(!profile.accountId && accounts.snapshot().services.some(i=>i.company===companyKey(profile.provider,profile.baseUrl)))
      throw Error('该服务已有账号绑定，请在模型服务中重新选择。');
    const config = accounts.resolve(profile.id)??modelServices.resolveSelectedModel({ profileId: profile.id });
    const proxy = desktopPrefs(readPreferences(file)).modelProxy;
    return { ...config, ...(proxy && { modelProxy: proxy }) };
  }

  async function act(
    action: SettingsAction,
  ): Promise<{ message?: string; models?: string[]; mcp?: McpServerStatus[]; review?: McpReview }> {
    let message: string;
    switch (action.type) {
      case 'settings': {
        if (Object.hasOwn(action.patch, 'memory')) throw Error('请在个性化中编辑已有记忆');
        const before = readPreferences(file),
          patch = validatePreferences(action.patch);
        const next = { ...before, ...patch };
        const advisorId = patch.desktop?.advisorProfileId;
        if (advisorId && !get().profiles.some(p => p.id === advisorId && !p.locked))
          throw Error('模型暂不可用，请在模型设置中检查配置或重新测试。');
        if (patch.desktop) next.desktop = { ...before.desktop, ...patch.desktop };
        writePreferences(dir, file, next);
        if (patch.desktop) for (const listener of desktopListeners) listener(patch.desktop);
        message = '偏好设置已保存';
        break;
      }
      case 'agentProfile': {
        const current = get();
        let agents;
        switch (action.op) {
          case 'save':
            agents = saveAgentProfile(current, action.agent);
            message = 'Agent 已保存';
            break;
          case 'remove':
            agents = removeAgentProfile(current, action.id);
            message = 'Agent 已删除';
            break;
          case 'reset':
            agents = resetAgentProfile(current, action.id);
            message = 'Agent 已恢复默认';
            break;
          default:
            throw new Error('不支持的 Agent 操作');
        }
        writePreferences(dir, file, { ...readPreferences(file), agents });
        break;
      }
      case 'web':
        saveWebSettings(dir, action);
        message = '联网设置已保存';
        break;
      case 'resource':
        switch (action.op) {
          case 'toggleSkill':
            resourceStore.toggleSkill(action.name, action.hash, action.enabled);
            message = action.enabled ? '技能已启用' : '技能已停用';
            break;
          case 'installSkill':
            resourceStore.installSkill(action.value, action.expectedHash);
            message = 'Skill 已安装';
            break;
          case 'removeSkill':
            resourceStore.removeSkill(action.value, action.expectedHash);
            message = 'Skill 已移除';
            break;
          case 'previewMcp':
            return { review: resourceStore.previewMcp(action.value, action.replace) };
          case 'applyMcp':
            resourceStore.applyMcp(action.value, action.reviewId, action.confirmReplace);
            message = 'MCP 配置已保存';
            break;
          case 'saveMcp':
            resourceStore.saveMcp(action.value);
            message = 'MCP 配置已保存';
            break;
          case 'testMcp': {
            const mcp = await resourceStore.testMcp();
            const failed = mcp.filter((server) => server.status === 'failed').length;
            if (!mcp.length) message = '没有可测试的 MCP 服务';
            else if (failed)
              message = `已测试 ${mcp.length} 个 MCP 服务：${mcp.length - failed} 个连接成功，${failed} 个失败`;
            else message = `已测试 ${mcp.length} 个 MCP 服务：全部连接成功`;
            return { mcp, message };
          }
          default:
            throw new Error('不支持的资源操作');
        }
        break;
      case 'model': {
        const prior=modelServices.listModelProfiles().find(p=>p.id===action.profileId);
        const destination=action.baseUrl?.trim()||prior?.baseUrl;
        if(action.provider==='friend-mmx')throw Error('请通过 MiniMax 官方工具连接套餐。');
        if(action.provider==='friend-chatgpt')throw Error('请在模型服务中使用 ChatGPT 套餐授权。');
        if(destination && action.op!=='remove' && accounts.snapshot().services.some(i=>i.company===companyKey(action.provider??prior?.provider,destination)))
          throw Error('该服务已绑定账号，请在模型服务中管理该连接。');
        const input = { ...action, id: action.profileId };
        if (action.op === 'listModels') return { models: await modelServices.listModels(input) };
        if (action.op === 'testDraft') {
          await modelServices.testDraft(input);
          return { message: '连接测试通过' };
        }
        if (action.op === 'connect' || action.op === 'importEnvironment') {
          await modelServices.connectDefault(
            action.op === 'importEnvironment'
              ? 'environment'
              : {
                  ...action,
                  baseUrl: action.baseUrl?.trim() ?? '',
                  model: action.model?.trim() ?? '',
                  apiKey: action.apiKey?.trim() ?? '',
                },
          );
          onChanged();
          return { message: '连接成功，已保存为默认模型' };
        }
        if (action.op === 'save' || action.op === 'testAndSave') {
          if (action.profileId === 'environment') throw new Error('请通过环境变量配置此型号');
          const previous = action.profileId
            ? modelServices.listModelProfiles().find((profile) => profile.id === action.profileId)
            : undefined;
          if (action.op === 'testAndSave' || previous?.status === 'passed') {
            await modelServices.testAndSave(input);
            message = '连接测试通过，型号已保存';
            break;
          }
          await modelServices.saveProfile(input);
          message = '型号已保存，请测试连接后选择';
          break;
        }
        const id = action.profileId;
        if (!id || !modelServices.listModelProfiles().some((profile) => profile.id === id)) {
          throw new Error('找不到所选型号');
        }
        switch (action.op) {
          case 'select':
            modelServices.selectModelProfile(id);
            message = '默认型号已更新';
            break;
          case 'test': {
            const result = await modelServices.testModelProfile(id);
            if (result.status !== 'passed') {
              onChanged();
              throw new Error(result.testError ?? '连接测试失败');
            }
            message = '连接测试通过，型号可用';
            break;
          }
          case 'remove':
            if (id === 'environment') throw new Error('请通过环境变量管理此型号');
            modelServices.removeModelProfile(id);
            message = '型号已移除';
            break;
          default:
            throw new Error('不支持的模型操作');
        }
        break;
      }
      default:
        throw new Error('不支持的设置操作');
    }
    onChanged();
    return { message };
  }

  return {
    ready: Promise.all([modelServices.ready,accounts.ready]),
    account:accounts.act,
    reportAccountUsage:accounts.report,
    desktop: () => readPreferences(file).desktop ?? {},
    get,
    act,
    model,
    web,
    resources: resourceStore.read,
    selectedSkill: resourceStore.selectedSkill,
    skillDetail: resourceStore.skillDetail,
    checkRecipe: resourceStore.checkRecipe,
    saveRecipe: resourceStore.saveRecipe,
    subscribe(listener: (patch: Partial<DesktopPreferences>) => void) {
      desktopListeners.add(listener);
      return () => {
        desktopListeners.delete(listener);
      };
    },
    pauseCredentialAccess: modelServices.pauseCredentialAccess,
    resumeCredentialAccess: modelServices.resumeCredentialAccess,
    async close() {
      resourceStore.close();
      await accounts.dispose();
      await modelServices.dispose();
    },
  };
}
