import { useEffect, useId, useRef, useState } from 'react';
import './doro-voice.css';

type Props = {
  ownerId: string;
  disabled: boolean;
  onText: (text: string) => void;
  continuousBlocked?: boolean;
  onUtterance?: (text: string) => Promise<void>;
};

type Session = {
  token: string;
  ownerId: string;
  startedAt: number;
  stopping: boolean;
};

type ContinuousSession = {
  token: string;
  recordingToken: string;
  requestedRecordingToken?: string;
  ownerId: string;
  epoch: number;
  phase: 'listening' | 'sending';
  stopping: boolean;
  skipping: boolean;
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

export function DoroVoice({ ownerId, disabled, onText, onUtterance, continuousBlocked }: Props) {
  const [session, setSession] = useState<Session>();
  const [continuousSession, setContinuousSession] = useState<ContinuousSession>();
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const active = useRef<Session | undefined>(undefined);
  const continuousActive = useRef<ContinuousSession | undefined>(undefined);
  const continuousEpoch = useRef(0);
  const timeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clock = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const mic = useRef<HTMLButtonElement>(null);
  const continuousButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const continuousPanelId = useId();
  const latest = useRef({ ownerId, disabled, onText, onUtterance });
  latest.current = { ownerId, disabled, onText, onUtterance };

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
  }

  function notify(action: 'stop' | 'cancel', current: Session) {
    void window.friendPi
      .doroVoice({ ownerId: current.ownerId, action, token: current.token })
      .then(() => {})
      .catch((reason: unknown) => {
        if (action !== 'stop' || active.current?.token !== current.token) return;
        current.stopping = false;
        setSession({ ...current });
        setError('未能停止录音，请重试。' + (messageOf(reason) ? ' ' + messageOf(reason) : ''));
      });
  }

  function cancel() {
    const current = active.current;
    if (!current) return;
    // Invalidate before notifying so even an immediate callback cannot deliver stale text.
    close(current);
    setError('');
    notify('cancel', current);
    mic.current?.focus();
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

  function isContinuousCurrent(current: ContinuousSession) {
    return (
      continuousActive.current?.token === current.token &&
      continuousActive.current.epoch === current.epoch &&
      continuousEpoch.current === current.epoch
    );
  }

  function isContinuousSafe(current: ContinuousSession) {
    return (
      isContinuousCurrent(current) &&
      latest.current.ownerId === current.ownerId &&
      !latest.current.disabled &&
      !!latest.current.onUtterance &&
      !document.hidden &&
      document.hasFocus()
    );
  }

  function cancelContinuous(restoreFocus = true) {
    const current = continuousActive.current;
    if (!current) return;
    // Invalidate both token and epoch before cancellation can resolve the native promise.
    continuousEpoch.current += 1;
    continuousActive.current = undefined;
    setContinuousSession(undefined);
    setError('');
    void window.friendPi
      .doroVoice({ ownerId: current.ownerId, action: 'cancel', token: current.recordingToken })
      .then(() => {})
      .catch(() => {});
    if (restoreFocus) continuousButton.current?.focus();
  }

  function finishContinuous(current: ContinuousSession, message: string) {
    if (!isContinuousCurrent(current)) return;
    continuousEpoch.current += 1;
    continuousActive.current = undefined;
    setContinuousSession(undefined);
    setError(message);
  }

  function advanceContinuous(skip: boolean) {
    const current = continuousActive.current;
    if (!current || !isContinuousSafe(current)) return;
    if (current.phase === 'sending') return;
    if (current.skipping || current.stopping) return;
    if (skip) current.skipping = true;
    else current.stopping = true;
    current.requestedRecordingToken = current.recordingToken;
    const recordingToken = current.recordingToken;
    setContinuousSession({ ...current });
    setError('');
    void window.friendPi
      .doroVoice({ ownerId: current.ownerId, action: skip ? 'cancel' : 'stop', token: recordingToken })
      .then(() => {})
      .catch((reason: unknown) => {
        if (!isContinuousCurrent(current) || current.recordingToken !== recordingToken) return;
        if (current.phase !== 'listening') return;
        if (skip) current.skipping = false;
        else current.stopping = false;
        current.requestedRecordingToken = undefined;
        setContinuousSession({ ...current });
        setError(
          (skip ? '未能跳过本句，请重试。' : '未能结束本句，请重试。') +
            (messageOf(reason) ? ' ' + messageOf(reason) : ''),
        );
      });
  }

  async function runContinuous(current: ContinuousSession) {
    while (isContinuousCurrent(current)) {
      if (!isContinuousSafe(current)) {
        cancelContinuous(false);
        return;
      }
      current.phase = 'listening';
      current.stopping = false;
      current.skipping = false;
      current.requestedRecordingToken = undefined;
      current.recordingToken = crypto.randomUUID();
      const recordingToken = current.recordingToken;
      setContinuousSession({ ...current });
      try {
        const result = await window.friendPi.doroVoice({
          ownerId: current.ownerId,
          action: 'start',
          token: recordingToken,
          continuous: true,
        });
        if (!isContinuousCurrent(current) || current.recordingToken !== recordingToken) return;
        if (!isContinuousSafe(current)) {
          cancelContinuous(false);
          return;
        }
        // Skip wins when two actions resolve in either order, without a late delivery or restart.
        const requested = current.requestedRecordingToken === recordingToken;
        if (requested && current.skipping) continue;
        if (requested && current.stopping) current.stopping = false;
        const text =
          typeof result === 'string' ? result : typeof result?.text === 'string' ? result.text : '';
        if (!text.trim()) {
          if (requested) continue;
          finishContinuous(current, '未听清语音，连续语音已停止。');
          return;
        }
        const deliver = latest.current.onUtterance;
        if (!deliver) {
          cancelContinuous(false);
          return;
        }
        current.phase = 'sending';
        setContinuousSession({ ...current });
        await deliver(text);
        if (!isContinuousCurrent(current)) return;
        if (!isContinuousSafe(current)) {
          cancelContinuous(false);
          return;
        }
      } catch (reason: unknown) {
        if (!isContinuousCurrent(current) || latest.current.ownerId !== current.ownerId) return;
        if (current.recordingToken !== recordingToken) return;
        if (current.requestedRecordingToken === recordingToken && current.skipping) continue;
        finishContinuous(current, '连续语音已停止。' + (messageOf(reason) ? ' ' + messageOf(reason) : ''));
        return;
      }
    }
  }

  function startContinuous() {
    if (
      !onUtterance ||
      disabled ||
      continuousBlocked ||
      document.hidden ||
      !document.hasFocus() ||
      active.current ||
      continuousActive.current
    )
      return;
    const epoch = continuousEpoch.current + 1;
    continuousEpoch.current = epoch;
    const token = crypto.randomUUID();
    const current: ContinuousSession = {
      token,
      recordingToken: token,
      ownerId,
      epoch,
      phase: 'listening',
      stopping: false,
      skipping: false,
    };
    continuousActive.current = current;
    setContinuousSession(current);
    setError('');
    void runContinuous(current);
  }

  function start() {
    if (disabled || active.current || continuousActive.current) return;
    const current: Session = {
      token: crypto.randomUUID(),
      ownerId,
      startedAt: Date.now(),
      stopping: false,
    };
    active.current = current;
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
        mic.current?.focus();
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

  useEffect(() => {
    if (!session) return;
    const token = session.token;
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || active.current?.token !== token) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [session?.token]);

  useEffect(() => {
    if (!continuousSession) return;
    const token = continuousSession.token;
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || continuousActive.current?.token !== token) return;
      event.preventDefault();
      event.stopPropagation();
      cancelContinuous();
    }
    function blur() {
      if (continuousActive.current?.token === token) cancelContinuous(false);
    }
    function visibility() {
      if (document.hidden && continuousActive.current?.token === token) cancelContinuous(false);
    }
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [continuousSession?.token]);

  useEffect(() => {
    if ((disabled || active.current?.ownerId !== ownerId) && active.current) cancel();
  }, [ownerId, disabled]);

  useEffect(() => {
    if (
      continuousActive.current &&
      (disabled || continuousActive.current.ownerId !== ownerId || !onUtterance)
    ) {
      cancelContinuous(false);
    }
  }, [ownerId, disabled, !!onUtterance]);

  useEffect(
    () => () => {
      const current = continuousActive.current;
      if (!current) return;
      continuousEpoch.current += 1;
      continuousActive.current = undefined;
      void window.friendPi
        .doroVoice({ ownerId: current.ownerId, action: 'cancel', token: current.recordingToken })
        .then(() => {})
        .catch(() => {});
    },
    [],
  );

  useEffect(
    () => () => {
      const current = active.current;
      if (!current) return;
      active.current = undefined;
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
                onClick={cancel}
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
                : 'SenseVoice 本机识别，最长 5 分钟，到点自动结束。'}
          </p>
        </section>
      )}
      {continuousSession && (
        <section
          className="doro-voice-panel doro-voice-continuous-panel"
          id={continuousPanelId}
          aria-label="连续语音"
        >
          <div className="doro-voice-heading">
            <span
              className={
                'doro-voice-indicator' + (continuousSession.phase === 'sending' ? ' is-stopping' : '')
              }
              aria-hidden="true"
            />
            <span className="doro-voice-status" role="status" aria-live="polite">
              {continuousSession.phase === 'sending'
                ? '正在发送给当前助理'
                : continuousSession.skipping
                  ? '正在跳过本句'
                  : continuousSession.stopping
                    ? '正在结束本句'
                    : '连续录音中'}
            </span>
            <div className="doro-voice-actions">
              {continuousSession.phase === 'listening' && (
                <>
                  <button
                    type="button"
                    className="doro-voice-skip"
                    title="放弃当前一句，继续听下一句"
                    disabled={continuousSession.skipping || continuousSession.stopping}
                    onClick={() => advanceContinuous(true)}
                  >
                    跳过本句
                  </button>
                  <button
                    type="button"
                    className="doro-voice-skip"
                    title="立即结束当前一句并发送，然后继续听下一句"
                    disabled={continuousSession.stopping || continuousSession.skipping}
                    onClick={() => advanceContinuous(false)}
                  >
                    下一句
                  </button>
                </>
              )}
              <button
                type="button"
                className="doro-voice-stop"
                aria-label="停止连续语音"
                title="停止连续语音（Esc）"
                onClick={() => cancelContinuous()}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <rect x="2.5" y="2.5" width="7" height="7" rx="1.2" fill="currentColor" />
                </svg>
                停止
              </button>
            </div>
          </div>
          <p className="doro-voice-hint">
            每段转写自动发送给当前助理，不填入输入框。「下一句」立即结束并发送，「跳过本句」放弃当前一句。Esc
            或「停止」退出，不会自动重启。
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
      {onUtterance && (
        <button
          ref={continuousButton}
          type="button"
          className={'doro-voice-continuous' + (continuousSession ? ' is-active' : '')}
          aria-label={continuousSession ? '退出连续语音' : '连续语音'}
          title={
            continuousBlocked && !continuousSession
              ? '请先处理草稿或待确认操作'
              : disabled
                ? '当前无法使用连续语音'
                : continuousSession
                  ? '退出连续语音（Esc）'
                  : '连续语音 · 停顿后自动发送给当前助理'
          }
          aria-controls={continuousSession ? continuousPanelId : undefined}
          aria-pressed={!!continuousSession}
          disabled={!continuousSession && (disabled || !!session || continuousBlocked)}
          onClick={() => (continuousSession ? cancelContinuous() : startContinuous())}
        >
          {continuousSession ? '退出连续语音' : '连续语音'}
        </button>
      )}
      <button
        ref={mic}
        type="button"
        className={'doro-voice-mic' + (session ? ' is-recording' : '')}
        aria-label="开始语音输入"
        title={disabled ? '当前无法使用语音输入' : '语音输入 · SenseVoice 本机识别'}
        aria-controls={session ? panelId : undefined}
        disabled={disabled || !!session || !!continuousSession}
        onClick={() => {
          start();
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
      </button>
    </div>
  );
}
