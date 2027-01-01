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
export type VoiceControlsResult = {draft?:string;approvalBusy?:true};
export const voicePrefix='【语音转写】';
export const voiceTurnId=(request?:string)=>!!request && /^voice-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(request);

const chinese='零一二三四五六七八九';
function pageNumber(s:string) {
  const n=s.normalize('NFKC').replaceAll('两','二').replaceAll('〇','零');
  if (/^\d{1,4}$/u.test(n)) return Number(n);
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(n)) {
    const [l,r]=n.split('十');
    return (l ? chinese.indexOf(l) : 1)*10+(r ? chinese.indexOf(r) : 0);
  }
  return n.length===1 ? chinese.indexOf(n) : 0;
}
/** UI-only navigation. No path, shell command or permission is inferred. */
export function voiceNavigation(text:string):VoiceNavigation|undefined {
  const request=text.normalize('NFKC').trim();
  // A preceding observation may qualify a read-only display request. Never
  // skip a negation, a question or another action to guess a command.
  const tail=request.match(/^([^,。!?？]{1,28})[,。]\s*((?:帮我|请|麻烦)?(?:放大字幕|打开原表|查看原表|展开核对依据)(?:看看|一下|吧)?[。!]?)$/u);
  const s=(tail&&!/别|不|不要|没有|无需|如果|能否|是否|假如|可以|发给|修改|改成|删|取消|停止|说|授权|写入/u.test(tail[1])?tail[2]:request).replace(/[\s,。.!！]/gu,'').replace(/^(?:请|麻烦|帮我|请你|你|先|帮忙)+/u,'');
  if (/^(?:放大字幕|专注(?:听|显示|通话|模式)|进入专注模式|切(?:换)?到专注模式|字幕放大(?:一点)?)$/u.test(s))return {kind:'focus'};
  if (/^(?:收起(?:通话|字幕)?|退出专注(?:模式)?|字幕缩小)$/u.test(s))return {kind:'compact'};
  if (/^(?:回(?:到)?主对话|返回(?:主对话|对话)?|关(?:闭|掉)(?:预览|文档))$/u.test(s)) return {kind:'back'};
  if (/^(?:把|给我)?(?:打开|看看|查看|展开|切到|回到|展示|显示|看下|看一下)(?:这份|刚才的|当前的)?(?:原表|原始资料|原始数据|来源|核对依据|数据来源|原始表格|订单原表)(?:我看看|看看|吧|一下)?$/u.test(s) ||
      /^(?:把)?(?:原表|原始资料|原始数据|核对依据)(?:打开|展开|展示)(?:我看看|看看|吧|一下)?$/u.test(s)) return {kind:'source'};
  if (/^(?:把)?(?:打开|回到|查看|看看|预览)(?:刚才的|这个|这份|最新的)?(?:简报|报告|文档|文件|成果|交付物)(?:看看|吧)?$/u.test(s)) return {kind:'report'};
  const m=s.match(/^(?:把|给我)?(?:翻到|打开|看下|切换到|切到|查看|显示|看|去|跳到|回到|翻开|看一下)?(?:这份|当前|那个|刚才的)?(?:文件|简报|报告|文档)?的?第?([〇零一二三四五六七八九十两\d]{1,4})页(?:打开|翻开|给我看看|看一下|展示)?(?:让我看看|我看看|我看下|我看一下|吧|看看)?$/u);
  if (m) {const page=pageNumber(m[1]);if(page>=1&&page<=9999)return {kind:'page',page}}
}
/** A scene name is not itself an instruction to enter a private value or
 * approve a transaction. Check the original text at every admission. */
export function sceneActionText(text:string, allowSensitive:boolean) {
  if(!allowSensitive||/(?:输入|填写|键入|粘贴|复制|提取|写入|口令|[0-9]{4,})/u.test(text))return text;
  return text.replace(/(?:支付|付款|银行|密码|登录|授权|验证码|信用卡|银行卡)(?:测试|模拟)?(?:页面|页|窗口|界面|场景|面板)/gu,'');
}
export function voiceSensitive(text:string,allowSensitive=false) {
  // Only mask the negated verb in an explicit draft request. An additional
  // imperative, recipient transfer or grant must still go to manual review.
  text=sceneActionText(text,allowSensitive);
  const prose=/(?:拟|起草|草稿|写|润色|改稿).{0,40}(?:信|消息|邮件|通知|草稿)|只拟不发/u.test(text)
    ? text.replace(/(?:不要|不用|不准|不能|别|不得|禁止|暂不)(?:直接|立即|现在)?(?:发送|发出去|外发)(?=$|[，,。.!！\s])/gu,'')
    : text;
  return /(?:转发|群发|外发|发给|发至|发出去|发送|发吧|寄给|发布到|发邮件|发到|发一下|同步到|通知(?:给|一下)?(?:大家|他们)|共享给|共享到|转给|推给|寄出|上传|付款|下单|转账|支付给|购买|删(?:除|了|掉|去|光|文件|原|报告)|清空|覆盖|替换原|授予|授权|批准|开放权限|允许访问|同意访问|允许本次|同意执行|共享权限|改权限|开权限|密码|验证码|密钥|登录|执行命令|终端|脚本|打电话|推送到|提交到|永久|定时执行|自动执行|每[日周月天]|send\b|delete\b|overwrite\b|publish\b|upload\b|pay\b|password\b)/iu.test(prose);
}
export function voiceQuestion(text:string) {
  return /[?？]$|为什么|怎么(?:样|了|回事|做|算)|是不是|有没有|多少|到哪(?:里)?了|进度如何|做好了没|几点|哪天|哪份|什么(?:情况|进度|意思)|[吗呢嘛][。！!]?\s*$|先(?:别|不)|不用(?:做(?!了)|执行)|只(?:问|想问|告诉我|读|看看|是问)|能否|是否|假如|如果/u.test(text);
}
export function voiceControlTarget(text:string) {
  return !voiceQuestion(text) && !/(?:不要|不用|不必|不想|别|不能|不许|不该|不准|不可以|不需要|没有|没有说)(?:再|去|给我|直接|立刻|马上)?(?:停|取消|撤销|中止|终止)|没说|他说|她说|不取消|不是让|例如|比如|[「“]/u.test(text) && /(?:停掉|取消|停止|暂停|不要继续|不用做了|别再做|别做了)/u.test(text);
}
export function voiceStopsTask(text:string,title:string) {
  if(!voiceControlTarget(text)||!title.trim())return false;
  // A second task in a 'keep going' clause is not a cancellation target.
  // Match the complete title rather than a substring of another title.
  const parts=text.normalize('NFKC').split(/[，,。!！;；]/u);
  const key=title.normalize('NFKC').replace(/[\s「」《》“”"]/gu,'');
  if(!key)return false;
  return parts.some(clause=>{
    const part=clause.replace(/[\s「」《》“”"]/gu,'').replace(/^(?:请|帮我|先|麻烦|把|那个|这个|只)+/u,'');
    const verb='停掉|取消|停止|暂停|别再做|不要继续|不用做了|别做了';
    return part.startsWith(key)&&new RegExp('^(?:这项|这个|这件事|这项工作|这个任务)?(?:'+verb+')(?:吧|了)?$','u').test(part.slice(key.length))||
      part.endsWith(key)&&new RegExp('^(?:'+verb+')(?:这项|这个|那个)?$','u').test(part.slice(0,-key.length));
  });
}
// A recognizer can omit punctuation between an instruction and a withdrawal.
// Keep ordinary uses of “取消” (a button label, status or discussion) intact.
export function spokenWithdrawal(raw:string,standaloneOnly=false) {
  const text=raw.normalize('NFKC').replace(/^【语音转写】/u,'').replace(/\s+/gu,'').replace(/[,。.!;…]+$/u,'');
  const tail=/(?:请|先|还是|现在|马上)?(?:取消(?:掉|这(?:次|步|条)(?:操作|指令|请求)?)?|算了|(?:别|不要)(?:再|继续)?(?:点(?:击)?|按(?:下)?|操作|输入|写入))(?:了|吧|啦)?$/u.exec(text);
  if(!tail)return false;
  if(!tail.index)return true;
  if(standaloneOnly)return false;
  const prior=text.slice(0,tail.index);
  if(/[?]|如果|假如|比如|例如|引用|复述|转述|解释|如何|为什么|怎么|是否|能否|要不要|可以吗|这句话|(?:他|她|有人|别人|我|你|没)说|说的是|提到|读作|原话|(?:确定|确认|同意|拒绝)[,。.;…]+$/u.test(prior))return false;
  if(/[,。.!;…]$/u.test(prior))return true;
  if(/(?:不|不要|不用|无需|不想|不许|别|勿|没有|没|已|已经|被|会|可|可以|能|无法|是否|按钮是|叫做|名为|改成|显示为|点击|点按|点|按下|按|选择|输入|键入|填写|打开|选中|点一下|双击|右击|点击一下|按一下)$/u.test(prior))
    return false;
  return /点击|点按|点一下|双击|右击|按下|按一下|(?:点|按|按键)(?=数字|按键|按钮|[\d零〇一二两三四五六七八九])|选择|选中|打开|启动|滚动|拖动|移动|输入|键入|填写|写入|追加|记到|计算一下|算一下|平摊|分摊/u.test(prior);
}

// Keep the verb and object when a speaker corrects a single number. If a
// phrase contains competing values, never choose one on the speaker's behalf.
const appointmentClock='(?<!\\d)(?:[01]?\\d|2[0-3]):[0-5]\\d(?!\\d)';
function correctedAppointment(prior:string,after:string) {
  if(!/邀约|邀[^，,。]{1,12}(?:见面|碰面|开会)|约[^，,。]{1,12}(?:见面|碰面|开会)|拟(?:.{0,8})邀请/u.test(prior))return;
  const next=new RegExp(`^(?:是|改成|改到|改为|换成|应该是)?\\s*(${appointmentClock})[。.!]?$`,'u').exec(after);
  if(!next)return;
  const matches=[...prior.matchAll(new RegExp(appointmentClock,'gu'))];
  if(matches.length!==1)return;
  const [match]=matches;
  return prior.slice(0,match.index)+next[1]+prior.slice(match.index+match[0].length);
}
function correctedClause(before:string,after:string) {
  const tail=after.match(/^(?:是|改成|改为|换成|应该是)?\s*(?:数字)?\s*(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+)\s*([\p{Script=Han}]{0,3})([。.!]?)$/u);
  const prior=before.replace(/[ ,。.…!]+$/gu,'');
  if(!prior||/[?？「」“”"『』]|如果|比如|假如|他说|她说|不要|别|或者|还是/u.test(prior))return after;
  const appointment=correctedAppointment(prior,after);
  if(appointment)return appointment;
  if(!tail)return after;
  const numbers=[...prior.matchAll(/\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万亿]+/gu)]
    .filter(m=>m[0]!=='一'||!prior.startsWith('一下',m.index));
  if(numbers.length!==1||prior.slice(numbers[0].index+numbers[0][0].length).trim()!==tail[2])return after;
  const position=numbers[0].index;
  return prior.slice(0,position)+tail[1]+tail[2]+tail[3];
}
export function spokenTurn(raw:string,allowSensitive=false) {
  let text=raw.normalize('NFKC').replace(/[\u0000-\u001f]/gu,' ').replace(/\s+/gu,' ').trim();
  const end=/(?:^|[ ,。!！])(?:好[的了]?[, ]*)?(?:(?:那|咱们|我们|今天|现在|就|这次|先|请|帮我) *)*(?:不聊了|聊到这(?:里|儿)?|挂断(?:语音|通话|电话)?|结束(?:这次)?(?:通话|语音|聊天)|挂了|先挂了|挂了吧)(?:吧|啦)?(?=$|[ ,。!！])/u;
  const finish=end.test(text)&&!/[?？]|如果|假如|比如|例如|他说|她说|说过|不要挂|别挂|是否|能否|[“「"]/u.test(text);
  if (finish) text=text.replace(end,' ').replace(/^[ ,。!！]+|[ ,。!！]+$/gu,'').trim();
  const withdrawn=spokenWithdrawal(text);
  if(withdrawn)text='';
  // Only a complete, explicit correction supersedes a tentative clause.
  const parts=/[「」“”"『』]|如果|比如|假如|他说|她说|不要|别点|不许|没说/u.test(text)?[text]:
    text.split(/(?:^|[ ,.。…!！]|(?<=[\d零〇一二两三四五六七八九十百千万亿组份元人]))(?:等一下|等一等|等等|不对|说错了|我改一下|我改口|改口|还是改成|重新说)[ ,.。…!！]*/u);
  if (parts.length>1&&parts.at(-1)?.trim())text=parts.reduce((before,after)=>correctedClause(before,after.trim()));
  const compact=text.replace(/[ ,.。…!！]/gu,'');
  const correction=parts.length>1&&!parts.at(-1)?.trim();
  const local=withdrawn?'discard':correction||/^(?:好|请|你)?(?:停|暂停|停一下|先停一下|等一下|等一等|等等|先等等|别念了|先别念了|不用念了|停止朗读|停止播报|不要读了|先别说了|打住)$/u.test(compact)?'interrupt':
    /^(?:请|先|帮我|麻烦|把|麦克风|有人(?:过来|来)了)*(?:静音|关掉麦克风|关闭麦克风|静音一下|把麦克风关掉)$/u.test(compact)?'mute':
    /^(?:不发了|别发了|先别发|取消|取消发送|不用发了|不用了先别发|算了|算了吧|不用了)$/u.test(compact)?'discard':undefined;
  return {text,finish,local,pendingCorrection:correction&&!!parts[0].trim(),
    navigate:voiceNavigation(text),sensitive:voiceSensitive(text,allowSensitive)||voiceSensitive(raw,allowSensitive)};
}
export function voiceReview(text:string) {
  // Repeat a simple, explicitly named transfer only. Don't guess recipients,
  // attachment sets or scope. All other sensitive details stay on screen.
  const match=text.match(/^(?:请|帮我|请帮我)?把([\p{Script=Han}a-zA-Z]{1,15})(?:发给|发送给|转给)([\p{Script=Han}a-zA-Z]{1,20})[。!！]?$/u);
  const echo=match&&!/支付|密码|密钥|口令|验证|账号|机密|保密|隐私|身份证|银行卡/u.test(text)?
    '你说把'+match[1]+'发给'+match[2]+'。':'';
  return echo || '需要本人核对。';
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
