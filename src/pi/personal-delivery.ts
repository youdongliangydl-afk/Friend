import { voiceTurnId } from './personal-voice-contract';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DeliverySource } from './delivery';
import { sameJointVersion, unacceptedSteps } from './joint-delivery-result';
import { cancelledOperationText, reviewPresentation } from './personal-failure';
import { storedDeliveryBody, type PersonalDeliveryBody } from './personal-delivery-body';
import { provesPriority, type PriorityDeliveryProof } from './delivery-journal';
import { safeReadTargetPath, type Message, type QueueItem, type Task } from './shared';

export type { PersonalDeliveryBody } from './personal-delivery-body';

export type PersonalTurnKind = 'user' | 'coordination';
export type PersonalTurn = { requestId: string; kind: PersonalTurnKind };

type PersonalDeliveryEffect = { path: string; kind: 'write' | 'remove' };

export interface ReceivedDeliveryFile {
  taskId: string;
  /** The source review. Older receipts and direct deliveries use this for both identities. */
  runId: string;
  fileRunId?: string;
  path: string;
  version: string;
  sha256: string;
}

/** No worker run is invented for a consumer that never received a command. */
export interface UnstartedHandoff {
  taskId: string;
  sessionId: string;
  matterId: string;
  title: string;
  reason: 'failed' | 'declined';
}

export interface PersonalDeliveryItem {
  taskId: string;
  matterId: string;
  sessionId: string;
  runId: string;
  title: string;
  // Stored reports created before failed outcomes implicitly record a successful review.
  status?: 'done' | 'failed';
  /** The reviewer's original words. Never infer a verdict from them. */
  summary: string;
  /** Work's complete final text when selected and accepted as a deliverable. */
  body?: PersonalDeliveryBody;
  /** Revision target from an earlier published report. */
  previous?: import('./delivery-view-contract').DeliveryRef;
  previousFile?: { version:string; path:string };
  inputSources?: import('./delivery-view').DeliverySourceRef[];
  /** Host evidence at the failed review. Absent on older receipts. */
  failureEvidence?: 'system' | 'review' | 'conflict' | 'missing' | 'invalid';
  /** A user-declined edit, checked against this run's host and approval records. */
  cancelledOverwrite?: string;
  /** A sole voice-delegated action refused by the user before dispatch. */
  cancelledOperation?: true;
  effects?: PersonalDeliveryEffect[];
  /** Only file provenance, never project paths, approvals or input contents. */
  received?: ReceivedDeliveryFile;
  receivedInputs?: ReceivedDeliveryFile[];
  /** Frozen at publication. Changes to the task or a later rework cannot relabel this report. */
  delivery?: {
    id: string;
    version: number;
    role: 'build' | 'check';
    required: string[];
    excluded: string[];
    priority: string[];
    priorityProof?: PriorityDeliveryProof;
    retained: number;
    verified?: {files:number;tests:number;pages:number;footers:number[]};
  };
  /** On a failed publication these are only earlier file snapshots, never current acceptance. */
  files: Task['files'];
  readSources: DeliverySource[];
}

export interface PersonalDeliveryReport {
  id: string;
  delegationId: string;
  at: number;
  items: PersonalDeliveryItem[];
  unstarted?: UnstartedHandoff[];
  verification?: import('./personal-verification-contract').PersonalVerification;
}

export type PersonalDeliveryOutcome = 'done' | 'partial' | 'failed';

export function personalDeliveryOutcome(report: PersonalDeliveryReport): PersonalDeliveryOutcome {
  const failed = report.items.filter((item) => item.status === 'failed').length + unacceptedSteps(report).size;
  if (report.verification && report.verification.state !== 'verified')
    return failed === report.items.length ? 'failed' : 'partial';
  if (report.unstarted?.length) return failed === report.items.length ? 'failed' : 'partial';
  return failed === 0 ? 'done' : failed === report.items.length ? 'failed' : 'partial';
}

/** Summaries can't establish an effect. Use only confirmed tool writes or integrated changes. */
export function confirmedDeliveryEffects(messages: readonly Message[]) {
  const effects = new Map<string, PersonalDeliveryEffect>();
  for (const message of messages) {
    if (message.role !== 'tool' || message.running || message.error || message.priorWorkspace) continue;
    if (message.applied && safeReadTargetPath(message.file))
      effects.set(message.file, { path: message.file, kind: 'write' });
    if (message.projectChange?.status === 'integrated') for (const change of message.projectChange.changes) {
      if (safeReadTargetPath(change.path))
        effects.set(change.path, { path: change.path, kind: change.after === null ? 'remove' : 'write' });
    }
  }
  return [...effects.values()].slice(-16);
}

export interface PersonalFeedback {
  quietRequests: ReadonlySet<string>;
  reports: PersonalDeliveryReport[];
  /** Resumed request ID to the original user's visible message ID. */
  resumedRequests?: ReadonlyMap<string, string>;
  /** Only the bound decision or receipt can continue an interrupted question. */
  panelContinuation?: true;
}

export function personalQuestionQueue(queue: QueueItem[], feedback?: PersonalFeedback): QueueItem[] {
  return queue.flatMap<QueueItem>((item) => {
    if (feedback?.resumedRequests?.has(item.id)) {
      if (item.status !== 'uncertain') return [];
      return [{
        id: item.id, mode: item.mode, status: 'uncertain', resumedQuestion: true,
        text: '面板续接的提交结果待核对。请先查看任务面板。', attachments: [],
      }];
    }
    if ('resumedQuestion' in item) {
      const { resumedQuestion: _, ...ordinary } = item;
      return [ordinary];
    }
    return [item];
  });
}

// Keep old summaries and files usable without inventing a body from a newer
// conversation. A mismatched or rejected revision must never expose its text.
function reportItem(owner: string, delegation: string, item: PersonalDeliveryItem): PersonalDeliveryItem {
  if (!('body' in item)) return item;
  const { body: _, ...rest } = item;
  const body = storedDeliveryBody(owner, delegation, item);
  return body ? { ...rest, body } : rest;
}

export class PersonalDeliveryStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_personal_quiet_turns(
        owner TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(owner,request)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_personal_delivery_reports(
        owner TEXT NOT NULL, delegation TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(owner,delegation)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS clear_personal_delivery AFTER DELETE ON sessions BEGIN
        DELETE FROM pi_personal_quiet_turns WHERE owner=OLD.id;
        DELETE FROM pi_personal_delivery_reports WHERE owner=OLD.id;
      END;
    `);
  }

  quiet(owner: string, request: string) {
    this.db.prepare('INSERT OR IGNORE INTO pi_personal_quiet_turns VALUES(?,?)').run(owner, request);
  }

  hasReport(owner: string, delegation: string) {
    return !!this.db.prepare(
      'SELECT 1 FROM pi_personal_delivery_reports WHERE owner=? AND delegation=?',
    ).get(owner, delegation);
  }

  publish(owner: string, delegationId: string, at: number, items: PersonalDeliveryItem[], unstarted?: UnstartedHandoff[],
    verification?: PersonalDeliveryReport['verification']) {
    const report: PersonalDeliveryReport = { id: 'delivery-report-' + randomUUID(), delegationId, at,
      items: items.map(item => reportItem(owner, delegationId, item)),
      ...(verification && {verification}), ...(unstarted?.length && {unstarted}) };
    return this.db.prepare('INSERT OR IGNORE INTO pi_personal_delivery_reports VALUES(?,?,?)')
      .run(owner, delegationId, JSON.stringify(report)).changes === 1;
  }

  reports(owner: string): PersonalDeliveryReport[] {
    return this.db.prepare('SELECT delegation,data FROM pi_personal_delivery_reports WHERE owner=? ORDER BY rowid')
      .all(owner).flatMap((row) => {
        const report = JSON.parse(String(row.data)) as PersonalDeliveryReport;
        if (report.delegationId !== row.delegation) return [];
        report.items = report.items.map(item => reportItem(owner, report.delegationId, item));
        return [report];
      });
  }

  feedback(owner: string): PersonalFeedback {
    return {
      quietRequests: new Set(this.db.prepare('SELECT request FROM pi_personal_quiet_turns WHERE owner=?')
        .all(owner).map((row) => String(row.request))),
      reports: this.reports(owner),
    };
  }
}

function pairSummary(report: PersonalDeliveryReport) {
  if (report.unstarted?.length) return;
  const first = report.items.find((item) => item.delivery?.role === 'build');
  const checker = report.items.find((item) => item.delivery?.role === 'check');
  const plan = first?.delivery;
  if (!plan || !checker || !first || report.items.length !== 2 || !sameJointVersion(first, checker)) return;
  const outcome = personalDeliveryOutcome(report);
  const names = plan.required.join('、');
  const introduction = outcome === 'done'
    ? '第 ' + plan.version + ' 版已交付 ' + names + '，独立核验通过。'
    : '本次交付未完成。第 ' + plan.version + ' 版 ' + names + ' 未通过联合验收。';
  const details = outcome === 'done'
    ? [...new Set(report.items.map(item => item.summary.trim()).filter(Boolean))]
    : [first,checker].map(item => {
      const role = item === first ? '开发' : '独立测试';
      return item.status === 'failed'
        ? role + ' · 未通过\n\n' + reviewPresentation(item, true).summary.trim()
        : role + ' · 分工已结束，未单独交付';
    });
  const facts = plan.verified;
  const priorityDelivered = outcome === 'done' && facts &&
    provesPriority(plan.priorityProof, plan, report.delegationId, first);
  const files = report.items.flatMap((item) => item.effects ?? []);
  const effects = [...new Set(files.map((item) => (item.kind === 'remove' ? '已移除 ' : '已写入 ') + item.path))];
  return [
    introduction,
    plan.priority.length && (priorityDelivered
      ? '已优先交付 ' + plan.priority.join('、') + '，其余项目已一并核验。'
      : '本版优先要求为 ' + plan.priority.join('、') + '。'),
    plan.excluded.length && '本次不交付 ' + plan.excluded.join('、') + '。' +
      (plan.retained ? '任务面板保留了 ' + plan.retained + ' 份副本。' : ''),
    details.join(outcome === 'done' ? '\n' : '\n\n'),
    outcome === 'done' && facts && [
      facts.files + ' 份文件',
      facts.tests + ' 条独立核验记录',
      facts.pages && 'PDF 共 ' + facts.pages + ' 页',
      facts.footers.length && '第 ' + facts.footers.join('、') + ' 页页脚已核对',
    ].filter(Boolean).join(' · '),
    effects.length && '已确认的文件变动\n' + effects.join('\n'),
  ].filter(Boolean).join('\n\n');
}

export function receivedDeliverySnapshot(source: PersonalDeliveryItem, pin: ReceivedDeliveryFile) {
  if (source.taskId !== pin.taskId || source.runId !== pin.runId || !safeReadTargetPath(pin.path) ||
      !/^[a-f0-9]{64}$/u.test(pin.sha256)) return;
  return source.files.find((file) => file.snapshotAvailable === true && file.sessionId === source.sessionId &&
    file.runId === (pin.fileRunId ?? pin.runId) && file.version === pin.version &&
    file.path.normalize('NFC').replace(/^\.\//u,'') === pin.path);
}

function transferSummary(report: PersonalDeliveryReport) {
  if (personalDeliveryOutcome(report)!=='done' || report.items.some(item=>item.delivery)) return;
  if (report.items.length!==2 || report.items.some(item=>item.receivedInputs)) {
    const handoffs:string[]=[];
    for (const item of report.items) {
      const pins=item.receivedInputs ?? (item.received ? [item.received] : []);
      if (!pins.length) continue;
      for (const pin of pins) {
        const source=report.items.find(i=>i.taskId===pin.taskId);
        if (!source || source.sessionId===item.sessionId || source.matterId!==item.matterId ||
            !receivedDeliverySnapshot(source,pin)) return;
      }
      handoffs.push('「'+item.title+'」收到已核验的 '+pins.map(pin=>'「'+pin.path+'」').join('、')+'。');
    }
    if (!handoffs.length) return;
    return ['已完成并核对本次交付。',...handoffs,...report.items.map(i=>i.title+'\n'+i.summary)].join('\n\n');
  }
  const consumer=report.items.find(item=>item.received);
  const pin=consumer?.received;
  const source=report.items.find(item=>item.taskId===pin?.taskId);
  if (!pin || !consumer || !source || source.received || source.sessionId===consumer.sessionId ||
      consumer.matterId!==source.matterId || !receivedDeliverySnapshot(source,pin)) return;
  return [
    '两个项目已完成交接。后续项目收到的是已核验的「' + pin.path + '」快照。',
    consumer.summary,
    '交接前的核验记录',
    source.summary,
  ].join('\n\n');
}

export function reportMessage(report: PersonalDeliveryReport): Message {
  const cancelled = cancelledOperationText(report);
  if (cancelled) return {
    id: report.id, at: report.at, role: 'assistant', text: cancelled, finalAnswer: true, personalDelivery: report,
  };
  const outcome = personalDeliveryOutcome(report);
  const heading = {
    done: '已完成并核对本次交付。',
    partial: '本次交付部分完成。',
    failed: '本次交付未完成。',
  }[outcome];
  const blocked = unacceptedSteps(report);
  const summaries = report.items.map((item) => {
    if (item.status !== 'failed' && !blocked.has(item)) return item.title + '\n\n' + item.summary;
    const effects = item.effects ?? [];
    const paths = effects.map(({ path, kind }) => '    ' + (kind === 'remove' ? '已移除 ' : '已写入 ') + path);
    return [
      blocked.has(item) ? item.title + ' · 本版联合验收未通过' :
        item.title + ' · 未通过\n\n' + reviewPresentation(item, true).summary,
      ...(paths.length ? ['已确认的文件变动', paths.join('\n')] : []),
    ].join('\n\n');
  });
  return {
    id: report.id,
    at: report.at,
    role: 'assistant',
    text: report.verification ? [report.verification.conclusion,
      ...(report.verification.basis.length ? ['核对依据 · '+report.verification.basis.join('、')] : []),
      ...report.verification.limitations,report.verification.nextStep].filter(Boolean).join('\n\n') :
      pairSummary(report) ?? transferSummary(report) ?? [heading,
      ...(report.unstarted ?? []).map(item => '「' + item.title + '」未开工。' +
        (item.reason==='failed' ? '前置分工未通过验收，没有交接文件。' : '前置版本有变化，已按你的决定结束等待。未使用替换后的文件。')),
      ...summaries].join('\n\n'),
    finalAnswer: true,
    personalDelivery: report,
  };
}

/** Pi turns remain intact on disk. The chat has its own view over those turns and the delivery receipts. */
export function personalConversation(messages: Message[], feedback: PersonalFeedback, bufferedEntry?: string) {
  const visible: Message[] = [];
  const shownUserRequests = new Map<string, string>();
  const resumedRequests = feedback.resumedRequests;
  let quiet = false;
  let background = false;
  let buffered = false;
  for (const message of messages) {
    if (message.role === 'user') {
      const { personalTurn, ...user } = message;
      background = personalTurn?.kind === 'coordination';
      quiet = background || (!!personalTurn && feedback.quietRequests.has(personalTurn.requestId));
      buffered = message.id === bufferedEntry;
      if (background) continue;
      if (resumedRequests?.size && personalTurn?.kind === 'user' && !message.priorWorkspace) {
        const originalId = resumedRequests.get(personalTurn.requestId);
        const original = originalId === undefined ? undefined : shownUserRequests.get(originalId);
        if (original !== undefined && message.text === original) continue;
        shownUserRequests.set(message.id, message.text);
      }
      if (personalTurn?.kind === 'user' && voiceTurnId(personalTurn.requestId)) user.voiceInput = true;
      visible.push(personalTurn ? user : message);
    } else if (!quiet && !buffered) visible.push(message);
  }
  for (const report of feedback.reports) {
    const index = visible.findIndex((message) => message.at > report.at);
    const row = reportMessage(report);
    if (index < 0) visible.push(row);
    else visible.splice(index, 0, row);
  }
  return { messages: visible, quiet, background };
}
