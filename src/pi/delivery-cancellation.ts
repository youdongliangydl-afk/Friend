import type { PiCatalog } from './catalog';
import type { Assignment } from './manager';
import { safeReadTargetPath, type Message } from './shared';
import { effectDigest, effectSpec } from './tool-effect-contract';
import { toolAuthorityDigest } from './tool-effects';

type AssignmentRef = Pick<Assignment, 'id' | 'authority' | 'current' | 'sessionId' | 'delegationId' | 'runOutputPaths'>;

/** Only an explicit user rejection of the sole edit in this exact execution
 * explains a missing output. A worker's prose, a rejection code, and a
 * declined operation by themselves are not evidence of the user's choice. */
export function confirmedCancelledOverwrite(
  catalog: Pick<PiCatalog, 'db' | 'get' | 'internal'>,
  task: AssignmentRef,
  current: readonly Message[],
): string | undefined {
  const { id: taskId, sessionId: sid, current: runId, delegationId, runOutputPaths, authority } = task;
  if (!runId || !delegationId || runOutputPaths?.length !== 1) return;
  const path = runOutputPaths[0];
  if (!safeReadTargetPath(path) || current.some(m =>
    m.running || m.priorWorkspace || m.applied || m.projectChange || m.outcome === 'unknown')) return;
  const inputs = current.filter(m => m.role === 'user');
  const edits = current.filter(m => m.role === 'tool' && (m.tool === 'edit' || m.tool === 'write'));
  const edit = edits[0];
  if (inputs.length !== 1 || edits.length !== 1 || current.indexOf(inputs[0]) >= current.indexOf(edit) ||
      edit.tool !== 'edit' || !edit.callId || edit.file !== path || edit.outcome !== 'rejected' ||
      !edit.error || edit.applied !== false || !edit.beforeHash || !edit.afterHash || edit.beforeHash === edit.afterHash) return;

  try {
    const session = catalog.get(sid);
    if (session.taskId !== taskId || session.kind !== 'task' || session.archived || session.takeover) return;
    const commands = catalog.db.prepare(`SELECT c.id FROM commands c JOIN pi_input_receipts r
      ON r.sid=c.sid AND r.request_id=c.id
      WHERE c.sid=? AND c.state='consumed' AND r.entry_id=? LIMIT 2`).all(sid, inputs[0].id);
    const request = commands[0]?.id;
    if (commands.length !== 1 || typeof request !== 'string' || !request) return;
    // Match RunnerEffects.scope and the authority in force when the edit was proposed.
    const intent = effectDigest([sid, delegationId, taskId, runId,
      catalog.internal(request, sid) ? 'managed' : request, 'execution']);
    const grant = toolAuthorityDigest(session, { taskId, delegationId, runId, authority });
    const target = effectSpec('edit', edit.callId, { path }).target;
    const rejected = catalog.db.prepare(`SELECT 1 FROM pi_tool_effects e
      JOIN decisions d ON d.sid=e.sid AND d.id=e.approval AND d.tool=e.tool
      JOIN pi_tool_attempts a ON a.sid=e.sid AND a.intent=e.intent AND a.operation_id=e.operation_id AND a.call_id=e.origin
      WHERE e.sid=? AND e.intent=? AND e.authority=? AND e.origin=? AND e.target=? AND e.tool='edit'
        AND e.state='declined' AND d.actor='user' AND d.approved=0
        AND e.proof IS NULL AND e.after_version IS NULL AND e.integrated=0
        AND NOT EXISTS (SELECT 1 FROM pi_tool_effects other WHERE other.sid=e.sid
          AND other.intent=e.intent AND other.operation_id<>e.operation_id)`).get(sid, intent, grant, edit.callId, target);
    if (rejected) return path;
  } catch {
    // Missing history or a changed workspace cannot establish a cancellation.
  }
}
