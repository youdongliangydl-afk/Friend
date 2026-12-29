import { useEffect, useEffectEvent, useId, useRef, useState, type RefObject } from 'react';
import './doro-voice.css';

type Props = {
  ownerId: string;
  inline?: boolean;
  onCall?: () => void;
  invoke?: (request: import('../doro-mac-types').VoiceAction) => Promise<{ text?: string }>;
  disabled: boolean;
  onText: (text: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onBusyChange: (busy: boolean) => void;
};

type Session = {
  token: string;
  ownerId: string;
  source: 'button' | 'shortcut';
  startedAt: number;
  stopping: boolean;
};

const MAX_RECORDING_MS = 300_000;
const ENDING_SOON_MS = 10_000;

function formatTime(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function messageOf(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error: (?:Error invoking remote method '[^']+': Error: )?/, '').trim();
}

export function DoroVoice({ ownerId, disabled, onText, inputRef, onBusyChange, inline, onCall, invoke }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const record: NonNullable<Props['invoke']> = invoke ?? (request => window.friendPi.doroVoice(request));
  const [session, setSession] = useState<Session>();
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const active = useRef<Session | undefined>(undefined);
  const heldSpace = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clock = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mic = useRef<HTMLButtonElement>(null);
  const press = useRef<number | string | null>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!active.current && !root.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', outside, true);
    return () => window.removeEventListener('pointerdown', outside, true);
  }, [open]);
  const panelId = useId();
  const latest = useRef({ ownerId, onText, onBusyChange });
  latest.current = { ownerId, onText, onBusyChange };

  function clearTimers() {
    clearTimeout(timeout.current);
    clearInterval(clock.current);
    timeout.current = undefined;
    clock.current = undefined;
  }

  function close(current: Session) {
    if (active.current?.token !== current.token) return;
    active.current = undefined;
    press.current = null;
    clearTimers();
    setSession(undefined);
    setElapsed(0);
    latest.current.onBusyChange(false);
  }

  function notify(action: 'stop' | 'cancel', current: Session) {
    void record({ ownerId: current.ownerId, action, token: current.token })
      .then(() => {})
      .catch((reason: unknown) => {
        if (action !== 'stop' || active.current?.token !== current.token) return;
        close(current);
        notify('cancel', current);
        setError('未能正常结束录音，已请求取消。' + messageOf(reason));
      });
  }

  function cancel(restoreFocus = true) {
    const current = active.current;
    if (!current) return;
    // Invalidate before notifying so even an immediate callback cannot deliver stale text.
    close(current);
    setError('');
    notify('cancel', current);
    if (restoreFocus) (current.source === 'shortcut' ? inputRef.current : mic.current)?.focus();
  }

  function stop() {
    const current = active.current;
    if (!current || current.stopping) return;
    // stop is only a notification; the original start promise supplies the transcript.
    clearTimers();
    current.stopping = true;
    setSession({ ...current });
    setError('');
    notify('stop', current);
  }

  function start(source: Session['source']) {
    if (disabled || active.current) return;
    const current: Session = {
      token: crypto.randomUUID(),
      ownerId,
      source,
      startedAt: Date.now(),
      stopping: false,
    };
    active.current = current;
    onBusyChange(true);
    setSession(current);
    setElapsed(0);
    setError('');
    // Keep this exact promise: it resolves after stop with the recognition result.
    void record({ ownerId: current.ownerId, action: 'start', token: current.token }).then(
      (result) => {
        if (active.current?.token !== current.token || latest.current.ownerId !== current.ownerId) return;
        const text = typeof result?.text === 'string' ? result.text : '';
        close(current);
        // Clear the token before giving control to the consumer, preventing duplicate delivery.
        if (text.trim()) {
          latest.current.onText(text);
          setOpen(false);
        }
      },
      (reason: unknown) => {
        if (active.current?.token !== current.token || latest.current.ownerId !== current.ownerId) return;
        close(current);
        setError(messageOf(reason) || '语音输入未完成，请重试。');
      },
    );
    timeout.current = setTimeout(() => {
      if (active.current?.token !== current.token) return;
      setElapsed(MAX_RECORDING_MS);
      stop();
    }, MAX_RECORDING_MS);
    clock.current = setInterval(() => {
      if (active.current?.token !== current.token) return;
      setElapsed(Math.min(MAX_RECORDING_MS, Date.now() - current.startedAt));
    }, 250);
  }

  const shortcutDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === 'Escape' && (active.current || open)) {
      event.preventDefault();
      event.stopPropagation();
      if (active.current) cancel();
      else { setOpen(false); mic.current?.focus(); }
      return;
    }
    if (inline || event.target !== inputRef.current || event.code !== 'Space' || event.isComposing ||
        event.keyCode === 229 || event.defaultPrevented || disabled || document.hidden) return;
    if (event.repeat && heldSpace.current) {
      event.preventDefault();
      return;
    }
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.getModifierState('AltGraph')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !heldSpace.current) {
      heldSpace.current = true;
      start('shortcut');
    }
  });
  const shortcutUp = useEffectEvent((event: KeyboardEvent) => {
    if (!heldSpace.current || (event.code !== 'Space' && event.key !== 'Alt')) return;
    if (event.code === 'Space') heldSpace.current = false;
    event.preventDefault();
    if (active.current?.source === 'shortcut') stop();
  });
  const cancelHold = useEffectEvent(() => {
    heldSpace.current = false;
    if (active.current && !active.current.stopping) cancel(false);
  });
  useEffect(() => {
    const input = inputRef.current;
    const visibility = () => { if (document.hidden) cancelHold(); };
    window.addEventListener('keydown', shortcutDown, true);
    window.addEventListener('keyup', shortcutUp, true);
    window.addEventListener('blur', cancelHold);
    const inputBlur = () => { if (active.current?.source === 'shortcut') cancelHold(); };
    input?.addEventListener('blur', inputBlur);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('keydown', shortcutDown, true);
      window.removeEventListener('keyup', shortcutUp, true);
      window.removeEventListener('blur', cancelHold);
      input?.removeEventListener('blur', inputBlur);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [inputRef]);

  useEffect(() => {
    if ((disabled || active.current?.ownerId !== ownerId) && active.current) cancel(false);
  }, [ownerId, disabled]);

  useEffect(
    () => () => {
      const current = active.current;
      if (!current) return;
      active.current = undefined;
      latest.current.onBusyChange(false);
      clearTimers();
      void record({ ownerId: current.ownerId, action: 'cancel', token: current.token })
        .then(() => {})
        .catch(() => {});
    },
    [],
  );

  const endingSoon = !!session && !session.stopping && elapsed >= MAX_RECORDING_MS - ENDING_SOON_MS;
  const remainingSeconds = Math.max(0, Math.ceil((MAX_RECORDING_MS - elapsed) / 1000));

  function release(key: number | string) {
    if (press.current !== key) return;
    press.current = null;
    stop();
  }
  const panel = inline || open || !!session || !!error;
  return <div ref={root} className={'doro-voice' + (inline ? ' is-inline' : '')}>
    {!inline && <button ref={mic} type="button" className="doro-voice-mic" aria-label="语音输入或持续通话"
      title="语音输入或持续通话" aria-controls={panel ? panelId : undefined} aria-expanded={panel}
      disabled={disabled || !!session} onClick={() => { setError(''); setOpen(!panel); }}>
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M4 9v6M8 5v14M12 2v20M16 6v12M20 8v8"/>
      </svg>
    </button>}
    {panel && <section className="doro-voice-panel" id={panelId} aria-label="语音输入">
      <div className="doro-voice-heading">
        <button type="button" className={'doro-voice-hold' + (session ? ' is-recording' : '')}
          aria-label="按住听写" disabled={disabled} aria-pressed={!!session && !session.stopping}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary || active.current) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            press.current = event.pointerId;
            start('button');
          }}
          onPointerUp={event => release(event.pointerId)}
          onLostPointerCapture={event => { if (press.current === event.pointerId) cancel(false); }}
          onPointerCancel={() => cancel(false)}
          onKeyDown={event => {
            if (!['Enter', ' '].includes(event.key) || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !active.current) { press.current = event.key; start('button'); }
          }}
          onKeyUp={event => release(event.key)}
          onBlur={() => { if (typeof press.current === 'string') cancel(false); }}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
            <rect x="8" y="2" width="8" height="13" rx="4"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3"/>
          </svg>
          <span>{!session ? '按住听写' : session.stopping ? '正在转写…' : '松开转写'}</span>
        </button>
        {session ? <>
          <time className={'doro-voice-time' + (endingSoon ? ' is-ending-soon' : '')}>{formatTime(elapsed)}</time>
          <button type="button" aria-label="取消语音输入" onClick={() => cancel()}>取消</button>
        </> : onCall && <button type="button" className="doro-voice-call" disabled={disabled}
          onClick={() => {setOpen(false); onCall();}}>持续通话…</button>}
      </div>
      <p className="doro-voice-hint" role="status">{endingSoon ? '还剩 ' + remainingSeconds + ' 秒，到点自动结束。'
        : session?.stopping ? '已停止录音，正在本机识别。'
        : '松开后先核对转写，确认后手动发送。'}</p>
      {error && <div role="alert" className="doro-voice-issue">{error}
        <button type="button" onClick={() => setError('')}>知道了</button></div>}
    </section>}
  </div>;
}
