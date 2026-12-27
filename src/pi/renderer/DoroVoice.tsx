import { useEffect, useEffectEvent, useId, useRef, useState, type RefObject } from 'react';
import './doro-voice.css';

type Props = {
  ownerId: string;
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

export function DoroVoice({ ownerId, disabled, onText, inputRef, onBusyChange }: Props) {
  const [session, setSession] = useState<Session>();
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const active = useRef<Session | undefined>(undefined);
  const heldSpace = useRef(false);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clock = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mic = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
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
    clearTimers();
    setSession(undefined);
    setElapsed(0);
    latest.current.onBusyChange(false);
  }

  function notify(action: 'stop' | 'cancel', current: Session) {
    void window.friendPi
      .doroVoice({ ownerId: current.ownerId, action, token: current.token })
      .then(() => {})
      .catch((reason: unknown) => {
        if (action !== 'stop' || active.current?.token !== current.token) return;
        if (current.source === 'shortcut') {
          close(current);
          notify('cancel', current);
          setError('未能正常结束录音，已请求取消。' + messageOf(reason));
          return;
        }
        current.stopping = false;
        setSession({ ...current });
        setError('未能停止录音，请重试。' + (messageOf(reason) ? ' ' + messageOf(reason) : ''));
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
    void window.friendPi.doroVoice({ ownerId: current.ownerId, action: 'start', token: current.token }).then(
      (result) => {
        if (active.current?.token !== current.token || latest.current.ownerId !== current.ownerId) return;
        const text = typeof result?.text === 'string' ? result.text : '';
        close(current);
        // Clear the token before giving control to the consumer, preventing duplicate delivery.
        if (text.trim()) latest.current.onText(text);
        if (current.source === 'button') mic.current?.focus();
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
    if (event.key === 'Escape' && active.current) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.target !== inputRef.current || event.code !== 'Space' || event.isComposing ||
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
    if (active.current?.source === 'shortcut' && !active.current.stopping) cancel(false);
  });
  useEffect(() => {
    const input = inputRef.current;
    const visibility = () => { if (document.hidden) cancelHold(); };
    window.addEventListener('keydown', shortcutDown, true);
    window.addEventListener('keyup', shortcutUp, true);
    window.addEventListener('blur', cancelHold);
    input?.addEventListener('blur', cancelHold);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('keydown', shortcutDown, true);
      window.removeEventListener('keyup', shortcutUp, true);
      window.removeEventListener('blur', cancelHold);
      input?.removeEventListener('blur', cancelHold);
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
      void window.friendPi
        .doroVoice({ ownerId: current.ownerId, action: 'cancel', token: current.token })
        .then(() => {})
        .catch(() => {});
    },
    [],
  );

  const endingSoon = !!session && !session.stopping && elapsed >= MAX_RECORDING_MS - ENDING_SOON_MS;
  const remainingSeconds = Math.max(0, Math.ceil((MAX_RECORDING_MS - elapsed) / 1000));

  return (
    <div className="doro-voice">
      {session && (
        <section className="doro-voice-panel" id={panelId} aria-label="语音输入">
          <div className="doro-voice-heading">
            <span
              className={'doro-voice-indicator' + (session.stopping ? ' is-stopping' : '')}
              aria-hidden="true"
            />
            <span className="doro-voice-status" role="status" aria-live="polite">
              {session.stopping ? '正在识别' : '录音中'}
            </span>
            <time
              className={'doro-voice-time' + (endingSoon ? ' is-ending-soon' : '')}
              aria-label={`录音时长 ${formatTime(elapsed)} / ${formatTime(MAX_RECORDING_MS)}`}
              title={endingSoon ? `还剩 ${remainingSeconds} 秒` : undefined}
            >
              {formatTime(elapsed)} / {formatTime(MAX_RECORDING_MS)}
            </time>
            <div className="doro-voice-actions">
              <button
                ref={cancelButton}
                type="button"
                className="doro-voice-cancel"
                aria-label="取消语音输入"
                title="取消语音输入（Esc）"
                onClick={() => cancel()}
              >
                取消
              </button>
              <button
                type="button"
                className="doro-voice-stop"
                aria-label="停止语音输入"
                title="停止并识别语音"
                disabled={session.stopping}
                onClick={stop}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <rect x="2.5" y="2.5" width="7" height="7" rx="1.2" fill="currentColor" />
                </svg>
                {session.stopping ? '识别中' : '停止'}
              </button>
            </div>
          </div>
          <p className="doro-voice-hint" role={endingSoon ? 'status' : undefined}>
            {session.stopping
              ? '录音已结束，正在使用 SenseVoice 本机识别，请稍候。'
              : endingSoon
                ? `还剩 ${remainingSeconds} 秒，到点自动结束并开始识别。`
                : session.source === 'shortcut'
                  ? '松开 ⌥ 空格结束录音，转写将追加到草稿。'
                  : 'SenseVoice 本机识别，最长 5 分钟，到点自动结束。'}
          </p>
        </section>
      )}
      {error && (
        <div className="doro-voice-error" role="alert">
          <span>{error}</span>
          <button type="button" aria-label="关闭语音输入错误" onClick={() => setError('')}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      )}
      <button
        ref={mic}
        type="button"
        className={'doro-voice-mic' + (session ? ' is-recording' : '')}
        aria-label="开始语音输入"
        aria-keyshortcuts="Alt+Space"
        title={disabled ? '当前无法使用语音输入' : '语音输入 · 在输入框按住 ⌥ 空格录音，松开转写'}
        aria-controls={session ? panelId : undefined}
        disabled={disabled || !!session}
        onClick={() => {
          start('button');
          requestAnimationFrame(() => (cancelButton.current || mic.current)?.focus());
        }}
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="8.25" y="2.75" width="7.5" height="12.5" rx="3.75" />
          <path d="M5.75 11.25v.5a6.25 6.25 0 0 0 12.5 0v-.5M12 18v3.25M8.75 21.25h6.5" />
        </svg>
        <span className="pv-dictate-label">听写</span>
      </button>
    </div>
  );
}
