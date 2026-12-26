import { createHash, randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import { deliveryMaterial } from '../desktop/composer-materials';
import { isArchivedDeliveryVersion } from './delivery-document';
import { captureDeliveryVersion, compareDeliveryVersions } from './delivery-evidence';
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

  private source(ticket: DependencyTicket, input: ProjectInput) {
    const source = this.access.task(input.taskId);
    if (!source || source.sessionId !== input.sessionId || source.projectParticipation?.ownerId !== ticket.owner ||
        source.projectParticipation.token !== input.token || source.delegationId !== ticket.requestId ||
        source.creationDelegationId !== ticket.requestId || !this.access.allowed(source) ||
        ['failed','stopped','cancelled','missed'].includes(source.status) || source.dependency?.state === 'blocked')
      throw Error(changed);
    return source;
  }

  private freeze(task: Assignment, input: ProjectInput) {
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
    if (!checked || !compareDeliveryVersions(original,live)) throw Error(changed);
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
      version:file.version, sha256:checked.sha256, sourceVersion:original.key };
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
    for (const input of ticket.inputs) {
      const source = this.source(ticket,input);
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
