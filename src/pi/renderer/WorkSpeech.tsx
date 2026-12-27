import { useEffect, useState } from 'react';
import type { WorkCall } from './useWorkCall';

function Clock({ since }: { since: number }) {
  const [elapsed, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick(Math.max(0, Math.floor((Date.now() - since) / 1000))), 1000);
    return () => clearInterval(id);
  }, [since]);
  return (
    <time>{[Math.floor(elapsed / 60), elapsed % 60].map((x) => String(x).padStart(2, '0')).join(':')}</time>
  );
}

// The meter stays local: audio levels should never rerender the transcript.
function Level({ id }: { id: string }) {
  const [level, set] = useState(0);
  useEffect(
    () =>
      window.friendPi.workVoiceEvent((event) => {
        if (event.type === 'level' && event.callId === id) set(Math.min(1, Math.max(0, event.level)));
      }),
    [id],
  );
  return (
    <span className="wf-level" aria-hidden>
      {[0.45, 0.8, 1, 0.63, 0.33].map((h, i) => (
        <i key={i} style={{ height: 3 + h * (5 + level * 12) }} />
      ))}
    </span>
  );
}

export function WorkSpeech({
  model,
  context,
  hasDraft,
  onChat,
}: {
  model: WorkCall;
  context: 'checks' | 'chat' | 'panel';
  hasDraft?: boolean;
  onChat?: () => void;
}) {
  const { call, consent, review, signal, receipt, notice, session, action } = model;
  const scope = consent ?? call?.scope;
  const local = scope === 'locate',
    once = scope !== 'conversation';
  const checking = context !== 'chat';
  if (!checking && local) return null;
  const name =
    (session.temporary ? '临时工作区' : session.workspace.split('/').filter(Boolean).at(-1)) +
    ' / ' +
    session.title;
  const paused = signal?.mode === 'muted' || signal?.mode === 'reconnect';
  const status =
    receipt?.status === 'received' && receipt.callId === call?.callId ? '当前会话已收到' : undefined;
  if (!call && !consent && !notice && !status) return null;
  if (checking && !local && !call && !notice && !consent) return null;
  return (
    <div className="wf-speech" data-place={context} data-local={local || undefined} aria-label="当前会话语音">
      {consent ? (
        <div className="wf-consent">
          <strong>{local ? '只读定位' : once ? '口述一次调整' : '在此会话通话'}</strong>
          <div className="wf-destination" title={session.workspace}>
            {name}
          </div>
          <p>
            {local
              ? '仅读取当前检查，说完停止收音。不发送给模型，不修改文件。'
              : once
                ? '说完即停止收音。核对并发送后才会调整任务，保留原草稿。'
                : '开始后持续收音，完整提问发给当前模型。调整要求先核对再发送，切换会话即挂断。'}
          </p>
          <div>
            <button onClick={() => model.ask()}>取消</button>
            <button className="wf-primary" autoFocus onClick={() => void model.start()}>
              {once ? '开始口述' : '开始通话'}
            </button>
          </div>
        </div>
      ) : (
        call && (
          <>
            <div className="wf-call">
              <b role="status">
                {signal?.mode === 'listening' && !review && <Level id={call.callId} />}
                {review
                  ? '核对调整'
                  : local
                    ? '只读定位 · ' + (signal?.label ?? '准备中')
                    : (signal?.label ?? '正在连接')}
              </b>
              {!once && <Clock key={call.callId} since={call.since} />}
              <span className="wf-target" title={name}>
                {name}
              </span>
              {review && checking ? (
                <button onClick={onChat}>回到对话核对</button>
              ) : review && !paused && signal?.mode !== 'offline' ? (
                <button disabled={model.posting} onClick={() => void model.resolve(false)}>
                  放弃口述
                </button>
              ) : once ? (
                <button
                  disabled={signal?.mode === 'ending' || signal?.mode === 'starting'}
                  onClick={() => void action('finish')}
                >
                  说完了
                </button>
              ) : (
                <>
                  {signal?.mode === 'speaking' && (
                    <button onClick={() => void action('interrupt')}>停播</button>
                  )}
                  <button
                    disabled={['starting', 'ending', 'offline'].includes(signal?.mode ?? 'starting')}
                    onClick={() => void action(paused ? 'resume' : 'mute')}
                  >
                    {paused ? '恢复' : '静音'}
                  </button>
                </>
              )}
              {(!once || !review) && (
                <button className="wf-leave" onClick={() => void action('close')}>
                  {once ? '取消' : '挂断'}
                </button>
              )}
            </div>
            {signal?.subtitle && (!review || paused || signal.mode === 'offline') && (
              <p className="wf-caption">
                {signal.mode === 'transcribing' && signal.subtitle !== '未发送' && '临时字幕 · '}
                {signal.subtitle}
              </p>
            )}
            {review && !checking && <p>确认后发送到当前会话{hasDraft ? '，原草稿和附件单独保留' : ''}。</p>}
            {local && !signal?.subtitle && <p>仅查看本次检查，说完停止收音。</p>}
          </>
        )
      )}
      {(notice || (!checking && status)) && (
        <div className="wf-feedback" role="status">
          {notice ?? status}
          <button onClick={model.dismiss} aria-label="关闭语音提示">
            ×
          </button>
        </div>
      )}
    </div>
  );
}

// Outside the live call strip: a previous uncertain delivery is never
// attributed to the local read-only action currently shown in the strip.
export function WorkDeliveryWarnings({ model }: { model: WorkCall }) {
  if (!model.unconfirmed.length) return null;
  return (
    <div className="wf-unconfirmed" role="status">
      {model.unconfirmed.map((issue) => (
        <details key={issue.requestId}>
          <summary>
            语音消息未确认送达 ·{' '}
            {issue.excerpt ? '「' + issue.excerpt + '」' : '请求 ' + issue.requestId.slice(-8)}
          </summary>
          <p>请核对对话和待处理消息，避免重复发送。</p>
          <code>{issue.requestId}</code>
          <button type="button" onClick={() => model.dismissIssue(issue)}>
            已核对
          </button>
        </details>
      ))}
    </div>
  );
}
