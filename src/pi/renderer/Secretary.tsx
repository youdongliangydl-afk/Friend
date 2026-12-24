import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { InboxItem, InboxRequest, InboxView, InboxWatch } from '../secretary-types';
import { WatchPicker } from './WatchPicker';
import { InboxThread } from './InboxThread';
import { useInboxFilter } from './InboxFilter';
import './secretary.css';

type ItemRequest<T = InboxRequest> = T extends unknown ? Omit<T, 'ownerId'> : never;
type Editor = 'paste' | 'watch' | null;
type WatchFormProps = {
  ownerId: string;
  disabled: boolean;
  onCancel: () => void;
  onSubmit: (channel: InboxWatch['channel'], target: string, label: string, goal: string) => void;
};

const EMPTY_VIEW: InboxView = { watches: [], items: [], busy: false, suspended: false };
const channelNames = { feishu: '飞书', feishuWindow: '飞书窗口', wechat: '微信', manual: '手动记录' };
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function dateLabel(at: number, now: number) {
  const value = new Date(at);
  const current = new Date(now);
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const thatDay = new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  if (today === thatDay) return time.format(value);
  return `${day.format(value)} ${time.format(value)}`;
}

function errorText(error: unknown) {
  return error instanceof Error && error.message ? error.message : '操作未完成，请稍后重试。';
}

function WindowPicker({
  ownerId,
  channel,
  disabled,
  choose,
}: {
  ownerId: string;
  channel: 'feishuWindow' | 'wechat';
  disabled: boolean;
  choose: (s: string) => void;
}) {
  const [names, setNames] = useState<string[]>();
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  async function load() {
    if (reading || disabled) return;
    setReading(true);
    setNames(undefined);
    setError('');
    try {
      setNames(await window.friendPi.chatWindows({ ownerId, channel }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setReading(false);
    }
  }
  return (
    <div className="secretary-form-goal">
      <button
        type="button"
        disabled={reading || disabled}
        className="secretary-quiet-button"
        onClick={() => void load()}
      >
        {reading ? '正在查找…' : names ? '刷新窗口' : '查找独立窗口'}
      </button>
      {names?.length ? (
        <select
          disabled={disabled}
          value=""
          aria-label="选择独立窗口"
          onChange={(e) => choose(e.target.value)}
        >
          <option disabled value="">
            选择窗口标题
          </option>
          {names.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      ) : (
        <small role="status">
          {error ||
            (names ? '未发现可选窗口，请将聊天单独打开后刷新。' : '仅在点击后查看窗口标题，不读取正文。')}
        </small>
      )}
    </div>
  );
}

function WatchForm({ ownerId, disabled, onCancel, onSubmit }: WatchFormProps) {
  const [channel, setChannel] = useState<InboxWatch['channel']>('feishu');
  const [target, setTarget] = useState('');
  const [label, setLabel] = useState('');
  const [goal, setGoal] = useState('');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = target.trim();
    const name = label.trim();
    const purpose = goal.trim();
    if (disabled || !trimmed || !name || !purpose) return;
    if (channel === 'feishu' && !trimmed.startsWith('oc_')) return;
    onSubmit(channel, trimmed, name, purpose);
  }

  return (
    <form className="secretary-form" onSubmit={submit}>
      <div className="secretary-segmented" aria-label="关注来源">
        <button
          type="button"
          aria-pressed={channel === 'feishu'}
          disabled={disabled}
          onClick={() => {
            if (channel !== 'feishu') {
              setTarget('');
              setLabel('');
              setChannel('feishu');
            }
          }}
        >
          飞书
        </button>
        <button
          type="button"
          aria-pressed={channel === 'feishuWindow'}
          disabled={disabled}
          onClick={() => {
            if (channel !== 'feishuWindow') {
              setTarget('');
              setLabel('');
              setChannel('feishuWindow');
            }
          }}
        >
          飞书窗口
        </button>
        <button
          type="button"
          aria-pressed={channel === 'wechat'}
          disabled={disabled}
          onClick={() => {
            if (channel !== 'wechat') {
              setTarget('');
              setLabel('');
              setChannel('wechat');
            }
          }}
        >
          微信
        </button>
      </div>
      {channel === 'feishu' && (
        <WatchPicker
          ownerId={ownerId}
          disabled={disabled}
          onChoose={(id, name) => {
            setTarget(id);
            setLabel(name);
          }}
        />
      )}
      {channel !== 'feishu' && (
        <WindowPicker
          key={channel}
          ownerId={ownerId}
          channel={channel}
          disabled={disabled}
          choose={(name) => {
            setTarget(name);
            setLabel(name.slice(0, 80));
          }}
        />
      )}
      <div className="secretary-form-fields">
        <label>
          <span>{channel === 'feishu' ? '会话 ID' : '精确窗口标题'}</span>
          <input
            autoFocus
            required
            disabled={disabled}
            value={target}
            maxLength={128}
            onChange={(event) => setTarget(event.target.value)}
            placeholder={
              channel === 'feishu'
                ? 'oc_ 开头的飞书 chat ID'
                : channel === 'wechat'
                  ? '微信独立聊天窗口的完整标题'
                  : '飞书独立聊天窗口的完整标题'
            }
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <label>
          <span>名称</span>
          <input
            required
            disabled={disabled}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="便于识别的名称"
            maxLength={80}
          />
        </label>
      </div>
      <label className="secretary-form-goal">
        <span>长期关注目标</span>
        <textarea
          required
          disabled={disabled}
          value={goal}
          onChange={(event) => setGoal(event.target.value)}
          placeholder="例如：关注项目风险和需要我回复的问题"
          rows={2}
          maxLength={600}
        />
      </label>
      <p className="secretary-watch-note">
        {channel === 'feishu'
          ? '需要飞书用户身份。未登录时可选择「飞书窗口」只读跟进。'
          : '请单独打开聊天窗口并保持可见。只读可识别的内容，消息方向需核对，回复请自行发送。'}
        首次只记录基线，之后每分钟检查。新消息会发给当前模型，节选、摘要和草稿保存在本机。可随时暂停，断开会移除对应的收件箱记录。
      </p>
      <div className="secretary-form-actions">
        <button type="button" className="secretary-quiet-button" disabled={disabled} onClick={onCancel}>
          取消
        </button>
        <button
          type="submit"
          className="secretary-primary-button"
          disabled={
            disabled ||
            !target.trim() ||
            !label.trim() ||
            !goal.trim() ||
            (channel === 'feishu' && !target.trim().startsWith('oc_'))
          }
        >
          开始关注
        </button>
      </div>
    </form>
  );
}

function Chevron({ open }: { open: boolean }) {
  return <span className={`secretary-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />;
}

function WatchRow({
  watch,
  disabled,
  onAction,
}: {
  watch: InboxWatch;
  disabled: boolean;
  onAction: (request: ItemRequest) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <li className={`secretary-watch-row${watch.paused ? ' is-paused' : ''}`}>
      <div className="secretary-watch-copy">
        <span>
          <strong>{watch.label}</strong>
          <span>{channelNames[watch.channel]}</span>
          {watch.paused && <span>已暂停</span>}
        </span>
        <span title={watch.target}>{watch.target}</span>
        <span title={watch.goal}>{watch.goal}</span>
        {watch.problem && <span className="secretary-watch-problem">{watch.problem}</span>}
      </div>
      <div className="secretary-watch-actions">
        <button
          type="button"
          className="secretary-quiet-button"
          disabled={disabled}
          onClick={() => onAction({ op: watch.paused ? 'resume' : 'pause', id: watch.id })}
        >
          {watch.paused ? '恢复' : '暂停'}
        </button>
        <button
          type="button"
          className="secretary-icon-button"
          aria-label={`管理 ${watch.label}`}
          aria-expanded={menuOpen}
          disabled={disabled}
          onClick={() => setMenuOpen((open) => !open)}
        >
          ···
        </button>
      </div>
      {menuOpen && (
        <div className="secretary-watch-menu">
          <span>最后检查 {watch.checked ? dateLabel(watch.checked, Date.now()) : '尚未'}</span>
          <button
            type="button"
            className="secretary-danger-button"
            disabled={disabled}
            onClick={() => {
              setMenuOpen(false);
              if (window.confirm(`确定断开“${watch.label}”吗？与这个关注有关的本地记录将被删除。`)) {
                onAction({ op: 'disconnect', id: watch.id });
              }
            }}
          >
            断开并删除记录
          </button>
        </div>
      )}
    </li>
  );
}

function MessageCard({
  item,
  now,
  draft,
  dirty,
  disabled,
  onDraft,
  onCopy,
  onAction,
  onOpen,
}: {
  item: InboxItem;
  now: number;
  draft: string;
  dirty: boolean;
  disabled: boolean;
  onDraft: (value: string) => void;
  onCopy: () => void;
  onAction: (request: ItemRequest, sentText?: string) => void;
  onOpen: (id: string) => void;
}) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [snooze, setSnooze] = useState('');
  const overdue = Boolean(item.due && item.due <= now);
  const isDone = item.state === 'done';
  const isDismissed = item.state === 'dismissed';
  const statusText: Record<string, string> = {
    idle: '会话已结束，待核对',
    waiting: '需要回答',
    running: '准备中',
    starting: '启动中',
    failed: '会话失败',
    interrupted: '会话已中断',
  };
  const canReply =
    item.channel === 'feishu' && Boolean(item.source) && item.delivery === 'none' && !isDone && !isDismissed;

  function prepare() {
    if (dirty || draft !== item.draft) {
      if (!window.confirm('本地编辑不会随会话创建自动保存，仍要打开会话吗？')) return;
    }
    onAction({ op: 'prepare', id: item.id, version: item.version });
  }

  function send() {
    if (!draft.trim() || item.delivery !== 'none') return;
    onAction({ op: 'send', id: item.id, version: item.version, text: draft.trim() }, draft.trim());
  }

  return (
    <article className={`secretary-message secretary-message-${item.state}${overdue ? ' is-overdue' : ''}`}>
      <div className="secretary-message-topline">
        <span className="secretary-channel">{channelNames[item.channel]}</span>
        <span className="secretary-message-source" title={item.source}>
          {item.label || item.source}
        </span>
        <time dateTime={new Date(item.at).toISOString()}>{dateLabel(item.at, now)}</time>
        <span className="secretary-message-sender" title={item.sender}>
          {item.sender}
        </span>
        {item.important && <span className="secretary-urgent-tag">重点</span>}
        {!isDone && !isDismissed && item.due && (
          <span className={`secretary-due-tag${overdue ? ' is-overdue' : ''}`}>
            {overdue
              ? '该跟进了'
              : (item.reminderOrigin === 'inferred_deadline' ? '预计截止 ' : '跟进 ') +
                dateLabel(item.due, now)}
          </span>
        )}
        {item.delivery === 'sent' && <span className="secretary-sent-tag">已发送</span>}
        {item.delivery === 'uncertain' && <span className="secretary-uncertain-tag">结果待核实</span>}
      </div>
      <p className="secretary-message-excerpt" title={item.excerpt}>
        {item.excerpt}
      </p>
      <p className="secretary-message-summary">{item.summary}</p>
      {item.deadline && item.deadline !== item.due && (
        <p className="secretary-message-action">
          <span>消息中提到的截止时间</span>
          {dateLabel(item.deadline, now)} · 请核对
        </p>
      )}
      <InboxThread item={item} onOpen={onOpen} />
      {item.work && (
        <details className="secretary-work">
          <summary>
            首轮成果待核对{item.work.files.length ? ' · 文件记录 ' + item.work.files.length : ''}
          </summary>
          <p>{item.work.summary}</p>
          {item.work.files.map((name) => (
            <code key={name}>{name}</code>
          ))}
        </details>
      )}
      {item.action && (
        <p className="secretary-message-action">
          <span>建议</span>
          {item.action}
        </p>
      )}
      {item.delivery === 'uncertain' && (
        <p className="secretary-send-warning" role="alert">
          发送结果不确定，请先在飞书核实；为避免重复，不会再次发送。
        </p>
      )}
      {item.delivery === 'sending' && (
        <p className="secretary-sending" role="status">
          正在发送，请勿重复操作…
        </p>
      )}

      <div className="secretary-message-actions">
        {!isDone && !isDismissed && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onAction({ op: 'done', id: item.id, version: item.version })}
          >
            完成
          </button>
        )}
        {!isDone && !isDismissed && (
          <div className="secretary-snooze">
            <button
              type="button"
              aria-expanded={snoozeOpen}
              disabled={disabled}
              onClick={() => setSnoozeOpen((open) => !open)}
            >
              稍后
            </button>
            {snoozeOpen && (
              <form
                className="secretary-snooze-menu"
                onSubmit={(event) => {
                  event.preventDefault();
                  const until = new Date(snooze).getTime();
                  if (!Number.isFinite(until) || until <= Date.now()) return;
                  setSnoozeOpen(false);
                  onAction({ op: 'snooze', id: item.id, version: item.version, until });
                }}
              >
                <label>
                  跟进时间
                  <input
                    type="datetime-local"
                    required
                    disabled={disabled}
                    value={snooze}
                    onChange={(event) => setSnooze(event.target.value)}
                  />
                </label>
                <div>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setSnoozeOpen(false);
                      onAction({
                        op: 'snooze',
                        id: item.id,
                        version: item.version,
                        until: Date.now() + 3_600_000,
                      });
                    }}
                  >
                    1 小时
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setSnoozeOpen(false);
                      const tomorrow = new Date();
                      tomorrow.setDate(tomorrow.getDate() + 1);
                      tomorrow.setHours(9, 0, 0, 0);
                      onAction({
                        op: 'snooze',
                        id: item.id,
                        version: item.version,
                        until: tomorrow.getTime(),
                      });
                    }}
                  >
                    明早
                  </button>
                  <button type="submit" disabled={!snooze || new Date(snooze).getTime() <= Date.now()}>
                    确定
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
        {(isDone || isDismissed) && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onAction({ op: 'reopen', id: item.id, version: item.version })}
          >
            恢复
          </button>
        )}
        <button
          type="button"
          aria-expanded={composerOpen}
          disabled={disabled}
          onClick={() => setComposerOpen((open) => !open)}
        >
          草稿
        </button>
        {item.sessionId && item.sessionStatus && <small>{statusText[item.sessionStatus]}</small>}
        {item.sessionId ? (
          <button type="button" onClick={() => onOpen(item.sessionId!)}>
            打开会话
          </button>
        ) : (
          <button type="button" disabled={disabled || item.state !== 'open'} onClick={prepare}>
            创建会话
          </button>
        )}
        <span className="secretary-message-actions-spacer" />
        {item.state === 'open' ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onAction({ op: 'dismiss', id: item.id, version: item.version })}
          >
            忽略
          </button>
        ) : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (window.confirm('忘记这条消息及其本地跟进记录？'))
                onAction({ op: 'forget', id: item.id, version: item.version });
            }}
          >
            忘记
          </button>
        )}
      </div>

      {composerOpen && (
        <div className="secretary-composer">
          <textarea
            maxLength={2000}
            aria-label={`回复 ${item.sender} 的草稿`}
            value={draft}
            disabled={disabled || item.delivery !== 'none'}
            onChange={(event) => onDraft(event.target.value)}
            rows={3}
            placeholder={
              item.channel === 'wechat' || item.channel === 'feishuWindow'
                ? '可编辑并复制，请手动发送'
                : '编辑模型建议的回复'
            }
          />
          <div className="secretary-composer-footer">
            <span>
              {item.channel === 'wechat' || item.channel === 'feishuWindow'
                ? '独立窗口只读，回复请手动发送'
                : item.channel === 'manual'
                  ? '仅可编辑与复制'
                  : item.source
                    ? '发送前将再次确认'
                    : '没有可用的飞书回复来源'}
            </span>
            <button type="button" disabled={!draft} onClick={onCopy}>
              复制
            </button>
            {dirty && item.state === 'open' && item.delivery === 'none' && (
              <button
                type="button"
                disabled={disabled || !draft.trim()}
                onClick={() => onAction({ op: 'draft', id: item.id, version: item.version, text: draft })}
              >
                保存草稿
              </button>
            )}
            {canReply && !!item.history?.length && dirty && (
              <small>消息有更新，请核对新内容并保存草稿后再确认。</small>
            )}
            {canReply && (
              <button
                type="button"
                className="secretary-primary-button"
                disabled={
                  disabled ||
                  !draft.trim() ||
                  (!!item.history?.length && dirty) ||
                  item.delivery === 'sending' ||
                  item.delivery === 'sent' ||
                  item.delivery === 'uncertain'
                }
                title={
                  item.delivery === 'sent'
                    ? '已发送，不会重复发送'
                    : item.delivery === 'uncertain'
                      ? '请先核实发送结果'
                      : undefined
                }
                onClick={send}
              >
                {item.delivery === 'uncertain' ? '待核实' : item.delivery === 'sent' ? '已发送' : '确认回复'}
              </button>
            )}
          </div>
        </div>
      )}
    </article>
  );
}

export function Secretary({
  ownerId,
  onSelectSession,
}: {
  ownerId: string;
  onSelectSession: (id: string) => void;
}) {
  const emptyView = useMemo<InboxView>(() => ({ ...EMPTY_VIEW, watches: [], items: [] }), [ownerId]);
  const [view, setView] = useState<InboxView>(emptyView);
  const [expanded, setExpanded] = useState(false);
  const [editor, setEditor] = useState<Editor>(null);
  const [manualBody, setManualBody] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [previous, setPrevious] = useState<{ id: string; version: number }>();
  const [manualGoal, setManualGoal] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState<Record<string, boolean>>({});

  const [watchesOpen, setWatchesOpen] = useState(false);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [reading, setReading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loadFailure, setLoadFailure] = useState(false);
  const activeOwner = useRef(ownerId);
  const mounted = useRef(false);
  const sequence = useRef(0);
  const currentRequest = useRef<{ ownerId: string; ticket: number; kind: 'read' | 'action' } | null>(null);
  const dirtyRef = useRef(dirty);
  const contentId = useId();
  activeOwner.current = ownerId;
  dirtyRef.current = dirty;

  const installView = useCallback((next: InboxView) => {
    setView(next);
    setDrafts((previous) => {
      const result: Record<string, string> = {};
      for (const item of next.items)
        result[item.id] = dirtyRef.current[item.id] && item.id in previous ? previous[item.id] : item.draft;
      return result;
    });
    setDirty((previous) => {
      const result: Record<string, boolean> = {};
      for (const item of next.items) if (previous[item.id]) result[item.id] = true;
      return result;
    });
  }, []);

  const run = useCallback(
    async (request: InboxRequest, sentText?: string): Promise<InboxView | undefined> => {
      if (!mounted.current || activeOwner.current !== request.ownerId) return undefined;
      const current = currentRequest.current;
      if (current && (request.op === 'read' || request.op === 'refresh' || current.kind === 'action'))
        return undefined;
      // A real user action supersedes a stale background read; its response is ignored below.
      const ticket = ++sequence.current;
      const kind = request.op === 'read' || request.op === 'refresh' ? 'read' : 'action';
      currentRequest.current = { ownerId: request.ownerId, ticket, kind };
      setReading(kind === 'read');
      setPending(true);
      if (request.op !== 'read') {
        setError('');
        setNotice('');
      }
      try {
        const next = await Promise.resolve().then(() => window.friendPi.secretary(request));
        if (!mounted.current || activeOwner.current !== request.ownerId || sequence.current !== ticket)
          return undefined;
        installView(next);
        if (request.op === 'draft') {
          setDrafts((previous) => ({
            ...previous,
            [request.id]: next.items.find((i) => i.id === request.id)?.draft ?? request.text,
          }));
          setDirty((previous) => ({ ...previous, [request.id]: false }));
          setNotice('已保存到本机。');
        } else if (request.op === 'send') {
          if (sentText !== undefined) setDrafts((previous) => ({ ...previous, [request.id]: sentText }));
          const state = next.items.find((item) => item.id === request.id)?.delivery;
          setNotice(
            state === 'sent'
              ? '飞书回复已发送。'
              : state === 'none'
                ? '已取消发送。'
                : '发送状态待核实，已阻止再次发送。',
          );
        } else if (request.op === 'prepare') {
          const prepared = next.items.find((item) => item.id === request.id);
          setNotice(prepared?.sessionId ? '普通会话已创建，可打开继续。' : '已取消创建。');
        }
        return next;
      } catch (cause: unknown) {
        if (mounted.current && activeOwner.current === request.ownerId && sequence.current === ticket)
          setError(errorText(cause));
        return undefined;
      } finally {
        if (sequence.current === ticket && currentRequest.current?.ticket === ticket) {
          currentRequest.current = null;
          if (mounted.current && activeOwner.current === request.ownerId) setPending(false);
        }
      }
    },
    [installView],
  );

  const action = useCallback(
    (request: ItemRequest, sentText?: string) => {
      void run({ ...request, ownerId } as InboxRequest, sentText);
    },
    [ownerId, run],
  );

  const read = useCallback(
    (refresh: boolean) => {
      if (document.visibilityState !== 'visible' || currentRequest.current) return;
      setNow(Date.now());
      void run({ ownerId, op: 'read' }).then((next) => {
        if (refresh && activeOwner.current === ownerId && mounted.current && !currentRequest.current)
          setLoadFailure(!next);
        else if (next) setLoadFailure(false);
      });
    },
    [ownerId, run],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      sequence.current += 1;
    };
  }, []);

  useEffect(() => {
    sequence.current += 1;
    currentRequest.current = null;
    setView(emptyView);
    setDrafts({});
    setDirty({});

    setExpanded(false);
    setEditor(null);
    setWatchesOpen(false);
    setFinishedOpen(false);
    setPending(false);
    setManualBody('');
    setManualLabel('');
    setManualGoal('');
    setError('');
    setNotice('');
    setLoadFailure(false);
    setNow(Date.now());
    if (document.visibilityState === 'visible')
      void run({ ownerId, op: 'read' }).then((next) => {
        if (mounted.current && activeOwner.current === ownerId) setLoadFailure(!next);
      });
    return () => {
      sequence.current += 1;
      currentRequest.current = null;
    };
  }, [emptyView, ownerId, run]);

  useEffect(() => {
    const refresh = () => read(true);
    const visibility = () => {
      if (document.visibilityState === 'visible') read(true);
    };
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('focus', visibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('focus', visibility);
    };
  }, [read]);

  const openItems = view.items.filter((item) => item.state === 'open');
  const finishedItems = view.items.filter((item) => item.state !== 'open');
  const spotlight =
    openItems.find((i) => i.due && i.due <= now) ??
    openItems.find((i) => i.work || i.sessionStatus === 'waiting' || i.sessionStatus === 'failed') ??
    openItems.find((i) => i.important);
  const urgent = openItems.filter((item) => item.important).length;
  const due = openItems.filter((item) => item.due && item.due <= now + 24 * 3_600_000).length;
  const disabled = (pending && !reading) || view.busy;
  const { visible: displayItems, bar: filterBar, active: filtering } = useInboxFilter(openItems, now);
  const linkable = openItems.filter((item) => item.channel === 'manual');
  useEffect(() => {
    if (editor !== 'paste') setPrevious(undefined);
  }, [editor, ownerId]);
  useEffect(() => {
    if (previous && !linkable.some((i) => i.id === previous.id && i.version === previous.version)) {
      setPrevious(undefined);
      setNotice('关联的消息已更新，请重新选择。');
    }
  }, [previous, view]);

  function updateDraft(id: string, value: string) {
    setDrafts((previous) => ({ ...previous, [id]: value }));
    setDirty((previous) => ({ ...previous, [id]: true }));
  }

  async function copyDraft(id: string) {
    const text = drafts[id] ?? '';
    setNotice('');
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand('copy');
        textarea.remove();
        if (!copied) throw new Error('复制失败，请手动选择草稿。');
      }
      setNotice('草稿已复制。');
    } catch (cause: unknown) {
      setError(errorText(cause));
    }
  }

  return (
    <section className="secretary" aria-label="秘书收件箱">
      <header className="secretary-header">
        <button
          type="button"
          className={`secretary-title-button${urgent ? ' has-urgent' : ''}`}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => {
            if (!expanded) void run({ ownerId, op: 'read' });
            setExpanded((open) => !open);
            setEditor(null);
          }}
        >
          <span className="secretary-inbox-mark" aria-hidden="true">
            <i />
          </span>
          <h2>消息与跟进</h2>
          <span className="secretary-headline-stats">
            <span>{openItems.length} 待处理</span>
            {urgent > 0 && <span className="secretary-headline-urgent">{urgent} 重点</span>}
            {due > 0 && (
              <span className={openItems.some((item) => item.due && item.due <= now) ? 'is-overdue' : ''}>
                {due} 临期
              </span>
            )}
          </span>
          <Chevron open={expanded} />
        </button>
        {(pending || view.busy) && <span className="secretary-busy" role="status" aria-label="处理中" />}
      </header>

      {!expanded && !view.suspended && spotlight && (
        <button className="secretary-spotlight" type="button" onClick={() => setExpanded(true)}>
          <strong>
            {spotlight.due && spotlight.due <= now
              ? '到时间了'
              : spotlight.work
                ? '成果待核对'
                : spotlight.sessionStatus === 'waiting'
                  ? '需要回答'
                  : '需关注'}{' '}
            · {spotlight.label}
          </strong>
          <span>{spotlight.summary}</span>
        </button>
      )}
      <div id={contentId} className="secretary-content" hidden={!expanded}>
        <div className="secretary-toolbar">
          <div>
            <button
              type="button"
              className={editor === 'paste' ? 'is-active' : ''}
              disabled={disabled}
              onClick={() => setEditor((value) => (value === 'paste' ? null : 'paste'))}
            >
              粘贴消息
            </button>
            <button
              type="button"
              className={editor === 'watch' ? 'is-active' : ''}
              disabled={disabled}
              onClick={() => setEditor((value) => (value === 'watch' ? null : 'watch'))}
            >
              关注会话
            </button>
          </div>
          <div>
            {view.suspended && <span className="secretary-suspended">全部关注已暂停</span>}
            <button
              type="button"
              className="secretary-icon-button"
              aria-label="刷新收件箱"
              title="刷新"
              disabled={disabled}
              onClick={() => void run({ ownerId, op: view.suspended ? 'read' : 'refresh' })}
            >
              ↻
            </button>
            {view.watches.length > 0 && (
              <button
                type="button"
                className="secretary-watch-toggle"
                aria-expanded={watchesOpen}
                onClick={() => setWatchesOpen((open) => !open)}
              >
                关注 {view.watches.length}
                <Chevron open={watchesOpen} />
              </button>
            )}
          </div>
        </div>

        {(error || loadFailure) && (
          <div className="secretary-error" role="alert">
            <span>{error || '暂时无法刷新，显示的是上次内容。'}</span>
            <button type="button" disabled={disabled} onClick={() => read(true)}>
              重试
            </button>
          </div>
        )}
        {notice && (
          <p className="secretary-notice" role="status">
            {notice}
          </p>
        )}

        {editor === 'paste' && (
          <form
            className="secretary-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (!manualBody.trim() || disabled) return;
              void run({
                ownerId,
                op: 'analyze',
                previous,
                body: manualBody.trim(),
                label: manualLabel.trim() || '粘贴消息',
                goal: manualGoal.trim() || '总结内容并建议后续跟进',
              }).then((next) => {
                if (next) {
                  setManualBody('');
                  setPrevious(undefined);
                  setEditor(null);
                  setNotice(
                    previous
                      ? next.items[0]?.id === previous.id
                        ? '已关联到原事项，旧草稿保存在历史中。'
                        : '已单独整理为新事项。'
                      : '已生成摘要和跟进建议。',
                  );
                }
              });
            }}
          >
            {linkable.length > 0 && (
              <label className="secretary-form-goal">
                <span>关联此前粘贴的消息</span>
                <select
                  aria-label="关联此前粘贴的消息"
                  disabled={disabled}
                  value={previous?.id ?? ''}
                  onChange={(e) => {
                    const item = linkable.find((i) => i.id === e.currentTarget.value);
                    setPrevious(item ? { id: item.id, version: item.version } : undefined);
                  }}
                >
                  <option value="">作为新消息整理</option>
                  {linkable.map((i) => (
                    <option value={i.id} key={i.id}>
                      {i.label} · {i.summary.slice(0, 42)}
                    </option>
                  ))}
                </select>
                {previous && <small>模型根据内容判断是否属于同一事项。与原事项无关时会单独记录。</small>}
              </label>
            )}
            <label className="secretary-form-goal">
              <span>消息内容</span>
              <textarea
                autoFocus
                required
                disabled={disabled}
                value={manualBody}
                onChange={(event) => setManualBody(event.target.value)}
                placeholder="粘贴需要整理、回复或跟进的消息"
                rows={4}
                maxLength={8000}
              />
            </label>
            <div className="secretary-form-fields">
              <label>
                <span>来源名称（可选）</span>
                <input
                  disabled={disabled}
                  value={manualLabel}
                  onChange={(event) => setManualLabel(event.target.value)}
                  placeholder="粘贴消息"
                  maxLength={80}
                />
              </label>
              <label>
                <span>跟进目标（可选）</span>
                <input
                  disabled={disabled}
                  value={manualGoal}
                  onChange={(event) => setManualGoal(event.target.value)}
                  placeholder="希望秘书如何协助"
                  maxLength={600}
                />
              </label>
            </div>
            <div className="secretary-form-actions">
              <span>消息将发给当前模型，节选和草稿保存在本机</span>
              <button
                type="button"
                className="secretary-quiet-button"
                disabled={disabled}
                onClick={() => setEditor(null)}
              >
                取消
              </button>
              <button
                type="submit"
                className="secretary-primary-button"
                disabled={disabled || !manualBody.trim()}
              >
                整理消息
              </button>
            </div>
          </form>
        )}
        {editor === 'watch' && (
          <WatchForm
            ownerId={ownerId}
            key={ownerId}
            disabled={disabled}
            onCancel={() => setEditor(null)}
            onSubmit={(channel, target, label, goal) => {
              void run({ ownerId, op: 'watch', channel, target, label, goal }).then((next) => {
                if (next) {
                  setEditor(null);
                  setWatchesOpen(true);
                  setNotice('已建立关注，首次检查只记录基线。');
                }
              });
            }}
          />
        )}

        {watchesOpen && view.watches.length > 0 && (
          <section className="secretary-watches" aria-label="关注的会话">
            <h3>
              关注目标 <span>每分钟检查 · 首次只建基线</span>
            </h3>
            <ul>
              {view.watches.map((watch) => (
                <WatchRow key={watch.id} watch={watch} disabled={disabled} onAction={action} />
              ))}
            </ul>
            <p>正文交由当前模型处理，摘要存于本机。可暂停；断开将删除有关记录。</p>
          </section>
        )}

        {filterBar}
        <div className="secretary-message-list">
          {displayItems.map((item) => (
            <MessageCard
              key={item.id}
              item={item}
              now={now}
              draft={drafts[item.id] ?? item.draft}
              dirty={Boolean(dirty[item.id]) && drafts[item.id] !== item.draft}
              disabled={disabled}
              onDraft={(value) => updateDraft(item.id, value)}
              onCopy={() => void copyDraft(item.id)}
              onAction={action}
              onOpen={onSelectSession}
            />
          ))}
          {displayItems.length === 0 && !filtering && !pending && !error && !loadFailure && (
            <div className="secretary-empty">
              <span>暂时没有待处理消息</span>
              <button type="button" onClick={() => setEditor('paste')}>
                粘贴一条消息
              </button>
            </div>
          )}
          {pending && view.items.length === 0 && (
            <p className="secretary-loading" role="status">
              正在读取收件箱…
            </p>
          )}
        </div>

        {finishedItems.length > 0 && (
          <div className="secretary-finished">
            <button
              type="button"
              aria-expanded={finishedOpen}
              onClick={() => setFinishedOpen((open) => !open)}
            >
              已完成 / 已忽略 · {finishedItems.length}
              <Chevron open={finishedOpen} />
            </button>
            {finishedOpen && (
              <div>
                {finishedItems.map((item) => (
                  <MessageCard
                    key={item.id}
                    item={item}
                    now={now}
                    draft={drafts[item.id] ?? item.draft}
                    dirty={Boolean(dirty[item.id])}
                    disabled={disabled}
                    onDraft={(value) => updateDraft(item.id, value)}
                    onCopy={() => void copyDraft(item.id)}
                    onAction={action}
                    onOpen={onSelectSession}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
