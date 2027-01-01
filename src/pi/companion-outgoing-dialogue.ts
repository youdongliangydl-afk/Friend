import { noOutgoingEntryCode } from './companion-outgoing-privacy';
import type { CompanionOutgoingKind } from './companion-outgoing-contract';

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
