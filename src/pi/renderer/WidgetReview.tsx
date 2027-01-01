import type { WidgetReviewResult } from '../widget';
import './widget-review.css';

// Older cards confused a missing readout verdict with missing visual evidence.
// Clarify those host-generated notes without rewriting the original receipt.
function readoutNote(note: string) {
  switch (note) {
    case '已试运行，未取得有画面依据的模型复核结果。': return '未取得读数复核结论';
    case '没有取得可复核的画面文字，数值和图形尚未核对。': return '画面未取得可读文字';
    case '桌面画面不可用，尚未核对实际运行结果。': return '运行画面不可用';
    case '未取得本轮问题，仅完成沙箱试运行。': return '缺少本轮问题';
    default: return note;
  }
}

export function WidgetReview({ review }: { review: WidgetReviewResult }) {
  const readings = !review.model || !review.samples ? '读数未核实'
    : (review.readoutStatus ?? review.status) === 'checked' ? '读数抽查通过'
    : '读数待确认';
  const visual = review.visual?.status === 'checked' ? '画面抽查通过'
    : review.visual?.status === 'limited' ? '画面待确认'
    : review.visual?.status === 'layout' ? '画面仅检查布局'
    : '画面未核对';
  const visualFindings = review.visual?.findings ?? [];
  const status = <>
    {readings} · {visual}
    {review.attempts > 1 && review.status === 'checked' && (
      <span className="pi-widget-review-repaired">已修正</span>
    )}
  </>;
  if (!review.findings.length && !visualFindings.length) {
    return <div className="pi-widget-review" data-widget-review={review.status}>{status}</div>;
  }
  return (
    <details className="pi-widget-review" data-widget-review={review.status}>
      <summary>{status}</summary>
      <div className="pi-widget-review-details">
        {review.findings.length > 0 && (
          <ul aria-label={review.model ? '读数复核记录' : '试运行记录'}>
            {review.findings.map((finding, index) => (
              <li key={index}>{review.model ? finding : readoutNote(finding)}</li>
            ))}
          </ul>
        )}
        {visualFindings.length > 0 && (
          <ul aria-label="画面核对记录">
            {visualFindings.map((finding, index) => (
              <li key={index}>{finding}</li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}
