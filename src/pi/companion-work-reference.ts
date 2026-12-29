import type { SourceSample } from './companion-contract';
import { companionWorkSessions } from './companion-sources-local';
import { sourceDigest, sourceText } from './companion-sources-process';
import type { PiHost } from './host';

// Work metadata can be listed by the source reader. Only an explicit, one-time
// expansion in the materials picker may read an ordinary conversation's text.
export function workReference(host: PiHost, workspace: string, sample: SourceSample, visibility?: () => (id: string) => boolean) {
  const sessions = () => companionWorkSessions(host, workspace, visibility?.()).filter(s => !s.detachedAssignment);
  const session = sessions().find(s => sourceDigest('work', workspace, s.id) === sample.key);
  if (!session) return;
  const { id, updated, title } = session;
  const current = () => sessions().some(s => s.id === id && s.updated === updated && s.title === title);
  const read = () => {
    if (!current()) throw Error('会话已变化，请重新选择。');
    const excerpt = host.view(id).messages
      .filter(m => (m.role === 'assistant' || m.role === 'user') && m.text.trim() &&
        !m.priorWorkspace && !m.projectChange && !m.running && !m.error && !m.tool && !m.taskOrigin && !m.personalTurn)
      .slice(-3)
      .map(m => (m.role === 'assistant' ? '助理 · ' : '你 · ') + sourceText(m.text, 250))
      .join('\n');
    if (!excerpt) throw Error('会话里还没有可引用的对话。');
    return 'Work 会话摘录\n' + excerpt;
  };
  return { current, read };
}
