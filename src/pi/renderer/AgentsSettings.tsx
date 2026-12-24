import { useEffect, useState, type FormEvent } from 'react';
import { agentModelAvailable, getAgentProfiles, type AgentProfile } from '../agent-profiles';
import { thinkingChoices } from '../session-thinking';
import type { Action, Settings } from '../shared';
import { Icon } from '../../renderer/Icons';
import { aliasKey, choiceNames, modelProvider, modelReasoning, readAliases } from './profile-labels';
import './agents-settings.css';

type Props = {
  settings: Settings;
  act: typeof window.friendPi.act;
  onStartAgent: (id: string) => void;
  searchAnchor?: string;
  searchSerial?: number;
};

export function AgentsSettings({ settings, act, onStartAgent, searchAnchor, searchSerial }: Props) {
  const agents = getAgentProfiles(settings);
  const [draft, setDraft] = useState<AgentProfile>(() => ({
    ...(agents.find((agent) => `agent-${agent.id}` === searchAnchor) ?? agents[0]),
  }));
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const persisted = agents.find((agent) => agent.id === draft.id);
  const dirty = JSON.stringify(draft) !== JSON.stringify(persisted);
  const model = settings.profiles.find((profile) =>
    draft.profileId ? profile.id === draft.profileId : profile.active,
  );
  const choices = model && draft.profileId ? thinkingChoices(model) : [];
  const aliases = readAliases();
  const modelName = (profile: Settings['profiles'][number]) => aliases[aliasKey(profile)] || profile.model;
  const usable = agentModelAvailable(model) && (!draft.choice || choices.includes(draft.choice));
  const saveable = !!draft.name.trim() && !!draft.prompt.trim() && (!draft.profileId || usable);
  const ordered = [...agents].sort((left, right) => Number(right.pinned) - Number(left.pinned));

  function select(agent: AgentProfile) {
    setDraft({ ...agent });
    setNotice(undefined);
    setConfirmDelete(false);
  }

  useEffect(() => {
    const target = getAgentProfiles(settings).find((agent) => `agent-${agent.id}` === searchAnchor);
    if (target) select(target);
  }, [searchAnchor, searchSerial]);

  async function perform(action: Action, done: () => void) {
    if (busy) return false;
    setBusy(true);
    setNotice(undefined);
    try {
      const result = await act(action);
      done();
      if (result.message) setNotice({ text: result.message });
      return true;
    } catch (error) {
      setNotice({ text: String(error).replace(/^.*Error: /, ''), error: true });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function update(patch: Partial<AgentProfile>) {
    setDraft((current) => ({ ...current, ...patch }));
    setConfirmDelete(false);
  }

  function create() {
    select({ id: crypto.randomUUID(), name: '', prompt: '', pinned: false });
  }

  function save() {
    const agent: AgentProfile = {
      id: draft.id,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      pinned: draft.pinned,
      ...(draft.builtin && { builtin: true }),
      ...(draft.profileId && { profileId: draft.profileId }),
      ...(draft.choice && { choice: draft.choice }),
    };
    return perform({ type: 'agentProfile', op: 'save', agent }, () => setDraft(agent));
  }

  async function openDraft() {
    if (!dirty || (await save())) onStartAgent(draft.id);
  }

  function pin(agent: AgentProfile) {
    const next = { ...agent, pinned: !agent.pinned };
    void perform({ type: 'agentProfile', op: 'save', agent: next }, () => {
      setDraft((current) => (current.id === next.id ? { ...current, pinned: next.pinned } : current));
    });
  }

  return (
    <div className="pref-agents" aria-label="Agent 模板设置">
      <div className="pref-agents-list">
        <div className="pref-agents-heading">
          <h2>全部 Agent</h2>
          <button className="pi-button" aria-label="新建 Agent" disabled={busy} onClick={create}>
            <Icon name="plus" size={15} /> 新建
          </button>
        </div>
        <div className="pref-agents-rows">
          {ordered.map((agent) => (
            <div className="pref-agent-row" key={agent.id} data-pref-anchor={`agent-${agent.id}`}>
              <button
                className="pref-agent-select"
                aria-current={draft.id === agent.id ? 'true' : undefined}
                disabled={busy}
                onClick={() => select(agent)}
              >
                <Icon
                  name={agent.id === 'explore' ? 'search' : agent.id === 'verifier' ? 'shield' : 'agent'}
                  size={17}
                />
                <span>{agent.name}</span>
              </button>
              <button
                className="pref-agent-icon"
                title={agent.pinned ? '取消置顶' : '置顶'}
                aria-label={`${agent.pinned ? '取消置顶' : '置顶'} ${agent.name}`}
                aria-pressed={agent.pinned}
                disabled={busy}
                onClick={() => pin(agent)}
              >
                <Icon name="pin" size={15} />
              </button>
              <button
                className="pref-agent-icon"
                title={`和 ${agent.name} 对话`}
                aria-label={`和 ${agent.name} 对话`}
                disabled={
                  busy ||
                  !settings.profiles.some(
                    (profile) =>
                      agentModelAvailable(profile) &&
                      (agent.profileId ? profile.id === agent.profileId : profile.active) &&
                      (!agent.choice || thinkingChoices(profile).includes(agent.choice)),
                  )
                }
                onClick={() => onStartAgent(agent.id)}
              >
                <Icon name="chat" size={16} />
              </button>
            </div>
          ))}
          {!persisted && (
            <div className="pref-agent-row">
              <span className="pref-agent-select" aria-current="true">
                <Icon name="agent" size={17} />
                {draft.name || '新 Agent'}
              </span>
            </div>
          )}
        </div>
      </div>
      <form
        className="pref-agent-editor"
        aria-label="编辑 Agent"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="pref-agents-heading">
          <h2>{persisted ? '编辑 Agent' : '创建 Agent'}</h2>
          <span className="pi-settings-hint">{draft.builtin ? '内置模板' : '自定义模板'}</span>
        </div>
        <label>
          名称
          <input
            aria-label="Agent 名称"
            required
            maxLength={80}
            value={draft.name}
            disabled={busy}
            placeholder="输入名称"
            onChange={(event) => update({ name: event.target.value })}
          />
        </label>
        <label>
          模型
          <select
            aria-label="Agent 模型"
            value={draft.profileId ?? ''}
            disabled={busy}
            onChange={(event) => update({ profileId: event.target.value || undefined, choice: undefined })}
          >
            <option value="">
              跟随默认模型
              {settings.profiles.find((profile) => profile.active)
                ? ' · ' + modelName(settings.profiles.find((profile) => profile.active)!)
                : ''}
            </option>
            {draft.profileId && !model && (
              <option value={draft.profileId} disabled>
                模型已移除，请重新选择
              </option>
            )}
            {settings.profiles.map((profile) => (
              <option key={profile.id} value={profile.id} disabled={!agentModelAvailable(profile)}>
                {modelName(profile)}
                {settings.profiles.some(
                  (other) => other.id !== profile.id && modelName(other) === modelName(profile),
                )
                  ? ' · ' + modelProvider(profile)
                  : ''}
                {!agentModelAvailable(profile) ? '（不可用）' : ''}
              </option>
            ))}
          </select>
          {!usable && <small className="pi-settings-hint">请在模型设置中配置、测试或解锁可用模型。</small>}
        </label>
        <label>
          思考模式
          <select
            aria-label="Agent 思考模式"
            value={draft.choice ?? ''}
            disabled={busy || !draft.profileId || !choices.length}
            onChange={(event) => update({ choice: event.target.value || undefined })}
          >
            <option value="">跟随模型{modelReasoning(model) ? ' · ' + modelReasoning(model) : ''}</option>
            {choices.map((choice) => (
              <option key={choice} value={choice}>
                {choiceNames[choice] ?? choice}
              </option>
            ))}
            {draft.choice && !choices.includes(draft.choice) && (
              <option value={draft.choice} disabled>
                档位已失效
              </option>
            )}
          </select>
        </label>
        <label>
          系统提示词
          <textarea
            aria-label="Agent 系统提示词"
            required
            maxLength={20000}
            value={draft.prompt}
            disabled={busy}
            rows={8}
            placeholder="定义 Agent 的角色、工作方法和交付要求"
            onChange={(event) => update({ prompt: event.target.value })}
          />
        </label>
        <small className="pi-settings-hint">模板对新建会话生效。工具操作仍遵守当前会话的权限设置。</small>
        {notice && (
          <p
            className={'pi-settings-notice' + (notice.error ? ' is-error' : '')}
            role={notice.error ? 'alert' : 'status'}
          >
            {notice.text}
          </p>
        )}
        {confirmDelete && (
          <div className="pi-settings-remove-confirm">
            <span>删除 {persisted?.name}？</span>
            <button
              className="pi-button"
              type="button"
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
            >
              取消
            </button>
            <button
              className="pi-button pi-settings-danger"
              type="button"
              disabled={busy}
              onClick={() =>
                void perform({ type: 'agentProfile', op: 'remove', id: draft.id }, () =>
                  select(agents.find((agent) => agent.id !== draft.id)!),
                )
              }
            >
              确认删除
            </button>
          </div>
        )}
        <div className="pref-agent-actions">
          {draft.builtin && (
            <button
              className="pi-button"
              type="button"
              disabled={busy}
              onClick={() =>
                void perform({ type: 'agentProfile', op: 'reset', id: draft.id }, () => {
                  // Select the original role while the refreshed settings snapshot renders.
                  const original = getAgentProfiles({}).find((agent) => agent.id === draft.id)!;
                  select(original);
                })
              }
            >
              恢复默认
            </button>
          )}
          {persisted && !draft.builtin && (
            <button
              className="pi-button pi-settings-danger"
              type="button"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              删除
            </button>
          )}
          <div className="pref-agent-submit">
            <button className="pi-button" type="submit" disabled={busy || !saveable || !dirty}>
              保存
            </button>
            <button
              className="pi-button pi-primary"
              type="button"
              disabled={busy || !saveable || !usable}
              onClick={() => void openDraft()}
            >
              <Icon name="chat" size={16} /> 和他对话
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
