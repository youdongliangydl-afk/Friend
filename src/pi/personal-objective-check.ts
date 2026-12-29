import { conclusionEnd, sourceParagraph } from './verified-location';
import { Check } from 'typebox/value';
import { deliveryDifferences } from './delivery';
import { isArchivedDeliveryVersion } from './delivery-document';
import { numericTokens } from './delivery-source';
import type { PersonalDeliveryReport } from './personal-delivery';
import type { PersonalVerification, PersonalVerificationEvidence } from './personal-verification-contract';
import { collectEvidence, identity, scopeFingerprint, type PersonalVerificationContext } from './personal-objective-check-evidence';
import { citationFact, compareFacts, type Fact } from './personal-objective-check-facts';
import { objectiveReviewSchema } from './personal-objective-check-schema';

const repairLimit = 2;
const unique = (values: string[]) => [...new Set(values)];
const deliverable = (kind: PersonalVerificationEvidence['kind']) => kind === 'file' || kind === 'body';

function visible(text: string) {
  return text.trim().length > 0 && !/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:^|\s)(?:\/(?:Users|home|private|tmp)\/|[a-z]:\\|file:\/\/)|\b(?:task_(?:review|inspect|create|continue|request|run_once)|delegationId|sessionId|runId|taskId)\b/iu.test(text);
}

// A repeated excerpt cannot establish a location. Preserve physical CRLF
// line numbers without guessing based on similarity to the published answer.
function quotedLines(text: string | undefined, excerpt: string) {
  if (!text || !excerpt.trim()) return;
  const quote = excerpt.trim();
  const start = text.indexOf(quote);
  if (start < 0 || text.indexOf(quote, start + 1) !== -1) return;
  const count = (s: string) => s.match(/\r\n?|\n/gu)?.length ?? 0;
  const first = 1 + count(text.slice(0, start));
  return Array.from({ length: count(quote) + 1 }, (_, index) => first + index);
}

const mergeLines = (a: number[], b: number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y);

function combinedSummaries(conclusion: string, report: PersonalDeliveryReport) {
  const compact = (s: string) => s.replace(/[\s\p{P}]/gu, '');
  const expected = compact(conclusion);
  if (!expected) return true;
  if (report.items.length < 2) return false;
  let remaining = expected;
  for (const item of report.items) {
    const summary = compact(item.summary);
    if (!summary || !remaining.includes(summary)) return false;
    remaining = remaining.replace(summary, '').replace(compact(item.title), '');
  }
  return !remaining;
}

/** Use the reviewed extracts, not all numbers seen anywhere in the session.
 * The manager remains responsible for the meaning, units and period of a claim. */
function supportedNumbers(conclusion: string, extracts: string[]) {
  const canonical = (s: string) => s.normalize('NFKC').replace(/[,\s¥元]/gu, '').replace(/(\.\d*?)0+$/u, '$1').replace(/\.$/u, '');
  function quantities(text: string) {
    // The table tracer intentionally excludes rates from decimal arithmetic.
    // A conclusion can still cite a rate, but only as that same rate.
    const rates = text.normalize('NFKC').replaceAll('−', '-')
      .matchAll(/(?<![\d.,+\-])([+\-]?\d+(?:,\d{3})*(?:\.\d+)?)\s*([%‰])/gu);
    return [...numericTokens(text).map(t => canonical(t.text)), ...Array.from(rates, m => canonical(m[1]) + m[2])];
  }
  const values = new Set(extracts.flatMap(quantities));
  return quantities(conclusion).every(value => values.has(value));
}

/** Pure gate for an ordinary same-matter review. Never calls a tool or changes a
 * task. A terminal claim can only travel with the same, current evidence set. */
export function verifyPersonalDelivery(
  report: PersonalDeliveryReport,
  context: PersonalVerificationContext = {},
): PersonalVerification {
  const fingerprint = scopeFingerprint(report, context);
  const stop = (problem: string, state: 'incomplete' | 'missing' = 'incomplete'): PersonalVerification => ({
    state, fingerprint, conclusion: '这次委托还没有全部核实。', limitations: [problem], basis: [], evidence: [],
    repairTaskIds: [], nextStep: state === 'missing' ? '补齐所需材料后，再核对受影响的内容。' : '先核对当前要求和原始材料，保留已完成的部分。',
  });
  if (context.expectedFingerprint !== undefined && context.expectedFingerprint !== fingerprint)
    return stop('要求、来源或成果版本已变更，原核对结果不再适用。');
  const { artifacts, missingOutputs, problem, missing } = collectEvidence(report, context);
  if (problem) return stop(problem);
  const { review } = context;
  if (!Check(objectiveReviewSchema, review))
    return missing ? stop(missing, 'missing') : stop('还需对照原始目标，给出有当前版本依据的整体判断。');
  const { conclusion, basis, limitations = [], issues = [], nextStep } = review;
  if (![conclusion, ...limitations, ...issues.map(i => i.detail), ...(nextStep !== undefined ? [nextStep] : [])].every(visible))
    return stop('请用面向本次委托的结论说明已核实内容和局限。');

  const facts: Fact[] = [];
  const extracts: string[] = [];
  const evidence = new Map<string, PersonalVerificationEvidence>();
  const covered = new Set<string>();
  const cited = new Set<string>();
  for (const citation of basis) {
    const { taskId, version, page, quote } = citation;
    const key = identity(taskId, version);
    const artifact = artifacts.get(key);
    if (!artifact) return stop('所引材料与本次成果不对应，需核对当前版本。');
    const fact = citationFact(citation, artifact);
    if (!fact) return stop('所引原文、数字或页码无法在对应版本核实。');
    if (fact !== 'reference') {
      if (!visible(fact.key) || !visible(fact.value)) return stop('请核对引用的指标与取值。');
      facts.push(fact);
      extracts.push(fact.value);
    }
    if (quote) extracts.push(quote);
    if (page) extracts.push(String(page));
    const { ref } = artifact;
    if (deliverable(ref.kind)) {
      if (!artifact.pages.size && !isArchivedDeliveryVersion(version))
        return stop('未能读取与本版相符的成果快照，需先确认原件。');
      if (artifact.pages.size && !quote) return stop('请提供与本版成果一致的简短原文，单凭文件版本无法核实内容。');
      covered.add(taskId);
    }
    cited.add(key);
    const link = JSON.stringify([key, page]);
    const pin = evidence.get(link) ?? { ...ref, ...(page && { page }) };
    const { disposition, limitationIndex, subject } = citation;
    if (subject && ref.kind === 'input' && visible(subject) && !/[\\/\n\r]/u.test(subject)) pin.subject = subject.trim();
    if (disposition || limitationIndex) {
      if (ref.kind !== 'input' || !quote || page !== undefined)
        return stop('请用本轮输入材料的原文说明采用情况或限制。');
      if (disposition) {
        if (!context.decided || (pin.disposition && pin.disposition !== disposition))
          return stop('未取得本轮一致的决定依据，暂时无法确认采用情况。');
        pin.disposition = disposition;
      }
      if (limitationIndex && !limitations[limitationIndex - 1]) return stop('请核对尚未确认的事项与原文。');
    }
    let sourceLines: number[] | undefined;
    if (quote && ref.kind === 'input' && artifact.path && /\.(txt|md|markdown)$/iu.test(artifact.path) &&
        !report.items.find(item => item.taskId === taskId)?.inputSources?.some(s => s.version === version && s.projection)) {
      const lines = quotedLines(artifact.pages.get(0), quote);
      if (lines && limitationIndex) {
        const text = limitations[limitationIndex - 1];
        const refs = pin.limitations ??= [];
        const note = refs.find(row => row.text === text);
        if (note) note.lines = mergeLines(note.lines, lines);
        else refs.push({ text, lines });
      } else if (lines) {
        sourceLines = lines;
        pin.lines = mergeLines(pin.lines ?? [], lines);
      }
    }
    if (!limitationIndex && disposition !== 'superseded' && (page || sourceLines)) {
      const end = conclusionEnd(conclusion.trim(), quote) ?? conclusionEnd(conclusion.trim(), citation.value);
      if (end !== undefined) {
        const locations = pin.locations ??= [];
        if (!locations.some(loc => loc.end === end && loc.lines?.[0] === sourceLines?.[0]))
          locations.push({end, ...(sourceLines && { lines: sourceLines,
            paragraph: sourceParagraph(artifact.pages.get(0)!, sourceLines) })});
      }
    }
    evidence.set(link, pin);
  }

  const { repair, conflicts, basis: checked } = compareFacts(facts);
  for (const [taskId, paths] of missingOutputs) repair.set(taskId, '要求的「' + paths.join('」、「') + '」尚未交付。');
  const gaps: string[] = missing ? [missing] : [];
  for (const issue of issues) {
    if (issue.taskId !== undefined && !report.items.some(i => i.taskId === issue.taskId))
      return stop('待核对的内容不属于本次委托。');
    if (issue.kind === 'missing') gaps.push(issue.detail);
    if (issue.kind === 'choice') conflicts.push(issue.detail);
    if (issue.kind === 'repair') {
      if (!issue.taskId || !covered.has(issue.taskId)) return stop('补做范围没有对应的已核成果。');
      if (!repair.has(issue.taskId)) repair.set(issue.taskId, issue.detail);
    }
  }

  // A decision, missing input or exhausted retry budget never authorizes another
  // operation. Unknown outcomes remain behind the manager's original gates.
  const targets = [...repair.keys()].sort();
  const exhausted = targets.some(id => {
    const attempts = context.tasks?.find(t => t.taskId === id)?.attempts ?? 0;
    return !Number.isSafeInteger(attempts) || attempts < 0 || attempts >= repairLimit;
  });
  const refs = [...evidence.values()];
  const result = {
    fingerprint, evidence: refs,
    basis: unique([...checked, ...refs.filter(r => r.kind !== 'web').map(r => r.label + (r.page ? ' · 第 ' + r.page + ' 页' : ''))]),
  };
  if (gaps.length || conflicts.length || targets.length) {
    const state = gaps.length ? 'missing' : conflicts.length ? 'choice' : exhausted ? 'incomplete' : 'repair';
    return {
      ...result, state, conclusion: '已核对现有材料，还有影响结论的缺口。',
      limitations: unique([...gaps, ...conflicts, ...repair.values(), ...(exhausted ? ['补做后仍有差异，已停止自动重试。'] : []), ...limitations]),
      nextStep: state === 'missing' ? '补齐必需材料后再核对。' : state === 'choice' ? '确认采用的口径后，只更新受影响的部分。' :
        state === 'repair' ? '只补做有差异的部分，再核对整份结果。' : '保留现有成果，先查清差异原因。',
      repairTaskIds: state === 'repair' ? targets : [],
      ...(state === 'repair' && { repairDetails: targets.map(taskId => ({ taskId, detail: repair.get(taskId)! })) }),
    };
  }

  for (const task of context.tasks ?? []) {
    if (!covered.has(task.taskId)) return stop('尚有成果缺少本版文件或正文依据。');
    const outputs = task.outputs ?? [];
    const required = outputs.length ? outputs : report.items.find(i => i.taskId === task.taskId)!.files.map(f => f.path);
    const exact = (s: string) => s.normalize('NFC').replace(/^\.\//u, '');
    const has = (path: string, kind: 'file' | 'input') => [...artifacts].some(([id, a]) =>
      a.ref.kind === kind && a.ref.taskId === task.taskId && a.path && exact(a.path) === exact(path) && cited.has(id));
    if (required.some(p => !has(p, 'file')) || task.inputs?.some(p => !has(p, 'input')))
      return stop('还需逐项核对本次要求的成果和原始材料。');
  }
  if (combinedSummaries(conclusion, report))
    return stop('请针对原始目标给出整体结论，逐项摘要不能说明整件事已经完成。');
  const files = report.items.flatMap(i => i.files.map(file => ({ taskId: i.taskId, title: i.title, file })));
  if (deliveryDifferences(conclusion, files).length || !supportedNumbers(conclusion, extracts))
    return stop('整体结论中的数字缺少相符的本版依据，请先核对引用与结论。');
  return { ...result, state: 'verified', ...(context.decided && { decided: true }), conclusion: conclusion.trim(), limitations: unique(limitations),
    ...(nextStep && { nextStep: nextStep.trim() }), repairTaskIds: [] };
}
