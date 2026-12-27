import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { FreefallActivity, MacSettingAction } from '../doro-mac-types';
import type { Message } from '../shared';
import type { CallModel } from './PersonalVoice';

type Command = Extract<MacSettingAction['action'], `freefall${string}`>;
type Props = { ownerId: string; activity: FreefallActivity; messages?: readonly Message[]; call?: CallModel };

/** Neither an identical utterance, a quote nor the most recent bubble is a
 * substitute for a missing request. Both identifiers must agree if present. */
export function freefallMessage(activity: FreefallActivity, messages: readonly Message[]) {
  const { entryId, requestId } = activity;
  if (!entryId && !requestId) return;
  const exact = messages.filter(m => m.role === 'user' && !m.taskOrigin && m.personalTurn?.kind !== 'coordination' &&
    (!entryId || m.id === entryId || m.entryId === entryId) &&
    (!requestId || (entryId && !m.personalTurn) || m.personalTurn?.requestId === requestId));
  return exact.length === 1 ? exact[0] : undefined;
}

export function FreefallMessageSlot({ message }: { message: Message }) {
  return <div data-freefall-message={message.id} />;
}

type Place = { anchor?: HTMLElement; dock?: HTMLElement; obscured?: boolean };

/** The permission has one owner, even when the reader opens a modal dialog
 * or the composer is replaced by full-size captions. Moving UI cannot grant,
 * renew or cancel the token. */
function usePlacement(id?: string) {
  const root = useRef<HTMLSpanElement>(null);
  const [place, setPlace] = useState<Place>({});
  const [outside, setOutside] = useState(false);
  useLayoutEffect(() => {
    const chat = root.current?.closest<HTMLElement>('.pi-manager-chat');
    if (!chat) return;
    const find = () => {
      const anchor = id ? chat.querySelector<HTMLElement>('[data-freefall-message="' + CSS.escape(id) + '"]') ?? undefined : undefined;
      const overlay = chat.querySelector<HTMLElement>('dialog[open] [data-freefall-reader], [data-freefall-focus]');
      const dock = overlay ?? chat.querySelector<HTMLElement>('[data-freefall-dock]') ?? undefined;
      const obscured = !!overlay;
      setPlace(prev => prev.anchor === anchor && prev.dock === dock && prev.obscured === obscured ?
        prev : { anchor, dock, obscured });
    };
    find();
    const observer = new MutationObserver(find);
    observer.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
    return () => observer.disconnect();
  }, [id]);
  useLayoutEffect(() => {
    const anchor = place.anchor;
    const scroll = anchor?.closest('.pi-chat-scroll');
    if (!anchor || !scroll) return;
    const observer = new IntersectionObserver(([entry]) => setOutside(!entry.isIntersecting), { root: scroll });
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [place.anchor]);
  return { root, ...place, outside };
}

function targetName(activity: FreefallActivity) {
  return activity.title ? activity.app + ' · ' + activity.title : activity.app + ' · 首个目标窗口';
}

/** Reading position belongs to this one preview. It is not evidence of consent. */
function ActionPreview({ action, input }: { action: string; input?: string }) {
  const field = useRef<HTMLElement>(null);
  const label = useId();
  const [position, setPosition] = useState('');
  useLayoutEffect(() => {
    const node = field.current;
    if (!node) return;
    node.scrollTop = 0;
    const measure = () => {
      const limit = node.scrollHeight - node.clientHeight;
      setPosition(limit <= 1 ? '' : node.scrollTop >= limit - 1 ? '已到末尾' :
        node.scrollTop > 1 ? '可上下滚动' : '向下滚动查看全文');
    };
    measure();
    const size = new ResizeObserver(measure);
    size.observe(node);
    node.addEventListener('scroll', measure, { passive: true });
    return () => { size.disconnect(); node.removeEventListener('scroll', measure); };
  }, [action, input]);
  return <div className="ff-action">
    <span>{action}</span>
    {position && input && <small id={label} className="ff-length" role="status">
      共 {Array.from(input).length} 字 · {position}
    </small>}
    {input && <bdi ref={field} tabIndex={position ? 0 : undefined} aria-describedby={position ? label : undefined}
      onKeyDown={event => {
        if (!position || event.altKey || event.metaKey || event.ctrlKey) return;
        const node = event.currentTarget;
        if (event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        event.stopPropagation();
        node.scrollTop = event.key === 'Home' ? 0 : node.scrollHeight;
      }}>{input}</bdi>}
  </div>;
}

export function FreefallControls({ ownerId, activity, messages, call }: Props) {
  const { token, phase, app, title, bundle, input, action, reason, uncertain, rechecked, voice, expiresAt } = activity;
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [expired, setExpired] = useState(false);
  const mounted = useRef(false);
  const sending = useRef(false);
  const live = useRef(phase);
  live.current = phase;
  const source = messages && freefallMessage(activity, messages);
  const place = usePlacement(source?.id);
  const muted = call?.active && call.state?.mode === 'muted';
  const listening = call?.active && call.state && ['speaking', 'transcribing', 'listening', 'waiting'].includes(call.state.mode);
  const terminal = phase === 'changed' || phase === 'stopped';
  const inline = phase === 'confirm' || phase === 'private' || phase === 'checking' || phase === 'changed';
  const pinned = !!source && place.anchor?.dataset.freefallMessage === source.id;
  useEffect(() => {
    if (!expiresAt || phase !== 'confirm') return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt, phase]);
  useEffect(() => {
    mounted.current = true;
    const stop = () => {
      if (live.current !== 'confirm' && live.current !== 'active') return;
      void window.friendPi.doroMac({ ownerId, action: 'freefallStop', token }).catch(() => {});
    };
    window.addEventListener('pagehide', stop);
    return () => {
      mounted.current = false;
      window.removeEventListener('pagehide', stop);
      queueMicrotask(() => { if (!mounted.current) stop(); });
    };
  }, [ownerId, token]);
  useEffect(() => { setError(''); setPending(false); sending.current = false; }, [phase, token]);
  async function respond(command: Command) {
    if (sending.current || live.current !== phase) return;
    if (command === 'freefallAllow' && (!pinned || !place.anchor?.isConnected || place.obscured ||
        uncertain || !action || expired || (expiresAt && Date.now() >= expiresAt))) {
      setError('无法核对原来的请求或授权已过期，请取消后重新发起。');
      return;
    }
    sending.current = true;
    setError('');
    setPending(true);
    try {
      await window.friendPi.doroMac({ ownerId, action: command, token });
    } catch {
      if (mounted.current && live.current === phase) {
        setError('操作状态已变化，请核对当前窗口。');
        sending.current = false;
        setPending(false);
      }
    }
  }
  const button = (label: string, command: Command, primary = false, disabled = false) =>
    <button type="button" className={'pi-button' + (primary ? ' pa-freefall-allow' : '')}
      disabled={pending || disabled} onClick={() => void respond(command)}>
      {phase === 'active' && command === 'freefallStop' && <svg width="16" height="16" viewBox="0 0 20 20"
        fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
        <circle cx="10" cy="10" r="8"/><rect x="7" y="7" width="6" height="6" rx="1"/>
      </svg>}{label}
    </button>;
  const stop = button(phase === 'confirm' ? '取消' : '停止操作', 'freefallStop');
  const dismiss = button('到此为止', 'freefallDismiss');
  const alert = error && <p role="alert">{error}</p>;
  const show = () => {
    if (place.obscured) call?.revealChat();
    requestAnimationFrame(() => {
      const anchor = place.anchor;
      const scroller = anchor?.closest<HTMLElement>('.pi-chat-scroll');
      if (!anchor?.isConnected || !scroller || anchor.dataset.freefallMessage !== source?.id) return;
      // Record the navigation synchronously, just like a quoted-message jump.
      // Removing the reminder resizes the viewport and must not restore its
      // previous position. Align tall requests to keep the action row in reach.
      const rect = anchor.getBoundingClientRect();
      const view = scroller.getBoundingClientRect();
      const space = view.height - rect.height;
      scroller.scrollTop += rect.top - view.top - (space >= 24 ? space / 2 : space - 12);
      scroller.dispatchEvent(new Event('pi-quote-located'));
    });
  };
  const microphone = muted ? '麦克风已关' : call?.active ? '请先确认麦克风状态' : '';
  const inaccessible = messages && !pinned;
  let content;
  if (phase === 'confirm' && inaccessible) {
    content = <div className="ff-state">
      <p role="alert">无法核对发起操作的原句，请取消后重新发起。</p>{stop}
    </div>;
  } else if (phase === 'confirm') {
    content = <>
      <header className="ff-target">
        <Icon name={rechecked ? 'shield' : 'file'} size={21}/>
        <div><strong>{title || '首个目标窗口'}</strong><small>{app} · {bundle}</small></div>
        <span className="ff-duration"><Icon name="schedule" size={15}/> 仅此窗口 · 最长两分钟</span>
      </header>
      {action && <ActionPreview key={token} action={action} input={input}/>}
      {rechecked && <p className="ff-warning">原许可已结束。请核对结果，若已完成就到此为止，并确认窗口里没有私密内容。</p>}
      <p>允许当前模型读取此窗口的控件和文字，按本次要求操作。{voice ? '语音请求不含截图。' : '截图还需单独开启并明确要求。'}</p>
      {(expired || uncertain || !action) && <p role="alert">
        {expired ? '本次许可已过期。' : uncertain ? '上次操作结果不明，请先核实。' : '未能核对原指令，请取消后重新发起。'}
      </p>}
      <div className="pa-freefall-actions">
        <small><Icon name="shield" size={15}/> {rechecked && microphone ? microphone : '需本人点按确认'}</small>
        {stop}
        {button('仅允许本次', 'freefallAllow', true, expired || place.obscured || uncertain || !action)}
      </div>
    </>;
  } else if (phase === 'private' || phase === 'checking') {
    content = <>
      <strong className="ff-warning"><Icon name="shield" size={18}/> 这一步请你来处理</strong>
      <p>已停止{uncertain ? '继续操作' : '电脑操作'}{muted ? '并静音' : ''}。请在原应用里处理，不要在这里说出或输入密码和验证码。</p>
      <div className="ff-action"><bdi>{targetName(activity)}</bdi><span>原许可已结束</span></div>
      {reason && <p>{reason}</p>}
      {uncertain && <p role="alert">结果不明，请先检查现场，不会自动重试。</p>}
      <div className="pa-freefall-actions">
        <small>{phase === 'checking' ? '正在核对目标窗口…' : !muted && microphone ? microphone : '只核对窗口，不会直接续做。'}</small>
        {dismiss}
        {phase === 'private' && !uncertain && pinned && button('已处理，核对窗口', 'freefallRecheck', true)}
      </div>
    </>;
  } else if (phase === 'changed') {
    content = <>
      <strong className="ff-warning"><Icon name="shield" size={18}/> 无法继续操作 · {app}</strong>
      <p>{reason || '目标窗口或许可已变化，未继续操作。'}</p>
      <p>请先核对当前结果。若仍需要帮忙，请在主对话里指明窗口和动作。</p>
      <div className="pa-freefall-actions">
        <small>{muted && '仍在静音，'}新操作需要重新确认。</small>{button('知道了', 'freefallDismiss')}
      </div>
    </>;
  } else {
    const stopped = phase === 'stopped';
    content = <div className="ff-state">
      <Icon name={stopped ? 'check' : 'workbench'} size={20}/>
      <div>
        <strong><span>{stopped ? '操作已停止' : phase === 'stopping' ? '正在停止操作' : '正在操作'}</span>　<bdi>{targetName(activity)}</bdi></strong>
        <p>{reason || (uncertain ? '操作结果尚未确定，请先检查当前窗口，避免重复操作。' :
          stopped ? '键鼠已交还给你，请先核对窗口内容，避免重复操作。' :
          phase === 'stopping' ? '正在等待停止结果。' :
          listening ? '说「我来接手」或接手键鼠即可停止操作，通话继续。' : '接手键鼠即可停止电脑操作。')}</p>
      </div>
      {terminal ? button('知道了', 'freefallDismiss') : phase === 'active' ? stop : null}
    </div>;
  }
  const card = <section className="pa-freefall" data-phase={phase} aria-label="Freefall 前台操作" aria-live="polite">
    {content}{alert}
  </section>;
  const target = inline && pinned ? place.anchor : place.dock;
  const marker = inline && pinned && (place.obscured || place.outside) && place.dock &&
    <div className="ff-reminder" role="status">
      <button type="button" onClick={show}><Icon name="shield" size={16}/>{phase === 'confirm' ?
        '回到原句确认' : '查看操作提示'} · {app}</button>{phase === 'confirm' && stop}
    </div>;
  return <>
    <span hidden ref={place.root}/>
    {target ? createPortal(card, target) : card}
    {marker && place.dock && createPortal(marker, place.dock)}
  </>;
}
