import type { PersonalDecisionRegistration, PersonalDecisionService } from './personal-decision-service';
import type { PersonalDecisionResponse } from './personal-board-contract';
import type { ConflictAnswer, ConflictEntry, ConflictWait } from './project-conflict';

interface ConflictContext {
  ownerId: string;
  matterId: string;
  wait: ConflictWait;
  current(): { version?: number; binding: string; blockedSteps: Step[]; independentSteps: Step[] } | undefined;
  read(files: ConflictWait['files']): ConflictEntry[];
  finish(answers: ConflictAnswer[] | null): void;
}
type Step = { title: string; statusLabel: string };

/** The pending references, unlike renderer tickets, survive restart. Only previous
 * per-file receipts can release the original review. Reading never reissues a write. */
export function publishConflictDecisions(service: PersonalDecisionService, context: ConflictContext) {
  const { ownerId, matterId, wait, current } = context;
  const read = (files = wait.files) => current() ? context.read(files) : [];
  const finish = (entries: ConflictEntry[]) => {
    const answers = entries.flatMap(entry => 'answer' in entry ? [entry.answer] : []);
    if (!answers.some(answer => answer.action === 'stop') && answers.length !== wait.files.length) return;
    if (current()) context.finish(answers);
  };
  const entries = read();
  if (entries.some(entry => 'answer' in entry && entry.answer.action === 'stop') ||
      entries.every(entry => 'answer' in entry)) return finish(entries);
  for (const entry of entries) {
    if ('answer' in entry) continue;
    const { ref } = entry, { messageId, path } = ref;
    const lookup = () => read([ref]).find(row => row.ref.messageId === messageId && row.ref.path === path &&
      row.ref.record === ref.record);
    if ('unavailable' in entry) {
      const missing = () => {
        const fresh = lookup();
        return !!fresh && 'unavailable' in fresh;
      };
      service.publish({
        ownerId, matterId, key:JSON.stringify(['project-unavailable', wait.run, ref.record, path]),
        title:'无法核对共用文件 · ' + path,
        detail:'原件或候选已移走，或内容已无法安全读取。恢复文件后可重新核对，也可以结束本次处理。',
        choices:[{ id:'stop', label:'结束本次处理', detail:'不再写入文件，本次按未完成结束。' }],
        current:missing, binding:() => current()!.binding,
        resolve(response) {
          if (response.kind !== 'choice' || response.choiceId !== 'stop' || !missing()) throw Error('文件状态已变化。');
          context.finish(null);
        },
      });
      continue;
    }
    const { compare } = entry;
    const { state, choices, destination } = compare;
    let latest = entry;
    const options = JSON.stringify(choices);
    const registration = {
      ownerId, matterId,
      key: JSON.stringify(['project-conflict', wait.run, ref.record, path, state]),
      title: '共用文件待确认 · ' + path,
      detail: (compare.reason === 'overlap' ? '原件与候选改在同一位置或行尾。' :
        compare.reason === 'different-new-file' ? '项目与候选新增了同名文件。' : '原件已改变，请核对当前版本。') +
        (state === 'pending' ? '已暂停写回，原件和候选均保留。' : '操作结果尚未确认，只能核对记录，不能重复写入。'),
      choices,
      current() {
        const fresh = lookup();
        if (!fresh || !('compare' in fresh) || fresh.compare.state !== state ||
            fresh.compare.reason !== compare.reason || JSON.stringify(fresh.compare.choices) !== options) return false;
        latest = fresh;
        return true;
      },
      binding: () => JSON.stringify([current()?.binding, latest.compare.revision]),
      impact() {
        const scope = current();
        if (!scope) throw Error('本次文件核对已失效。');
        const { blockedSteps, independentSteps, version } = scope;
        return { kind:'conflict' as const, blockedSteps, independentSteps, version, paths:[path], compare:latest.compare };
      },
      receipt(response: PersonalDecisionResponse) {
        if (response.kind !== 'choice') return '';
        if (response.choiceId === 'stop') return '已结束本次处理，保留原件和候选。';
        if (response.choiceId === 'copy') return '已另存至 ' + destination + '，原件未改动。';
        return '已保留你的版本，未向原件写入候选改动。';
      },
      ...(state === 'uncertain' && { initialState:'uncertain' as const }),
      resolve(response: PersonalDecisionResponse) {
        const fresh = lookup();
        if (!fresh || !('compare' in fresh) || fresh.compare.revision !== latest.compare.revision ||
            response.kind !== 'choice') throw Error('文件已变化，请按最新对照重新选择。');
        const result = fresh.resolve(response.choiceId);
        if (result.state !== 'resolved') return 'uncertain' as const;
        finish(read());
      },
      reconcile() {
        const fresh = lookup();
        if (!fresh || !('answer' in fresh)) return 'uncertain' as const;
        finish(read());
        return 'resolved' as const;
      },
    };
    service.publish(registration satisfies PersonalDecisionRegistration);
  }
}
