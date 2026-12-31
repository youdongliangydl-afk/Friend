import type { View } from './shared';

// Only bind a continuation to the latest, verifiable publication in this
// interrupted turn. Earlier projects, queued messages and uncertain effects
// have their own resolution paths and cannot be bypassed by a resume click.
export function verificationAnchor(view: View) {
  const { session } = view;
  if (session.kind !== 'chat' || session.status !== 'interrupted' || session.isChild || session.archived ||
      session.managed || session.taskId || session.takeover || session.quota || session.projectDiagnosis ||
      session.privateAssignmentHistory || session.detachedAssignment || session.delegationRoot ||
      (session.workMode && session.workMode !== 'normal') || view.queue.length || view.pending.length ||
      view.hidePersonalActivity || view.submission || view.unresolved?.length) return;
  for (let i = view.messages.length - 1; i >= 0; i--) {
    const row = view.messages[i];
    if (row.priorWorkspace || row.role === 'user' || row.backgroundStart !== undefined || row.finalAnswer) return;
    if (row.role !== 'tool') continue;
    if (row.tool === 'run_tests' && row.outcome === 'ok' && !row.error && !row.running) return;
    if (row.tool === 'run_shell' || row.tool === 'start_job') return;
    if (row.tool !== 'write' && row.tool !== 'edit') continue;
    if (row.applied && !row.running && !row.error && row.file && row.outcome === 'ok' && row.afterHash &&
        row.afterHash === row.hash && row.id) return row;
    return;
  }
}

/** The original turn's user message is the only valid target for preview. */
export function interruptedTurnStart(view: View) {
  const anchor = verificationAnchor(view);
  if (!anchor) return;
  for (let i = view.messages.indexOf(anchor) - 1; i >= 0; i--) {
    const message = view.messages[i];
    if (message.priorWorkspace || message.backgroundStart !== undefined || message.finalAnswer) return;
    if (message.role === 'user') return message.entryId ? message : undefined;
  }
}

// The host allocates this ID. Supplying the prefix can only narrow access.
// Test scripts have effects of their own and require separate confirmation.
export const verificationPrefix = 'work-recheck-';
export function verifyingWork(requestId?: string) {
  return !!requestId?.startsWith(verificationPrefix);
}

const allowed = new Set(['read', 'read_image', 'read_batch', 'list', 'grep', 'run_tests', 'update_plan', 'ask_user']);
export function verificationToolAllowed(requestId: string | undefined, name?: string) {
  return !verifyingWork(requestId) || (!!name && allowed.has(name));
}
