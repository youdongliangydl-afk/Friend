import { useEffect, useId, useRef, useState } from 'react';
import type { ProjectCandidateResult, ProjectCandidateReview } from '../project-candidate-contract';
import './project-candidate-dialog.css';

type CandidateTarget = { sessionId: string; messageId: string; path: string };
type CandidateAction = ProjectCandidateResult['action'];
type Props = CandidateTarget & { onClose: (changed: boolean) => void };

type Screen =
  | { phase: 'loading' }
  | { phase: 'review'; review: ProjectCandidateReview }
  | { phase: 'error'; message: string; duringApply: boolean }
  | { phase: 'done'; result: ProjectCandidateResult };

function canMerge(review: ProjectCandidateReview): review is Extract<ProjectCandidateReview, { state: 'mergeable' }> {
  return review.state === 'mergeable' && typeof review.merged === 'string';
}

export function projectCandidateApplyRequest(
  target: CandidateTarget,
  review: ProjectCandidateReview,
  action: CandidateAction,
  copyName = '',
) {
  if (review.disposition || review.path !== target.path || !review.revision || review.state === 'unchanged') return;
  const request = { ...target, op: 'apply' as const, revision: review.revision };
  if (action === 'merge') return canMerge(review) ? { ...request, action } : undefined;

  const directoryEnd = target.path.lastIndexOf('/') + 1;
  const originalName = target.path.slice(directoryEnd);
  if (
    !copyName.trim() ||
    copyName === '.' ||
    copyName === '..' ||
    /[/\\\x00-\x1f\x7f]/u.test(copyName) ||
    copyName.normalize('NFC').toLowerCase() === originalName.normalize('NFC').toLowerCase()
  ) {
    return;
  }
  return { ...request, action, destination: target.path.slice(0, directoryEnd) + copyName };
}

function VersionText({ label, text }: { label: string; text: string | undefined }) {
  if (text === undefined) return <p className="pi-project-candidate-empty">文件不存在</p>;
  if (text === '') return <p className="pi-project-candidate-empty">空文件</p>;
  return (
    <pre className="pi-project-candidate-text" aria-label={label} tabIndex={0}>
      <code>{text}</code>
    </pre>
  );
}

export function ProjectCandidateComparison({ review }: { review: ProjectCandidateReview }) {
  return (
    <>
      {review.disposition && <p className="pi-project-candidate-notice" role="status">
        {review.disposition.action === 'uncertain' ? '写入结果待核对。请先检查项目和原执行记录，勿重复写入。' : <>
          此项已处理。{{
            copy: '副本写入记录', merge: '合并写入记录', keep: '已选择保留原件', stop: '已选择停止处理',
          }[review.disposition.action]} <code>{review.disposition.path}</code>。本次对照只供查看。
        </>}
      </p>}
      {review.state === 'conflict' && (
        <p className="pi-project-candidate-notice" data-conflict="true">
          检测到冲突。{{
            overlap: '两边修改了同一位置或行尾。',
            removed: '当前项目已删除原文件。',
            'different-new-file': '项目与候选新增了同名文件。',
            limit: '差异超出安全合并范围。',
          }[review.reason]}{!review.disposition && '可另存副本，在项目中手动处理后重新读取对照。'}
        </p>
      )}
      {review.state === 'unchanged' && <p className="pi-project-candidate-notice">此候选无需合并。</p>}
      {review.state === 'mergeable' && !canMerge(review) && (
        <p className="pi-project-candidate-notice">合并预览暂不可用，可以另存候选副本。</p>
      )}
      <div className="pi-project-candidate-versions">
        <section className="pi-project-candidate-version">
          <h3>当前项目文件</h3>
          <VersionText label="当前项目文件内容" text={review.current?.text} />
        </section>
        <section className="pi-project-candidate-version">
          <h3>保留候选</h3>
          <VersionText label="保留候选内容" text={review.candidate.text} />
        </section>
      </div>
      <details className="pi-project-candidate-version">
        <summary>改动前的版本</summary>
        <VersionText label="改动前的文件内容" text={review.original?.text} />
      </details>
    </>
  );
}

export default function ProjectCandidateDialog(props: Props) {
  const { sessionId, messageId, path } = props;
  return <CandidateDialog key={JSON.stringify([sessionId, messageId, path])} {...props} />;
}

function CandidateDialog({ sessionId, messageId, path, onClose }: Props) {
  const [screen, setScreen] = useState<Screen>({ phase: 'loading' });
  const [readAttempt, setReadAttempt] = useState(0);
  const [confirmation, setConfirmation] = useState<CandidateAction | null>(null);
  const [copyName, setCopyName] = useState('');
  const [applying, setApplying] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const mergeHeadingRef = useRef<HTMLHeadingElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const writeState = useRef<'ready' | 'pending' | 'settled'>('ready');
  const id = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement;
    active.current = true;
    dialog.showModal();
    headingRef.current?.focus();
    return () => {
      active.current = false;
      dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  useEffect(() => {
    let current = true;
    async function loadReview() {
      try {
        const review = await window.friendPi.projectCandidate({ op: 'review', sessionId, messageId, path });
        if (review.path !== path || !review.revision) throw new Error('无法核对候选文件版本。');
        if (current && active.current) setScreen({ phase: 'review', review });
      } catch (reason) {
        if (current && active.current) {
          const message = reason instanceof Error ? reason.message : '无法读取候选文件。';
          setScreen({ phase: 'error', message, duringApply: false });
        }
      }
    }
    void loadReview();
    return () => {
      current = false;
    };
  }, [sessionId, messageId, path, readAttempt]);

  useEffect(() => {
    if (screen.phase === 'error' || screen.phase === 'done') {
      headingRef.current?.focus({ preventScroll: true });
    } else if (confirmation === 'save-copy') {
      nameRef.current?.focus();
    } else if (confirmation === 'merge') {
      mergeHeadingRef.current?.focus();
    }
  }, [confirmation, screen.phase]);

  function close() {
    if (!active.current || writeState.current === 'pending') return;
    active.current = false;
    onClose(screen.phase === 'done' || (screen.phase === 'error' && screen.duringApply));
  }

  function returnToComparison() {
    setConfirmation(null);
    setCopyName('');
    headingRef.current?.focus({ preventScroll: true });
  }

  function reload() {
    writeState.current = 'ready';
    returnToComparison();
    setScreen({ phase: 'loading' });
    setReadAttempt((attempt) => attempt + 1);
  }

  const review = screen.phase === 'review' ? screen.review : undefined;
  const request =
    review && confirmation
      ? projectCandidateApplyRequest({ sessionId, messageId, path }, review, confirmation, copyName)
      : undefined;
  const destination = request?.action === 'save-copy' ? request.destination : undefined;

  async function apply() {
    if (!request || !active.current || writeState.current !== 'ready') return;
    writeState.current = 'pending';
    setApplying(true);
    try {
      const result = await window.friendPi.projectCandidate(request);
      if (active.current) setScreen({ phase: 'done', result });
    } catch (reason) {
      if (active.current) {
        const message = reason instanceof Error ? reason.message : '无法核对写入结果。';
        setScreen({ phase: 'error', message, duringApply: true });
      }
    } finally {
      writeState.current = 'settled';
      if (active.current) setApplying(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="pi-project-candidate-dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-path`}
      onCancel={(event) => {
        event.preventDefault();
        if (writeState.current === 'pending') return;
        if (review && confirmation) returnToComparison();
        else close();
      }}
    >
      <header className="pi-project-candidate-heading">
        <div>
          <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1}>
            审阅保留的文件改动
          </h2>
          <code id={`${id}-path`} title={path}>
            {path}
          </code>
        </div>
        <button type="button" className="pi-icon-button" aria-label="关闭候选对照" disabled={applying} onClick={close}>
          ×
        </button>
      </header>
      <div className="pi-project-candidate-body">
        {screen.phase === 'loading' && <p role="status">正在读取文件对照…</p>}
        {screen.phase === 'error' && (
          <>
            <p className="pi-project-candidate-error" role="alert">{screen.message}</p>
            {screen.duringApply && <p>请重新读取文件对照后再决定如何处理。</p>}
          </>
        )}
        {screen.phase === 'done' && (
          <div className="pi-project-candidate-result" role="status">
            <h3>{screen.result.action === 'merge' ? '文件已合并并回读' : '副本已保存并回读'}</h3>
            <p>
              <code>{screen.result.path}</code>
            </p>
            <p>
              SHA-256 <code>{screen.result.sha256}</code>
            </p>
            {screen.result.action === 'save-copy' && <p>原文件未改动，冲突仍需单独核对。</p>}
            <p>关闭后将核对剩余文件和当前版本。处理完改动后，请在本会话复验项目。</p>
          </div>
        )}
        {review && confirmation === null && <ProjectCandidateComparison review={review} />}
        {review && confirmation === 'merge' && canMerge(review) && (
          <section className="pi-project-candidate-confirmation" aria-labelledby={`${id}-merge`}>
            <h3 id={`${id}-merge`} ref={mergeHeadingRef} tabIndex={-1}>
              合并预览
            </h3>
            <p>确认后，以下合并结果将写入项目文件 <code>{review.path}</code>。</p>
            <div className="pi-project-candidate-version">
              <VersionText label="将写入的合并结果" text={review.merged} />
            </div>
          </section>
        )}
        {review && confirmation === 'save-copy' && (
          <section className="pi-project-candidate-confirmation" aria-labelledby={`${id}-copy`}>
            <h3 id={`${id}-copy`}>另存候选副本</h3>
            <p>确认后，将保留候选的内容原样写入同一目录的新文件。目标名称须可用。</p>
            <label htmlFor={`${id}-name`}>副本文件名</label>
            <input
              id={`${id}-name`}
              ref={nameRef}
              type="text"
              autoComplete="off"
              spellCheck={false}
              value={copyName}
              disabled={applying}
              aria-describedby={`${id}-destination`}
              aria-invalid={copyName.length > 0 && !destination ? true : undefined}
              onChange={(event) => setCopyName(event.target.value)}
            />
            <p id={`${id}-destination`}>
              {destination ? (
                <>将创建 <code>{destination}</code></>
              ) : (
                '请填写同目录的新文件名。'
              )}
            </p>
          </section>
        )}
        {applying && <p role="status">正在写入并回读文件…</p>}
      </div>
      {screen.phase !== 'loading' && (
        <footer className="pi-project-candidate-actions">
          {screen.phase === 'done' && (
            <button type="button" className="pi-button" onClick={close}>
              完成
            </button>
          )}
          {(screen.phase === 'error' || (review && !confirmation)) && (
            <button type="button" className="pi-button" onClick={reload}>
              重新读取对照
            </button>
          )}
          {review && !confirmation && !review.disposition && review.state !== 'unchanged' && (
            <button type="button" className="pi-button" onClick={() => setConfirmation('save-copy')}>
              另存副本…
            </button>
          )}
          {review && !confirmation && !review.disposition && canMerge(review) && (
            <button type="button" className="pi-button pi-primary" onClick={() => setConfirmation('merge')}>
              预览合并…
            </button>
          )}
          {review && confirmation && (
            <>
              <button type="button" className="pi-button" disabled={applying} onClick={returnToComparison}>
                返回对照
              </button>
              <button
                type="button"
                className="pi-button pi-primary"
                disabled={!request || applying}
                onClick={() => void apply()}
              >
                {confirmation === 'merge' ? '确认合并' : '确认保存副本'}
              </button>
            </>
          )}
        </footer>
      )}
    </dialog>
  );
}
