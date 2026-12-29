import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  noteOrigin,
  type NoteAction,
  type NoteKind,
  type NoteOrigin,
  type NoteResult,
  type NoteSourceDetail,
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
const ORIGIN_LABEL: Record<NoteOrigin, string> = {
  explicit: '你明确说过',
  corrected: '你已修正',
  inferred: '助理推测',
};
const ADD_KINDS = ['preference', 'fact', 'procedure', 'person'] as const;
const day = 86_400_000;
const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

type Notice = { text: string; error?: boolean };
type Draft = { topic: string; text: string; kind: typeof ADD_KINDS[number] };
type Manage = { note: TextNote; text: string; confirm?: 'forget' | 'forbidNote' };
const emptyDraft: Draft = { topic: '', text: '', kind: 'preference' };

function describeError(error: unknown) {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
    : '操作失败，请重试';
}

function sourceDate(at: number | undefined): string {
  return at !== undefined && Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? date.format(at) : '';
}

function SourceList({ note }: { note: TextNote }) {
  const [sources, setSources] = useState<NoteSourceDetail[]>();
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    window.friendPi.textMemory({ op: 'sources', id: note.id, version: note.version })
      .then(({ sourceDetails }) => {
        if (alive) setSources(sourceDetails ?? []);
      }, (error: unknown) => {
        if (alive) setError(describeError(error));
      });
    return () => { alive = false; };
  }, [note.id, note.version]);

  return (
    <div className="memory-source-panel">
      {error ? <p role="alert">{error}</p> : sources === undefined ? <p role="status">正在查看来源…</p>
        : sources.length === 0 ? <p>没有保存来源。</p> : sources.map((source, index) => (
          <div className="memory-source" key={String(source.entryId ?? source.name) + index}>
            <div className="memory-source-meta">
              <span>{[sourceDate(source.at), source.name].filter(Boolean).join(' · ')}</span>
              {source.unavailable ? <span>来源已不可用</span> : source.target && (
                <button type="button" className="memory-link" onClick={() => {
                  window.dispatchEvent(new CustomEvent('friend:memory-source', { detail: source.target }));
                }}>定位原文</button>
              )}
            </div>
            {source.text && <p>{source.text}</p>}
          </div>
        ))}
    </div>
  );
}

function NoteBadge({ note }: { note: TextNote }) {
  const origin = noteOrigin(note);
  return <span className="memory-badge" data-origin={origin}>{ORIGIN_LABEL[origin]}</span>;
}

function NoteRow({
  note, expanded, changeExpanded, onManage,
}: { note: TextNote; expanded: boolean; changeExpanded: () => void; onManage: () => void }) {
  const age = Date.now() - (note.sourceAt ?? note.updatedAt);
  return (
    <article className="memory-row">
      <div className="memory-row-main">
        <div className="memory-row-info">
          <div className="memory-row-meta">
            <span>{note.topic}</span><NoteBadge note={note} />
          </div>
          <p className="memory-row-text">{note.text}</p>
          <small className="memory-row-scope">
            {KIND_LABEL[note.kind]} · {SCOPE_LABEL[note.scope]}
            {note.kind === 'checkpoint' && age >= 7 * day && ' · 已过期'}
            {note.kind === 'preference' && noteOrigin(note) === 'inferred' && age >= 180 * day &&
              ' · 较早的推测，降低召回优先级'}
          </small>
        </div>
        <div className="memory-buttons">
          <button type="button" className="memory-link" aria-expanded={expanded}
            aria-label={`查看来源 ${note.topic}`} onClick={changeExpanded}>{expanded ? '收起来源' : '查看来源'}</button>
          <button type="button" className="pi-button" aria-label={`管理记忆 ${note.topic}`} onClick={onManage}>管理</button>
        </div>
      </div>
      {expanded && <SourceList note={note} />}
    </article>
  );
}

export function MemorySettings({ profile, excluded, setExcluded }: {
  profile: ReactNode;
  excluded: string[];
  setExcluded: (topic: string, excluded: boolean) => Promise<void>;
}) {
  const [data, setData] = useState<NoteResult>();
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [tab, setTab] = useState<'notes' | 'forbidden'>('notes');
  const [draft, setDraft] = useState<Draft>();
  const [manage, setManage] = useState<Manage>();
  const [expanded, setExpanded] = useState<string>();
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState(false);
  const [scope, setScope] = useState<TextNote['scope'] | ''>('');
  const [kind, setKind] = useState<NoteKind | ''>('');
  const [newTopic, setNewTopic] = useState('');
  const [confirmTopic, setConfirmTopic] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);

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
    setExpanded(undefined);
    requestAnimationFrame(() => heading.current?.focus());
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
    void act({ op: 'edit', id: manage.note.id, version: manage.note.version, text: manage.text }, '已修正记忆', finishManage);
  }

  function confirmRemoval() {
    if (!manage?.confirm) return;
    const { note, confirm } = manage;
    void act({ op: confirm, id: note.id, version: note.version },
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
        <textarea value={draft.text} required autoFocus={!manage} rows={3} maxLength={MAX_LENGTH}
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
        {!manage && <button type="button" className="pi-button" disabled={busy} onClick={() => setDraft(undefined)}>取消</button>}
        <button type="submit" className="pi-button" disabled={busy || !draft.topic.trim() || !draft.text.trim()}>确认补充</button>
      </div>
    </form>
  );

  if (manage) {
    const excludedTopic = excluded.some((topic) => topic.toLowerCase() === manage.note.topic.toLowerCase());
    return (
      <section className="memory-settings">
        <header className="memory-header">
          <div><h2>管理记忆</h2><p>{SCOPE_LABEL[manage.note.scope]} / {manage.note.topic}</p></div>
          <button type="button" className="pi-button" disabled={busy} onClick={finishManage}>返回关于你</button>
        </header>
        {noticeLine}
        <form className="memory-card memory-form" onSubmit={saveEdit}>
          <div className="memory-original"><NoteBadge note={manage.note} /><span>{manage.note.text}</span></div>
          <label>我希望你这样理解
            <textarea value={manage.text} maxLength={MAX_LENGTH} required rows={3} autoFocus disabled={busy}
              onChange={(event) => setManage({ ...manage, text: event.target.value })} />
          </label>
          <p className="memory-hint">保存后，这条记忆会标为「你已修正」，优先用于之后的对话。</p>
          {manage.confirm ? (
            <div className="memory-confirm">
              <p>{manage.confirm === 'forbidNote'
                ? '删除这个主题已有的记忆，并阻止从后续对话和资料中学习该主题。'
                : '删除当前这条记忆。以后的新内容仍可用于学习。'}</p>
              <div className="memory-buttons memory-align-end">
                <button type="button" className="pi-button" disabled={busy}
                  onClick={() => setManage({ ...manage, confirm: undefined })}>取消</button>
                <button type="button" className="pi-button pi-primary" disabled={busy}
                  onClick={confirmRemoval}>{manage.confirm === 'forbidNote' ? '确认以后不记' : '确认删除'}</button>
              </div>
            </div>
          ) : (
            <div className="memory-manage-actions">
              <div className="memory-buttons">
                <button type="button" className="pi-button memory-danger" disabled={busy}
                  onClick={() => setManage({ ...manage, confirm: 'forget' })}>删除这条</button>
                <button type="button" className="pi-button" disabled={busy}
                  onClick={() => setManage({ ...manage, confirm: 'forbidNote' })}>以后不记这类</button>
                <button type="button" className="memory-link" disabled={busy} onClick={() => {
                  void execute(() => setExcluded(manage.note.topic, !excludedTopic), excludedTopic ? '已恢复推荐' : '已停止推荐');
                }}>{excludedTopic ? '恢复推荐' : '停止推荐'}</button>
              </div>
              <div className="memory-buttons">
                <button type="button" className="memory-link memory-muted-link" disabled={busy} onClick={finishManage}>取消</button>
                <button type="submit" className="pi-button pi-primary" disabled={busy || !manage.text.trim() ||
                  (manage.text.trim() === manage.note.text && noteOrigin(manage.note) !== 'inferred')}>保存修改</button>
              </div>
            </div>
          )}
        </form>
        {addForm}
      </section>
    );
  }

  return (
    <section className="memory-settings">
      <header className="memory-header">
        <div>
          <h2 ref={heading} tabIndex={-1}>助理对你的了解</h2>
          <p>你可以补充或纠正记忆，也可以指定哪些内容以后不记。</p>
        </div>
        <button type="button" className="pi-button pi-primary" disabled={busy} onClick={() => {
          setDraft(emptyDraft);
          setNotice(undefined);
        }}><Icon name="plus" size={16} /> 补充记忆</button>
      </header>
      {noticeLine}
      {addForm}
      <div className="memory-toolbar">
        <div className="memory-tabs" role="group" aria-label="记忆管理">
          <button type="button" aria-pressed={tab === 'notes'} onClick={() => setTab('notes')}>助理的了解</button>
          <button type="button" aria-pressed={tab === 'forbidden'} onClick={() => setTab('forbidden')}>以后不记</button>
        </div>
        {tab === 'notes' && <button type="button" className="pi-button" aria-expanded={search} onClick={() => {
          setSearch(!search);
          if (search) { setQuery(''); setScope(''); setKind(''); }
        }}><Icon name="search" size={16} /> 搜索记忆</button>}
      </div>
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
      {data && tab === 'notes' && (
        <div className="memory-list">
          {notes.length === 0 ? <p className="memory-state" role="status">
            {data.notes.length ? '没有匹配的记忆。' : '还没有记忆。你可以补充一条，或在主对话中告诉我。'}
          </p> : notes.map((note) => (
            <NoteRow key={note.id} note={note} expanded={expanded === note.id}
              changeExpanded={() => setExpanded((current) => current === note.id ? undefined : note.id)}
              onManage={() => {
                setManage({ note, text: note.text });
                setNotice(undefined);
                setDraft(emptyDraft);
              }} />
          ))}
        </div>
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
            <div className="memory-confirm">
              <p>删除「{confirmTopic}」的现有记忆，并停止以后学习这个主题。</p>
              <div className="memory-buttons memory-align-end">
                <button type="button" className="pi-button" disabled={busy} onClick={() => setConfirmTopic('')}>取消</button>
                <button type="button" className="pi-button pi-primary" disabled={busy}
                  onClick={() => void act({ op: 'forbid', topic: confirmTopic }, '禁记已生效', () => {
                    setConfirmTopic('');
                    setNewTopic('');
                  })}>确认以后不记</button>
              </div>
            </div>
          )}
          {data.forbidden.map((rule) => (
            <article className="memory-card memory-rule" key={rule.id}>
              <div className="memory-rule-header">
                <h3><Icon name="shield" size={20} /> {rule.topic}</h3>
                <span className="memory-badge" data-origin="explicit">已生效</span>
              </div>
              <p>对话和资料中的相关内容将跳过记忆整理。当前任务仍可按你的要求使用相关资料。</p>
              <div className="memory-manage-actions">
                <span className="memory-hint">解除限制仅适用于之后的新内容。</span>
                <button type="button" className="pi-button" disabled={busy}
                  onClick={() => void act({ op: 'allow', id: rule.id }, '已解除限制')}>解除限制</button>
              </div>
            </article>
          ))}
          {data.forbidden.length === 0 && <p className="memory-state">还没有禁记主题。</p>}
          <p className="memory-notice">在设置的「电脑感知」和「应用与服务」中可以停止读取相关资料。</p>
        </div>
      )}
      {profile}
    </section>
  );
}
