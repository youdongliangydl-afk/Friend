import type { Action, Session } from './shared';
import type { PiHost } from './host';
import { companionModelRoute } from './companion-model';
import { modelIdentity } from './companion-policy';

export type ModelSelection = {
  identity: string;
  revision: number;
  requestId: string;
  attachments: string[];
};

const stale = () => Error('这次模型选择或附件已变化，请重新选择模型并核对本轮范围。');

// A single explicit Personal chat can add only the chat class. Keep this in memory,
// outside CompanionPolicy. Never expose it to background work, restore or retries.
export class ModelTurn {
  private claimed = false;
  private readonly deadline = Date.now() + 5 * 60_000;
  private readonly route: string;
  private readonly attachments: string[];
  readonly requestId: string;
  constructor(
    private readonly host: PiHost,
    private readonly owner: string,
    private readonly profile: string,
    private readonly selection: ModelSelection,
    private readonly current: () => boolean,
  ) {
    if (!selection || typeof selection.requestId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(selection.requestId) ||
        !Number.isSafeInteger(selection.revision) || !selection.identity ||
        !Array.isArray(selection.attachments) || selection.attachments.length > 20 ||
        selection.attachments.some(item => typeof item !== 'string' || !item || item.length > 8192) ||
        !profile || host.catalog.has(selection.requestId, owner)) throw stale();
    this.attachments = [...selection.attachments];
    this.requestId = selection.requestId;
    this.route = companionModelRoute(host.config.model(profile), profile);
    this.verifyChoice(host.catalog.get(owner), profile);
  }

  private matches(s: Session, profile?: string) {
    try {
      return s.kind === 'assistant' && !s.archived && !s.privateAssignmentHistory &&
        s.id === this.owner && this.host.catalog.sessions.get(s.id) === s &&
        this.profile === profile && this.current() &&
        modelIdentity(this.host, profile) === this.selection.identity &&
        companionModelRoute(this.host.config.model(profile), this.profile) === this.route;
    } catch {
      return false;
    }
  }

  verifyChoice(s: Session, profile: string) {
    if (this.claimed || Date.now() >= this.deadline || !this.matches(s, profile)) throw stale();
  }

  pending(s: Session, requestId: string) {
    if (this.requestId !== requestId) return false;
    this.verifyChoice(s, s.profileId ?? '');
    return true;
  }

  claim(s: Session, input: Extract<Action, { type: 'send' }>, internal: boolean) {
    if (!input.requestId || !this.pending(s, input.requestId)) return;
    if (internal || !input.personalChat || input.id !== s.id ||
        JSON.stringify(input.attachments ?? []) !== JSON.stringify(this.attachments)) throw stale();
    this.claimed = true;
  }

  allows(s: Session, profile?: string, requestId?: string) {
    return this.claimed && requestId === this.requestId && s.profileId === profile && this.matches(s, profile);
  }
}
