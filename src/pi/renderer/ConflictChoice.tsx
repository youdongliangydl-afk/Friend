import { useState } from 'react';
import type { CompanionRun, ConflictDecision, ScheduleConflict } from '../companion-contract';

const local = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const sources = { work:'工作日历', life:'个人日历', mail:'邮件提及', lark:'飞书提及' };

// Stored evidence uses absolute UTC instants. Match the local clock of the slots at display time.
export function localReminderText(text:string) {
  return text.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/gu, stamp => {
    const at=Date.parse(stamp.slice(0,-4).replace(' ','T')+'Z');
    return Number.isFinite(at) ? local.format(at) : stamp;
  });
}
const confirm = { draft: '确认使用草稿', manual: '确认自行处理', snooze: '确认稍后提醒' };
const invitation = '你好，这个时段我已有安排。可以先确认我的发言顺序，或另约一个方便的时间吗？谢谢。';

/** The suggested wording contains no meeting titles, invitees or private details. */
export function ConflictChoice({id, conflict, run}: { id:string; conflict:ScheduleConflict; run:CompanionRun }) {
  const [choice, setChoice] = useState<ConflictDecision>();
  const [draft, setDraft] = useState(invitation);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [received, setReceived] = useState(false);
  const ended = conflict.until <= Date.now();
  const handoff = () => {
    const message = new CustomEvent('friend:coordination-draft', { cancelable: true, detail: { text:draft.trim() } });
    window.dispatchEvent(message);
    setReceived(message.defaultPrevented);
  };
  async function submit(decision: ConflictDecision) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await run({ op:'conflict', id, version:conflict.version, decision });
      if (decision === 'draft') handoff();
      setChoice(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : '请重新核对这条提醒。');
    } finally { setPending(false); }
  }
  return <section className="companion-conflict" aria-label="冲突安排">
    {conflict.slots.map(({ start, end, source }, index) => <div key={index}>
      <span>{source ? sources[source] : '安排 ' + (index + 1)}</span>
      <strong>{start === end ? local.format(start) + ' 截止' : local.formatRange(start, end)}</strong>
    </div>)}
    {conflict.decision === 'draft' ? <>
      <p>{received ? '草稿已交给「拟消息」。请先核对对象和完整正文，尚未发送。'
        : '已选择协调。下方仅为本地草稿，未发送。可手动使用，或核对外发渠道和其他草稿后继续。'}</p>
      {!received && <>
        <textarea aria-label="协调消息草稿" rows={3} maxLength={1500} value={draft} onChange={event => setDraft(event.target.value)} />
        <button type="button" className="pi-button" disabled={!draft.trim()} onClick={handoff}>放入拟消息</button>
      </>}
    </> : conflict.decision === 'manual' ? <p>由你自行处理。两项安排均未更改。</p>
      : ended ? <p>此次冲突时段已结束。</p>
      : conflict.remindAt ? <p>将在 {local.format(conflict.remindAt)} 重新核对。如仍有冲突，将按提醒设置处理。</p>
      : choice ? <>
        {choice === 'draft' ? <>
          <p>仅准备草稿。发送前还需选择对象并核对全文。</p>
          <textarea aria-label="协调消息草稿" rows={3} maxLength={1500} value={draft} disabled={pending}
            onChange={event => setDraft(event.target.value)} />
        </> : <p>{choice === 'manual' ? '不再提醒此冲突，不改动日程。' : '10 分钟后核对。如果仍有冲突，再按提醒偏好通知你。'}</p>}
        <div className="companion-timeline-actions">
          <button type="button" className="pi-button" disabled={pending || (choice === 'draft' && !draft.trim())}
            onClick={() => void submit(choice)}>{confirm[choice]}</button>
          <button type="button" className="pi-button" disabled={pending}
            onClick={() => { setChoice(undefined); setError(''); }}>取消</button>
        </div>
      </> : <>
        <p>两项安排均未更改。</p>
        <div className="companion-timeline-actions">
          <button type="button" className="pi-button" onClick={() => setChoice('draft')}>起草协调消息</button>
          <button type="button" className="pi-button" onClick={() => setChoice('manual')}>我自己处理</button>
          {conflict.until > Date.now() + 600000 && <button type="button" className="pi-button" onClick={() => setChoice('snooze')}>稍后提醒</button>}
        </div>
      </>}
    {error && <small role="alert">{error}</small>}
  </section>;
}
