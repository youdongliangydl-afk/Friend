import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  noteOrigin,
  type NoteAction,
  type NoteKind,
  type NoteResult,
  type TextNote,
} from '../text-memory-types';
import './memory-settings.css';

const MAX_LENGTH = 4000;
const SCOPE_LABEL = { global: '全局', project: '项目', session: '会话' };
const KIND_LABEL: Record<NoteKind, string> = {
  fact: '事实',
  preference: '偏好',
  procedure: '流程',
  checkpoint: '检查点',
  person: '人物',
  commitment: '承诺',
  waiting: '待跟进',
};
const ADD_KINDS = ['preference', 'fact', 'procedure', 'person'] as const;
const day = 86_400_000;
type Notice = { text: string; error?: boolean };
type Draft = { topic: string; text: string; kind: typeof ADD_KINDS[number] };
type Manage = { note: TextNote; text: string; confirm?: 'forget' | 'forbidNote' };
const emptyDraft: Draft = { topic: '', text: '', kind: 'preference' };

function describeError(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
    : '操作失败，请重试';
}

function NoteRow({ note, onManage, editor, disabled }: {
  note: TextNote; onManage: () => void; editor?: ReactNode; disabled: boolean;
}) {
  const expired = note.kind === 'checkpoint' && Date.now() - (note.sourceAt ?? note.updatedAt) >= 7 * day;
  return (
    <article className="memory-row">
      <div className="memory-row-main">
        <div className="memory-row-info">
          <p className="memory-row-text">{note.text}</p>
          {expired && <small className="memory-row-scope">已过期</small>}
        </div>
        <button type="button" className="memory-link memory-muted-link" disabled={disabled}
          aria-label={`管理记忆 ${note.topic}`} title="修改或删除这条记录" onClick={onManage}>
          <Icon name="compose" size={16} />
        </button>
      </div>
      {editor}
    </article>
  );
}

function ForbidPreview({ topic, busy, onCancel, onConfirm }: {
  topic: string; busy: boolean; onCancel: () => void; onConfirm: (preview: string) => void;
}) {
  const [data, setData] = useState<NoteResult>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setData(undefined);
    setError('');
    window.friendPi.textMemory({ op: 'previewForbid', topic }).then(result => {
      if (!active) return;
      if (!result.restriction) setError('暂时无法核对范围，请重试。');
      else setData(result);
    }, reason => { if (active) setError(describeError(reason)); });
    return () => { active = false; };
  }, [topic, attempt]);
  const ids = new Set(data?.restriction?.ids);
  const affected = data?.notes.filter(note => ids.has(note.id));
  const preview = data?.restriction?.preview;
  return (
    <div className="memory-confirm">
      <h3>以后不记「{topic}」？</h3>
      {error ? <p className="memory-danger" role="alert">{error}</p> : !affected
        ? <p role="status">正在核对相关记忆…</p> : <>
          <p>将移除 {affected.length} 条相关记忆及其历史版本，并停止学习这个主题。</p>
          {!!affected.length && <ul>{affected.map(note => <li key={note.id}>
            {SCOPE_LABEL[note.scope]} · {note.topic} · {note.text}
          </li>)}</ul>}
          <p>匹配的个人资料和重点关注也会移除。不推荐规则保留。在「不再学习」解除限制后，已删除的记录不会恢复。</p>
        </>}
      <div className="memory-buttons memory-align-end">
        <button type="button" className="memory-link" disabled={busy} onClick={() => setAttempt(value => value + 1)}>重新核对</button>
        <button type="button" className="pi-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="pi-button memory-danger" disabled={busy || !preview}
          onClick={() => preview && onConfirm(preview)}>移除并停止学习</button>
      </div>
    </div>
  );
}

export function observedPreferences(notes: TextNote[]) {
  return notes.filter(note => note.state === 'accepted' && note.scope === 'global' &&
    note.kind === 'preference' && noteOrigin(note) === 'inferred');
}

export function MemorySettings({ profile, preferences, onChat, excluded, setExcluded }: {
  profile: ReactNode;
  preferences: ReactNode;
  onChat: () => void;
  excluded: string[];
  setExcluded: (topic: string, excluded: boolean) => Promise<void>;
}) {
  const [data, setData] = useState<NoteResult>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [tab, setTab] = useState<'notes' | 'preferences' | 'forbidden'>('notes');
  const [draft, setDraft] = useState<Draft>();
  const [manage, setManage] = useState<Manage>();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(false);
  const [scope, setScope] = useState<TextNote['scope'] | ''>('');
  const [kind, setKind] = useState<NoteKind | ''>('');
  const [newTopic, setNewTopic] = useState('');
  const [confirmTopic, setConfirmTopic] = useState('');

  useEffect(() => window.friendPi.companionChanged(() => {
    if (!pending.current) setReload(version=>version+1);
  }), []);
  useEffect(() => {
    let alive = true;
    window.friendPi.textMemory({ op: 'list' }).then((result) => {
      if (alive) {
        setData(result);
        setLoadError('');
      }
    }, (error: unknown) => {
      if (alive) setLoadError(describeError(error));
    });
    return () => { alive = false; };
  }, [reload]);

  async function execute(work: () => Promise<void>, success: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await work();
      setNotice({ text: success });
    } catch (error) {
      setNotice({ text: describeError(error), error: true });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function act(action: NoteAction, success: string, after?: () => void) {
    return execute(async () => {
      setData(await window.friendPi.textMemory(action));
      after?.();
    }, success);
  }

  function finishManage() {
    setManage(undefined);
    setDraft(undefined);
  }

  function saveDraft(event: FormEvent) {
    event.preventDefault();
    if (!draft?.topic.trim() || !draft.text.trim()) return;
    void act({ op: 'add', topic: draft.topic, text: draft.text, kind: draft.kind }, '已保存记忆', () => {
      setDraft(undefined);
      setTab('notes');
      setSearch(false);
      setQuery('');
      setScope('');
      setKind('');
    });
  }

  function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!manage?.text.trim()) return;
    void act({ op: 'edit', id: manage.note.id, version: manage.note.version, text: manage.text, confirmInference: true }, confirming ? '已确认' : '已修正记忆', finishManage);
  }

  function confirmRemoval(preview?: string) {
    if (!manage?.confirm) return;
    const { note, confirm } = manage;
    void act({ op: confirm, id: note.id, version: note.version, preview },
      confirm === 'forbidNote' ? '禁记已生效' : '已删除记忆', () => {
        finishManage();
        if (confirm === 'forbidNote') setTab('forbidden');
      });
  }

  const keyword = query.normalize('NFKC').trim().toLowerCase();
  const notes = (data?.notes ?? []).filter((note) =>
    (!scope || note.scope === scope) &&
    (!kind || note.kind === kind) &&
    (!keyword || (note.topic + '\n' + note.text).normalize('NFKC').toLowerCase().includes(keyword)));
  const noticeLine = notice && <p className={`memory-notice${notice.error ? ' is-error' : ''}`}
    role={notice.error ? 'alert' : 'status'}>{notice.text}</p>;

  const addForm = draft && (
    <form className="memory-card memory-form" onSubmit={saveDraft}>
      <h3>补充一条记忆</h3>
      <label>记忆内容
        <textarea value={draft.text} required autoFocus rows={3} maxLength={MAX_LENGTH}
          disabled={busy} onChange={(event) => setDraft({ ...draft, text: event.target.value })} />
      </label>
      <div className="memory-form-fields">
        <label>主题
          <input value={draft.topic} required maxLength={120} disabled={busy}
            onChange={(event) => setDraft({ ...draft, topic: event.target.value })} />
        </label>
        <label>类型
          <select value={draft.kind} disabled={busy}
            onChange={(event) => setDraft({ ...draft, kind: event.target.value as Draft['kind'] })}>
            {ADD_KINDS.map((item) => <option key={item} value={item}>{KIND_LABEL[item]}</option>)}
          </select>
        </label>
      </div>
      <div className="memory-buttons memory-align-end">
        <button type="button" className="pi-button" disabled={busy} onClick={() => setDraft(undefined)}>取消</button>
        <button type="submit" className="pi-button" disabled={busy || !draft.topic.trim() || !draft.text.trim()}>确认补充</button>
      </div>
    </form>
  );

  const observations = observedPreferences(data?.notes ?? []);
  const activeNotes = tab === 'preferences' ? observations : notes;
  const excludedTopic = manage && excluded.some(topic => topic.toLowerCase() === manage.note.topic.toLowerCase());
  const confirming = manage && manage.text.trim() === manage.note.text && noteOrigin(manage.note) === 'inferred';
  const editor = manage && (
    <form className="memory-editor memory-form" onSubmit={event => {
      if (manage.confirm) event.preventDefault();
      else saveEdit(event);
    }}>
      <h3>{manage.note.topic} · {SCOPE_LABEL[manage.note.scope]}</h3>
      {manage.confirm === 'forbidNote' ? (
        <ForbidPreview topic={manage.note.topic} busy={busy} onCancel={() => setManage({...manage, confirm:undefined})}
          onConfirm={confirmRemoval} />
      ) : manage.confirm === 'forget' ? (
        <div className="memory-confirm">
          <p>删除「{manage.note.text}」？</p>
          <div className="memory-buttons memory-align-end">
            <button type="button" className="pi-button" disabled={busy}
              onClick={() => setManage({ ...manage, confirm: undefined })}>取消</button>
            <button type="button" className="pi-button memory-danger" disabled={busy}
              onClick={() => confirmRemoval()}>删除本条</button>
          </div>
        </div>
      ) : <>
        <label>记忆内容
          <textarea value={manage.text} maxLength={MAX_LENGTH} required rows={3} autoFocus disabled={busy}
            onChange={(event) => setManage({ ...manage, text: event.target.value })} />
        </label>
        <div className="memory-buttons memory-align-end">
          <button type="button" className="memory-link memory-muted-link" disabled={busy} onClick={finishManage}>取消</button>
          <button type="submit" className="pi-button pi-primary" disabled={busy || !manage.text.trim() ||
            (manage.text.trim() === manage.note.text && !confirming)}>{confirming ? '确认准确' : '保存修改'}</button>
        </div>
        <div className="memory-action-row">
          <span>删除这一条</span>
          <button type="button" className="pi-button" disabled={busy}
            onClick={() => setManage({ ...manage, confirm: 'forget' })}>核对</button>
        </div>
        <div className="memory-action-row">
          <span>以后不记这个主题</span>
          <button type="button" className="pi-button" disabled={busy}
            onClick={() => setManage({ ...manage, confirm: 'forbidNote' })}>查看范围</button>
        </div>
        <div className="memory-action-row">
          <span>主动推荐</span>
          <button type="button" className="memory-link" disabled={busy} onClick={() => {
            void execute(() => setExcluded(manage.note.topic, !excludedTopic), excludedTopic ? '已恢复推荐' : '已停止推荐');
          }}>{excludedTopic ? '恢复推荐' : '停止推荐'}</button>
        </div>
      </>}
      {noticeLine}
    </form>
  );
  const editing = !!manage || !!draft;
  return (
    <section className="memory-settings">
      <header className="memory-header">
        <div>
          <h2>关于你</h2>
          {tab === 'forbidden' && <p>解除限制后，已删除的记忆不会恢复。</p>}
        </div>
        {tab === 'preferences' && <button type="button" className="pi-button" disabled={busy} onClick={onChat}>
          <Icon name="chat" size={16} /> 在主对话调整
        </button>}
      </header>
      <div className="memory-toolbar">
        <div className="memory-tabs" role="group" aria-label="记忆管理">
          {([['notes', '记忆'], ['preferences', '关注偏好'], ['forbidden', '不再学习']] as const).map(([id, label]) => (
            <button key={id} type="button" aria-pressed={tab === id} disabled={busy} onClick={() => {
              if (id === tab) return;
              setTab(id);
              setNotice(undefined);
              setConfirmTopic('');
              setManage(undefined);
              setDraft(undefined);
            }}>{label}</button>
          ))}
        </div>
        {tab === 'notes' && <div className="memory-buttons">
          <button type="button" className="memory-link" aria-expanded={search} disabled={busy || editing} onClick={() => {
            setSearch(!search);
            if (search) { setQuery(''); setScope(''); setKind(''); }
          }}><Icon name="search" size={16} /> 搜索记忆</button>
          <button type="button" className="memory-link" disabled={busy || editing} onClick={() => {
            setDraft(emptyDraft);
            setNotice(undefined);
          }}><Icon name="plus" size={16} /> 补充记忆</button>
        </div>}
      </div>
      {!manage && noticeLine}
      {addForm}
      {tab === 'notes' && !search && profile}
      {tab === 'preferences' && preferences}
      {tab === 'notes' && search && (
        <div className="memory-search">
          <input type="search" autoFocus aria-label="搜索记忆主题或正文" placeholder="搜索主题或正文"
            value={query} onChange={(event) => setQuery(event.target.value)} />
          <select value={scope} aria-label="记忆范围" onChange={(event) => setScope(event.target.value as typeof scope)}>
            <option value="">全部范围</option>
            {Object.entries(SCOPE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <select value={kind} aria-label="记忆类型" onChange={(event) => setKind(event.target.value as typeof kind)}>
            <option value="">全部类型</option>
            {Object.entries(KIND_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
      )}
      {loadError && (
        <div className="memory-state memory-danger">
          <p role="alert">{loadError}</p>
          <button type="button" className="pi-button" onClick={() => { setLoadError(''); setReload(reload + 1); }}>重试读取</button>
        </div>
      )}
      {!data && !loadError && <p className="memory-state" role="status">正在读取记忆…</p>}
      {data && tab !== 'forbidden' && (
        <section className="memory-list memory-group">
          <h3>{tab === 'preferences' ? '其他偏好' : search ? '搜索结果' : '日常习惯与记忆'}</h3>
          {manage && !activeNotes.some(note => note.id === manage.note.id && note.version === manage.note.version) &&
            <div className="memory-confirm" role="alert">这条记忆已变化。
              <button type="button" className="pi-button" onClick={finishManage}>重新查看</button>
            </div>}
          {activeNotes.length === 0 ? <p className="memory-hint" role="status">
            {tab === 'preferences' ? '暂无其他偏好' :
              data.notes.length ? '没有匹配的记忆。' : '暂无记忆'}
          </p> : activeNotes.map(note => (
            <NoteRow key={note.id} note={note} disabled={busy || editing}
              editor={manage?.note.id === note.id && manage.note.version === note.version ? editor : undefined}
              onManage={() => {
                setManage({ note, text: note.text });
                setNotice(undefined);
              }} />
          ))}
        </section>
      )}
      {data && tab === 'forbidden' && (
        <div className="memory-forbidden">
          <form className="memory-search" onSubmit={(event) => {
            event.preventDefault();
            if (newTopic.trim()) setConfirmTopic(newTopic.trim());
          }}>
            <input value={newTopic} maxLength={120} onChange={(event) => {
              setNewTopic(event.target.value);
              setConfirmTopic('');
            }} aria-label="禁记主题" placeholder="输入要禁止记忆的主题" disabled={busy} />
            <button type="submit" className="pi-button" disabled={busy || !newTopic.trim()}>添加禁记主题</button>
          </form>
          {confirmTopic && (
            <ForbidPreview key={confirmTopic} topic={confirmTopic} busy={busy} onCancel={() => setConfirmTopic('')}
              onConfirm={preview => void act({ op: 'forbid', topic: confirmTopic, preview }, '禁记已生效', () => {
                setConfirmTopic('');
                setNewTopic('');
              })} />
          )}
          {data.forbidden.map((rule) => (
            <article className="memory-card memory-rule" key={rule.id}>
              <div className="memory-rule-header">
                <h3><Icon name="shield" size={20} /> {rule.topic}</h3>
                <span className="memory-badge">已生效</span>
              </div>
              <div className="memory-manage-actions">
                <button type="button" className="pi-button" disabled={busy}
                  onClick={() => void act({ op: 'allow', id: rule.id }, '限制已解除')}>解除限制</button>
              </div>
            </article>
          ))}
          {data.forbidden.length === 0 && <p className="memory-state">还没有禁记主题。</p>}
        </div>
      )}
    </section>
  );
}
