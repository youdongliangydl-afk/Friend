import { useEffect, useState } from 'react';
import type { Action, Message, Pending } from '../shared';
import './question-countdown.css';

export function QuestionCountdown({
  pending,
  sessionId,
  act,
  onSettings,
}: {
  pending: Pending;
  sessionId: string;
  act: (action: Action) => Promise<unknown>;
  onSettings?: () => void;
}) {
  const deadline = pending.questionDeadline;
  const [now, setNow] = useState(Date.now);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!deadline) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [deadline]);

  if (pending.kind !== 'question' || pending.tool !== 'ask_user') return null;
  const seconds = deadline ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
  async function wait() {
    setError('');
    setWaiting(true);
    try {
      await act({ type: 'waitQuestion', id: sessionId, requestId: pending.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setWaiting(false);
    }
  }
  return (
    <div className="pi-question-policy" data-policy={pending.questionPolicy ?? 'ask'}>
      {deadline ? (
        <div className="pi-question-policy-countdown">
          <span className="pi-question-countdown">
            {seconds > 0 ? `还剩 ${seconds} 秒，届时系统将选 A` : '等待系统代选 A 的结果'}
            <strong> · {pending.recommendedOption}</strong>
          </span>
          <button type="button" className="pi-button" disabled={waiting} onClick={() => void wait()}>
            改为手动
          </button>
        </div>
      ) : (
        <div className="pi-question-policy-countdown">
          <span className="pi-question-policy-waiting">
            等待你的回答{pending.recommendedOption && <> · 推荐 <strong>{pending.recommendedOption}</strong></>}
          </span>
          {onSettings && pending.automaticAnswerAllowed && (
            <button type="button" className="pi-button" onClick={onSettings}>代答设置</button>
          )}
        </div>
      )}
      {error && <span className="pi-danger">{error}</span>}
    </div>
  );
}

export function AutomaticAnswer({ choice, onDraft }: {
  choice: NonNullable<Message['automaticChoice']>;
  onDraft?: (text: string) => void;
}) {
  return (
    <section className="pi-auto-answer" aria-label="系统代选记录">
      <strong>{choice.question}</strong>
      <div className="pi-question-policy-countdown">
        <span>等待结束，系统已代选 A · {choice.option}</span>
        {onDraft && <button type="button" className="pi-button" title="填入草稿，编辑后发送"
          onClick={() => onDraft(`关于「${choice.question}」，请把「${choice.option}」改为`)}>
          {/排序|顺序|怎么排|如何排|排列/.test(choice.question) ? '更改排序' : '更改选择'}
        </button>}
      </div>
    </section>
  );
}
