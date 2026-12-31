import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CapabilitySummary } from '../capability-types';
import type { Session } from '../shared';
import { ProjectSkills } from './ProjectSkills';
import { projectSkillSession, type LibrarySkill } from '../work-skill';
import { CapabilitySources } from './CapabilitySources';
import './capability-sources.css';

interface Props {
  installed: LibrarySkill[];
  project?: Session;
  tools?: CapabilitySummary[];
  onDraft: (text: string) => Promise<void>;
  act: typeof window.friendPi.act;
  onClose?: () => void;
  manageTools?: () => void;
}

export const skillCreationPrompt = '请在本次对话中创建可复用的技能，先给出规则和试跑样例。我的需求是';

export function skillError(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') :
    '操作失败，请重试。';
}

type Item = { key: string; skill: LibrarySkill; tool?: undefined } | { key: string; tool: CapabilitySummary; skill?: undefined };
export function libraryRows(installed: LibrarySkill[], tools: CapabilitySummary[], query: string): Item[] {
  const rows: Item[] = [
    ...installed.map(skill => ({ key: 'skill-' + skill.name + ':' + skill.sha256, skill })),
    ...tools.map(tool => ({ key: 'tool-' + tool.id + ':' + tool.version, tool })),
  ];
  return rows.filter(({ skill, tool }) => {
    const item = skill ?? tool;
    return [item.name, item.description, tool?.id].join(' ').toLowerCase().includes(query.trim().toLowerCase());
  }).sort((a, b) => Number((b.skill ?? b.tool).enabled) - Number((a.skill ?? a.tool).enabled));
}

export function SkillLibrary({ installed, project, tools = [], onDraft, act, onClose, manageTools }: Props) {
  const [projectTab, selectTab] = useState<{ key: string; source: 'list' | 'find' }>();
  const [query, search] = useState('');
  const [choice, choose] = useState<string>();
  const [detail, show] = useState<{ key: string; text: string; edit: string }>();
  const [removing, remove] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [notice, notify] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const items = libraryRows(installed, tools, query);
  const selected = items.find(item => item.key === choice);
  const item = selected?.skill ?? selected?.tool;
  const content = detail && detail.key === selected?.key ? detail : undefined;
  const modal = !!onClose;
  useEffect(() => {
    if (!modal) return;
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, [modal]);
  function back() {
    choose(undefined);
    remove(undefined);
    show(undefined);
    notify('');
  }
  async function perform(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    notify('');
    try { await action(); }
    catch (error) { notify(skillError(error)); }
    finally { setBusy(false); }
  }
  function inspect({ key, skill, tool }: Item) {
    choose(key);
    show(undefined);
    remove(undefined);
    void perform(async () => {
      if (skill) {
        const result = await window.friendPi.workSkill({ op: 'detail', name: skill.name, hash: skill.sha256 });
        if (result.status !== 'detail') throw Error('未读取到说明。');
        show({
          key, text: result.instructions,
          edit: '请修改自建技能「' + skill.name + '」，先读取当前规则并预览修改。需要调整的内容是',
        });
      } else {
        const current = await window.friendPi.inspectCapability(tool.id);
        if (current.version !== tool.version) throw Error('工具已变化，请刷新列表。');
        const { id, name, description, code, tests, version } = current;
        const edit = JSON.stringify({ id, name, description, code, tests, expectedVersion: version });
        show({
          key, text: description + '\n\n示例输入\n' + JSON.stringify(tests[0]?.input, null, 2),
          edit: '请修改这份自建工具，保留未涉及的规则和面板，先给我预览。原工具定义\n' + edit + '\n需要调整的内容是',
        });
      }
    });
  }
  function toggle({ skill, tool }: Item) {
    void perform(async () => {
      if (skill) await act({
        type: 'resource', op: 'toggleSkill', name: skill.name, hash: skill.sha256, enabled: !skill.enabled,
      });
      else await window.friendPi.manageCapability({
        id: tool.id, action: tool.enabled ? 'disable' : 'enable', expectedVersion: tool.version,
      });
    });
  }
  function row(entry: Item) {
    const value = entry.skill ?? entry.tool;
    return <div key={entry.key} className="ws-row" data-pref-anchor={entry.skill && 'skill-' + value.name}>
      <span className="ws-mark"><Icon name={entry.skill ? 'skills' : 'terminal'} size={18} /></span>
      <button type="button" className="ws-name" disabled={busy} onClick={() => inspect(entry)}>
        {value.name}
        <small>{entry.tool ? '工具 · ' : ''}{value.description}</small>
      </button>
      <button type="button" role="switch" aria-checked={value.enabled}
        className="ws-switch" aria-label={value.name} disabled={busy} onClick={() => toggle(entry)}><i /></button>
    </div>;
  }
  const draft = (text: string) => void perform(() => onDraft(text));
  const current = modal && projectSkillSession(project) ? project : undefined;
  const projectKey = JSON.stringify([current?.id, current?.workspace]);
  const source = projectTab?.key === projectKey ? projectTab.source : undefined;
  useEffect(() => { selectTab(undefined); }, [projectKey]);
  const body = <>
    {modal && <header><h2>{selected ? '技能详情' : '插件与技能'}</h2>
      <button type="button" className="pi-icon-button" aria-label="关闭技能库" onClick={onClose}>×</button>
    </header>}
    {current && !selected && <div className="ws-project-tabs">
      <button className="ws-link" type="button" aria-pressed={!source}
        onClick={() => selectTab(undefined)}>已安装</button>
      <button className="ws-link" type="button" aria-pressed={!!source}
        onClick={() => selectTab({ key: projectKey, source: 'list' })}>本项目 · {current.workspace.split('/').at(-1)}</button>
      {!source && <button className="ws-link" type="button" onClick={() => selectTab({ key: projectKey, source: 'find' })}>查找项目技能</button>}
    </div>}
    {current && source ? <ProjectSkills key={projectKey + source} project={current}
      initial={source} onDraft={onDraft} errorText={skillError} /> : <>
    <div className="ws-body">
      {selected && item ? <>
        {row(selected)}
        <h3>使用方法</h3>
        {content ? <pre>{content.text}</pre> : busy ? <p>正在读取…</p> :
          <button type="button" className="pi-button" onClick={() => inspect(selected)}>重新读取</button>}
        {selected.tool && manageTools && <button className="ws-link" onClick={manageTools}>管理工具、测试与版本</button>}
        {selected.skill && (removing === selected.key ?
          <div className="ws-actions"><span>移除「{item.name}」？</span>
            <button className="pi-button" disabled={busy} onClick={() => remove(undefined)}>取消</button>
            <button className="pi-button" disabled={busy} onClick={() => void perform(async () => {
              await act({ type: 'resource', op: 'removeSkill', value: item.name, expectedHash: selected.skill!.sha256 });
              back();
            })}>确认移除</button></div> :
          <button className="ws-link" disabled={busy} onClick={() => remove(selected.key)}>移除技能</button>)}
      </> : <>
        <label className="ws-query"><Icon name="search" size={16} /><input autoFocus={modal} type="search"
          aria-label="搜索已安装的技能" placeholder="按名称或用途查找" value={query}
          onChange={e => search(e.target.value)} /></label>
        <h3>已安装　{items.length}</h3>
        {items.map(entry => row(entry))}
        {!items.length && <p>{query ? '没有匹配的技能' : '暂无已安装技能'}</p>}
      </>}
      {notice && <p role="alert" className="pi-danger">{notice}</p>}
    </div>
    <footer>{selected && item ?
      <div className="ws-actions">
        <button className="pi-button" disabled={busy} onClick={back}>返回列表</button>
        {item.enabled && (selected.tool || selected.skill?.editable) &&
          <button className="ws-link" disabled={busy || !content}
            onClick={() => draft(content!.edit)}>修改规则</button>}
        {item.enabled ?
          <button className="pi-button pi-primary" disabled={busy || !content} onClick={() => draft(
            selected.tool ? '请使用自建工具「' + item.name + '」(' + selected.tool.id + ')。' :
              '请使用「' + item.name + '」技能。')}>填入草稿</button> :
          <button className="pi-button pi-primary" disabled={busy} onClick={() => toggle(selected)}>
            {selected.skill ? '启用技能' : '启用工具'}
          </button>}
      </div> :
      <CapabilitySources busy={busy} create={() => draft(skillCreationPrompt)} install={() => void perform(async () => {
        const result = await act({ type: 'resource', op: 'installSkill' });
        if (result.message) { search(''); notify(result.message); }
      })} />}
    </footer>
    </>}
  </>;
  return modal ?
    <dialog className="ws-library" aria-label="插件与技能" ref={dialog}
      onCancel={e => { e.preventDefault(); if (selected) back(); else onClose?.(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose?.(); }}>{body}</dialog> :
    <section className="ws-library" aria-label="已安装技能">{body}</section>;
}
