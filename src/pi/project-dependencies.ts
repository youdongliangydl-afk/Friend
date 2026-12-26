import { createHash, randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import { deliveryMaterial } from '../desktop/composer-materials';
import { isArchivedDeliveryVersion } from './delivery-document';
import { captureDeliveryVersion, compareDeliveryVersions, restoredHandoffMatches, type DeliveryVersion } from './delivery-evidence';
import type { Assignment } from './manager';
import type { MatterMaterial } from './matter-store';
import type { Message } from './shared';

/**
 * A dependency only hands off an immutable, explicitly named artifact from a project
 * in this user-selected matter. It never grants the consumer access to the producer's
 * directory, tools, history, approval decisions or general conversation.
 */
interface ProjectInput {
  taskId: string;
  sessionId: string;
  token: string;
  path: string;
}
interface InputReceipt {
  taskId: string;
  runId: string;
  authority: number;
  version: string;
  sha256: string;
  sourceVersion: string;
}
export interface DependencyTicket {
  id: string;
  owner: string;
  requestId: string;
  inputs: ProjectInput[];
  state: 'waiting' | 'pinned' | 'blocked';
  pins?: InputReceipt[];
  /** Only automatic stops before the first command are eligible. A manual
   * stop or a previously launched worker must never flow through this path. */
  interruption?: {
    id: string;
    authority: number;
    sourceKey: string;
    cause: 'failed' | 'changed' | 'declined';
  };
}

export interface HandoffConfirmation {
  key: string;
  authority: number;
  runId: string;
  decisionId: string;
  version: DeliveryVersion;
}

/** Keep the original review intact. A panel confirmation only pins a new
 * filesystem identity for that same reviewed run, within the same authority. */
export function effectiveHandoffVersion(task: Assignment): DeliveryVersion | undefined {
  const original = task.acceptedVersion;
  const confirmation = task.handoffConfirmation;
  if (!original || !confirmation || task.deliveryId || confirmation.key !== original.key ||
      confirmation.runId !== task.current || confirmation.authority !== task.authority) return original;
  return confirmation.version;
}

interface Access {
  task(id: string): Assignment | undefined;
  allowed(t: Assignment): boolean;
  verified(t: Assignment): boolean;
  message(sessionId: string, version: string): Message | undefined;
  archive(sessionId: string, version: string): { path: string; bytes: Buffer } | undefined;
}

const incompatible = '前置成果不属于这次交办的其他已选项目，或没有指定正确的交付文件。';
const changed = '前置成果或项目授权已变化，请重新核对后再交办。';
const normalize = (value: string) => value.replace(/^\.\//u,'').normalize('NFC');

/** A narrow, ordered two-project contract. Bind only two literal artifacts
 * from the user's own directions, never facts inferred from a project file. */
export function orderedHandoff(input: string) {
  input = input.replace(/^请处理事项「[^」\n]+」。\s*/u,'');
  if (input.length > 4000 ||
      /(?:[?？「」『』“”‘’"'`>]|例如|假设|如果|可能|暂时|暂不|先不要|不要|不必|不用交接|取消|仅供|只需|只做|确认后|等我|问我|下次|择一|或者|先别|别做|只看|探讨|计划|原话|此前|之前|上次|旧要求|暂停|停止|延期|稍后再说|独立生成)/mu.test(input)) return;
  const first = /(?:第[一1]个项目|项目\s*1(?!\d))/u.exec(input);
  const second = /(?:第[二2]个项目|项目\s*2(?!\d))/u.exec(input);
  if (!first || !second || first.index>=second.index) return;
  const before = input.slice(first.index,second.index);
  if (!/(?:交给|交接给|传给|传递给|转给)\s*(?:(?:所选|选中|选)的?)?\s*$/u.test(before) ||
      /(?:不|无须|别|勿|拒绝|禁止|无需)[^。；\n]{0,42}(?:交给|交接|传给|转给|传递)/u.test(before)) return;
  const extract = (clause:string) => {
    const names = [...clause.matchAll(/(?:写|写入|生成|创建|保存为|输出|编写|产出|写成)(?:一份|一个|出|到)?\s*[《「“"`]?([\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,95}\.(?:json|md|txt|csv|tsv))(?=$|[\s》」”"`，,。；;、])/giu)];
    if (names.length===1) return names[0][1].normalize('NFC');
  };
  const source = extract(input.slice(first.index,second.index));
  const destination = extract(input.slice(second.index));
  if (source && destination && source !== destination)
    return {source,destination};
}

export class ProjectDependencies {
  constructor(private readonly access: Access) {}

  plan(value: unknown, options: {
    owner: string; requestId: string; matterId: string; workspace: string; userText: string; projects: string[];
  }): DependencyTicket {
    if (!Array.isArray(value) || !value.length || value.length > 8 ||
        !options.projects.includes(options.workspace) || options.projects.length < 2)
      throw Error(incompatible);
    const unique = new Set<string>();
    const inputs = value.map((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).sort().join(',') !== 'path,taskId' || typeof entry.taskId !== 'string' ||
          typeof entry.path !== 'string' || entry.path.length > 512) throw Error(incompatible);
      const task = this.access.task(entry.taskId);
      const path = normalize(entry.path);
      const binding = task?.projectParticipation;
      if (!binding || !task || binding.ownerId !== options.owner || !this.access.allowed(task) ||
          task.matterId !== options.matterId || task.creationDelegationId !== options.requestId ||
          task.delegationId !== options.requestId || task.workspace === options.workspace ||
          task.workspace.startsWith(options.workspace + sep) || options.workspace.startsWith(task.workspace + sep) ||
          !options.projects.includes(task.workspace) || !task.outputPaths?.includes(path) ||
          !options.userText.normalize('NFC').includes(path) || unique.has(path) ||
          task.status === 'failed' || task.status === 'stopped' || task.status === 'missed')
        throw Error(incompatible);
      unique.add(path);
      return { taskId:task.id,sessionId:task.sessionId,token:binding.token,path };
    });
    // Cycles cannot be created. Only previously allocated assignments may be selected and a
    // plan cannot be edited after creation. Bound traversal to avoid very deep delegation chains.
    const count = new Set<string>();
    const visit = (tasks: ProjectInput[]) => {
      for (const input of tasks) {
        if (count.has(input.taskId)) continue;
        count.add(input.taskId);
        if (count.size > 16) throw Error('跨项目依赖超过 16 个分工，请分批交办。');
        visit(this.access.task(input.taskId)?.dependency?.inputs ?? []);
      }
    };
    visit(inputs);
    return { id: randomUUID(), owner:options.owner, requestId:options.requestId, inputs, state:'waiting' };
  }

  /** Re-read the participant grants even for an explanation of a blocked
   * transfer. A withdrawn or replaced project is never an actionable error. */
  participants(task: Assignment) {
    const ticket = task.dependency;
    if (!ticket || !ticket.inputs.length || task.delegationId !== ticket.requestId ||
        task.creationDelegationId !== ticket.requestId || task.projectParticipation?.ownerId !== ticket.owner ||
        !this.access.allowed(task)) return;
    const sources: Assignment[] = [];
    for (const input of ticket.inputs) {
      const source = this.access.task(input.taskId);
      if (!source || source.sessionId !== input.sessionId || source.projectParticipation?.ownerId !== ticket.owner ||
          source.projectParticipation.token !== input.token || source.delegationId !== ticket.requestId ||
          source.creationDelegationId !== ticket.requestId || source.matterId !== task.matterId ||
          source.workspace === task.workspace || !source.outputPaths?.includes(input.path) ||
          !this.access.allowed(source)) return;
      sources.push(source);
    }
    return sources;
  }

  /** The exact reviewed inputs must be back in place. This is a read-only
   * preflight, not a launch grant. Normal release checks run again after the
   * panel closes, including approvals, other decisions and integrated checks. */
  checkRestored(task: Assignment, confirmations: Map<Assignment,HandoffConfirmation>) {
    const sources = this.participants(task);
    const ticket = task.dependency;
    if (!ticket || !sources || ticket.interruption?.cause !== 'changed') throw Error(changed);
    for (const [index, source] of sources.entries()) {
      const original = source.acceptedVersion;
      if (source.status !== 'done' || !source.current || !original || source.takeover || source.pendingRejection)
        throw Error(changed);
      const accepted = effectiveHandoffVersion(source)!;
      const live = captureDeliveryVersion(source.workspace, original.paths);
      if (!compareDeliveryVersions(accepted,live)) {
        const allowed = new Set(ticket.inputs.filter(item => item.taskId === source.id).map(item => item.path));
        // Integrated work needs a real rerun of its checks, not a byte comparison.
        if (source.deliveryId || !restoredHandoffMatches(original,live,allowed)) throw Error(changed);
        const prior = confirmations.get(source);
        if (prior && !compareDeliveryVersions(prior.version, live)) throw Error(changed);
        confirmations.set(source, {
          key: original.key, authority:source.authority, runId:source.current,
          decisionId:ticket.interruption.id, version:live,
        });
      }
      this.freeze(source,ticket.inputs[index],live);
    }
  }

  private source(ticket: DependencyTicket, input: ProjectInput) {
    const source = this.access.task(input.taskId);
    if (!source || source.sessionId !== input.sessionId || source.projectParticipation?.ownerId !== ticket.owner ||
        source.projectParticipation.token !== input.token || source.delegationId !== ticket.requestId ||
        source.creationDelegationId !== ticket.requestId || !this.access.allowed(source) ||
        ['failed','stopped','cancelled','missed'].includes(source.status) || source.dependency?.state === 'blocked')
      throw Error(changed);
    return source;
  }

  private freeze(task: Assignment, input: ProjectInput, expected = effectiveHandoffVersion(task)) {
    const receipt = task.personalReview;
    const original = task.acceptedVersion;
    if (!receipt || !original || !task.current || receipt.runId !== task.current ||
        receipt.authority !== task.authority || receipt.delegationId !== task.delegationId ||
        receipt.sessionId !== task.sessionId || receipt.taskId !== task.id || receipt.matterId !== task.matterId)
      throw Error(changed);
    const file = receipt.files.find((f) => f.snapshotAvailable && f.sessionId === task.sessionId &&
      f.runId === task.current && normalize(f.path) === input.path);
    if (!file?.version) throw Error(changed);
    const live = captureDeliveryVersion(task.workspace,original.paths);
    const checked = live.files.find((f) => normalize(f.path) === input.path);
    if (!expected || !checked || !compareDeliveryVersions(expected,live)) throw Error(changed);
    let bytes: Buffer;
    if (isArchivedDeliveryVersion(file.version)) {
      const archived = this.access.archive(input.sessionId,file.version);
      if (!archived || normalize(archived.path) !== input.path) throw Error(changed);
      bytes = archived.bytes;
    } else {
      const message = this.access.message(input.sessionId,file.version);
      if (!message || message.role !== 'tool' || message.error || message.running || message.priorWorkspace ||
          !message.applied || !message.file || normalize(message.file) !== input.path ||
          typeof message.after !== 'string' || message.truncated) throw Error(changed);
      bytes = Buffer.from(message.after);
    }
    if (createHash('sha256').update(bytes).digest('hex') !== checked.sha256) throw Error(changed);
    const material = deliveryMaterial(input.path,bytes);
    const pin: InputReceipt = { taskId:task.id, runId:task.current, authority:task.authority,
      version:file.version, sha256:checked.sha256, sourceVersion:expected.key };
    return { pin, material:{ sourceName:material.name, material } satisfies MatterMaterial };
  }

  /** No side effects. Undefined means a source still needs to settle or be reviewed. */
  collect(task: Assignment, visited = new Set<string>()) {
    const ticket = task.dependency;
    if (!ticket || ticket.state === 'blocked' || !this.access.allowed(task) ||
        task.creationDelegationId !== ticket.requestId || task.projectParticipation?.ownerId !== ticket.owner)
      throw Error(changed);
    const pins: InputReceipt[] = [];
    const materials: MatterMaterial[] = [];
    const sources: Assignment[] = [];
    // Inspect all dependencies before waiting for an unfinished one. A
    // failed second input must not be hidden behind a slow first input.
    const upstreamTasks = ticket.inputs.map(input => this.source(ticket,input));
    for (const [index,input] of ticket.inputs.entries()) {
      const source = upstreamTasks[index];
      if (source.matterId !== task.matterId || source.workspace === task.workspace) throw Error(changed);
      if (source.status !== 'done' || !this.access.verified(source)) return;
      if (source.dependency && !visited.has(source.id)) {
        visited.add(source.id);
        if (visited.size > 16 || source.dependency.state !== 'pinned') throw Error(changed);
        const upstream = this.collect(source,visited);
        if (!upstream) return;
        sources.push(...upstream.sources);
      }
      const frozen = this.freeze(source,input);
      pins.push(frozen.pin);
      materials.push(frozen.material);
      sources.push(source);
    }
    if (!pins.length || (ticket.state === 'pinned' && JSON.stringify(ticket.pins) !== JSON.stringify(pins)))
      throw Error(changed);
    return { pins, materials, sources:[...new Set(sources)] };
  }

  current(task: Assignment) {
    if (!task.dependency) return true;
    if (task.dependency.state !== 'pinned') return false;
    try { return !!this.collect(task); }
    catch { return false; }
  }

  require(task: Assignment) {
    if (!task.dependency) return [];
    if (task.dependency.state === 'waiting') throw Error('正在等待前置成果验收，不会提前启动此分工。');
    const proof = this.collect(task);
    if (!proof) throw Error(changed);
    return proof.materials;
  }
}
