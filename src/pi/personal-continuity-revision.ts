import type { DatabaseSync } from 'node:sqlite';
import { planRevision, type DeliveryChange } from './delivery-change';
import type { PersonalRevisionView } from './personal-continuity-contract';
import { safeReadTargetPath } from './shared';

export interface ContinuityContext {
  ownerId: string;
  matterId: string;
  requestId: string;
}

export interface ContinuityTask {
  taskId: string;
  runId?: string;
  /** Dependencies from the actual handoff, never replaced by a tool argument. */
  dependsOn?: readonly string[];
  paths?: readonly string[];
  /** Host-only receipts. Never accept these fields from the change tool. */
  workspace?: string;
  inputs?: readonly { path: string; sha256: string }[];
  outputs?: readonly { path: string; sha256: string }[];
}

export interface ContinuityImpact {
  revision: number;
  affected: string[];
  retained: string[];
  excluded: string[];
  priority: string[];
  protectedPaths: string[];
  duplicate: boolean;
}

export function exactFields(input: unknown, allowed: string[]): input is Record<string,unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => allowed.includes(key)) &&
    (Object.getPrototypeOf(input) === Object.prototype || Object.getPrototypeOf(input) === null);
}

export function validId(input: unknown): input is string {
  return typeof input === 'string' && !!input && input.length <= 256 && !/[\s\p{Cc}\p{Cf}]/u.test(input);
}

export function validateContext(ctx: ContinuityContext) {
  if (!ctx || ![ctx.ownerId, ctx.matterId, ctx.requestId].every(validId))
    throw Error('请先核对本轮请求与事项的来源。');
}

interface Gate {
  revision: number;
  runId?: string;
  retired: string[];
}

interface Revision {
  order: number;
  signature: string;
  impact: ContinuityImpact;
  members: { taskId: string; dependsOn: string[]; gate?: Gate }[];
}

function checkedIds(raw: unknown, available: Set<string>, empty = false): string[] {
  if (!Array.isArray(raw) || (!raw.length && !empty) || raw.length > 64 ||
      new Set(raw).size !== raw.length || !Array.from(raw).every(id => validId(id) && available.has(id)))
    throw Error('请使用本事项中确切且不重复的任务。');
  return raw;
}

function parseChange(raw: unknown, available: Set<string>) {
  if (!exactFields(raw, ['kind','taskIds','dependencies','instruction']) ||
      (raw.instruction !== undefined && (typeof raw.instruction !== 'string' || !raw.instruction.trim() || raw.instruction.length > 1600)) ||
      (raw.kind !== 'priority' && raw.kind !== 'scope' && raw.kind !== 'rework'))
    throw Error('请区分优先处理、本版保留范围和局部返工。');
  const change: DeliveryChange = { kind: raw.kind, items: checkedIds(raw.taskIds, available) };
  const dependencies = new Map<string,string[]>();
  if (raw.dependencies !== undefined) {
    if (!Array.isArray(raw.dependencies) || raw.dependencies.length > 64) throw Error('依赖关系无效。');
    for (const edge of raw.dependencies) {
      if (!exactFields(edge, ['taskId','dependsOn']) || !validId(edge.taskId) ||
          !available.has(edge.taskId) || dependencies.has(edge.taskId))
        throw Error('请核对本轮任务之间的依赖。');
      dependencies.set(edge.taskId, checkedIds(edge.dependsOn, available));
    }
  }
  const signature = JSON.stringify([change, [...dependencies], raw.instruction]);
  return { change, dependencies, signature };
}

// Exact accepted output and consumed input. Matching names alone, same hashes
// in other projects, and a newer file at an old path are not provenance.
function evidenceKey(workspace: string | undefined, file: { path: string; sha256: string }) {
  if (!workspace || !safeReadTargetPath(file.path) || !/^[a-f0-9]{64}$/u.test(file.sha256)) return;
  return JSON.stringify([workspace,file.path.replace(/^\.\//u,'').normalize('NFC'),file.sha256]);
}

function consumedOutputs(tasks: readonly ContinuityTask[]) {
  const producers = new Map<string,Set<string>>();
  for (const task of tasks) for (const file of task.outputs ?? []) {
    const key = evidenceKey(task.workspace,file);
    if (!key) continue;
    const ids = producers.get(key) ?? new Set<string>();
    ids.add(task.taskId);
    producers.set(key,ids);
  }
  return (task: ContinuityTask) => (task.inputs ?? []).flatMap(file => {
    const key = evidenceKey(task.workspace,file);
    const ids = key && producers.get(key);
    if (!ids || ids.has(task.taskId)) return [];
    if (ids.size > 1) throw Error('同版文件有多个来源，请先核对关联的成果。');
    return [...ids];
  });
}

// Expand changes downstream only. Reusing a checked source must not start it again.
function revisePlan(previous: Revision | undefined, tasks: readonly ContinuityTask[],
  parsed: ReturnType<typeof parseChange>, order: number): Revision {
  const { change, dependencies, signature } = parsed;
  const prior = new Map(previous?.members.map(member => [member.taskId, member]));
  const all = tasks.map(task => task.taskId);
  const original = new Set(all);
  if ([...prior.keys()].some(id => !original.has(id))) throw Error('已有任务的归属或权限已变化，请先核对。');
  const excluded = new Set(previous?.impact.excluded);
  const active = all.filter(id => !excluded.has(id));
  const plan = planRevision(all, active, change);
  const revision = (previous?.impact.revision ?? 0) + 1;
  const updated = new Set(change.kind === 'rework' ? change.items : []);
  const protectedPaths = new Set(previous?.impact.protectedPaths);
  const consumed = consumedOutputs(tasks);
  const members = tasks.map(task => {
    const id = task.taskId;
    for (const path of [...(task.paths ?? []), ...(task.outputs ?? []).map(file => file.path)]) {
      if (!safeReadTargetPath(path) || path.includes('\\')) throw Error('请先核对原有文件的项目位置。');
      protectedPaths.add(path.normalize('NFC'));
    }
    if (plan.excluded.includes(id) !== excluded.has(id)) updated.add(id);
    const dependsOn = [...new Set([...consumed(task),...(prior.get(id)?.dependsOn ?? []),
      ...checkedIds(task.dependsOn ?? [], original, true), ...(dependencies.get(id) ?? [])])];
    return { taskId: id, dependsOn, gate: prior.get(id)?.gate };
  });
  const graph = new Map(members.map(m => [m.taskId, m.dependsOn]));
  const path = new Set<string>(), visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    if (path.has(id)) throw Error('任务依赖形成循环，请先核实交付关系。');
    path.add(id);
    for (const source of graph.get(id)!) {
      visit(source);
      if (updated.has(source)) updated.add(id);
    }
    path.delete(id);
    visited.add(id);
  }
  for (const id of all) visit(id);
  for (const [i, member] of members.entries()) {
    if (!updated.has(member.taskId)) continue;
    const retired = new Set(member.gate?.retired);
    if (member.gate?.runId) retired.add(member.gate.runId);
    const run = tasks[i].runId;
    if (run) retired.add(run);
    member.gate = { revision, retired: [...retired] };
  }
  const priority = change.kind === 'priority' ? plan.priority :
    (previous?.impact.priority ?? []).filter(id => plan.required.includes(id));
  const impact = {
    revision, priority, excluded: plan.excluded, duplicate: false, protectedPaths: [...protectedPaths],
    affected: plan.required.filter(id => updated.has(id)), retained: plan.required.filter(id => !updated.has(id)),
  };
  return { order, signature, impact, members };
}

/** One immutable request per revision. A run binding can only be attached once
 * to the latest compatible gate. Repairs compare the last binding first. */
export abstract class PersonalRevisions {
  protected abstract onRevision(ctx: ContinuityContext, impact: ContinuityImpact): void;

  constructor(protected readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_personal_revisions (
      owner TEXT NOT NULL, matter TEXT NOT NULL, request TEXT NOT NULL, revision INTEGER NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(owner,matter,revision), UNIQUE(owner,request))`);
  }

  protected atomic<T>(action: () => T): T {
    this.db.exec('SAVEPOINT personal_continuity');
    try {
      const result = action();
      this.db.exec('RELEASE personal_continuity');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK TO personal_continuity; RELEASE personal_continuity');
      throw error;
    }
  }

  private latest(ownerId: string, matterId: string): Revision | undefined {
    const found = this.db.prepare('SELECT data FROM pi_personal_revisions WHERE owner=? AND matter=? ORDER BY revision DESC LIMIT 1')
      .get(ownerId,matterId);
    return found ? JSON.parse(String(found.data)) as Revision : undefined;
  }

  revise(ctx: ContinuityContext & { order: number }, raw: unknown, tasks: readonly ContinuityTask[]): ContinuityImpact {
    validateContext(ctx);
    if (!Number.isSafeInteger(ctx.order) || ctx.order < 0 || !tasks.length || tasks.length > 64 ||
        tasks.some(t => !validId(t.taskId) || (t.runId !== undefined && !validId(t.runId))))
      throw Error('本轮要求或任务来源不完整。');
    const available = new Set(tasks.map(task => task.taskId));
    if (available.size !== tasks.length) throw Error('任务身份重复。');
    const parsed = parseChange(raw, available);
    return this.atomic(() => {
      const {ownerId, matterId, requestId, order} = ctx;
      const prior = this.db.prepare('SELECT matter,data FROM pi_personal_revisions WHERE owner=? AND request=?').get(ownerId,requestId);
      if (prior) {
        const event = JSON.parse(String(prior.data)) as Revision;
        if (prior.matter !== matterId || event.signature !== parsed.signature)
          throw Error('这条要求已处理，不能改用另一份计划。');
        return { ...event.impact, duplicate: true };
      }
      const previous = this.latest(ownerId,matterId);
      if (previous && order <= previous.order) throw Error('已有更新要求或先后不明，请核实当前版本。');
      const next = revisePlan(previous,tasks,parsed,order);
      this.db.prepare('INSERT INTO pi_personal_revisions(owner,matter,request,revision,data) VALUES (?,?,?,?,?)')
        .run(ownerId,matterId,requestId,next.impact.revision,JSON.stringify(next));
      this.onRevision(ctx,next.impact);
      return next.impact;
    });
  }

  impact(ownerId: string, matterId: string) { return this.latest(ownerId,matterId)?.impact; }

  revisionView(ownerId: string, matterId: string, tasks: readonly ContinuityTask[]): PersonalRevisionView | undefined {
    const impact = this.impact(ownerId,matterId);
    if (!impact) return;
    const names = (ids: string[]) => [...new Set(tasks.filter(t => ids.includes(t.taskId))
      .flatMap(t => t.paths ?? []).filter(path => safeReadTargetPath(path) && !path.includes('\\')))];
    const affected = names(impact.affected);
    const retained = names(impact.retained).filter(path => !affected.includes(path));
    const excluded = names(impact.excluded).filter(path => !affected.includes(path) && !retained.includes(path));
    return { matterId, revision: impact.revision, retained, affected, excluded, priority: names(impact.priority) };
  }

  bindRun(ownerId: string, matterId: string, taskId: string, revision: number, runId: string, previousRunId?: string): boolean {
    if (!validId(runId)) return false;
    return this.atomic(() => {
      const plan = this.latest(ownerId,matterId);
      const gate = plan?.members.find(member => member.taskId === taskId)?.gate;
      if (!plan || !gate || (gate.revision !== revision && plan.impact.revision !== revision) || plan.impact.excluded.includes(taskId) ||
          gate.retired.includes(runId)) return false;
      if (gate.runId === runId) return true;
      if (gate.runId && (gate.runId !== previousRunId || revision !== plan.impact.revision)) return false;
      if (gate.runId) gate.retired.push(gate.runId);
      gate.runId = runId;
      this.db.prepare('UPDATE pi_personal_revisions SET data=? WHERE owner=? AND matter=? AND revision=?')
        .run(JSON.stringify(plan),ownerId,matterId,plan.impact.revision);
      return true;
    });
  }

  /** Additional veto only. Ordinary ownership, run and file checks still apply. */
  current(ownerId: string, matterId: string, taskId: string, runId: string | undefined): boolean {
    const plan = this.latest(ownerId,matterId);
    if (plan?.impact.excluded.includes(taskId)) return false;
    const gate = plan?.members.find(member => member.taskId === taskId)?.gate;
    return !gate || (!!runId && gate.runId === runId);
  }
}

/** A negative check for revision outputs, layered on the existing file tool's
 * physical workspace checks and user approvals. It never authorizes a write. */
export function continuityWriteAllowed(protectedPaths: readonly string[], paths?: readonly string[]): boolean {
  const key = (path: string) => safeReadTargetPath(path) && !path.includes('\\')
    ? path.split('/').filter(part => part && part !== '.').join('/').normalize('NFC').toLowerCase() : '';
  if (!Array.isArray(paths) || !paths.length) return false;
  const locked = Array.from(protectedPaths,key);
  return !locked.includes('') && Array.from(paths,key).every(target =>
    !!target && !locked.some(old => old === target || old.startsWith(target + '/') || target.startsWith(old + '/')));
}
