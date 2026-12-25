import type { WidgetReviewResult } from '../widget';
import './widget-review.css';

export function WidgetReview({ review }: { review: WidgetReviewResult }) {
  return (
    <details className="pi-widget-review" data-widget-review={review.status}>
      <summary>
        {review.status === 'checked' && review.visual?.status === 'layout'
          ? '已核对 ' + review.samples + ' 组读数 · 画面仅检查布局'
          : review.status === 'checked'
            ? `已核对 ${review.samples} 组状态`
            : review.samples
              ? '核验有限，已检查 ' + review.samples + ' 组状态'
              : '核验有限，未取得运行读数'}
        {review.attempts > 1 && review.status === 'checked' && (
          <span className="pi-widget-review-repaired">已修正</span>
        )}
      </summary>
      <div className="pi-widget-review-details">
        <p>{review.model ? '生成时的模型复核与试运行' : review.samples ? '仅沙箱检查' : '无法试运行'}</p>
        {review.findings.length > 0 && (
          <ul>
            {review.findings.map((finding, index) => (
              <li key={index}>{finding}</li>
            ))}
          </ul>
        )}
        {review.visual && (
          <div className="pi-widget-review-visual">
            <p className="pi-widget-review-visual-status">
              {review.visual.status === 'checked'
                ? '视觉模型核验通过'
                : review.visual.status === 'limited'
                  ? '画面仍有待确认项'
                  : '仅本机布局检查，未验证视觉语义'}
            </p>
            <p className="pi-widget-review-visual-scope">
              已检查
              {review.visual.widths.length
                ? review.visual.widths.map((width) => `${width} px`).join('、')
                : '未记录'}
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
