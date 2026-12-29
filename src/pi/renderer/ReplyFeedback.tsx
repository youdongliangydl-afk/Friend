import { useLayoutEffect, useRef, useState } from 'react';

export function FeedbackButton({ onClick, saved }: { onClick: () => void; saved?: string }) {
  return <button type="button" className="pi-message-icon-button pi-reply-feedback"
    aria-label="反馈" title={saved ? '查看或修改本机反馈' : '反馈'} onClick={onClick}>
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24"
      fill={saved ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round">
      <path d="M5 22V4c6-4 9 4 15 0v10c-6 4-9-4-15 0" />
    </svg>
  </button>;
}

export function ReplyFeedback({
  sessionId, messageId, saved, onClose,
}: { sessionId: string; messageId: string; saved?: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [note, setNote] = useState(saved ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector('textarea')?.focus();
  }, []);
  async function save() {
    if (busy || (!note.trim() && !saved)) return;
    setError('');
    setBusy(true);
    try {
      await window.friendPi.act({ type: 'replyFeedback', id: sessionId, messageId, note: note.trim() });
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法保存反馈，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return <dialog ref={ref} className="pi-feedback-dialog" aria-label="回复反馈" onClose={onClose}
    onCancel={event => { if (busy) event.preventDefault(); }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <h3>这条回复有什么问题？</h3>
      {done ? <p role="status">{note.trim() ? '已保存到本机' : '已移除反馈'}</p> : <>
        <textarea rows={4} maxLength={2000} aria-label="反馈内容" placeholder="说说哪些地方需要改进"
          value={note} disabled={busy} onChange={event => setNote(event.currentTarget.value)} />
        <small>仅在本机记录你填写的反馈。不会发送给模型或其他人。</small>
        {error && <p role="alert">{error}</p>}
      </>}
      <footer>
        <button type="button" disabled={busy} onClick={() => ref.current?.close()}>{done ? '完成' : '取消'}</button>
        {!done && <button type="submit" className="pi-button pi-primary" disabled={busy || (!saved && !note.trim())}>
          {busy ? '正在保存…' : saved ? note.trim() ? '更新反馈' : '移除反馈' : '提交反馈'}
        </button>}
      </footer>
    </form>
  </dialog>;
}
