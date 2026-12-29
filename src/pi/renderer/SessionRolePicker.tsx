import { useState } from 'react';
import { agentModelAvailable, defaultAgentProfiles, getAgentProfiles, roleAvailableIn, type AgentProfile } from '../agent-profiles';
import type { Action, Session, Settings, View } from '../shared';
import { agentUsable, roleAssignable, roleBlockReason } from './session-role-model';
import './session-role.css';

const roles: Record<string, [string, string]> = {
  explore: ['探索助理', '查找资料，梳理项目现状'],
  worker: ['执行助理', '按要求完成具体任务'],
  verifier: ['核验助理', '对照要求检查结果和遗漏'],
};
const presets = defaultAgentProfiles();

function roleDetails(agent: AgentProfile) {
  const preset = presets.find(item => item.id === agent.id);
  if (!preset || !roles[agent.id] || preset.name !== agent.name || preset.prompt !== agent.prompt)
    return { title: agent.name, description: '使用自定义角色说明' };
  const [title, description] = roles[agent.id];
  return { title: title + '  ' + agent.name, description };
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
      <span className="pi-role-label" title={'当前会话使用创建时的 ' + session.agent.name + ' 提示词'}>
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
        title={reason ?? '会话角色从下一轮生效，权限和审批规则不变'}
        aria-description={reason ?? '切换角色不改变权限和审批规则。恢复通用助理时使用默认模型。'}
        value={current}
        disabled={disabled}
        onChange={(event) => void change(event.target.value)}
      >
        <optgroup label="会话角色　　下一轮生效">
          <option value="" disabled={!!current && !canRestore} data-role="general"
            data-description={current && !canRestore
              ? defaultModel?.unlocking ? '正在恢复默认模型连接' : '请在模型设置中测试连接或编辑默认模型'
              : '处理日常问答和综合任务'}>
            {current ? '恢复通用助理' : '通用助理'}
          </option>
          {agents.map((agent) => {
            const usable = agentUsable(settings, agent);
            const recovering = (agent.profileId
              ? settings.profiles.find(profile => profile.id === agent.profileId)
              : defaultModel)?.unlocking;
            const { title, description } = roleDetails(agent);
            return (
              <option key={agent.id} value={agent.id} disabled={!usable}
                data-role={agent.id} data-description={description} aria-label={title + '，' + description}>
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
