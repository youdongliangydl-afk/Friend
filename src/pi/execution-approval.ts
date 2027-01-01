import { randomUUID } from 'node:crypto';

/** Derived by the service that knows the destination. Never accept these flags from a model. */
export interface ActionEffect {
  kind: 'read'|'write'|'remove'|'transfer'|'publish'|'permission'|'execute'|'other';
  target: string;
  irreversible?: boolean;
  broad?: boolean;
  sensitive?: boolean;
  public?: boolean;
  unit?: '份文件'|'项';
  voiceUnsafe?: boolean;
  privileged?: boolean;
  money?: boolean;
}

export function criticalEffect(effect: ActionEffect): boolean {
  return effect.money === true || effect.privileged === true ||
    (effect.sensitive === true && effect.public === true) ||
    (effect.irreversible === true && (effect.kind === 'remove' || effect.broad === true));
}

export interface ApprovalBinding {
  owner: string;
  task: string;
  call?: string;
  action: string;
  target: string;
  version: string;
}
/** A whole scope remains broad independently of the size of an explicit list. */
export const broadOverwriteTargetCount = 10;
export const approvalLifetime = 120_000;
type RecordEntry = {binding: Readonly<ApprovalBinding>; expires: number};

function sameRequest(a: ApprovalBinding, b: ApprovalBinding) {
  return a.owner === b.owner && a.task === b.task && a.action === b.action;
}
function sameAction(a: ApprovalBinding, b: ApprovalBinding) {
  return sameRequest(a, b) && a.call === b.call && a.target === b.target && a.version === b.version;
}

/** Lives only in the main process. A restart always discards outstanding consent. */
export class ExecutionApprovals {
  private readonly pending = new Map<string,RecordEntry>();
  constructor(private readonly now: () => number = Date.now) {}

  issue(binding: ApprovalBinding): string {
    if (![binding.owner, binding.task, binding.action, binding.target, binding.version,
          ...(binding.call === undefined ? [] : [binding.call])].every(v => typeof v === 'string' && v.trim()))
      throw Error('操作信息不完整');
    const now = this.now();
    for (const [id, entry] of this.pending) {
      if (entry.expires <= now) this.pending.delete(id);
      else if (sameRequest(entry.binding, binding)) {
        if (sameAction(entry.binding, binding)) return id;
        this.pending.delete(id);
      }
    }
    const id = randomUUID();
    this.pending.set(id, {binding: Object.freeze({...binding}), expires: now + approvalLifetime});
    return id;
  }

  consume(token: string, current: ApprovalBinding, allow: boolean): boolean {
    const entry = this.pending.get(token);
    if (!entry) return false;
    this.pending.delete(token);
    return allow === true && this.now() < entry.expires && sameAction(entry.binding, current);
  }
  revoke(token: string) { this.pending.delete(token); }
  clear(owner?: string) {
    if (owner === undefined) this.pending.clear();
    else for (const [id, entry] of this.pending) if (entry.binding.owner === owner) this.pending.delete(id);
  }
}
export const executionApprovals = new ExecutionApprovals();

export type VoiceApprovalScope = {owner: string; callId: string; requestIds: ReadonlySet<string>};
export type VoiceApproval = Readonly<{
  /** Presentation identity only. The trusted decision still needs the original snapshot. */
  pendingId?: string;
  actionId: string; requestId: string; version: string; expiresAt: number;
  target: string; consequence: string; count?: number;
  unit?: '份文件'|'项'; targets?: readonly string[];
}>;
export type VoiceDecision = 'accepted'|'rejected'|'expired'|'unknown';

interface VoiceBridge {
  pending(scope: VoiceApprovalScope): VoiceApproval | undefined;
  decide(scope: VoiceApprovalScope, snapshot: VoiceApproval, allow: boolean): VoiceDecision;
  revoke(scope: VoiceApprovalScope): void;
}
const bridges = new WeakMap<object,VoiceBridge>();
export function bindVoiceApprovals(host: object, bridge: VoiceBridge) {
  if (bridges.has(host)) throw Error('审批入口已绑定');
  bridges.set(host,bridge);
}
export function workVoicePending(host:object, scope:VoiceApprovalScope): VoiceApproval|undefined {
  return bridges.get(host)?.pending(scope);
}
export function workVoiceDecide(host:object, scope:VoiceApprovalScope, snapshot:VoiceApproval, allow:boolean): VoiceDecision {
  return bridges.get(host)?.decide(scope,snapshot,allow) ?? 'expired';
}
export function workVoiceRevoke(host:object, scope:VoiceApprovalScope):void {
  bridges.get(host)?.revoke(scope);
}
