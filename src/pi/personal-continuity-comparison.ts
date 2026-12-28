import { createHash } from 'node:crypto';
import { sourceRows } from './delivery-source-rows';
import type { PersonalComparison, PersonalCondition, PersonalContinuityView } from './personal-continuity-contract';
import { exactFields, validId } from './personal-continuity-revision';
import { validScheduleSpec } from './schedule';
import { safeReadTargetPath } from './shared';

interface Source {
  label: string;
  path: string;
  previousPath?: string;
  operation: 'count' | 'distinct' | 'sum';
  column?: string;
  basisColumns?: string[];
  sampleColumn?: string;
}

export interface Followup {
  taskId: string;
  title: string;
  at: number;
  expiresAt: number;
  repeatMinutes?: number;
  condition?: PersonalCondition;
  sources: Source[];
}

function field(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value &&
    value.length <= 80 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

// Only explicit tabular sources. The scheduled reader must never discover a
// substitute by basename, traverse a tree, or interpret a spreadsheet formula.
function sourcePath(input: unknown): input is string {
  return safeReadTargetPath(input) && input.length <= 512 && !/[\\:*?"<>|]/u.test(input) &&
    input.split('/').every(part => part && !part.startsWith('.') &&
      !/^(?:node_modules|credentials?|secrets?|private|passwords?|tokens?)(?:[._-]|$)/iu.test(part)) &&
    /\.(?:csv|tsv|json)$/iu.test(input);
}

function parseSource(raw: unknown): Source {
  if (!exactFields(raw,['label','path','previousPath','operation','column','basisColumns','sampleColumn']) ||
      !field(raw.label) || !sourcePath(raw.path) ||
      (raw.previousPath !== undefined && !sourcePath(raw.previousPath)) ||
      (raw.operation !== 'count' && raw.operation !== 'distinct' && raw.operation !== 'sum') ||
      (raw.operation === 'count' ? raw.column !== undefined : !field(raw.column)) ||
      (raw.sampleColumn !== undefined && !field(raw.sampleColumn)) ||
      (raw.basisColumns !== undefined && (!Array.isArray(raw.basisColumns) || !raw.basisColumns.length ||
        raw.basisColumns.length > 8 || !Array.from(raw.basisColumns).every(field))))
    throw Error('请列清项目内的表格、指标、分组和核对口径。');
  const columns = [...(raw.basisColumns ?? []),raw.sampleColumn,raw.column].filter(field);
  if (new Set(columns).size !== columns.length) throw Error('指标、分组和口径请分别列明。');
  return {
    label: raw.label, path: raw.path, previousPath: raw.previousPath, operation: raw.operation,
    column: raw.column as string | undefined, basisColumns: raw.basisColumns, sampleColumn: raw.sampleColumn,
  };
}

export function parseCondition(raw: unknown): PersonalCondition {
  if (!exactFields(raw,['operator','threshold']) ||
      typeof raw.operator !== 'string' || !['gt','gte','lt','lte'].includes(raw.operator) ||
      typeof raw.threshold !== 'number' || !Number.isFinite(raw.threshold) ||
      total([String(raw.threshold)]) !== raw.threshold)
    throw Error('请指定明确的比较条件及有效阈值，最多六位小数。');
  return {operator:raw.operator as PersonalCondition['operator'],threshold:raw.threshold};
}

export function parseFollowup(raw: unknown): Followup {
  if (!exactFields(raw,['taskId','title','at','expiresAt','sources','repeatMinutes','condition']) || !validId(raw.taskId) ||
      !field(raw.title) || typeof raw.at !== 'number' || typeof raw.expiresAt !== 'number' ||
      !validScheduleSpec({ kind: 'once', at: raw.at }) || !validScheduleSpec({ kind: 'once', at: raw.expiresAt }) ||
      raw.expiresAt <= raw.at || !Array.isArray(raw.sources) || !raw.sources.length || raw.sources.length > 8)
    throw Error('请指定一个项目任务、资料、首次检查时间和有效期限。');
  const sources = Array.from(raw.sources,parseSource);
  if (new Set(sources.map(s => s.label)).size !== sources.length) throw Error('请为每项核对使用不同的名称。');
  const plan: Followup = { taskId:raw.taskId,title:raw.title,at:raw.at,expiresAt:raw.expiresAt,sources };
  if (raw.repeatMinutes !== undefined) {
    const minutes = raw.repeatMinutes;
    if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 525600 ||
        raw.expiresAt - raw.at <= minutes * 60_000 || raw.expiresAt - raw.at > minutes * 60_000 * 10_000)
      throw Error('请明确周期与截止时间，至少相隔一分钟，共核对 2 至 10000 次。');
    plan.repeatMinutes = minutes;
  }
  if (raw.condition !== undefined) {
    if (!plan.repeatMinutes || sources.length !== 1 || sources[0].sampleColumn || sources[0].previousPath)
      throw Error('条件跟进需要指定核对周期及一个未分组的本期指标。');
    plan.condition = parseCondition(raw.condition);
  }
  return plan;
}

export function describeSource(s: Source, absolute = false): PersonalContinuityView['sources'][number] {
  const measure = s.operation === 'count' ? '统计数据行数' :
    s.operation === 'sum' ? '合计「' + s.column + '」' : '按「' + s.column + '」去重计数';
  const basis = [measure, s.sampleColumn && '按「' + s.sampleColumn + '」分组',
    absolute ? '只判断本期数值' : !s.previousPath ? '仅看新增样本' : !s.basisColumns && '缺少口径字段，不比较增减',
    s.basisColumns && '核对口径「' + s.basisColumns.join('、') + '」',
  ].filter(Boolean).join('，');
  return { label:s.label,path:s.path,previousPath:s.previousPath,basis };
}

type Group = { name: string; basis?: string; value?: number };
/** Store only the aggregate, digest and sample key, never raw rows or source prompts. */
export type Observation = { hash: string; identity: string; groups: Group[] };
export type Capture = (path: string) => { hash: string; identity: string; content: string } | undefined;

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// Reject ambiguous formats, unsafe rounding and blanks rather than treating
// a missing observation as zero. Decimal sums use integer millionths.
const scale = 1_000_000;
function total(values: string[]) {
  let sum = 0n;
  for (const value of values) {
    const parts = /^(-?)(\d{1,15})(?:\.(\d{1,6}))?$/u.exec(value);
    if (!parts) return;
    sum += BigInt(parts[1] + parts[2] + (parts[3] ?? '').padEnd(6,'0'));
  }
  const result = Number(sum) / scale;
  if (Number.isSafeInteger(Number(sum)) && Math.round(result * scale) === Number(sum)) return result;
}

function observe(source: Source, path: string, capture: Capture): Observation | undefined {
  const file = capture(path);
  if (!file) return;
  const parsed = sourceRows(path,file.content);
  const first = parsed.rows[0];
  if (!parsed.complete || !first || (/\.json$/iu.test(path) && !first.fields)) return;
  const fields = first.fields ?? first.cells;
  if (!fields.every(field) || new Set(fields).size !== fields.length) return;
  const rows = first.fields ? parsed.rows : parsed.rows.slice(1);
  if (!rows.length) return;
  const groupBy = source.sampleColumn ? fields.indexOf(source.sampleColumn) : -1;
  const measure = source.column ? fields.indexOf(source.column) : -1;
  if ((source.sampleColumn && groupBy < 0) || (source.column && measure < 0)) return;
  const keys = source.basisColumns?.map(name => fields.indexOf(name)) ?? [];
  const samples = new Map<string, { keys: Set<string>; values: string[] }>();
  for (const row of rows) {
    const name = groupBy < 0 ? '' : row.cells[groupBy];
    if (groupBy >= 0 && (!field(name) || name === 'null')) return;
    const sample = samples.get(name) ?? { keys: new Set<string>(), values: [] };
    const basis = keys.map(key => row.cells[key]);
    sample.keys.add(basis.length && basis.every(value => field(value) && value !== 'null') ? JSON.stringify(basis) : '');
    sample.values.push(measure < 0 ? '' : row.cells[measure]);
    samples.set(name,sample);
    if (samples.size > 32) return;
  }
  const groups = [...samples].map(([name,sample]) => {
    const key = sample.keys.size === 1 ? [...sample.keys][0] : undefined;
    const value = source.operation === 'count' ? sample.values.length : source.operation === 'sum' ?
      total(sample.values) : sample.values.every(v => v && v === v.trim() && v !== 'null') ? new Set(sample.values).size : undefined;
    return { name, basis: key ? digest(key) : undefined, value };
  });
  return { hash:file.hash, identity:file.identity, groups };
}

export function captureBaseline(plan: Followup, capture: Capture) {
  return plan.sources.map(source => source.previousPath ? observe(source,source.previousPath,capture) ?? null : null);
}

export function compareSources(plan: Followup, baseline: (Observation | null)[], capture: Capture) {
  const observations: (Observation | null)[] = [];
  const comparisons: PersonalComparison[] = [];
  for (const [index,source] of plan.sources.entries()) {
    const {path,label} = source;
    const now = observe(source,path,capture);
    observations.push(now ?? null);
    const prior = baseline[index];
    if (!now) {
      comparisons.push({label,path,status:'missing',detail:'本期资料缺失或无法完整核对，没有沿用旧数值。'});
      continue;
    }
    if (prior?.hash === now.hash) {
      comparisons.push({label,path,status:'unchanged',detail:'资料与上期相同，尚未核实有新数据。'});
      continue;
    }
    const names = new Set([...now.groups.map(g => g.name), ...(prior?.groups.map(g => g.name) ?? [])]);
    for (const name of names) {
      const item = {label:name ? label + ' · ' + name : label,path};
      const current = now.groups.find(g => g.name === name);
      const previous = prior?.groups.find(g => g.name === name);
      if (current?.value === undefined) {
        comparisons.push({...item,status:'missing',detail:'本期缺少对应样本或有效数值，未作推算。'});
      } else if (!previous && (!source.previousPath || prior)) {
        comparisons.push({...item,status:'new',current:current.value,detail:'新增样本单列，本期为 ' + current.value + '，不计入原样本增减。'});
      } else if (previous?.value === undefined || !current.basis || current.basis !== previous.basis) {
        comparisons.push({...item,status:'incomparable',current:current.value,
          detail:'本期为 ' + current.value + '，上期依据不完整或口径不同，不比较增减。'});
      } else {
        const difference = Math.round(current.value * scale) - Math.round(previous.value * scale);
        if (!Number.isSafeInteger(difference)) {
          comparisons.push({...item,status:'incomparable',detail:'差值超出可精确核对的范围，未估算增减。'});
          continue;
        }
        const delta = difference / scale;
        comparisons.push({...item,status:'comparable',previous:previous.value,current:current.value,delta,
          detail:'同口径从 ' + previous.value + ' 到 ' + current.value +
            (delta === 0 ? '，持平。' : (delta > 0 ? '，增加 ' : '，减少 ') + Math.abs(delta) + '。')});
      }
    }
  }
  return { comparisons, observations };
}
