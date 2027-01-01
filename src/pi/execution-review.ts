import { dirname } from 'node:path';
import { approvalLifetime, criticalEffect, ExecutionApprovals, type ApprovalBinding, type ActionEffect,
  type VoiceApproval, type VoiceApprovalScope } from './execution-approval';
import { requestEffects, requestVersion } from './execution-impact';
import { effectDigest } from './tool-effect-contract';
import { voiceTurnId } from './personal-voice-contract';
import type { Pending } from './shared';

export interface ReviewOrigin {
  owner:string;
  task:string;
  source?:string;
  authority:string;
  workspace:string;
}
interface Review {
  binding: ApprovalBinding;
  token: string;
  source?: string;
  count?: number;
  unit?: '份文件'|'项';
  targets: readonly string[];
  voiceUnsafe: boolean;
  expiresAt: number;
  snapshot?: VoiceApproval;
  identity: string;
}

function consequence(effect: ActionEffect) {
  if (effect.money) return '资金划转';
  if (effect.privileged) return '变更重要权限';
  if (effect.public && effect.sensitive) return '公开敏感资料';
  if (effect.kind === 'remove') return '永久删除';
  if (effect.kind === 'write') return '不可恢复的批量覆盖';
  return '不可恢复的操作';
}

function describe(effects:ActionEffect[],req: Pending) {
  const objects = [...new Set(effects.map(e => e.target).filter(Boolean))];
  const actions = [...new Set(effects.map(consequence))];
  const count = objects.length;
  const unit = effects.length && effects.every(e=>e.unit==='份文件') ? '份文件' as const : '项' as const;
  let target = objects.join('、') || req.target || req.title;
  if (unit === '份文件' && count > 1 && actions.length === 1 && actions[0] === '永久删除') {
    const folder = dirname(objects[0]);
    if (folder !== '.' && objects.every(name => dirname(name) === folder)) target = folder;
  }
  const label = (actions.join('、') || '高风险操作') + (count > 1 ? ' ' + count + ' ' + unit : '');
  const voiceUnsafe = !count || effects.some(e=>e.voiceUnsafe || !e.target.trim()) ||
    target.length > 240 || objects.some(name=>/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) ||
    actions.length !== 1 || (effects.some(e => e.money) && effects.length !== 1);
  return {count,target,label,unit,voiceUnsafe,targets:Object.freeze(objects)};
}

/** The renderer only gets a projection. UI and voice resolve the original Pending synchronously. */
export class ExecutionReviews {
  private readonly ledger = new ExecutionApprovals();
  private readonly reviews = new WeakMap<Pending, Review>();
  private readonly finished = new Map<string,Set<string>>();
  private readonly revoked = new Set<string>();

  private version(origin: ReviewOrigin, req: Pending) {
    return effectDigest([origin.authority, origin.workspace, origin.source, req.executionVersion,
      requestVersion(req,origin.workspace),req.criticalEffectObserved,req.consequence,req.consequenceTarget]);
  }

  prepare(req: Pending, origin:ReviewOrigin): 'ordinary'|'critical'|'blocked' {
    delete req.critical;
    delete req.consequence;
    delete req.consequenceTarget;
    delete req.consequenceItems;
    if (req.kind !== 'approval') return 'ordinary';
    const effects = requestEffects(req, origin.workspace).filter(criticalEffect);
    if (!effects.length && !req.criticalEffectObserved) return 'ordinary';
    const {owner,task,source} = origin;
    const {target,count,label,unit,targets,voiceUnsafe} = describe(effects,req);
    if (!target || !req.callId || source && this.revoked.has(source)) return 'blocked';
    const identity = effectDigest([req.tool,req.detail,req.target,req.before,req.after]);
    if (this.finished.get(task)?.has(identity)) return 'blocked';
    req.critical = true;
    req.consequence = label;
    // Projection only. The original payload stays bound to the worker's claim.
    if (targets.length && req.tool==='mcp_call') req.consequenceItems = targets;
    // Long or incomplete summaries stay in the original fully reviewable arguments.
    if (!voiceUnsafe && target !== req.target) req.consequenceTarget = target;
    const version = this.version(origin,req);
    const binding = {owner,task,action:req.id,target,version};
    this.reviews.set(req,{binding,token:this.ledger.issue(binding),source,count:count || undefined,
      identity,unit,targets,voiceUnsafe,expiresAt:Date.now()+approvalLifetime});
    return 'critical';
  }

  critical(req:Pending) { return this.reviews.has(req); }

  current(req: Pending, origin: ReviewOrigin): boolean {
    const item = this.reviews.get(req);
    if (!item) return !req.critical;
    const {binding,source} = item;
    if (Date.now() >= item.expiresAt || source && this.revoked.has(source) ||
      binding.owner !== origin.owner || binding.task !== origin.task || !req.critical ||
      binding.action !== req.id || item.source !== origin.source || this.finished.get(binding.task)?.has(item.identity))
      return false;
    try { return this.version(origin,req) === binding.version; }
    catch { return false; }
  }

  private matches(item:Review, scope: VoiceApprovalScope) {
    return !!item.source && !!scope.callId && item.binding.owner === scope.owner && voiceTurnId(item.source) &&
      scope.requestIds.has(item.source) && (!item.binding.call || item.binding.call === scope.callId);
  }

  matchesVoice(req: Pending, scope:VoiceApprovalScope) {
    const item = this.reviews.get(req);
    return !!item && this.matches(item,scope);
  }

  voice(req:Pending,scope:VoiceApprovalScope) {
    const item = this.reviews.get(req);
    if (!item?.source || item.voiceUnsafe || !this.matches(item,scope) || !req.consequence) return;
    if (!item.snapshot) {
      this.ledger.revoke(item.token);
      item.binding = {...item.binding,call:scope.callId};
      item.token = this.ledger.issue(item.binding);
      item.snapshot = Object.freeze({pendingId:req.id,actionId:item.token,requestId:item.source,version:item.binding.version,
        target:item.binding.target,consequence:req.consequence,count:item.count,expiresAt:item.expiresAt,
        unit:item.unit,targets:item.targets});
    }
    return item.snapshot;
  }

  revoke(scope:VoiceApprovalScope) {
    for (const id of scope.requestIds) if (voiceTurnId(id)) this.revoked.add(id);
  }

  finish(req:Pending, approve:boolean) {
    const item = this.reviews.get(req);
    if (!item) return !req.critical;
    const {binding,token,identity} = item;
    const decided = this.finished.get(binding.task) ?? new Set<string>();
    decided.add(identity);
    this.finished.set(binding.task,decided);
    this.reviews.delete(req);
    return this.ledger.consume(token,binding,approve && Date.now() < item.expiresAt);
  }

  close() { this.ledger.clear(); this.revoked.clear(); this.finished.clear(); }
}
