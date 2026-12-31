import { outgoingReplyEligible } from './companion-outgoing-contract';
import { inquiryOnly } from './delivery-change';
import type { Message, Task } from './shared';

/** A direct question can share the transcript without becoming a new assignment.
 * A separate imperative in the same turn still supersedes the old instruction. */
export function linkedInquiry(text: string) {
  const input = text.normalize('NFKC').trim();
  // Keep the terminal punctuation when checking separate clauses. Removing
  // the question mark would turn “改到周二？我只是问问” into an instruction.
  const clauses = input.match(/[^。!?;\n]+[。!?;\n]?/gu) ?? [];
  const question = (clause: string) => inquiryOnly(clause) ||
    /^(?:请问|想问|能否|是否|怎么|如何|哪[些个里天]|何时|为什么|请解释|只问|只查|仅查询|我想了解|问一下)/u.test(clause) ||
    /(?:按什么|是什么|什么原因|有什么|怎么排|为什么|还有几[个项人天]|有无空位|是否有空)/u.test(clause);
  if (clauses.length > 1 && clauses.some(part => {
    const clause = part.trim();
    return !question(clause) && /^(?:请|麻烦|先|这次|现在|再){0,4}(?:把|将)?[^，,。!?;]{0,36}(?:改成|改到|改为|调整为|取消|停止|别发|不要发|暂停|只做|只保留)/u.test(clause);
  })) return false;
  return question(input) || clauses.some(part => question(part.trim()));
}

/** Only an explicitly referenced turn ties a Personal draft to a Work change.
 * Never infer a recipient or a relationship from titles, dates or free text. */
export function linkedOutgoingAnchors(messages: readonly Message[], task: Pick<Task,'id'|'matterId'>, includeMatter: boolean) {
  const anchors = new Set<string>();
  let linked = false;
  for (const message of messages) {
    if (message.backgroundStart !== undefined || message.priorWorkspace || message.personalTurn?.kind === 'coordination') {
      linked = false;
    } else if (message.role === 'user') {
      const reference = message.taskReference;
      linked = !message.taskOrigin && (reference?.kind === 'task' ? reference.id === task.id :
        includeMatter && reference?.kind === 'matter' && reference.id === task.matterId);
    } else if (linked && outgoingReplyEligible(message)) {
      anchors.add(message.id);
      linked = false;
    }
  }
  return [...anchors];
}
