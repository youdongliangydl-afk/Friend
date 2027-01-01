import { useEffect, useState } from 'react';
import type { WorkCall } from './useWorkCall';
import { Icon } from '../../renderer/Icons';
import { VoicePrompt } from './VoicePrompt';
import { WorkAdjustment } from './WorkAdjustment';
import './voice-work.css';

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
  queued,
  completedCheck,
  onCancel,
  disabled,
  onChat,
}: {
  model: WorkCall;
  context: 'checks' | 'chat' | 'panel';
  queued?: boolean;
  completedCheck?: boolean;
  onCancel?:()=>void;
  disabled?:boolean;
  onChat?: () => void;
}) {
  const { call, consent, review, signal, receipt, notice, session, action } = model;
  const scope = consent ?? call?.scope;
  const local = scope === 'locate',
    once = scope !== 'conversation';
  const checking = context !== 'chat';
  if (!checking && local) return null;
  if (!call && !consent && typeof notice==='object' && notice.kind==='expired') {
    return <section className="wf-expired" role="status">
      <Icon name="check" size={19}/>
      <strong>{completedCheck ? '本轮检查已结束' : '本轮任务已结束'} · 未收音</strong>
      <button type="button" onClick={model.dismiss} aria-label="关闭语音提示">×</button>
    </section>;
  }
  const message=typeof notice==='string' ? notice : undefined;
  const name =
    (session.temporary ? '临时工作区' : session.workspace.split('/').filter(Boolean).at(-1)) +
    ' / ' +
    session.title;
  const paused = signal?.mode === 'muted' || signal?.mode === 'reconnect';
  const status =
    receipt?.status === 'received' && (!call || receipt.callId === call.callId) ? '工作会话已收到' : undefined;
  if (!call && !consent && !notice && !status) return null;
  if (checking && !local && !call && !notice && !consent) return null;
  return (
    <div className="wf-speech" data-place={context} data-queued={queued || undefined} data-local={local || undefined} aria-label="当前会话语音">
      {consent ? (
        <VoicePrompt className="wf-consent" label={local?'只读定位':once?'口述一次调整':'持续通话'}
          cancel={()=>{model.ask();onCancel?.()}} start={()=>void model.start()} disabled={disabled}
          startLabel={once?'开始口述':'开始通话'} showCancelHint={false}>
          <header><strong>{local ? '只读定位' : once ? '口述一次调整' : '持续通话'}</strong>
            <span>{name}</span></header>
          <p>{local ? '本机检查 · 只读' : once ? '确认后发送' : '提问发给当前模型 · 切换会话将挂断'}</p>
        </VoicePrompt>
      ) : (
        call && (
          <>
            {review && !checking && <WorkAdjustment key={review.turnId} model={model} name={name} disabled={disabled}/>}
            {(!review || !once || checking) && <div className="wf-call">
              <b role="status">
                {signal?.mode === 'listening' && !review && <Level id={call.callId} />}
                {review
                  ? (paused || signal?.mode==='offline' ? signal.label : '正在核对，暂停接收新口述')
                  : local
                    ? '只读定位 · ' + (signal?.label ?? '准备中')
                    : (signal?.label ?? '正在连接')}
              </b>
              {!once && !queued && !review && <Clock key={call.callId} since={call.since} />}
              {!review && <span className="wf-target" title={name}>
                {name}
              </span>}
              {review && checking ? (
                <button onClick={onChat}>回到对话核对</button>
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
            </div>}
            {signal?.subtitle && (!review || paused || signal.mode === 'offline') && (
              <p className="wf-caption">
                {signal.mode === 'transcribing' && signal.subtitle !== '未发送' && '临时字幕 · '}
                {signal.subtitle}
              </p>
            )}
          </>
        )
      )}
      {(message || (!checking && status)) && (
        <div className="wf-feedback" role="status">
          {message ?? status}
          <button onClick={model.dismiss} aria-label="关闭语音提示">
            ×
          </button>
        </div>
      )}
    </div>
  );
}

type Issue = WorkCall['unconfirmed'][number];
function DeliveryCheck({model,issue,pending}: {model:WorkCall; issue:Issue; pending:()=>boolean}) {
  const [status,show]=useState<'checking'|'received'|'unknown'|'queued'>();
  const [empty,emptyList]=useState(false);
  const checking=status==='checking';
  return <section className="wf-delivery-check">
    <strong role="status">{status==='received'?'工作会话已收到':status==='queued'?'已排队，等待工作会话确认':
      checking?'核对中…':'接收状态未知'}</strong>
    {issue.excerpt && <p>「{issue.excerpt}」</p>}
    <footer>
      <button type="button" onClick={()=>emptyList(!pending())}>查看待处理消息</button>
      {status==='received' ? <button type="button" onClick={()=>model.dismissIssue(issue)}>关闭提示</button> :
        <button type="button" className="wf-primary" disabled={checking} onClick={async()=>{
          show('checking');
          show(await model.recheck(issue));
        }}>重新核对</button>}
    </footer>
    {empty && <p role="status">暂无待处理消息</p>}
  </section>;
}

// Keep an unresolved delivery bound to the original request even when a
// different utterance is being transcribed or the call has already ended.
export function WorkDeliveryWarnings({model,pending}: {model:WorkCall; pending:()=>boolean}) {
  if (!model.unconfirmed.length) return null;
  return <div className="wf-unconfirmed">
    {model.unconfirmed.map(issue=><DeliveryCheck key={issue.requestId} issue={issue} model={model} pending={pending}/>)}
  </div>;
}
