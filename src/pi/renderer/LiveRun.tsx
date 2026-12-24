import { useEffect, useState } from 'react';
import { duration, planOf, stepStatus } from './progress';
import type { Message } from '../shared';
import './live-run.css';

export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const timer = setInterval(() => {
      if (!document.hidden) tick();
    }, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);
  if (!since || since > now) return null;
  return (
    <span className="pi-elapsed" aria-live="off" title="从本轮消息开始计时，含等待时间">
      已用 {duration(now - since)}
    </span>
  );
}

export function LivePlan({ messages }: { messages: Message[] }) {
  const plan = planOf(
    messages.findLast((m) => !m.running && !m.error && m.tool === 'update_plan' && m.planSteps?.length),
  );
  if (!plan.length) return null;
  const completed = plan.filter((step) => step.status === 'completed').length;
  const current = plan.find((step) => step.status === 'in_progress');
  return (
    <details className="pi-live-plan">
      <summary>
        <span>
          进度 {completed}/{plan.length}
        </span>
        <progress aria-label="本轮计划完成数" value={completed} max={plan.length} />
        {current && (
          <span className="pi-live-step" title={current.text}>
            {current.text}
          </span>
        )}
        <span aria-hidden="true">›</span>
      </summary>
      <ol>
        {plan.map((step, index) => (
          <li key={step.id + index} data-status={step.status}>
            <span title={stepStatus[step.status][1]}>{stepStatus[step.status][0]}</span>
            {step.text}
          </li>
        ))}
      </ol>
    </details>
  );
}
