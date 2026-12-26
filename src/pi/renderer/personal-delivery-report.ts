import { deliverySupportFile, matchesRequestedFormat } from '../delivery-change';
import { provesPriority } from '../delivery-journal';
import { safeReadTargetPath } from '../shared';
import type { PersonalDeliveryItem, PersonalDeliveryReport } from '../personal-delivery';
import type { ReceiptCard, TaskFile } from './assistant-desk';

type Scope = NonNullable<PersonalDeliveryItem['delivery']>;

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
