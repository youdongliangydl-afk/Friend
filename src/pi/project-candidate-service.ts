import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { applyProjectCandidate, reviewProjectCandidate } from '../tools/project-candidate';
import { active } from './catalog';
import type { PiHost } from './host';
import type { ProjectCandidateRequest } from './project-candidate-contract';
import { safeReadTargetPath, type Session } from './shared';

function validName(value: unknown): value is string {
  return safeReadTargetPath(value) && value.length <= 1024 && !value.includes('\\') &&
    value.split('/').every(part => part && part !== '.');
}
function request(raw: unknown): ProjectCandidateRequest {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as ProjectCandidateRequest;
    const id = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 256 && !/[/\\\x00-\x1f]/u.test(v);
    const count = Object.keys(r).length;
    if (id(r.sessionId) && id(r.messageId) && validName(r.path)) {
      if (r.op === 'review' && count === 4) return r;
      if (r.op === 'apply' && typeof r.revision === 'string' && /^[0-9a-f]{64}$/u.test(r.revision) &&
          ((r.action === 'merge' && count === 6) ||
           (r.action === 'save-copy' && count === 7 && validName(r.destination) &&
            dirname(r.destination) === dirname(r.path)))) return r;
    }
  }
  throw Error('请选择当前执行记录中的一个文件。');
}

/** The renderer supplies references only. Each confirmation is single use and scoped to a live Work task. */
export class ProjectCandidateService {
  private readonly previews = new Map<string, { key: string; revision: string; merge: boolean }>();

  constructor(
    private readonly host: PiHost,
    private readonly authority: (session: Session, paths: readonly string[]) => string | undefined,
  ) {}

  handle(raw: unknown) {
    const r = request(raw);
    const paths = r.op === 'apply' && r.action === 'save-copy' ? [r.path,r.destination] : [r.path];
    const resolve = () => {
      const s = this.host.catalog.sessions.get(r.sessionId);
      if (!s || s.kind !== 'task' || !s.taskId || s.archived || s.takeover || s.temporary !== false ||
          s.parentId || s.workMode === 'plan' || s.readFiles || active(s) ||
          this.host.pending(s.id).length || this.host.catalog.queue(s.id).length) return;
      const grant = this.authority(s,paths);
      if (!grant) return;
      const matches = this.host.view(s.id).messages.filter(m => m.id === r.messageId);
      const m = matches[0];
      const receipt = m?.projectChange;
      if (matches.length !== 1 || m.role !== 'tool' || m.running || m.priorWorkspace ||
          !['run_shell','run_tests','read_job','stop_job'].includes(m.tool ?? '') ||
          !receipt?.recoveryRecord || !['retained','conflict'].includes(receipt.status) ||
          !receipt.changes.some(item => item.path === r.path && item.after)) return;
      const key = JSON.stringify([s.id,s.taskId,s.workspace,s.updated,grant,m.id,receipt.recoveryRecord,r.path]);
      return { key, receipt, workspace: s.workspace };
    };
    const bound = resolve();
    if (!bound) throw Error('执行会话仍在处理、授权已变化或候选已失效，请回到当前项目核对。');
    const binding = {
      execution: { recoveryRoot: join(realpathSync.native(this.host.root),'project-recovery',r.sessionId) },
      workspace: bound.workspace, receipt: bound.receipt, current: () => resolve()?.key === bound.key,
    };
    try {
      if (r.op === 'review') {
        const review = reviewProjectCandidate(binding,r.path);
        const revision = randomBytes(32).toString('hex');
        if (review.state !== 'unchanged') {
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
      // Never expose raw platform errors or private filesystem locations through IPC.
      if (error instanceof Error && !('code' in error) && /^[\u4e00-\u9fff]/u.test(error.message) &&
          !error.message.includes('/') && error.message.length < 180) throw error;
      throw Error('暂时无法核对候选。请检查项目文件和原执行记录后重试。');
    }
  }
}
