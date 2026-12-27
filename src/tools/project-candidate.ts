import { diffArrays } from 'diff';
import {
  loadRetainedProjectCandidate, projectCandidateTextLimit, publishRetainedProjectFile, retainedFileDecision,
  type ProjectChangeReceipt, type ProjectExecution,
} from './project-integration';

/** Reconstructed by the host from the authorized Work session and its actual tool receipt. */
export interface ProjectCandidateBinding {
  execution: ProjectExecution;
  workspace: string;
  receipt: ProjectChangeReceipt;
  current(): boolean;
}

export interface ProjectCandidateVersion {
  text: string;
  sha256: string;
}

type MergePreview =
  | { state: 'mergeable'; merged: string }
  | { state: 'unchanged' }
  | { state: 'conflict'; reason: 'overlap' | 'removed' | 'different-new-file' | 'limit' };

export type ProjectCandidateReview = MergePreview & {
  path: string;
  revision: string;
  original: ProjectCandidateVersion | null;
  current: ProjectCandidateVersion | null;
  candidate: ProjectCandidateVersion;
  disposition?: { action: 'keep' | 'stop' | 'merge' | 'copy' | 'uncertain'; path?: string };
};

export type ProjectCandidateConfirmation = { path: string; revision: string } & (
  | { action: 'merge' }
  | { action: 'save-copy'; destination: string }
);

export interface ProjectCandidateResult {
  path: string;
  sha256: string;
  action: ProjectCandidateConfirmation['action'];
}

interface Edit {
  start: number;
  end: number;
  lines: string[];
}

// Keep LF, CRLF, CR and trailing newlines byte-for-byte.
const lines = (text: string) => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];

function edits(base: string[], next: string[]): Edit[] | undefined {
  const changes = diffArrays(base, next, { maxEditLength: 2000, timeout: 45 });
  if (!changes) return;
  const result: Edit[] = [];
  let index = 0;
  let edit: Edit | undefined;
  for (const change of changes) {
    if (!change.added && !change.removed) {
      index += change.value.length;
      edit = undefined;
      continue;
    }
    if (!edit) {
      edit = { start: index, end: index, lines: [] };
      result.push(edit);
    }
    if (change.removed) {
      index += change.value.length;
      edit.end = index;
    } else edit.lines = change.value;
  }
  return result;
}

function touches(a: Edit, b: Edit) {
  return a.start === b.start || (a.start < b.end && b.start < a.end);
}

function sameEdit(a: Edit, b: Edit) {
  return a.start === b.start && a.end === b.end && a.lines.length === b.lines.length &&
    a.lines.every((line, index) => line === b.lines[index]);
}

function compare(original: string | null, current: string | null, candidate: string): MergePreview {
  if (current === candidate) return { state: 'unchanged' };
  if (current === original) return { state: 'mergeable', merged: candidate };
  if (original === null) return { state: 'conflict', reason: 'different-new-file' };
  if (current === null) return { state: 'conflict', reason: 'removed' };

  const base = lines(original);
  const currentEdits = edits(base, lines(current));
  const candidateEdits = edits(base, lines(candidate));
  if (!currentEdits || !candidateEdits) return { state: 'conflict', reason: 'limit' };
  const combined = [...currentEdits];
  for (const change of candidateEdits) {
    const overlapping = currentEdits.filter((edit) => touches(edit, change));
    if (!overlapping.length) combined.push(change);
    else if (overlapping.length !== 1 || !sameEdit(overlapping[0], change))
      return { state: 'conflict', reason: 'overlap' };
  }
  combined.sort((a, b) => a.start - b.start);
  const pieces: string[] = [];
  let index = 0;
  for (const edit of combined) {
    pieces.push(base.slice(index, edit.start).join(''), edit.lines.join(''));
    index = edit.end;
  }
  pieces.push(base.slice(index).join(''));
  // Adjacent ranges still conflict if joining them would collapse two lines.
  // A bare CR followed by a separate LF would also lose a line boundary.
  const chunks = pieces.filter(Boolean);
  for (let i = 1; i < chunks.length; i++) {
    const previous = chunks[i - 1];
    if (!/[\r\n]$/u.test(previous) || (previous.endsWith('\r') && chunks[i].startsWith('\n')))
      return { state: 'conflict', reason: 'overlap' };
  }
  const merged = chunks.join('');
  if (merged === current) return { state: 'unchanged' };
  return Buffer.byteLength(merged) <= projectCandidateTextLimit
    ? { state: 'mergeable', merged } : { state: 'conflict', reason: 'limit' };
}

function checkAuthority(binding: ProjectCandidateBinding) {
  if (binding.current() !== true) throw Error('项目或会话授权已变化，无法使用旧候选。');
}

function visible(snapshot: ProjectCandidateVersion): ProjectCandidateVersion {
  return { text: snapshot.text, sha256: snapshot.sha256 };
}

export function reviewProjectCandidate(binding: ProjectCandidateBinding, path: string,
  authorized?: (paths:string[]) => boolean): ProjectCandidateReview {
  checkAuthority(binding);
  const file = loadRetainedProjectCandidate(binding.execution, binding.workspace, binding.receipt, path);
  const { original, current, candidate, revision } = file;
  const decision = file.conflict && authorized ? retainedFileDecision(file) : undefined;
  const disposition = decision?.state === 'resolved' && authorized?.([path, decision.path])
    ? { action:decision.action, path:decision.path }
    : decision && decision.state !== 'pending' ? { action:'uncertain' as const } : undefined;
  const preview = compare(original?.text ?? null, current?.text ?? null, candidate.text);
  checkAuthority(binding);
  return { ...preview, path, revision, ...(disposition && { disposition }), original: original ? visible(original) : null,
    current: current ? visible(current) : null, candidate: visible(candidate) };
}

export function applyProjectCandidate(binding: ProjectCandidateBinding, confirmation: ProjectCandidateConfirmation): ProjectCandidateResult {
  if (!confirmation || !/^[0-9a-f]{64}$/u.test(confirmation.revision) ||
      (confirmation.action !== 'merge' && confirmation.action !== 'save-copy'))
    throw Error('请选择实际预览过的文件版本与处理方式。');
  checkAuthority(binding);
  const selected = loadRetainedProjectCandidate(binding.execution, binding.workspace, binding.receipt, confirmation.path);
  if (selected.revision !== confirmation.revision) throw Error('当前文件或候选已变化，请重新对照。');
  const publish = (path: string, text: string) =>
    publishRetainedProjectFile(selected, confirmation.action, path, text, () => {
      checkAuthority(binding);
      if (selected.conflict && confirmation.action === 'save-copy' && selected.current &&
          loadRetainedProjectCandidate(binding.execution, binding.workspace, binding.receipt,
            confirmation.path).revision !== selected.revision) throw Error('文件已变化，请重新对照。');
    });
  if (confirmation.action === 'save-copy') return publish(confirmation.destination, selected.candidate.text);
  const preview = compare(selected.original?.text ?? null, selected.current?.text ?? null, selected.candidate.text);
  if (preview.state === 'unchanged') throw Error('当前文件已包含候选改动。');
  if (preview.state !== 'mergeable') throw Error('无法无冲突合并，请保留当前文件或另存候选副本。');
  return publish(confirmation.path, preview.merged);
}
