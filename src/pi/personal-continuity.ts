import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { WorkspaceFiles } from '../tools/files';
import { projectCertificate, projectDirectoryCurrent, type ProjectCertificate } from './project-target';
import { captureBaseline, compareSources, describeSource, parseFollowup, type Capture, type Followup, type Observation } from './personal-continuity-comparison';
import type { PersonalComparison, PersonalContinuityRequest, PersonalContinuityView } from './personal-continuity-contract';
import { exactFields, PersonalRevisions, validId, validateContext, type ContinuityContext, type ContinuityImpact } from './personal-continuity-revision';

export { continuityWriteAllowed } from './personal-continuity-revision';
export { continuityChangeSchema, continuityFollowupSchema } from './personal-continuity-schema';
export type { ContinuityTask, ContinuityImpact, ContinuityContext } from './personal-continuity-revision';
export type { PersonalContinuityView, PersonalContinuityRequest } from './personal-continuity-contract';

type Binding = { workspace: string; authority: number | string; project?: string };
type ProjectResolver = (ownerId: string, matterId: string, taskId: string) => Binding | undefined;
type Status = PersonalContinuityView['status'];
interface Plan extends ContinuityContext {
  id: string;
  token: string;
  project: string;
  directory: ProjectCertificate;
  authority: Binding['authority'];
  input: Followup;
  status: Status;
  baseline?: (Observation | null)[];
  observations?: (Observation | null)[];
  comparisons?: PersonalComparison[];
  summary?: string;
  approvedAt?: number;
  checkedAt?: number;
}

function projectView(plan: Plan): PersonalContinuityView {
  const {id,token,matterId,project,status,comparisons,summary,input} = plan;
  return {id,token,matterId,project,status,comparisons:comparisons ?? [],summary,
    title:input.title,at:input.at,expiresAt:input.expiresAt,sources:input.sources.map(describeSource)};
}

const revoked = '原项目、资料范围或授权已变化，已停止跟进。';
const expired = '已过约定时间，未继续跟进。';
const interrupted = '核对中断，未自动重试。';
const stale = '跟进计划或权限已变化，请刷新后再确认。';

/** The only effect of a confirmed plan is a bounded local table read. A plan
 * never creates a Work session, runs text from a cell, or grants a tool. */
export class PersonalContinuity extends PersonalRevisions {
  constructor(db: DatabaseSync, private readonly resolveProject: ProjectResolver, private readonly now = Date.now,
              private readonly suspended: (owner: string, matter: string) => boolean = () => false) {
    super(db);
    db.exec(`CREATE TABLE IF NOT EXISTS pi_personal_followups (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, request TEXT NOT NULL, token TEXT NOT NULL,
      status TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(owner,request));
      CREATE INDEX IF NOT EXISTS pi_personal_followup_status ON pi_personal_followups(owner,status)`);
  }

  /** In the same transaction as the change. A later scope restoration cannot
   * revive an earlier permission, even if no tick ran between the two. */
  protected onRevision(ctx: ContinuityContext, impact: ContinuityImpact) {
    const obsolete = new Set([...impact.affected,...impact.excluded]);
    if (!obsolete.size) return;
    for (const plan of this.plans(ctx.ownerId,true)) {
      if (plan.matterId === ctx.matterId && obsolete.has(plan.input.taskId))
        this.transition(plan,'blocked','原要求或范围已变化。继续跟进前需要重新确认。');
    }
  }

  private accessible(plan: Plan) {
    try {
      const {ownerId,matterId,input,directory} = plan;
      const binding = this.resolveProject(ownerId,matterId,input.taskId);
      return !!binding && binding.authority === plan.authority && binding.workspace === directory.path &&
        !this.impact(ownerId,matterId)?.excluded.includes(input.taskId) && projectDirectoryCurrent(directory);
    } catch {
      return false;
    }
  }

  private plans(ownerId: string, pending = false): Plan[] {
    const where = pending ? " AND status IN ('scheduled','proposed')" : '';
    return this.db.prepare('SELECT data FROM pi_personal_followups WHERE owner=?' + where + ' ORDER BY rowid DESC')
      .all(ownerId).map(row => JSON.parse(String(row.data)) as Plan);
  }

  views(ownerId: string): PersonalContinuityView[] {
    return this.plans(ownerId).filter(plan => this.accessible(plan)).map(projectView);
  }

  propose(ctx: ContinuityContext, raw: unknown): PersonalContinuityView {
    validateContext(ctx);
    const input = parseFollowup(raw);
    const {ownerId,matterId,requestId} = ctx;
    if (this.suspended(ownerId, matterId)) throw Error('该事项已暂停或取消。');
    return this.atomic(() => {
      const found = this.db.prepare('SELECT data FROM pi_personal_followups WHERE owner=? AND request=?').get(ownerId,requestId);
      if (found) {
        const prior = JSON.parse(String(found.data)) as Plan;
        if (prior.matterId !== matterId || JSON.stringify(prior.input) !== JSON.stringify(input) || !this.accessible(prior))
          throw Error(stale);
        return projectView(prior);
      }
      if (input.at <= this.now()) throw Error('请为单次检查指定未来时间。');
      const binding = this.resolveProject(ownerId,matterId,input.taskId);
      if (!binding || !(Number.isSafeInteger(binding.authority) ||
          (typeof binding.authority === 'string' && binding.authority.trim()))) throw Error(revoked);
      const directory = projectCertificate(binding.workspace);
      if (!directory) throw Error(revoked);
      const project = basename(binding.project?.trim() || binding.workspace);
      if (!project) throw Error('请明确要跟进的项目。');
      const plan: Plan = {ownerId,matterId,requestId,id:randomUUID(),token:randomUUID(),status:'proposed',
        project,directory,authority:binding.authority,input};
      if (!this.accessible(plan)) throw Error(revoked);
      this.db.prepare('INSERT INTO pi_personal_followups(id,owner,request,token,status,data) VALUES (?,?,?,?,?,?)')
        .run(plan.id,ownerId,requestId,plan.token,plan.status,JSON.stringify(plan));
      return projectView(plan);
    });
  }

  // Compare-and-swap rotates the browser token. A crash after a claim leaves
  // a visible interruption, never an implicit permission to read a second time.
  private transition(plan: Plan, status: Status, summary?: string): Plan | undefined {
    const next = {...plan,status,summary,token:randomUUID()};
    const saved = this.db.prepare('UPDATE pi_personal_followups SET token=?,status=?,data=? WHERE id=? AND owner=? AND token=?')
      .run(next.token,status,JSON.stringify(next),plan.id,plan.ownerId,plan.token);
    return saved.changes === 1 ? next : undefined;
  }

  private fresh(plan: Plan, confirming: boolean) {
    const now = this.now();
    return !this.suspended(plan.ownerId, plan.matterId) &&
      (confirming ? now < plan.input.at : now >= plan.input.at && now < plan.input.expiresAt) &&
      this.accessible(plan) && !!this.db.prepare('SELECT 1 FROM pi_personal_followups WHERE id=? AND owner=? AND token=?')
        .get(plan.id,plan.ownerId,plan.token);
  }

  /** A fresh per-operation cache also keeps multiple measures on a single
   * file version. The old and current observations never share cached bytes. */
  private capture(plan: Plan, confirming: boolean): Capture {
    const files = new WorkspaceFiles(plan.directory.path,{canonicalRoot:true});
    const cache = new Map<string,ReturnType<Capture>>();
    const allowed = new Set(plan.input.sources.map(source => confirming ? source.previousPath : source.path));
    return path => {
      if (!allowed.has(path) || !this.fresh(plan,confirming)) throw Error(revoked);
      if (!cache.has(path)) {
        try {
          const file = files.readVersionedSnapshot(path,800_000);
          if (file.path.normalize('NFC') !== path.normalize('NFC')) throw Error(stale);
          const content = new TextDecoder('utf-8',{fatal:true}).decode(file.bytes);
          const identity = createHash('sha256').update(file.identity).digest('hex');
          cache.set(path,{hash:file.hash,identity,content});
        } catch {
          // Absent, unsafe, oversized and undecodable sources stay unavailable.
          // In particular no sibling filename or previous period is substituted.
          cache.set(path,undefined);
        }
      }
      return cache.get(path);
    };
  }

  /** Called only from the main process after it validates the active owner. */
  act(input: PersonalContinuityRequest): void {
    if (!exactFields(input,['op','ownerId','id','token']) || ![input.ownerId,input.id,input.token].every(validId) ||
        !['confirm','dismiss','revoke'].includes(input.op)) throw Error(stale);
    const row = this.db.prepare('SELECT data FROM pi_personal_followups WHERE owner=? AND id=? AND token=?')
      .get(input.ownerId,input.id,input.token);
    if (!row) throw Error(stale);
    const plan = JSON.parse(String(row.data)) as Plan;
    if (plan.status !== (input.op === 'revoke' ? 'scheduled' : 'proposed')) throw Error(stale);
    if (input.op === 'confirm' && this.suspended(plan.ownerId,plan.matterId)) throw Error('该事项已暂停或取消。');
    if (this.invalidate(plan)) throw Error(stale);
    if (input.op !== 'confirm') {
      const cancel = input.op === 'revoke';
      if (!this.transition(plan,cancel ? 'revoked' : 'dismissed',cancel ? '已撤销，后续不会再读取资料。' : '未授权，不会执行。'))
        throw Error(stale);
      return;
    }
    const claim = this.transition(plan,'blocked',interrupted);
    if (!claim) throw Error(stale);
    claim.approvedAt = this.now();
    claim.baseline = captureBaseline(claim.input,this.capture(claim,true));
    if (!this.fresh(claim,true) || !this.transition(claim,'scheduled')) throw Error(stale);
  }

  private invalidate(plan: Plan) {
    const cutoff = plan.status === 'proposed' ? plan.input.at : plan.input.expiresAt;
    if (this.now() >= cutoff) return this.transition(plan,'expired',expired);
    if (!this.accessible(plan)) return this.transition(plan,'blocked',revoked);
  }

  /** Hook for permission, project, owner and source changes. Never starts a check. */
  refresh(ownerId: string) {
    for (const plan of this.plans(ownerId,true)) this.invalidate(plan);
  }

  cancelMatter(ownerId: string, matterId: string) {
    for (const plan of this.plans(ownerId,true))
      if (plan.matterId === matterId) this.transition(plan,'revoked','事项已取消，保留已有核对结果。');
  }

  /** The Manager's existing tick is the only trigger. No catch-up after expiry
   * and no schedule can run before the owner confirms the precise scope. */
  tick(ownerId: string): PersonalContinuityView[] {
    const changes: PersonalContinuityView[] = [];
    for (const plan of this.plans(ownerId,true)) {
      const invalid = this.invalidate(plan);
      if (invalid) {
        if (this.accessible(invalid)) changes.push(projectView(invalid));
        continue;
      }
      if (plan.status !== 'scheduled' || this.suspended(ownerId, plan.matterId) ||
          this.now() < plan.input.at || !plan.baseline || plan.approvedAt === undefined) continue;
      const claim = this.transition(plan,'blocked',interrupted);
      if (!claim) continue;
      try {
        const result = compareSources(claim.input,plan.baseline,this.capture(claim,false));
        if (!this.fresh(claim,false)) continue;
        const checked = {...claim,...result,checkedAt:this.now()};
        const gaps = result.comparisons.filter(item => ['missing','incomparable','unchanged'].includes(item.status)).length;
        const additions = result.comparisons.filter(item => item.status === 'new').length;
        const comparable = result.comparisons.length - additions - gaps;
        const summary = result.comparisons.length === 1 ? result.comparisons[0].detail :
          [comparable && comparable + ' 项可按同口径比较', additions && additions + ' 项新增样本已单列',
            gaps && gaps + ' 项缺少可比依据，未推算变化'].filter(Boolean).join('，') + '。';
        const done = this.transition(checked,'completed',summary);
        if (done) changes.push(projectView(done));
      } catch {
        // A revoked/expired check or interrupted claim cannot publish partial observations.
        if (this.accessible(claim)) changes.push(projectView(claim));
      }
    }
    return changes;
  }

  clear(ownerId: string) {
    this.atomic(() => {
      this.db.prepare('DELETE FROM pi_personal_followups WHERE owner=?').run(ownerId);
      this.db.prepare('DELETE FROM pi_personal_revisions WHERE owner=?').run(ownerId);
    });
  }
}
