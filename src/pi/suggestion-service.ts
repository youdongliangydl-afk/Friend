import { Worker } from 'node:worker_threads';
import type { PiHost } from './host';
import type { Session } from './shared';
import { sessionMode } from './session-thinking';
import { desktopPrefs } from './preferences';
import { suggestionInput, type ReplySuggestions } from './suggestions';

interface Latest {
  reply: string;
  profile?: string;
  choice?: string;
  nextSentence: boolean;
  nextStepCard: boolean;
  worker?: Worker;
  result?: Promise<ReplySuggestions | undefined>;
}

/** The renderer can request one optional completion for a freshly finished visible turn.
 * Reopening a transcript does not authorize a new inference against stored history. */
export class SuggestionService {
  private turns = new Map<string, Latest>();
  constructor(private host: PiHost) {}
  private current(s: Session, turn: Latest) {
    if (
      s.archived || s.status !== 'idle' || s.lastReplyId !== turn.reply ||
      s.profileId !== turn.profile || s.thinkingChoice !== turn.choice ||
      s.taskId || s.kind === 'task' || this.host.extension.isDelegatedChild?.(s) ||
      (s.kind !== 'assistant' && this.host.extension.managed?.(s))
    ) return false;
    const prefs = desktopPrefs(this.host.config.get());
    return prefs.nextSentence === turn.nextSentence && prefs.nextStepCard === turn.nextStepCard &&
      (s.kind !== 'assistant' || (prefs.assistantEnabled && !!this.host.companionAllows)) &&
      this.host.companionModelAllowed(s, s.profileId, ['chat']);
  }
  settled(s: Session) {
    this.clear(s.id);
    if (
      s.status !== 'idle' ||
      !s.lastReplyId ||
      s.archived ||
      s.kind === 'task' ||
      s.taskId ||
      (s.kind !== 'assistant' && s.managed) ||
      this.host.extension.isDelegatedChild?.(s)
    )
      return;
    const { nextSentence, nextStepCard } = desktopPrefs(this.host.config.get());
    if (!nextSentence && !nextStepCard) return;
    const turn = { reply: s.lastReplyId, profile: s.profileId, choice: s.thinkingChoice, nextSentence, nextStepCard };
    if (!this.current(s, turn)) return;
    this.turns.set(s.id, turn);
    if (this.turns.size > 64) this.clear(this.turns.keys().next().value!);
  }
  clear(id?: string, reply?: string) {
    if (id === undefined) {
      for (const key of this.turns.keys()) this.clear(key);
      return;
    }
    const turn = this.turns.get(id);
    if (!turn || (reply !== undefined && turn.reply !== reply)) return;
    this.turns.delete(id);
    void turn.worker?.terminate();
  }
  async get(id: string, reply: string): Promise<ReplySuggestions | undefined> {
    const turn = this.turns.get(id);
    if (!turn || turn.reply !== reply) return;
    const s = this.host.catalog.get(id);
    if (!this.current(s, turn)) {
      this.clear(id, reply);
      return;
    }
    const settings = this.host.config.get();
    const profile = settings.profiles.find((item) => (s.profileId ? item.id === s.profileId : item.active));
    if (!profile || profile.locked || profile.unlocking || profile.model !== s.model) return;
    const input = suggestionInput(this.host.view(id), reply, turn);
    if (!input) return;
    if (turn.result) return turn.result;
    const config = sessionMode(this.host.config.model(profile.id), s.thinkingChoice);
    if (config.model !== profile.model) return;
    const worker = (turn.worker = new Worker(this.host.workerPath, {
      workerData: { suggestions: true, input, config },
    }));
    turn.result = new Promise<ReplySuggestions | undefined>((resolve) => {
      let finished = false;
      const finish = (value?: ReplySuggestions) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        turn.worker = undefined;
        void worker.terminate();
        const current = this.host.catalog.sessions.get(id);
        resolve(
          this.turns.get(id) === turn && current && this.current(current, turn)
            ? value
            : undefined,
        );
      };
      const timer = setTimeout(() => finish(), 30000);
      worker.once('message', finish);
      worker.once('exit', () => finish());
      worker.once('error', () => finish());
    });
    return turn.result;
  }
}
