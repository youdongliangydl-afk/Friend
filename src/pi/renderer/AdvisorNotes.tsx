import type { AdvisorReview } from '../shared';
import './advisor-notes.css';

const modes = { demand: '按需咨询', steps: '按步数审阅', timer: '按时间审阅' };
const states = { running: '正在审阅', advice: '已提供建议', clear: '未发现问题', skipped: '已跳过' };

export function AdvisorNotes({ reviews }: { reviews?: AdvisorReview[] }) {
  const last = reviews?.at(-1);
  if (!reviews || !last) return null;
  const suggestions = reviews.filter((r) => r.status === 'advice').length;
  const label =
    reviews.length > 1 && last.status !== 'running'
      ? '审阅 ' +
        reviews.length +
        ' 次' +
        (suggestions ? ' · ' + suggestions + ' 次建议' : ' · ' + states[last.status])
      : states[last.status];
  return (
    <details className="pi-advisor-notes">
      <summary title={last.model}>
        {last.status === 'running' && <span className="pi-status-dot is-running" />}
        <span aria-live="polite">顾问 · {label}</span>
        <span>{last.model.startsWith('ep-') ? modes[last.mode] : last.model}</span>
      </summary>
      <div>
        {reviews.map((item, index) => (
          <div key={index}>
            <small>
              {modes[item.mode]} · {states[item.status]} ·{' '}
              {new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })}
            </small>
            {item.text && <p>{item.text}</p>}
          </div>
        ))}
      </div>
    </details>
  );
}
