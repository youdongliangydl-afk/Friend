import type { Goal, GoalCommand, GoalFollowup } from '../companion-contract';
import type { VoiceGoal } from '../voice-goal';
import { nextGoalDate } from '../goal-calendar';

export type GoalDraft = Extract<GoalCommand, {op:'goalCreate'}>;
export type GoalEdit = Omit<Extract<GoalCommand, {op:'goalUpdate'}>, 'op' | 'id' | 'version'>;
export type GoalFields = {
  title:string; count:string; deadline:string; mode:GoalFollowup; due:string; cadence:string; stages:string;
};
export type GoalIssues = Partial<Record<keyof GoalFields, string>>;

export function goalDateField(at?: number) {
  if (!at || !Number.isFinite(at)) return '';
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
export function goalWhen(at?: number) {
  return at ? new Date(at).toLocaleString('zh-CN', {
    year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
  }) : '';
}

export function goalRhythm(goal: Pick<Goal, 'followup' | 'cadenceDays' | 'due'>) {
  if (goal.followup === 'progress') return '更新实际进展后跟进';
  if (goal.followup === 'once') return '只跟进一次，之后暂停';
  const prefix = goal.cadenceDays === 7 ? '每周' + '日一二三四五六'[new Date(goal.due).getDay()]
    : goal.cadenceDays === 1 ? '每天' : '每 ' + goal.cadenceDays + ' 天';
  return prefix + ' ' + goalDateField(goal.due).slice(-5);
}

function numberOf(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const parts = value.replaceAll('两', '二').split('十');
  if (parts.length === 1) return parts[0].length === 1 ? digits.indexOf(parts[0]) : NaN;
  if (parts.length !== 2 || parts.some(n => n.length > 1)) return NaN;
  return (parts[0] ? digits.indexOf(parts[0]) : 1) * 10 + (parts[1] ? digits.indexOf(parts[1]) : 0);
}

const clock = /(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上)?([零一二三四五六七八九十两\d]{1,3})(?:[:：](\d{1,2})|[点时](半|[零一二三四五六七八九十两\d]{1,3}分?)?)/;
const datePart = /(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})[日号]?|今天|明天|后天|元旦/;
const weekday = /(每|下|本|这)?(?:周|星期|礼拜)([一二三四五六日天])/;
const cadence = /(?:每隔?|隔)([一二三四五六七八九十两\d]+)(天|日|周)|每天|每日|每晚|每早/;
const progress = /(?:更新|汇报|报告|有)(?:实际|新)?进[展度](?:时|后|再|才)|(?:按|根据)进[展度]|手动更新/;
const once = /只(?:需|要)?(?:跟进|提醒|问我|回顾)?一[次回]|单次/;

function parseTime(text:string) {
  const match = text.match(clock);
  if (!match) return;
  const [, part, hours, mins, suffix] = match;
  let hour = numberOf(hours);
  const minute = suffix === '半' ? 30 : numberOf(mins || suffix?.replace('分','') || '0');
  if (part && hour > 12) return;
  if ((/下午|晚上|傍晚/.test(part) && hour < 12) || (part === '中午' && hour < 8)) hour += 12;
  if ((part === '凌晨' || part === '上午') && hour === 12) hour = 0;
  if (hour >= 0 && hour < 24 && minute >= 0 && minute < 60) return {hour, minute};
}

function calendarDate(match: RegExpMatchArray, now: number, hour: number, minute: number) {
  const value = new Date(now);
  value.setHours(hour, minute, 0, 0);
  if (match[0].endsWith('天')) {
    value.setDate(value.getDate() + ['今天','明天','后天'].indexOf(match[0]));
  } else {
    const year = Number(match[1]) || value.getFullYear();
    const month = Number(match[2] || 1) - 1;
    const day = Number(match[3] || 1);
    value.setFullYear(year, month, day);
    if (!match[1] && value.getTime() <= now) value.setFullYear(year + 1, month, day);
    if (value.getMonth() !== month || value.getDate() !== day) return;
  }
  if (value.getHours() === hour && value.getMinutes() === minute) return value.getTime();
}

function schedule(text:string, now:number, fields:GoalFields, issues:GoalIssues, goal?:Goal) {
  const day = text.match(weekday);
  const interval = text.match(cadence);
  const at = text.match(datePart);
  const single = once.test(text);
  const manual = progress.test(text);
  const previous = new Date(goal?.due ?? now);
  const withoutDay = text.replace(weekday, ' ');
  const parsed = parseTime(withoutDay);
  let time = parsed ?? (goal && goal.followup !== 'progress' && !clock.test(text) && !/上午|下午|晚上|中午|早上|凌晨/.test(text)
    ? {hour:previous.getHours(), minute:previous.getMinutes()} : undefined);
  const ambiguous = /每月|每年|工作日|周末|不要|不再|取消|除外|隔周|单双周/.test(text) ||
    (day && weekday.test(text.replace(day[0], ''))) || /(?:周|星期)[一二三四五六日天][和或、至到][一二三四五六日天]/.test(text) ||
    (parsed && clock.test(withoutDay.replace(clock, ''))) || (manual && (day || interval || single || at)) ||
    (single && (day?.[1] === '每' || interval));
  if (ambiguous) {
    fields.due = '';
    issues.mode = '这句话里有多个时间或暂不支持的节奏。请明确选择一种安排。';
    return;
  }
  if (manual) {
    fields.mode = 'progress';
    fields.due = '';
    return;
  }
  if (!day && !interval && !at && !single && !parsed) {
    if (!goal) issues.mode = '请补充跟进方式。';
    else issues.due = '没有识别到新的时间。可以换个说法，或直接修改。';
    return;
  }
  fields.mode = single ? 'once' : day || interval ? 'periodic' : goal && (goal.followup ?? 'periodic') === 'periodic' ? 'periodic' : 'once';
  if (interval) fields.cadence = String(interval[1] ? numberOf(interval[1]) * (interval[2] === '周' ? 7 : 1) : 1);
  else if (day) fields.cadence = '7';
  if (!time && (clock.test(withoutDay) || /上午|下午|晚上|中午|早上|凌晨/.test(text) || (!day && !interval))) {
    issues.due = '请补充或修正第一次跟进的日期与时间。';
    fields.due = '';
    return;
  }
  // A time omitted from a recurring schedule is a visible suggestion only.
  time ??= {hour:10, minute:0};
  const next = new Date(now);
  next.setHours(time.hour, time.minute, 0, 0);
  if (at) {
    next.setTime(calendarDate(at, now, time.hour, time.minute) ?? NaN);
  } else if (day) {
    const target = '一二三四五六日'.indexOf(day[2].replace('天','日'));
    const diff = target - (next.getDay() + 6) % 7;
    next.setDate(next.getDate() + diff + (day[1] === '下' ? 7 : 0));
    if (next.getTime() <= now && !['本','这'].includes(day[1])) next.setDate(next.getDate() + 7);
  } else if (goal && !interval && previous.getTime() > now) {
    next.setTime(previous.getTime());
    next.setHours(time.hour, time.minute, 0, 0);
  } else if (next.getTime() <= now) next.setDate(next.getDate() + 1);
  if ((day && next.getDay() !== '日一二三四五六'.indexOf(day[2].replace('天','日'))) ||
      next.getHours() !== time.hour || next.getMinutes() !== time.minute) issues.due = '请核对对应的日期和时间。';
  fields.due = goalDateField(next.getTime());
}

export function initialGoalFields(goal?:Goal): GoalFields {
  return {
    title:goal?.title ?? '', count:goal?.repetitions ? String(goal.repetitions.target) : '',
    deadline:goalDateField(goal?.deadline), cadence:String(goal?.cadenceDays ?? 7),
    mode:goal?.followup ?? 'periodic', due:goalDateField(goal?.due), stages:'',
  };
}

/** Interpret common local calendar phrases only. Uncertain parts remain in a
 * reviewable draft. Parsing never updates a goal or calls the model. */
export function proposeGoal(input:string, now:number, goal?:Goal) {
  const fields = initialGoalFields(goal);
  const issues:GoalIssues = {};
  let message = input.normalize('NFKC').replace(/\s+/g, '')
    .replace(/(今年|明年)(?=\d{1,2}月)/g, part => String(new Date(now).getFullYear() + Number(part === '明年')) + '年');
  const skip = message.match(/(?:元旦|这次|本周|下次|下一次|第一次)?跳过(?:元旦|这次|本周|下次|下一次|第一次)?/);
  if (skip) message = message.replace(skip[0], '');
  const end = message.match(datePart);
  const asDeadline = end && (/(?:前|之前|以前|截止|到期)/.test(message.slice(end.index!, end.index! + end[0].length + 6)) ||
    /(?:截止到?|截至|最晚|到期日)$/.test(message.slice(0,end.index)) ||
    (!goal && !once.test(message) && !/起|开始|跟进一次/.test(message.slice(end.index!,end.index! + end[0].length + 4))));
  if (asDeadline && end) {
    const suffix = message.slice(end.index! + end[0].length);
    const timeText = suffix.match(clock);
    const token = timeText?.index === 0 ? timeText[0] : '';
    const time = token ? parseTime(token) : {hour:23,minute:59};
    fields.deadline = goalDateField(time && calendarDate(end, now, time.hour, time.minute));
    if (!fields.deadline) issues.deadline = '请核对截止日期。';
    message = message.replace(end[0] + token, ' ').replace(/(?:截止到?|截至|最晚)? (?:之前|以前|前|截止|到期)?/, '');
  }
  if (!goal) {
    const name = message.split(/[，,。！!；;]/).map(part => {
      if (progress.test(part)) return '';
      return part.replace(weekday, '').replace(cadence, '').replace(datePart, '').replace(clock, '').replace(once, '')
        .replace(/^(?:以后|请|帮我|替我|我想|我要|跟进|提醒我|督促我|问我|建立|新建|设立|设定|创建|添加|设置|一个|个|长期目标|[:：])+/, '')
        .replace(/(?:检查|跟进|提醒|回顾|问问我|问我|提醒我|询问)(?:一次)?(?:进[度展])?$/, '');
    }).filter(Boolean);
    fields.title = name.join('，');
    if (!fields.deadline && !issues.deadline) issues.deadline = '可以补充截止日，不限期请留空。';
    const count = fields.title.match(/([一二三四五六七八九十两\d]+)次/);
    if (count) fields.count = String(numberOf(count[1]));
  }
  if (!goal || !asDeadline || weekday.test(message) || cadence.test(message) || clock.test(message) || progress.test(message))
    schedule(message, now, fields, issues, goal);
  if (skip && fields.mode === 'periodic' && fields.due) {
    const first = new Date(fields.due);
    if (skip[0].includes('元旦') && (first.getMonth() !== 0 || first.getDate() !== 1))
      issues.due = '元旦不是下次跟进日，请核对你想跳过的日期。';
    else fields.due = goalDateField(nextGoalDate({due:+first, cadenceDays:Number(fields.cadence), calendarSchedule:true}));
  } else if (skip) issues.mode = '请核对要跳过的周期。';
  return {fields, issues:{...validateGoal(fields, now, goal), ...issues}};
}

export function validateGoal(fields:GoalFields, now:number, goal?:Goal) {
  const issues:GoalIssues = {};
  if (!fields.title.trim() || fields.title.trim().length > 160) issues.title = '请填写 1 至 160 字的目标。';
  if (goal?.repetitions && !fields.count) issues.count = '请保留已记录的次数。';
  if (fields.count && (!Number.isInteger(+fields.count) || +fields.count < 1 || +fields.count > 99 ||
      (goal?.repetitions && +fields.count < goal.repetitions.completed))) issues.count = '次数须为 1 至 99 的整数，且不少于已完成次数。';
  if (fields.mode === 'periodic' && (!Number.isInteger(+fields.cadence) || +fields.cadence < 1 || +fields.cadence > 3650))
    issues.cadence = '间隔须为 1 至 3650 天的整数。';
  const checkDate = (value:string) => value && goalDateField(Date.parse(value)) === value && Date.parse(value) > now;
  if (fields.deadline && !checkDate(fields.deadline)) issues.deadline = '请填写将来的截止时间或清空截止时间。';
  if (fields.mode !== 'progress') {
    if (!checkDate(fields.due)) issues.due = '请填写将来的跟进时间。';
    else if (fields.deadline && fields.due >= fields.deadline) issues.due = '跟进时间须早于截止时间。';
  }
  const names = stageNames(fields);
  if (names.length > 12 || names.some(name => name.length > 120)) issues.stages = '最多 12 个阶段，每个阶段最多 120 字。';
  return issues;
}

function stageNames(fields:GoalFields) {
  return [...new Set(fields.stages.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
}

export function goalDraft(fields:GoalFields, confirmationId:string):GoalDraft {
  return {
    op:'goalCreate', confirmationId, title:fields.title.trim(), stages:stageNames(fields),
    followup:fields.mode, cadenceDays:+fields.cadence || 7,
    ...(fields.mode !== 'progress' && {due:Date.parse(fields.due)}),
    ...(fields.deadline && {deadline:Date.parse(fields.deadline)}),
    ...(fields.count && {targetCount:+fields.count}),
  };
}

export function goalChange(fields:GoalFields, goal:Goal):GoalEdit {
  const draft = goalDraft(fields, '');
  const edit:GoalEdit = {action:'change'};
  if (draft.title !== goal.title) edit.title = draft.title;
  if (draft.followup !== (goal.followup ?? 'periodic')) edit.followup = draft.followup;
  if (fields.deadline !== goalDateField(goal.deadline)) edit.deadline = draft.deadline ?? 0;
  if (draft.cadenceDays !== goal.cadenceDays && fields.mode === 'periodic') edit.cadenceDays = draft.cadenceDays;
  if (draft.targetCount && draft.targetCount !== goal.repetitions?.target) edit.targetCount = draft.targetCount;
  if (draft.due && (fields.due !== goalDateField(goal.due) || Object.keys(edit).length > 1)) edit.due = draft.due;
  return edit;
}

export type GoalRequest = {
  id:string; owner:string; text:string; at:number;
  target?:{id:string; version:number};
  preview?:{fields:GoalFields;issues:GoalIssues};
};

// Project the host's structured proposal into the existing editable card.
// Never use the transcript to select a goal, infer a date, or change a goal.
export function dictatedGoalRequest(owner:string,text:string,input:VoiceGoal,goal?:Goal):GoalRequest|undefined {
  if(input.operation!==(goal?'change':'create') || (goal && (input.stages?.length ||
     (goal.state!=='active' && goal.state!=='paused'))))return;
  const fields=initialGoalFields(goal);
  if(input.title!==undefined)fields.title=input.title;
  if(input.targetCount!==undefined)fields.count=String(input.targetCount);
  if(input.deadline!==undefined)fields.deadline=input.deadline;
  if(input.followup!==undefined)fields.mode=input.followup;
  if(input.cadenceDays!==undefined)fields.cadence=String(input.cadenceDays);
  if(input.due!==undefined)fields.due=input.due;
  if(input.stages)fields.stages=input.stages.join('\n');
  if(fields.mode==='progress')fields.due='';
  if(fields.mode==='periodic' && input.cadenceDays===undefined && (!goal || goal.followup==='once' || goal.followup==='progress'))
    fields.cadence='';
  const at=Date.now();
  const issues=validateGoal(fields,at,goal);
  if(!goal && input.followup===undefined)issues.mode='请补充跟进方式。';
  return {owner,text,id:crypto.randomUUID(),at,preview:{fields,issues},
    ...(goal && {target:{id:goal.id,version:goal.version}})};
}

/** Only an unambiguous plain-text goal request enters the local review flow.
 * The caller must first exclude replies, quotes, other matter links and files. */
export function mainGoalRequest(owner:string, message:string, creating:boolean, target?:Goal):GoalRequest | undefined {
  const text = message.replace(/^【语音转写】/, '').trim();
  if (!text || text.length > 1500 || /[@\n`“”「」《》?？]|:\/\/|^\/|(?:^|\s)~?\/\S|文件|附件|引用|发给|发邮件|发送|假设|比如|例如|不要|不用|取消|怎么|如何|为什么|是否|能否|需要吗|可以吗|翻译|解释|写一|生成|总结|文档|链接|分享|转发|发出|通知他|演示|例子|[.](?:md|docx?|pdf|xlsx?|csv)\b/i.test(text)) return;
  const normalized = text.replace(/\s+/g, '');
  const cadenceHint = weekday.test(normalized) || cadence.test(normalized);
  if (target) {
    if (target.state !== 'active' && target.state !== 'paused') return;
    if (!/^(?:帮我|请|以后|把|这个|目标|下次|跟进|节奏|时间|改成|改为|调整到|改到|推迟到|改期|调整为|调整|截止到|提醒|从|每(?:周|天|隔|星期))/.test(normalized)) return;
    if (!/改成|改为|调整到|改到|推迟到|改期|调整为|跟进|提醒|跳过|问我|截止到|以后/.test(normalized) ||
      !(cadenceHint || clock.test(normalized) || datePart.test(normalized) || progress.test(normalized))) return;
  } else if (!creating) {
    const explicit = /^(?:帮我|请|我想|我要|替我)*(?:建立|新建|设立|设定|创建|添加|设置)(?:一个|个)?长期目标/.test(normalized);
    const continuing = cadenceHint && /跟进|检查|提醒我|问问我|问我|督促/.test(normalized) &&
      /(?:[一二三四五六七八九十两\d]+次|长期目标|长期跟进)/.test(normalized);
    if (!explicit && !continuing) return;
  }
  return {owner, text, id:crypto.randomUUID(), at:Date.now(), ...(target && {target:{id:target.id, version:target.version}})};
}
