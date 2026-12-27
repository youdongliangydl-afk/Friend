import { safeReadTargetPath, type FileResult, type Message, type View } from '../shared';
import { checkEvidence, workChecks, type IssueLocation } from './work-issue-model';
import { isAppliedFileChange, type ChangeTurn } from './workbench-diff-model';

// The grouped card replaces only the duplicate presentations of a single,
// immutable receipt. Do not merge different versions by filename or time.
export function focusReceipt(turn: ChangeTurn): Message | undefined {
  if (!turn.number || turn.changes.length !== 1 || turn.proposals.length) return;
  const [entry] = turn.changes;
  if (
    !isAppliedFileChange(entry) ||
    entry.truncated ||
    !entry.id ||
    !['write', 'edit'].includes(entry.tool ?? '') ||
    !entry.afterHash ||
    entry.hash !== entry.afterHash ||
    entry.after === undefined ||
    !(entry.beforeHash === null || (entry.beforeHash && entry.before !== undefined))
  )
    return;
  return entry;
}

/** The diagnostic can only select a location in its own receipt. Never
 * interpret a dictated string or a path in free-form output as a read target. */
export function locationSource(view: View, row: Message, where: IssueLocation) {
  const index = view.messages.indexOf(row);
  if (index < 0 || row.priorWorkspace || !where.line || !safeReadTargetPath(where.path)) return;
  const evidence = checkEvidence(view, row);
  if (
    !evidence.problem ||
    evidence.changed ||
    evidence.truncated ||
    workChecks(view)[0] !== row ||
    !evidence.locations.some((l) => l.path === where.path && l.line === where.line)
  )
    return;
  for (let i = index - 1; i >= 0; i--) {
    const m = view.messages[i];
    if (m.priorWorkspace || m.tool === 'run_shell' || m.tool === 'run_tests') return;
    if (m.file !== where.path || m.role !== 'tool') continue;
    if (
      !isAppliedFileChange(m) ||
      !['edit', 'write'].includes(m.tool ?? '') ||
      m.truncated ||
      !m.afterHash ||
      m.afterHash !== m.hash ||
      typeof m.after !== 'string'
    )
      return;
    return {
      sessionId: view.session.id,
      path: where.path,
      line: where.line,
      hash: m.afterHash,
      text: m.after,
    };
  }
}

export function focusLines(source: NonNullable<ReturnType<typeof locationSource>>, disk: FileResult) {
  if (disk.hash !== source.hash || source.text !== disk.text || source.path !== disk.path) return;
  const lines = disk.text.split(/\r?\n/);
  if (source.line < 1 || source.line > lines.length) return;
  const start = Math.max(0, source.line - 4);
  return lines.slice(start, source.line + 2).map((text, i) => ({ line: start + i + 1, text }));
}

export function dictatedLocation(text: string, locations: IssueLocation[], ambiguous: boolean) {
  // With an explicit filename or number, ask instead of guessing that
  // transcription or a same-named path refers to the selected entry.
  if (ambiguous || locations.length !== 1 || !locations[0].line) return;
  const only = locations[0];
  const specified = /第\s*([〇零一二两三四五六七八九十百千万\d]+)\s*行/.exec(text.normalize('NFKC'));
  if (specified && Number(specified[1]) !== only.line) return;
  if (/[\w.-]+\.\w+/u.test(text) && !text.includes(only.path)) return;
  return only;
}
