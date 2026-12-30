import { useState } from 'react';
import { agentModelAvailable, defaultAgentProfiles, getAgentProfiles, roleAvailableIn, type AgentProfile } from '../agent-profiles';
import type { Action, Session, Settings, View } from '../shared';
import { agentUsable, roleAssignable, roleBlockReason } from './session-role-model';
import './session-role.css';

const roles: Record<string, string> = {
  explore: '探索助理',
  worker: '执行助理',
  verifier: '核验助理',
};
const presets = defaultAgentProfiles();

function roleTitle(agent: AgentProfile) {
  const preset = presets.find(item => item.id === agent.id);
  if (!preset || !roles[agent.id] || preset.name !== agent.name || preset.prompt !== agent.prompt)
    return agent.name;
  return roles[agent.id] + '  ' + agent.name;
}

type Props = {
  session: Session;
  view?: View;
  settings: Settings;
  act: (action: Action) => Promise<{ id?: string; message?: string }>;
};

/**
 * Main Agent of one ordinary session, shown next to the session title. It only
 * presents the switch: the host re-checks eligibility and applies it from the
 * next round, without touching history or any permission.
 */
export function SessionRolePicker({ session, view, settings, act }: Props) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  if (!roleAssignable(session)) {
    return session.agent ? (
      <span className="pi-role-label">
        {session.agent.name}
      </span>
    ) : null;
  }
  const agents = getAgentProfiles(settings).filter(agent => roleAvailableIn(agent, session.workspace));
  const defaultModel = settings.profiles.find(profile => profile.active);
  const canRestore = agentModelAvailable(defaultModel) && !defaultModel.unlocking;
  const current = session.agent?.id ?? '';
  const reason = roleBlockReason(session, view);
  const disabled = !!reason || busy;

  async function change(agentId: string) {
    if (disabled || agentId === current) return;
    setBusy(true);
    setNotice(undefined);
    try {
      // The host owns this action; the UI only reports its outcome.
      const result = await act({ type: 'sessionRole', id: session.id, agentId: agentId || null });
      if (result?.message) setNotice({ text: result.message });
    } catch (error) {
      setNotice({ text: String(error).replace(/^.*Error: /, ''), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="pi-role-picker">
      <select
        aria-label="会话主 Agent"
        title={reason}
        aria-description={reason}
        value={current}
        disabled={disabled}
        onChange={(event) => void change(event.target.value)}
      >
        <optgroup label="会话角色　　下一轮生效">
          <option value="" disabled={!!current && !canRestore} data-role="general"
            data-description={current && !canRestore
              ? defaultModel?.unlocking ? '正在恢复默认模型连接' : '请在模型设置中测试连接或编辑默认模型'
              : undefined}>
            {current ? '恢复通用助理' : '通用助理'}
          </option>
          {agents.map((agent) => {
            const usable = agentUsable(settings, agent);
            const recovering = (agent.profileId
              ? settings.profiles.find(profile => profile.id === agent.profileId)
              : defaultModel)?.unlocking;
            const title = roleTitle(agent);
            return (
              <option key={agent.id} value={agent.id} disabled={!usable}
                data-role={agent.id}>
                {title}{recovering ? '（恢复中）' : usable ? '' : '（不可用）'}
              </option>
            );
          })}
          {current && !agents.some((agent) => agent.id === current) && (
            <option value={current} disabled>
              {session.agent?.name ?? current}（{getAgentProfiles(settings).some(item => item.id === current) ? '原角色快照' : '已移除'}）
            </option>
          )}
        </optgroup>
      </select>
      {notice && (
        <span className={'pi-role-notice' + (notice.error ? ' is-error' : '')} role={notice.error ? 'alert' : 'status'}>
          {notice.text}
        </span>
      )}
    </span>
  );
}
