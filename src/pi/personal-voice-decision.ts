import type { VoiceApproval, VoiceApprovalScope, VoiceDecision } from './execution-approval';

export type VoiceApprovalHost = {
  pending(scope:VoiceApprovalScope):VoiceApproval|undefined;
  decide(scope:VoiceApprovalScope, snapshot:VoiceApproval, allow:boolean):VoiceDecision;
  revoke(scope:VoiceApprovalScope):void;
};

const affirmatives=['允许','确认','确认执行','同意','确定','允许删吧','确认删除','确认删吧'];
export function affirmativePrefix(text:string) {
  const word=text.normalize('NFKC').replace(/[\s,、。.!]+/gu,'');
  return !!word&&affirmatives.some(choice=>choice.startsWith(word));
}
export function decisionWords(text:string) {
  const choice=text.normalize('NFKC').replace(/\s+/gu,'').replace(/[。.!！]+$/u,'');
  // An entire, direct answer only. Neither the model transcript nor a quoted
  // or partial word is evidence of consent.
  if(/^(?:允许|确认|确认执行|同意|确定|允许[,、]?删吧|确认[,、]?删除|确认[,、]?删吧)$/u.test(choice))return 'allow';
  if(/^(?:不允许|不确认|拒绝|不要|不要了|不行|不可以|取消|先取消|算了|别删了?|不要删了?|不同意|停止|不删了?|先不删|别执行|不要执行|取消操作)$/u.test(choice))return 'deny';
  if(/^(?:只(?:删(?:除)?|保留|发给|支付|转给|修改|覆盖|处理)|(?:等等[,。]?|不对[,。]?|先别删[,。]?)?(?:改成|换成|改为|只删(?:除)?))[^?？「」“”"'<>]{1,96}$/u.test(choice)
    && !/允许|确认|网页|广播|如果|(?:他|她|有人|我)说|是否|转述|批准|并且|然后|同时/u.test(choice))return 'revise';
}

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
