import { useState } from 'react';
import './assistant-plugin-list.css';
import './settings-navigation.css';
import type { Session, Snapshot } from '../shared';
import type { Act } from './Conversation';

type Plugin = { kind: 'skill' | 'mcp'; name: string; description?: string };

export function AssistantPluginsPanel({
  snapshot,
  owner,
  act,
  manage,
}: {
  snapshot: Pick<Snapshot, 'sessions' | 'settings'>;
  owner: Session;
  act: Act;
  manage: (target?: 'Skill' | 'mcp') => void;
}) {
  const [filter, setFilter] = useState<'all' | Plugin['kind']>('all');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<'all' | 'default' | 'enabled' | 'disabled'>('all');
  const [details, setDetails] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [warning, setWarning] = useState('');
  const { resources, pluginCatalog } = snapshot.settings;
  const plugins: Plugin[] = [
    ...(pluginCatalog?.skills ?? resources?.skills.map((name) => ({ name })) ?? []).map((skill) => ({
      ...skill,
      kind: 'skill' as const,
    })),
    ...(pluginCatalog?.servers ?? resources?.servers ?? []).map((name) => ({ name, kind: 'mcp' as const })),
  ];
  const busy = snapshot.sessions.some(
    (s) => (s.id === owner.id || s.managed) && ['running', 'waiting', 'starting'].includes(s.status),
  );
  const policy = owner.assistantPluginPolicy;
  const normalized = query.trim().toLowerCase();
  const choice = (plugin: Plugin): boolean | undefined => {
    const choices = plugin.kind === 'skill' ? policy?.skills : policy?.servers;
    return choices && Object.hasOwn(choices, plugin.name) ? choices[plugin.name] : undefined;
  };
  const visible = plugins.filter((p) => {
    const selected = choice(p);
    return (
      (filter === 'all' || p.kind === filter) &&
      (status === 'all' ||
        (status === 'default' ? selected === undefined : selected === (status === 'enabled'))) &&
      `${p.name} ${p.description ?? ''}`.toLowerCase().includes(normalized)
    );
  });
  function apply(plugin: Plugin, enabled: boolean | null) {
    setWarning('');
    setSaving(true);
    void act({ type: 'assistantPlugin', id: owner.id, kind: plugin.kind, name: plugin.name, enabled })
      .catch((error) => setWarning(error instanceof Error ? error.message : '无法保存插件设置，请重试。'))
      .finally(() => setSaving(false));
  }
  if (!plugins.length)
    return (
      <section className="pia-plugin-settings" aria-label="助理插件" data-pref-anchor="插件">
        <h3>尚未安装插件</h3>
        <div className="settings-plugin-start">
          <div>
            让助理按预设步骤完成任务
            <button className="pi-button" type="button" aria-label="添加技能" onClick={() => manage('Skill')}>
              ＋ 添加技能
            </button>
          </div>
          <div>
            连接外部工具或服务
            <button className="pi-button" type="button" aria-label="添加 MCP" onClick={() => manage('mcp')}>
              ＋ 添加 MCP
            </button>
          </div>
        </div>
      </section>
    );
  return (
    <section className="pia-plugin-settings" aria-label="助理插件" data-pref-anchor="插件">
      <div className="pia-setting-heading">
        <h3>插件</h3>
      </div>
      <p>为助理、托管任务及其子任务选择已安装的插件。普通会话和已接管的任务沿用全局配置。</p>
      <div className="pia-plugin-toolbar">
        <div className="pia-plugin-filter" role="group" aria-label="按类型筛选插件">
          {(
            [
              ['all', '全部'],
              ['skill', '技能'],
              ['mcp', 'MCP'],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        <input
          type="search"
          aria-label="搜索插件"
          placeholder="搜索插件"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="pia-plugin-add">
          <button type="button" onClick={() => manage('Skill')}>
            + 添加技能
          </button>
          <button type="button" onClick={() => manage('mcp')}>
            + 添加 MCP
          </button>
        </div>
      </div>
      <label className="pia-plugin-status">
        状态
        <select
          aria-label="按状态筛选插件"
          value={status}
          onKeyDown={(e) => {
            if (e.key === 'Home' || e.key === 'End') {
              e.preventDefault();
              setStatus(e.key === 'Home' ? 'all' : 'disabled');
            }
          }}
          onChange={(e) => setStatus(e.target.value as typeof status)}
        >
          <option value="all">全部状态</option>
          <option value="default">默认配置</option>
          <option value="enabled">已启用</option>
          <option value="disabled">已禁用</option>
        </select>
      </label>
      {busy && <p role="status">助理或托管任务正在运行，待结束或停止后可更改插件。</p>}
      {warning && <p role="alert">{warning}</p>}
      <div className="pia-setting-group pia-plugin-list">
        {visible.map((plugin) => {
          const key = `${plugin.kind}:${plugin.name}`;
          const selected = choice(plugin);
          const expanded = details === key;
          return (
            <div className="pia-plugin-item" key={key}>
              <div className="pia-setting-row">
                <div className="pia-plugin-info">
                  <span className="pia-plugin-icon" aria-hidden="true">
                    {plugin.kind === 'skill' ? '✧' : '⊞'}
                  </span>
                  <span>
                    <strong>{plugin.name}</strong>
                    <small>
                      {plugin.description || (plugin.kind === 'skill' ? '技能' : 'MCP')} ·{' '}
                      {selected === undefined ? '默认配置' : selected ? '已启用' : '已禁用'}
                    </small>
                  </span>
                </div>
                <button
                  type="button"
                  className="pia-plugin-detail-button"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? '收起' : '查看'}插件 ${plugin.name} 详情`}
                  onClick={() => setDetails(expanded ? undefined : key)}
                >
                  {expanded ? '收起' : '详情'}
                </button>
                <button
                  type="button"
                  role="switch"
                  className="pia-switch"
                  aria-checked={selected === true}
                  aria-label={`启用插件 ${plugin.name}`}
                  disabled={busy || saving}
                  onClick={() => apply(plugin, selected !== true)}
                />
              </div>
              {expanded && (
                <div className="pia-plugin-details">
                  {plugin.description && <p>{plugin.description}</p>}
                  <p>
                    {selected === undefined
                      ? '默认情况下，助理未启用，托管任务沿用全局配置。'
                      : selected
                        ? '助理、托管任务及其子任务可使用此插件。'
                        : '助理、托管任务及其子任务已禁用此插件。'}
                  </p>
                  <div>
                    {selected === undefined && (
                      <button type="button" disabled={busy || saving} onClick={() => apply(plugin, false)}>
                        为助理和任务禁用
                      </button>
                    )}
                    {selected !== undefined && (
                      <button type="button" disabled={busy || saving} onClick={() => apply(plugin, null)}>
                        恢复默认
                      </button>
                    )}
                    <button type="button" onClick={() => manage(plugin.kind === 'skill' ? 'Skill' : 'mcp')}>
                      管理{plugin.kind === 'skill' ? '技能' : 'MCP'} ↗
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {!visible.length && <p className="pia-plugin-empty">没有匹配的插件</p>}
      </div>
    </section>
  );
}
