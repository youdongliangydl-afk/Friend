import { useEffect, useState, type FormEvent } from 'react';
import { agentModelAvailable, describeAgent, getAgentProfiles, type AgentProfile } from '../agent-profiles';
import { thinkingChoices } from '../session-thinking';
import type { Action, Session, Settings } from '../shared';
import { roleAssignable, roleSessions, sessionStatusLabel } from './session-role-model';
import { Icon } from '../../renderer/Icons';
import { aliasKey, choiceNames, modelProvider, modelReasoning, readAliases } from './profile-labels';
import './agents-settings.css';
import './agent-overview.css';

type Props = {
  settings: Settings;
  act: typeof window.friendPi.act;
  onStartAgent: (id: string, workspace?: string) => void;
  onSources?: () => void;
  projects?: string[];
  sessions: Session[];
  onOpenSession: (id: string) => void;
  searchAnchor?: string;
  searchSerial?: number;
};

export function AgentsSettings({
  settings,
  act,
  onStartAgent,
  onSources,
  sessions,
  projects = [...new Set(sessions.filter(s => roleAssignable(s) && !s.temporary).map(s => s.workspace))],
  onOpenSession,
  searchAnchor,
  searchSerial,
}: Props) {
  const agents = getAgentProfiles(settings);
  const scopeLabel = (path?: string) => {
    if (!path) return '所有项目';
    const name = path.split('/').at(-1);
    if (!name || projects.some(other => other !== path && other.split('/').at(-1) === name)) return path;
    return name;
  };
  const [draft, setDraft] = useState<AgentProfile>(() => ({
    ...(agents.find((agent) => `agent-${agent.id}` === searchAnchor) ?? agents[0]),
  }));
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const persisted = agents.find((agent) => agent.id === draft.id);
  const dirty = JSON.stringify(draft) !== JSON.stringify(persisted);
  const model = settings.profiles.find((profile) =>
    draft.profileId ? profile.id === draft.profileId : profile.active,
  );
  const projectMissing = !!draft.workspace && !projects.includes(draft.workspace);
  const choices = model && draft.profileId ? thinkingChoices(model) : [];
  const aliases = readAliases();
  const modelName = (profile: Settings['profiles'][number]) => aliases[aliasKey(profile)] || profile.model;
  const usable = agentModelAvailable(model) && !model.unlocking && (!draft.choice || choices.includes(draft.choice));
  const modelHint = model?.unlocking
    ? '正在恢复模型连接。'
    : '请在模型设置中添加模型、测试连接或编辑配置。';
  const saveable = !!draft.name.trim() && !!draft.prompt.trim() && (!draft.profileId || usable);
  const ordered = [...agents].sort((left, right) => Number(right.pinned) - Number(left.pinned));
  const bound = roleSessions(sessions, draft.id);

  function select(agent: AgentProfile) {
    setDraft({ ...agent });
    setEditing(false);
    setNotice(undefined);
    setConfirmDelete(false);
  }

  useEffect(() => {
    const target = getAgentProfiles(settings).find((agent) => `agent-${agent.id}` === searchAnchor);
    if (target && !(editing && dirty)) select(target);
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
    setEditing(true);
  }

  function save() {
    const agent: AgentProfile = {
      id: draft.id,
      name: draft.name.trim(),
      prompt: draft.prompt.trim(),
      pinned: draft.pinned,
      ...(draft.builtin && { builtin: true }),
      ...(draft.disabled && { disabled: true }),
      ...(draft.workspace && { workspace: draft.workspace }),
      ...(draft.profileId && { profileId: draft.profileId }),
      ...(draft.choice && { choice: draft.choice }),
    };
    return perform({ type: 'agentProfile', op: 'save', agent }, () => setDraft(agent));
  }

  async function openDraft() {
    if (!dirty || (await save())) onStartAgent(draft.id, draft.workspace);
  }

  function changeRole(agent: AgentProfile, patch: Pick<Partial<AgentProfile>, 'pinned' | 'disabled'>) {
    const next = { ...agent, ...patch };
    if (!next.disabled) delete next.disabled;
    void perform({ type: 'agentProfile', op: 'save', agent: next }, () => {
      setDraft((current) => (current.id === next.id ? next : current));
    });
  }

  return (
    <div className="pref-agents agent-overview" aria-label="Agent 模板设置">
      {!editing && <div className="pref-agents-list">
        <p className="pref-intro">在适用项目的会话里，可以邀请这些角色协作。点击角色名编辑指令和模型。</p>
        <div className="pref-agents-heading">
          <h2 data-pref-anchor="职责与范围">职责与范围</h2>
          <button
            className="pi-button"
            aria-label="添加角色"
            disabled={busy || (editing && dirty)}
            onClick={create}
          >
            <Icon name="plus" size={15} /> 添加角色
          </button>
        </div>
        <div className="pref-agents-rows">
          {ordered.map((agent) => {
            const info = describeAgent(agent);
            return (
              <div className="pref-agent-row" key={agent.id} data-pref-anchor={`agent-${agent.id}`}>
                <button
                  type="button"
                  className="pref-agent-select"
                  aria-current={draft.id === agent.id ? 'true' : undefined}
                  aria-label={agent.name}
                  disabled={busy || (editing && dirty)}
                  onClick={() => { select(agent); setEditing(true); }}
                >
                  <Icon
                    name={agent.id === 'explore' ? 'search' : agent.id === 'verifier' ? 'shield' : 'agent'}
                    size={17}
                  />
                  <span>
                    <strong>{info.name}</strong> {info.subtitle}
                    {agent.pinned && <Icon name="pin" size={13} />}
                    <small><span>{info.description}</span><b title={agent.workspace}> · {scopeLabel(agent.workspace)}</b></small>
                  </span>
                  <i aria-hidden="true">›</i>
                </button>
                <input type="checkbox" role="switch" className="pref-switch" aria-label={info.name}
                  checked={!agent.disabled} disabled={busy}
                  onChange={event => changeRole(agent, {disabled: !event.target.checked})} />
              </div>
            );
          })}
        </div>
        <p className="pi-settings-hint">启用角色不会扩大资料权限。{onSources &&
          <button type="button" className="pref-block-action" onClick={onSources}>管理来源</button>}</p>
        {persisted && !editing && (
          <div className="agent-overview-actions">
            <span>
              {describeAgent(persisted).name} · {persisted.builtin ? '内置模板' : '自定义模板'}
            </span>
            <button
              type="button"
              aria-label={`${persisted.pinned ? '取消置顶' : '置顶'} ${persisted.name}`}
              aria-pressed={persisted.pinned}
              disabled={busy}
              onClick={() => changeRole(persisted, {pinned: !persisted.pinned})}
            >
              <Icon name="pin" size={15} />
              {persisted.pinned ? '取消固定' : '固定'}
            </button>
            <button className="pi-button" type="button" disabled={busy} onClick={() => setEditing(true)}>
              编辑角色
            </button>
            <button
              className="pi-button pi-primary"
              type="button"
              aria-label={`和 ${persisted.name} 对话`}
              disabled={busy || !usable || persisted.disabled || projectMissing}
              onClick={() => onStartAgent(persisted.id, persisted.workspace)}
            >
              <Icon name="chat" size={16} />
              发起新对话
            </button>
          </div>
        )}
        {!editing && !usable && <p className="pi-settings-hint" role="status">{modelHint}</p>}
        {!editing && notice && (
          <p className="pi-settings-notice" role={notice.error ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}
      </div>}
      {editing && (
        <form
          className="pref-agent-editor"
          aria-label="编辑 Agent"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void save().then((ok) => {
              if (ok) setEditing(false);
            });
          }}
        >
          <div className="pref-agents-heading">
            <h2>{persisted ? '编辑角色' : '添加角色'}</h2>
            <span className="pi-settings-hint">{draft.builtin ? '内置模板' : '自定义模板'}</span>
          </div>
          <label>
            角色名称
            <input
              autoFocus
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
            适用项目
            <select aria-label="适用项目" value={draft.workspace ?? ''} disabled={busy}
              onChange={event => update({ workspace: event.target.value || undefined })}>
              <option value="">所有项目</option>
              {projectMissing && <option disabled value={draft.workspace}>{scopeLabel(draft.workspace)}（未打开）</option>}
              {projects.map(path => <option key={path} title={path} value={path}>{scopeLabel(path)}</option>)}
            </select>
            <small className="pi-settings-hint">范围和开关仅影响新邀请。保留已有会话的角色与权限。{!projects.length && '先在 Work 中打开项目即可指定范围。'}</small>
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
                <option key={profile.id} value={profile.id} disabled={!agentModelAvailable(profile) || profile.unlocking}>
                  {modelName(profile)}
                  {settings.profiles.some(
                    (other) => other.id !== profile.id && modelName(other) === modelName(profile),
                  )
                    ? ' · ' + modelProvider(profile)
                    : ''}
                  {profile.unlocking ? '（恢复中）' : !agentModelAvailable(profile) ? '（不可用）' : ''}
                </option>
              ))}
            </select>
            {!usable && <small className="pi-settings-hint">{modelHint}</small>}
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
            职责与指令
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
          <details className="pref-agent-sessions" aria-label="继续已有会话">
            <summary>继续已有会话（{bound.main.length}）</summary>
            {bound.main.length ? (
              <ul className="pref-agent-session-list">
                {bound.main.map((session) => (
                  <li key={session.id}>
                    <button
                      type="button"
                      className="pref-agent-session"
                      disabled={busy}
                      title="回到这条会话，不会新建会话"
                      onClick={() => onOpenSession(session.id)}
                    >
                      <span>{session.title}</span>
                      <small>{sessionStatusLabel(session)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pi-settings-hint">这个角色还没有可继续的独立会话。</p>
            )}
            <p className="pi-settings-hint">
              「发起新对话」每次都会新建一条独立会话；继续已有会话只会回到所选会话。
            </p>
            {bound.temporary.length > 0 && (
              <>
                <h3>临时分工</h3>
                <ul className="pref-agent-session-list">
                  {bound.temporary.map((session) => (
                    <li key={session.id}>
                      <span className="pref-agent-session is-temporary">
                        <span>{session.title}</span>
                        <small>{sessionStatusLabel(session)}</small>
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="pi-settings-hint">这些只是某一次分工的执行会话，角色不是它们的主 Agent。</p>
              </>
            )}
          </details>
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
            <button type="button" className="pi-button" disabled={busy} aria-pressed={draft.pinned}
              onClick={() => update({ pinned: !draft.pinned })}>{draft.pinned ? '取消固定' : '固定'}</button>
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
              <button
                className="pi-button"
                type="button"
                disabled={busy}
                onClick={() => select(persisted ?? agents[0])}
              >
                {dirty ? '放弃修改' : '取消'}
              </button>
              <button className="pi-button" type="submit" disabled={busy || !saveable || !dirty}>
                保存角色
              </button>
              <button
                className="pi-button pi-primary"
                type="button"
                aria-label="和他对话"
                title="发起新对话：每次新建一条独立的角色主会话"
                disabled={busy || !saveable || !usable || draft.disabled || projectMissing}
                onClick={() => void openDraft()}
              >
                <Icon name="chat" size={16} /> 发起新对话
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
