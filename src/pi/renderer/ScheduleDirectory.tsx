import { useLayoutEffect, useRef, useState } from 'react';
import type { ChatScheduleView } from '../chat-schedule';
import type { Session, Snapshot } from '../shared';
import { Icon } from '../../renderer/Icons';
import type { Act } from './Conversation';
import { scheduleDirectory } from './schedule-directory';
import { loadOrganization, projectName } from './sidebar-organization';
import './schedule-directory.css';

const date = new Intl.DateTimeFormat('zh-CN', {
  month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function ScheduleDirectory({ snapshot, act, onClose, onOpen, onNew }: {
  snapshot: Snapshot;
  act: Act;
  onClose: () => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const { attention, active, paused, ended, available } = scheduleDirectory(snapshot);
  const [selecting, setSelecting] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [organization] = useState(() => loadOrganization().state);
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [selecting]);
  const close = () => selecting ? setSelecting(false) : onClose();
  async function toggle(rule: ChatScheduleView) {
    if (busy) return;
    setBusy(rule.sessionId);
    setError('');
    try {
      await act({ type: 'chatSchedule', id: rule.sessionId, op: rule.paused ? 'resume' : 'pause' });
      if (!rule.paused) setExpanded(true);
    } catch (e) {
      setError((e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': Error: /, ''));
    } finally {
      setBusy('');
    }
  }
  function row(session: Session, schedule?: ChatScheduleView, issue?: string) {
    const project = session.temporary ? '临时会话' : projectName(organization, session.workspace);
    const rule = schedule?.config.rule;
    const expired = rule?.kind === 'once' && rule.at <= Date.now();
    const switchable = schedule && !issue && (schedule.enabled || (schedule.paused && !expired));
    const info = schedule ? [
      schedule.paused ? '已暂停' : schedule.running ? '执行中' : !schedule.enabled && !issue ? '已结束' : '',
      issue,
      !schedule.paused && schedule.next ? '下次 ' + date.format(schedule.next) : '',
      schedule.description, project,
    ].filter(Boolean).join(' · ') : project;
    return (
      <div key={session.id} className="schedule-item" data-issue={!!issue}>
        <button type="button" className="pi-schedule-directory-row" disabled={!!busy}
          onClick={() => onOpen(session.id)} title={session.title + ' · ' + info}>
          <span className="schedule-mark" aria-hidden="true">
            {issue ? '!' : schedule?.paused ? 'Ⅱ' : <Icon name={schedule ? 'schedule' : 'chat'} size={19} />}
          </span>
          <span><strong>{session.title || '未命名会话'}</strong><small>{info}</small></span>
          {!switchable && <span>{issue ? '处理' : schedule ? '详情' : '选择'}</span>}
        </button>
        {switchable && <button type="button" role="switch" aria-checked={schedule.enabled}
          aria-label={session.title} title={schedule.enabled ? '暂停任务' : '恢复任务'}
          disabled={!!busy} onClick={() => void toggle(schedule)}><span /></button>}
      </div>
    );
  }
  const plans = (items: typeof active) => items.map(item => row(item.session, item.schedule, item.issue));
  return (
    <dialog ref={dialog} className="pi-schedule-directory" aria-label={selecting ? '新建定时' : '定时任务'}
      onCancel={e => { e.preventDefault(); close(); }}
      onMouseDown={e => {
        if (e.target !== e.currentTarget) return;
        const box = e.currentTarget.getBoundingClientRect();
        if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
          onClose();
      }}>
      <header>
        <h2>{selecting ? '新建定时' : '定时任务'}</h2>
        <button type="button" className="pi-icon-button" aria-label={selecting ? '返回定时列表' : '关闭定时列表'}
          onClick={close}>{selecting ? <Icon name="back" size={17} /> : '×'}</button>
      </header>
      <div className="pi-schedule-directory-list" ref={list}>
        {selecting ? <>
          <h3>选择接收定时消息的会话</h3>
          {available.map(session => row(session))}
          {!available.length && <p>没有可用的会话。每个普通会话可以设置一个定时任务。</p>}
        </> : <>
          {!!attention.length && <><h3>需处理</h3>{plans(attention)}</>}
          <h3>按下次运行时间排序</h3>
          {active.length ? plans(active) : <p>暂无运行计划</p>}
          {!!paused.length && <section>
            <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <span aria-hidden="true">{expanded ? '⌄' : '›'}</span>已暂停　{paused.length}
            </button>
            {expanded && plans(paused)}
          </section>}
          {!!ended.length && <details><summary>已结束　{ended.length}</summary>{plans(ended)}</details>}
        </>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <span>{selecting ? '沿用原会话的模型和权限' : '当地时间'}</span>
        <button type="button" className="pi-button pi-primary" disabled={!!busy}
          onClick={selecting ? onNew : () => setSelecting(true)}>
          <Icon name="plus" size={16} />{selecting ? '新建会话' : '新建定时'}
        </button>
      </footer>
    </dialog>
  );
}
