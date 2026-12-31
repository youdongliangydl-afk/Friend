import { useRef, useState } from 'react';
import type { CompanionAlert } from '../companion-contract';

export function PreferenceReceipt({ id, alert }: { id: string; owner?: string; alert: CompanionAlert }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(alert.text);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const pending = useRef(false);
  const note = alert.preference;
  if (!note) return null;
  async function save(once: boolean) {
    if (!note || pending.current) return;
    pending.current = true;
    setBusy(true);
    setIssue('');
    const { id, version } = note;
    try {
      await window.friendPi.textMemory(once ? { op: 'forget', id, version } : { op: 'edit', id, version, text: draft.trim() });
      setEditing(false);
    } catch (reason) {
      setIssue(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
        : '未能更新偏好，请重试。');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <article id={'msg-' + id} data-message-id={id} className="companion-timeline-entry">
    <h3>{note.corrected ? '已更正偏好' : '已记住偏好'}</h3>
    {editing ? <form className="memory-form" onSubmit={e => { e.preventDefault(); void save(false); }}>
      <label>更正偏好<textarea autoFocus rows={3} value={draft} disabled={busy} maxLength={4000}
        onChange={e => setDraft(e.target.value)} /></label>
      <div className="companion-timeline-actions">
        <button type="button" className="pi-button" disabled={busy} onClick={() => { setDraft(alert.text); setEditing(false); setIssue(''); }}>取消</button>
        <button type="submit" className="pi-button" disabled={busy || !draft.trim() || draft.trim() === alert.text}>保存</button>
      </div>
    </form> : <>
      <p>{alert.text}</p>
      <div className="companion-timeline-actions">
        <button type="button" className="pi-button" disabled={busy} onClick={() => setEditing(true)}>更正</button>
        <button type="button" className="pi-button" disabled={busy} onClick={() => void save(true)}>只用于这次</button>
      </div>
    </>}
    {issue && <p role="alert">{issue}</p>}
  </article>;
}
