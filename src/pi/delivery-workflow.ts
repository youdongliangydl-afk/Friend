import { createHash, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { trackedFileIsClean } from './project-followup-git';
import { projectVersion } from '../tools/project-integration';
import { active } from './catalog';
import { parseVerification } from './verification-receipt';
import { classifyDeliveryChange, explicitRework, matchesRequestedFormat, inquiryOnly, planRevision, type DeliveryChange } from './delivery-change';
import {
  archiveDeliveryVersion, assessJointDelivery, captureDeliveryVersion, compareDeliveryVersions,
  recordDeliveryCheck, type DeliveryActor, type DeliveryScope,
} from './delivery-evidence';
import {
  DeliveryJournal, describePhase, describePlan, type DeliveryMember, type DeliveryProgress,
  type DeliveryRevision, type DeliveryRole, type DeliverySource, type ScopedFile,
} from './delivery-journal';
import type { PiHost } from './host';
import type { Assignment } from './manager';
import type { PersonalDecisionService } from './personal-decision-service';
import { safeReadTargetPath, type Message, type Mode, type Session } from './shared';
import type { RemoteTool } from './wire';

const items = { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string', maxLength: 48 } };
export const deliveryTool: RemoteTool = {
  name: 'delivery_progress',
  description: 'Read this assignment’s exact current version with status. Before working, adopt it with its version, all required items and your concrete plan. Build only: submit actual project files grouped by item for independent tests. Partial submissions never close a delivery. Report a shared-file conflict before editing.',
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      op: { type: 'string', enum: ['status', 'adopt', 'submit', 'conflict'] },
      version: { type: 'integer', minimum: 1 },
      items,
      plan: { type: 'string', maxLength: 600 },
      files: { type: 'array', minItems: 1, maxItems: 32, items: {
        type: 'object', additionalProperties: false,
        properties: { path: { type: 'string', maxLength: 512 }, items }, required: ['path','items'],
      } },
    },
    required: ['op'],
  },
};

export const deliveryInstructions = [
  '你在同一份项目交付的开发或测试会话中。当前版本和验收范围以 delivery_progress(op=status) 为准。',
  '接到委托、用户改变要求或新版通知后，先查 status，按其 version 和全部 required，用 op=adopt 提交 items 和具体 plan。已采用后才能继续修改。',
  '仅开发方用 op=submit 提交当前版本的实际成果文件和逐文件 items 归属。每个文件在项目内，必须有实际写入或命令生成证据。优先项可先交，仍要补齐其余交付。',
  '测试方先准备测试，收到独立复验通知时核对本轮 candidate，在当前会话真正运行 run_tests、标准测试命令或逐项 verify_deliverable，复验期间不能改被测产物。',
  '缩小范围时保留原工作，只从本次交付清单移出。发现共用代码或用户改动时先用 op=conflict 说明风险与相关 files，不得删除、回滚或重写冲突部分。面板决定仅约束本次范围，不授予任何额外权限。',
].join('\n');

interface Host {
  pi: PiHost;
  now(): number;
  owner(): string | undefined;
  task(id: string): Assignment | undefined;
  allowed(task: Assignment): boolean;
  eligible?(task: Assignment): boolean;
  notify(task: Assignment): void;
  invalidate(owner: string, matterId: string): void;
  send(task: Assignment, commandId: string, text: string, initial: boolean, context: string): void;
  stop(task: Assignment): void;
}

const sameItems = (left: string[], right: unknown): right is string[] =>
  Array.isArray(right) && left.length === right.length && left.every((name) => right.includes(name));

function parseFiles(value: unknown, allowed: string[]): ScopedFile[] {
  if (!Array.isArray(value) || !value.length || value.length > 32) throw Error('请列出真实成果及其对应交付项。');
  const seen = new Set<string>();
  return value.map((file) => {
    if (!file || !safeReadTargetPath(file.path) || file.path.length > 512 || seen.has(file.path) ||
        !Array.isArray(file.items) || !file.items.length || file.items.some((item: unknown) => typeof item !== 'string' || !allowed.includes(item)) ||
        new Set(file.items).size !== file.items.length)
      throw Error('成果路径或交付项与当前范围不符。');
    seen.add(file.path);
    return { path: file.path, items: [...file.items] };
  });
}

function actor(t: Assignment): DeliveryActor {
  if (!t.current) throw Error('分工还没有执行记录。');
  return { taskId: t.id, sessionId: t.sessionId, runId: t.current };
}
function scope(row: DeliveryRevision): DeliveryScope {
  return { deliveryId: row.id, version: row.version, requirement: row.requirement };
}
function problem(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 280) : '无法核对执行结果';
}
function target(t: Assignment, role: DeliveryRole): DeliveryMember {
  return { taskId: t.id, sessionId: t.sessionId, role, authority: t.authority,
    state: 'pending', commandId: randomUUID(), attempts: 0 };
}
function afterEntry(messages: readonly Message[], entryId?: string) {
  const pos = messages.findIndex((m) => m.id === entryId && m.role === 'user');
  return pos < 0 ? [] : messages.slice(pos + 1);
}
const ownerText = (source: string) => source.replace(/[\u0000-\u001f]/g, ' ').slice(0, 600);

/**
 * One pair of real, user-enterable Pi assignments shares one versioned acceptance plan.
 * The journal contains references, not a parallel transcript. No title or path matching
 * is used to recruit additional sessions. Each send must survive re-checking the owner,
 * assignment, authority and original request immediately before admission.
 */
export class DeliveryWorkflow {
  private readonly journal: DeliveryJournal;
  private decisions?: Pick<PersonalDecisionService,'publish'>;
  constructor(private readonly host: Host) {
    this.journal = new DeliveryJournal(host.pi.catalog.db);
  }
  bind(decisions: Pick<PersonalDecisionService,'publish'>) {
    this.decisions = decisions;
    for (const row of this.journal.current()) if (row.hold) this.publish(row);
  }
  clear(owner: string) { this.journal.clear(owner); }
  discardRollback(id: string) { this.journal.discardRollback(id); }
  row(t: Assignment) {
    const row = this.journal.get(t.deliveryId);
    return row && row.owner === this.host.owner() && row.matter === t.matterId &&
      row.members.some((member) => member.taskId === t.id && member.sessionId === t.sessionId)
      ? row : undefined;
  }
  batch(t: Assignment) {
    const row = this.row(t);
    return row?.members.flatMap((member) => {
      const task = this.host.task(member.taskId);
      return task && task.sessionId === member.sessionId && task.deliveryId === row.id ? [task] : [];
    });
  }
  private current(row: DeliveryRevision, member: DeliveryMember, checkAuthority = true) {
    const t = this.host.task(member.taskId);
    if (this.journal.get(row.id) !== row || row.stopped || this.host.owner() !== row.owner ||
        !t || t.sessionId !== member.sessionId || t.matterId !== row.matter || t.deliveryId !== row.id ||
        (checkAuthority && t.authority !== member.authority) || !this.host.allowed(t)) return;
    const session = this.host.pi.catalog.sessions.get(member.sessionId);
    if (session && session.taskId === t.id && !session.takeover && !session.archived &&
        session.workspace === t.workspace && !session.temporary && !session.parentId) return t;
  }
  private save(row: DeliveryRevision) {
    row.updated = this.host.now();
    this.journal.save(row);
    for (const member of row.members) this.host.pi.changed(member.sessionId);
    this.host.pi.changed(row.owner);
  }
  private instruction(row: DeliveryRevision, member: DeliveryMember, goal?: string) {
    const check = member.role === 'check';
    const payload = {
      version: row.version,
      role: member.role,
      required: row.required, priority: row.priority, excluded: row.excluded,
      ...(member.candidateKey && { candidate: row.candidate?.version.files.map(({ path, sha256 }) => ({ path, sha256 })) }),
    };
    // Keep the chat, quotes and task-board preview readable. The structured turn
    // context travels through Pi separately and is not the delegating user's text.
    const context = [
      '先用 delivery_progress 查询并采用本版计划。' + JSON.stringify(payload),
      check && '收到当前版本的实际成果后再独立复验。不得用旧结果验收，复验时不能改动项目。',
      row.hold && '只可做无冲突的准备，不得自行解决用户决定。',
      row.lockedPaths?.length && '以下原文件只读。' + JSON.stringify(row.lockedPaths),
      row.resolution && '本次决定不能扩大权限。' + JSON.stringify(row.resolution),
    ].filter(Boolean).join('\n');
    const text = [
      '第 ' + row.version + ' 版 · ' + (check ? member.candidateKey ? '独立复验' : '独立测试' : '开发'),
      goal,
      describePlan(row),
      member.candidateKey && '开发已提交成果，请按本版范围复验。',
      row.hold && '共用改动待确认，先保留原文件。',
      row.lockedPaths?.length && '保留原文件　' + row.lockedPaths.join('、'),
      row.resolution && '处理决定　' + row.resolution,
      row.source.kind === 'rework' && '返工要求　' + row.source.text,
      member.correction,
    ].filter(Boolean).join('\n');
    return {text,context};
  }
  register(id: string, owner: string, requestId: string, entryId: string, input: string,
        original: string[], builder: Assignment, checker: Assignment) {
    if (builder.matterId !== checker.matterId || builder.sessionId === checker.sessionId ||
        builder.workspace !== checker.workspace || builder.delegationId !== requestId || checker.delegationId !== requestId)
      throw Error('开发与独立测试必须属于本轮同一事项和同一项目。');
    const at = this.host.now();
    const row: DeliveryRevision = {
      id, owner, matter: builder.matterId, delegationId: requestId, version: 1, updated: at,
      original, required: original, priority: [], excluded: [],
      source: { requestId, sessionId: owner, entryId, at, mode: 'followUp', kind: 'initial', text: ownerText(input) },
      requirement: ownerText(input), initialGoal: ownerText(input),
      members: [target(builder, 'build'),target(checker, 'check')],
      archived: [], retained: [], staged: [], issues: [], repairs: 0,
    };
    this.save(row);
  }
  dispatch(t: Assignment) {
    const row = this.row(t);
    if (row) this.flush(row);
  }
  private flush(row: DeliveryRevision) {
    for (const member of row.members) {
      if (member.state !== 'pending' || member.attempts >= 3 || row.stopped) continue;
      const task = this.current(row, member);
      if (!task) {
        member.state = 'suspended';
        this.save(row);
        continue;
      }
      if (this.host.eligible && !this.host.eligible(task)) continue;
      const pi = this.host.pi;
      const command = this.journal.commandState(member.commandId, member.sessionId);
      if (command) {
        member.state = command === 'queued' ? 'sent' : 'unknown';
        this.save(row);
        continue;
      }
      if (pi.catalog.unresolved(member.sessionId).length || pi.catalog.queue(member.sessionId).some((item) => item.status === 'uncertain')) {
        member.state = 'unknown';
        this.save(row);
        continue;
      }
      if (pi.catalog.get(task.sessionId).quota || pi.pending(task.sessionId).length) continue;
      // Persist the attempt *before* talking to Pi. The same command id is used only if
      // we can show that no preceding attempt made it into the durable command queue.
      member.attempts++;
      this.save(row);
      const initial = !task.current;
      try {
        const { text, context } = this.instruction(row, member, initial ? task.goal : undefined);
        this.host.send(task, member.commandId, text, initial, context);
        member.runId = task.current;
        member.issue = undefined;
        member.state = 'sent';
      } catch (error) {
        member.issue = problem(error);
        member.state = this.journal.commandState(member.commandId, member.sessionId) ? 'unknown' :
          member.attempts >= 3 ? 'failed' : 'pending';
      }
      this.save(row);
    }
  }
  reconcile() {
    for (const row of this.journal.current()) {
      if (row.owner !== this.host.owner() || row.stopped) continue;
      for (const receipt of this.journal.pendingInputs(row.id)) {
        if (!receipt.entryId) continue;
        const task = this.host.task(String(receipt.task));
        if (!task || task.sessionId !== receipt.sid || !this.host.allowed(task)) continue;
        const message = this.host.pi.view(task.sessionId).messages.find((m) => m.id === receipt.entryId);
        if (message?.role === 'user' && !message.taskOrigin)
          this.consumed(task,String(receipt.id),message.id,message.text,receipt.mode === 'steer' ? 'steer' : 'followUp');
      }
      if (this.journal.get(row.id) !== row || row.archived.length) continue;
      for (const member of row.members) {
        if (!['pending','sent','unknown'].includes(member.state)) continue;
        const receipt = this.journal.receipt(member.commandId,member.sessionId);
        const task = this.current(row,member);
        if (task && receipt?.entryId) {
          const message = this.host.pi.view(task.sessionId).messages.find((m) => m.id === receipt.entryId);
          if (message?.role === 'user' && message.taskOrigin === 'assistant') {
            member.runId = task.current;
            member.entryId = message.id;
            member.state = 'received';
            member.issue = undefined;
            this.save(row);
            continue;
          }
        }
        if (member.state !== 'sent') continue;
        const state = this.journal.commandState(member.commandId, member.sessionId);
        if (state !== 'queued') {
          member.state = 'unknown';
          member.issue = '缺少此版执行方的收件凭据，未重复发送。';
          this.save(row);
        }
      }
      if (row.members.some((member) => member.state === 'pending')) this.flush(row);
    }
  }
  expect(t: Assignment, requestId: string) {
    const row = this.row(t);
    if (!row || row.stopped) return;
    this.journal.expect(row.id, t.sessionId, t.id, t.authority, requestId, this.host.now());
  }
  forget(requestId: string, sessionId: string) {
    this.journal.forgetCommand(requestId,sessionId);
  }
  /** Pi emitted the authored entry and committed the exact request, including queued follow-ups. */
  consumed(t: Assignment, requestId: string, entryId: string, text: string, mode: Mode) {
    const row = this.row(t);
    if (!row || row.stopped || !entryId) return;
    const member = row.members.find((m) => m.taskId === t.id)!;
    if (member.commandId === requestId && (member.state === 'sent' || member.state === 'unknown') &&
        this.journal.receipt(requestId,t.sessionId)?.entryId === entryId && this.current(row, member) && t.current === member.runId) {
      member.entryId = entryId;
      member.state = 'received';
      this.save(row);
      return;
    }
    const direct = this.journal.direct(row.id, t.sessionId, t.id, requestId);
    if (!direct || this.journal.receipt(requestId,t.sessionId)?.entryId !== entryId) return;
    const order = this.journal.order(requestId);
    if (!order || Number(direct.authority) !== t.authority || !this.current(row,member,false) ||
        (mode === 'steer' && order < (row.source.order ?? 0))) {
      this.forget(requestId,t.sessionId);
      return;
    }
    const recorded = this.host.pi.view(t.sessionId).messages.find((m) => m.id === entryId);
    if (!recorded || recorded.role !== 'user' || recorded.taskOrigin || recorded.priorWorkspace ||
        recorded.text.trim() !== text.trim() || this.journal.seen(row.id,requestId)) return;
    // Commands from two different workers can be consumed in reverse order. If an
    // earlier change is still in flight, an explicit restoration is meaningful even
    // when the old visible state happens to show the original set already.
    const older = this.journal.pendingInputs(row.id).some((input) => Number(input.ordinal) < order);
    const restore = older ? classifyDeliveryChange(text,row.original,[]) : undefined;
    const change = classifyDeliveryChange(text,row.original,row.required) ??
      (restore?.kind === 'scope' && sameItems(row.original,restore.items) ? restore : undefined);
    if (!change) {
      this.forget(requestId,t.sessionId);
      // A local conversation is not a new joint delivery or a cross-session instruction.
      member.authority = t.authority;
      if (member.runId === t.current) member.commandId = requestId;
      else if (!inquiryOnly(text) && member.state !== 'suspended') {
        // A user may adjust a local implementation while the other plan remains unchanged.
        member.commandId = requestId;
        member.entryId = entryId;
        member.state = 'received';
        member.runId = t.current;
        member.plan = undefined;
        if (!row.archived.length && member.role === 'build') {
          row.candidate = row.check = undefined;
          row.staged = [];
        }
      }
      this.save(row);
      return;
    }
    if (mode === 'followUp') {
      t.authority++;
      t.wake = undefined;
    }
    this.revise(row, change, {requestId, sessionId: t.sessionId, entryId, mode, kind: change.kind,
      at: this.host.now(), order, text: ownerText(text)}, t);
    this.forget(requestId,t.sessionId);
  }
  /** A Personal rework has to name an existing task and have a *new* live user turn. */
  rework(t: Assignment, requestId: string, entryId: string, text: string) {
    const row = this.row(t);
    if (!row || row.stopped || !entryId || !text.trim() || this.journal.seen(row.id,requestId))
      throw Error('返工必须关联原始交付，且不能重复提交。');
    const change = classifyDeliveryChange(text, row.original, row.required);
    if (!change && !explicitRework(text))
      throw Error('未确认当前版本返工要求。普通追问仅查看交付记录。');
    this.revise(row, change ?? { kind:'rework', items:[...row.required] },
      { requestId, sessionId:row.owner, entryId, mode:'steer', at:this.host.now(),
        kind:change?.kind ?? 'rework', order:this.journal.order(requestId), text:ownerText(text) });
  }
  private retain(row: DeliveryRevision, next: DeliveryRevision) {
    const builder = row.members.find((m) => m.role === 'build')!;
    const task = this.host.task(builder.taskId)!;
    const drop = row.required.filter((key) => next.excluded.includes(key));
    if (!drop.length || !task.current) return;
    const issues = new Set<string>();
    const paths = new Map(row.staged.map((file) => [file.path, file.items]));
    const recent = new Set<string>();
    const messages = this.host.pi.view(task.sessionId).messages;
    const fromShell = new Map<string, {before:string|null;after:string|null}>();
    for (const message of messages) {
      if (message.role === 'tool' && !message.running && !message.priorWorkspace &&
          message.projectChange?.status === 'integrated') {
        for (const change of message.projectChange.changes) {
          if (!change.after) continue;
          if (!paths.has(change.path)) paths.set(change.path,[]);
          fromShell.set(change.path, change);
          recent.add(change.path);
        }
      }
      if (message.role !== 'tool' || message.priorWorkspace || message.error || message.running ||
          !message.applied || !message.file) continue;
      if (!paths.has(message.file)) paths.set(message.file, []);
      recent.add(message.file);
    }
    // Unattributed or shared changes must never be silently rolled back. An immutable backup
    // is made only for the last known tool version. A human's later edit is never captured as ours.
    for (const [path, names] of paths) {
      if (names.length && !names.some((key) => drop.includes(key))) continue;
      if (!names.length || names.some((key) => next.required.includes(key))) issues.add(path);
      const prior = row.candidate?.version.files.find((file) => file.path === path);
      const receipt = messages.findLast((m) =>
        m.role === 'tool' && m.applied && !m.error && !m.priorWorkspace && m.file === path);
      const shell = fromShell.get(path);
      const hash = prior?.sha256 ?? receipt?.afterHash ?? shell?.after;
      if (!prior && shell?.before) issues.add(path);
      try {
        const current = captureDeliveryVersion(task.workspace, [path]);
        if (!hash || current.problems.length || current.files[0]?.sha256 !== hash ||
            (prior && prior.identity !== current.files[0].identity)) {
          issues.add(path);
          continue;
        }
        if (recent.has(path) && receipt?.beforeHash && !prior) issues.add(path);
        next.retained.push(...archiveDeliveryVersion(this.host.pi.catalog.db,scope(row),actor(task),current));
      } catch {
        issues.add(path);
      }
    }
    if (issues.size) next.hold = {
      id: randomUUID(), paths: [...issues],
      reason: '有共用、归属不明或已被编辑的文件。原文件未移除，交付范围已调整。独立检查可以继续。',
    };
  }
  private revise(row: DeliveryRevision, change: DeliveryChange, source: DeliverySource, origin?: Assignment) {
    if (row.stopped || this.journal.get(row.id) !== row) return;
    const plan = planRevision(row.original, row.required, change);
    const members = row.members.map((old) => {
      const earlier = this.journal.pendingInputs(row.id).some((input) =>
        input.task === old.taskId && Number(input.ordinal) < (source.order ?? 0) &&
        input.authority === this.host.task(old.taskId)?.authority);
      const t = old.state === 'suspended' ? undefined : this.current(row,old,origin?.id !== old.taskId && !earlier);
      if (!t) return { ...old, state: 'suspended' as const, issue: '当前授权已变化，此分工未继续。' };
      const member = target(t,old.role);
      if (origin === t) {
        member.commandId = source.requestId;
        member.runId = t.current;
        member.entryId = source.entryId;
        member.state = 'received';
      } else member.authority++;
      return member;
    });
    const next: DeliveryRevision = {
      id:row.id, owner:row.owner, matter:row.matter, original:row.original, members,
      version:row.version+1, delegationId: source.requestId, updated: source.at,
      source, ...plan, lockedPaths:row.lockedPaths, initialGoal:row.initialGoal, requirement: describePlan(plan) + (change.kind === 'rework' ? ' ' + source.text : ''),
      archived: [], retained: [...row.retained], staged: [], issues: [], repairs: 0,
    };
    if (members.every((member) => member.state !== 'suspended')) this.retain(row,next);
    if (row.hold && !next.hold && next.excluded.length) next.hold = { ...row.hold, id:randomUUID() };
    // Supersede every affected approval, check and wake before any new send. A stale worker
    // cannot receive a new acceptance by reusing a previous run or background wake.
    this.host.pi.catalog.atomic(() => {
      for (const member of members) {
        const t = this.host.task(member.taskId);
        if (!t || member.state === 'suspended') continue;
        t.delegationId = next.delegationId;
        const run = t.runs.find((candidate) => candidate.id === t.current);
        if (run && active(this.host.pi.catalog.get(t.sessionId))) run.delegationId = next.delegationId;
        t.personalReview = t.checkedScope = undefined;
        t.authority = member.authority;
        t.checked = t.checkedDelivery = t.lastWakeKey = t.pendingRejection = undefined;
        t.wake = undefined;
        t.revisions = 0;
        t.runOutputPaths = undefined;
        this.host.notify(t);
      }
      this.save(next);
    });
    this.host.invalidate(next.owner,next.matter);
    if (next.hold) this.publish(next);
    this.flush(next);
  }
  private publish(row: DeliveryRevision) {
    const hold = row.hold;
    if (!hold || !this.decisions) return;
    const current = () => this.journal.get(row.id) === row && row.hold === hold && !row.stopped &&
      row.members.every((m) => !!this.current(row,m));
    this.decisions.publish({
      ownerId:row.owner, key: 'delivery.' + row.id + '.' + row.version + '.' + hold.id,
      matterId:row.matter, title:'确认共用改动的处理方式',
      detail: (describePlan(row) + '\n' + hold.reason + '\n' + hold.paths.join('、')).slice(0,7500),
      choices: [
        {id:'preserve',label:'保留共用部分，移出本版入口',detail:'仅调整交付内容，不删除原文件，不覆盖个人编辑。'},
        {id:'isolate',label:'另存独立版本',detail:'在新的文件中完成，保留共用文件原状。'},
      ],
      allowSupplement:true, allowReject:true, current,
      resolve: (answer) => {
        if (!current()) throw Error('本次决定已经过期。');
        if (answer.kind === 'reject') {
          row.hold = undefined;
          row.stopped = '已停止冲突分工，所有原文件保留';
          this.save(row);
          const task = this.host.task(row.members.find((m) => m.role === 'build')!.taskId);
          if (task) this.host.stop(task);
          return;
        }
        const resolution = answer.kind === 'supplement' ? ownerText(answer.text) :
          answer.choiceId === 'preserve' ? '保留共用部分，只调整本版入口。' :
          answer.choiceId === 'isolate' ? '另存独立版本，保留原文件。' : undefined;
        if (!resolution) throw Error('请选择有效处理方式。');
        row.resolution = resolution;
        row.lockedPaths = [...new Set([...(row.lockedPaths ?? []),...hold.paths])];
        row.hold = undefined;
        row.candidate = row.check = undefined;
        row.staged = [];
        for (const member of row.members) {
          const t = this.host.task(member.taskId)!;
          t.authority++;
          t.checked = t.checkedDelivery = undefined;
          t.wake = undefined;
          Object.assign(member, target(t,member.role), { entryId:undefined, runId:undefined,
            plan:undefined, candidateKey:undefined, issue:undefined });
          this.host.notify(t);
        }
        this.save(row);
        this.flush(row);
      },
    });
  }
  cancel(t: Assignment, reason: string) {
    const row = this.row(t);
    if (!row || row.stopped) return;
    const member = row.members.find((m) => m.taskId === t.id)!;
    member.state = 'suspended';
    member.issue = reason;
    // A revoked tester cannot release the producer's shared-file hold.
    row.check = undefined;
    this.save(row);
  }
  /** Check the actual diff, not the human-readable command. A case variant on
   * macOS or a missing path list must never release a frozen file. */
  canPublishPaths(t: Assignment, paths?: readonly string[]) {
    const row = this.row(t);
    if (!row) return false;
    const locked = [
      ...(row.lockedPaths ?? []),
      ...(row.excluded.length ? row.retained.map((item) => item.path) : []),
    ];
    if (!locked.length) return true;
    if (!Array.isArray(paths) || paths.length === 0) return false;
    const key = (path:string) => path.normalize('NFC').toLowerCase().replace(/^\.\//,'');
    const forbidden = new Set(locked.map(key));
    return paths.every((path) => safeReadTargetPath(path) && !forbidden.has(key(path)));
  }
  /** A managed edit to a pre-existing file must preserve the user's uncommitted work.
   * A prior write by THIS exact task is distinguishable from a later edit by the user. */
  checkEdit(t: Assignment, target: string | undefined, before: string | undefined) {
    const row = this.row(t);
    if (!row || row.stopped || row.hold || !target || typeof before !== 'string') return false;
    const path = relative(t.workspace,target);
    if (!safeReadTargetPath(path) || !this.canPublishPaths(t,[path])) return false;
    const key = path.normalize('NFC').toLowerCase();
    let known: string | null | undefined;
    for (const message of this.host.pi.view(t.sessionId).messages) {
      if (message.role !== 'tool' || message.error || message.running || message.priorWorkspace) continue;
      if (message.applied && message.file?.normalize('NFC').toLowerCase() === key)
        known = message.afterHash;
      if (message.projectChange?.status === 'integrated') {
        const file = message.projectChange.changes.find((item) => item.path.normalize('NFC').toLowerCase() === key);
        if (file) known = file.after;
      }
    }
    if (known && known === createHash('sha256').update(before).digest('hex')) return true;
    if (known === undefined) {
      try {
        if (!lstatSync(join(t.workspace,'.git'),{throwIfNoEntry:false}) ||
            (!t.noTerminal && !t.runNoTerminal && trackedFileIsClean(t.workspace,path))) return true;
      } catch { /* An unverifiable baseline requires a separate copy. */ }
    }
    row.hold = {id:randomUUID(),paths:[path],reason:'这份文件有其他改动或无法核实基线，原件未改动。请选择如何在保留原件的前提下继续。'};
    this.save(row);
    this.publish(row);
    return false;
  }
  canAct(t: Assignment, risk: string | undefined, tool?: string) {
    if (!t.deliveryId) return true;
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || !this.current(row,member) || member.state !== 'adopted' || t.current !== member.runId)
      return false;
    // Frozen shared changes never confer new authority. Pure tests can proceed in an independent session.
    if (risk === 'external' || risk === 'delete') return false;
    if (t.localInquiry || this.host.pi.currentRequestId(t.sessionId) !== member.commandId) return false;
    if (row.hold || member.candidateKey || (member.role === 'build' && row.candidate))
      return member.role === 'check' && risk === 'execute' && (tool === 'run_tests' || tool === 'run_shell');
    return true;
  }
  private updateTarget(row: DeliveryRevision, m: DeliveryMember, correction: string, checkKey?: string) {
    const task = this.current(row,m);
    if (!task) throw Error('分工归属已变化。');
    task.authority++;
    task.checked = task.checkedDelivery = task.lastWakeKey = undefined;
    task.personalReview = undefined;
    task.acceptedVersion = undefined;
    task.wake = undefined;
    Object.assign(m,target(task,m.role),{ entryId:undefined, plan:undefined, runId:undefined, correction,
      candidateKey:checkKey, issue:undefined });
    this.host.notify(task);
  }
  private submit(row: DeliveryRevision, member: DeliveryMember, t: Assignment, raw: unknown) {
    if (member.role !== 'build' || member.state !== 'adopted' || row.hold)
      throw Error('仅已采用本版要求且没有冲突的开发分工可以提交成果。');
    const files = parseFiles(raw, row.required);
    const messages = afterEntry(this.host.pi.view(t.sessionId).messages, member.entryId);
    const version = captureDeliveryVersion(t.workspace, files.map((file) => file.path));
    if (version.problems.length) throw Error(version.problems.map((item) => item.reason).join(' '));
    for (const file of version.files) {
      const touched = messages.some((m) => m.role === 'tool' && !m.running && !m.priorWorkspace && !m.error &&
        ((m.applied && m.file === file.path && m.afterHash === file.sha256) ||
         (m.tool === 'verify_deliverable' && parseVerification(m)?.path === file.path &&
          parseVerification(m)?.sha256 === file.sha256) ||
         (m.projectChange?.status === 'integrated' && m.projectChange.changes.some((change) =>
           change.path === file.path && change.after === file.sha256))));
      if (!touched) throw Error('当前版本没有对应写入、生成或校验凭据，请先核验文件 ' + file.path);
    }
    // An incomplete priority delivery remains available on the board without closing the whole matter.
    const indexed = new Map(row.staged.map((file) => [file.path,file]));
    for (const file of files) indexed.set(file.path,file);
    // Retire provisional drafts only when this submission provides their actual formats.
    // Their archived bytes and workspace files are left intact. Never silently drop a file
    // explicitly included in this submission or change the scope of an earlier final product.
    const replaced = new Set<string>();
    for (const [path, previous] of indexed) {
      if (files.some((file) => file.path === path) ||
          previous.items.some((item) => matchesRequestedFormat(item,path))) continue;
      if (previous.items.every((item) => files.some((file) => file.items.includes(item) &&
          matchesRequestedFormat(item,file.path)))) {
        indexed.delete(path);
        replaced.add(path);
      }
    }
    const staged = [...indexed.values()];
    const ready = row.required.every((item) => staged.some((file) =>
      file.items.includes(item) && matchesRequestedFormat(item,file.path)));
    const stagedVersion = captureDeliveryVersion(t.workspace,staged.map((file) => file.path));
    if (stagedVersion.problems.length || row.partial?.some((old) =>
        !replaced.has(old.path) && !files.some((file) => file.path === old.path) &&
        !stagedVersion.files.some((file) => file.path === old.path && file.sha256 === old.sha256)))
      throw Error('阶段成果已变更，须按当前版本重新提交。');
    if (!ready) {
      row.partial = archiveDeliveryVersion(this.host.pi.catalog.db, scope(row), actor(t), stagedVersion);
    }
    if (ready) {
      if (staged.some((file) => !file.items.some((item) => matchesRequestedFormat(item,file.path))))
        throw Error('提交中包含不匹配交付格式的草稿，请替换后复验。');
      const expected = stagedVersion;
      if (expected.problems.length) throw Error('部分成果已变化或无法读取，须重新核对。');
      if (row.candidate && compareDeliveryVersions(row.candidate.version,expected) &&
          JSON.stringify(row.staged) === JSON.stringify(staged)) return;
      const tester = row.members.find((m) => m.role === 'check')!;
      this.updateTarget(row,tester,'依据实际文件验证本版交付。',expected.key);
      row.partial = undefined;
      row.candidate = { version:expected, producer:actor(t) };
      row.check = undefined;
      row.issues = [];
    }
    row.staged = staged;
    this.save(row);
    if (ready) this.flush(row);
  }
  tool(session: Session, args: Record<string,unknown>) {
    const t = session.taskId && this.host.task(session.taskId);
    if (!t || session.id !== t.sessionId) throw Error('不是这份交付的执行会话。');
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || t.localInquiry || !this.current(row,member) || member.runId !== t.current ||
        this.host.pi.currentRequestId(t.sessionId) !== member.commandId ||
        !active(this.host.pi.catalog.get(t.sessionId)) || !member.entryId || row.archived.length)
      throw Error('这条交付要求已变化或尚未生效。');
    if (args.op !== 'status' && args.version !== row.version) throw Error('本版已变化，请先重新读取 status。');
    if (args.op === 'adopt') {
      if (!sameItems(row.required,args.items) || typeof args.plan !== 'string' || !args.plan.trim() || args.plan.length > 600)
        throw Error('请确认全部当前交付项并给出这条分工的具体实施或测试计划。');
      if (member.state !== 'received' && member.state !== 'adopted') throw Error('本次要求尚未送达。');
      if (member.state !== 'adopted') {
        member.plan = ownerText(args.plan);
        member.state = 'adopted';
        this.save(row);
      }
    } else if (args.op === 'submit') this.submit(row,member,t,args.files);
    else if (args.op === 'conflict') {
      if (!row.hold) {
        const paths = parseFiles(args.files,row.original).map((file) => file.path);
        row.hold = { id:randomUUID(), paths, reason: '分工发现共用改动风险，原文件保留。' +
          (typeof args.plan === 'string' ? ownerText(args.plan) : '') };
        this.save(row);
        this.publish(row);
      }
    } else if (args.op !== 'status') throw Error('未知交付操作。');
    return { role:member.role, version:row.version, required:row.required, excluded:row.excluded, priority:row.priority,
      status:member.state, blocked:!!row.hold, resolution:row.resolution,
      readOnlyPaths:[...(row.lockedPaths ?? []),...(row.excluded.length ? row.retained.map((item) => item.path) : [])],
      candidate:member.candidateKey ? row.candidate?.version.files.map(({path,sha256}) => ({path,sha256})) : undefined,
      submitted:row.staged.map(({path}) => path), readyForCheck:!!row.candidate, issues:row.issues };
  }
  private matching(row: DeliveryRevision) {
    if (row.hold || row.stopped || !row.candidate || row.members.length !== 2) return;
    const build = row.members.find((m) => m.role === 'build')!;
    const test = row.members.find((m) => m.role === 'check')!;
    const producer = this.current(row,build), checker = this.current(row,test);
    if (!producer || !checker || producer.current !== row.candidate.producer.runId ||
        build.taskId !== row.candidate.producer.taskId || build.runId !== producer.current ||
        test.candidateKey !== row.candidate.version.key || test.runId !== checker.current ||
        !test.entryId || !row.members.every((m) => m.state === 'adopted' || m.state === 'verified')) return;
    for (const t of [producer,checker]) {
      if (!['review','done'].includes(t.status) || t.delegationId !== row.delegationId ||
          active(this.host.pi.catalog.get(t.sessionId)) || this.host.pi.pending(t.sessionId).length ||
          this.host.pi.catalog.queue(t.sessionId).length || this.host.pi.catalog.unresolved(t.sessionId).length) return;
    }
    return { producer,checker, test, candidate:row.candidate };
  }
  /** Read-only review is permitted on old events. It never issues or repairs a stale grant. */
  async inspect(t: Assignment) {
    const row = this.row(t);
    if (!row || row.stopped || row.hold || row.archived.length) return;
    const bound = this.matching(row);
    if (!bound) {
      if (row.members.every((m) => this.host.task(m.taskId)?.status === 'review')) {
        row.issues = [!row.candidate ? '开发尚未提交覆盖本版全部交付项的成果。' : '分工尚未确认本版要求或执行轮不匹配。'];
        this.save(row);
      }
      return;
    }
    const { producer,checker,test,candidate } = bound;
    const id = test.entryId;
    const messages = afterEntry(this.host.pi.view(checker.sessionId).messages,id);
    const checked = await recordDeliveryCheck({
      scope:scope(row), checker:actor(checker), before:candidate.version, messages, requireProjectVersion:true,
    });
    // Parsing large files may span a user intervention. Revalidate the exact assignment, input
    // AND bytes, then capture the checked version under the same SQLite commit as the index.
    if (this.matching(row)?.candidate !== candidate || test.entryId !== id || row.archived.length) return;
    const result = assessJointDelivery({ scope:scope(row), producer:actor(producer),
      expected:candidate.version, expectedChecker:actor(checker), check:checked });
    row.check = checked;
    row.issues = result.problems.map((item) => item.reason);
    if (!result.ok) { this.save(row); return; }
    this.host.pi.catalog.atomic(() => {
      const files = archiveDeliveryVersion(this.host.pi.catalog.db, scope(row), actor(producer), candidate.version);
      row.archived = files;
      producer.files.unshift(...files.filter((file) => !producer.files.some((f) => f.version === file.version)));
      this.host.notify(producer);
      this.save(row);
    });
  }
  files(t: Assignment) {
    const row = this.row(t);
    return row?.archived.filter((f) => f.runId === t.current && f.sessionId === t.sessionId);
  }
  /**
   * The last manager response can take seconds after task_review succeeds. Before
   * publishing, reconcile both the actual artifact bytes and the project test baseline.
   * Retest only in the original read-only checker; do not restart the developer.
   */
  async confirmPublication(t: Assignment) {
    const row = this.row(t);
    if (!row || row.hold || row.stopped || !row.archived.length ||
        !row.members.every((m) => m.state === 'verified')) return false;
    const pair = this.matching(row);
    const check = row.check;
    if (!pair || !check) return false;
    const live = check.projectVersion ? await projectVersion(t.workspace).catch(() => undefined) : undefined;
    if (this.journal.get(row.id) !== row || row.check !== check ||
        this.matching(row)?.candidate !== pair.candidate || row.hold || row.stopped) return false;
    const actual = captureDeliveryVersion(t.workspace,pair.candidate.version.paths);
    const same = compareDeliveryVersions(pair.candidate.version,actual);
    if (same && live === check.projectVersion && !row.issues.length) return true;
    row.archived = [];
    row.check = undefined;
    if (same && live && row.repairs < 2) {
      row.repairs++;
      row.issues = [];
      this.updateTarget(row,pair.test,'交付前项目基线改变，原文件未变。只重新运行独立核验，不要改动文件。',pair.candidate.version.key);
      this.save(row);
      this.flush(row);
    } else {
      const reason = same ? '项目版本持续变化或无法核对，需要确认保留当前项目的方式。' :
        '交付前实际文件已被替换或移除，未覆盖任何变动。请确认保留当前文件的方式。';
      row.issues = [reason];
      row.hold = {id:randomUUID(),paths:pair.candidate.version.paths,reason};
      this.save(row);
      this.publish(row);
    }
    return false;
  }
  async checkIntegratedVersion(t: Assignment, signal?: AbortSignal) {
    const row = this.row(t);
    const key = row?.check?.projectVersion;
    if (!key || !row) return;
    const matched = this.matching(row);
    if (!matched) throw Error('本次验收范围已变化。');
    const live = await projectVersion(t.workspace,signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (this.journal.get(row.id) !== row || this.matching(row)?.candidate !== matched.candidate)
      throw Error('交付版本已变化，请重新检查。');
    if (!live || live !== key) {
      row.issues = ['集成项目或测试代码已变化，请对最新版本重新运行独立检查。'];
      this.save(row);
      throw Error(row.issues[0]);
    }
  }
  review(t: Assignment) {
    if (!t.deliveryId) return;
    const row = this.row(t);
    const pair = row && this.matching(row);
    if (!row || !pair || !row.archived.length || row.issues.length)
      throw Error('本版尚不能验收。' + (row?.issues.join(' ') || '请先核对当前要求、分工采用情况和独立检查。'));
    const verdict = assessJointDelivery({ scope:scope(row), producer:actor(pair.producer),
      expected:pair.candidate.version, expectedChecker:actor(pair.checker), check:row.check });
    if (!verdict.ok) {
      row.issues = verdict.problems.map((item) => item.reason);
      this.save(row);
      throw Error('成果已变化，请先补做后独立复验。');
    }
  }
  verified(t: Assignment) {
    const row = this.row(t);
    if (!row) return;
    const member = row.members.find((m) => m.taskId === t.id);
    if (member?.runId === t.current && member?.state === 'adopted') {
      member.state = 'verified';
      this.save(row);
    }
  }
  ready(t: Assignment) {
    if (!t.deliveryId) return true;
    const row = this.row(t);
    if (!row || row.stopped || row.hold || row.members.some((m) => !this.current(row,m) ||
        ['unknown','pending','sent','suspended'].includes(m.state))) return false;
    if (row.members.some((m) => ['failed','stopped'].includes(this.host.task(m.taskId)!.status))) return true;
    if (row.issues.length || !row.archived.length || !row.members.every((m) => m.state === 'verified')) return false;
    try { this.review(t); return true; } catch { return false; }
  }
  /** A user retry may replace one interrupted run, never one half of the delegation. */
  retry(t: Assignment) {
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || row.hold || row.stopped || row.archived.length ||
        !['stopped','failed'].includes(t.status) || member.runId !== t.current ||
        !['adopted','received','suspended','failed'].includes(member.state) ||
        (member.role === 'build' && row.candidate) ||
        row.members.some((m) => !this.current(row,m) || this.host.task(m.taskId)?.delegationId !== row.delegationId ||
          (m !== member && m.state === 'suspended'))) {
      throw Error('本分工不能单独重试，请从 Personal 原事项发起返工。');
    }
    this.host.pi.catalog.atomic(() => {
      this.updateTarget(row,member,'核实中断前的进度，按本版要求继续，不重复已完成的操作。',
        member.role === 'check' ? row.candidate?.version.key : undefined);
      row.check = undefined;
      this.save(row);
    });
    this.flush(row);
  }
  /** A bounded correction reuses the same worker; it cannot bypass the requirement/authority binding. */
  repair(t: Assignment, text: string) {
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || !this.current(row,member) || row.hold || row.stopped ||
        t.status !== 'review' || row.repairs >= 2 || !row.members.every((m) => this.current(row,m)))
      throw Error('本轮不能继续自动修订，请核对授权或未解决的缺口。');
    const isCheck = member.role === 'check' && !!row.candidate && !row.issues.some((x) => x.includes('变化'));
    const toFix = isCheck ? member : row.members.find((m) => m.role === 'build')!;
    this.updateTarget(row,toFix,'只修正本轮核对缺口。' + text, isCheck ? row.candidate?.version.key : undefined);
    row.repairs++;
    row.issues = [];
    row.check = undefined;
    row.archived = [];
    if (!isCheck) { row.candidate = undefined; row.staged = []; }
    this.save(row);
    this.flush(row);
  }
  summary(t: Assignment): DeliveryProgress | undefined {
    const row = this.row(t);
    if (!row) return;
    if (row.members.some((m) => {
      const member = this.host.task(m.taskId);
      return !member || !this.host.allowed(member);
    })) return;
    const history = this.journal.history(row);
    const build = row.members.find((m) => m.role === 'build')!;
    return {
      id:row.id, version:row.version, required:row.required, priority:row.priority, excluded:row.excluded,
      initialGoal:row.initialGoal ?? row.requirement, label:t.dependency?.state === 'waiting' ?
        '等待前置成果' : t.dependency?.state === 'blocked' ? '前置成果已失效' : describePhase(row), roles:row.members.map(({role,state,plan,issue}) => ({role,state,plan,issue})),
      issues:row.issues.slice(0,8), retained:row.retained.map((file) => file.path),
      changes:history.map(({version,at,text}) => ({version,at,text})),
      partial:row.partial?.filter((file) => row.staged.some((s) => s.path === file.path &&
        s.items.some((item) => matchesRequestedFormat(item,file.path))))
        .map(({path,sessionId,version}) => ({path,sessionId,version})),
      preserved:row.retained.map(({path,sessionId,version}) => ({path,sessionId,version})),
      ...(row.check && !row.issues.length && row.archived.length && row.members.every((m) => m.state === 'verified') && {
        verified: { files:row.archived.length, pages:row.check.pdfs.reduce((n,doc) => n+doc.pageCount,0),
          footers:row.check.pdfs.flatMap((doc) => doc.footerPages), tests:row.check.receipts.length },
      }),
      report:history.flatMap((entry) => entry.archived.map((file) => ({
        version:entry.version,taskId:build.taskId,sessionId:build.sessionId,path:file.path,fileVersion:file.version,
      }))),
    };
  }
}
