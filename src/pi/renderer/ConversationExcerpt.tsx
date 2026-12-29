import { useEffect, useRef, useState } from 'react';
import type { Message } from '../shared';
import { answerChoices, conversationChoices, excerptDraft } from './conversation-excerpt';
import './conversation-excerpt.css';

type Phase = 'loading' | 'ready' | 'unavailable';
type Failure = 'missing' | 'forbidden' | 'empty' | 'title' | 'view' | 'error';
type State = {
  phase: Phase;
  notice: string;
  error: string;
  title: string;
  answers: Message[];
  selectedId: string | null;
  busy: boolean;
};
type Verified = { ok: true; title: string; answers: Message[] } | { ok: false; failure: Failure };

const INITIAL: State = {
  phase: 'loading',
  notice: '',
  error: '',
  title: '',
  answers: [],
  selectedId: null,
  busy: false,
};
const READ_FAILED = '读取会话失败，请稍后重试。';
const CHECK_FAILED = '核对失败，未插入，请重试或取消。';
const LOAD_ERROR: Record<Failure, string> = {
  missing: '找不到这次引用的会话，可能已被删除。',
  forbidden: '这个会话暂时不能引用到当前对话。',
  empty: '这个会话里还没有已完成的答复。',
  title: READ_FAILED,
  view: READ_FAILED,
  error: READ_FAILED,
};
const INSERT_ERROR: Record<Failure, string> = {
  missing: '来源或目标会话已不存在，无法插入。',
  forbidden: '这个会话已不能引用到当前对话。',
  empty: '这条会话已没有可引用的答复。',
  title: '来源会话的标题已变化，请取消后重新打开。',
  view: CHECK_FAILED,
  error: CHECK_FAILED,
};

function shortText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return !flat ? '（空白答复）' : flat.length > 58 ? `${flat.slice(0, 58)}…` : flat;
}

function formatTime(at: number): string {
  const date = new Date(at);
  if (!Number.isFinite(at) || at <= 0 || Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Re-read snapshot and view, verifying target/source eligibility and source consistency. */
async function verify(sourceId: string, targetId: string, live: () => boolean): Promise<Verified | null> {
  try {
    const snapshot = await window.friendPi.snapshot();
    if (!live()) return null;
    const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
    const find = (id: string) => sessions.find((s) => s.id === id);
    const target = find(targetId),
      source = find(sourceId);
    if (!target || !source) return { ok: false, failure: 'missing' };
    if (!conversationChoices(target, [source], '').some((s) => s.id === sourceId))
      return { ok: false, failure: 'forbidden' };
    const view = await window.friendPi.view(sourceId);
    if (!live()) return null;
    if (!view?.session || view.session.id !== sourceId) return { ok: false, failure: 'view' };
    if (view.session.title !== source.title) return { ok: false, failure: 'title' };
    const answers = answerChoices(Array.isArray(view.messages) ? view.messages : []);
    return answers.length ? { ok: true, title: source.title, answers } : { ok: false, failure: 'empty' };
  } catch {
    return live() ? { ok: false, failure: 'error' } : null;
  }
}

export function ConversationExcerpt({
  sourceId,
  targetId,
  onCancel,
  onInsert,
}: {
  sourceId: string;
  targetId: string;
  onCancel: () => void;
  onInsert: (text: string) => void;
}) {
  const [state, setState] = useState<State>(INITIAL);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const runRef = useRef(0),
    closedRef = useRef(false),
    insertingRef = useRef(false);
  const callbacksRef = useRef({ onCancel, onInsert });
  callbacksRef.current = { onCancel, onInsert };
  const patch = (value: Partial<State>) => setState((current) => ({ ...current, ...value }));
  const requestClose = (notify: boolean) => {
    if (closedRef.current) return;
    closedRef.current = true;
    if (dialogRef.current?.open) dialogRef.current.close();
    if (notify) callbacksRef.current.onCancel();
  };

  useEffect(() => {
    const run = ++runRef.current;
    closedRef.current = insertingRef.current = false;
    setState({ ...INITIAL });
    const live = () => runRef.current === run && !closedRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialogRef.current?.open) dialogRef.current?.showModal();
    dialogRef.current?.focus();
    void (async () => {
      const result = await verify(sourceId, targetId, live);
      if (!result || !live()) return;
      setState(
        result.ok
          ? {
              ...INITIAL,
              phase: 'ready',
              title: result.title,
              answers: result.answers,
              selectedId: result.answers[0]?.id ?? null,
            }
          : { ...INITIAL, phase: 'unavailable', notice: LOAD_ERROR[result.failure] },
      );
    })();
    return () => {
      if (runRef.current === run) {
        runRef.current += 1;
        closedRef.current = true;
      }
      if (dialogRef.current?.open) dialogRef.current.close();
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [sourceId, targetId]);

  const selectAnswer = (id: string) => {
    if (!insertingRef.current && !closedRef.current && state.answers.some((m) => m.id === id))
      patch({ selectedId: id, error: '' });
  };

  const handleInsert = async () => {
    if (insertingRef.current || closedRef.current) return;
    const selected = state.answers.find((m) => m.id === state.selectedId);
    if (!selected) {
      patch({ error: '请先选择一条答复。' });
      return;
    }
    const run = runRef.current,
      live = () => runRef.current === run && !closedRef.current;
    insertingRef.current = true;
    patch({ busy: true, error: '' });
    try {
      const result = await verify(sourceId, targetId, live);
      if (!result || !live()) return;
      if (!result.ok) {
        patch(
          result.failure === 'empty'
            ? { ...INITIAL, phase: 'unavailable', notice: INSERT_ERROR.empty }
            : { busy: false, error: INSERT_ERROR[result.failure] },
        );
        return;
      }
      if (result.title !== state.title) {
        patch({ busy: false, error: INSERT_ERROR.title });
        return;
      }
      const matched = result.answers.find((m) => m.id === selected.id);
      if (!matched || matched.text !== selected.text) {
        patch({
          busy: false,
          answers: result.answers,
          selectedId: matched?.id ?? null,
          error: matched
            ? '这条答复的内容有更新，已刷新列表，请确认后重新插入。'
            : '这条答复已不存在或已变化，请重新选择一条答复。',
        });
        return;
      }
      if (!live()) return;
      requestClose(false);
      callbacksRef.current.onInsert(excerptDraft(result.title, matched.text));
    } catch {
      if (live()) patch({ busy: false, error: INSERT_ERROR.error });
    } finally {
      insertingRef.current = false;
      if (live()) patch({ busy: false });
    }
  };

  const ready = state.phase === 'ready';
  const selected = ready ? (state.answers.find((m) => m.id === state.selectedId) ?? null) : null;
  const preview = selected ? excerptDraft(state.title, selected.text) : '';

  return (
    <dialog
      ref={dialogRef}
      className="pi-excerpt-dialog"
      aria-label="引用对话"
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        requestClose(true);
      }}
      onClose={() => {
        if (!closedRef.current && !dialogRef.current?.open) {
          closedRef.current = true;
          callbacksRef.current.onCancel();
        }
      }}
    >
      <div className="pi-excerpt-shell">
        <header className="pi-excerpt-heading">
          <div>
            <h2>引用对话</h2>
            <p>
              {ready ? `从「${state.title || '未命名会话'}」中选一条已完成的答复` : '选择要放进草稿的答复'}
            </p>
          </div>
          <button
            type="button"
            className="pi-excerpt-close"
            aria-label="取消并关闭"
            onClick={() => requestClose(true)}
          >
            ×
          </button>
        </header>
        <div className="pi-excerpt-body">
          {state.phase === 'loading' && (
            <p className="pi-excerpt-state" role="status">
              正在核对会话…
            </p>
          )}
          {state.phase === 'unavailable' && (
            <p className="pi-excerpt-state pi-excerpt-error" role="alert">
              {state.notice}
            </p>
          )}
          {ready && (
            <>
              <div className="pi-excerpt-choices" role="group" aria-label="最近完成的答复">
                {state.answers.map((answer, index) => {
                  const active = answer.id === state.selectedId,
                    stamp = formatTime(answer.at);
                  return (
                    <button
                      key={`${answer.id}-${index}`}
                      type="button"
                      aria-pressed={active}
                      disabled={state.busy}
                      className={active ? 'pi-excerpt-choice pi-excerpt-choice-active' : 'pi-excerpt-choice'}
                      onClick={() => selectAnswer(answer.id)}
                    >
                      <span className="pi-excerpt-choice-top">
                        <span className="pi-excerpt-choice-index">
                          答复 {index + 1}
                          {active ? ' · 已选' : ''}
                        </span>
                        {stamp && <time className="pi-excerpt-choice-time">{stamp}</time>}
                      </span>
                      <span className="pi-excerpt-choice-text">{shortText(answer.text)}</span>
                    </button>
                  );
                })}
              </div>
              <div className="pi-excerpt-preview" aria-label="所选答复的草稿预览">
                <div className="pi-excerpt-preview-head">
                  <span>草稿预览</span>
                  <span>用户摘录 · 仅这条答复</span>
                </div>
                <div className="pi-excerpt-preview-text">{preview}</div>
              </div>
              {state.error && (
                <p className="pi-excerpt-inline-error" role="alert">
                  {state.error}
                </p>
              )}
              <p className="pi-excerpt-hint">只把这条答复放进草稿，发送前可以编辑。</p>
            </>
          )}
        </div>
        <footer className="pi-excerpt-footer">
          <div className="pi-excerpt-actions">
            <button type="button" className="pi-excerpt-button" onClick={() => requestClose(true)}>
              取消
            </button>
            {ready && (
              <button
                type="button"
                className="pi-excerpt-button pi-excerpt-primary"
                disabled={state.busy || !selected}
                onClick={() => {
                  void handleInsert();
                }}
              >
                {state.busy ? '正在核对…' : '插入草稿'}
              </button>
            )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
