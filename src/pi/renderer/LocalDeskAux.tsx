import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalDeskView } from '../local-desk-contract';
import type { PersonalBoardScopeTarget } from '../personal-board-contract';
import {
  bindableRows,
  boardRows,
  formatDeskTime,
  holdPreview,
  openableFiles,
  ownerIdOf,
  personalMutationRequest,
  readRequest,
  relationLabel,
  retainPreview,
  reviewItems,
  rowSourceId,
  scopeMutationRequest,
  textOrUnknown,
  type DeskMutation,
  type HeldPreview,
} from './local-desk-model';
import { canGrantProject, parseScopeTargets, scopeTargetsRequest } from './personal-board-model';
import { errorText, localDeskApi, onHostChanged, personalTasksApi } from './personal-bridge';
import './local-desk.css';

type AuxStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';
type ScopeStatus = 'idle' | 'loading' | 'ready' | 'error';
type ScopeMutation = Extract<DeskMutation, { op: 'project' | 'exclude' }>;

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

/**
 * 私有评审板 and 可见范围 for the Personal task board. Both stay collapsed, and neither is
 * a task list: this panel keeps the local weekly checklist, the bound items and the scope
 * switches the user already had. It never opens a conversation and never prints an id.
 */
export function LocalDeskAux({ ownerId }: { ownerId: string }) {
  const [view, setView] = useState<LocalDeskView>();
  const [status, setStatus] = useState<AuxStatus>('idle');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string>();
  const [preview, setPreview] = useState<HeldPreview>();
  const [draft, setDraft] = useState('');
  const [pick, setPick] = useState('');
  const [reviewOpen, setReviewOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [targets, setTargets] = useState<PersonalBoardScopeTarget[]>([]);
  const [scopeStatus, setScopeStatus] = useState<ScopeStatus>('idle');
  const [scopeMessage, setScopeMessage] = useState('');
  const seq = useRef(0);
  const scopeSeq = useRef(0);
  const busyRef = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const viewRef = useRef<LocalDeskView | undefined>(undefined);
  viewRef.current = view;

  const failClosed = useCallback((text: string) => {
    // A failed, refused or re-owned answer never keeps rows, board entries or previews alive.
    setView(undefined);
    setPreview(undefined);
    setStatus('error');
    setMessage(text);
  }, []);

  const read = useCallback(async () => {
    const api = localDeskApi();
    const mine = ++seq.current;
    if (!api) {
      setView(undefined);
      setPreview(undefined);
      setStatus('unsupported');
      return;
    }
    setStatus((current) => (current === 'ready' ? current : 'loading'));
    try {
      const next = await api(readRequest(ownerId));
      if (mine !== seq.current) return;
      const owner = ownerIdOf(next);
      if (owner === null) {
        failClosed('当前没有可用的授权范围。请在左侧栏打开「个人助理」并完成初始化后再查看。');
        return;
      }
      if (owner !== ownerId) {
        failClosed('个人助理已切换，请重新打开任务面板。');
        return;
      }
      setView(next);
      setPreview((held) => retainPreview(next, ownerId, held));
      setStatus('ready');
      setMessage('');
    } catch (error) {
      if (mine !== seq.current) return;
      failClosed(errorText(error));
    }
  }, [failClosed, ownerId]);

  const run = useCallback(
    async (mutation: DeskMutation, after?: () => void) => {
      const api = localDeskApi();
      const current = viewRef.current;
      if (!api || !current || status !== 'ready' || busyRef.current) return;
      if (ownerIdOf(current) !== ownerId) {
        failClosed('个人助理已切换，请重新打开任务面板。');
        return;
      }
      const request = personalMutationRequest(ownerId, mutation);
      if (!request) return;
      busyRef.current = true;
      setBusy(mutation.op);
      const mine = ++seq.current;
      try {
        const next = await api(request);
        if (mine !== seq.current) return;
        if (ownerIdOf(next) !== ownerId) {
          failClosed('个人助理已切换，请重新打开任务面板。');
          return;
        }
        if (mutation.op === 'openFile') {
          // Only the explicit openFile answer may carry a preview.
          const held = holdPreview(next, ownerId, mutation.sourceId, ownerId);
          setView(next);
          setPreview(held);
          setStatus('ready');
          setMessage(held ? '' : '这份成果已不在可见范围，未显示内容。');
        } else {
          setView(next);
          setPreview((held) => retainPreview(next, ownerId, held));
          setStatus('ready');
          setMessage('');
          after?.();
        }
      } catch (error) {
        if (mine !== seq.current) return;
        failClosed(errorText(error));
      } finally {
        busyRef.current = false;
        setBusy(undefined);
      }
    },
    [failClosed, ownerId, status],
  );

  const loadTargets = useCallback(async () => {
    const api = personalTasksApi();
    const request = scopeTargetsRequest(ownerId);
    const mine = ++scopeSeq.current;
    if (!api || !request) {
      setTargets([]);
      setScopeStatus('error');
      setScopeMessage('当前版本没有提供可见范围接口。');
      return;
    }
    setScopeStatus((current) => (current === 'ready' ? current : 'loading'));
    try {
      const parsed = parseScopeTargets(await api(request));
      if (mine !== scopeSeq.current) return;
      if (!parsed) {
        setTargets([]);
        setScopeStatus('error');
        setScopeMessage('可见范围候选无法识别，未显示任何候选。');
        return;
      }
      setTargets(parsed);
      setScopeStatus('ready');
      setScopeMessage('');
    } catch (error) {
      if (mine !== scopeSeq.current) return;
      setTargets([]);
      setScopeStatus('error');
      setScopeMessage(errorText(error));
    }
  }, [ownerId]);

  const runScope = useCallback(
    async (target: PersonalBoardScopeTarget, mutation: ScopeMutation) => {
      const api = localDeskApi();
      if (!api || busyRef.current) return;
      const request = scopeMutationRequest(ownerId, target.sessionId, mutation);
      if (!request) return;
      busyRef.current = true;
      setBusy(mutation.op);
      const mine = ++scopeSeq.current;
      try {
        const next = await api(request);
        if (mine !== scopeSeq.current) return;
        const owner = ownerIdOf(next);
        if (owner !== ownerId) {
          setTargets([]);
          setScopeStatus('error');
          setScopeMessage(owner === null ? '当前没有可用的授权范围。' : '个人助理已切换，请重新打开任务面板。');
          return;
        }
        if (viewRef.current) {
          setView(next);
          setPreview((held) => retainPreview(next, ownerId, held));
          setStatus('ready');
        }
      } catch (error) {
        if (mine !== scopeSeq.current) return;
        setScopeStatus('error');
        setScopeMessage(errorText(error));
        return;
      } finally {
        busyRef.current = false;
        setBusy(undefined);
      }
      await loadTargets();
    },
    [loadTargets, ownerId],
  );

  // A new owner drops everything this panel ever read.
  useEffect(() => {
    seq.current += 1;
    scopeSeq.current += 1;
    setView(undefined);
    setPreview(undefined);
    setStatus('idle');
    setMessage('');
    setTargets([]);
    setScopeStatus('idle');
    setScopeMessage('');
  }, [ownerId]);

  // Each section reads only after the user opens it.
  useEffect(() => {
    if (reviewOpen && status === 'idle') void read();
  }, [read, reviewOpen, status]);

  useEffect(() => {
    if (scopeOpen && scopeStatus === 'idle') void loadTargets();
  }, [loadTargets, scopeOpen, scopeStatus]);

  useEffect(() => {
    const stop = onHostChanged(() => {
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = undefined;
        if (busyRef.current) return;
        if (reviewOpen) void read();
        if (scopeOpen) void loadTargets();
      }, 900);
    });
    return () => {
      stop();
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = undefined;
      }
    };
  }, [loadTargets, read, reviewOpen, scopeOpen]);

  const ready = status === 'ready' && !!view;
  const canAct = ready && !busy;
  const rows = view ? boardRows(view, ownerId) : [];
  const bindable = view ? bindableRows(view, ownerId) : [];
  const items = view ? reviewItems(view) : [];
  const picked = bindable.some((row) => rowSourceId(row) === pick) ? pick : '';

  return (
    <div className="pi-aux">
      <details className="pi-aux-section" onToggle={(event) => setReviewOpen(event.currentTarget.open)}>
        <summary>私有评审板</summary>
        <div className="pi-aux-body">
          {status === 'error' && (
            <p className="pi-aux-notice" role="alert">
              {message || '评审板暂时无法读取'}
              <button type="button" className="pi-button" onClick={() => void read()}>
                重新读取
              </button>
            </p>
          )}
          {status === 'unsupported' && <p className="pi-aux-empty">当前版本没有提供评审板接口。</p>}
          {status === 'loading' && <p className="pi-aux-empty">正在读取…</p>}
          {ready && (
            <>
              {message && (
                <p className="pi-aux-notice" role="status">
                  {message}
                </p>
              )}
              <section aria-label="已绑定事项">
                <h4>已绑定事项</h4>
                <ul className="pi-aux-bound">
                  {rows.map((row) => (
                    <li key={row.id}>
                      <span className="pi-aux-bound-title" title={row.title}>
                        {row.title}
                      </span>
                      <span className={'pi-aux-relation ' + row.relation}>{relationLabel(row)}</span>
                      <small>
                        {textOrUnknown(row.statusLabel)} · {formatDeskTime(row.updated)}
                      </small>
                      <button
                        type="button"
                        className="pi-button"
                        aria-label={'移出评审板：' + row.title}
                        disabled={!canAct}
                        onClick={() => void run({ op: 'bind', sourceId: rowSourceId(row), bound: false })}
                      >
                        移出评审板
                      </button>
                      {openableFiles(row).map((file) => (
                        <button
                          key={file.key}
                          type="button"
                          className="pi-button"
                          aria-label={'查看成果快照：' + file.name}
                          disabled={!canAct}
                          onClick={() => void run({ op: 'openFile', sourceId: rowSourceId(row), version: file.version })}
                        >
                          {file.name}
                        </button>
                      ))}
                    </li>
                  ))}
                </ul>
                {!rows.length && <p className="pi-aux-empty">评审板还没有事项。</p>}
              </section>
              <form
                className="pi-aux-pick"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!canAct || !picked) return;
                  void run({ op: 'bind', sourceId: picked, bound: true }, () => setPick(''));
                }}
              >
                <select
                  aria-label="选入评审板的事项"
                  value={picked}
                  disabled={!canAct || !bindable.length}
                  onChange={(event) => setPick(event.target.value)}
                >
                  <option value="">{bindable.length ? '选择一项可见事项' : '没有可加入的可见事项'}</option>
                  {bindable.map((row) => (
                    <option key={row.id} value={rowSourceId(row)}>
                      {row.title}
                    </option>
                  ))}
                </select>
                <button type="submit" className="pi-button" disabled={!canAct || !picked}>
                  加入评审板
                </button>
              </form>
              <form
                className="pi-aux-add"
                onSubmit={(event) => {
                  event.preventDefault();
                  const text = draft.trim();
                  if (!text || !canAct) return;
                  void run({ op: 'add', text }, () => setDraft(''));
                }}
              >
                <input
                  aria-label="新增检查项"
                  value={draft}
                  maxLength={200}
                  disabled={!canAct}
                  placeholder="本周要核对的事"
                  onChange={(event) => setDraft(event.target.value)}
                />
                <button type="submit" className="pi-button" disabled={!canAct || !draft.trim()}>
                  添加
                </button>
              </form>
              <ul className="pi-aux-items">
                {items.map((item) => (
                  <li key={item.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={item.checked === true}
                        disabled={!canAct}
                        onChange={(event) => void run({ op: 'check', itemId: item.id, checked: event.target.checked })}
                      />
                      <span className={item.checked ? 'is-done' : undefined}>{item.text}</span>
                    </label>
                    <button
                      type="button"
                      className="pi-button"
                      aria-label={'删除检查项：' + item.text}
                      disabled={!canAct}
                      onClick={() => void run({ op: 'remove', itemId: item.id })}
                    >
                      删除
                    </button>
                  </li>
                ))}
              </ul>
              {!items.length && <p className="pi-aux-empty">还没有检查项。</p>}
              <p className="pi-aux-hint">只保存在本机，不会上传云端；勾选只是记录，不是授权。</p>
              {preview && (
                <section className="pi-aux-preview" aria-label="成果快照">
                  <h4>成果快照 · {fileName(preview.path)}</h4>
                  {preview.truncated && <p className="pi-aux-hint">内容较长，只显示开头部分。</p>}
                  <pre className="pi-aux-preview-text">{preview.text}</pre>
                  <button type="button" className="pi-button" onClick={() => setPreview(undefined)}>
                    关闭快照
                  </button>
                </section>
              )}
            </>
          )}
        </div>
      </details>
      <details className="pi-aux-section" onToggle={(event) => setScopeOpen(event.currentTarget.open)}>
        <summary>可见范围</summary>
        <div className="pi-aux-body">
          {scopeStatus === 'error' && (
            <p className="pi-aux-notice" role="alert">
              {scopeMessage || '可见范围暂时无法读取'}
              <button type="button" className="pi-button" onClick={() => void loadTargets()}>
                重新读取
              </button>
            </p>
          )}
          {scopeStatus === 'loading' && <p className="pi-aux-empty">正在读取候选…</p>}
          {scopeStatus === 'ready' && (
            <>
              <p className="pi-aux-hint">这些是你可以管理的范围候选，不属于任务面板，也不会被计入任务。</p>
              <ul className="pi-aux-targets">
                {targets.map((target) => (
                  <li key={target.sessionId}>
                    <div className="pi-aux-target-head">
                      <span className="pi-aux-bound-title" title={target.title}>
                        {target.title}
                      </span>
                      {target.temporary && <span className="pi-aux-relation">临时会话</span>}
                    </div>
                    <p className="pi-aux-workspace">{target.workspace || '（无项目路径）'}</p>
                    <label className="pi-aux-switch">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={target.projectAllowed}
                        disabled={!!busy || !canGrantProject(target)}
                        onChange={(event) => void runScope(target, { op: 'project', enabled: event.target.checked })}
                      />
                      <span>允许助理只读查看本项目状态</span>
                    </label>
                    <label className="pi-aux-switch">
                      <input
                        type="checkbox"
                        role="switch"
                        checked={target.excluded}
                        disabled={!!busy}
                        onChange={(event) => void runScope(target, { op: 'exclude', excluded: event.target.checked })}
                      />
                      <span>排除在可见范围外</span>
                    </label>
                    {!canGrantProject(target) && (
                      <p className="pi-aux-hint">临时会话不能授予项目观察权限。</p>
                    )}
                  </li>
                ))}
              </ul>
              {!targets.length && <p className="pi-aux-empty">没有可管理的候选会话。</p>}
              <p className="pi-aux-hint">查看状态不等于交办，也不产生执行许可。</p>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
