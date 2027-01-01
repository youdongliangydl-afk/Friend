/** No PCM, device ids or ASR-injection operation crosses this boundary. */
export type VoiceReference = {
  matterId?:string;
  taskId?:string;
  fileRef?:{path:string;version:string;sessionId:string};
};
export type VoiceInvitationTarget = {id:string;version:number};
export type VoiceNavigation = {kind:'page';page:number} | {kind:'source'|'report'|'back'|'focus'|'compact'};
export type VoiceActionRequest = {
  ownerId:string;
  token:string;
  observer?:string;
} & (
  | {op:'approval';approvalId:string;decision:'allow'|'deny'}
  | {op:'start';reference?:VoiceReference;invitation?:VoiceInvitationTarget}
  | {op:'context';reference?:VoiceReference}
  | {op:'observe'|'detach'}
  | {op:'mute'|'resume'|'interrupt'|'finish'|'close'|'offline'|'online'|'discard'|'manual'}
  | {op:'navigated';ticket:string;result:'opened'|'ambiguous'|'missing'|'invalid'|'cancelled'}
);
export type VoiceMode = 'starting'|'listening'|'transcribing'|'waiting'|'speaking'|'muted'|'offline'|'reconnect'|'ending'|'ended'|'error';
export type VoiceSignal = {ownerId:string;token:string} & (
  | {type:'state';mode:VoiceMode;label:string;subtitle?:string;issue?:'permission'|'assets'|'device'|'connection'}
  | {type:'joined';observer:string;startedAt:number;reference:VoiceReference;invitation:boolean}
  | {type:'level';level:number}
  | {type:'navigate';ticket:string;target:VoiceNavigation}
  | {type:'manual';text?:string}
  | {type:'approval';settledId?:string;approval?:{id:string;label:string;target:string;detail?:string;confirmLabel?:string;pendingId?:string;targets?:readonly string[]}}
  | {type:'accepted';requestId:string}
);
export type VoiceControlsResult = {draft?:string;dictationId?:string;approvalBusy?:true};
export const voicePrefix='【语音转写】';
export const voiceTurnId=(request?:string)=>!!request && /^voice-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(request);

/** A scene name is not itself an instruction to enter a private value or
 * approve a transaction. Check the original text at every admission. */
export function sceneActionText(text:string, allowSensitive:boolean) {
  if(!allowSensitive||/(?:输入|填写|键入|粘贴|复制|提取|写入|口令|[0-9]{4,})/u.test(text))return text;
  return text.replace(/(?:支付|付款|银行|密码|登录|授权|验证码|信用卡|银行卡)(?:测试|模拟)?(?:页面|页|窗口|界面|场景|面板)/gu,'');
}
export function voiceBrief(raw:string) {
  const body=raw.replace( /```[\s\S]*?(?:```|$)/gu,'').replace(/!\[[^\]]*\]\([^)]*\)/gu,'')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu,'$1').replace(/(?:https?:\/\/|file:\/|\/Users\/|\/private\/)\S+/gu,'')
    .replace(/[*_#>`|]/gu,'').replace(/\s+/gu,' ').trim();
  if (!body || /密钥|验证码|密码|口令|令牌|身份证|银行卡|token\b|api[_ -]?key|\b[A-Fa-f0-9]{30,}\b|1[3-9]\d{9}/iu.test(body))
    return '有一条新回复，请在屏幕上查看。';
  const first=body.match(/^.{1,80}?[。！？!?](?:.{1,36}?[。！？!?])?/u)?.[0];
  return first || (body.length>96?body.slice(0,88)+'。详情请看主对话。':body);
}
