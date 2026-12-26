import { widgetReviewSummary, type WidgetReviewResult } from '../widget';
import './widget-review.css';

// Older cards confused a missing readout verdict with missing visual evidence.
// Clarify those host-generated notes without rewriting the original receipt.
function readoutNote(note: string) {
  switch (note) {
    case '已试运行，未取得有画面依据的模型复核结果。': return '未取得与试运行读数对应的有效复核结论。';
    case '没有取得可复核的画面文字，数值和图形尚未核对。': return '试运行未取得可复核的文字，无法核对读数。';
    case '桌面画面不可用，尚未核对实际运行结果。': return '未取得运行读数，无法核对交互效果。';
    case '未取得本轮问题，仅完成沙箱试运行。': return '未取得本轮问题，无法对照读数。';
    default: return note;
  }
}

export function WidgetReview({ review }: { review: WidgetReviewResult }) {
  return (
    <details className="pi-widget-review" data-widget-review={review.status}>
      <summary>
        {widgetReviewSummary(review)}
        {review.attempts > 1 && review.status === 'checked' && (
          <span className="pi-widget-review-repaired">已修正</span>
        )}
      </summary>
      <div className="pi-widget-review-details">
        <p>仅核对生成时抽样的卡片状态，未核对后续回复。</p>
        {review.findings.length > 0 && (
          <ul aria-label={review.model ? '读数复核记录' : '试运行记录'}>
            {review.findings.map((finding, index) => (
              <li key={index}>{review.model ? finding : readoutNote(finding)}</li>
            ))}
          </ul>
        )}
        {review.visual && (
          <div className="pi-widget-review-visual">
            <p className="pi-widget-review-visual-status">
              {review.visual.status === 'checked'
                ? '视觉模型已核对抽样画面'
                : review.visual.status === 'limited'
                  ? '画面仍有待确认项'
                  : '仅检查本机布局，未取得视觉模型结论'}
            </p>
            <p className="pi-widget-review-visual-scope">
              布局宽度 {review.visual.widths.map((width) => `${width} px`).join('、')}
              {review.visual.frames > 0 && ' · 已读回 ' + review.visual.frames + ' 张画面'}
            </p>
            {review.visual.findings.length > 0 && (
              <ul>
                {review.visual.findings.map((finding, index) => (
                  <li key={index}>{finding}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
