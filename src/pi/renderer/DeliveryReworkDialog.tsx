import { useLayoutEffect, useRef, useState } from 'react';
import type { DeliveryRef } from '../delivery-view-contract';
import { targetLabel, type Target } from './delivery-reader';

export function DeliveryReworkDialog({ entry, target, name, cancel, submitted }: {
  entry: DeliveryRef; target: Target; name: string; cancel: () => void; submitted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const locked = useRef(false);
  const [text, setText] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    const node = dialog.current!;
    const trigger = document.activeElement;
    node.showModal();
    note.current?.focus();
    return () => {
      node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  async function submit() {
    if (locked.current || !text.trim()) return;
    locked.current = true;
    setWorking(true);
    setError('');
    try {
      const { reportId, taskId, runId } = entry;
      await window.friendPi.reworkDelivery({ reportId, taskId, runId, target, note: text.trim() });
      submitted();
    } catch (e) {
      setError(e instanceof Error ? e.message : '未确认修改请求的状态，请先查看任务面板。');
      setWorking(false);
      locked.current = false;
    }
  }
  return (
    <dialog className="fr-rework" aria-label="指定修改" ref={dialog}
      onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!locked.current) cancel(); }}>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <h2>只修改这一处</h2>
        <strong>{name} · {targetLabel(target)}</strong>
        {target.kind === 'body' && <blockquote>{target.text}</blockquote>}
        <p>沿用原事项，保留这次交付。{target.kind === 'body' ? '选区以外的文字不变。' : '修订版另存，原件不覆盖。'}</p>
        <label>修改要求
          <textarea ref={note} rows={3} value={text} readOnly={working} maxLength={1000}
            placeholder="希望这部分如何调整？" onChange={e => setText(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={working} onClick={cancel}>取消</button>
          <button type="submit" data-submit-rework className="fr-primary" disabled={!text.trim() || working}>
            {working ? '提交中…' : '提交修改'}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
