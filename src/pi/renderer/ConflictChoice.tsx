import { useEffect, useState } from 'react';
import { OutgoingReply } from './CompanionOutgoing';
import { coordinationDraft, localSlot } from './outgoing-drafts';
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
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function ConflictTimeline({ slots }: Pick<ScheduleConflict, 'slots'>) {
  if (slots.length !== 2) return null;
  const from = Math.min(...slots.map(slot => slot.start));
  const to = Math.max(...slots.map(slot => slot.end));
  const start = Math.max(...slots.map(slot => slot.start));
  const end = Math.min(...slots.map(slot => slot.end));
  if (to <= from || end < start) return null;
  const position = (at: number) => ((at - from) / (to - from) * 100) + '%';
  const ticks = [...new Set([from, start, end, to])];
  return <figure className="companion-conflict-plot" aria-label="冲突时间带">
    <figcaption>
      <strong>{start === end ? '截止时间 ' + localSlot.format(start) : localSlot.formatRange(start, end)}</strong>
      <span className="companion-outgoing-chip">{start === end ? '处于已有安排中' :
        '重叠 ' + ((end - start) < 60000 ? '不足 1 分钟' : Math.floor((end - start) / 60000) + ' 分钟')}</span>
    </figcaption>
    <div className="companion-conflict-hours" aria-hidden="true">
      {ticks.map((at, i) => i > 0 && i < ticks.length - 1 &&
        (at - ticks[i - 1] < (to - from) * 0.18 || to - at < (to - from) * 0.18) ? null :
        <span key={at} style={{ left: position(at) }}>{clock.format(at)}</span>)}
    </div>
    <div className="companion-conflict-ranges" aria-hidden="true">
      {slots.map((slot, i) => <div key={i}><i style={{ left: position(slot.start), width: position(from + slot.end - slot.start) }} /></div>)}
      <b style={{ left: position(start), width: position(from + end - start) }} />
    </div>
  </figure>;
}

/** The suggested wording contains no meeting titles, invitees or private details. */
export function ConflictChoice({id, conflict, run}: { id:string; conflict:ScheduleConflict; run:CompanionRun }) {
  const [choice, setChoice] = useState<ConflictDecision>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const deadline = conflict.until - (conflict.until > now + 600000 ? 600000 : 0);
    if (deadline <= now) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(deadline - now, 2_000_000_000));
    return () => window.clearTimeout(timer);
  }, [conflict.until, now]);
  const ended = conflict.until <= now;
  const suggestion = conflict.suggestion;
  async function submit(decision: ConflictDecision) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await run({ op:'conflict', id, version:conflict.version, decision });
      setChoice(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : '请重新核对这条提醒。');
    } finally { setPending(false); }
  }
  return <section className="companion-conflict" aria-label="冲突安排">
    <ConflictTimeline slots={conflict.slots} />
    {conflict.slots.map(({ start, end, source }, index) => <div key={index}>
      <span>{source ? sources[source] : '安排 ' + (index + 1)}</span>
      <strong>{start === end ? local.format(start) + ' 截止' : local.formatRange(start, end)}</strong>
    </div>)}
    {!ended && suggestion && !conflict.decision && <p className="companion-conflict-suggestion">
      <strong>建议改到 {localSlot.formatRange(suggestion.start, suggestion.end)}</strong>
      <small>仅按上次读取的日历时段推算，仍需向对方确认。</small>
    </p>}
    {conflict.decision === 'draft' ? <OutgoingReply id={'companion-alert-' + id} />
      : conflict.decision === 'manual' ? <p>由你自行处理。两项安排均未更改。</p>
      : ended ? <p>此次冲突时段已结束。</p>
      : conflict.remindAt ? <p>将在 {local.format(conflict.remindAt)} 重新核对。如仍有冲突，将按提醒设置处理。</p>
      : choice ? <>
        {choice === 'draft' ? <>
          <p>仅准备草稿。发送前还需选择对象并核对全文。</p>
          <p className="companion-outgoing-body">{coordinationDraft(conflict).body}</p>
        </> : <p>{choice === 'manual' ? '不再提醒此冲突，不改动日程。' : '10 分钟后核对。如果仍有冲突，再按提醒偏好通知你。'}</p>}
        <div className="companion-timeline-actions">
          <button type="button" className="pi-button" disabled={pending}
            onClick={() => void submit(choice)}>{confirm[choice]}</button>
          <button type="button" className="pi-button" disabled={pending}
            onClick={() => { setChoice(undefined); setError(''); }}>取消</button>
        </div>
      </> : <>
        <p>两项安排均未更改。</p>
        <div className="companion-timeline-actions">
          <button type="button" className="pi-button" onClick={() => setChoice('draft')}>起草协调消息</button>
          <button type="button" className="pi-button" onClick={() => setChoice('manual')}>我自己处理</button>
          {conflict.until > now + 600000 && <button type="button" className="pi-button" onClick={() => setChoice('snooze')}>稍后提醒</button>}
        </div>
      </>}
    {error && <small role="alert">{error}</small>}
  </section>;
}
