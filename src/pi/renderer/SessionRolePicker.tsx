import { useState } from 'react';
import { getAgentProfiles } from '../agent-profiles';
import type { Action, Session, Settings, View } from '../shared';
import { agentUsable, roleAssignable, roleBlockReason } from './session-role-model';
import './session-role.css';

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
  const agents = getAgentProfiles(settings);
  const current = session.agent?.id ?? '';
  const reason = roleBlockReason(session, view);
  const disabled = !!reason || busy;

  async function change(agentId: string) {
    if (disabled || agentId === current) return;
    setBusy(true);
    setNotice(undefined);
    try {
      // The host owns this action; the UI only reports its outcome.
      const result = await act({ type: 'sessionRole', id: session.id, agentId });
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
        title={reason ?? '从下一轮起由所选角色接续本会话；历史消息的归属不变'}
        value={current}
        disabled={disabled}
        onChange={(event) => void change(event.target.value)}
      >
        <option value="" disabled>
          默认助理
        </option>
        {agents.map((agent) => {
          const usable = agentUsable(settings, agent);
          return (
            <option key={agent.id} value={agent.id} disabled={!usable}>
              {agent.name}
              {usable ? '' : '（不可用）'}
            </option>
          );
        })}
        {current && !agents.some((agent) => agent.id === current) && (
          <option value={current} disabled>
            {session.agent?.name ?? current}（已移除）
          </option>
        )}
      </select>
      {notice && (
        <span className={'pi-role-notice' + (notice.error ? ' is-error' : '')} role={notice.error ? 'alert' : 'status'}>
          {notice.text}
        </span>
      )}
    </span>
  );
}
