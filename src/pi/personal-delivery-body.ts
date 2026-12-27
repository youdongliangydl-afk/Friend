import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { textMetrics } from './delivery';
import type { Assignment } from './manager';
import type { PersonalDeliveryItem } from './personal-delivery';
import type { Message, Session } from './shared';

/** Frozen Work output, independent of the Personal reviewer's short explanation. */
export interface PersonalDeliveryBody {
  source: 'work-final';
  sessionId: string;
  runId: string;
  inputId: string;
  messageId: string;
  version: string;
  sha256: string;
  characters: number;
  lines: number;
  text: string;
}

type Candidate = PersonalDeliveryBody & { includeByDefault: boolean };
type Binding = Pick<PersonalDeliveryItem, 'taskId' | 'matterId' | 'sessionId' | 'runId' | 'files'>;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function snapshot(owner: string, delegation: string, binding: Binding, inputId: string, messageId: string,
  text: string): PersonalDeliveryBody {
  const { taskId, matterId, sessionId, runId, files } = binding;
  const sha256 = digest(text);
  const version = 'body-' + digest(JSON.stringify([
    owner, delegation, matterId, taskId, sessionId, runId, inputId, messageId, sha256,
    files.map(file => [file.sessionId, file.runId, file.path, file.version, file.at]),
  ]));
  return { source: 'work-final', sessionId, runId, inputId, messageId, version, sha256, ...textMetrics(text), text };
}

// An operation or an unknown tool may have its own deliverable. In that case the
// reviewer must explicitly select the final response as additional copyable text.
const observations = new Set([
  'read', 'read_batch', 'list', 'ls', 'grep', 'find', 'read_image', 'web_search', 'web_fetch', 'fetch_url',
  'academic_search', 'browser_read', 'browser_find', 'tool_search', 'list_skills', 'read_skill', 'load_skill',
  'ask_user', 'plan', 'update_plan', 'list_capabilities', 'inspect_capability',
]);

/** The Manager has already checked ownership, ordinary review status and project
 * access. Work's last persisted stop and its consumed input must belong to that run.
 * Never search backwards for a usable-looking answer after a failed or partial one. */
export function workBodyCandidate(db: DatabaseSync, owner: string, task: Assignment, messages: readonly Message[],
  current: readonly Message[], files: Binding['files']): Candidate | undefined {
  const runId = task.current;
  if (!runId || !task.personalDelivery || task.adopted || task.scheduledRun || task.pendingRejection ||
      (task.startEntry ? messages.filter(m => m.id === task.startEntry).length !== 1 : task.runs.length !== 1)) return;
  const run = task.runs.find(item => item.id === runId);
  if (!run || run.kind || run.sessionId !== task.sessionId || run.delegationId !== task.delegationId ||
      run.status !== 'review' || task.runs.filter(item => item.id === runId).length !== 1) return;
  const input = current.findLast(m => m.role === 'user');
  const answer = current.at(-1);
  if (!input?.id || input.entryId !== input.id || input.at < run.at || input.personalTurn ||
      (input.taskOrigin && input.taskOrigin !== 'assistant' && input.taskOrigin !== 'retry') ||
      !answer?.id || answer.entryId !== answer.id || answer.role !== 'assistant' || answer.at < input.at ||
      !answer.finalAnswer || answer.lengthTruncated || answer.truncated || answer.error || answer.emptyFailure ||
      answer.backgroundStart !== undefined || answer.personalDelivery || answer.localDeliveryReport ||
      !answer.text.trim() || answer.text.includes('\0') ||
      task.settledEvidence !== JSON.stringify([runId, 'idle', answer.id, false]) ||
      messages.filter(m => m.id === input.id).length !== 1 || messages.filter(m => m.id === answer.id).length !== 1 ||
      current.some(m => m.running || m.priorWorkspace || m.outcome === 'unknown' || m.projectChange?.status === 'unknown')) return;
  const consumed = db.prepare(`
    SELECT 1 FROM pi_input_receipts r
    JOIN commands c ON c.id=r.request_id AND c.sid=r.sid AND c.state='consumed'
    WHERE r.sid=? AND r.entry_id=? LIMIT 2
  `).all(task.sessionId, input.id);
  if (consumed.length !== 1) return;
  const includeByDefault = !files.length && !task.runOutputPaths?.length && !task.runEditTarget &&
    current.every(m => m.role !== 'tool' || (!m.applied && !m.afterHash && !m.projectChange?.changes.length &&
      (task.replyOnly || observations.has(m.tool ?? ''))));
  return {
    ...snapshot(owner, task.delegationId, {
      taskId: task.id, matterId: task.matterId, sessionId: task.sessionId, runId, files,
    }, input.id, answer.id, answer.text),
    includeByDefault,
  };
}

export function reviewedDeliveryBody(candidate: Candidate | undefined, version: unknown, verdict: 'done' | 'failed') {
  if (version !== undefined && (verdict !== 'done' || !candidate || version !== candidate.version))
    throw Error('交付正文版本无效。请重新用 task_inspect 核对本次完整正文，只有通过验收时才能选用该版本。');
  if (!candidate || verdict !== 'done' || (!candidate.includeByDefault && version === undefined)) return;
  const { includeByDefault: _, ...body } = candidate;
  return body;
}

/** Validate stored bytes against their original report, never today's Work history.
 * Project fresh known fields so extra data on an obsolete or damaged row cannot leak. */
export function storedDeliveryBody(owner: string, delegation: string, item: PersonalDeliveryItem) {
  const body = item.body;
  if (!body || item.delivery || (item.status ?? 'done') !== 'done' || body.source !== 'work-final' ||
      body.sessionId !== item.sessionId || body.runId !== item.runId ||
      typeof body.inputId !== 'string' || !body.inputId || typeof body.messageId !== 'string' || !body.messageId ||
      typeof body.text !== 'string' || !body.text.trim() || body.text.includes('\0')) return;
  const actual = snapshot(owner, delegation, item, body.inputId, body.messageId, body.text);
  if (body.version === actual.version && body.sha256 === actual.sha256 &&
      body.lines === actual.lines && body.characters === actual.characters) return actual;
}

/** Rework may advance the task. Check the retained run, without relabelling
 * the previous report as the latest one or asking the worker to regenerate it. */
export function retainedBodyRun(item: PersonalDeliveryItem, delegation: string, task?: Assignment, session?: Session) {
  if (!task || !session || session.kind !== 'task' || session.archived || session.takeover || session.isChild ||
      session.privateAssignmentHistory || task.takeover || session.taskId !== task.id || session.workspace !== task.workspace ||
      session.id !== item.sessionId || task.sessionId !== item.sessionId || task.id !== item.taskId ||
      task.matterId !== item.matterId) return false;
  const runs = task.runs.filter(run => run.id === item.runId);
  return runs.length === 1 && runs[0].sessionId === item.sessionId && runs[0].delegationId === delegation &&
    runs[0].status === 'done';
}
