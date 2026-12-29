import type { Profile, Settings } from './shared';
import { modelReadinessMessage } from './review-interruption';
import { thinkingChoices } from './session-thinking';

export interface AgentProfile {
  id: string;
  name: string;
  prompt: string;
  pinned: boolean;
  /** Applies when inviting this role. An absent scope keeps legacy roles available everywhere. */
  workspace?: string;
  disabled?: boolean;
  builtin?: boolean;
  profileId?: string;
  choice?: string;
}

const defaults: ReadonlyArray<AgentProfile> = [
  {
    id: 'explore',
    name: 'Explore',
    prompt:
      '负责探索和调查。先确认问题与范围，再有目的地搜索、阅读和比对已有信息。把事实、推断与待确认事项分开，提供可追溯的依据和简明结论。',
    pinned: false,
    builtin: true,
  },
  {
    id: 'worker',
    name: 'Worker',
    prompt:
      '负责执行和交付。理解目标与验收条件，按已有工作区的约定执行任务，并验证实际结果。遇到阻碍时说明影响和已完成的工作，交付清晰可复用的成果。',
    pinned: false,
    builtin: true,
  },
  {
    id: 'verifier',
    name: 'Verifier',
    prompt:
      '负责独立核验。按照明确的验收条件检查证据，必要时复现实验或检查结果。指出可复现的问题和缺失的证据，并区分已通过、未通过与无法验证的项目。',
    pinned: false,
    builtin: true,
  },
];

export function defaultAgentProfiles() {
  return defaults.map((agent) => ({ ...agent }));
}

export function getAgentProfiles(settings: Pick<Settings, 'agents'>): AgentProfile[] {
  return settings.agents ?? defaultAgentProfiles();
}

const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const validOptional = (value: unknown) =>
  typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\s\0]/.test(value);

function normalize(input: unknown): AgentProfile {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('无效的 Agent 配置');
  const row = input as Partial<AgentProfile>;
  if (typeof row.id !== 'string' || !idPattern.test(row.id)) throw Error('Agent ID 无效');
  if (
    typeof row.name !== 'string' ||
    !row.name.trim() ||
    row.name.trim().length > 80 ||
    /[\x00-\x1f\x7f]/.test(row.name)
  )
    throw Error('Agent 名称需为 1–80 个字符');
  if (
    typeof row.prompt !== 'string' ||
    !row.prompt.trim() ||
    row.prompt.length > 20000 ||
    row.prompt.includes('\0')
  )
    throw Error('系统提示词需为 1–20000 个字符');
  if (typeof row.pinned !== 'boolean') throw Error('Agent 置顶状态无效');
  if (row.disabled !== undefined && typeof row.disabled !== 'boolean') throw Error('角色启用状态无效');
  if (row.workspace !== undefined && (
    typeof row.workspace !== 'string' || !row.workspace.startsWith('/') || row.workspace.length > 4096 ||
    row.workspace.includes('\0') || row.workspace.split('/').slice(1).some(part => !part || part === '.' || part === '..')
  )) throw Error('角色适用项目无效');
  if (row.profileId !== undefined && !validOptional(row.profileId)) throw Error('Agent 模型无效');
  if (row.choice !== undefined && (!validOptional(row.choice) || !row.profileId))
    throw Error('Agent 思考模式无效');
  const builtin = defaults.some((agent) => agent.id === row.id);
  if (row.builtin !== undefined && row.builtin !== builtin) throw Error('无法更改 Agent 内置属性');
  if (
    Object.keys(row).some(
      (key) => !['id', 'name', 'prompt', 'pinned', 'builtin', 'profileId', 'choice', 'workspace', 'disabled'].includes(key),
    )
  )
    throw Error('包含不支持的 Agent 配置项');
  return {
    id: row.id,
    name: row.name.trim(),
    prompt: row.prompt.trim(),
    pinned: row.pinned,
    ...(builtin && { builtin: true }),
    ...(row.disabled && { disabled: true }),
    ...(row.workspace && { workspace: row.workspace }),
    ...(row.profileId && { profileId: row.profileId }),
    ...(row.choice && { choice: row.choice }),
  };
}

function verifyNames(agents: AgentProfile[]) {
  const seen = new Set<string>();
  for (const agent of agents) {
    const key = nameKey(agent.name);
    if (seen.has(key) || defaults.some((item) => item.id !== agent.id && nameKey(item.name) === key))
      throw Error('Agent 名称已存在');
    seen.add(key);
  }
}

/** Persisted bindings may be stale after a model is removed or locked. Validate shape independently. */
export function validateAgentProfiles(input: unknown): AgentProfile[] {
  if (!Array.isArray(input) || input.length > 100) throw Error('Agent 列表无效');
  const agents = input.map(normalize);
  const ids = new Set(agents.map((agent) => agent.id));
  if (ids.size !== agents.length || defaults.some((agent) => !ids.has(agent.id)))
    throw Error('Agent 列表无效');
  verifyNames(agents);
  return agents;
}

export function agentModelAvailable(profile?: Profile): profile is Profile {
  return Boolean(
    profile &&
      !profile.locked && !profile.unlocking &&
      (profile.active || profile.accountId || profile.id === 'environment' || profile.status === 'passed'),
  );
}

function checkModel(settings: Pick<Settings, 'profiles'>, agent: AgentProfile, forSession: boolean) {
  if (!agent.profileId && !forSession) return;
  const profile = settings.profiles.find((profile) =>
    agent.profileId ? profile.id === agent.profileId : profile.active,
  );
  if (!agentModelAvailable(profile)) throw Error('Agent 的' + modelReadinessMessage(profile));
  if (agent.choice && !thinkingChoices(profile).includes(agent.choice))
    throw Error('Agent 的思考模式不可用，请重新选择');
}

export function roleAvailableIn(agent: AgentProfile, workspace?: string) {
  return !agent.disabled && (!agent.workspace || agent.workspace === workspace);
}

/** Resolve a saved template at conversation creation, using only the configured model profiles. */
export function resolveAgentProfile(settings: Settings, id: string, workspace?: string): AgentProfile {
  const agent = getAgentProfiles(settings).find((item) => item.id === id);
  if (!agent) throw Error('找不到 Agent');
  if (agent.disabled) throw Error('该角色已停用，请在协作角色中重新启用。');
  if (!roleAvailableIn(agent, workspace)) throw Error('该角色不适用于此项目，请核对角色的适用项目。');
  checkModel(settings, agent, true);
  // Project selection is not a permission or an instruction to the model.
  const { workspace: _scope, disabled: _disabled, ...snapshot } = agent;
  return snapshot;
}

export function saveAgentProfile(settings: Settings, input: unknown): AgentProfile[] {
  const agent = normalize(input);
  const agents = getAgentProfiles(settings);
  const previous = agents.find((item) => item.id === agent.id);
  // Template visibility and scope remain editable even if the bound model has become unavailable.
  const sameBinding =
    previous &&
    previous.name === agent.name &&
    previous.prompt === agent.prompt &&
    previous.profileId === agent.profileId &&
    previous.choice === agent.choice;
  if (!sameBinding) checkModel(settings, agent, false);
  return validateAgentProfiles(
    agents.some((item) => item.id === agent.id)
      ? agents.map((item) => (item.id === agent.id ? agent : item))
      : [...agents, agent],
  );
}

export function removeAgentProfile(settings: Settings, id: string): AgentProfile[] {
  const agents = getAgentProfiles(settings);
  const target = agents.find((agent) => agent.id === id);
  if (!target) throw Error('找不到 Agent');
  if (target.builtin) throw Error('内置 Agent 可以恢复默认设置');
  return agents.filter((agent) => agent.id !== id);
}

export function resetAgentProfile(settings: Settings, id: string): AgentProfile[] {
  const original = defaults.find((agent) => agent.id === id);
  if (!original) throw Error('只有内置 Agent 可以恢复默认设置');
  return validateAgentProfiles(
    getAgentProfiles(settings).map((agent) => (agent.id === id ? {
      ...original,
      // Restoring the built-in instructions must not silently re-enable or broaden a role.
      ...(agent.disabled && { disabled: true }),
      ...(agent.workspace && { workspace: agent.workspace }),
    } : agent)),
  );
}

const builtinSummary: Record<string, [string, string]> = {
  explore: ['探索', '查找并比对资料，区分事实、推断和待确认事项。'],
  worker: ['执行', '按要求完成任务，交付结果并说明改动。'],
  verifier: ['核验', '按验收条件检查证据，指出未通过或无法验证的部分。'],
};

export function describeAgent(agent: AgentProfile) {
  const original = defaults.find((entry) => entry.id === agent.id);
  const summary = original && builtinSummary[agent.id];
  const standard = original?.prompt === agent.prompt;
  return {
    name: original?.name === agent.name && summary ? summary[0] : agent.name,
    subtitle: original?.name === agent.name && summary ? original.name : '',
    description: standard && summary ? summary[1] : agent.prompt.replace(/\s+/g, ' ').slice(0, 120),
  };
}

export function agentFields(settings: Pick<Settings, 'agents'>) {
  return getAgentProfiles(settings).map((agent) => ({
    section: 'Agents' as const,
    label: agent.name,
    anchor: `agent-${agent.id}`,
    terms: 'Agent 模板 角色 智能体 ' + agent.name + ' ' + describeAgent(agent).name,
  }));
}
