import { noOutgoingEntryCode } from './companion-outgoing-privacy';
import { outgoingEmail, type CompanionOutgoingDraft, type CompanionOutgoingKind } from './companion-outgoing-contract';

// These intents can restrict tool use, open a local draft or cancel a preview.
// None is a delivery command. A quoted/compound utterance is never a shortcut.
function utterance(input: string) {
  return input.trim().replace(/^【语音转写】\s*/u, '').normalize('NFKC').trim();
}

// A question about a previous send can reveal the original local receipt.
// It cannot start a provider read or open a new approval.
export function outgoingStatusIntent(input: string): 'mail' | 'lark' | 'either' | undefined {
  const text = utterance(input).replace(/[\s,。.!?]+$/gu, '');
  if (!/(?:了|没|已|是否)/u.test(text)) return;
  const match = /^(?:刚才|刚刚|之前)?(?:这|那)?(?:封|条)?(邮件|询问信|邀请信|信|飞书消息|消息)?(?:已经|到底|刚才)?(?:发(?:送|出|出去|出了|送出去|送成功|成功)?了?吗|发(?:出|送)?了没(?:有)?|有没有发(?:送|出|出去)?|是否已?发(?:送|出)?)$/u.exec(text);
  if (!match) return;
  return !match[1] ? 'either' : match[1].includes('消息') ? 'lark' : 'mail';
}

export function outgoingReviewIntent(input: string): 'review' | 'cancel' | undefined {
  const text = utterance(input).replace(/[\s,。.!]+/gu, '');
  if (/^(?:请|麻烦|先)?(?:取消(?:发送|外发|核对)|别发(?:送)?了?|不发(?:送)?了?|不用发(?:送)?了?|不要发(?:送)?了?)$/u.test(text)) return 'cancel';
  if (/^(?:好[的了]?|可以了)?(?:那就|那|现在|就|请|请你|帮我|麻烦你)?(?:再|重|重新)?(?:把)?(?:这(?:条|封|份)(?:消息|邮件|草稿)?|这(?:个|版))?(?:发(?:送)?(?:出去|出|一下|一遍|一次)?|寄出|确认发送|核对发送内容|打开(?:发送)?核对卡)(?:吧|啦)?$/u.test(text) ||
      /^(?:please)?send(?:it|this|now)?$/iu.test(text)) return 'review';
}

export function outgoingSendIntent(input: string) {
  return outgoingReviewIntent(input) === 'review' && !/核对/u.test(utterance(input));
}

export type DirectOutgoing = { draft: CompanionOutgoingDraft; name?: string };

const quotedBody = /“[^“”]*”|「[^「」]*」|"[^"]*"/gu;
const dispatchConflicts = [
  /(?:只|仅)(?:拟(?:稿)?|起草|写(?:好)?|预览|留草稿|存草稿|核对)|(?:留|留下|留个|保存|存成|保留|改成|改为)(?:一份)?草稿|(?:只|仅)(?:是|为)?草稿|草稿就行/u,
  /(?:先|现在|暂时|暂且|以后)?\s*(?:不要|别|不用|不必|无需|不许|不可以|莫|勿|暂不|不)\s*(?:再|直接|马上|现在|急着|着急|立即|忙着)?\s*(?:点击|点)?(?:发(?:送|给|出)?|外发|投递|通知|转发|寄(?:出)?|用飞书|用邮箱|用邮件)/u,
  /(?:取消|撤回|叫停|停止|中止|暂停)(?:这次|这条|这封)?\s*(?:发(?:送)?|外发|投递|通知|寄(?:出)?|用飞书|用邮箱|用邮件)|(?:等会儿|等一会儿|等下|等等|晚点|稍后)(?:再)?(?:发|投递|寄)|(?:到|等到|等|留到|改到|明天|后天|明早|下周|之后|以后)[^，,。！？!?；;\n]{0,16}(?:再|才)(?:发|投递|寄)/u,
  /(?:发(?:送)?(?:前|之前)|寄出(?:前|之前))[^，,。！？!?；;\n]{0,12}(?:给我|让我|我先|我看|确认|核对)|先给我看|发给我先看/u,
  /(?:等我|待我|经我)(?:先|看完|过目后|同意后|确认后)?\s*(?:确认|看(?:过|一下|一眼)?|同意|核对|过目)|我(?:先)?(?:确认|同意|核对|过目)(?:完|后)?\s*(?:再)?(?:发(?:送)?|外发|投递)/u,
  /(?:等|待)?我(?:说|回复|点)(?:好|可以|允许|确认|同意|确定|头)\s*(?:后|了)?\s*(?:再|才)(?:发|投递|寄)/u,
  /(?:还是|改(?:成|为)?|换(?:成|为)?|更正为)(?:再)?\s*(?:发给|发(?:送)?到|用飞书|用邮箱|用邮件|用电子邮件|发件人|收件人|收件地址)|(?:改用|换用|用)(?:另外|另一个|其他|别的)(?:账号|邮箱|渠道)/u,
  /(?:收件人|发送对象|收件地址|发件人|发件地址|发件账号|发送渠道)\s*(?:改|换|变|待定|还没确定|不确定)|(?:条件|如果|要是|除非|是否|要不要|发给谁)/u,
  /\b(?:do not send|don't send|cancel send(?:ing)?|draft only|only draft|before sending|wait for my confirmation|change the recipient|different account)\b/iu,
];
const unquotedDeliveryControls = /发|寄|投递|转交|转告|通知|草稿|拟稿|正文|审批|授权|过目|撤回|撤销|取消|停止|暂停|暂缓|收件|回信|改口|改成|改用|换成|先不|先别|先等|等我|让我|我说好|给我(?:看|检查|核对|确认|审)|再执行/u;

export function outgoingDispatchConflict(text: string) {
  const instructions = utterance(text).replace(quotedBody, '');
  return dispatchConflicts.some(pattern => pattern.test(instructions));
}

function literalOutgoingBody(text: string) {
  const body = text.trim();
  const literal = /^(?:“([^“”]*)”|「([^「」]*)」|"([^"]*)")[。.!！]*$/u.exec(body);
  if (literal) return literal[1] ?? literal[2] ?? literal[3];
  if (!/[\r\n“”「」"]/u.test(body) && !unquotedDeliveryControls.test(body) && !outgoingDispatchConflict(body)) return body;
}

/** Literal, bounded owner input. Routing and body are never taken from a model or a source document. */
export function directOutgoing(input: string): DirectOutgoing | 'blocked' | undefined {
  const text = input.trim().replace(/^【语音转写】\s*/u, '');
  const mail = /^(?:请|请帮我|帮我|麻烦你)?(?:用邮箱)?(?:给|向)\s*([^\s，,：:]+)\s*(?:发(?:送)?(?:一封|封)?邮件)[，,:：\s]*主题\s*[：:]\s*([^\r\n，,；;]{1,300})[，,；;\r\n]+\s*正文\s*[：:]\s*([\s\S]+)$/u.exec(text);
  if (mail) {
    const to = outgoingEmail(mail[1]);
    const body = literalOutgoingBody(mail[3]);
    if (!to || !body || outgoingDispatchConflict(text)) return 'blocked';
    return { draft: { kind: 'mail', to, subject: mail[2].trim(), body } };
  }
  const lark = /^(?:请帮我|帮我|麻烦你|请)?(?:用飞书|在飞书上|发飞书)[，,\s]*(?:发给|给|告诉)\s*([\p{L}·]{1,16}?)(?:发(?:送)?(?:一条|条)?(?:消息)?|说)?\s*[：:]\s*(.+)$/u.exec(text);
  if (lark) {
    const body = literalOutgoingBody(lark[2]);
    if (!body || /[和与或、]/u.test(lark[1]) || outgoingDispatchConflict(text)) return 'blocked';
    return { draft: { kind: 'lark', to: '', body }, name: lark[1] };
  }
  if (/^(?:请帮我|帮我|麻烦你|请|只拟不发|先别|不要|暂时|先|别|不发){0,4}(?:用飞书|在飞书上|发飞书)[^；;\r\n]{1,80}[：:]/u.test(text) ||
      /(?:发(?:送)?(?:一封|封)?邮件).{0,60}(?:主题|正文)\s*[：:]/u.test(text)) return 'blocked';
}

const draftRequest = /(?:拟|起草|草拟|写|准备|编辑|润色|回复|发一).{0,48}(?:消息|短信|邮件|飞书|邀请函|通知函|回信|信件)|(?:给|替|为).{1,32}(?:拟稿|起草|草拟)|(?:消息|邮件|回信).{0,24}(?:写一|起草|拟一|润色|改写)|^(?:帮我|请|麻烦)*(?:用飞书|在飞书上?)\s*(?:告诉|发给|发消息给|转告|问问|通知)|只拟不发|\b(?:draft|write|compose)\b.{0,48}\b(?:e-?mail|message|reply)\b/iu;
const discussion = /(?:不要|不必|别|不用|无需)(?:再|帮我)?(?:写|拟|起草)|(?:怎么|如何|怎样)(?:写|拟|起草)|(?:邮件|消息|飞书|短信).{0,8}(?:程序|功能|代码|用例|脚本|系统|工具|模板)|模拟(?:投递|收件箱)|本地草稿.{0,80}\.invalid/iu;
const revision = /(?:消息|短信|邮件|正文|措辞|语气|称呼|收件人|消息草稿|邮件草稿).{0,30}(?:只留|只保留|改|换(?!行|页|算)|删|润色|短|简洁|客气|礼貌|委婉|正式|精简)|(?:改|换|调整|润色|重写).{0,18}(?:收件人|消息|短信|邮件|语气|口吻)|\b(?:rewrite|shorten|revise) (?:it|the draft)\b/iu;
// Keep elliptical speech narrow. A request like “只留 PDF 文件” or “改写报告”
// must not disable tools for an unrelated assignment.
const shortRevision = /^(?:麻烦|请|再|帮我|就|能不能|还是)*(?:只(?:保)?留(?:下)?(?:每(?:组|队|人|份|一组|一份|个人)|各(?:组|队|人)|人均|分摊|均摊|合计|总额|金额|数字)|(?:改得|写得|语气)?(?:客气|礼貌|简洁|委婉|正式|短|精简)一?点|改稿[吧。!\s]*$|改成.{0,24}(?:语气|口吻))/u;
const timeRevision = /^(?:(?:等等?|等一下|先等下|不对|哦|啊|还是)[，、,。\s]*)*(?:把(?:碰面|见面|集合|入场|邀约)?时间)?改(?:成|为|到)\s*(?:(?:上午|中午|下午|晚上)\s*)?(?:[01]?\d|2[0-3]):[0-5]\d[吧啦。！!\s]*$|^(?:(?:等等?|等一下|先等下|不对|哦|啊|还是)[，、,。\s]*)*(?:把(?:碰面|见面|集合|入场|邀约)?时间)?改(?:成|为|到)\s*(?:(?:上午|中午|下午|晚上)\s*)?[零一二三四五六七八九十两\d]{1,3}点(?:半|[零一二三四五六七八九十\d]{1,3}分?)?[吧啦。！!\s]*$/u;
export function changesRecipient(input: string) {
  const text = utterance(input);
  return !/(?:不要|别|不必|不|无需)(?:改|换|调整)|收件人(?:不变|不改)/u.test(text) &&
    /(?:收件人|发给的人|收件地址|收件会话|接收人).{0,12}(?:改|换|设为|调整)|(?:换|改|调整).{0,10}(?:收件人|收件地址|收件会话|接收人)|(?:改|换)(?:成|为)?(?:发|写)?给/u.test(text);
}
export function changedOutgoingChannel(input: string): CompanionOutgoingKind | undefined {
  const text = utterance(input);
  if (/(?:不要|别|不必|无需)(?:改|换)|[「“]/u.test(text)) return;
  const kind = /^(?:(?:等等?|等一下|不对|请)[，、,。\s]*)*(?:改用|改发|改成用|改成|换成|换用|还是用)(?:发)?\s*(飞书|邮件|邮箱)(?=$|[，,。；;！!\s]|再|发|给|告诉)/u.exec(text)?.[1];
  return kind === '飞书' ? 'lark' : kind ? 'mail' : undefined;
}
const desktopStep = /(?:记(?:到|入|在|进|下)|写(?:到|入|在|进)|追加|添加到|存(?:到|入|进)|录入|填入|保存到|打开|点击|查阅|读取|查看|算一下|计算一下|看看).{0,60}(?:备忘录|便笺|笔记|文档|账本|清单|表格|报价|窗口|计算器|费用|金额)|(?:备忘录|便笺|笔记|文档|账本|清单|表格|计算器).{0,40}(?:追加|记下|记录|填入|写入|保存|算一|算出)|\b(?:append|record|save|write)\b.{0,32}\bnotes?\b/iu;

export function outgoingDraftTurn(input: string): 'draft' | 'revise' | undefined {
  const text = utterance(input);
  if (discussion.test(text) || !text || outgoingReviewIntent(text)) return;
  if (directOutgoing(input)) return 'draft';
  if (changesRecipient(text) || changedOutgoingChannel(text) || shortRevision.test(text) || timeRevision.test(text) || noOutgoingEntryCode(text)) return 'revise';
  if (draftRequest.test(text) && /(?:起草|草拟|拟(?:稿|消息|一|封|条)|写(?:封|一封|一条))/u.test(text)) return 'draft';
  if (revision.test(text)) return 'revise';
  if (draftRequest.test(text)) return 'draft';
}

export function localDraftOnly(input: string): boolean {
  return !!outgoingReviewIntent(input) || (!!outgoingDraftTurn(input) && !desktopStep.test(utterance(input)));
}

export function outgoingDialoguePrompt(input: string): string | undefined {
  const turn = outgoingDraftTurn(input);
  if (!turn) return;
  return (turn === 'revise' ? '若用户在改消息，仅改这一份正文，保留未要求改变的事实，不再操作笔记。' :
    '仅在对话中拟稿。若同时要求其他操作，分别核对实际结果，操作未获准也可拟稿。') +
    '只用用户明确提供或已核准的信息，不猜对象或数字。没有足够信息就追问，不生成草稿。' +
    '不得发送、代确认、借其他工具或委托外发。收件人和全文由本人核准。' +
    '拟好或改好后，将操作结果或说明写在前面，再另起一行写“消息草稿”（邮件写“邮件草稿”，下一行写“主题：…”），' +
    '随后另起一行写“正文：”和完整正文。正文后不要附加状态、说明或署名之外的内容。';
}

/** Voice draft routing has already been resolved by the host. Never parse a
 * transcript here, even for a clarification or a non-automatic send. */
export function outgoingVoicePrompt(args?: Record<string, unknown>): string {
  const heading = args?.channel === 'mail' ? '邮件草稿，下一行写“主题：…”' :
    args?.channel === 'lark' ? '飞书消息草稿' : '原渠道的邮件草稿或飞书消息草稿';
  return (args?.op === 'revise' ? '只修订当前草稿，保留未要求改变的事实。' : '仅在对话中拟稿。') +
    (args?.noEntryCode === true ? '不含入场码。' : '') +
    '不得发送、代确认、借其他工具或委托外发。信息不足只追问，不生成草稿。' +
    '拟好后另起一行写' + heading + '，随后另起一行写“正文：”和完整正文。不要附加说明。';
}
