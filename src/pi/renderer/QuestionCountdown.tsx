import { useEffect, useState } from 'react';
import type { Action, Pending } from '../shared';
import './question-countdown.css';

export function QuestionCountdown({
  pending,
  sessionId,
  act,
}: {
  pending: Pending;
  sessionId: string;
  act: (action: Action) => Promise<unknown>;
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

  if (!pending.recommendedOption) return null;
  const seconds = deadline ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
  async function wait() {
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
      <div>
        模型推荐 <strong>{pending.recommendedOption}</strong>
      </div>
      {deadline ? (
        <div className="pi-question-policy-countdown">
          <span className="pi-question-countdown">
            {seconds > 0 ? `${seconds} 秒后采用推荐项继续` : '正在采用推荐项继续'}
          </span>
          <button className="pi-button" disabled={waiting} onClick={() => void wait()}>
            改为等待
          </button>
        </div>
      ) : (
        <span className="pi-question-policy-waiting">等待你的回答</span>
      )}
      {error && <span className="pi-danger">{error}</span>}
    </div>
  );
}
