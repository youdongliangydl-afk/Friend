import type { PersonalDeliveryReport } from '../personal-delivery';
import type { PersonalVerificationEvidence } from '../personal-verification-contract';
import { safeReadTargetPath } from '../shared';
import { reportFileEntry, resolveReceipt, type ReaderEntry, type Reports } from './delivery-reader';

/** Only a published item in the same report may supply the path. Labels and
 * the live project tree never participate in choosing a file or its version. */
export function evidenceEntry(report: PersonalDeliveryReport, pin: PersonalVerificationEvidence, reports: Reports): ReaderEntry | undefined {
  if (!pin.version || !pin.taskId || !pin.runId || !report.id || !report.verification?.evidence.includes(pin)) return;
  const { taskId, runId, page } = pin;
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) return;
  const entry: ReaderEntry = { reportId: report.id, taskId, runId, ...(page && { page }) };
  const card = resolveReceipt(entry, reports);
  const items = report.items.filter(i => i.taskId === taskId && i.runId === runId);
  if (!card || items.length !== 1) return;
  const item = items[0];
  if (item.sessionId !== card.task.sessionId || item.matterId !== card.task.matterId || item.status === 'failed') return;
  if (pin.kind === 'file') {
    const files = item.files.filter(f => f.version === pin.version && f.sessionId === item.sessionId);
    if (files.length !== 1) return;
    const exact = reportFileEntry(reports, card.task, files[0], report.id);
    if (exact?.runId === runId) return { ...exact, ...(page && { page }) };
  }
  if (pin.kind === 'input') {
    const sources = item.inputSources?.filter(s => s.version === pin.version);
    if (sources?.length === 1 && sources[0].entries.length && safeReadTargetPath(sources[0].path))
      return { ...entry, source: { path: sources[0].path, version: pin.version } };
  }
  if (pin.kind === 'body' && !page && item.body?.version === pin.version && item.body.text &&
      item.body.sessionId === item.sessionId && item.body.runId === runId)
    return { ...entry, bodyVersion: pin.version };
}

/** A disclosure can replace only an identical, readable body destination.
 * Same bytes in another task or another run are independent evidence. */
export function verificationLinks(report: PersonalDeliveryReport, reports: Reports, bodies: readonly ReaderEntry[]) {
  return (report.verification?.evidence ?? []).map(pin => ({ pin, entry: evidenceEntry(report, pin, reports) }))
    .filter(({ pin, entry }) => !(pin.kind === 'body' && pin.page === undefined && entry?.bodyVersion &&
      bodies.some(body => body.reportId === entry.reportId && body.taskId === entry.taskId &&
        body.runId === entry.runId && body.bodyVersion === entry.bodyVersion)));
}
