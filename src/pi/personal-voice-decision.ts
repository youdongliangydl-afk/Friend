import type { VoiceApproval, VoiceApprovalScope, VoiceDecision } from './execution-approval';

export type VoiceApprovalHost = {
  pending(scope:VoiceApprovalScope):VoiceApproval|undefined;
  decide(scope:VoiceApprovalScope, snapshot:VoiceApproval, allow:boolean):VoiceDecision;
  revoke(scope:VoiceApprovalScope):void;
};

export function sameDecision(a:VoiceApproval,b:VoiceApproval|undefined) {
  return !!b && a.actionId===b.actionId && a.pendingId===b.pendingId && a.requestId===b.requestId && a.version===b.version &&
    a.expiresAt===b.expiresAt && a.target===b.target && a.count===b.count && a.consequence===b.consequence &&
    a.unit===b.unit && a.targets?.length===b.targets?.length &&
    (!a.targets||a.targets.every((target,i)=>target===b.targets?.[i]));
}

export function decisionPrompt(item:VoiceApproval) {
  const removing=/永久删除|不可恢复的删除/u.test(item.consequence);
  const count=item.count===undefined||(!removing&&item.count===1)?'':item.count+' '+(item.unit??'项');
  const detail=item.consequence.trim().replace(/\s+\d+\s*(?:份文件|项)$/u,'');
  const target=item.target.trim();
  if(!detail||!target||!item.actionId||!item.version||!Number.isFinite(item.expiresAt)||
      (item.count!==undefined&&(!Number.isSafeInteger(item.count)||item.count<1)))return;
  const label=removing?'永久删除'+(count?' '+count:'')+'？':count?'确认执行 '+count+'？':'确认执行？';
  const spoken=[target, count, detail].filter(Boolean).join('，')+'。要执行这一步吗？';
  const privateOrLong=spoken.length>200||/[\x00-\x1f\u202a-\u202e\u2066-\u2069]|密钥|验证码|密码|口令|令牌|身份证|银行卡|token\b|api[_ -]?key|https?:\/\/|\b[A-Fa-f0-9]{30,}\b/iu.test(spoken);
  return {label,target,detail:detail==='永久删除'&&removing?undefined:detail,
    confirmLabel:removing?'永久删除':'允许', spoken:privateOrLong?undefined:spoken};
}
