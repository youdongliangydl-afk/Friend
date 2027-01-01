import { useEffect, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Bot, BotAct, BotEntry, BotGroup, BotMemory, BotMemoryAction, BotMemoryScope, BotsSnapshot } from '../bots-contract';
import { avatars, latestFiles } from './BotsWorkspace-model';
import './bots-memory.css';

const scopeLabels = { user: '用户记忆', bot: 'Bot 记忆', group: '讨论组记忆' };
const scopes = ['user', 'bot', 'group'] as const;
const entries = [
  { id: 'personal', label: 'Personal', icon: 'single' },
  { id: 'work', label: 'Work', icon: 'workbench' },
  { id: 'bots', label: 'Bots', icon: 'agent' },
] as const;

type Draft =
  | { kind: 'new'; title: string; value: string }
  | { kind: 'edit'; item: BotMemory; value: string };
type LocalState = {
  drafts: Map<string, Draft>;
  pending: boolean;
  notice?: { key: string; text: string; error?: boolean };
  removed?: string;
};

// A renderer's bridge owns its drafts, including while another Bots page is open.
// Drafts have no effect on memory until the user saves them.
function newLocalStore() {
  const listeners = new Set<() => void>();
  let current: LocalState = { drafts: new Map(), pending: false };
  return {
    read: () => current,
    update(change: Partial<LocalState>) {
      current = { ...current, ...change };
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
const localStores = new WeakMap<object, ReturnType<typeof newLocalStore>>();

function useLocalStore(act: BotAct) {
  const bridge = typeof window === 'undefined' ? act : window.friendPi ?? act;
  let store = localStores.get(bridge);
  if (!store) {
    store = newLocalStore();
    localStores.set(bridge, store);
  }
  return [store, useSyncExternalStore(store.subscribe, store.read, store.read)] as const;
}

type MemoryProps = {
  state: BotsSnapshot;
  act: BotAct;
  initialScope?: BotMemoryScope;
  initialOwner?: string;
  onBack: () => void;
  onFile: (groupId: string, fileId: string) => void;
  onGroup: (id: string) => void;
};

function MemoryEditor({ draft, live, pending, onChange, onSave, onCancel }: {
  draft: Draft;
  live?: BotMemory;
  pending: boolean;
  onChange: (draft: Draft) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const editing = draft.kind === 'edit';
  const unavailable = editing && (!live || live.deleted);
  const changed = editing && !unavailable && live?.version !== draft.item.version;
  const canSave = !pending && !unavailable && !changed && !!draft.value.trim() &&
    (editing ? draft.value.trim() !== draft.item.value : !!draft.title.trim());

  function keyCommand(event: KeyboardEvent<HTMLFormElement>) {
    if (event.nativeEvent.isComposing || pending) return;
    if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') onCancel();
      else if (canSave) onSave();
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (canSave) onSave();
  }

  return <form className="bots-memory-editor" onSubmit={submit} onKeyDown={keyCommand}>
    {draft.kind === 'new' ? (
      <label>标题
        <input aria-label="标题" autoFocus maxLength={120} required value={draft.title} disabled={pending}
          onChange={event => onChange({ ...draft, title: event.target.value })} />
      </label>
    ) : <div className="bots-memory-pair">
      <span>{changed ? '最新' : '原来'}</span><p>{changed ? live?.value : draft.item.value}</p>
    </div>}
    <label>{editing ? '改为' : '内容'}
      <textarea aria-label={editing ? '改为' : '内容'} autoFocus={editing}
        maxLength={4000} required rows={3} value={draft.value} readOnly={pending}
        onChange={event => onChange({ ...draft, value: event.target.value })} />
    </label>
    {unavailable && <p className="bots-memory-error" role="status">这条记忆已删除</p>}
    {changed && live && <div className="bots-memory-conflict" role="status">
      记忆有新版本
      <button type="button" className="bots-memory-link" disabled={pending}
        onClick={() => onChange({ ...draft, item: live })}>以最新版本为原值</button>
    </div>}
    <div className="bots-memory-controls">
      <button type="button" className="pi-button" disabled={pending} onClick={onCancel}>取消</button>
      <button type="submit" className="pi-button bots-memory-primary" disabled={!canSave}>保存</button>
    </div>
  </form>;
}

function MemoryRecord({ item, pending, editing, canUndo, onEdit, onDelete, onUndo }: {
  item: BotMemory;
  pending: boolean;
  editing: boolean;
  canUndo: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onUndo: () => void;
}) {
  const hasPrevious = canUndo && item.previous !== undefined;
  return <article className={`bots-memory-record${hasPrevious ? ' is-saved' : ''}`}>
    <div className="bots-memory-record-head">
      <h4>{item.title}</h4>
      {hasPrevious && <small className="bots-memory-saved" role="status"><Icon name="check" size={14} />已保存</small>}
      <div className="bots-memory-tools">
        <button type="button" className="bots-memory-link" aria-label={`修改 ${item.title}`} disabled={pending || editing}
          onClick={onEdit}><Icon name="compose" size={14} />修改</button>
        <button type="button" className="bots-memory-link is-secondary" aria-label={`删除 ${item.title}`} disabled={pending}
          onClick={onDelete}>删除</button>
      </div>
    </div>
    {hasPrevious ? <div className="bots-memory-pair">
      <span>原来</span><p className="bots-memory-previous">{item.previous}</p>
      <span>现在</span><p>{item.value}</p>
      <button type="button" className="bots-memory-link" aria-label={`撤销修改 ${item.title}`}
        disabled={pending || editing} onClick={onUndo}>撤销修改</button>
    </div> : <p className="bots-memory-value">{item.value}</p>}
  </article>;
}

function MemoryAvatar({ bot, large = false }: { bot: Bot; large?: boolean }) {
  const preset = avatars.find(item => item.color === bot.color);
  const tone = /^#[0-9a-f]{6}$/iu.test(bot.color) ? bot.color : undefined;
  const style = { '--memory-bot-color': tone } as CSSProperties;
  return <span className={`bots-memory-icon is-bot${large ? ' bots-memory-owner-icon' : ''}`} style={style}>
    <Icon name={preset?.icon ?? 'agent'} size={large ? 21 : 17} />
  </span>;
}

function GroupReferences({ group, state, onGroup, onFile }: {
  group: BotGroup;
  state: BotsSnapshot;
  onGroup: MemoryProps['onGroup'];
  onFile: MemoryProps['onFile'];
}) {
  const latest = latestFiles(group.files.filter(file => file.groupId === group.id)).sort((a, b) => b.at - a.at);
  return <>
    <h3>群文件</h3>
    {latest.length > 0 ? latest.map(file => (
      <button type="button" key={file.id} className="bots-memory-side-row"
        aria-label={`打开 ${file.name} 第 ${file.version} 版`} onClick={() => onFile(group.id, file.id)}>
        <span className="bots-memory-icon"><Icon name="file" size={17} /></span>
        <span className="bots-memory-side-text"><strong>{file.name}</strong>
          <small>{[state.bots.find(bot => bot.id === file.botId)?.name, `第 ${file.version} 版`].filter(Boolean).join(' · ')}</small>
        </span>
        <Icon name="forward" size={15} />
      </button>
    )) : <p className="bots-memory-empty">暂无群文件</p>}
    <div className="bots-memory-origin">
      <h3>原对话</h3>
      <button type="button" className="bots-memory-link" onClick={() => onGroup(group.id)}>
        回到对话<Icon name="forward" size={15} />
      </button>
    </div>
  </>;
}

export function BotsMemory({ state, act, initialScope = 'user', initialOwner, onBack, onFile, onGroup }: MemoryProps) {
  const [scope, setScope] = useState(initialScope);
  const [owners, setOwners] = useState<{ bot?: string; group?: string }>(() => (
    initialScope === 'user' ? {} : { [initialScope]: initialOwner }
  ));
  const [, refreshExpiry] = useState(0);
  const [local, ui] = useLocalStore(act);
  const options = scope === 'bot' ? state.bots : scope === 'group' ? state.groups : [];
  const owner = scope === 'user' ? 'self' : owners[scope] ?? options[0]?.id;
  const bot = scope === 'bot' ? state.bots.find(candidate => candidate.id === owner) : undefined;
  const group = scope === 'group' ? state.groups.find(candidate => candidate.id === owner) : undefined;
  const validOwner = scope === 'user' || !!bot || !!group;
  const key = JSON.stringify([scope, owner]);
  const items = validOwner ? state.memories.items.filter(item => item.scope === scope && item.owner === owner) : [];
  const draft = ui.drafts.get(key);
  const edited = draft?.kind === 'edit' ? items.find(item => item.id === draft.item.id) : undefined;
  const time = Date.now();
  const canUndo = (item: BotMemory) => (item.undoUntil ?? 0) > time;
  const nextExpiry = items.reduce((next, item) =>
    item.undoUntil !== undefined && item.undoUntil > time ? Math.min(item.undoUntil, next) : next, Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => refreshExpiry(tick => tick + 1), Math.max(1, nextExpiry - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);
  const removed = items.filter(item => item.deleted && canUndo(item))
    .sort((a, b) => Number(b.id === ui.removed) - Number(a.id === ui.removed));
  const notice = ui.notice?.key === key ? ui.notice : undefined;

  function selectOwner(id: string) {
    if (scope !== 'user') setOwners(current => ({ ...current, [scope]: id }));
  }

  function setDraft(next?: Draft) {
    const drafts = new Map(local.read().drafts);
    if (next) drafts.set(key, next);
    else drafts.delete(key);
    local.update({ drafts, notice: undefined });
  }

  async function run(action: BotMemoryAction, failure: string, after?: () => void) {
    if (local.read().pending) return;
    local.update({ pending: true, notice: undefined });
    try {
      await act(action);
      after?.();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const stale = /这条记忆已(变化|不存在|删除)/.test(message);
      if (stale) await act({ type: 'snapshot' }).catch(() => {});
      const expected = message.match(/这条记忆已(存在|不存在|删除)。|撤销已过期。/);
      local.update({ notice: { key, text: stale && !expected ? '记忆有新版本，请核对后重试。' : expected?.[0] ?? failure, error: true } });
    } finally {
      local.update({ pending: false });
    }
  }

  function save() {
    if (!draft || !validOwner || !owner || !draft.value.trim()) return;
    const value = draft.value.trim();
    if (draft.kind === 'new') {
      const title = draft.title.trim();
      if (title) void run({ type: 'remember', scope, owner, title, value }, '无法保存记忆，请核对标题后重试。', () => {
        setDraft();
        local.update({ notice: { key, text: '已保存' } });
      });
      return;
    }
    if (!edited || edited.deleted || edited.version !== draft.item.version || value === edited.value) return;
    void run({ type: 'editMemory', id: edited.id, version: edited.version, value }, '保存失败，请重试。', () => setDraft());
  }

  function remove(item: BotMemory) {
    void run({ type: 'deleteMemory', id: item.id, version: item.version }, '删除失败，请重试。',
      () => local.update({ removed: item.id }));
  }

  function undo(item: BotMemory) {
    if ((item.undoUntil ?? 0) <= Date.now()) return;
    void run({ type: 'undoMemory', id: item.id, version: item.version }, '撤销失败，请重试。',
      () => local.update({ notice: { key, text: item.deleted ? '已恢复记忆' : '已撤销修改' } }));
  }

  function grant(entry: BotEntry) {
    if (scope !== 'user') return;
    void run({ type: 'grantMemory', entry, allowed: !state.memories.allowed[entry] }, '更新使用范围失败，请重试。');
  }

  const tombstone = (item: BotMemory) => (
    <div className="bots-memory-removed" key={item.id}>
      <span>已删除「{item.title}」</span>
      <button type="button" className="bots-memory-link" aria-label={`撤销删除 ${item.title}`}
        disabled={ui.pending} onClick={() => undo(item)}>撤销</button>
    </div>
  );
  const editor = draft && <MemoryEditor draft={draft} live={edited} pending={ui.pending}
    onChange={setDraft} onSave={save} onCancel={() => setDraft()} />;
  const active = items.filter(item => !item.deleted);

  return <section className="bots-memory" aria-label="记忆">
    <header className="bots-memory-header">
      <nav aria-label="记忆层" className="bots-memory-tabs">
        {scopes.map(tab => <button type="button" key={tab} aria-pressed={scope === tab} onClick={() => setScope(tab)}>
          {scopeLabels[tab]}
        </button>)}
      </nav>
      <button type="button" className="bots-memory-link is-secondary" onClick={onBack}>
        <Icon name="back" size={15} />返回
      </button>
    </header>
    <div className="bots-memory-body">
      <div className="bots-memory-main">
        <div className="bots-memory-owner">
          <div className="bots-memory-subject">
            {bot ? <MemoryAvatar bot={bot} large /> : <span className={`bots-memory-icon bots-memory-owner-icon is-${scope}`}>
              <Icon name={scope === 'user' ? 'single' : scope === 'bot' ? 'agent' : 'chat'} size={21} />
            </span>}
            {scope === 'user' ? <h3>我的偏好</h3> :
              <select value={validOwner ? owner : ''} disabled={options.length === 0}
                aria-label={scope === 'bot' ? '切换 Bot' : '切换讨论组'} onChange={event => selectOwner(event.target.value)}>
                {!validOwner && <option value="" disabled>{scope === 'bot' ? '选择 Bot' : '选择讨论组'}</option>}
                {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
              </select>}
            {bot?.duty && <small>{bot.duty}</small>}
          </div>
          <button type="button" className="pi-button" disabled={ui.pending || !validOwner || !!draft}
            onClick={() => setDraft({ kind: 'new', title: '', value: '' })}>
            <Icon name="plus" size={15} />新增记忆
          </button>
        </div>
        {notice && <p className={notice.error ? 'bots-memory-error' : 'bots-memory-notice'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
        {draft && (draft.kind === 'new' || !edited || edited.deleted) && <div className="bots-memory-record is-editing">
          <h4>{draft.kind === 'new' ? '新增记忆' : draft.item.title}</h4>{editor}
        </div>}
        {validOwner && !active.length && !draft && <p className="bots-memory-empty">暂无记忆</p>}
        {!validOwner && !options.length && <p className="bots-memory-empty">{scope === 'bot' ? '暂无 Bot' : '暂无讨论组'}</p>}
        {active.map(item => draft?.kind === 'edit' && draft.item.id === item.id ? (
          <article className="bots-memory-record is-editing" key={item.id}><h4>{item.title}</h4>{editor}</article>
        ) : (
          <MemoryRecord key={item.id} item={item} pending={ui.pending} editing={!!draft} canUndo={canUndo(item)}
            onEdit={() => setDraft({ kind: 'edit', item, value: item.value })} onDelete={() => remove(item)} onUndo={() => undo(item)} />
        ))}
        {removed.length > 0 && <div className="bots-memory-removals">
          <div role="status">{tombstone(removed[0])}</div>
          {removed.length > 1 && <details><summary>其他已删除记忆</summary>{removed.slice(1).map(tombstone)}</details>}
        </div>}
      </div>
      {(scope === 'user' || !!bot || !!group) && <aside className="bots-memory-side">
        {scope === 'user' && <>
          <h3>允许使用</h3>
          {entries.map(entry => <button type="button" role="switch" key={entry.id}
            aria-checked={state.memories.allowed[entry.id]} disabled={ui.pending} className="bots-memory-side-row"
            onClick={() => grant(entry.id)}>
            <span className="bots-memory-icon"><Icon name={entry.icon} size={17} /></span>
            <strong>{entry.label}</strong><span className="bots-memory-switch" aria-hidden="true" />
          </button>)}
        </>}
        {bot && <>
          <h3>我的 Bots</h3>
          {state.bots.map(candidate => <button type="button" key={candidate.id} aria-pressed={candidate.id === owner}
            className="bots-memory-side-row" onClick={() => selectOwner(candidate.id)}>
            <MemoryAvatar bot={candidate} />
            <span className="bots-memory-side-text"><strong>{candidate.name}</strong><small>{candidate.duty}</small></span>
            {candidate.id === owner && <Icon name="check" size={16} />}
          </button>)}
        </>}
        {group && <GroupReferences group={group} state={state} onFile={onFile} onGroup={onGroup} />}
      </aside>}
    </div>
  </section>;
}
