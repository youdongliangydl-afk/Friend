import type { Assignment } from './manager';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from './personal-delivery';

/** Keep the underlying verdict for Work. A cancellation can explain only
 * its own single-action receipt, never a mixed or unverified delivery. */
export function cancelledOperationText(report: PersonalDeliveryReport) {
  const only = report.items.length === 1 ? report.items[0] : undefined;
  if (only?.cancelledOperation === true && only.status === 'failed' && only.failureEvidence === 'review' &&
      !only.files.length && only.effects?.length === 0 && !only.delivery && !report.verification &&
      !report.unstarted?.length) return '已取消。';
}

function failureFact(item: PersonalDeliveryItem) {
  switch (item.failureEvidence) {
    case 'conflict': return '本轮发生写回冲突，未通过验收。请核对项目文件与保留的改动。';
    case 'missing': return '本轮缺少指定文件的交付记录，未通过验收。';
    case 'invalid': return '交付文件未通过本次版本核对。';
  }
  // Confirmed writes are facts even for older receipts without provenance.
  if (item.effects?.length) return '工作会话已改动文件，但本轮未通过验收。';
}

/** The reviewer may reject the run and still describe a draft as ready.
 * Keep the actual verdict and write receipts separate from the original note.
 * When nothing was written, retain the explanation of missing inputs inline. */
export function reviewPresentation(item: PersonalDeliveryItem, markdown = false) {
  if (item.status !== 'failed') return { summary: item.summary };
  if (item.failureEvidence === 'system') {
    // A provider payload can contain markup and can be truncated. Keep it as
    // plain text in the disclosure. Never infer a retry or a verdict from it.
    if (/^\s*(?:HTTP\s+)?[45]\d{2}\s*:\s*(?:\{|\[)/i.test(item.summary))
      return { summary: '服务请求失败，这一步未能完成。', note: item.summary };
    return { summary: item.summary };
  }
  const fact = failureFact(item);
  if (fact && (item.effects?.length || item.failureEvidence === 'conflict' || item.failureEvidence === 'invalid'))
    return { summary: fact, note: item.summary };
  const label = fact ? '原始说明' : '原始说明（验收未通过）';
  const source = markdown ? '    ' + item.summary.replace(/\r\n?|\n/g, '\n    ') : item.summary;
  return { summary: [fact, label, source].filter(Boolean).join(markdown ? '\n\n' : '\n') };
}

/** Only project the current bound verdict. The assignment, original tool
 * call and historical receipt all remain intact. */
export function taskResultSummary(task: Assignment) {
  const review = task.personalReview;
  if (!task.personalDelivery || task.status !== 'failed' || review?.status !== 'failed' ||
      review.taskId !== task.id || review.sessionId !== task.sessionId || review.runId !== task.current ||
      review.authority !== task.authority || review.delegationId !== task.delegationId ||
      review.matterId !== task.matterId || review.summary !== task.summary) return task.summary;
  return reviewPresentation(review).summary;
}
