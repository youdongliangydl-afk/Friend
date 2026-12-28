import type { AssistantWorkExecution, AssistantWorkItem, AssistantWorkResultMap } from '../assistant-work-access';
import type { PersonalDecision } from '../personal-board-contract';
import type { Bridge, Snapshot } from '../shared';
import { handoffResult, type MainIndex } from './handoff-projection';
import { groupTasksByMatter } from './assistant-desk';
import { matterName, matterProgress, personalMatches, personalMatterGroups } from './personal-matter-view';

export type WorkIndex = AssistantWorkResultMap['list'];
export type WorkLocation = { itemId: string; taskId?: string; sessionId?: string };
export type WorkDestination = {
  ownerId: string;
  projectId: string;
  location?: WorkLocation;
};
export type WorkFile = AssistantWorkExecution['files'][number];

export const fileName = (path: string) => path.split(/[\\/]/).at(-1) || path;
const fold = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim();
const matches = (needle: string, ...parts: string[]) => parts.some((part) => fold(part).includes(needle));

/** Keep the old UI projection and the actual Work project completely separate. */
export function workIndexFor(ownerId: string, result: WorkIndex): WorkIndex {
  if (!ownerId || result.ownerId !== ownerId || !result.projectId) throw new Error('项目已变更');
  const ids = new Set<string>();
  const sessions = new Set<string>();
  for (const item of result.items) {
    if (!item.id || ids.has(item.id)) throw new Error('事项标识无效');
    ids.add(item.id);
    for (const e of item.executions) {
      if (!e.sessionId || !e.taskId || sessions.has(e.sessionId)) throw new Error('会话标识无效');
      sessions.add(e.sessionId);
    }
  }
  return { ...result, items: result.items.filter((item) => item.executions.length).sort((a,b) => b.updated - a.updated) };
}

/** No fallback to a different execution even if only one remains after a revocation. */
export function resolveWorkLocation(index: WorkIndex, target: WorkDestination) {
  const loc = target.location;
  if (!loc || index.ownerId !== target.ownerId || index.projectId !== target.projectId) return;
  const item = index.items.find((candidate) => candidate.id === loc.itemId);
  if (!item) return;
  if (!loc.sessionId && !loc.taskId) return { item, execution: undefined };
  const execution = item.executions.find((e) => e.sessionId === loc.sessionId && e.taskId === loc.taskId);
  return execution && { item, execution };
}

export function executionLocation(item: AssistantWorkItem, execution?: AssistantWorkExecution): WorkLocation {
  return execution
    ? { itemId: item.id, sessionId: execution.sessionId, taskId: execution.taskId }
    : { itemId: item.id };
}

export function workSearch(index: WorkIndex, term: string) {
  const needle = fold(term);
  const hits: { item: AssistantWorkItem; execution: AssistantWorkExecution; file?: string }[] = [];
  for (const item of index.items) {
    for (const execution of item.executions) {
      const file = needle ? execution.files.find((f) => matches(needle, fileName(f.path))) : undefined;
      if (file || matches(needle, execution.handoff?.project ?? '', item.title, execution.title, '个人助理', item.title + ' · ' + execution.title))
        hits.push({ item, execution, file: file && fileName(file.path) });
    }
  }
  return hits.sort((a, b) => b.execution.updated - a.execution.updated);
}

// No titles, user text, tokens, file names or paths in the recent store.
export function workRecentKey(index: WorkIndex) {
  return 'friend-pi-assistant-recent:' + JSON.stringify([index.ownerId, index.projectId]);
}

export function workRecents(index: WorkIndex, raw: string | null, selected?: WorkLocation) {
  const locations: WorkLocation[] = [];
  const append = (value: unknown) => {
    if (locations.length >= 5 || !value || typeof value !== 'object') return;
    const location = value as WorkLocation;
    if (!location.itemId || !location.taskId || !location.sessionId ||
        locations.some((entry) => location.sessionId === entry.sessionId)) return;
    const resolved = resolveWorkLocation(index, { ownerId: index.ownerId, projectId: index.projectId, location });
    if (resolved?.execution) locations.push(executionLocation(resolved.item, resolved.execution));
  };
  if (selected) append(selected);
  try {
    const saved: unknown = JSON.parse(raw || '[]');
    if (Array.isArray(saved)) for (const entry of saved.slice(0, 5)) append(entry);
  } catch { /* A damaged history never blocks access to the project. */ }
  return locations;
}

export function sameFile(file: WorkFile, other: Pick<WorkFile,'path' | 'version'>) {
  return file.path === other.path && file.version === other.version;
}

/** A new identity, permission or membership invalidates the visible index synchronously.
 * Exclude streaming message deltas, draft edits and unrelated ordinary sessions. */
export function workScopeKey(source: Snapshot | undefined): string {
  if (!source?.assistantId) return '';
  return JSON.stringify([
    source.assistantId,
    source.sessions.filter((s) => s.id === source.assistantId || s.taskId || s.managed ||
      s.privateAssignmentHistory || s.kind === 'task').map((s) => [
      s.id, s.kind, s.taskId, s.workspace, s.permission, s.managed, s.parentId, s.isChild, s.archived,
      s.temporary, s.delegationRoot, s.takeover, s.detachedAssignment, s.privateAssignmentHistory, s.projectDiagnosis,
    ]),
    source.tasks.map((t) => [t.id, t.sessionId, t.matterId, t.takeover, t.workspace, t.projectParticipation, t.handoff]),
    source.matters?.map((m) => [m.id, m.projects]),
    source.workExecutions?.map((link) => [link.sessionId, link.taskId, link.ownerId, link.token]),
  ]);
}


// Restrict the renderer data adapter itself to this read-only surface. In
// particular, no generic session, project or path-based API is available.
type Reader = Pick<Bridge, 'assistantWork'>;

export async function readWorkDetail(reader: Reader, index: WorkIndex, target: WorkDestination) {
  const match = resolveWorkLocation(index, target);
  if (!match) throw new Error('事项已变更');
  const detail = await reader.assistantWork({
    op: 'detail', ownerId: index.ownerId, itemId: match.item.id,
  });
  if (detail.item.id !== match.item.id) throw new Error('事项已变更');
  const executions = detail.executions.filter((entry) => match.item.executions.some((allowed) =>
    entry.sessionId === allowed.sessionId && entry.taskId === allowed.taskId));
  const current = executions.find((entry) => entry.sessionId === match.execution?.sessionId);
  if (!executions.length || (match.execution && !current) ||
      (detail.item.report && (executions.length !== detail.executions.length ||
        executions.length !== match.item.executions.length))) throw new Error('会话已变更');
  return { item: { ...detail.item, executions, executionCount: executions.length }, executions, current };
}

function checkExecution(index: WorkIndex, item: AssistantWorkItem, execution: AssistantWorkExecution) {
  const location = executionLocation(item, execution);
  if (!resolveWorkLocation(index, { ownerId: index.ownerId, projectId: index.projectId, location })?.execution)
    throw new Error('会话已变更');
}

export async function readWorkThread(
  reader: Reader, index: WorkIndex, item: AssistantWorkItem, execution: AssistantWorkExecution,
) {
  checkExecution(index, item, execution);
  const data = await reader.assistantWork({
    op: 'thread', ownerId: index.ownerId, itemId: item.id, sessionId: execution.sessionId,
  });
  if (data.sessionId !== execution.sessionId) throw new Error('会话已变更');
  return data;
}

export async function readWorkFile(
  reader: Reader, index: WorkIndex, item: AssistantWorkItem, execution: AssistantWorkExecution, file: WorkFile, page?: number,
) {
  checkExecution(index, item, execution);
  if (!execution.files.some((entry) => sameFile(entry, file) && entry.role === file.role))
    throw new Error('文件已更新');
  const data = await reader.assistantWork({
    op: 'savedFile', ownerId: index.ownerId, itemId: item.id, sessionId: execution.sessionId,
    path: file.path, version: file.version, ...(page !== undefined && { page }),
  });
  const isResultPdf = file.role !== 'source' && /\.pdf$/iu.test(file.path);
  if (data.sessionId !== execution.sessionId || !sameFile(file, data) || (isResultPdf && data.kind === 'text') || (data.pdf &&
      (data.pdf.page !== (page ?? 1) || !Number.isSafeInteger(data.pdf.pageCount) || data.pdf.pageCount < data.pdf.page ||
        !data.pdf.data.startsWith('data:image/png;base64,') || !isResultPdf)))
    throw new Error('文件已更新');
  return data;
}

export function personalSearchItems(snapshot: Snapshot, term: string, decisions: PersonalDecision[] = [],
  readableText?: MainIndex, titlesOnly = false) {
  const readOnly = new Set(snapshot.unavailableMatterIds);
  return personalMatterGroups(groupTasksByMatter(snapshot.tasks, snapshot.matters)).flatMap((group) => {
    const title = matterName(group);
    const asks = decisions.filter((d) => d.matterId && d.matterId === group.id && !d.updated);
    const progress = matterProgress(group, asks).label;
    const status = readOnly.has(group.id) ? progress + ' · 仅查看' : progress;
    const transferred = group.tasks.length === 1 && group.tasks[0].handoff ? group.tasks[0] : undefined;
    const last = transferred && handoffResult(transferred);
    const receipts = titlesOnly || !term.trim() || readOnly.has(group.id) ? [] :
      [...(readableText?.byMatter.get(group.id) ?? []), ...(last ? [last] : [])];
    const report = receipts.find(r => personalMatches(term, r.text));
    const labelMatched = titlesOnly ? personalMatches(term, title) : personalMatches(term, title, status);
    return labelMatched || report ? [{ id: group.key, title, status, ...(report && { report }) }] : [];
  });
}

// Each request has a lifetime independent of the visible item name. A new
// identity cancels both the success and failure paths of older IPC requests.
export function watchWorkRead<T>(read: () => Promise<T>, publish: (result: { value?: T; error?: true }) => void) {
  let current = true;
  void read().then(
    (value) => { if (current) publish({ value }); },
    () => { if (current) publish({ error: true }); },
  );
  return () => { current = false; };
}
