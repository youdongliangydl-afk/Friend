import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { WorkspaceFiles } from '../tools/files';
import { ProjectTestRunner } from '../tools/project-test';
import { shellRisk } from '../tools/shell';
import { inspectProjectResolutions, retainedProjectChangeInTurn, type ProjectChangeReceipt } from '../tools/project-integration';
import { applyProjectCandidate, reviewProjectCandidate, type ProjectCandidateBinding } from '../tools/project-candidate';
import { active } from './catalog';
import { projectConflict, type ConflictEntry, type ConflictReference } from './project-conflict';
import type { PersonalExecution, WorkExecutionLink } from './personal-board-contract';
import type { PiHost } from './host';
import type { CandidateProgress, ProjectCandidateRequest } from './project-candidate-contract';
import { safeReadTargetPath, type Message, type Session } from './shared';

const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 256 && !/[/\\\x00-\x1f]/u.test(v);
function validName(value: unknown): value is string {
  return safeReadTargetPath(value) && value.length <= 1024 && !value.includes('\\') &&
    value.split('/').every(part => part && part !== '.');
}
function request(raw: unknown): ProjectCandidateRequest {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as ProjectCandidateRequest;
    const count = Object.keys(r).length;
    if (validId(r.sessionId) && validId(r.messageId)) {
      if (r.op === 'inspect') {
        if (count === 3) return r;
        throw Error('只能核对原执行记录。');
      }
      if (!validName(r.path)) throw Error('请选择项目中的文件。');
      if (r.op === 'review' && count === 4) return r;
      if (r.op === 'apply' && typeof r.revision === 'string' && /^[0-9a-f]{64}$/u.test(r.revision) &&
          ((r.action === 'merge' && count === 6) ||
           (r.action === 'save-copy' && count === 7 && validName(r.destination) &&
            dirname(r.destination) === dirname(r.path)))) return r;
    }
  }
  throw Error('请选择当前执行记录中的一个文件。');
}

function publicError(error: unknown): never {
  if (error instanceof Error && !('code' in error) && /^[\u4e00-\u9fff]/u.test(error.message) &&
      !error.message.includes('/') && error.message.length < 180) throw error;
  throw Error('暂时无法核对候选。请检查项目文件和原执行记录后重试。');
}

function latestTest(messages: Message[], source: Message, version: string, after: number): CandidateProgress['test'] {
  const last = messages.slice(messages.indexOf(source) + 1).findLast(m =>
    m.role === 'tool' && m.tool === 'run_tests' && !m.priorWorkspace);
  if (!last) return 'missing';
  if (last.running || last.error || last.outcome !== 'ok' || !last.projectTestVersion ||
      last.projectChange?.status !== 'unchanged' || last.projectChange.totalChanges !== 0 ||
      last.projectChange.changes.length !== 0 || last.projectChange.beforeVersion !== last.projectTestVersion ||
      last.projectChange.integratedVersion !== last.projectTestVersion) return 'unconfirmed';
  return last.projectTestVersion === version && last.at > after ? 'passed' : 'stale';
}

async function inspect(binding: ProjectCandidateBinding, messages: Message[], source: Message,
  authorized: (paths: string[]) => boolean): Promise<CandidateProgress> {
  const { execution, workspace, receipt, current } = binding;
  const snapshot = await inspectProjectResolutions(execution, workspace, receipt, current);
  const files: CandidateProgress['files'] = [];
  const uncertain = source.outcome === 'unknown';
  let incomplete = snapshot.incomplete || uncertain;
  let latest = source.at;
  for (const item of receipt.changes) {
    // Let the host process revocations and UI events between bounded comparisons.
    await setImmediate();
    const path = item.path;
    let state: CandidateProgress['files'][number]['state'] = 'unavailable';
    // For an uncertain outcome, keep the recovery trail but never offer a write preview.
    if (!uncertain) {
      if (receipt.status === 'integrated') {
        state = snapshot.matchesPublished(item) ? 'published' : 'changed';
      } else if (item.after === null) {
        state = snapshot.deletionState(item);
      } else if (item.after && validName(path)) {
        try { state = reviewProjectCandidate(binding, path).state; }
        catch { /* Non-text, missing, oversized or changed recovery data require manual review. */ }
      }
    }
    const resolutions = snapshot.resolutions.filter(row => row.sourcePath === path && authorized([path, row.path]));
    for (const row of resolutions) {
      if (!row.appliedAt) incomplete = true;
      else latest = Math.max(latest, row.appliedAt);
      // Adjacent edits can coalesce into one larger hunk when diffed a second
      // time. A confirmed merge matching the live file is still accounted for.
      if (state === 'conflict' && row.action === 'merge' && row.state === 'matches') state = 'published';
    }
    files.push({ path, state, resolutions });
  }
  let testManifest: string | undefined;
  if (authorized(['package.json'])) {
    try {
      const proposal = new ProjectTestRunner(new WorkspaceFiles(workspace, { canonicalRoot: true })).snapshot();
      if (!shellRisk(proposal.script)) testManifest = proposal.manifestHash;
    } catch { /* Missing or unsupported scripts cannot be offered for retesting. */ }
  }
  snapshot.assertCurrent();
  return { version: snapshot.version, integratedVersion: receipt.integratedVersion, kind: snapshot.kind, files, incomplete, testManifest,
    omitted: Math.max(0, receipt.totalChanges - files.length),
    test: incomplete ? 'unconfirmed' : latestTest(messages, source, snapshot.version, latest) };
}

function candidateReceipt(m: Message, inspect: boolean) {
  const receipt = m.projectChange;
  if (m.role !== 'tool' || m.running || m.priorWorkspace || (!inspect && m.outcome === 'unknown') ||
      !['run_shell','run_tests','read_job','stop_job'].includes(m.tool ?? '') ||
      !receipt?.recoveryRecord || (!['retained','conflict'].includes(receipt.status) &&
        !(inspect && receipt.status === 'integrated' && receipt.integratedVersion))) return;
  return receipt;
}

/** The renderer supplies references only. Each confirmation is single use and scoped to a live Work task. */
export class ProjectCandidateService {
  private readonly previews = new Map<string, { key: string; revision: string; merge: boolean }>();

  constructor(
    private readonly host: PiHost,
    private readonly authority: (session: Session, paths: readonly string[]) => string | undefined,
  ) {}

  private authorizedSession(sessionId: string, paths: readonly string[]) {
    const s = this.host.catalog.sessions.get(sessionId);
    if (!s || s.kind !== 'task' || !s.taskId || s.archived || s.takeover || s.temporary !== false ||
        s.parentId || s.workMode === 'plan' || s.readFiles || active(s) ||
        this.host.pending(s.id).length || this.host.catalog.queue(s.id).length) return;
    const grant = this.authority(s,paths);
    if (!grant) return;
    return { s, grant };
  }

  private pathsAuthorized(session: Session, receipt: ProjectChangeReceipt, grant: string) {
    return this.authority(session, receipt.changes.map(item => item.path)) === grant;
  }

  /** Host-only detail projection. No renderer-supplied message, path or recovery location. */
  forExecution(link: WorkExecutionLink,
    scope: (messages: Message[]) => { since: number; messages: Message[] } | undefined,
  ): NonNullable<PersonalExecution['candidates']> {
    const gate = validId(link.sessionId) && this.authorizedSession(link.sessionId, []);
    if (!gate || gate.s.taskId !== link.taskId) return [];
    const { s, grant } = gate;
    const messages = this.host.view(s.id).messages;
    if (!messages.some(m => m.projectChange?.recoveryRecord &&
        (m.projectChange.status === 'conflict' || m.projectChange.status === 'retained'))) return [];
    const current = scope(messages);
    if (!current || !Number.isSafeInteger(current.since) || current.since <= 0) return [];
    const ids = new Set<string>(), duplicates = new Set<string>();
    const included = new Set(current.messages);
    const seen = new Set<string>();
    for (const message of messages) {
      if (ids.has(message.id)) duplicates.add(message.id);
      ids.add(message.id);
      const record = message.projectChange?.recoveryRecord;
      if (record && !included.has(message)) seen.add(record);
    }
    const result: NonNullable<PersonalExecution['candidates']> = [];
    const execution = { recoveryRoot: join(realpathSync.native(this.host.root), 'project-recovery', s.id) };
    const recent = current.messages.filter(m => m.projectChange?.recoveryRecord).reverse().sort((a, b) => b.at - a.at);
    for (const m of recent) {
      const receipt = candidateReceipt(m, true);
      if (!ids.has(m.id) || !receipt?.recoveryRecord || seen.has(receipt.recoveryRecord) ||
          (receipt.status !== 'conflict' && receipt.status !== 'retained') ||
          !validId(m.id) || m.entryId !== m.id || !m.callId || duplicates.has(m.id) ||
          !Number.isSafeInteger(m.at) || m.at < current.since || m.outcome === 'unknown' ||
          !Array.isArray(receipt.changes) || !receipt.changes.every(item => validName(item?.path))) continue;
      seen.add(receipt.recoveryRecord);
      try {
        if (!this.pathsAuthorized(s, receipt, grant) || !retainedProjectChangeInTurn(execution, s.workspace, receipt, current.since, m.at))
          continue;
      } catch { continue; } // Missing, stale or inaccessible recovery data.
      result.push({ messageId: m.id, state: receipt.status, count: receipt.totalChanges, at: m.at });
      if (result.length === 8) break;
    }
    return result;
  }

  /** Bind only a confirmed, current-turn conflict. Re-read both the permission and
   * the consumed input before the decision, including inside the publication lock. */
  conflictsForExecution(link: WorkExecutionLink,
    scope: (messages: Message[]) => { since: number; messages: Message[] } | undefined,
    required?: readonly ConflictReference[],
  ): ConflictEntry[] {
    const entries: ConflictEntry[] = [];
    const references = this.forExecution(link, scope).filter(entry => entry.state === 'conflict');
    if (!references.length) return entries;
    const gate = this.authorizedSession(link.sessionId, []);
    if (!gate || gate.s.taskId !== link.taskId) return entries;
    const { s, grant } = gate;
    const messages = scope(this.host.view(s.id).messages)?.messages;
    if (!messages) return entries;
    const execution = { recoveryRoot: join(realpathSync.native(this.host.root), 'project-recovery', s.id) };
    const seen = new Set<string>();
    for (const m of [...messages].reverse()) {
      if (m.role !== 'tool') continue;
      if (m.applied && m.file) seen.add(m.file.normalize('NFC').toLowerCase());
      const receipt = m.projectChange;
      if (!Array.isArray(receipt?.changes)) continue;
      for (const item of receipt.changes) {
        if (!validName(item?.path)) continue;
        const key = item.path.normalize('NFC').toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const path = item.path, messageId = m.id, record = receipt.recoveryRecord;
        if (m.outcome !== 'conflict' || receipt.status !== 'conflict' || !record || !item.after ||
            !references.some(entry => entry.messageId === messageId) ||
            (required && !required.some(r => r.messageId === messageId && r.record === record && r.path === path))) continue;
        const authorized = (paths: string[]) => this.authorizedSession(s.id, paths)?.grant === grant;
        const current = () => {
          if (!authorized([path])) return false;
          const fresh = scope(this.host.view(s.id).messages)?.messages.filter(row => row.id === messageId);
          return fresh?.length === 1 && fresh[0].outcome === 'conflict' &&
            candidateReceipt(fresh[0], false)?.recoveryRecord === record;
        };
        try {
          const entry = projectConflict({ execution, receipt, workspace:s.workspace, current },
            { path, messageId, record }, s.id, grant, authorized, !!required);
          if (entry && (required || 'compare' in entry)) entries.push(entry);
        } catch {
          // A previously shown file may have been removed or become unreadable.
          // Without intact contents, never offer another comparison or a write.
          if (required && current()) entries.push({ref:{path, messageId, record}, unavailable:true});
        }
      }
    }
    return entries;
  }

  handle(raw: unknown) {
    const r = request(raw);
    const paths = r.op === 'inspect' ? [] : r.op === 'apply' && r.action === 'save-copy' ? [r.path,r.destination] : [r.path];
    const resolve = () => {
      const gate = this.authorizedSession(r.sessionId, paths);
      if (!gate) return;
      const { s, grant } = gate;
      const messages = this.host.view(s.id).messages;
      const matches = messages.filter(m => m.id === r.messageId);
      if (matches.length !== 1) return;
      const m = matches[0];
      const receipt = candidateReceipt(m, r.op === 'inspect');
      if (!receipt || (r.op !== 'inspect' && !receipt.changes.some(item => item.path === r.path && item.after))) return;
      if (r.op === 'inspect' && !this.pathsAuthorized(s, receipt, grant)) return;
      const key = JSON.stringify([s.id,s.taskId,s.workspace,s.updated,grant,m.id,m.outcome,receipt.recoveryRecord,paths[0]]);
      return { key, receipt, workspace: s.workspace, messages, source: m,
        authorized: (targets: string[]) => this.authority(s,targets) === grant };
    };
    const bound = resolve();
    if (!bound) throw Error('执行会话仍在处理、授权已变化或候选已失效，请回到当前项目核对。');
    const binding = {
      execution: { recoveryRoot: join(realpathSync.native(this.host.root),'project-recovery',r.sessionId) },
      workspace: bound.workspace, receipt: bound.receipt, current: () => resolve()?.key === bound.key,
    };
    try {
      if (r.op === 'inspect') return inspect(binding, bound.messages, bound.source, bound.authorized).catch(publicError);
      if (r.op === 'review') {
        const review = reviewProjectCandidate(binding,r.path,bound.authorized);
        const revision = randomBytes(32).toString('hex');
        if (review.state !== 'unchanged' && !review.disposition) {
          if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!);
          this.previews.set(revision,{ key: bound.key, revision: review.revision, merge: review.state === 'mergeable' });
        }
        return { ...review, revision };
      }
      const ticket = this.previews.get(r.revision);
      this.previews.delete(r.revision);
      if (!ticket || ticket.key !== bound.key || (r.action === 'merge' && !ticket.merge))
        throw Error('对照已失效，请重新核对文件。');
      const result = applyProjectCandidate(binding,{ ...r, revision: ticket.revision });
      this.host.changed(r.sessionId);
      return result;
    } catch (error) {
      publicError(error);
    }
  }
}
