import { useState } from 'react';
import './archived-sessions.css';
import type { Session } from '../shared';
import { Icon } from '../../renderer/Icons';
import { nameOf, type Act } from './Conversation';
import { loadOrganization, projectName } from './sidebar-organization';

const projectOf = (s: Session) => (s.temporary ? 'temporary' : s.workspace);
const baseNameOf = (project: string) =>
  project
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || project;
const originalLabelOf = (project: string) =>
  project === 'temporary' ? '临时会话' : nameOf(project) || baseNameOf(project) || project;

export function ArchivedSessions({
  sessions,
  open,
  act,
}: {
  sessions: Session[];
  open: (id: string) => void;
  act: Act;
}) {
  const organization = loadOrganization().state;
  const labelOf = (project: string) =>
    project === 'temporary' ? '临时会话' : projectName(organization, project) || originalLabelOf(project);
  const [query, setQuery] = useState(''),
    [scope, setScope] = useState('');
  const [pending, setPending] = useState<string>(),
    [notice, setNotice] = useState<{ title: string; id?: string }>();
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [deleting, setDeleting] = useState<Session>();
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const busy = !!pending || batchBusy || deleteBusy;
  const archived = sessions
    .filter((s) => s.kind === 'chat' && s.archived && !s.taskId)
    .sort((a, b) => b.updated - a.updated);
  const projects = Array.from(new Set(archived.map(projectOf)));
  const current = projects.includes(scope) ? scope : '';
  const displayLabel = (project: string) => {
    const base = labelOf(project);
    const ambiguous = projects.filter((p) => labelOf(p) === base).length > 1;
    return ambiguous && base !== project ? base + '（' + project + '）' : base;
  };
  const needle = query.trim().toLocaleLowerCase();
  const rows = archived.filter((s) => {
    const project = projectOf(s);
    if (current && project !== current) return false;
    if (!needle) return true;
    const values = [s.title, labelOf(project)];
    if (!s.temporary) {
      values.push(originalLabelOf(project), baseNameOf(project), project, s.workspace);
    }
    return values.some((value) => value.toLocaleLowerCase().includes(needle));
  });
  const selectedRows = rows.filter((s) => selected.has(s.id));
  const allCurrentSelected = rows.length > 0 && rows.every((s) => selected.has(s.id));
  const hasChild = (id: string) => sessions.some((s) => s.parentId === id);
  const canDelete = (s: Session) =>
    s.archived &&
    !s.taskId &&
    !s.takeover &&
    !s.isChild &&
    !s.parentId &&
    !s.managed &&
    !s.delegationRoot &&
    !s.quota &&
    !['starting', 'running', 'waiting'].includes(s.status) &&
    !hasChild(s.id);
  const groups = new Map<string, Session[]>();
  for (const session of rows) {
    const project = projectOf(session);
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project)!.push(session);
  }
  function changeQuery(value: string) {
    setQuery(value);
    setSelected(new Set());
  }
  function changeScope(value: string) {
    setScope(value);
    setSelected(new Set());
  }
  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function toggleSelectAll() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (rows.length && rows.every((s) => next.has(s.id))) {
        for (const s of rows) next.delete(s.id);
      } else {
        for (const s of rows) next.add(s.id);
      }
      return next;
    });
  }
  function enterBatch() {
    if (busy || !rows.length) return;
    setSelecting(true);
    setSelected(new Set());
  }
  function cancelBatch() {
    if (batchBusy) return;
    setSelecting(false);
    setSelected(new Set());
  }
  async function restore(session: Session) {
    if (busy) return;
    setPending(session.id);
    setNotice(undefined);
    try {
      await act({ type: 'update', id: session.id, patch: { archived: false } });
      if (scope && archived.filter((s) => projectOf(s) === scope).length === 1) {
        setScope('');
        setSelected(new Set());
      } else {
        setSelected((prev) => {
          if (!prev.has(session.id)) return prev;
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
      setNotice({ id: session.id, title: '已恢复「' + session.title + '」' });
    } catch {
      setNotice({ title: '恢复失败，请检查会话状态后重试。' });
    } finally {
      setPending(undefined);
    }
  }
  function beginDelete(session: Session) {
    if (busy) return;
    setDeleteError('');
    setDeleting(session);
  }
  function cancelDelete() {
    if (deleteBusy) return;
    setDeleteError('');
    setDeleting(undefined);
  }
  async function deleteSession() {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError('');
    try {
      await act({ type: 'deleteArchivedSession', id: deleting.id });
      setSelected((prev) => {
        if (!prev.has(deleting.id)) return prev;
        const next = new Set(prev);
        next.delete(deleting.id);
        return next;
      });
      setNotice({ title: '已永久删除「' + deleting.title + '」' });
      setDeleting(undefined);
    } catch (error) {
      setDeleteError(
        (error instanceof Error ? error.message : String(error)).replace(
          /^Error invoking remote method '[^']+': Error: /,
          '',
        ) || '永久删除失败，请重试。',
      );
    } finally {
      setDeleteBusy(false);
    }
  }
  async function restoreSelected() {
    if (busy || !selecting) return;
    const targets = rows.filter((s) => selected.has(s.id));
    if (!targets.length) return;
    setBatchBusy(true);
    setNotice(undefined);
    let restored = 0;
    let failed = 0;
    for (const session of targets) {
      try {
        await act({ type: 'update', id: session.id, patch: { archived: false } });
        restored += 1;
        setSelected((prev) => {
          if (!prev.has(session.id)) return prev;
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      } catch {
        failed += 1;
      }
    }
    setBatchBusy(false);
    if (failed) {
      setNotice({
        title: `已恢复 ${restored} 个任务，恢复失败 ${failed} 个，请检查会话状态后重试。`,
      });
    } else {
      setSelecting(false);
      setSelected(new Set());
      setNotice({ title: `已恢复 ${restored} 个任务` });
    }
  }
  return (
    <section className="pref-archives" aria-label="已归档任务列表">
      <div className="pref-archive-filter" data-pref-anchor="搜索已归档任务">
        <label className="pref-archive-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="搜索已归档任务"
            placeholder="搜索已归档任务"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="pref-archive-clear"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => changeQuery('')}
            >
              <span aria-hidden="true">×</span>
            </button>
          )}
        </label>
        <select value={current} onChange={(e) => changeScope(e.target.value)} aria-label="筛选归档项目">
          <option value="">所有项目</option>
          {projects.map((project) => (
            <option value={project} key={project}>
              {displayLabel(project)}
            </option>
          ))}
        </select>
      </div>
      <div className="pref-archive-toolbar">
        <span className="pref-archive-count" aria-live="polite" aria-label={'结果数 ' + rows.length}>
          {rows.length} 条结果
        </span>
        {!selecting ? (
          <button
            type="button"
            className="pi-button pref-archive-batch"
            disabled={!rows.length || busy}
            onClick={enterBatch}
          >
            批量恢复
          </button>
        ) : (
          <>
            <button
              type="button"
              className="pi-button"
              aria-label="全选当前结果"
              aria-pressed={allCurrentSelected}
              disabled={!rows.length || batchBusy}
              onClick={toggleSelectAll}
            >
              全选当前结果
            </button>
            <button type="button" className="pi-button" disabled={batchBusy} onClick={cancelBatch}>
              取消
            </button>
            <button
              type="button"
              className="pi-button pref-archive-confirm"
              aria-label="确认恢复"
              disabled={!selectedRows.length || busy}
              onClick={() => void restoreSelected()}
            >
              <span>确认恢复</span>
              <span className="pref-archive-confirm-count" aria-hidden="true">
                （{selectedRows.length}）
              </span>
            </button>
          </>
        )}
      </div>
      {notice && (
        <div className="pref-archive-result" role="status">
          <span>{notice.title}</span>
          {notice.id && <button onClick={() => open(notice.id!)}>打开会话</button>}
        </div>
      )}
      {!rows.length && (
        <p className="pref-archives-empty">{archived.length ? '没有匹配的已归档任务' : '暂无已归档任务'}</p>
      )}
      {Array.from(groups).map(([path, group]) => (
        <section key={path} className="pref-block">
          <h2 title={path === 'temporary' ? '临时会话' : path}>
            <Icon name="folder" size={16} />
            {displayLabel(path)}
            <small>{group.length}</small>
          </h2>
          <div className="pref-block-rows">
            {group.map((s) => (
              <div
                className={'pref-archive-row' + (selecting ? ' pref-archive-row-selecting' : '')}
                key={s.id}
              >
                {selecting && (
                  <input
                    type="checkbox"
                    className="pref-archive-check"
                    aria-label={'选择归档任务 ' + s.title}
                    checked={selected.has(s.id)}
                    disabled={batchBusy}
                    onChange={() => toggleSelect(s.id)}
                  />
                )}
                <button title={s.title} className="pref-archive-name" onClick={() => open(s.id)}>
                  <span>{s.title}</span>
                  <small>
                    {new Date(s.updated).toLocaleString('zh-CN', {
                      dateStyle: 'medium',
                      timeStyle: 'short',
                      hour12: false,
                    })}
                  </small>
                </button>
                <button
                  className="pi-button"
                  disabled={busy}
                  aria-label={'恢复 ' + s.title}
                  onClick={() => void restore(s)}
                >
                  <Icon name="history" size={15} />
                  恢复
                </button>
                {!selecting && canDelete(s) && (
                  <button
                    className="pi-button pi-danger pref-archive-delete"
                    disabled={busy}
                    aria-label={'永久删除 ' + s.title}
                    onClick={() => beginDelete(s)}
                  >
                    永久删除
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      ))}
      {deleting && (
        <div
          className="pi-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) cancelDelete();
          }}
        >
          <section
            className="pi-modal pref-archive-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="永久删除会话"
            onKeyDown={(event) => {
              if (event.key === 'Escape') cancelDelete();
            }}
          >
            <h2>永久删除此会话？</h2>
            <p>
              将永久删除「{deleting.title}」及它的会话 JSONL、附件/交付快照、草稿、引用和本地缓存，<strong>不可恢复</strong>。
            </p>
            <p>不会删除工作区中的原文件。</p>
            {deleteError && (
              <p className="pref-archive-delete-error" role="alert">
                {deleteError}
              </p>
            )}
            <div className="pi-modal-actions">
              <button type="button" autoFocus disabled={deleteBusy} onClick={cancelDelete}>
                取消
              </button>
              <button
                type="button"
                className="pi-danger"
                disabled={deleteBusy}
                onClick={() => void deleteSession()}
              >
                {deleteBusy ? '正在永久删除…' : '确认永久删除'}
              </button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
