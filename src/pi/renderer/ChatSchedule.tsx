import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Action, Session } from '../shared';
import type { ChatScheduleAction, ChatScheduleConfig, ChatScheduleView } from '../chat-schedule';
import './chat-schedule.css';

type Props = {
  session: Session;
  schedules: ChatScheduleView[];
  act: (action: Action) => Promise<{ id?: string; message?: string } | void>;
  onClose: () => void;
};
const kinds = [
  { id: 'daily', label: '每天' },
  { id: 'weekly', label: '指定星期' },
  { id: 'once', label: '仅一次' },
  { id: 'interval', label: '固定间隔' },
] as const;
const week = ['日', '一', '二', '三', '四', '五', '六'];
const pad = (n: number) => String(n).padStart(2, '0');
function localInput(at: number) {
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function format(at: number) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
}
const runLabels: Record<string, string> = {
  running: '执行中',
  starting: '正在启动',
  waiting: '等待确认',
  needs_approval: '等待确认',
  completed: '已结束',
  success: '已结束',
  done: '已结束',
  failed: '失败',
  interrupted: '已中断',
  missed: '已错过',
  cancelled: '已取消',
  uncertain: '待核实',
  stopped: '已停止',
};

export default function ChatSchedule(props: Props) {
  return <ScheduleEditor key={props.session.id} {...props} />;
}
function ScheduleEditor({ session, schedules, act, onClose }: Props) {
  const current = schedules.find((item) => item.sessionId === session.id);
  const rule = current?.config.rule;
  const [prompt, setPrompt] = useState(current?.config.prompt || '');
  const [kind, setKind] = useState<(typeof kinds)[number]['id']>(
    rule?.kind === 'weekdays' ? 'weekly' : rule?.kind || 'daily',
  );
  const [time, setTime] = useState(rule && 'time' in rule ? rule.time : '09:00');
  const [weekdays, setWeekdays] = useState(
    rule?.kind === 'weekdays'
      ? [1, 2, 3, 4, 5]
      : rule?.kind === 'weekly'
        ? 'weekday' in rule
          ? [rule.weekday]
          : rule.weekdays
        : [1],
  );
  const [once, setOnce] = useState(localInput(rule?.kind === 'once' ? rule.at : Date.now() + 60 * 60_000));
  const [interval, setInterval] = useState(String(rule?.kind === 'interval' ? rule.everyMinutes : 60));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(!current);
  const [showRuns, setShowRuns] = useState(false);
  useEffect(() => {
    if (!current) setEditing(true);
  }, [!!current]);
  const readOnly = session.archived || session.kind !== 'chat';
  const running = current?.running;
  const status = running
    ? session.status === 'waiting'
      ? '等待确认'
      : '执行中'
    : current?.paused
      ? '已暂停'
      : current?.enabled
        ? '已启用'
        : current?.missed
          ? '待补跑'
          : current
            ? '已结束'
            : '尚未设置';
  function edit() {
    if (current && rule) {
      setPrompt(current.config.prompt);
      setKind(rule.kind === 'weekdays' ? 'weekly' : rule.kind);
      if ('time' in rule) setTime(rule.time);
      if (rule.kind === 'weekdays') setWeekdays([1, 2, 3, 4, 5]);
      if (rule.kind === 'weekly') setWeekdays('weekday' in rule ? [rule.weekday] : rule.weekdays);
      if (rule.kind === 'once') setOnce(localInput(rule.at));
      if (rule.kind === 'interval') setInterval(String(rule.everyMinutes));
    }
    setError('');
    setInfo('');
    setEditing(true);
  }
  async function perform(op: ChatScheduleAction['op'], config?: ChatScheduleConfig) {
    if (busy) return;
    setBusy(true);
    setInfo('');
    setError('');
    try {
      const result = await act({
        type: 'chatSchedule', id: session.id, op,
        ...(config && { config }),
        ...(op === 'catchUp' && { catchUpToken: current?.catchUpToken }),
      });
      if (op === 'save') {
        setEditing(false);
        setInfo(result?.message || '日程已保存');
      } else if (op === 'delete') onClose();
      else setInfo(result?.message || '日程已更新');
    } catch (e) {
      setError(
        (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': Error: /, ''),
      );
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }
  function save() {
    const rule: ChatScheduleConfig['rule'] =
      kind === 'once'
        ? { kind, at: new Date(once).getTime() }
        : kind === 'interval'
          ? { kind, everyMinutes: Number(interval) }
          : kind === 'weekly'
            ? { kind, time, weekdays }
            : { kind: 'daily', time };
    if (!prompt.trim()) {
      setError('请输入每次要发送的任务指令');
      return;
    }
    if (rule.kind === 'once' && (!Number.isFinite(rule.at) || rule.at! <= Date.now())) {
      setError('请设置晚于当前时间的执行时间');
      return;
    }
    if (
      rule.kind === 'interval' &&
      (!Number.isInteger(rule.everyMinutes) || rule.everyMinutes! < 5 || rule.everyMinutes! > 10080)
    ) {
      setError('间隔须为 5 至 10080 分钟之间的整数');
      return;
    }
    if ((rule.kind === 'daily' || rule.kind === 'weekly') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      setError('请填写有效的执行时间');
      return;
    }
    if (rule.kind === 'weekly' && weekdays.length === 0) {
      setError('请至少选择一个星期');
      return;
    }
    void perform('save', { prompt: prompt.trim(), rule });
  }
  return (
    <div
      className="pi-modal-backdrop pi-chat-schedule-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="pi-chat-schedule"
        role="dialog"
        aria-modal="true"
        aria-label="会话定时任务"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) onClose();
        }}
      >
        <header className="pi-chat-schedule-heading">
          <span className="pi-chat-schedule-symbol">
            <Icon name="schedule" size={23} />
          </span>
          <div>
            <h2>会话定时任务</h2>
            <p>在原会话中按计划发送消息</p>
          </div>
          <button
            autoFocus
            className="pi-icon-button"
            title="关闭"
            aria-label="关闭日程"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </header>
        <div className="pi-chat-schedule-body">
          <div className="pi-chat-schedule-target">
            <Icon name="chat" size={18} />
            <div>
              <strong>{session.title}</strong>
              <small title={session.workspace}>{session.temporary ? '临时工作区' : session.workspace}</small>
            </div>
            <span className={'pi-chat-schedule-pill' + (current?.enabled ? ' is-enabled' : '')}>{status}</span>
          </div>
          {current && (
            <div className="pi-chat-schedule-next">
              <div>
                <small>{current.description} · 下次发送</small>
                <strong>{current.next ? format(current.next) : '暂无安排'}</strong>
              </div>
              <div className="pi-chat-schedule-next-actions">
                {current.enabled ? (
                  <button className="pi-button" disabled={busy} onClick={() => void perform('pause')}>
                    暂停日程
                  </button>
                ) : (
                  <button
                    className="pi-button"
                    disabled={
                      busy || readOnly || !current.paused || (rule?.kind === 'once' && rule.at <= Date.now())
                    }
                    onClick={() => void perform('resume')}
                  >
                    恢复日程
                  </button>
                )}
                <button className="pi-button" disabled={busy || running || readOnly || editing} onClick={edit}>
                  编辑
                </button>
              </div>
            </div>
          )}
          {current?.missed && (
            <aside className="pi-chat-schedule-missed">
              <div>
                <strong>错过 {current.missedCount} 次计划</strong>
                <small>{format(current.missed)} · 请确认是否补跑</small>
              </div>
              <button
                className="pi-button"
                title="补跑最近一条错过记录"
                disabled={busy || running || readOnly || !current.catchUpToken}
                onClick={() => void perform('catchUp')}
              >
                补跑一次
              </button>
            </aside>
          )}
          {editing ? (
            <form
              className="pi-chat-schedule-form"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              <fieldset disabled={busy || readOnly || !!running}>
                <label className="pi-chat-schedule-label">
                  发送内容
                  <textarea
                    rows={4}
                    maxLength={4000}
                    required
                    value={prompt}
                    placeholder="例如：汇总项目近期改动，列出需要关注的问题。"
                    onChange={(event) => setPrompt(event.target.value)}
                  />
                </label>
                <span className="pi-chat-schedule-label">执行频率</span>
                <div className="pi-chat-schedule-kind" role="group" aria-label="执行频率">
                  {kinds.map((item) => (
                    <button
                      type="button"
                      key={item.id}
                      aria-pressed={item.id === kind}
                      onClick={() => setKind(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                {kind === 'weekly' && (
                  <div className="pi-chat-schedule-week" role="group" aria-label="星期">
                    {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                      <button
                        key={day}
                        type="button"
                        title={'星期' + week[day]}
                        aria-pressed={weekdays.includes(day)}
                        onClick={() =>
                          setWeekdays((days) =>
                            days.includes(day) ? days.filter((d) => d !== day) : [...days, day],
                          )
                        }
                      >
                        {week[day]}
                      </button>
                    ))}
                  </div>
                )}
                {kind === 'daily' || kind === 'weekly' ? (
                  <label className="pi-chat-schedule-time">
                    执行时间
                    <input
                      aria-label="执行时间"
                      type="time"
                      required
                      value={time}
                      onChange={(event) => setTime(event.target.value)}
                    />
                  </label>
                ) : null}
                {kind === 'once' && (
                  <label className="pi-chat-schedule-time">
                    执行日期和时间
                    <input
                      aria-label="执行日期和时间"
                      type="datetime-local"
                      required
                      value={once}
                      min={localInput(Date.now() + 60_000)}
                      onChange={(event) => setOnce(event.target.value)}
                    />
                  </label>
                )}
                {kind === 'interval' && (
                  <label className="pi-chat-schedule-time">
                    每隔{' '}
                    <span>
                      <input
                        aria-label="间隔分钟数"
                        type="number"
                        min={5}
                        max={10080}
                        required
                        step={1}
                        value={interval}
                        onChange={(event) => setInterval(event.target.value)}
                      />{' '}
                      分钟
                    </span>
                  </label>
                )}
              </fieldset>
              <p className="pi-chat-schedule-hint">
                <Icon name="shield" size={15} />{' '}
                使用会话当前模型及权限设置。会话忙碌或应用未运行时，可能错过执行，可手动补跑。
              </p>
              <div className="pi-chat-schedule-actions">
                {current && (
                  <button type="button" className="pi-button" disabled={busy} onClick={() => setEditing(false)}>
                    取消编辑
                  </button>
                )}
                <button
                  type="submit"
                  className="pi-button pi-primary"
                  disabled={busy || readOnly || !!running || !prompt.trim()}
                >
                  {current ? '保存改动' : '启用日程'}
                </button>
              </div>
            </form>
          ) : (
            current && (
              <div className="pi-chat-schedule-saved">
                <small>已保存的发送内容</small>
                <p>{current.config.prompt}</p>
              </div>
            )
          )}
          {current && (
            <div className="pi-chat-schedule-history">
              <button
                className="pi-chat-schedule-history-title"
                aria-expanded={showRuns}
                onClick={() => setShowRuns((v) => !v)}
              >
                <Icon name="history" size={16} />
                <strong>运行历史</strong>
                <small>{current.runs.length} 次</small>
                <span>{showRuns ? '▴' : '▾'}</span>
              </button>
              {showRuns &&
                (current.runs.length ? (
                  <ul>
                    {[...current.runs]
                      .sort((a, b) => b.at - a.at)
                      .map((run) => (
                        <li key={run.id}>
                          <span className={'pi-chat-schedule-run ' + run.status}>
                            {runLabels[run.status] || run.status}
                          </span>
                          <div>
                            <time>{format(run.at)}</time>
                            {run.summary && <small>{run.summary}</small>}
                          </div>
                        </li>
                      ))}
                  </ul>
                ) : (
                  <p>还没有运行记录。</p>
                ))}
            </div>
          )}
          {error && (
            <p className="pi-chat-schedule-error" role="alert">
              {error}
            </p>
          )}
          {info && (
            <p className="pi-chat-schedule-info" role="status">
              {info}
            </p>
          )}
        </div>
        <footer className="pi-chat-schedule-footer">
          {current &&
            (confirmDelete ? (
              <div className="pi-chat-schedule-delete">
                <span>确认删除此日程？</span>
                <button disabled={busy} className="pi-button pi-danger" onClick={() => void perform('delete')}>
                  确认删除
                </button>
                <button disabled={busy} onClick={() => setConfirmDelete(false)}>
                  取消
                </button>
              </div>
            ) : (
              <button className="pi-danger" disabled={busy || running} onClick={() => setConfirmDelete(true)}>
                删除日程
              </button>
            ))}
          <button className="pi-button" disabled={busy} onClick={onClose}>
            完成
          </button>
        </footer>
      </section>
    </div>
  );
}
