import { arithmetic, arithmeticButton, containsAmounts, divided } from './freefall-arithmetic';
import { protectedField } from './freefall-fields';
import { calculationPlan, type DesktopPlan } from './freefall-plan';
import type { DialogueNote, NoteProgress } from './desktop-dialogue-note';
import type { VoiceDispatch } from './voice-intent';

type Fields = Record<string, unknown>;
type Source = {
  previous?: number;
  total?: number;
  bundle?: string;
  content?: string;
  note?: NoteProgress;
  portion?: { value: number; unit: string };
};
type Step = DesktopPlan['steps'][number] & { app?: string };
export type VoiceDesktopPlan = Omit<DesktopPlan, 'steps'|'note'> & {
  steps: Step[];
  app?: string;
  title?: string;
  region?: 'part'|'top'|'bottom'|'left'|'right'|'screen';
  reading?: boolean;
  quote?: boolean;
  followup?: boolean;
  unit?: string;
  share?: string;
  note?: DialogueNote;
};

const plain = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v) &&
  [null, Object.prototype].includes(Object.getPrototypeOf(v));
const only = (data: Fields, keys: string[]) => Object.keys(data).every(key => keys.includes(key));
const normal = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s/gu, '');
const fromSource = (source: string, value: unknown, max = 120): value is string =>
  typeof value === 'string' && value.length <= max && !!value.trim() && value.trim() === value &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && normal(source).includes(normal(value));
const literal = (source: string, value: unknown): value is string => fromSource(source, value, 4000) && source.includes(value);
const regions = ['part', 'top', 'bottom', 'left', 'right', 'screen'] as const;
const fixedKeys = ['tab','escape','up','down','left','right','home','end','pageUp','pageDown'];
const shortcuts = ['cmd+a','cmd+f','cmd+z','cmd+shift+z'];

function makeStep(source: string, step: Fields, previous: Source): Step[] | undefined {
  const { kind, input, label, key, dy, point, page, save } = step;
  const fields = (...keys: string[]) => only(step, ['kind','app', ...keys]);
  switch (kind) {
    case 'open': case 'capture': case 'read':
      if (fields()) return [{kind, action: kind === 'open' ? '打开应用窗口' : kind === 'read' ? '查看窗口' : '截取目标窗口'}];
      break;
    case 'click': case 'rightClick': case 'doubleClick': {
      if (!fields('input') || typeof input !== 'string') return;
      const digit = /^[零〇一二两三四五六七八九０-９0-9]$/u.test(input) ? arithmeticButton(input) : undefined;
      if (digit ? !containsAmounts(source,[Number(digit)]) : !fromSource(source, input, 140)) return;
      return [{kind, action: kind === 'click' ? '点击' : kind === 'rightClick' ? '右击' : '双击',
        input: digit ?? input}];
    }
    case 'type': case 'append':
      if (!fields('input','save') || !literal(source, input) ||
          (save !== undefined && (typeof save !== 'boolean' || (save && kind !== 'append')))) return;
      return [{kind, input, action: kind === 'type' ? '输入一行' : save ? '追加并保存' : '追加原文',
        ...(save && {save:true})}];
    case 'field': {
      if (!fields('input','label','reference') || !fromSource(source,label,80) || protectedField.test(label)) return;
      const portion = previous.portion;
      const reference = step.reference === 'portion' && input === undefined && portion?.unit === '元' &&
        /^(?:金额|预算|费用)\(元\)$/u.test(label.normalize('NFKC')) && /^\d+(?:\.\d{1,2})?$/u.test(String(portion.value));
      const value = reference ? String(portion.value) : step.reference === undefined && literal(source,input) ? input : undefined;
      if (!value) return;
      return [{kind:'click', field:true, input:label, action:'聚焦字段'}, {kind:'type', field:true, input:value, action:'填写并核对'}];
    }
    case 'scroll':
      if (!fields('dy','page') || typeof dy !== 'number' || !Number.isSafeInteger(dy) || !dy || Math.abs(dy)>1200 ||
          (page !== undefined && typeof page !== 'boolean') || (!page && !containsAmounts(source,[Math.abs(dy)]))) return;
      return [{kind, direction: Math.sign(dy), page: !!page, count: page ? undefined : Math.abs(dy),
        action: (dy < 0 ? '向上' : '向下') + '滚动' + (page ? '一页' : Math.abs(dy) + ' 像素')}];
    case 'key': case 'shortcut':
      if (fields('key') && typeof key === 'string' && (kind === 'key' ? fixedKeys : shortcuts).includes(key))
        return [{kind, key, action:'按键', input:key}];
      break;
    case 'move': case 'drag':
      if (fields('point') && Array.isArray(point) && point.length === (kind === 'move' ? 2 : 4) &&
          point.every(n => Number.isSafeInteger(n) && n >= 0) && containsAmounts(source,point))
        return [{kind, point:[...point], action:kind === 'move' ? '移动鼠标' : '拖动', input:point.join('，')}];
  }
}

function voiceNote(source: string, data: Fields, previous: Source, app?: string, followup?: boolean): DialogueNote | undefined {
  if (!only(data,['action','account','folder','title','text']) || (data.action !== 'check' && data.action !== 'append')) return;
  const { account, folder, title, text } = data;
  if ([account,folder,title].some(v => v !== undefined && !fromSource(source,v)) ||
      (text !== undefined && !literal(source,text))) return;
  const progress = previous.note;
  if (followup) {
    if (!progress || progress.state === 'rejected' || (app && normal(progress.target.app ?? '备忘录') !== normal(app)) ||
        (text && text !== progress.target.text)) return;
    const matches = (path: {account?:string;folder?:string;title:string}) =>
      [account,folder,title].every((v,i) => v === undefined || normal(String(v)) === normal([path.account,path.folder,path.title][i] ?? ''));
    if (progress.state !== 'choose') {
      if (progress.target.title && matches(progress.target)) return {...progress.target, action:'check'};
      return;
    }
    if (!account && !folder && !title) return;
    const candidates = progress.candidates?.filter(matches);
    if (candidates?.length !== 1) return;
    return {...progress.target,...candidates[0], action:data.action === 'append' ? 'append' : 'check'};
  }
  const content = typeof text === 'string' ? text : previous.content;
  if (!content || (!title && (!app || account || folder))) return;
  const path = {title:typeof title === 'string' ? title : '', ...(typeof folder === 'string' && {folder}),
    ...(typeof account === 'string' && {account}), ...(app && {app})};
  const lookup = (!app || ['备忘录','notes','com.apple.notes'].includes(normal(app))) && (!account || !folder);
  const retry = progress && progress.state !== 'rejected' && progress.target.text === content &&
    progress.target.title === path.title && progress.target.account === path.account &&
    progress.target.folder === path.folder && normal(progress.target.app ?? '备忘录') === normal(app ?? '备忘录');
  if (retry && !title) return;
  return {...path, text:content, action: lookup || retry || data.action === 'check' ? 'check' : 'append'};
}

/** The host resolves only structured arguments. Source comparisons are literal
 * provenance checks, never an inference of intent or an alternate plan. */
export function voiceDesktopPlan(source: string, dispatch: VoiceDispatch, previous: Source = {}): VoiceDesktopPlan | undefined {
  if (!source || source.length > 8000 || dispatch.kind === 'query' || dispatch.route !== 'desktop' ||
      !plain(dispatch.args)) return;
  const data = dispatch.args;
  const {operation, app, title, followup, launch, region, quote, steps, calculation, note} = data;
  if ((app !== undefined && !fromSource(source,app,255)) || (title !== undefined && !fromSource(source,title)) ||
      [launch,followup,quote].some(v => v !== undefined && typeof v !== 'boolean')) return;
  const base = {app, title, launch:launch === true, followup:followup === true};
  if (operation === 'read' || operation === 'capture') {
    if (launch || !only(data,['operation','app','title','region','quote','followup','launch']) ||
        (region !== undefined && !regions.some(r => r === region))) return;
    return {...base, reading:true, region:regions.find(r => r === region), quote:quote === true,
      steps:[{kind:operation, action:operation === 'capture' ? '截取目标窗口' : '查看窗口'}]};
  }
  if (operation === 'note') {
    const draft = data.draft;
    if (!plain(note) || !only(data,['operation','app','note','followup','draft']) || (draft !== undefined &&
        (!plain(draft) || !only(draft,['op','channel','recipient','noEntryCode']) || draft.op !== 'draft' ||
         (draft.channel !== 'mail' && draft.channel !== 'lark') ||
         (draft.recipient !== undefined && !fromSource(source,draft.recipient)) ||
         (draft.noEntryCode !== undefined && draft.noEntryCode !== true)))) return;
    const resolved = voiceNote(source,note,previous,app,followup === true);
    if (resolved) return {...base, app:resolved.app ?? 'com.apple.Notes', note:resolved, steps:[]};
    return;
  }
  if (operation !== 'operate' && operation !== 'calculate') return;
  const target = app ?? (followup ? previous.bundle : undefined);
  if (!target || (followup && (launch || !previous.bundle || previous.previous === undefined))) return;
  if (operation === 'calculate') {
    if (!only(data,['operation','app','title','launch','followup','calculation']) || !plain(calculation) ||
        !only(calculation,['left','right','operator','groups','unit','share'])) return;
    const {left, right, operator, groups, unit, share} = calculation;
    const split = left === 'total';
    const operand = split ? previous.total : left;
    if (typeof operand !== 'number' || typeof right !== 'number' ||
        (operator !== '+' && operator !== '-' && operator !== '×' && operator !== '÷') ||
        (split && (!followup || operator !== '÷')) || (groups !== undefined && typeof groups !== 'number') ||
        !containsAmounts(source,[...(!split ? [operand] : []), right, ...(groups !== undefined ? [groups] : [])]) ||
        (unit !== undefined && !fromSource(source,unit,8)) || (share !== undefined && !fromSource(source,share,8))) return;
    const baseCalc = arithmetic(operand,operator,right,split);
    const result = groups !== undefined ? divided(baseCalc,groups) : baseCalc;
    if (result) {
      const {steps} = calculationPlan(result,base.launch,followup ? String(previous.previous) : undefined);
      return {...base, app:target, unit, share, steps, calculation:result};
    }
    return;
  }
  if (!only(data,['operation','app','title','launch','followup','steps']) || !Array.isArray(steps) ||
      steps.length === 0 || steps.length > 12) return;
  const output: Step[] = [];
  for (const item of steps) {
    if (!plain(item) || (item.app !== undefined && (!fromSource(source,item.app,255) || followup || title))) return;
    const values = makeStep(source,item,previous);
    if (!values) return;
    const app = item.app ?? target;
    output.push(...values.map(step => ({...step, app})));
  }
  if (output.length > 12 || (followup && (previous.bundle !== 'com.apple.calculator' || output.length !== 1 ||
      output[0].kind !== 'click' || !/^\d$/u.test(output[0].input ?? '')))) return;
  // Names present only inside a payload cannot expand its destination.
  let targets = source;
  for (const step of output) {
    if ((step.kind === 'type' || step.kind === 'append') && step.input)
      targets = targets.replace(step.input, '');
  }
  if (output.some(step => step.app && !(followup && !app) && !fromSource(targets,step.app,255))) return;
  // Freefall can switch to a new app only after verifying the last action.
  // Refuse interleaved groups instead of reordering A → B → A into A → A → B.
  const visited = new Set<string>();
  for (const [i,step] of output.entries()) {
    const name = normal(step.app!);
    if (i && name !== normal(output[i-1].app!) && visited.has(name)) return;
    visited.add(name);
  }
  const fields = output.filter(s => s.field && s.kind === 'click');
  if (fields.length && (fields.length * 2 !== output.length || new Set(fields.map(s => normal(s.input!))).size !== fields.length)) return;
  if (output.some(s => s.save) && (output.length !== 1 || !title || !/^[^/\\]+\.(?:txt|md|csv|tsv)$/iu.test(title))) return;
  return {...base, app:target, steps:output};
}
