import { getAgentProfiles, resolveAgentProfile, roleAvailableIn } from './agent-profiles';
import type { Settings } from './shared';

// The model can select only a saved id. Never expose the role prompt or connection settings
// through delegated tool discovery, or accept instructions/permissions in place of the id.
export function delegationProfiles(settings: Settings, workspace?: string) {
  return getAgentProfiles(settings).filter(agent => roleAvailableIn(agent, workspace)).map(({ id, name, profileId }) => ({ id, name, profileId }));
}
export function delegationProfile(settings: Settings, args: Record<string, unknown>, fallback?: string, workspace?: string) {
  if (args.agentId === undefined) return;
  if (typeof args.agentId !== 'string') throw Error('无效的 Agent 标识');
  const target = args.profileId ?? fallback;
  const profiles = target
    ? settings.profiles.map((p) => ({ ...p, active: p.id === target }))
    : settings.profiles;
  const agent = resolveAgentProfile({ ...settings, profiles }, args.agentId, workspace);
  if (agent.profileId && args.profileId !== undefined && agent.profileId !== args.profileId)
    throw Error('所选 Agent 已绑定其他模型。请使用该 Agent 的原有绑定或单独指定模型。');
  return agent;
}
