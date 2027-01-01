import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { FreefallActivity, FreefallSession, MacSettingAction } from '../doro-mac-types';
import { stopDesktopIntent } from '../freefall-intent';
import { canViewOnce, DesktopScope, permissionDeadline, usePermissionExpired } from './DesktopScope';
import { FreefallPermission } from './FreefallPermission';
import type { Message } from '../shared';
import type { CallModel } from './PersonalVoice';

type Command = Extract<MacSettingAction['action'], `freefall${string}` | `perception${string}`>;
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
    {dock && createPortal(<FreefallPermission key={grant.token} ownerId={ownerId} grant={grant} compact/>, dock)}
  </>;
}

function ControlIcon({ name }: { name: 'lock' | 'wave' | 'mic' | 'arrow' }) {
  const path = {
    lock: 'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3 M12 15v2',
    wave: 'M4 9v6 M8 4v16 M12 2v20 M16 5v14 M20 9v6',
    mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0Z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3',
    arrow: 'm9 6 6 6-6 6',
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={path[name]}/></svg>;
}

/** Navigation never enters the decision path. */
export function FreefallRequestRow({ target, rechecked, perception, show }: {
  target: string; rechecked?: boolean; perception?: boolean; show: () => void;
}) {
  return <div className="ff-call-request" role="status">
    <ControlIcon name="lock"/><span>{perception ? '等你确认读取范围' : rechecked ? '等你重新确认，尚未继续' : '等你确认，尚未操作'}「<bdi>{target}</bdi>」</span>
    <button type="button" onClick={show}>查看请求<ControlIcon name="arrow"/></button>
  </div>;
}

type Choice = 'cancel' | 'once' | 'session';
export function FreefallChoices({ similarAction, task, rechecked, pending, blocked, description, choose }: {
  similarAction?: string; task?: boolean; rechecked?: boolean; pending: boolean; blocked: boolean;
  description: string; choose: (choice: Choice) => void;
}) {
  const allow = (choice: 'once' | 'session', primary: boolean) =>
    <button type="button" className={'pi-button' + (primary ? ' pa-freefall-allow' : '')}
      disabled={pending || blocked} aria-describedby={description}
      aria-description={choice === 'session' ? (task ? '仅限本次任务内' : '仅限本会话中') + '你再次明确要求的同一窗口「' + similarAction + '」，可随时撤销。' :
        '仅限当前窗口的这一次操作，后续需再次确认。'}
      onClick={() => choose(choice)}>{choice === 'session' ? (task ? '允许本次任务' : '允许后续操作') : '仅允许本次'}</button>;
  return <div className="pa-freefall-actions ff-choices">
    <button type="button" className="pi-button" disabled={pending}
      onClick={() => choose('cancel')}>{rechecked ? '到此为止' : '取消'}</button>
    {allow('once', !similarAction)}
    {similarAction && allow('session', true)}
  </div>;
}

// Keep a single visible resume action while the original request is visible.
// The call bar remains usable if the user scrolls past the recheck.
function CallPrivacy({ resume }: { resume: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const node = button.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.intersectionRatio >= .99), { threshold: .99 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div className="ff-call-privacy" data-resume-visible={visible}>
    <ControlIcon name="mic"/><small>麦克风和播报仍关闭</small>
    <button ref={button} type="button" onClick={resume}>单独恢复通话</button>
  </div>;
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
    <div className="ff-action-label">{action}
      {position && input && <span id={label} className="ff-length" role="status">
        <span aria-hidden> · </span>共 {Array.from(input).length} 字
        {!expanded && <span className="ff-reading">{position}</span>}
      </span>}
    </div>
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
  const inTicketOverlay = !!activity.ticket && phase !== 'private' && phase !== 'checking';
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const expired = usePermissionExpired(expiresAt);
  const viewing = activity.perceptionOnly;
  const task = !!activity.taskLabel || Number.isFinite(expiresAt);
  const scoped = !!(task || activity.scopeLabel || activity.modelLabel || activity.perception || activity.allowSensitive);
  const [details, setDetails] = useState(false);
  const count = input ? Array.from(input).length : 0;
  const scopeId = useId();
  const canRepeat = !viewing && !!activity.similarAction;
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
    if (inTicketOverlay) return;
    mounted.current = true;
    const stop = () => {
      if (stopping.current || (live.current !== 'confirm' && live.current !== 'active')) return;
      const action = viewing ? (live.current === 'confirm' ? 'perceptionDeny' : 'perceptionStop') : 'freefallStop';
      void window.friendPi.doroMac({ ownerId, action, token }).catch(() => {});
    };
    window.addEventListener('pagehide', stop);
    return () => {
      mounted.current = false;
      window.removeEventListener('pagehide', stop);
      queueMicrotask(() => { if (!mounted.current) stop(); });
    };
  }, [ownerId, token, viewing, inTicketOverlay]);
  useEffect(() => { setError(''); setPending(false); sending.current = false; stopping.current = false; }, [phase, token]);
  async function respond(command: Command, scope: 'once' | 'session' = 'once') {
    if (sending.current || live.current !== phase) return;
    const approve = command === 'freefallAllow' || command === 'perceptionAllow';
    if (approve && (phase !== 'confirm' || !pinned || !place.anchor?.isConnected || place.obscured ||
        uncertain || expired || (expiresAt !== undefined && Date.now() >= expiresAt) ||
        (command === 'perceptionAllow' ? !canViewOnce(activity) : viewing || !action || (scope === 'session' && !canRepeat)))) {
      setError('无法核对原来的请求或授权已过期，请取消后重新发起。');
      return;
    }
    sending.current = true;
    stopping.current = command === 'freefallStop' || command === 'perceptionStop' || command === 'perceptionDeny';
    setError('');
    setPending(true);
    try {
      await window.friendPi.doroMac({ ownerId, action: command, token,
        ...(command === 'freefallAllow' && scope === 'session' && { allowSimilar: true }) });
    } catch {
      if (mounted.current && live.current === phase) {
        setError('操作状态已变化，请核对当前窗口。');
        sending.current = false;
        stopping.current = false;
        setPending(false);
      }
    }
  }
  const button = (label: string, command: Exclude<Command, 'freefallAllow'>, primary = false) =>
    <button type="button" className={'pi-button' + (primary ? ' pa-freefall-allow' : '')}
      disabled={pending} onClick={() => void respond(command)}
      aria-description={phase === 'active' && command === 'freefallStop' ? '停止操作，同时撤销后续操作授权。' : undefined}>
      {phase === 'active' && command === 'freefallStop' && label !== '立即停止' && <svg width="16" height="16" viewBox="0 0 20 20"
        fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
        <circle cx="10" cy="10" r="8"/><rect x="7" y="7" width="6" height="6" rx="1"/>
      </svg>}{label}
    </button>;
  const caption = call?.active && call.state?.mode === 'transcribing' ? call.state.subtitle?.trim() : undefined;
  const fragment = phase === 'active' && caption && stopDesktopIntent(caption) ? caption.replace(/[。！!]$/u, '') : '';
  const cancel = viewing ? 'perceptionDeny' : 'freefallStop';
  const stop = viewing ? (phase === 'confirm' ? button('拒绝', cancel) : button('停止感知', 'perceptionStop'))
    : button(phase === 'confirm' ? '取消' : fragment ? '立即停止' : '停止操作', 'freefallStop');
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
  // Ticket turns are issued by the local host and reviewed in the call overlay.
  // The inline Pi approval belongs to a different request chain.
  if (inTicketOverlay) return null;
  let content;
  if (phase === 'confirm' && inaccessible) {
    content = <div className="ff-state">
      <p role="alert">无法核对发起操作的原句，请取消后重新发起。</p>{stop}
    </div>;
  } else if (viewing && phase === 'confirm') {
    const eligible = canViewOnce(activity) && !expired;
    content = <>
      <header className="ff-target"><Icon name="shield" size={20}/>
        <strong>允许看一次局部画面吗？</strong></header>
      <bdi>{targetName(activity)}</bdi>
      <DesktopScope activity={activity} id={scopeId}/>
      <p>仅共享所选区域，禁止操作电脑。</p>
      {!eligible && <p role="alert">{expired ? '本次请求已过期。' : '范围或模型去向无法核对，请重新发起。'}</p>}
      <div className="pa-freefall-actions ff-choices">
        {stop}
        <button type="button" className="pi-button pa-freefall-allow" aria-describedby={scopeId}
          disabled={pending || !!place.obscured || !eligible} onClick={() => void respond('perceptionAllow')}>允许看一次</button>
      </div>
    </>;
  } else if (viewing && phase === 'active') {
    content = <div className="ff-perception">
      <div className="ff-state"><strong>正在感知 · <bdi>{app}</bdi></strong>{stop}</div>
      <DesktopScope activity={activity}/>
    </div>;
  } else if (viewing && (phase === 'stopping' || terminal)) {
    content = <div className="ff-state"><div>
      <strong>{phase === 'stopping' ? '正在停止感知' : phase === 'stopped' ? '感知已停止' : '无法继续感知'}</strong>
      <p>{reason || '你也可以直接口述或粘贴文字。'}</p>
    </div></div>;
  } else if (phase === 'confirm') {
    const deadline = permissionDeadline(expiresAt);
    const scope = canRepeat ? (task ? '本次任务 · 同一窗口同类操作' : '本会话 · 同一窗口同类操作') : '仅此窗口 · 最长两分钟';
    const titleLine = <strong title={bundle} aria-description={bundle}>
      <bdi>{app}</bdi>　/　<bdi>{title || '首个目标窗口'}</bdi>
    </strong>;
    const prompt = scoped ? '本次操作许可不包含看图。' :
      voice ? '模型可读控件与文字，不截图。' : '模型可读控件与文字。截图需另行授权。';
    content = <>
      {rechecked ? <>
        <header className="ff-recheck"><ControlIcon name="lock"/>
          <strong>请重新确认这一次操作</strong><small>原许可已结束</small>
        </header>
        <div className="ff-recheck-target">{titleLine}{!input && <span>{action}</span>}</div>
      </> : <header className="ff-target">
        <Icon name="file" size={20}/>{titleLine}
        <span className="ff-duration">{scope}</span>
      </header>}
      {action && (!rechecked || input) && <ActionPreview key={token} action={action} input={input}/>}
      {scoped && <DesktopScope activity={activity}/>}
      <p className="ff-consent-scope" id={scopeId}>
        {rechecked && scope + '。'}{!scoped && deadline && '本次确认截止 '+deadline+'。'}{prompt}
        {canRepeat && (task ? '本次任务授权至撤销、挂断或到期。' : '后续需你明确提出。')}
      </p>
      {rechecked && <p className="ff-warning">请先确认窗口里已没有私密内容。</p>}
      {(expired || uncertain || !action) && <p role="alert">
        {expired ? '本次许可已过期。' : uncertain ? '上次操作结果不明，请先核实。' : '未能核对原指令，请取消后重新发起。'}
      </p>}
      <FreefallChoices task={task} similarAction={activity.similarAction} rechecked={rechecked} pending={pending}
        description={scopeId} blocked={expired || !!place.obscured || !!uncertain || !action}
        choose={choice => void (choice === 'cancel' ? respond('freefallStop') : respond('freefallAllow', choice))}/>
      {rechecked && muted && <CallPrivacy resume={() => void call.call('resume')}/>}
    </>;
  } else if (phase === 'private' || phase === 'checking') {
    content = <>
      <strong className="ff-warning"><Icon name="shield" size={18}/> 这一步请你来处理</strong>
      <p>已停止{uncertain ? '继续操作' : '电脑操作'}并暂停屏幕感知{muted ? '，麦克风和播报已关闭' : ''}。请在原应用里处理，不要在这里说出或输入密码和验证码。</p>
      <div className="ff-action"><bdi>{targetName(activity)}</bdi><span>原许可已结束</span></div>
      {reason && <p>{reason}</p>}
      {uncertain && <p role="alert">结果未知，请核对当前窗口。</p>}
      <div className="pa-freefall-actions">
        {phase === 'checking' ? <small>正在核对目标窗口…</small> : !muted && microphone && <small>{microphone}</small>}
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
  } else if (fragment) {
    content = <div className="ff-state ff-takeover">
      <header><ControlIcon name="wave"/><strong>听到「{fragment}」片段，尚未停止</strong>{stop}</header>
      <p>可以点「立即停止」。确认操作已停止后再继续输入。</p>
      <footer><ControlIcon name="mic"/><strong>通话中</strong>
        <bdi>{app}　/　{title || '首个目标窗口'}</bdi>
      </footer>
    </div>;
  } else if (phase === 'active') {
    content = <div className="ff-state">
      <div>
        <button type="button" aria-expanded={details} className="pi-button" onClick={()=>setDetails(!details)}>
          <Icon name="workbench" size={16}/><bdi>{app}</bdi> · 正在操作 {details ? '⌃' : '⌄'}
        </button>
        {details && <><p><bdi>{title}</bdi> {action}。接手键鼠即可停止电脑操作。</p>
          {scoped && <DesktopScope activity={activity}/>}</>}
      </div>
      {stop}
    </div>;
  } else {
    const stopped = phase === 'stopped';
    content = <div className="ff-state">
      <Icon name={stopped ? 'check' : 'workbench'} size={20}/>
      <div>
          <strong><span>{stopped ? '操作已停止' : phase === 'stopping' ? '正在停止操作' : '正在操作'}</span>　<bdi>{targetName(activity)}</bdi></strong>
          <p>{reason || (phase === 'stopping' ? '正在等待设备回报，尚未确认交还。' :
            uncertain ? '操作结果尚未确定，请先检查当前窗口，避免重复操作。' :
            stopped ? '键鼠已交还给你，请先核对窗口内容，避免重复操作。' :
            listening ? '说「我来接手」或接手键鼠即可停止操作。' : '接手键鼠即可停止电脑操作。')}</p>
          {call?.active && <small>{muted ? '通话已静音' : listening ? '通话继续' : call.state?.label}</small>}
      </div>
      {terminal ? button('知道了', 'freefallDismiss') : null}
    </div>;
  }
  const card = <section className="pa-freefall" data-phase={phase} aria-label={viewing ? '屏幕感知' : 'Freefall 前台操作'} aria-live="polite">
    {content}{alert}
  </section>;
  const target = inline && pinned ? place.anchor : place.dock;
  const waiting = phase === 'confirm' && pinned;
  const audibleRequest = waiting && (!rechecked || place.outside) && !place.obscured && call?.active && voice && place.status;
  const ended = !call?.active && call?.state?.mode === 'ended' && !call.error;
  const shortAction = viewing ? '仅看一次局部画面' : input && count && count <= 20 ? action + '「' + input + '」' :
    input ? (action === '输入一行' ? '输入' : action) + ' ' + count + ' 字' : action;
  const lookup = place.obscured ? '回原句核对' : '回到原句核对';
  const marker = inline && pinned && (place.obscured || place.outside) && place.dock &&
    <div className={'ff-reminder' + (ended ? ' ff-ended' : '')} role="status">
      {waiting ? <>
        <div className="ff-reminder-heading">
          <Icon name="shield" size={16}/>
          <strong>{viewing ? '等待核对感知范围与模型去向' : place.obscured ? input && action === '输入一行' ? '等待核对，尚未输入' : '等待核对，尚未操作' : '有一条操作还在等你确认'}</strong>
          {place.obscured && !viewing && <small>{canRepeat ? task ? '本次任务 · 仅此窗口' : '本会话 · 仅此窗口' : '仅此窗口 · 最长两分钟'}</small>}
        </div>
        <div className="ff-reminder-content">
          <bdi>{app}　/　{title || '首个目标窗口'}</bdi>
          <span>{shortAction}</span>
        </div>
        <div className="ff-reminder-actions">
          <button type="button" className="pi-button ff-lookup" onClick={show}>{lookup}</button>
          {button(viewing ? '拒绝' : place.obscured ? '取消' : '取消请求', cancel)}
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
    {audibleRequest ? createPortal(<FreefallRequestRow perception={viewing} target={title || app} rechecked={rechecked} show={show}/>,
      audibleRequest) : marker && place.dock && createPortal(marker, place.dock)}
  </>;
}
