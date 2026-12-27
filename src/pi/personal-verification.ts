import { createHash } from 'node:crypto';
import { deliverySnapshot } from './delivery';
import { sourceText } from './delivery-view';
import type { PersonalDeliveryItem } from './personal-delivery';
import { safeReadTargetPath, type Message } from './shared';
import type { PersonalVerificationDocument } from './personal-objective-check-evidence';

export { verifyPersonalDelivery } from './personal-objective-check';
export { objectiveReviewSchema, type ObjectiveReview } from './personal-objective-check-schema';
export type { PersonalVerification, PersonalVerificationEvidence } from './personal-verification-contract';
export type { PersonalVerificationContext, PersonalVerificationDocument, PersonalVerificationTask } from './personal-objective-check-evidence';

/** Only call after checking the current session and its permissions. No filesystem
 * fallback or implicit reuse of older grants. Unreadable snapshots stay unreadable. */
export function verificationDocuments(
  item: PersonalDeliveryItem,
  messages: readonly Message[],
  previousRead?: { runId: string; grant: string },
): PersonalVerificationDocument[] {
  const docs: PersonalVerificationDocument[] = [];
  if (item.status === 'failed') return docs;
  const entries = new Map<string, Message | null>();
  for (const m of messages) entries.set(m.id, entries.has(m.id) ? null : m);
  const { taskId, runId } = item;
  let remaining = 8 * 1024 * 1024;
  function add(version: string, text: string | undefined) {
    if (text === undefined || text.length > remaining || text.includes('\0')) return;
    remaining -= text.length;
    docs.push({ taskId, runId, version, text });
  }
  for (const file of item.files) {
    if (!file.snapshotAvailable || file.sessionId !== item.sessionId || !file.version || !safeReadTargetPath(file.path)) continue;
    const m = entries.get(file.version);
    if (!m || !deliverySnapshot(file, [m]).snapshotAvailable || m.truncated || m.lengthTruncated || m.file !== file.path ||
        (m.hash && m.afterHash && m.hash !== m.afterHash) || (m.outcome && m.outcome !== 'ok') || typeof m.after !== 'string' || m.after.length > remaining ||
        createHash('sha256').update(m.after).digest('hex') !== (m.afterHash ?? m.hash)) continue;
    add(file.version, m.after);
  }
  for (const pin of item.inputSources ?? []) {
    if (!safeReadTargetPath(pin.path) || pin.identityHash ||
        (pin.previousRead && (previousRead?.runId !== pin.previousRead.runId || previousRead.grant !== pin.previousRead.grant))) continue;
    add(pin.version, sourceText(pin, entries));
  }
  return docs;
}
