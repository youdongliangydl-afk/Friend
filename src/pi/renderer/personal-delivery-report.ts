import { deliverySupportFile, matchesRequestedFormat } from '../delivery-change';
import { provesPriority } from '../delivery-journal';
import { safeReadTargetPath, type Message } from '../shared';
import { unacceptedSteps } from '../joint-delivery-result';
import { isHttp403Failure, isHttp413Error, requestRefusedHint } from './error-retry';
import { cancelledOperationText } from '../personal-failure';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../personal-delivery';
import type { ReceiptCard, TaskFile } from './assistant-desk';

type Scope = NonNullable<PersonalDeliveryItem['delivery']>;

/** Only for host diagnostics with no model prose. Never interpret a status
 * code alone as evidence of a provider outage, a write or a successful retry. */
export function readablePersonalFailure(raw: string, httpStatus?: number, published = false) {
  const text = raw.trim();
  if (isHttp403Failure(text, httpStatus)) return requestRefusedHint;
  if (isHttp413Error({ role: 'assistant', error: true, text, httpStatus }))
    return '本次内容过大，请精简文字或减少附件后再试。';
  const status = /^(?:HTTP\s*|(?:API\s+error|status(?:\s+code)?)\s*[:(]?\s*)?([45]\d{2})\b/i.exec(text);
  const code = httpStatus ?? (status ? Number(status[1]) : undefined);
  const technical = /[\r\n{}]|^\[|https?:\/\/|错误码|状态码|\b(?:status code|HTTP|request[_ -]?id|stack|authorization|bearer|api[_ -]?key|error[_ -]?code)\b|\/[\w.-]+\//i;
  if (!code && /\p{Script=Han}/u.test(text) && text.length <= 240 &&
      !technical.test(text) && !/\bE[A-Z_]{4,}\b/.test(text)) return text;
  if (code === 401 || /permission denied|access denied|unauthorized|forbidden|权限不足|未获授权|拒绝访问/i.test(text))
    return '本次请求未获授权，请先检查访问权限。';
  if (code === 429) return '请求暂时受限，请稍后再试。';
  return (published ? '' : '请求未完成，') + '结果尚未确认。可以先让我核对进展，再决定是否继续。';
}

function missingResult(item: PersonalDeliveryItem) {
  switch (item.failureEvidence) {
    case 'conflict': return '文件有冲突，暂时不能确认最终版本。';
    case 'missing': return '缺少指定文件的交付记录。';
    case 'invalid': return '文件版本核对未通过。';
    case 'system': return readablePersonalFailure(item.summary, undefined, true);
    default: return '这部分结果未通过核对。';
  }
}

/** Project the same words for reading, copying and quoting. The stored message
 * also contains execution titles and raw failure notes, which stay in Work. */
export function personalReportMessage(message: Message, cards?: readonly ReceiptCard[]): Message {
  const report = message.personalDelivery;
  if (message.role !== 'assistant') return message;
  if (!report) {
    // Pi sets emptyFailure only when there was no model answer. Partial
    // responses, truncations and genuine answers must keep their exact text.
    if (!message.error || !message.emptyFailure || message.lengthTruncated) return message;
    return { ...message, text: readablePersonalFailure(message.text, message.httpStatus) };
  }
  const unavailable = () => ({ ...message, text: '暂时无法查看这份汇报。', personalDelivery: undefined });
  if (report.id !== message.id || cards?.length !== report.items.length) return unavailable();
  const blocked = unacceptedSteps(report);
  const results = new Set<string>();
  const gaps = new Set<string>();
  const changes = new Set<string>();
  let completed = 0;
  for (const item of report.items) {
    const accepted = !blocked.has(item) && item.status !== 'failed';
    const found = cards.filter(c => c.task.id === item.taskId && c.runId === item.runId &&
      c.task.sessionId === item.sessionId && c.task.matterId === item.matterId &&
      c.status === (accepted ? 'done' : 'failed') &&
      !(c.task.projectParticipation && (c.task.projectParticipation.withdrawn || c.task.takeover)));
    if (found.length !== 1) return unavailable();
    if (!accepted) {
      if (!blocked.has(item)) gaps.add(missingResult(item));
    } else {
      completed++;
      if (item.summary.trim()) results.add(item.summary.trim());
      if (item.files.length !== found[0].files.length || found[0].files.some(file => !file.snapshotAvailable))
        gaps.add('部分文件缺少可查看的本版快照。');
    }
    for (const effect of item.effects ?? []) {
      if (safeReadTargetPath(effect.path))
        changes.add((effect.kind === 'remove' ? '已移除 ' : '已写入 ') + effect.path);
    }
  }
  for (const step of report.unstarted ?? [])
    gaps.add(step.reason === 'failed' ? '前面的结果未通过核对，后续部分尚未开始。' : '原版本已变化，后续部分已停止。');
  const cancelled = cancelledOperationText(report);
  if (cancelled && !cards[0].files.length && !cards[0].presentation) return { ...message, text: cancelled };
  // A single, verified refusal explains why this requested edit has no
  // output. It says nothing about the file's current contents or other work.
  const only = report.items.length === 1 ? report.items[0] : undefined;
  if (!report.unstarted?.length && only?.status === 'failed' && only.failureEvidence === 'missing' &&
      !only.files.length && only.effects?.length === 0 && safeReadTargetPath(only.cancelledOverwrite)) {
    const name = only.cancelledOverwrite.split(/[\\/]/).at(-1)!;
    const target = /^[\p{L}\p{N} ._-]+$/u.test(name) ? '「' + name + '」' : '原文件';
    return { ...message, text: '已取消对' + target + '的覆盖。这次修改没有写入。' };
  }
  const pair = cards[0]?.presentation;
  if (!pair && report.verification) {
    const check = report.verification;
    const incomplete = completed !== report.items.length || !!report.unstarted?.length;
    const verified = check.state === 'verified' && !incomplete && !gaps.size;
    const limitations = [...new Set([...check.limitations, ...gaps])];
    // Mirror the published public text, without raw task titles or notes.
    const text = [check.conclusion, ...(check.basis.length ? ['核对依据 · ' + check.basis.join('、')] : []),
      ...limitations, check.nextStep]
      .filter(Boolean).join('\n\n');
    return { ...message, text, personalDelivery: { ...report, verification: {
      ...check, state: check.state === 'verified' && !verified ? 'incomplete' : check.state,
      limitations,
    } } };
  }
  const title = completed < report.items.length || report.unstarted?.length
    ? completed ? '本次交付部分完成。' : '本次交付未完成。'
    : pair ? '第 ' + pair.version + ' 版交付 · ' + pair.required.join('、') : '';
  const details = pair ? [pair.summary, ...pair.limitations] : [...results];
  const text = [title, ...details, ...gaps, ...changes].filter(Boolean).join('\n\n');
  return { ...message, text: text || (completed ? '本次交付已完成。' : '尚无可核对的结果。') };
}

export interface PersonalDeliveryPresentation {
  build: ReceiptCard;
  check: ReceiptCard;
  version: number;
  required: string[];
  priority: string[];
  priorityDelivered: boolean;
  excluded: string[];
  retained: number;
  verified: NonNullable<Scope['verified']>;
  summary: string;
  limitations: string[];
  independentSummary: string;
  files: TaskFile[];
  supportFiles: TaskFile[];
}

/** Resolve links only within the published revision, including the old workspace-ID prefix. */
export function personalDeliveryFile({ build }: PersonalDeliveryPresentation, path: string) {
  const { sessionId, workspace } = build.task;
  const prefixed = workspace.split('/').at(-1) === sessionId;
  return build.files.find((file) => file.path === path || (prefixed && path === sessionId + '/' + file.path));
}

const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((item, i) => item === b[i]);
const count = (value: number, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;

// Move explicitly labelled prose out of the main result. Keep Markdown structures intact.
function summaryWithLimitations(summary: string) {
  const marker = /(?:^|(?<=[。！？\n]))[ \t]*(?:\*\*)?(?:已知限制|限制|局限|风险|验证边界)(?:\*\*)?[：:](?:\*\*)?[ \t]*/u;
  const match = !/^\s*(?:```|~~~)/m.test(summary) && marker.exec(summary);
  if (!match) return { summary, limitations: '' };
  const start = match.index + match[0].length;
  const newline = summary.indexOf('\n', start);
  const end = newline < 0 ? summary.length : newline;
  const limitations = summary.slice(start, end).trim();
  if (!limitations) return { summary, limitations: '' };
  return { summary: summary.slice(0, match.index).trimEnd() + summary.slice(end), limitations };
}

const missingVisual = /(?:未(?:做|进行|完成)|未经)[^。；\n]{0,14}(?:目视|人工视觉|人工验收|视觉验收|视觉检查)/u;

function independentLimitations(summary: string, visible: string) {
  const explicit = summaryWithLimitations(summary).limitations;
  const limitations = explicit ? [explicit] : [];
  if (/^\s*(?:```|~~~)/m.test(summary)) return limitations;
  for (const clause of summary.split(/(?<=[。！？；])|\r?\n/u).map((part) => part.trim())) {
    // Keep the whole clause for a blocked or incomplete check so its cause remains visible.
    const blocked = /权限(?:被拒|不足)|沙箱拒绝|未在[^。；\n]{0,24}(?:重跑|复验)|(?:无法|未能)(?:验证|核验|重跑|复验)/u.test(clause);
    const untested = /未(?:覆盖|核验|验证|进行人工|做人工)/u.exec(clause);
    const visual = missingVisual.exec(clause);
    const caveat = blocked ? clause : visual && missingVisual.test(visible) ? '' :
      visual ? clause.slice(visual.index) : untested ? clause.slice(untested.index) : '';
    if (caveat && !visible.includes(caveat) && !limitations.some((item) => item.includes(caveat)))
      limitations.push(caveat);
  }
  return limitations;
}

function orderedDeliveryFiles(files: TaskFile[], scope: Scope) {
  const ordered = [...scope.priority, ...scope.required];
  const rank = (file: TaskFile) => ordered.findIndex((item) => {
    const path = file.path.toLowerCase();
    const name = item.toLowerCase();
    return name === path || name === path.split('/').at(-1) ||
      (!matchesRequestedFormat(item, '') && matchesRequestedFormat(item, path));
  });
  const ranked = files.map((file) => ({ file, rank: rank(file) }));
  const requested = ranked.filter((item) => item.rank >= 0).sort((a, b) => a.rank - b.rank);
  const other = ranked.filter((item) => item.rank < 0).map(({ file }) => file);
  const isSupport = (file: TaskFile) => deliverySupportFile(file.path, [], '');
  const outputs = [...requested.map(({ file }) => file), ...other.filter((file) => !isSupport(file))];
  const support = other.filter(isSupport);
  return requested.length && files.length > 2
    ? { files: outputs, supportFiles: support }
    : { files: [...outputs, ...support], supportFiles: [] };
}

export function personalDeliveryPresentation(report: PersonalDeliveryReport, cards: ReceiptCard[]): PersonalDeliveryPresentation | undefined {
  if (report.unstarted?.length || report.items.length !== 2 || cards.length !== 2) return;
  const build = report.items.find((item) => item.delivery?.role === 'build');
  const check = report.items.find((item) => item.delivery?.role === 'check');
  const scope = build?.delivery;
  const checked = check?.delivery;
  const verified = scope?.verified;
  const evidence = checked?.verified;
  if (!build || !check || !scope || !checked || !verified || !evidence) return;

  if (
    (build.status ?? 'done') !== 'done' || (check.status ?? 'done') !== 'done' ||
    !build.matterId || build.matterId !== check.matterId ||
    build.taskId === check.taskId || build.sessionId === check.sessionId || build.runId === check.runId ||
    !scope.id || scope.id !== checked.id || !count(scope.version, 1) || scope.version !== checked.version ||
    !scope.required.length || !sameList(scope.required, checked.required) ||
    !sameList(scope.priority, checked.priority) || !sameList(scope.excluded, checked.excluded) ||
    !count(scope.retained) || scope.retained !== checked.retained ||
    !count(verified.files, 1) || verified.files !== evidence.files ||
    !count(verified.tests, 1) || verified.tests !== evidence.tests ||
    !count(verified.pages) || verified.pages !== evidence.pages ||
    !sameList(verified.footers, evidence.footers) ||
    verified.footers.some((page) => !count(page, 1) || page > verified.pages) ||
    build.effects?.length || check.effects?.length
  ) return;

  const buildCard = cards.find((card) => card.task.id === build.taskId);
  const checkCard = cards.find((card) => card.task.id === check.taskId);
  if (
    !buildCard || !checkCard || check.files.length ||
    build.files.length !== verified.files || buildCard.files.length !== verified.files ||
    new Set(build.files.map((file) => file.path)).size !== verified.files ||
    buildCard.files.some((file) => !safeReadTargetPath(file.path) || file.snapshotAvailable !== true ||
      file.sessionId !== build.sessionId || file.runId !== build.runId)
  ) return;

  const main = summaryWithLimitations(build.summary);
  return {
    build: buildCard,
    check: checkCard,
    version: scope.version,
    required: scope.required,
    priority: scope.priority,
    priorityDelivered: provesPriority(scope.priorityProof, scope, report.delegationId, build),
    excluded: scope.excluded,
    retained: scope.retained,
    verified,
    summary: main.summary,
    limitations: [main.limitations, ...independentLimitations(check.summary, build.summary)].filter(Boolean),
    independentSummary: check.summary,
    ...orderedDeliveryFiles(buildCard.files, scope),
  };
}
