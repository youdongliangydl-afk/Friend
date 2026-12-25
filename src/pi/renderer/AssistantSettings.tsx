import { FriendMark } from './FriendMark';
import { DoroMacSettings } from './DoroMacSettings';
import { useState, type ReactNode } from 'react';
import { desktopPrefs } from '../preferences';
import type { Action, Snapshot } from '../shared';
import { ModelPicker } from './ModelPicker';
import type { Act } from './Conversation';
import { DoroBriefSettings } from './DoroBrief';
import { DoroCalendar } from './DoroCalendar';
import { AssistantPluginsPanel } from './AssistantPluginsPanel';
import './assistant-settings.css';

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  const explanation = label === '任务模型' || label === '助理模型';
  return (
    <div className="pia-setting-row">
      <span>
        {label}
        {hint && explanation && (
          <button
            className="pia-binding-info"
            aria-label={label + '说明'}
            title={hint}
            type="button"
            aria-expanded={shown}
            onClick={() => setShown(!shown)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setShown(false);
            }}
          >
            i
          </button>
        )}
        {hint && (!explanation || shown) && <small>{hint}</small>}
      </span>
      {children}
    </div>
  );
}
export function AssistantSettings({
  tab,
  setTab,
  snapshot,
  act,
  manage,
}: {
  snapshot: Snapshot;
  act: Act;
  manage: (target?: 'Skill' | 'mcp') => void;
  tab: 'general' | 'plugins' | 'mac';
  setTab: (tab: 'general' | 'plugins' | 'mac') => void;
}) {
  const [saving, setSaving] = useState(false);
  const [warning, setWarning] = useState('');
  const owner = snapshot.sessions.find((s) => s.kind === 'assistant' && s.id === snapshot.assistantId);
  const prefs = desktopPrefs(snapshot.settings);
  if (!owner) return null;
  const { profiles } = snapshot.settings;
  const profile = profiles.find((p) => (owner.profileId ? p.id === owner.profileId : p.active));
  const model = owner.assignmentModel;
  const follows = !!owner.assignmentFollowsDefault;
  const separate = follows || !!model;
  const selected = follows
    ? profiles.find((p) => p.active)
    : model && profiles.find((p) => p.id === model.profileId);
  const busy = !!owner.quota || ['starting', 'running', 'waiting'].includes(owner.status);
  const needsAttention =
    !profile ||
    profile.locked ||
    (!!owner.model && owner.model !== profile.model) ||
    (separate && (!selected || selected.locked || (model && selected.model !== model.model)));
  function apply(action: Action) {
    if (saving) return;
    setSaving(true);
    setWarning('');
    void act(action)
      .catch((e) => setWarning(String(e).replace(/^.*Error: /, '')))
      .finally(() => setSaving(false));
  }
  const setTask = (binding: Extract<Action, { type: 'assignmentModel' }>['binding']) =>
    act({ type: 'assignmentModel', id: owner.id, binding });
  const taskMode = (custom: boolean) =>
    apply({
      type: 'assignmentModel',
      id: owner.id,
      binding:
        custom && profile
          ? { profileId: profile.id, model: profile.model, choice: owner.thinkingChoice }
          : null,
    });
  const layout = (key: 'collapseOnAssistant' | 'showAssistantTasks', label: string, hint?: string) => (
    <Row label={label} hint={hint}>
      <button
        type="button"
        className="pia-switch"
        role="switch"
        aria-checked={prefs[key]}
        aria-label={label}
        disabled={saving}
        onClick={() => apply({ type: 'settings', patch: { desktop: { [key]: !prefs[key] } } })}
      />
    </Row>
  );
  return (
    <section className="pia-assistant-settings" aria-label="助理设置面板">
      <div className="pia-settings-brand">
        <FriendMark size={46} />
        <h2>个人助理</h2>
      </div>
      <nav className="pia-settings-tabs" aria-label="助理设置分类">
        <button type="button" aria-pressed={tab === 'general'} onClick={() => setTab('general')}>
          通用
        </button>
        <button type="button" aria-pressed={tab === 'plugins'} onClick={() => setTab('plugins')}>
          插件
        </button>
        <button type="button" aria-pressed={tab === 'mac'} onClick={() => setTab('mac')}>
          本机 Mac
        </button>
      </nav>
      {tab === 'mac' ? (
        <DoroMacSettings key={owner.id} ownerId={owner.id} />
      ) : tab === 'plugins' ? (
        <AssistantPluginsPanel snapshot={snapshot} owner={owner} act={act} manage={manage} />
      ) : (
        <>
          {snapshot.doroBrief && (
            <DoroBriefSettings key={'brief' + owner.id} ownerId={owner.id} brief={snapshot.doroBrief} />
          )}
          <DoroCalendar key={owner.id} ownerId={owner.id} />
          <div className="pia-setting-heading">
            <h3>模型</h3>
            <button onClick={() => manage()}>
              管理模型 <span aria-hidden="true">↗</span>
            </button>
          </div>
          <div className="pia-setting-group">
            <Row label="模型模式" hint={separate ? undefined : '新任务沿用助理的模型与思考设置。'}>
              <select
                aria-label="模型模式"
                value={separate ? 'custom' : 'shared'}
                disabled={saving || busy}
                onChange={(e) => {
                  taskMode(e.target.value === 'custom');
                }}
              >
                <option value="shared">统一模型</option>
                <option
                  value="custom"
                  disabled={!profile || profile.locked || (!!owner.model && profile.model !== owner.model)}
                >
                  自定义
                </option>
              </select>
            </Row>
            <Row label="助理模型" hint="与你对话、安排任务、跟踪进度和核验结果。">
              <ModelPicker
                label="助理模型"
                profiles={profiles}
                binding={{ profileId: owner.profileId, model: owner.model, choice: owner.thinkingChoice }}
                disabled={busy || saving}
                choose={(p) => act({ type: 'update', id: owner.id, patch: { profileId: p.id } })}
                adjust={(choice, p) => act({ type: 'thinking', id: owner.id, profileId: p.id, choice })}
                manage={() => manage()}
              />
            </Row>
            {separate && (
              <Row label="任务模型" hint="用于新派发的任务。现有任务和日程保留原模型。">
                <ModelPicker
                  label="任务模型"
                  profiles={profiles}
                  binding={model ?? {}}
                  disabled={busy || saving}
                  choose={(p) => setTask({ profileId: p.id, model: p.model })}
                  adjust={(choice, p) =>
                    setTask({ profileId: p.id, model: p.model, choice: choice || undefined })
                  }
                  follow={{ enabled: follows, select: () => setTask({ followDefault: true }) }}
                  manage={() => manage()}
                />
              </Row>
            )}
          </div>
          {busy && (
            <p>{owner.quota ? '取消自动继续或等待恢复后可以切换模型。' : '当前操作结束后可以切换模型。'}</p>
          )}
          {needsAttention && (
            <p role="status">请在「管理模型」中添加或解锁所需型号，已变更的型号请重新选择。</p>
          )}
          {profiles
            .filter((p) => p.locked && (p.id === profile?.id || p.id === selected?.id))
            .map((p) => (
              <button
                key={p.id}
                type="button"
                className="pi-button pia-unlock-role"
                disabled={saving || p.unlocking}
                onClick={() => apply({ type: 'model', op: 'unlock', profileId: p.id })}
              >
                {p.unlocking ? '正在解锁' : '解锁'}
                {p.id === profile?.id ? '助理' : '任务'}模型 · {p.model}
              </button>
            ))}
          {warning && <p role="alert">{warning}</p>}
          <div className="pia-setting-heading">
            <h3>布局</h3>
          </div>
          <div className="pia-setting-group">
            {layout('collapseOnAssistant', '进入助理时收起左侧栏')}
            {layout(
              'showAssistantTasks',
              '在左侧栏显示助理任务',
              '关闭后保留当前打开和已接管的会话，其他任务仍可搜索或筛选。',
            )}
          </div>
        </>
      )}
    </section>
  );
}
