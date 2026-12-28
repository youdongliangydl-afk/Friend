import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { FreefallActivity, FreefallSession, MacSettingAction } from '../doro-mac-types';
import { stopDesktopIntent } from '../freefall-intent';
import { FreefallPermission } from './FreefallPermission';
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

type Place = { anchor?: HTMLElement; dock?: HTMLElement; status?: HTMLElement; latest?: HTMLButtonElement; obscured?: boolean };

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
      const status = !overlay ? chat.querySelector<HTMLElement>('[data-freefall-status]') ?? undefined : undefined;
      const latest = chat.querySelector<HTMLButtonElement>('.pi-jump-latest[aria-label="回到最新消息"]') ?? undefined;
      const obscured = !!overlay;
      setPlace(prev => prev.anchor === anchor && prev.dock === dock && prev.obscured === obscured &&
        prev.status === status && prev.latest === latest ? prev : { anchor, dock, obscured, status, latest });
    };
    find();
    const observer = new MutationObserver(find);
    observer.observe(chat, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-label'] });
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

export function FreefallSessionDock({ ownerId, grant }: { ownerId: string; grant: FreefallSession }) {
  const { root, dock } = usePlacement();
  return <>
    <span ref={root} hidden/>
    {dock && createPortal(<FreefallPermission key={grant.token} ownerId={ownerId} grant={grant}/>, dock)}
  </>;
}

function targetName(activity: FreefallActivity) {
  return activity.title ? activity.app + ' · ' + activity.title : activity.app + ' · 首个目标窗口';
}

/** Reading position belongs to this one preview. It is not evidence of consent. */
function ActionPreview({ action, input }: { action: string; input?: string }) {
  const field = useRef<HTMLElement>(null);
  const label = useId();
  const contentId = useId();
  const [expanded, expand] = useState(false);
  const [position, setPosition] = useState('');
  useLayoutEffect(() => {
    const node = field.current;
    if (!node) return;
    if (expanded) {
      node.scrollIntoView({ block: 'start' });
      return;
    }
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
  }, [action, input, expanded]);
  const atEnd = position === '已到末尾';
  function jump(end: boolean) {
    const node = field.current;
    if (!node) return;
    if (expanded) node.scrollIntoView({ block: end ? 'end' : 'start' });
    else node.scrollTop = end ? node.scrollHeight : 0;
    node.focus({ preventScroll: true });
  }
  return <div className="ff-action ff-preview" data-expanded={expanded}>
    <span>{action}</span>
    {position && input && <small id={label} className="ff-length" role="status">
      共 {Array.from(input).length} 字{!expanded && <span className="ff-reading"> · {position}</span>}
    </small>}
    {position && input && <div className="ff-reading-tools">
      <button type="button" aria-controls={contentId} onClick={() => jump(expanded || !atEnd)}>
        {!expanded && atEnd ? '跳到开头' : '跳到末尾'}
      </button>
      <button type="button" aria-expanded={expanded} aria-controls={contentId} onClick={() => expand(!expanded)}>
        {expanded ? '收起全文' : '展开全文'}
      </button>
    </div>}
    {input && <bdi id={contentId} ref={field} tabIndex={position ? 0 : undefined} aria-describedby={position ? label : undefined}
      onKeyDown={event => {
        if (!position || event.altKey || event.metaKey || event.ctrlKey) return;
        if (event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        event.stopPropagation();
        jump(event.key === 'End');
      }}>{input}</bdi>}
  </div>;
}

export function FreefallControls({ ownerId, activity, messages, call }: Props) {
  const { token, phase, app, title, bundle, input, action, reason, uncertain, rechecked, voice, expiresAt } = activity;
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [expired, setExpired] = useState(false);
  const [similar, setSimilar] = useState(true);
  const count = input ? Array.from(input).length : 0;
  const scopeId = useId();
  const remember = similar && !!activity.similarAction;
  const mounted = useRef(false);
  const sending = useRef(false);
  const stopping = useRef(false);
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
      if (stopping.current || (live.current !== 'confirm' && live.current !== 'active')) return;
      void window.friendPi.doroMac({ ownerId, action: 'freefallStop', token }).catch(() => {});
    };
    window.addEventListener('pagehide', stop);
    return () => {
      mounted.current = false;
      window.removeEventListener('pagehide', stop);
      queueMicrotask(() => { if (!mounted.current) stop(); });
    };
  }, [ownerId, token]);
  useEffect(() => { setError(''); setPending(false); sending.current = false; stopping.current = false; }, [phase, token]);
  async function respond(command: Command) {
    if (sending.current || live.current !== phase) return;
    if (command === 'freefallAllow' && (!pinned || !place.anchor?.isConnected || place.obscured ||
        uncertain || !action || expired || (expiresAt && Date.now() >= expiresAt))) {
      setError('无法核对原来的请求或授权已过期，请取消后重新发起。');
      return;
    }
    sending.current = true;
    stopping.current = command === 'freefallStop';
    setError('');
    setPending(true);
    try {
      await window.friendPi.doroMac({ ownerId, action: command, token,
        ...(command === 'freefallAllow' && remember && { allowSimilar: true }) });
    } catch {
      if (mounted.current && live.current === phase) {
        setError('操作状态已变化，请核对当前窗口。');
        sending.current = false;
        stopping.current = false;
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
  const caption = call?.active && call.state?.mode === 'transcribing' ? call.state.subtitle?.trim() : undefined;
  const fragment = phase === 'active' && caption && stopDesktopIntent(caption) ? caption.replace(/[。！!]$/u, '') : '';
  const stop = button(phase === 'confirm' ? '取消' : fragment ? '立即停止' : '停止操作', 'freefallStop');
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
      {rechecked && <div className="ff-recheck"><Icon name="shield" size={17}/>
        <strong>请重新确认这一次操作</strong><small>原许可已结束</small>
      </div>}
      <header className="ff-target">
        <Icon name="file" size={20}/>
        <div><strong><bdi>{app}</bdi>　/　<bdi>{title || '首个目标窗口'}</bdi></strong><small>{bundle}</small></div>
        <span className="ff-duration"><Icon name="shield" size={15}/> {remember ? '本会话 · 仅此窗口' : '仅此窗口 · 最长两分钟'}</span>
      </header>
      {action && <ActionPreview key={token} action={action} input={input}/>}
      {rechecked && <p className="ff-warning">请先确认窗口里已没有私密内容。若操作已完成，请点「到此为止」。</p>}
      <p>允许当前模型读取此窗口的控件和文字。{voice ? '语音请求不含截图。' : '截图还需单独开启并明确要求。'}
        {count > 20 ? '滚动查看不会授权。' : null}</p>
      {(expired || uncertain || !action) && <p role="alert">
        {expired ? '本次许可已过期。' : uncertain ? '上次操作结果不明，请先核实。' : '未能核对原指令，请取消后重新发起。'}
      </p>}
      {action && !activity.similarAction && <div className="ff-similar">
        <label><input type="checkbox" checked={false} disabled/>允许后续类似操作</label>
        <small>尚未核实可复用的窗口或会话，仅可允许本次。</small>
      </div>}
      {activity.similarAction && <div className="ff-similar">
        <label><input type="checkbox" checked={similar} disabled={pending || expired || uncertain || place.obscured}
          aria-describedby={scopeId} onChange={e => setSimilar(e.target.checked)}/>允许后续类似操作</label>
        <small id={scopeId}>{remember ?
          <>仅限本会话、同一窗口的「{activity.similarAction}」。每次都需你明确提出，可随时撤销。</> :
          '只允许本次操作。后续新请求仍需确认。'}</small>
      </div>}
      <div className="pa-freefall-actions">
        <small><Icon name="shield" size={15}/> 需本人点按确认</small>
        {rechecked ? button('到此为止', 'freefallStop') : stop}
        {button(remember ? '确认允许' : '仅允许本次', 'freefallAllow', true, expired || place.obscured || uncertain || !action)}
      </div>
      {rechecked && muted && <div className="ff-call-privacy">
        <small>麦克风和播报仍关闭。确认操作不会开麦。</small>
        <button type="button" onClick={() => void call.call('resume')}>单独恢复通话</button>
      </div>}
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
        <small>{muted && '仍在静音，'}新操作需你重新提出。</small>{button('知道了', 'freefallDismiss')}
      </div>
    </>;
  } else {
    const stopped = phase === 'stopped';
    content = <div className="ff-state">
      <Icon name={stopped ? 'check' : fragment ? 'hand' : 'workbench'} size={20}/>
      <div>
        {fragment ? <>
          <strong className="ff-warning">听到「{fragment}」片段，尚未停止</strong>
          <p>临时识别中，可点「立即停止」。请在确认操作已停止后再继续输入。</p>
          <small>通话中　<bdi>{targetName(activity)}</bdi></small>
        </> : <>
          <strong><span>{stopped ? '操作已停止' : phase === 'stopping' ? '正在停止操作' : '正在操作'}</span>　<bdi>{targetName(activity)}</bdi></strong>
          <p>{reason || (phase === 'stopping' ? '正在等待设备回报，尚未确认交还。' :
            uncertain ? '操作结果尚未确定，请先检查当前窗口，避免重复操作。' :
            stopped ? '键鼠已交还给你，请先核对窗口内容，避免重复操作。' :
            listening ? '说「我来接手」或接手键鼠即可停止操作。' : '接手键鼠即可停止电脑操作。')}</p>
          {call?.active && <small>{muted ? '通话已静音' : listening ? '通话继续' : call.state?.label}</small>}
          {activity.reused && phase === 'active' && <small> · 已按本会话授权核对本次请求</small>}
        </>}
      </div>
      {terminal ? button('知道了', 'freefallDismiss') : phase === 'active' ? stop : null}
    </div>;
  }
  const card = <section className="pa-freefall" data-phase={phase} aria-label="Freefall 前台操作" aria-live="polite">
    {content}{alert}
  </section>;
  const target = inline && pinned ? place.anchor : place.dock;
  const waiting = phase === 'confirm' && pinned;
  const audibleRequest = waiting && !place.obscured && call?.active && voice && place.status;
  const ended = !call?.active && call?.state?.mode === 'ended' && !call.error;
  const shortAction = input && count && count <= 20 ? action + '「' + input + '」' :
    input ? (action === '输入一行' ? '输入' : action) + ' ' + count + ' 字' : action;
  const lookup = place.obscured ? '回原句核对' : '回到原句核对';
  const marker = inline && pinned && (place.obscured || place.outside) && place.dock &&
    <div className={'ff-reminder' + (ended ? ' ff-ended' : '')} role="status">
      {waiting ? <>
        <div className="ff-reminder-heading">
          <Icon name="shield" size={16}/>
          <strong>{place.obscured ? input && action === '输入一行' ? '等待核对，尚未输入' : '等待核对，尚未操作' : '有一条操作还在等你确认'}</strong>
          {place.obscured && <small>{remember ? '本会话 · 仅此窗口' : '仅此窗口 · 最长两分钟'}</small>}
        </div>
        <div className="ff-reminder-content">
          <bdi>{app}　/　{title || '首个目标窗口'}</bdi>
          <span>{shortAction}</span>
        </div>
        <div className="ff-reminder-actions">
          <button type="button" className="pi-button ff-lookup" onClick={show}>{lookup}</button>
          {button(place.obscured ? '取消' : '取消请求', 'freefallStop')}
        </div>
        {!place.obscured && (ended || place.latest) && <footer>
          {ended && <small>{call.state?.label}，麦克风已关</small>}
          {place.latest && <button className="ff-return-latest" type="button" onClick={() => {
            if (place.latest?.isConnected && place.latest.ariaLabel === '回到最新消息') place.latest.click();
          }}>回到最新消息</button>}
        </footer>}
      </> : <button type="button" onClick={show}><Icon name="shield" size={16}/>查看操作提示 · {targetName(activity)}</button>}
    </div>;
  return <>
    <span hidden ref={place.root}/>
    {target ? createPortal(card, target) : card}
    {audibleRequest ? createPortal(<div className="ff-call-request" role="status">
      <Icon name="shield" size={16}/><span>{rechecked ? '等你重新确认，尚未继续' : '等你确认，尚未操作'}「<bdi>{title || app}</bdi>」</span>
      <button type="button" onClick={show}>查看请求<Icon name="forward" size={15}/></button>
    </div>, audibleRequest) : marker && place.dock && createPortal(marker, place.dock)}
  </>;
}
