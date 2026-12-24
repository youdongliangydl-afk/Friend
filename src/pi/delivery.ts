import type { Message, Task } from './shared';

/** Count Unicode code points and logical lines; spaces are content and final line endings are ignored. */
export function textMetrics(text: string) {
  const content = text.replace(/(?:\r\n|\r|\n)+$/, '');
  return {
    characters: Array.from(content).length,
    lines: content.length ? content.split(/\r\n|\r|\n/).length : 0,
  };
}

export type DeliveryFile = Task['files'][number];
export interface DeliverySource {
  version: string;
  url: string;
  title: string;
  citedBy: string[];
}

// A citation is a complete URL token, not a fragment embedded in another link or path.
const urlContinuation = /[a-z0-9._~:/?#@!$&*+,;=%-]/i;
const citationClose = /[\s\])>。！、，；）”’"'`]/u;

function citedBoundary(text: string, start: number, length: number): boolean {
  if (start > 0 && urlContinuation.test(text[start - 1])) return false;
  const after = text[start + length];
  if (after === undefined) return true;
  if (!citationClose.test(after)) return false;
  if (after === ')' || after === ']') {
    const rest = text.slice(start + length + 1);
    return !/^\.?[a-z0-9/_?=&%#@~+-]/i.test(rest);
  }
  return true;
}

// Link presence is evidence about a specific file snapshot, not a claim that
// the page supports the report or that all pages must be cited.
export function deliverySources(current: Message[], files: DeliveryFile[]): DeliverySource[] {
  const pages = new Map<string, DeliverySource>();
  for (const m of current) {
    if (
      m.role !== 'tool' ||
      m.tool !== 'fetch_url' ||
      m.error ||
      m.running ||
      !m.httpStatus ||
      m.httpStatus < 200 ||
      m.httpStatus >= 300
    )
      continue;
    const source = m.sources?.[0];
    if (
      typeof source?.url !== 'string' ||
      source.url.length > 4096 ||
      !/^https?:\/\//i.test(source.url) ||
      !URL.canParse(source.url)
    )
      continue;
    pages.delete(source.url);
    pages.set(source.url, {
      version: m.id,
      url: source.url,
      title: typeof source.title === 'string' ? source.title.slice(0, 180) : '',
      citedBy: [],
    });
  }
  const recent = [...pages.values()].slice(-16);
  if (!recent.length) return [];
  const versions = new Map(
    files.filter((f) => f.snapshotAvailable && f.version).map((f) => [f.version!, f.path]),
  );
  for (const m of current) {
    if (
      m.role !== 'tool' ||
      !m.file ||
      m.file !== versions.get(m.id) ||
      !m.applied ||
      m.running ||
      m.error ||
      m.priorWorkspace ||
      !m.after
    )
      continue;
    for (const source of recent) {
      let i = m.after.indexOf(source.url);
      while (i >= 0) {
        if (citedBoundary(m.after, i, source.url.length)) {
          if (source.citedBy.length < 8) source.citedBy.push(m.id);
          break;
        }
        i = m.after.indexOf(source.url, i + source.url.length);
      }
    }
  }
  return recent;
}
export type DeliveryMetric = keyof ReturnType<typeof textMetrics>;
export interface DeliveryDifference {
  taskId: string;
  sessionId: string;
  path: string;
  version: string;
  metric: DeliveryMetric;
  reported: number;
  actual: number;
  claim: string;
}

interface DeliveryTarget {
  taskId: string;
  title: string;
  file: DeliveryFile;
}

type DeliveryTask = Pick<Task, 'sessionId' | 'files' | 'runs'>;

/** Choose the latest delivery for each path in this run, including read-only revisions. */
export function runDeliveryFiles(
  task: DeliveryTask,
  runId: string | undefined,
  at = Infinity,
  legacyVersions: ReadonlySet<string> = new Set(),
) {
  const chain = new Set<string>();
  let run = runId;
  while (run && !chain.has(run)) {
    chain.add(run);
    run = task.runs.find((item) => item.id === run && item.sessionId === task.sessionId)?.revisionOf;
  }
  const newest = new Map<string, DeliveryFile>();
  for (const file of task.files.slice().sort((a, b) => b.at - a.at)) {
    if (file.sessionId !== task.sessionId || file.at > at || newest.has(file.path)) continue;
    if (file.runId ? chain.has(file.runId) : file.version && legacyVersions.has(file.version)) {
      newest.set(file.path, file);
    }
  }
  return [...newest.values()];
}

/** Only the original applied tool result can establish an immutable snapshot's metrics. */
export function deliverySnapshot(file: DeliveryFile, messages: Message[]): DeliveryFile {
  const receipt =
    file.version &&
    messages.find(
      (m) =>
        m.id === file.version &&
        m.role === 'tool' &&
        m.file === file.path &&
        m.applied === true &&
        !m.error &&
        !m.running &&
        !m.priorWorkspace &&
        typeof m.after === 'string',
    );
  return {
    ...file,
    snapshotAvailable: Boolean(receipt),
    characters: undefined,
    lines: undefined,
    ...(receipt ? textMetrics(receipt.after!) : {}),
  };
}

const subject =
  /文件|文档|全文|正文|文本|文案|稿件|交付|写入|保存|生成|\b(?:file|document|text|draft|contents)\b/i;
const count =
  /(?:(字符数|字数|行数|character count|line count)\s*(?:为|是|[:：=])?\s*(\d{1,9})\b|(?<!\d)(\d{1,9})\s*(?:个\s*)?(字符|字(?!节|母|样|符|典)|行(?!动|为|程|政|业|间)|characters?\b|chars?\b|lines?\b))/giu;
const qualifierBefore =
  /(?:第|约|大约|大概|近|逾|超过|不足|少于|多于|至少|至多|最多|最少|不超过|不低于|以内|上限|下限|限制|要求|目标|预计|预计为|计划|应为|需为|需要|控制在|每(?:行|段|个|份)?|新增|增加|减少|删减|删除|省略|从|由|[<>≤≥≈~～]|\d\s*[-—–至到]|\b(?:at most|at least|up to|under|over|about|approximately|max(?:imum)?|min(?:imum)?|limit|less than|more than|each))\s*(?:为|是|[:：=])?\s*$/i;
const qualifierAfter =
  /^\s*(?:以内|之内|以下|以上|左右|上下|起步|起算|多|余|上限|下限|限制|要求|目标|阈值|(?:[-—–~～至到])\s*\d|(?:改|调整|缩短|压缩|增加|减少|变)为|的(?:限制|要求|目标|内容示例)|(?:or more|or less|minimum|maximum|limit)\b)/i;
const alternativeMetric =
  /不(?:计|含|包括)(?:空格|标点|头尾|换行)|去(?:除|掉)(?:空格|标点)|净字数|汉字数|\b(?:excluding|without)\s+(?:punctuation|spaces?)\b/i;
const partialOrHistorical =
  /(?:标题|小标题|首行|首段|首句|末行|第\s*\d+\s*(?:行|段|句)|每行|每段|每份|修改前|修订前|上一版|旧版|原稿|原文|此前|之前|\b(?:previous|old|before)\b)[^,，;；。!?！？]{0,24}$/i;
const aggregate =
  /(?:全部|所有|两份|多份|两项|多项|合并|合计|总计|总共|共计)(?:的)?(?:文件|文档|任务|材料|稿件)|(?:文件|文档|任务|材料|稿件)(?:的)?(?:总计|合计)|\bcombined\b/i;

function names(target: DeliveryTarget, targets: DeliveryTarget[]) {
  const base = target.file.path.split('/').at(-1) ?? target.file.path;
  const stem = base.replace(/\.[^.]+$/, '');
  const single = targets.filter((item) => item.taskId === target.taskId).length === 1;
  return [target.file.path, base, stem, ...(single ? [target.title] : [])].filter((name) => name.length > 1);
}

function mentions(clause: string, name: string) {
  const index = clause.toLocaleLowerCase().indexOf(name.toLocaleLowerCase());
  if (index < 0) return false;
  return (
    !/^[a-z0-9_.-]+$/i.test(name) ||
    (!/[a-z0-9_]/i.test(clause[index - 1] ?? '') && !/[a-z0-9_]/i.test(clause[index + name.length] ?? ''))
  );
}

/** Detect direct, attributable file-length claims; leave ambiguous or differently counted quantities alone. */
export function deliveryDifferences(report: string, targets: DeliveryTarget[]): DeliveryDifference[] {
  if (!targets.length) return [];
  const differences: DeliveryDifference[] = [];
  const body = report
    .replace(/^\s*>.*$/gm, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
    .replace(/[*`]/g, '');
  for (const sentence of body.split(/[\n\r。；;！？!?]+|\.\s+/)) {
    if (alternativeMetric.test(sentence)) continue;
    let named: DeliveryTarget | undefined;
    let precedingMetric = false;
    for (const clause of sentence.split(/(?<!\d)[,，]|[,，](?!\d)/)) {
      const followsCount = precedingMetric;
      precedingMetric = false;
      const explicit = targets.filter((target) =>
        names(target, targets).some((name) => mentions(clause, name)),
      );
      if (explicit.length) named = explicit.length === 1 ? explicit[0] : undefined;
      const target =
        explicit.length > 1 ? undefined : (named ?? (targets.length === 1 ? targets[0] : undefined));
      if (
        !target ||
        target.file.snapshotAvailable === false ||
        !target.file.version ||
        aggregate.test(clause)
      )
        continue;

      for (const match of clause.matchAll(count)) {
        const claim = match[0],
          index = match.index!,
          before = clause.slice(0, index),
          after = clause.slice(index + claim.length);
        const directlyNamed = named === target;
        if (
          !directlyNamed &&
          !subject.test(sentence) &&
          !match[1] &&
          !/^\s*[:：()（）-]*\s*$/.test(before + after)
        )
          continue;
        if (qualifierBefore.test(before) || qualifierAfter.test(after) || partialOrHistorical.test(before))
          continue;
        const metric = /行|line/i.test(match[1] ?? match[4]) ? 'lines' : 'characters';
        // Measurements of a source, quote or table may share the sentence with a delivery.
        // Require a direct total or an adjacent file name for both lines and characters.
        const prefix = before.trim().replace(/[（(：:\s]+$/u, '');
        const total =
          /^(?:文件|全文|正文|文档|文本|文案|稿件)?(?:共计|共|合计|总计|一共|包含|共有|有|为|是|长度为)?$/u;
        const metricSubject =
          /(?<!来源|原始|输入|引用|抓取|参考|网页|页面|外部|上游)(?:文件|全文|正文|整份文档|文档|稿件|文本|文案)(?:共计|共|总计|一共|共有|有|为|是|长度为)?$/u;
        const attached =
          explicit.length === 1 &&
          names(target, targets).some((name) => {
            const offset = prefix.toLocaleLowerCase().lastIndexOf(name.toLocaleLowerCase());
            return offset >= 0 && total.test(prefix.slice(offset + name.length).replace(/^[（(：:\s]+/u, ''));
          });
        if (
          metric === 'lines' &&
          /(?:\d\s*[,，、\/~～至到—–-]|第|行号|原始|来源|源数据|编号|line)\s*[:：]?\s*$/iu.test(before)
        )
          continue;
        const standalone = !prefix && !!match[1];
        if (
          !(
            standalone ||
            attached ||
            metricSubject.test(prefix) ||
            (followsCount && total.test(prefix)) ||
            (directlyNamed && /^(?:共计|共|总计|共有)$/u.test(prefix))
          )
        )
          continue;
        precedingMetric = true;
        const actual = target.file[metric],
          reported = Number(match[2] ?? match[3]);
        if (!Number.isSafeInteger(actual) || actual === reported) continue;
        const difference: DeliveryDifference = {
          taskId: target.taskId,
          sessionId: target.file.sessionId,
          path: target.file.path,
          version: target.file.version,
          metric,
          actual: actual!,
          reported,
          claim,
        };
        if (
          !differences.some(
            (d) =>
              d.taskId === difference.taskId &&
              d.version === difference.version &&
              d.metric === metric &&
              d.reported === reported,
          )
        )
          differences.push(difference);
      }
    }
  }
  return differences;
}
