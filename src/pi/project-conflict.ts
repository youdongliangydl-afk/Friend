import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import {
  applyProjectCandidate, reviewProjectCandidate, type ProjectCandidateBinding,
} from '../tools/project-candidate';
import {
  keepRetainedProjectFile, loadRetainedProjectCandidate, retainedFileDecision, type RetainedFileDecision,
} from '../tools/project-integration';
import type { ProjectConflict } from './project-candidate-contract';

export type ConflictReference = Pick<ProjectConflict, 'messageId' | 'path'> & { record: string };
export interface ConflictWait {
  run: string;
  authority: number;
  delegation: string;
  files: ConflictReference[];
}

type Selected = ReturnType<typeof loadRetainedProjectCandidate>;
export type ConflictAnswer = Extract<RetainedFileDecision, { state:'resolved' }>;
export type ConflictEntry = { ref: ConflictReference } & (
  | { answer: ConflictAnswer }
  | { unavailable: true }
  | { compare: ProjectConflict; resolve(choiceId: string): RetainedFileDecision }
);

const stale = '文件、候选或授权已变化，请按最新对照重新选择。';

function availableCopy(file: Selected, authorized: (paths: string[]) => boolean) {
  const ext = extname(file.path);
  const stem = basename(file.path, ext);
  const tag = file.receiptHash.slice(0, 8);
  for (let i = 1; i <= 10; i++) {
    const leaf = stem + '.friend-' + tag + (i === 1 ? '' : '-' + i) + ext;
    const path = join(dirname(file.path), leaf);
    if (path.length > 512 || Buffer.byteLength(leaf) > 255 || !authorized([file.path, path])) return;
    if (!lstatSync(join(file.workspace, path), { throwIfNoEntry: false })) return path;
  }
}

/** Only the host creates these closures. The renderer chooses an id, never a destination or recovery root. */
export function projectConflict(
  binding: ProjectCandidateBinding, ref: ConflictReference, sessionId: string, grant: string,
  authorized: (paths: string[]) => boolean, pending: boolean,
): ConflictEntry | undefined {
  const { path, messageId, record } = ref;
  const load = () => {
    if (!binding.current() || binding.receipt.status !== 'conflict' || binding.receipt.recoveryRecord !== record)
      throw Error(stale);
    return loadRetainedProjectCandidate(binding.execution, binding.workspace, binding.receipt, path);
  };
  const file = load();
  if (!file.conflict) return;
  const decision = retainedFileDecision(file);
  if (decision.state === 'resolved') {
    if (!authorized([path, decision.path])) return;
    return { ref, answer: decision };
  }
  const review = reviewProjectCandidate(binding, path);
  if (review.revision !== file.revision || !review.current) return pending ? { ref, unavailable:true } : undefined;
  const reason = review.state === 'conflict' &&
    (review.reason === 'overlap' || review.reason === 'different-new-file') ? review.reason : 'changed';
  if (!pending && reason === 'changed') return;
  const destination = decision.state === 'pending' && review.state !== 'unchanged' ? availableCopy(file, authorized) : undefined;
  const choices: ProjectConflict['choices'] = [];
  if (decision.state === 'pending') {
    choices.push({ id: 'keep', label: '保留我的版本', detail: '原件不变，候选保留在本次记录中。仅继续核验已有结果。' });
    if (destination) choices.push({ id: 'copy', label: '另存独立版本',
      detail: '仅新建 ' + destination + '，不改原件。副本尚未通过测试。' });
    choices.push({ id: 'stop', label: '结束本次处理', detail: '保留原件和候选，相关分工按未完成结束。' });
  }
  const revision = createHash('sha256').update(JSON.stringify([
    sessionId, messageId, grant, file.revision, destination, decision.state,
  ])).digest('hex');
  const compare: ProjectConflict = { sessionId, messageId, path, revision, reason,
    current: review.current, candidate: review.candidate, destination, choices, state: decision.state };
  return { ref, compare, resolve(choiceId) {
    if (!choices.some(choice => choice.id === choiceId) || load().revision !== file.revision ||
        retainedFileDecision(file).state !== 'pending') throw Error(stale);
    try {
      if (choiceId === 'copy' && destination) {
        const current = () => binding.current() && authorized([path, destination]);
        applyProjectCandidate({ ...binding, current }, {
          action: 'save-copy', destination, path, revision: file.revision,
        });
      } else if (choiceId === 'keep' || choiceId === 'stop') {
        keepRetainedProjectFile(file, choiceId, () => {
          if (load().revision !== file.revision) throw Error(stale);
        });
      } else throw Error(stale);
    } catch {
      // Retry is only safe when the project journal proves there was no attempt.
      if (retainedFileDecision(file).state === 'pending') throw Error(stale);
      return { state: 'uncertain' };
    }
    return retainedFileDecision(file);
  } };
}
