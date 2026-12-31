import type { Meeting, MeetingInput, MeetingParty, MeetingReply, WatchTarget } from './companion-contract';
import { outgoingEmail, outgoingSentScope } from './companion-outgoing-contract';

const pad=(n:number)=>String(n).padStart(2,'0');
export const meetingClock=(minutes:number)=>pad(Math.floor(minutes/60))+':'+pad(minutes%60);
const dayOf=(d:Date)=>[d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-');

const interval=/(?<!\d)(?<!\d:)(\d{1,2}):([0-5]\d)\s*(?:[-~–—至到]|\bto\b)\s*(\d{1,2}):([0-5]\d)(?![\d:])/giu;
const uncertain=/不|没|无空|无法|未必|有事|已满|占用|忙|冲突|待定|待确认|未确认|暂定|可能|也许|如果|假如|取消|作废|撤回|原定|之前是|原来|改期|另约|据说|他说|她说|转发|引用|例如|要看|再看|看情况|左右|大概|估计|备选|或者|能否|是否|可否|吗|嘛|[?？>“”「」"]|\b(?:not|cannot|can't|busy|unavailable|cancel\w*|maybe|tentative|if|or)\b/iu;
const availability=/有空|可以|可用|可配合|都在|能到|能来|方便|能参加|没问题|空闲|可安排|能安排|可出席|可参加|在场|\b(?:available|free)\b/iu;

function withoutDeadline(text:string) {
  // Only remove an explicit, trailing reply cutoff. A condition or refusal
  // after the cutoff is still part of the evidence and must not be erased.
  return text.normalize('NFKC').trim().replace(
    /[,。;!\n]\s*(?:还请|请)?(?:在)?(?:今天|明天)?\s*\d{1,2}:\d{2}\s*(?:之)?前(?:回复|答复|告知|告诉我|确认|通知)(?:我|就好|即可)?[。.!]*$/u,'');
}

export function meetingDateMatches(quote:string,day:string,at:number) {
  const text=withoutDeadline(quote).replace(interval,'');
  const event=new Date(day+'T00:00:00');
  if (/每周|每月|每天|每日|下下周|隔周|上周|上星期|上个月|下周(?![一二三四五六日天])|下个月|大后天/u.test(text)) return false;
  for (const match of text.matchAll(/(?:(\d{4})[-/年])?(\d{1,2})[-/月](\d{1,2})(?:日|号)?/gu)) {
    if ((match[1] && Number(match[1])!==event.getFullYear()) ||
        Number(match[2])!==event.getMonth()+1 || Number(match[3])!==event.getDate()) return false;
  }
  for (const match of text.matchAll(/([本这上下]?)(?:周|星期|礼拜)([一二三四五六日天])/gu)) {
    const weekday='日一二三四五六'.indexOf(match[2]==='天'?'日':match[2]);
    if (event.getDay()!==weekday) return false;
    if (match[1]) {
      const date=new Date(at);
      const week=match[1]==='下'?7:match[1]==='上'?-7:0;
      date.setDate(date.getDate()+week+(weekday||7)-(date.getDay()||7));
      if (dayOf(date)!==day) return false;
    }
  }
  for (const match of text.matchAll(/今天|明天|后天|昨天|前天/gu)) {
    const date=new Date(at);
    date.setDate(date.getDate()+['前天','昨天','今天','明天','后天'].indexOf(match[0])-2);
    if (dayOf(date)!==day) return false;
  }
  return true;
}

/** A single stated local interval, never two timestamps spliced out of prose,
 * a reply deadline, a question, or a reference to a different date. */
export function meetingTime(quote:string,day:string,at:number) {
  const text=quote.normalize('NFKC').trim();
  const matches=[...text.matchAll(interval)];
  if (matches.length!==1) return;
  const m=matches[0],start=Number(m[1])*60+Number(m[2]),end=Number(m[3])*60+Number(m[4]);
  if (start>=end || end>1440) return;
  const claim=withoutDeadline(text);
  const context=claim.replace(interval,'').trim();
  if (!claim.includes(m[0]) || uncertain.test(claim.replace(/没问题|还没预订|尚未预订/gu,'')) ||
      /上次|此前|从前|之前|原来|以往|下次|待安排|待议|或是|改为|改成|改到|调整为|时区|(?:纽约|北京|东京|上海|本地|当地)时间|\b(?:UTC|GMT|[A-Z]{2,3}[SD]T)\b|[+-]\d\d:?\d\d/iu.test(context) ||
      /\d:\d{2}|[AP]\.?M\.?\b/iu.test(context) || /(?:上午|下午|晚上|中午)\s*\d/iu.test(claim) ||
      !meetingDateMatches(claim,day,at)) return;
  if (context && !availability.test(claim) &&
    !/^(?:[本这下]?(?:周|星期|礼拜)[一二三四五六日天]|(?:\d{4}[-/年])?\d{1,2}[-/月]\d{1,2}[日号]?|今天|明天|后天)?[\s。.!！]*$/u.test(context)) return;
  return {start,end};
}

export function manualMeetingReply(quote:string,day:string,at:number,key:string):MeetingReply {
  if (typeof quote!=='string'||!quote.trim()||quote.length>2000||/[\0\u202a-\u202e\u2066-\u2069]/u.test(quote))
    throw Error('请粘贴这位联系人的回复原文，最多 2000 字。');
  return {quote:quote.trim(),at,key,source:'manual',...meetingTime(quote,day,at)};
}

export function alignMeeting(input:Pick<Meeting,'day'|'duration'|'parties'>):Meeting {
  const {day,duration,parties}=input;
  const meeting:Meeting={day,duration,parties,status:'pending'};
  if (parties.some(p=>p.unavailable||p.reply?.start===undefined||p.reply.end===undefined)) return meeting;
  const start=Math.max(...parties.map(p=>p.reply!.start!));
  const end=start+duration;
  const latest=Math.min(...parties.map(p=>p.reply!.end!));
  if (end<=latest) return {...meeting,status:'aligned',start,end};
  // If extending just one window cannot solve the conflict we cannot choose
  // a recipient. In particular, never wrap to another calendar day.
  const conflict:Meeting={...meeting,status:'conflict',gap:end-latest};
  if (end>1440) return conflict;
  conflict.start=start;conflict.end=end;
  const short=parties.filter(p=>p.reply!.end!<end);
  if (short.length!==1) return conflict;
  const [party]=short;
  conflict.askId=party.id;
  conflict.body=party.name+'你好，请问 '+day+' 的 '+meetingClock(start)+' 至 '+meetingClock(end)+' 可以安排吗？';
  return conflict;
}

function label(text:string) {
  if (typeof text!=='string'||!text.trim()||text.length>60||/[\p{Cc}\p{Cf}<>]/u.test(text))
    throw Error('请填写每个人的姓名和分工，各不超过 60 字。');
  return text.trim();
}

function source(target:WatchTarget,sender?:string) {
  if (!target||typeof target.object!=='string'||typeof target.filter!=='string'||target.filter.trim().length<2||
    target.filter.length>80||/[\p{Cc}\p{Cf}]/u.test(target.filter)) throw Error('请为每个自动来源填写 2 到 80 字的事项关键词。');
  const {kind,object}=target;
  const address=typeof sender==='string'?sender.trim():'';
  if (kind==='mail' && outgoingEmail(address) && !outgoingSentScope(object))
    return {sender:outgoingEmail(address)!,target:{kind,object,filter:target.filter.trim()}};
  if (kind==='lark' && /^oc_[\w-]{4,125}$/u.test(object) && /^ou_[\w-]{4,128}$/u.test(address))
    return {sender:address,target:{kind,object,filter:target.filter.trim()}};
  throw Error('请核对已授权的收件邮箱和发件人地址，或飞书会话和发送者 ID。');
}

export function createMeeting(input:MeetingInput,now:number,deadline:number,id:()=>string) {
  if (!input||typeof input.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(input.day)) throw Error('请选择活动日期。');
  const {day,duration}=input;
  const event=new Date(day+'T00:00:00');
  if (dayOf(event)!==day||day<dayOf(new Date(now))||deadline>new Date(day+'T23:59:59.999').getTime())
    throw Error('请核对活动日期，跟进期限最晚到活动当天。');
  if (!Number.isInteger(duration)||duration<1||duration>1440) throw Error('活动时长应为 1 至 1440 分钟。');
  if (!Array.isArray(input.parties)||input.parties.length<2||input.parties.length>8) throw Error('请指定 2 到 8 位联系人。');
  const names=new Set<string>(),identities=new Set<string>();
  const parties=Array.from(input.parties,row=>{
    const name=label(row?.name),role=label(row?.role);
    const key=name.normalize('NFKC').toLowerCase();
    if (names.has(key)) throw Error('请用不同的称呼区分每个人。');
    names.add(key);
    const party:MeetingParty={id:id(),name,role};
    if (row.target!==undefined||row.sender!==undefined) {
      const binding=source(row.target!,row.sender);
      const identity=JSON.stringify([binding.target.kind,binding.target.object,binding.sender]);
      if (identities.has(identity)) throw Error('同一个来源的发件人只能选择一次。');
      identities.add(identity);
      Object.assign(party,binding);
    }
    if (row.quote!==undefined&&row.quote!=='') party.reply=manualMeetingReply(row.quote,day,now,id());
    return party;
  });
  return alignMeeting({day,duration,parties});
}

/** Renderer-only, read-once paste preview. No persisted identity or source. */
export function previewMeeting(input:MeetingInput,now=Date.now()) {
  let next=0;
  const meeting=createMeeting(input,now,now,()=>String(++next));
  if (meeting.parties.some(p=>p.target)) throw Error('仅核对本次粘贴的原文。');
  return meeting;
}
