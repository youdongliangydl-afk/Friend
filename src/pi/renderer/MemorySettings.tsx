import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { NoteKind, NoteScope, TextNote } from '../text-memory-types';
import './memory-settings.css';

const textMemory = (action: import('../text-memory-types').NoteAction) => window.friendPi.textMemory(action);

const MAX_LENGTH = 4000;
/** 条目达到这个数量才出现搜索与筛选，默认保持简洁。 */
const SEARCH_THRESHOLD = 6;
/** 检查点超过更新时间 7 天就不再参与召回。 */
const CHECKPOINT_TTL = 7 * 24 * 60 * 60 * 1000;

const SCOPE_LABEL: Record<TextNote['scope'], string> = {
  global: '全局',
  project: '项目',
  session: '会话',
};

const KIND_LABEL: Record<TextNote['kind'], string> = {
  fact: '事实',
  preference: '偏好',
  procedure: '流程',
  checkpoint: '检查点',
  person: '人物',
  commitment: '承诺',
  waiting: '待跟进',
};

const SCOPE_USAGE: Record<NoteScope, string> = {
  global: '适用于所有项目和会话',
  project: '仅适用于当前项目',
  session: '仅适用于当前会话',
};

const SCOPE_OPTIONS: readonly NoteScope[] = ['global', 'project', 'session'];
const KIND_OPTIONS: readonly NoteKind[] = [
  'fact',
  'preference',
  'procedure',
  'checkpoint',
  'person',
  'commitment',
  'waiting',
];
const FOLLOW_UP_FILTER = 'follow-up';
type KindFilter = NoteKind | typeof FOLLOW_UP_FILTER | '';

/** 折叠时不挂载来源原文，全文检索仍只命中记忆正文。 */
function EvidenceDetails({ note }: { note: TextNote }) {
  const [open, setOpen] = useState(false);
  const quotes = [...new Set(note.evidence.map((item) => item.text.replace(/\s+/g, ' ').trim()))];
  return (
    <details className="memory-row-evidence" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>查看来源文本（{quotes.length}）</summary>
      {open && (
        <div>
          {quotes.map((text) => (
            <p key={text}>{`${text.slice(0, 400)}${text.length > 400 ? '…' : ''}`}</p>
          ))}
        </div>
      )}
    </details>
  );
}

function isScope(value: string): value is NoteScope {
  return value === 'global' || value === 'project' || value === 'session';
}

function isKind(value: string): value is NoteKind {
  return KIND_OPTIONS.some((kind) => kind === value);
}

function isKindFilter(value: string): value is KindFilter {
  return value === FOLLOW_UP_FILTER || isKind(value);
}

function message(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || fallback;
}

/** 只给固定日期，不做动态倒计时，列表刷新前后读起来一致。 */
function formatDate(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function MemorySettings() {
  const [notes, setNotes] = useState<TextNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string>();
  const [editingId, setEditingId] = useState<string>();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<NoteScope | ''>('');
  const [kindFilter, setKindFilter] = useState<KindFilter>('');
  const [profileOnly, setProfileOnly] = useState(false);
  const [confirmForget, setConfirmForget] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    let alive = true;
    textMemory({ op: 'list' })
      .then((result) => {
        if (!alive) return;
        setNotes(result.notes);
        setLoadError(undefined);
      })
      .catch((error: unknown) => {
        if (alive) setLoadError(message(error, '记忆读取失败，请稍后重试'));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const focusEditButton = useCallback((id: string) => {
    editButtons.current.get(id)?.focus();
  }, []);

  const startEdit = useCallback((note: TextNote) => {
    setEditingId(note.id);
    setDraft(note.text);
    setConfirmForget(undefined);
    setSaveError(undefined);
  }, []);

  const cancel = useCallback(() => {
    if (!editingId) return;
    const id = editingId;
    setEditingId(undefined);
    setDraft('');
    setSaveError(undefined);
    focusEditButton(id);
  }, [editingId, focusEditButton]);

  const commit = useCallback(async () => {
    const note = notes.find((item) => item.id === editingId);
    const text = draft.trim();
    if (saving || !text || text.length > MAX_LENGTH) return;
    if (!note) {
      // 数据刷新后这条不在了：草稿原样留在输入框里，不清空。
      setSaveError('这条记忆已不在列表中，暂时无法保存');
      return;
    }
    setSaving(true);
    setSaveError(undefined);
    try {
      const result = await textMemory({ op: 'edit', id: note.id, version: note.version, text });
      setNotes(result.notes);
      setEditingId(undefined);
      setDraft('');
      focusEditButton(note.id);
    } catch (error) {
      // 输入原样保留，方便改完再试一次。
      setSaveError(message(error, '保存失败，请重试'));
    } finally {
      setSaving(false);
    }
  }, [draft, editingId, focusEditButton, notes, saving]);

  const forget = useCallback(
    async (note: TextNote) => {
      if (saving) return;
      setSaving(true);
      setSaveError(undefined);
      try {
        const result = await textMemory({ op: 'forget', id: note.id, version: note.version });
        setNotes(result.notes);
        setConfirmForget(undefined);
        heading.current?.focus();
      } catch (error) {
        setSaveError(message(error, '忘记失败，请重试'));
      } finally {
        setSaving(false);
      }
    },
    [saving],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const native = event.nativeEvent;
      if (native.isComposing || native.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void commit();
      }
    },
    [cancel, commit],
  );

  const onSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      const native = event.nativeEvent;
      if (native.isComposing || native.keyCode === 229) return;
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (query !== '') {
        setQuery('');
        return;
      }
      // 搜索词已经空了，再按一次把范围和类型一起放回「全部」。
      setScopeFilter('');
      setKindFilter('');
    },
    [query],
  );

  const now = Date.now();
  const keyword = query.trim().toLowerCase();
  const hasFilter = keyword !== '' || scopeFilter !== '' || kindFilter !== '' || profileOnly;
  const profileCount = notes.filter((note) => note.profile).length;
  const commitmentCount = notes.filter((note) => note.kind === 'commitment').length;
  const waitingCount = notes.filter((note) => note.kind === 'waiting').length;
  const followUpOnly = kindFilter === FOLLOW_UP_FILTER;

  const matched = useMemo(() => {
    if (!hasFilter) return notes;
    return notes.filter((note) => {
      if (profileOnly && !note.profile) return false;
      if (scopeFilter && note.scope !== scopeFilter) return false;
      if (kindFilter === FOLLOW_UP_FILTER) {
        if (note.kind !== 'commitment' && note.kind !== 'waiting') return false;
      } else if (kindFilter && note.kind !== kindFilter) {
        return false;
      }
      if (!keyword) return true;
      return note.topic.toLowerCase().includes(keyword) || note.text.toLowerCase().includes(keyword);
    });
  }, [hasFilter, keyword, kindFilter, notes, profileOnly, scopeFilter]);

  // 正在编辑的那条永远留在列表里，筛选和刷新都不会把输入框连同草稿一起卸载。
  const visible = useMemo(() => {
    if (!editingId || matched.length === notes.length) return matched;
    const matchedIds = new Set(matched.map((note) => note.id));
    if (matchedIds.has(editingId)) return matched;
    if (!notes.some((note) => note.id === editingId)) return matched;
    return notes.filter((note) => note.id === editingId || matchedIds.has(note.id));
  }, [editingId, matched, notes]);

  const showToolbar = notes.length >= SEARCH_THRESHOLD;
  const countText = hasFilter ? `匹配 ${matched.length} / ${notes.length} 条` : `共 ${notes.length} 条`;

  return (
    <section className="memory-settings pref-block" data-pref-anchor="记忆">
      <h2 ref={heading} tabIndex={-1}>
        记忆
      </h2>
      <p className="memory-settings-hint">
        新记忆经模型认可后立即在当前会话生效；适合更广范围时，模型也可能将其扩大到项目或全局。也可以直接告诉
        Friend 想记住什么。
      </p>

      {(profileCount > 0 || profileOnly) && !loading && !loadError && (
        <div className="memory-profile">
          <div>
            <h3>全局偏好画像</h3>
            <p>{profileCount} 项全局偏好 · 适用于所有项目和会话</p>
          </div>
          <button
            type="button"
            className="memory-row-edit"
            aria-pressed={profileOnly}
            onClick={() => setProfileOnly((value) => !value)}
          >
            {profileOnly ? '显示全部记忆' : '仅显示画像偏好'}
          </button>
        </div>
      )}

      {(commitmentCount + waitingCount > 0 || followUpOnly) && !loading && !loadError && (
        <div className="memory-profile">
          <div>
            <h3>承诺与待跟进</h3>
            <p>
              {commitmentCount} 项承诺 · {waitingCount} 项待跟进
            </p>
          </div>
          <button
            type="button"
            className="memory-row-edit"
            aria-pressed={followUpOnly}
            onClick={() => setKindFilter(followUpOnly ? '' : FOLLOW_UP_FILTER)}
          >
            {followUpOnly ? '显示全部记忆' : '查看承诺与待跟进'}
          </button>
        </div>
      )}

      {loading ? (
        <p className="memory-settings-state" role="status">
          正在读取记忆…
        </p>
      ) : loadError ? (
        <p className="memory-settings-state is-error" role="status">
          {loadError}
        </p>
      ) : notes.length === 0 ? (
        <p className="memory-settings-state" role="status">
          还没有记忆。在会话里告诉我你的偏好，它会出现在这里。
        </p>
      ) : (
        <>
          {showToolbar && (
            <div className="memory-settings-toolbar">
              <input
                type="search"
                className="memory-settings-search"
                aria-label="搜索记忆"
                placeholder="搜索主题或正文"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onSearchKeyDown}
              />
              <select
                className="memory-settings-filter"
                aria-label="按范围筛选记忆"
                value={scopeFilter}
                onChange={(event) => setScopeFilter(isScope(event.target.value) ? event.target.value : '')}
              >
                <option value="">全部范围</option>
                {SCOPE_OPTIONS.map((scope) => (
                  <option key={scope} value={scope}>
                    {SCOPE_LABEL[scope]}
                  </option>
                ))}
              </select>
              <select
                className="memory-settings-filter"
                aria-label="按类型筛选记忆"
                value={kindFilter}
                onChange={(event) =>
                  setKindFilter(isKindFilter(event.target.value) ? event.target.value : '')
                }
              >
                <option value="">全部类型</option>
                {KIND_OPTIONS.map((kind) => (
                  <option key={kind} value={kind}>
                    {KIND_LABEL[kind]}
                  </option>
                ))}
                <option value={FOLLOW_UP_FILTER}>承诺与待跟进</option>
              </select>
              <p className="memory-settings-count" role="status">
                {countText}
              </p>
            </div>
          )}

          {visible.length === 0 ? (
            <p className="memory-settings-state" role="status">
              没有匹配的记忆。换一个关键词，或把筛选改回「全部」。
            </p>
          ) : (
            <div className="memory-settings-list">
              {visible.map((note) => {
                const editing = note.id === editingId;
                const updated = formatDate(note.updatedAt);
                const expired =
                  note.kind === 'checkpoint' && now - (note.sourceAt ?? note.updatedAt) >= CHECKPOINT_TTL;
                return (
                  <article className="memory-row" key={note.id}>
                    <div className="memory-row-head">
                      <strong className="memory-row-topic">{note.topic}</strong>
                      {!editing && (
                        <div className="memory-row-tools">
                          <button
                            type="button"
                            className="memory-row-edit"
                            aria-label={`编辑记忆 ${note.topic}`}
                            ref={(node) => {
                              if (node) editButtons.current.set(note.id, node);
                              else editButtons.current.delete(note.id);
                            }}
                            onClick={() => startEdit(note)}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="memory-row-edit"
                            aria-label={`忘记记忆 ${note.topic}`}
                            onClick={() => {
                              setConfirmForget(note.id);
                              setSaveError(undefined);
                            }}
                          >
                            忘记
                          </button>
                        </div>
                      )}
                    </div>

                    {editing ? (
                      <div className="memory-row-editor" onKeyDown={onKeyDown}>
                        <textarea
                          aria-label="记忆内容"
                          value={draft}
                          maxLength={MAX_LENGTH}
                          rows={Math.min(8, Math.max(2, draft.split('\n').length))}
                          autoFocus
                          disabled={saving}
                          onChange={(event) => {
                            setDraft(event.target.value);
                            setSaveError(undefined);
                          }}
                        />
                        <div className="memory-row-actions">
                          <small className="memory-row-count">
                            {draft.length} / {MAX_LENGTH}
                          </small>
                          {saveError && (
                            <span className="memory-row-error" role="status">
                              {saveError}
                            </span>
                          )}
                          <button type="button" className="pi-button" onClick={cancel} disabled={saving}>
                            取消
                          </button>
                          <button
                            type="button"
                            className="pi-button pi-primary"
                            onClick={() => void commit()}
                            disabled={saving || !draft.trim() || draft.trim() === note.text}
                          >
                            {saving ? '保存中…' : '保存'}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <p className="memory-row-text">{note.text}</p>
                        <small className="memory-row-meta">
                          <span className="memory-row-scope">{SCOPE_LABEL[note.scope]}</span>
                          <span className="memory-row-scope-usage">{SCOPE_USAGE[note.scope]}</span>
                          {' · '}
                          {KIND_LABEL[note.kind]}
                          {updated && <> · 修改于 {updated}</>}
                          {note.kind === 'checkpoint' && (
                            <>
                              {' · '}
                              <span className={expired ? 'memory-row-flag is-expired' : 'memory-row-flag'}>
                                {expired ? '已过期，不再召回，仍可查看编辑' : '有效，仅原会话召回'}
                              </span>
                            </>
                          )}
                          {note.profile && (
                            <>
                              {' · '}
                              <span className="memory-row-profile">
                                偏好画像 ·{' '}
                                {note.profile.assistant ? '来源含 Doro 对话' : '来源不含 Doro 对话'}
                              </span>
                            </>
                          )}
                        </small>
                        {note.evidence.length > 0 && <EvidenceDetails note={note} />}
                        {confirmForget === note.id && (
                          <div className="memory-row-confirm">
                            <span>忘记后不再用于对话，且无法恢复。</span>
                            {saveError && (
                              <span className="memory-row-error" role="status">
                                {saveError}
                              </span>
                            )}
                            <button
                              type="button"
                              className="pi-button"
                              disabled={saving}
                              onClick={() => {
                                setConfirmForget(undefined);
                                setSaveError(undefined);
                                focusEditButton(note.id);
                              }}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="pi-button pi-primary"
                              aria-label="确认忘记"
                              disabled={saving}
                              onClick={() => void forget(note)}
                            >
                              {saving ? '忘记中…' : '确认忘记'}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}
