import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Task } from '../shared';
import { handoffOptions, type HandoffPermission } from '../adoption';
import { handoffId, handoffResult } from './handoff-projection';

export function HandoffScope({ value, onChange, busy }: {
  value: HandoffPermission[]; onChange: (value: HandoffPermission[]) => void; busy: boolean;
}) {
  return <section className="pi-ho-scope" aria-label="本次权限">
    <header><b>本次权限</b></header>
    <div>
      <strong><Icon name="shield" size={17}/>查看原对话和交付</strong>
      <div>{(Object.keys(handoffOptions) as HandoffPermission[]).map(key =>
        <label key={key}><input type="checkbox" checked={value.includes(key)} disabled={busy}
          onChange={e => onChange(e.target.checked ? [...value, key] : value.filter(v => v !== key))}/>
          {handoffOptions[key]}</label>)}</div>
      <p>所选操作逐项确认</p>
    </div>
  </section>;
}

export function HandoffReceipt({ task, browse, stopFollowup }: {
  task: Task; browse: () => void; stopFollowup: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState(false);
  const handoff = task.handoff;
  const result = handoffResult(task);
  if (!handoff) return null;
  const label = handoff.stopped ? '已停止跟进' : task.needsVerification ? '需要核对' : task.status === 'done' ? '已完成' :
    task.status === 'review' ? '正在核对' : task.status === 'paused' ? '已暂停跟进' :
    ['failed', 'stopped', 'missed'].includes(task.status) ? '跟进未完成' : '跟进中';
  return <article className="pi-ho-receipt" id={'msg-' + handoffId(task)} data-message-id={handoffId(task)}>
    <header>个人助理 <Icon name="folder" size={14}/>{handoff.project}</header>
    <div>
      <strong>{task.topic}</strong> · {label}
      <p>{task.goal}</p>
      {result && <p><b>核对结果</b>　{result.text}</p>}
      <footer>
        <span><Icon name="shield" size={16}/>{handoff.permissions.length ?
          '逐项确认 · ' + handoff.permissions.map(p => handoffOptions[p]).join('、') : '仅查看原对话和交付'}</span>
        <button type="button" onClick={browse}><Icon name="eye" size={15}/>查看事项</button>
        {!handoff.stopped && !confirm && <button type="button" disabled={!handoff.controlVersion || busy}
          onClick={() => { setError(false); setConfirm(handoff.controlVersion); }}>停止助理跟进</button>}
      </footer>
      {!handoff.stopped && confirm && <section className="pi-ho-confirm" aria-label="停止跟进">
        {confirm === handoff.controlVersion ? <>
          <strong>停止跟进「{task.topic}」？</strong>
          <p>停止执行与核对。已提交的操作不会撤回。</p>
        </> : <p role="alert">交接状态已变化</p>}
        <footer>
          <button type="button" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
          {confirm === handoff.controlVersion && <button type="button" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await stopFollowup(); } catch { setError(true); }
            finally { setConfirm(undefined); setBusy(false); }
          }}>{busy ? '正在停止跟进…' : '确认停止跟进'}</button>}
        </footer>
      </section>}
      {error && !handoff.stopped && <p role="alert">停止结果未知，请查看事项进度。</p>}
    </div>
  </article>;
}
