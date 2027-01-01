import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { trackedFileIsClean } from './project-followup-git';
import { projectReplyMode } from './project-inputs';
import { voiceTurnId } from './personal-voice-contract';
import type { voiceProject } from './voice-project';
import { projectVersion } from '../tools/project-integration';
import { active } from './catalog';
import { parseVerification } from './verification-receipt';
import {
  classifyDeliveryChange, deliveryEditText, deliverySupportFile, explicitRework, inquiryOnly,
  matchesRequestedFormat, namedReturn, planRevision, type DeliveryChange, type DeliveryEdit,
} from './delivery-change';
import {
  archiveDeliveryVersion, assessJointDelivery, captureDeliveryVersion, compareDeliveryVersions,
  outdatedDeliveryCheck, projectTestRequirement, recordDeliveryCheck, type ArchivedDeliveryFile, type DeliveryActor, type DeliveryScope,
} from './delivery-evidence';
import {
  DeliveryJournal, describePhase, describePlan, priorityOutputItems, type DeliveryMember, type DeliveryProgress,
  type DeliveryRevision, type DeliveryRole, type DeliverySource, type PriorityDeliveryProof, type ScopedFile,
} from './delivery-journal';
import type { PiHost } from './host';
import type { Assignment } from './manager';
import { activeRework, type DeliveryRework } from './delivery-rework';
import { taskResultSummary } from './personal-failure';
import type { PersonalDecisionResponse, PersonalDecisionService } from './personal-decision-service';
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
      version: { type: 'integer', minimum: 1, description:'Required on every adopt, submit and conflict. Use the exact version from the current status.' },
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
  '用户说“先把其中一项做出来”只改变顺序。priority 先交后主动继续其余 required，不能据此结案，不需要询问是否取消其余项。只有已更新的 excluded 才移出交付。',
  '仅开发方用 op=submit 一并提交本版实际成果、修改的源码和测试，逐文件填写所属 items。指定格式必须有实际对应文件，源码不能替代。每个文件都需项目内写入、生成或核验回执。优先项可先交，仍要补齐其余交付。工具参数和格式错误由本会话修正，不用 conflict 或 ask_user 求助。',
  '测试方在收到 candidate 前只读准备并结束本轮，系统会在有成果时重新唤醒。收到独立复验通知后，在当前会话实际运行 run_tests、标准测试命令或逐项 verify_deliverable。不要改被测产物，不代开发方 submit。',
  '交付 PDF 时优先用 verify_deliverable 检查正文、页数、页脚和逐页摘录。对照源数据核对是否漏页、漏行或裁切，不能把仅在文件字节中找到字符串当作已显示。回归测试覆盖输入变化、分页、计算和导出行为。已有独立解析工具时不额外开发文件解析器，避免对内部对象编号和二进制偏移量做无关假设。',
  '项目要求页脚时，开发方提交前和测试方复验时都用 pdf.footers 逐页检查。文字出现在正文不代表位于页脚。若位置错误，请检查绝对和相对坐标，修复文件后按相同条件重验，不可删去失败条件。',
  '验收工作簿用 verify_deliverable 的 xlsxPreview=true 读取首张非隐藏表的行节选，对照源数据。留意截断、遗漏和公式未重算。证据充分就结束，不因可选的截图工具或系统编译环境缺失而反复尝试。',
  '修改已有文件用 edit，新建才用 write。每次 run_shell 都在新的隔离副本中执行。只使用项目相对路径，不要依赖前一次命令的临时目录，不要向项目写入临时检查脚本、缓存或调试材料。',
  '缩小范围时保留原工作，只从本次交付清单移出。发现共用代码或用户改动时先用 op=conflict 说明风险与相关 files，不得删除、回滚或重写冲突部分。面板决定仅约束本次范围，不授予任何额外权限。',
].join('\n');

interface Host {
  pi: PiHost;
  now(): number;
  owner(): string | undefined;
  suspended?(owner: string, matter: string): boolean;
  published?(owner: string, delegationId: string): boolean;
  task(id: string): Assignment | undefined;
  allowed(task: Assignment): boolean;
  decisionAllowed?(task: Assignment): boolean;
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
function outstandingItems(row: DeliveryRevision) {
  return (row.revisionOf?.items ?? row.required).filter(item=>!row.staged.some(file=>
    file.items.includes(item) && matchesRequestedFormat(item,file.path)));
}
function stagedItems(row: DeliveryRevision, path: string) {
  const file = row.staged.find((entry) => entry.path === path);
  if (!file) return [];
  const priority = priorityOutputItems(row.priority, file);
  return file.items.filter((item) => row.priority.includes(item)
    ? priority.includes(item) : matchesRequestedFormat(item, path));
}

/** A new instruction can retire the current submission. Keep already accessible
 * snapshots as copies, not as inputs that the next submission must overwrite. */
function resetSubmission(row: DeliveryRevision) {
  for (const archive of row.partial ?? []) {
    const items = stagedItems(row, archive.path);
    if (items.length && !row.retained.some((file) => file.version === archive.version))
      row.retained.push({ ...archive, items });
  }
  row.partial = undefined;
  row.staged = [];
  if (row.priorityStage) row.priorityStage.files = [];
  row.candidate = row.check = undefined;
}

function recordPriorityStage(row: DeliveryRevision, submitted: ScopedFile[]) {
  const stage = row.priorityStage;
  if (!stage || stage.otherSubmitted) return;
  // Once any other required item is submitted, even in the same call, the
  // earlier stage is fixed. Rework within this version cannot change the order.
  if (submitted.some((file) => file.items.some((item) =>
    !row.priority.includes(item) && matchesRequestedFormat(item, file.path)))) {
    stage.otherSubmitted = true;
    return;
  }
  const files = row.partial?.flatMap((archive) => {
    const file = row.staged.find(({ path }) => path === archive.path);
    const items = file ? priorityOutputItems(row.priority, file) : [];
    return items.length ? [{ ...archive, items }] : [];
  });
  if (files && row.priority.every((item) => files.some((file) => file.items.includes(item))))
    stage.files = files;
}

function matchingPriorityStage<T extends Pick<ArchivedDeliveryFile, 'path' | 'sha256'>>(
  row: DeliveryRevision,
  current: readonly T[],
) {
  const stage = row.priorityStage;
  if (!stage?.otherSubmitted || !stage.files.length) return;
  const expected = row.staged.flatMap((file) => {
    const items = priorityOutputItems(row.priority, file);
    return items.length ? [{ path: file.path, items }] : [];
  });
  if (!row.priority.every((item) => expected.some((file) => file.items.includes(item)))) return;
  const matched = [];
  for (const { path, items } of expected) {
    const final = current.find((file) => file.path === path);
    const prior = stage.files.find((file) => file.path === path && file.sha256 === final?.sha256 &&
      (!file.identity || row.candidate?.version.files.some((v) => v.path === path && v.identity === file.identity)) &&
      items.every((item) => file.items.includes(item)));
    if (!final || !prior) return;
    matched.push({ prior, final, items });
  }
  return matched;
}

function scope(row: DeliveryRevision): DeliveryScope {
  return { deliveryId: row.id, version: row.version, requirement: row.requirement,
    requiresProjectTests: row.requiresProjectTests ?? (row.initialVoice ? true : projectTestRequirement(row.initialGoal ?? row.requirement)) };
}
function typedRequirements(row:DeliveryRevision) {
  return [row.initialVoice ? undefined : row.initialGoal,
    voiceTurnId(row.source.requestId) ? undefined : row.source.text].filter((text):text is string=>!!text);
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
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const ownerText = (source: string) => source.replace(/[\u0000-\u001f]/g, ' ').slice(0, 600);
const changedPublicationFile = '交付前实际文件已被替换或移除，未覆盖任何变动。请确认保留当前文件的方式。';

function fileConflict(paths: string[], reason: string) {
  return { id:randomUUID(), paths, reason, pathScoped:true as const };
}

function isPathScoped(hold: DeliveryRevision['hold']) {
  return !!hold?.paths.length && hold.pathScoped === true;
}

function holds(row: DeliveryRevision) {
  return row.hold ? [row.hold,...(row.additionalHolds ?? [])] : [];
}

function addHold(row: DeliveryRevision, next: NonNullable<DeliveryRevision['hold']>) {
  if (!row.hold) { row.hold = next; return; }
  const blocked = new Set(holds(row).flatMap(item => item.paths.map(pathKey)));
  const paths = next.paths.filter(path => !blocked.has(pathKey(path)));
  if (!paths.length) return;
  (row.additionalHolds ??= []).push({...next,paths});
}

function frozenPaths(row: DeliveryRevision) {
  return [...new Set([
    ...holds(row).flatMap(hold => hold.paths),
    ...(row.lockedPaths ?? []),
    ...(row.revisionOf?.unchanged.map(file => file.path) ?? []),
    ...(row.excluded.length ? row.retained.filter(file =>
      !file.items?.length || file.items.some(item => row.excluded.includes(item))).map(file => file.path) : []),
  ])];
}

const pathKey = (path: string) => path.split(/[\\/]/).filter(part => part && part !== '.').join('/').normalize('NFC').toLowerCase();
const pathsOverlap = (a: string,b: string) => a === b || a.startsWith(b+'/') || b.startsWith(a+'/');

/** The card preserves originals; it never grants write access. Detect changes
 * without copying their contents into the board or following a symbolic link. */
function holdFileIdentity(workspace: string, path: string) {
  if (!safeReadTargetPath(path) || path.includes('\\')) return 'invalid';
  let target = workspace;
  const identity: string[] = [];
  for (const part of path.split('/')) {
    target = join(target,part);
    let stat;
    try { stat = lstatSync(target,{bigint:true,throwIfNoEntry:false}); }
    catch { return [...identity,'unreadable']; }
    if (!stat) return [...identity,'missing'];
    identity.push(`${stat.dev}:${stat.ino}`);
    if (stat.isSymbolicLink()) return [...identity,'link'];
    if (!stat.isDirectory()) return [...identity,`${stat.size}:${stat.ctimeNs}:${stat.mtimeNs}`];
  }
  return identity;
}

function scopedPath(workspace: string, path: string) {
  if (!safeReadTargetPath(path)) return;
  try {
    let existing = join(workspace,path);
    const missing: string[] = [];
    while (!lstatSync(existing,{throwIfNoEntry:false})) {
      missing.push(basename(existing));
      const parent = dirname(existing);
      if (parent === existing) return;
      existing = parent;
    }
    const actual = realpathSync.native(existing);
    const resolved = relative(workspace,join(actual,...missing.reverse()));
    if (!safeReadTargetPath(resolved)) return;
    const stat = lstatSync(actual,{bigint:true});
    if (missing.length ? !stat.isDirectory() : !stat.isDirectory() && !stat.isFile()) return;
    return { keys:[pathKey(path),pathKey(resolved)], identity:missing.length ? undefined : `${stat.dev}:${stat.ino}` };
  } catch { /* An unresolved path cannot establish that a write is independent. */ }
}

function independentPaths(workspace: string, paths: readonly string[] | undefined, locked: readonly string[]) {
  if (!locked.length) return true;
  if (!Array.isArray(paths) || !paths.length) return false;
  const forbidden = locked.map(path => scopedPath(workspace,path));
  if (forbidden.some(path => !path)) return false;
  return paths.every(path => {
    const proposed = scopedPath(workspace,path);
    return proposed && forbidden.every(frozen => frozen &&
      (!proposed.identity || proposed.identity !== frozen.identity) &&
      proposed.keys.every(key => frozen.keys.every(other => !pathsOverlap(key,other))));
  });
}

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
  forgetMatters(owner: string, matters?: ReadonlySet<string>) { this.journal.forget(owner, matters); }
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
        this.host.suspended?.(row.owner, row.matter) ||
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
      reworkItems: row.revisionOf?.items,
      ...(member.candidateKey && { candidate: row.candidate?.version.files.map(({ path, sha256 }) => ({ path, sha256 })) }),
    };
    // Keep the chat, quotes and task-board preview readable. The structured turn
    // context travels through Pi separately and is not the delegating user's text.
    const context = [
      '先用 delivery_progress 查询并采用本版计划。' + JSON.stringify(payload),
      member.correction && !member.plan && '这次补做是一轮新的执行，即使版本号未变也要重新用 op=adopt 提交本轮计划。仅在 status 为 adopted 后方可操作。',
      row.priority.length>0 && !check && '优先项完成并核实后用 op=submit 暂存，继续完成其他 required。只有 excluded 是本次不交付的内容。',
      '依据本版交付项、本人明确条件、项目说明、实际数据和既有测试。助理派工中的实现建议不能新增验收条件，最新改向优先。优先级只影响顺序，未排除的交付项仍须完成。',
      !check && '将改动限定在必要的实现、回归和实际交付件。已有文件用 edit，保留用户的改动和原始资料。',
      member.candidateKey && member.plan && '同一版本的独立测试计划继续有效，仅验收本轮刚收到的文件。之前的核验结果不能复用。',
      check && '收到当前版本的实际成果后再独立复验。不得用旧结果验收，复验时不能改动项目。',
      scope(row).requiresProjectTests && '本人明确要求跑测试。开发方自测后提交，独立测试方收到候选文件后必须在当前项目版本实际执行回归，单独的文件核验不能替代测试。',
      row.hold && (isPathScoped(row.hold)
        ? '共用改动仍待本人决定。已采用本版的开发方可用 write 或 edit 准备独立文件。先查 status 的 readOnlyPaths，待决定前不提交成果。'
        : '待本人决定期间保持原文件，只读准备。'),
      row.revisionOf && (row.revisionOf.items.length
        ? '只返工 ' + row.revisionOf.items.join('、') + '。其余原件保持只读，由系统回读后一并交给测试方。开发只提交返工项，独立复验仍覆盖全部 required。'
        : '本版只保留原交付中未退回的成果。请核对原件后只读提交，整体验收。'),
      row.lockedPaths?.length && '以下原文件只读。' + JSON.stringify(row.lockedPaths),
      row.resolution && '本次决定不能扩大权限。' + JSON.stringify(row.resolution),
    ].filter(Boolean).join('\n');
    const personal = row.source.sessionId === row.owner && row.source.mode !== 'panel';
    const revision = personal ? row.source.personalBrief : row.source.text;
    const text = [
      '第 ' + row.version + ' 版 · ' + (check ? member.candidateKey ? '独立复验' : '独立测试' : '开发'),
      goal,
      describePlan(row),
      !personal && (row.source.kind === 'scope' || row.source.kind === 'priority') && '本版用户要求　' + row.source.text,
      member.candidateKey && '开发已提交成果，请按本版范围复验。',
      row.hold && '共用改动待确认，先保留原文件。',
      row.lockedPaths?.length && '保留原文件　' + row.lockedPaths.join('、'),
      row.resolution && '处理决定　' + row.resolution,
      row.source.kind === 'rework' && revision && '返工要求　' + revision,
      member.correction,
    ].filter(Boolean).join('\n');
    return {text,context};
  }
  register(id: string, owner: string, requestId: string, entryId: string, input: string,
        original: string[], builder: Assignment, checker: Assignment, voice?:ReturnType<typeof voiceProject>) {
    if (voiceTurnId(requestId) && (!voice?.development || voice.mode==='reply'))
      throw Error('请明确列出本轮用户要求的交付项。');
    if (builder.matterId !== checker.matterId || builder.sessionId === checker.sessionId ||
        builder.workspace !== checker.workspace || builder.delegationId !== requestId || checker.delegationId !== requestId)
      throw Error('开发与独立测试必须属于本轮同一事项和同一项目。');
    const at = this.host.now();
    const row: DeliveryRevision = {
      id, owner, matter: builder.matterId, delegationId: requestId, version: 1, updated: at,
      original, required: original, priority: [], excluded: [],
      source: { requestId, sessionId: owner, entryId, at, mode: 'followUp', kind: 'initial', text: ownerText(input) },
      requirement: ownerText(input), initialGoal: ownerText(input),
      ...(voice && {initialVoice:true}),
      requiresProjectTests: voice ? voice.tests ?? true : projectTestRequirement(input),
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
    if (this.host.suspended?.(row.owner, row.matter)) return;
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
      const initial = !task.current;
      const { text, context } = this.instruction(row, member, initial ? task.goal : undefined);
      member.instructionHash = digest(text);
      this.save(row);
      try {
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
      if (row.owner !== this.host.owner() || row.stopped || this.host.suspended?.(row.owner, row.matter)) continue;
      for (const receipt of this.journal.pendingInputs(row.id)) {
        if (!receipt.entryId) continue;
        const task = this.host.task(String(receipt.task));
        if (!task || task.sessionId !== receipt.sid || !this.host.allowed(task)) continue;
        const message = this.host.pi.view(task.sessionId).messages.find((m) => m.id === receipt.entryId);
        if (message?.role === 'user' && !message.taskOrigin)
          this.consumed(task,String(receipt.id),message.id,message.text,receipt.mode === 'steer' ? 'steer' : 'followUp');
      }
      if (this.journal.get(row.id) !== row) continue;
      if (row.archived.length) {
        this.recheckLegacy(row);
        continue;
      }
      for (const member of row.members) {
        if (!['pending','sent','unknown'].includes(member.state)) continue;
        const receipt = this.journal.receipt(member.commandId,member.sessionId);
        const task = this.current(row,member);
        if (task && receipt?.entryId) {
          const message = this.host.pi.view(task.sessionId).messages.find((m) => m.id === receipt.entryId);
          if (message && this.instructionReceived(member, message) && member.runId === task.current &&
              this.journal.commandState(member.commandId,member.sessionId) === 'consumed') {
            this.received(row,member,message.id);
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
  private instructionReceived(member: DeliveryMember, entry: Message) {
    return entry.role === 'user' && entry.taskOrigin === 'assistant' && !entry.priorWorkspace &&
      !!member.instructionHash && digest(entry.text) === member.instructionHash;
  }
  private pairBinding(row: DeliveryRevision) {
    return digest(JSON.stringify([row.owner,row.id,row.matter,row.version,row.delegationId,
      row.members.map(m => {
        const task = this.host.task(m.taskId);
        return [m.role,m.taskId,m.sessionId,task?.authority,task?.projectParticipation?.token,
          this.host.pi.catalog.sessions.get(m.sessionId)?.permission];
      })]));
  }
  private editable(row: DeliveryRevision, origin?: Assignment, order = 0) {
    return row.members.length === 2 && row.members.every(m => {
      const earlier = order && this.journal.pendingInputs(row.id).some(input =>
        input.task === m.taskId && Number(input.ordinal) < order && input.authority === this.host.task(m.taskId)?.authority);
      const task = this.current(row,m,origin?.id !== m.taskId && !earlier);
      return task && m.state !== 'suspended' && task.delegationId === row.delegationId &&
        !task.inputWait && (!this.host.eligible || this.host.eligible(task));
    });
  }
  private canReturn(row: DeliveryRevision) {
    return !!row.archived.length && !!row.candidate && row.members.every(m => m.state === 'verified') &&
      !!this.host.published?.(row.owner,row.delegationId);
  }
  validateEdit(t: Assignment, edit: DeliveryEdit, text: string) {
    const row = this.row(t);
    if (!row || !this.editable(row) || this.journal.pendingInputs(row.id).length ||
        row.members.some(m => ['unknown','failed'].includes(m.state)) ||
        deliveryEditText(row, edit) !== text || (edit.kind === 'rework' && !this.canReturn(row)))
      throw Error('本版交付或分工已变化，请核对当前版本和授权后再提交。');
  }
  expect(t: Assignment, requestId: string, text: string, edit?: DeliveryEdit) {
    const row = this.row(t);
    if (!row || row.stopped) return;
    this.journal.expect(row.id, t.sessionId, t.id, t.authority, requestId, this.host.now(), {
      hash:digest(text.trim()), pair:this.pairBinding(row),
      ...(edit && {edit:{id:edit.id, version:edit.version, kind:edit.kind, items:edit.items}}),
    });
  }
  forget(requestId: string, sessionId: string) {
    this.journal.forgetCommand(requestId,sessionId);
  }
  private received(row: DeliveryRevision, member: DeliveryMember, entryId: string) {
    member.entryId = entryId;
    // Adopting a plan belongs to one requirement version. Receiving the
    // candidate is a new, stricter read-only command, not a new requirement.
    // No earlier check or tool receipt crosses this entry boundary.
    member.state = member.role === 'check' && member.plan && member.candidateKey &&
      member.candidateKey === row.candidate?.version.key ? 'adopted' : 'received';
  }
  /** Pi emitted the authored entry and committed the exact request, including queued follow-ups. */
  consumed(t: Assignment, requestId: string, entryId: string, text: string, mode: Mode) {
    const row = this.row(t);
    if (!row || row.stopped || !entryId) return;
    const member = row.members.find((m) => m.taskId === t.id)!;
    const receipt = this.journal.receipt(requestId,t.sessionId);
    if (receipt?.entryId !== entryId || receipt.mode !== mode ||
        this.journal.commandState(requestId,t.sessionId) !== 'consumed') return;
    const recorded = this.host.pi.view(t.sessionId).messages.find((m) => m.id === entryId);
    if (!recorded || recorded.text !== text) return;
    if (member.commandId === requestId && (member.state === 'sent' || member.state === 'unknown') &&
        this.instructionReceived(member,recorded) && this.current(row, member) && t.current === member.runId) {
      this.received(row,member,entryId);
      this.save(row);
      return;
    }
    const direct = this.journal.direct(row.id, t.sessionId, t.id, requestId);
    if (!direct || recorded.role !== 'user' || recorded.taskOrigin || recorded.priorWorkspace ||
        digest(recorded.text) !== direct.hash || this.journal.seen(row.id,requestId)) return;
    const order = this.journal.order(requestId);
    // A newer steer in the other session can already have invalidated this
    // authority. Keep the older intent visible until the newer receipt resolves
    // so a restore-to-original instruction is not mistaken for a no-op.
    if (order && direct.pair !== this.pairBinding(row) &&
        this.journal.pendingInputs(row.id).some(input => Number(input.ordinal) > order)) return;
    if (!order || direct.authority !== t.authority || !this.current(row,member,false) ||
        order < (row.source.order ?? 0) || direct.pair !== this.pairBinding(row)) {
      this.forget(requestId,t.sessionId);
      return;
    }
    // Commands from two different workers can be consumed in reverse order. If an
    // earlier change is still in flight, an explicit restoration is meaningful even
    // when the old visible state happens to show the original set already.
    const older = this.journal.pendingInputs(row.id).some((input) => Number(input.ordinal) < order);
    const restore = older ? classifyDeliveryChange(text,row.original,[]) : undefined;
    const change = direct.edit ?? classifyDeliveryChange(text,row.original,row.required) ??
      (this.canReturn(row) ? namedReturn(text,row.required) : undefined) ??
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
        if (!row.archived.length && member.role === 'build') resetSubmission(row);
      }
      this.save(row);
      return;
    }
    if (!this.editable(row,t,order) || (change.kind === 'rework' && !this.canReturn(row))) {
      this.forget(requestId,t.sessionId);
      return;
    }
    if (mode === 'followUp') {
      t.authority++;
      t.wake = undefined;
    }
    this.revise(row, change, {requestId, sessionId: t.sessionId, entryId, mode, kind: change.kind,
      at: this.host.now(), order, text: direct.edit ? text : ownerText(text)}, t);
  }
  /** A Personal rework has to name an existing task and have a *new* live user turn. */
  rework(t: Assignment, requestId: string, entryId: string, text: string, personalBrief?: string,
         voice?:ReturnType<typeof voiceProject>) {
    const row = this.row(t);
    const pi = this.host.pi;
    if (!row || !this.editable(row) || !entryId || !text.trim() || this.journal.seen(row.id,requestId) ||
        this.journal.commandState(requestId,row.owner) !== 'consumed' || pi.catalog.internal(requestId,row.owner) ||
        pi.currentRequestId(row.owner) !== requestId || pi.currentUserEntryId(row.owner) !== entryId ||
        pi.currentInput(row.owner) !== text || pi.projectQuestionSource(row.owner,requestId,entryId)?.text !== text)
      throw Error('返工必须关联原始交付，且不能重复提交。');
    const instruction = voice?.change;
    const change = voiceTurnId(requestId) ? instruction && {kind:instruction.kind,items:instruction.items ?? [...row.required]} :
      classifyDeliveryChange(text, row.original, row.required) ?? (this.canReturn(row) ? namedReturn(text,row.original) : undefined);
    if (voiceTurnId(requestId) ? !instruction || voice?.mode==='reply' ||
        (instruction.kind==='rework' && instruction.items && !this.canReturn(row)) :
        !change && !explicitRework(text))
      throw Error('未确认当前版本返工要求。普通追问仅查看交付记录。');
    this.revise(row, change ?? { kind:'rework', items:[...row.required] },
      { requestId, sessionId:row.owner, entryId, mode:'steer', at:this.host.now(),
        kind:change?.kind ?? 'rework', order:this.journal.order(requestId), text:ownerText(text),
        ...(personalBrief && {personalBrief}) },undefined,undefined,voice?.tests);
  }
  /** A direct Personal panel action uses the archived file association, never
   * a model-chosen item list or a guessed format. No fake chat turn is recorded. */
  reworkDelivery(t: Assignment, job: DeliveryRework, text: string) {
    const row = this.row(t);
    const file = row?.staged.find(f => f.path === job.file?.path);
    if (!row || !file || file.items.length !== 1 || !this.editable(row) || !this.canReturn(row) ||
        row.hold || this.journal.pendingInputs(row.id).length || this.journal.seen(row.id, job.delegationId) ||
        row.candidate?.producer.taskId !== t.id || row.candidate.producer.runId !== job.previous.runId ||
        !row.archived.some(f => f.path === file.path && f.version === job.target.version &&
          f.sessionId === t.sessionId && f.runId === t.current))
      throw Error('该文件的原交付归属或授权发生变化，请核对当前版本和共用范围。');
    this.revise(row, { kind:'rework', items:file.items }, {
      kind:'rework', mode:'panel', requestId:job.delegationId, sessionId:row.owner,
      entryId:job.previous.reportId, at:this.host.now(), text,
    }, undefined, job);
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
        const producer = row.candidate?.producer ?? actor(task);
        const [archived] = archiveDeliveryVersion(this.host.pi.catalog.db,scope(row),producer,current);
        next.retained.push({...archived,items:[...names]});
      } catch {
        issues.add(path);
      }
    }
    if (issues.size) addHold(next,fileConflict([...issues],
      '有共用、归属不明或已被编辑的文件。原文件未移除，交付范围已调整。独立检查可以继续。'));
  }
  /** A partial return pins the other items to the last delivery, never to
   * whatever happens to exist at the path when the next submit arrives. */
  private prepareReturn(row: DeliveryRevision, next: DeliveryRevision, items: string[], onlyPath?: string) {
    const unchanged: NonNullable<DeliveryRevision['revisionOf']>['unchanged'] = [];
    const shared: string[] = [];
    for (const file of row.staged) {
      const kept = onlyPath && file.path !== onlyPath ? file.items : file.items.filter(item => !items.includes(item));
      if (!kept.length) continue;
      const prior = row.candidate?.version.files.find(v => v.path === file.path);
      if (!prior || !row.archived.some(v => v.path === file.path && v.sha256 === prior.sha256))
        throw Error('原版归档与交付清单不一致。');
      if (kept.length !== file.items.length) shared.push(file.path);
      unchanged.push({ path:file.path, items:kept, sha256:prior.sha256, identity:prior.identity });
    }
    next.revisionOf = { version:row.version, items:[...items], unchanged };
    if (shared.length) next.hold = fileConflict(shared,'返工项与已验收项使用同一文件。请决定如何保留原件并单独修订。');
  }
  private revise(row: DeliveryRevision, change: DeliveryChange, source: DeliverySource, origin?: Assignment,
      rework?: DeliveryRework, voiceTests?:boolean) {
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
      source, ...plan, lockedPaths:row.lockedPaths, separateFrom:row.separateFrom, initialGoal:row.initialGoal, requirement: describePlan(plan) + (change.kind === 'rework' ? ' ' + source.text : ''),
      ...(row.initialVoice && {initialVoice:true}),
      requiresProjectTests: rework ? scope(row).requiresProjectTests :
        voiceTurnId(source.requestId) ? voiceTests ?? scope(row).requiresProjectTests ?? true :
        projectTestRequirement(source.text) ?? scope(row).requiresProjectTests,
      archived: [], retained: [...row.retained], staged: [], issues: [], repairs: 0,
    };
    if (members.every((member) => member.state !== 'suspended')) {
      if (change.kind === 'rework' && row.archived.length) this.prepareReturn(row,next,change.items,rework?.file?.path);
      else if (row.revisionOf && !row.archived.length) {
        const unchanged = row.revisionOf.unchanged.map(file => ({
          ...file, items:file.items.filter(item => next.required.includes(item)),
        })).filter(file => file.items.length);
        next.revisionOf = { version:row.revisionOf.version, unchanged,
          items:next.required.filter(item => !unchanged.some(file =>
            file.items.includes(item) && matchesRequestedFormat(item,file.path))) };
      }
      this.retain(row,next);
    }
    for (const prior of holds(row)) addHold(next,{ ...prior, id:randomUUID() });
    // Supersede every affected approval, check and wake before any new send. A stale worker
    // cannot receive a new acceptance by reusing a previous run or background wake.
    this.host.pi.catalog.atomic(() => {
      for (const member of members) {
        const t = this.host.task(member.taskId);
        if (!t || member.state === 'suspended') continue;
        t.delegationId = next.delegationId;
        t.deliveryRework = rework;
        const run = t.runs.find((candidate) => candidate.id === t.current);
        if (run && active(this.host.pi.catalog.get(t.sessionId))) run.delegationId = next.delegationId;
        t.personalReview = t.checkedScope = t.acceptedVersion = undefined;
        t.authority = member.authority;
        t.checked = t.checkedDelivery = t.lastWakeKey = t.pendingRejection = undefined;
        t.wake = undefined;
        t.revisions = 0;
        t.runOutputPaths = undefined;
        this.host.notify(t);
      }
      this.save(next);
      if (origin) this.forget(source.requestId,origin.sessionId);
    });
    this.host.invalidate(next.owner,next.matter);
    if (next.hold) this.publish(next);
    this.flush(next);
  }
  private publish(row: DeliveryRevision) {
    const service = this.decisions;
    if (!service) return;
    for (const hold of holds(row)) {
      const current = () => this.decisions === service && this.journal.get(row.id) === row &&
        holds(row).includes(hold) && !row.stopped && row.members.every(member => {
          const task = this.current(row,member);
          return !!task && member.state !== 'suspended' && task.delegationId === row.delegationId &&
            (!member.runId || member.runId === task.current) && this.host.decisionAllowed?.(task) !== false;
        });
      service.publish({
        ownerId:row.owner, key: 'delivery.' + row.id + '.' + row.version + '.' + hold.id,
        matterId:row.matter, title:'确认共用改动的处理方式',
        detail: (describePlan(row) + '\n' + hold.reason + '\n' + hold.paths.join('、')).slice(0,7500),
        binding: () => JSON.stringify([
          row.version, row.delegationId,
          row.members.map(member => {
            const task = this.host.task(member.taskId)!;
            const session = this.host.pi.catalog.get(member.sessionId);
            return [task.id,task.current,member.commandId,member.authority,task.projectParticipation?.token,
              session.permission,session.effectEpoch,task.noTerminal,task.replyOnly];
          }),
          hold.paths.map(path => holdFileIdentity(this.host.task(row.members[0].taskId)!.workspace,path)),
        ]),
        impact: () => ({
          kind:'conflict', version:row.version, paths:hold.paths,
          blockedSteps:row.members.map(member => ({
            title:this.host.task(member.taskId)!.title,
            statusLabel:member.role === 'build' ? '暂停共用改动与提交' : '等待本版成果再验收',
          })),
          independentSteps:row.members.flatMap(member => {
            const task = this.host.task(member.taskId)!;
            if (member.state !== 'adopted' || !active(this.host.pi.catalog.get(member.sessionId))) return [];
            if (member.role === 'build' && this.canPrepareFiles(row,member,task))
              return [{title:task.title,statusLabel:'可准备不涉及共用路径的文件'}];
            if (member.role === 'check' && this.canAct(task,'execute','run_tests'))
              return [{title:task.title,statusLabel:'可继续独立检查'}];
            return [];
          }),
          rejectEffect:'停止本次联合交付，保留原件和已有进度。',
          supplementEffect:'按补充要求继续，原件仍受保护。其他待处理的选择保留。',
        }),
        choices: [
          {id:'preserve',label:'保留共用部分',detail:'仅调整交付内容，不删除原文件，不覆盖个人编辑。'},
          {id:'isolate',label:'另存独立版本',detail:'在新的文件中完成，保留共用文件原状。'},
        ],
        allowSupplement:true, allowReject:true, current,
        receipt: answer => answer.kind === 'reject' ? '已结束本次联合交付，原文件保留。'
          : row.hold ? '已记录这项选择，其他共用改动仍待决定。' : '已记录选择，原文件保持只读。',
        resolve: answer => {
          if (!current()) throw Error('本次决定已经过期。');
          this.saveChoice(row,hold,answer);
          if (row.stopped) {
            for (const member of row.members) {
              const task = this.host.task(member.taskId);
              if (task) this.host.stop(task);
            }
          } else if (!row.hold) this.flush(row);
        },
      });
    }
  }
  /** Save all new command identities and authorizations before dispatch. A
   * rolled-back transaction must leave the very same card usable. */
  private saveChoice(row: DeliveryRevision, hold: NonNullable<DeliveryRevision['hold']>, answer: PersonalDecisionResponse) {
    const before = {
      ...row, stopped:row.stopped, resolution:row.resolution, additionalHolds:row.additionalHolds,
      lockedPaths:row.lockedPaths, separateFrom:row.separateFrom,
    };
    const prior = row.members.map(member => {
      const task = this.host.task(member.taskId)!;
      const {authority,checked,checkedDelivery,wake,updated} = task;
      return {task,fields:{authority,checked,checkedDelivery,wake,updated}};
    });
    try {
      this.host.pi.catalog.atomic(() => {
        if (answer.kind === 'reject') {
          row.hold = undefined;
          row.additionalHolds = undefined;
          row.stopped = '已停止冲突分工，所有原文件保留';
          this.save(row);
          return;
        }
        const resolution = answer.kind === 'supplement' ? ownerText(answer.text) :
          answer.choiceId === 'preserve' ? '保留共用部分，只调整本版入口。' :
          answer.choiceId === 'isolate' ? '另存独立版本，保留原文件。' : undefined;
        if (!resolution) throw Error('请选择有效处理方式。');
        const remaining = holds(row).filter(item => item !== hold);
        const note = (remaining.length || row.resolution ? hold.paths.join('、')+'　' : '') + resolution;
        row.resolution = [row.resolution,note].filter(Boolean).join('\n');
        row.lockedPaths = [...new Set([...(row.lockedPaths ?? []),...hold.paths])];
        if (answer.kind === 'choice' && answer.choiceId === 'isolate')
          row.separateFrom = [...new Set([...(row.separateFrom ?? []), ...hold.paths])];
        row.hold = remaining[0];
        row.additionalHolds = remaining.length > 1 ? remaining.slice(1) : undefined;
        if (!row.hold) {
          row.retained = [...row.retained];
          if (row.priorityStage) row.priorityStage = {...row.priorityStage};
          resetSubmission(row);
          row.members = row.members.map(member => {
            const task = this.host.task(member.taskId)!;
            task.authority++;
            task.checked = task.checkedDelivery = undefined;
            task.wake = undefined;
            this.host.notify(task);
            return target(task,member.role);
          });
        }
        this.save(row);
      });
    } catch (error) {
      Object.assign(row,before);
      for (const {task,fields} of prior) Object.assign(task,fields);
      throw error;
    }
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
    if (holds(row).some(hold => !isPathScoped(hold))) return false;
    return independentPaths(t.workspace, paths, frozenPaths(row));
  }
  /** A managed edit to a pre-existing file must preserve the user's uncommitted work.
   * A prior write by THIS exact task is distinguishable from a later edit by the user. */
  checkEdit(t: Assignment, target: string | undefined, before: string | undefined) {
    const row = this.row(t);
    if (!row || row.stopped || !target || typeof before !== 'string') return false;
    const path = relative(t.workspace,target);
    if (!safeReadTargetPath(path) || !(row.hold ? this.canAct(t,'write','edit',[path]) : this.canPublishPaths(t,[path])))
      return false;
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
        const repository = lstatSync(join(t.workspace,'.git'),{throwIfNoEntry:false});
        if (!repository && !row.hold) return true;
        if (repository && !t.noTerminal && !t.runNoTerminal && trackedFileIsClean(t.workspace,path)) return true;
      } catch { /* An unverifiable baseline requires a separate copy. */ }
    }
    if (row.hold) return false;
    row.hold = fileConflict([path],'这份文件有其他改动或无法核实基线，原件未改动。请选择如何在保留原件的前提下继续。');
    this.save(row);
    this.publish(row);
    return false;
  }
  private canPrepareFiles(row: DeliveryRevision, member: DeliveryMember, t: Assignment) {
    if (!row.hold || !holds(row).every(isPathScoped) || row.stopped || row.candidate || row.archived.length ||
        member.role !== 'build' || member.state !== 'adopted' || !member.entryId || member.candidateKey ||
        t.replyOnly || t.inputWait || !active(this.host.pi.catalog.get(t.sessionId))) return false;
    if (typedRequirements(row).some(text => projectReplyMode(text) === 'reply')) return false;
    const entryId = this.host.pi.currentUserEntryId(t.sessionId);
    const authored = entryId && this.host.pi.view(t.sessionId).messages.find(message =>
      message.id === entryId && message.role === 'user' && !message.taskOrigin && !message.priorWorkspace &&
      !message.materials?.length);
    return !authored || projectReplyMode(authored.text) !== 'reply';
  }
  canResolveCandidate(t: Assignment, paths: readonly string[]) {
    const row = this.row(t);
    const member = row?.members.find(m => m.taskId === t.id);
    return !!row && !!member && this.current(row,member) === t && member.role === 'build' &&
      member.state !== 'suspended' && !row.candidate && !row.hold && this.canPublishPaths(t,paths);
  }
  canAct(t: Assignment, risk: string | undefined, tool?: string, paths?: readonly string[]) {
    if (!t.deliveryId) return true;
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || !this.current(row,member) || member.state !== 'adopted' || t.current !== member.runId)
      return false;
    // Frozen shared changes never confer new authority. Pure tests can proceed in an independent session.
    if (risk === 'external' || risk === 'delete') return false;
    if (t.localInquiry || this.host.pi.currentRequestId(t.sessionId) !== member.commandId) return false;
    if (risk === 'write' && (tool === 'write' || tool === 'edit')) {
      if (!this.canPublishPaths(t,paths)) return false;
      if (row.hold) return this.canPrepareFiles(row,member,t);
    }
    if (row.hold || member.candidateKey || (member.role === 'build' && row.candidate))
      return member.role === 'check' && risk === 'execute' && (tool === 'run_tests' || tool === 'run_shell');
    return true;
  }
  private updateTarget(row: DeliveryRevision, m: DeliveryMember, correction: string, checkKey?: string) {
    const task = this.current(row,m);
    if (!task) throw Error('分工归属已变化。');
    const plan = checkKey && m.role === 'check' && m.runId === task.current &&
      (m.state === 'adopted' || m.state === 'verified') ? m.plan : undefined;
    task.authority++;
    task.checked = task.checkedDelivery = task.lastWakeKey = undefined;
    task.personalReview = undefined;
    task.acceptedVersion = undefined;
    task.wake = undefined;
    Object.assign(m,target(task,m.role),{ entryId:undefined, plan, runId:undefined, correction,
      candidateKey:checkKey, issue:undefined });
    this.host.notify(task);
  }
  private submit(row: DeliveryRevision, member: DeliveryMember, t: Assignment, raw: unknown) {
    if (member.role !== 'build' || member.state !== 'adopted' || row.hold)
      throw Error('仅已采用本版要求且没有冲突的开发分工可以提交成果。');
    const files = parseFiles(raw, row.required);
    const unchanged = row.revisionOf?.unchanged ?? [];
    const selected = activeRework(t)?.file;
    if (selected && (files.length !== 1 || files[0].path !== selected.output ||
        !sameItems(files[0].items, row.revisionOf?.items)))
      throw Error('局部返工只提交指定的修订副本，原文件和其他成果由系统核对。');
    if (row.separateFrom?.length) {
      const outputs = files.filter(file => !unchanged.some(old => old.path === file.path) &&
        file.items.some(item => matchesRequestedFormat(item, file.path))).map(file => file.path);
      if (outputs.length && !independentPaths(t.workspace, outputs, row.separateFrom))
        throw Error('本人已要求另存独立版本，请保留原件并提交新的成果路径。');
    }
    if (row.revisionOf && files.some(file => {
      const pinned = unchanged.find(old => old.path === file.path);
      return pinned ? !sameItems(pinned.items,file.items) :
        file.items.some(name => !row.revisionOf!.items.includes(name)) || !this.canPublishPaths(t,[file.path]);
    })) throw Error('未退回的原件保持只读，不能改作返工成果。');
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
    for (const {path,items} of unchanged) indexed.set(path,{path,items});
    for (const file of files) indexed.set(file.path,file);
    // Retire provisional drafts only when this submission provides their actual formats.
    // Their archived bytes and workspace files are left intact. Never silently drop a file
    // explicitly included in this submission or change the scope of an earlier final product.
    const replaced = new Set<string>();
    const support = (path: string) => deliverySupportFile(path,row.excluded,typedRequirements(row).join('，'));
    for (const [path, previous] of indexed) {
      if (unchanged.some(file => file.path === path) || files.some((file) => file.path === path) || support(path) ||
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
    if (unchanged.some(old => !stagedVersion.files.some(file =>
        file.path === old.path && file.sha256 === old.sha256 && file.identity === old.identity)))
      throw Error('未退回的成果已变化，请先核对原版。');
    if (stagedVersion.problems.length) throw Error('阶段成果已变更，须按当前版本重新提交。');
    // A supplemental submission must not rotate the link to a file that has
    // already been handed out, or silently carry forward a replacement.
    const snapshots = new Map<string, NonNullable<DeliveryRevision['partial']>[number]>();
    for (const prior of row.partial ?? []) {
      if (!row.staged.length || replaced.has(prior.path)) continue;
      const current = stagedVersion.files.find((file) => file.path === prior.path);
      if (current && prior.sessionId === t.sessionId &&
          prior.identity === current.identity && prior.sha256 === current.sha256)
        snapshots.set(prior.path, prior);
      else if (!files.some((file) => file.path === prior.path))
        throw Error('阶段成果已变更，须按当前版本重新提交。');
    }
    if (!ready) {
      const before = {
        partial: row.partial, staged: row.staged, updated: row.updated,
        priorityStage: row.priorityStage && { ...row.priorityStage },
      };
      try {
        this.host.pi.catalog.atomic(() => {
          const pending = stagedVersion.files.filter((file) => !snapshots.has(file.path));
          if (pending.length) {
            const added = archiveDeliveryVersion(this.host.pi.catalog.db, scope(row), actor(t),
              stagedVersion, pending.map((file) => file.path));
            for (const file of added)
              snapshots.set(file.path, { ...file, identity: pending.find((v) => v.path === file.path)!.identity });
          }
          row.partial = stagedVersion.files.map((file) => snapshots.get(file.path)!);
          row.staged = staged;
          recordPriorityStage(row, files);
          this.save(row);
        });
      } catch (error) {
        Object.assign(row, before);
        throw error;
      }
      return;
    }
    const draft = staged.find((file) => !file.items.some((item) => matchesRequestedFormat(item,file.path)) && !support(file.path));
    if (draft) throw Error('请从本次 submit 清单排除不匹配的文件 ' + draft.path +
      '，保留原件。提交对应格式的实际成果及配套源码与测试即可，不需要用户决定。');
    if (row.candidate && compareDeliveryVersions(row.candidate.version,stagedVersion) &&
        JSON.stringify(row.staged) === JSON.stringify(staged)) return;
    const tester = row.members.find((m) => m.role === 'check')!;
    this.updateTarget(row,tester,'依据实际文件验证本版交付。',stagedVersion.key);
    row.partial = undefined;
    row.candidate = { version:stagedVersion, producer:actor(t) };
    row.check = undefined;
    row.issues = [];
    row.staged = staged;
    recordPriorityStage(row, files);
    this.save(row);
    this.flush(row);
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
    if (args.op !== 'status' && args.version === undefined)
      throw Error('缺少必填的 version。请查 status，并将当前数字版号和原参数一起提交。');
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
      const paths = parseFiles(args.files,row.original).map(file => file.path);
      const previous = holds(row).length;
      addHold(row,fileConflict(paths,'分工发现共用改动风险，原文件保留。' +
        (typeof args.plan === 'string' ? ownerText(args.plan) : '')));
      if (holds(row).length !== previous) {
        this.save(row);
        this.publish(row);
      }
    } else if (args.op !== 'status') throw Error('未知交付操作。');
    const missing = member.role==='build' ? outstandingItems(row) : [];
    const next = row.stopped ? undefined
      : member.state==='received' ? '本轮还未采用计划。请先用 op=adopt，按当前 version、全部 required 和处理方案提交。'
      : row.hold ? (this.canPrepareFiles(row,member,t)
        ? '可用 write 或 edit 准备独立文件。保留 readOnlyPaths 中的原文件，待本人决定后再提交。' : undefined)
      : member.role==='build' && member.state==='adopted' && row.staged.length && missing.length
      ? '目前仅暂存部分成果，尚未交给测试方。请继续生成未交付格式的实际文件，核验后用 op=submit 补交。不要等待测试方代为生成。'
      : undefined;
    return { role:member.role, version:row.version, required:row.required, excluded:row.excluded, priority:row.priority,
      ...(missing.length && {missingFormats:missing}), ...(next && {next}),
      requiresProjectTests:scope(row).requiresProjectTests,
      status:member.state, blocked:!!row.hold, resolution:row.resolution,
      readOnlyPaths:frozenPaths(row),
      ...(row.revisionOf && { reworkItems:row.revisionOf.items, previousVersion:row.revisionOf.version }),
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
        const missing = outstandingItems(row);
        row.issues = [row.candidate ? '分工尚未确认本版要求或执行轮不匹配。'
          : '开发尚未提交覆盖本版全部交付项的成果。' +
            (missing.length ? '仍须由开发方交付 ' + missing.join('、') + '。' : '') +
            (row.priority.length ? '本人仅调整了顺序，所有 required 都须交付。' : '') +
            '只需协调开发方一次，系统会自动安排复验。'];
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
  priorityProof(t: Assignment): PriorityDeliveryProof | undefined {
    const row = this.row(t);
    if (!row?.archived.length || !row.check || row.issues.length || row.delegationId !== t.delegationId ||
        row.candidate?.producer.taskId !== t.id) return;
    const matches = matchingPriorityStage(row, row.archived);
    if (!matches || matches.some(({ prior, final }) => prior.sessionId !== t.sessionId ||
      final.sessionId !== t.sessionId || final.runId !== t.current || prior.version === final.version)) return;
    return {
      deliveryId: row.id, version: row.version, delegationId: row.delegationId,
      files: matches.map(({ prior, final, items }) => ({
        path: final.path, stagedVersion: prior.version, finalVersion: final.version, sha256: final.sha256, items,
      })),
    };
  }
  private unsettledEffects(row: DeliveryRevision) {
    const pi = this.host.pi;
    return row.members.some(({ sessionId, entryId }) => pi.jobs?.active(sessionId) ||
      (entryId && afterEntry(pi.view(sessionId).messages,entryId).some(
        (m) => m.outcome === 'unknown' || m.projectChange?.status === 'unknown',
      )));
  }
  private reopenCheck(row: DeliveryRevision, test: DeliveryMember, key: string, correction: string, countRepair: boolean) {
    this.host.pi.catalog.atomic(() => {
      row.archived = [];
      row.check = undefined;
      row.issues = [];
      if (countRepair) row.repairs++;
      this.updateTarget(row,test,correction,key);
      this.save(row);
    });
    this.flush(row);
  }
  private holdPublication(row: DeliveryRevision, paths: string[], reason: string) {
    row.archived = [];
    row.check = undefined;
    row.issues = [reason];
    row.hold = { id:randomUUID(), paths, reason };
    this.save(row);
    this.publish(row);
  }
  /** Pending approvals may have been archived under older verification rules. */
  private recheckLegacy(row: DeliveryRevision) {
    const candidate = row.candidate?.version;
    if (!candidate || !outdatedDeliveryCheck(scope(row),candidate,row.check) ||
        this.host.published?.(row.owner,row.delegationId) !== false) return;
    const pair = this.matching(row);
    if (!pair || this.unsettledEffects(row)) return;
    const actual = captureDeliveryVersion(candidate.workspace,candidate.paths);
    if (compareDeliveryVersions(candidate,actual))
      this.reopenCheck(row,pair.test,candidate.key,'当前要求缺少有效的独立回执。请在本版重新执行实际核验，保留原文件。',false);
    else this.holdPublication(row,candidate.paths,changedPublicationFile);
  }
  /**
   * The last manager response can take seconds after task_review succeeds. Before
   * publishing, reconcile both the actual artifact bytes and the project test baseline.
   * Retest only in the original read-only checker; do not restart the developer.
   */
  async confirmPublication(t: Assignment) {
    const row = this.row(t);
    if (!row || row.hold || row.stopped || !row.archived.length ||
        !row.members.every((m) => m.state === 'verified') ||
        this.host.published?.(row.owner,row.delegationId)) return false;
    const pair = this.matching(row);
    const check = row.check;
    if (!pair || !check) return false;
    if (outdatedDeliveryCheck(scope(row),pair.candidate.version,check)) {
      this.recheckLegacy(row);
      return false;
    }
    const live = check.projectVersion ? await projectVersion(t.workspace).catch(() => undefined) : undefined;
    if (this.journal.get(row.id) !== row || row.check !== check ||
        this.matching(row)?.candidate !== pair.candidate || row.hold || row.stopped ||
        this.host.published?.(row.owner,row.delegationId)) return false;
    const expected = pair.candidate.version;
    const actual = captureDeliveryVersion(t.workspace,expected.paths);
    const same = compareDeliveryVersions(pair.candidate.version,actual);
    const valid = same && assessJointDelivery({ scope:scope(row), producer:actor(pair.producer),
      expected, expectedChecker:actor(pair.checker), check }).ok;
    if (valid && live === check.projectVersion && !row.issues.length) return true;
    if (this.unsettledEffects(row)) return false;
    if (same && (live || !valid) && row.repairs < 2) {
      this.reopenCheck(row,pair.test,expected.key,
        valid ? '交付前项目基线改变，原文件未变。只重新运行独立核验，不要改动文件。' :
          '当前要求缺少有效的独立回执。请在本版重新执行实际核验，保留原文件。',true);
    } else {
      const reason = same ? '项目版本持续变化或无法核对，需要确认保留当前项目的方式。' : changedPublicationFile;
      this.holdPublication(row,expected.paths,reason);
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
      const issues = verdict.problems.map((item) => item.reason);
      if (!this.host.published?.(row.owner,row.delegationId)) {
        row.issues = issues;
        this.save(row);
      }
      throw Error('本版尚不能验收。' + issues.join(' '));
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
    if (!row || row.stopped || row.hold || row.members.length !== 2 ||
        !row.members.some(m => m.role === 'build') || !row.members.some(m => m.role === 'check') ||
        row.members.some(m => {
          const task = this.current(row,m);
          return !task || !m.runId || m.runId !== task.current || task.delegationId !== row.delegationId ||
            (task.status === 'done' && m.state !== 'verified') ||
            ['unknown','pending','sent','suspended'].includes(m.state);
        })) return false;
    // An outdated archive cannot become verified evidence in a partial report either.
    if (row.archived.length && row.candidate &&
        outdatedDeliveryCheck(scope(row),row.candidate.version,row.check)) return false;
    if (row.members.some((m) => ['failed','stopped'].includes(this.host.task(m.taskId)!.status))) return true;
    if (row.issues.length || !row.archived.length || !row.members.every((m) => m.state === 'verified')) return false;
    try { this.review(t); return true; } catch { return false; }
  }
  /** Only a bound, adopted checker which never received a candidate can be
   * marked unverified after its producer and the manager both failed. */
  unsubmittedProducer(checker: Assignment) {
    const row = this.row(checker);
    if (!row || row.candidate || row.check || row.issues.length || row.retained.length ||
        row.partial?.length || row.staged.length || row.priorityStage?.files.length || row.archived.length ||
        row.revisionOf || this.journal.pendingInputs(row.id).length || !this.ready(checker) ||
        row.members.some(m => m.state !== 'adopted' || m.candidateKey || !m.entryId ||
          this.journal.receipt(m.commandId,m.sessionId)?.entryId !== m.entryId)) return;
    const test = row.members.find(m => m.role === 'check');
    const build = row.members.find(m => m.role === 'build');
    if (test?.taskId !== checker.id || !build) return;
    const producer = this.current(row,build);
    if (producer?.status === 'failed' && checker.status === 'review' &&
        producer.workspace === checker.workspace && producer.current !== checker.current)
      return producer;
  }
  /** Resume a consumed LOCAL step once after a model interruption. Do not
   * requeue an old command, repeat an uncertain action or revive a user stop. */
  recover(t: Assignment): boolean {
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    const s = this.host.pi.catalog.sessions.get(t.sessionId);
    if (!row || !member || !s || !member.entryId || !t.current ||
        row.recovered?.includes(member.role) || row.issues.length || row.stopped || row.hold ||
        !['adopted','received'].includes(member.state) || member.runId !== t.current ||
        t.status !== 'failed' || s.status !== 'failed' || s.quota || t.localInquiry || t.dependency ||
        t.personalReview?.status !== 'failed' || t.personalReview.runId !== t.current ||
        t.personalReview.authority !== t.authority || t.personalReview.delegationId !== row.delegationId ||
        !/^(?:模型输出达到上限|Connection (?:error|timed out)\.?|fetch failed|(?:ECONNRESET|ETIMEDOUT)|(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Timeout))$/iu.test(s.error ?? '') ||
        this.journal.receipt(member.commandId,member.sessionId)?.entryId !== member.entryId ||
        this.journal.pendingInputs(row.id).length ||
        row.members.some((m) => !this.current(row,m) || !['adopted','received'].includes(m.state) ||
          this.host.pi.pending(m.sessionId).length || this.host.pi.catalog.queue(m.sessionId).length ||
          this.host.pi.catalog.unresolved(m.sessionId).length || this.host.pi.catalog.get(m.sessionId).quota ||
          (m !== member && !['review','running'].includes(this.host.task(m.taskId)!.status))) ||
        this.unsettledEffects(row)) return false;
    const messages = this.host.pi.view(t.sessionId).messages;
    const entry = messages.find((m) => m.id === member.entryId);
    if (entry?.role !== 'user' || entry.taskOrigin !== 'assistant' || entry.priorWorkspace ||
        afterEntry(messages, member.entryId).some((m) => m.role === 'user' || m.running || m.priorWorkspace ||
          (m.projectChange && !['integrated','unchanged'].includes(m.projectChange.status)) ||
          (m.role === 'tool' && (m.tool === 'ask_user' || /^(?:mac_|mail_|browser_|local_delivery_)/u.test(m.tool ?? ''))))) return false;
    if (row.archived.length || (member.role === 'build' && row.candidate) ||
        row.members.some((m) => this.host.task(m.taskId)?.delegationId !== row.delegationId)) return false;
    this.retry(t, true);
    return true;
  }
  private retryTarget(t: Assignment) {
    const row = this.row(t);
    const member = row?.members.find((m) => m.taskId === t.id);
    if (!row || !member || row.hold || row.stopped || row.archived.length ||
        !['stopped','failed'].includes(t.status) || member.runId !== t.current ||
        !['adopted','received','suspended','failed'].includes(member.state) ||
        (member.role === 'build' && row.candidate) ||
        row.members.some((m) => !this.current(row,m) || this.host.task(m.taskId)?.delegationId !== row.delegationId ||
          (m !== member && m.state === 'suspended'))) return;
    return { row, member };
  }
  canRetry(t: Assignment) {
    return !!this.retryTarget(t);
  }
  /** A user retry may replace one interrupted run, never one half of the delegation. */
  retry(t: Assignment, recovering = false) {
    const target = this.retryTarget(t);
    if (!target) throw Error('本分工不能单独重试，请从 Personal 原事项发起返工。');
    const { row, member } = target;
    this.host.pi.catalog.atomic(() => {
      if (recovering) (row.recovered ??= []).push(member.role);
      this.updateTarget(row,member,recovering ?
        '模型响应中断。先检查项目现状和已完成的回执，只补齐缺口，不重放操作。分小步执行，一次只改一处，核验后再提交。' :
        '核实中断前的进度，按本版要求继续，不重复已完成的操作。',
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
        t.status !== 'review' || row.repairs >= 2 || !row.members.every((m) => this.current(row,m)) ||
        this.unsettledEffects(row))
      throw Error('本轮不能继续自动修订，请核对授权或未解决的缺口。');
    const isCheck = member.role === 'check' && !!row.candidate && !row.issues.some((x) => x.includes('变化'));
    const toFix = isCheck ? member : row.members.find((m) => m.role === 'build')!;
    // Two review calls can refer to the same missing file. The checker
    // cannot enqueue a second repair while its producer is already working.
    if (toFix !== member && (['pending','sent','unknown'].includes(toFix.state) ||
        ['running','waiting'].includes(this.host.task(toFix.taskId)?.status ?? '')))
      throw Error('开发方已有执行或修订在途。请等待本轮结果，提交后系统自动启动复验。');
    const remaining = !isCheck && outstandingItems(row);
    const correction = [
      '只修正本轮核对缺口。' + text,
      remaining && remaining.length && '按当前版本，尚未收到 ' + remaining.join('、') + ' 的实际成果。请补做并连同已有成果完整提交。',
      row.priority.length && '本人只调整了先后顺序。仍须交付 ' + row.required.join('、') +
        '。以上核对建议若和本版范围冲突，以 delivery_progress 中的本版范围为准。',
    ].filter(Boolean).join('\n');
    this.updateTarget(row,toFix,correction, isCheck ? row.candidate?.version.key : undefined);
    row.repairs++;
    row.issues = [];
    row.check = undefined;
    row.archived = [];
    if (!isCheck) {
      row.candidate = undefined;
      // An incomplete submission still belongs to this same requirement.
      // Keep its archive and manifest together. A full candidate needs a new submission.
      if (!row.partial?.length) row.staged = [];
    }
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
    const roles = row.members.map((member): DeliveryProgress['roles'][number] => {
      const { role, state, plan, issue } = member;
      const sync = { role, state, plan, issue };
      const task = this.current(row, member);
      if (!task || !member.runId || task.current !== member.runId || task.delegationId !== row.delegationId)
        return sync;

      const session = this.host.pi.catalog.sessions.get(task.sessionId);
      // A new Work turn can be active before the previous task snapshot
      // changes. Never project the prior verification over that activity.
      if (session && active(session) && (task.status === 'done' || task.status === 'failed'))
        return { ...sync, execution: { state: session.status === 'waiting' ? 'waiting' : 'running' } };
      if (task.status === 'failed' || task.status === 'stopped') {
        const reason = ownerText(taskResultSummary(task).trim()) || undefined;
        const state = task.status === 'failed' ? 'failed' : session?.status === 'interrupted' ? 'interrupted' : 'stopped';
        return { ...sync, execution: { state, reason } };
      }
      if (task.status === 'done') return { ...sync, execution: { state: 'done' } };
      if (session?.status === 'failed' || session?.status === 'interrupted') return {
        ...sync, execution: {
          state: session.status === 'failed' ? 'failed' : 'interrupted',
          reason: session.error ? ownerText(session.error) : undefined,
        },
      };
      if (task.status === 'waiting' || (task.status === 'running' && session?.status === 'running'))
        return { ...sync, execution: { state: task.status } };
      if (task.status === 'review') return {
        ...sync, execution: { state: role === 'check' && !member.candidateKey ? 'awaiting-delivery' : 'review' },
      };
      return sync;
    });
    const verified = !!row.check && !row.issues.length && !!row.archived.length &&
      roles.every(({ state, execution }) => state === 'verified' && execution?.state === 'done') &&
      (!row.candidate || !outdatedDeliveryCheck(scope(row),row.candidate.version,row.check) ||
        this.host.published?.(row.owner,row.delegationId) === true);
    const history = this.journal.history(row);
    const build = row.members.find((m) => m.role === 'build')!;
    const stage = row.candidate && matchingPriorityStage(row, row.candidate.version.files);
    const partial = stage?.map(({ prior, items }) => ({
      path: prior.path, sessionId: prior.sessionId, version: prior.version, items,
    })) ?? row.partial?.flatMap(({ path, sessionId, version }) => {
      const items = stagedItems(row,path);
      return items.length ? [{ path, sessionId, version, items }] : [];
    });
    return {
      id:row.id, version:row.version, required:row.required, priority:row.priority, excluded:row.excluded,
      initialGoal:row.initialGoal ?? row.requirement, label:t.dependency?.state === 'waiting' ?
        '等待前置成果' : t.dependency?.state === 'blocked' ? '前置成果已失效' : describePhase(row, roles, verified), roles,
      ...(row.revisionOf && { revisionOf:{ version:row.revisionOf.version, items:row.revisionOf.items } }),
      issues:row.issues.slice(0,8), retained:row.retained.map((file) => file.path),
      changes:history.map(({version,at,text}) => ({version,at,text})),
      partial,
      ...(row.priority.length > 0 && !verified && { outstanding: outstandingItems(row) }),
      preserved:row.retained.map(({path,sessionId,version}) => ({path,sessionId,version})),
      ...(verified && this.canReturn(row) && {canReturn:true}),
      ...(row.check && verified && {
        verified: { files:row.archived.length, pages:row.check.pdfs.reduce((n,doc) => n+doc.pageCount,0),
          footers:row.check.pdfs.flatMap((doc) => doc.footerPages), tests:row.check.receipts.length },
      }),
      report:history.flatMap((entry) => entry.archived.map((file) => ({
        version:entry.version,taskId:build.taskId,sessionId:build.sessionId,path:file.path,fileVersion:file.version,
      }))),
    };
  }
}
