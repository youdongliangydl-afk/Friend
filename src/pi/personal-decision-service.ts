import { validDraftAttachmentPath } from './draft-attachments';
import { distinctSupplyNames } from './supply-files';
import { randomUUID } from 'node:crypto';
import type {
  PersonalDecision,
  PersonalDecisionChoice,
  PersonalDecisionImpact,
  PersonalDecisionResponse,
  PersonalDecisionResult,
} from './personal-board-contract';

export type { PersonalDecisionResponse, PersonalDecisionImpact } from './personal-board-contract';

type Resolution = PersonalDecisionResult['status'];

export interface PersonalDecisionRegistration {
  recoveryEntryId?: string;
  chatReply?: PersonalDecision['chatReply'];
  allowInputFiles?: true;
  ownerId: string;
  /** The same domain question and version must use the same key, regardless of who is blocked. */
  key: string;
  matterId?: string;
  title: string;
  detail: string;
  choices: readonly PersonalDecisionChoice[];
  recommendedChoiceId?: string;
  recommendation?: string;
  allowReject?: boolean;
  allowSupplement?: boolean;
  /** When one cause blocks several visible matters, show a live link and
   * retain the publication gate on every affected matter. */
  matterIds?: () => string[];
  /** Internal identity of the effective targets. Never pass it to the renderer. */
  binding?: () => string;
  /** Project only after validating access for the active owner. */
  impact?: () => PersonalDecisionImpact;
  /** Acknowledges this decision only, never later execution or verification. */
  receipt?: (response: PersonalDecisionResponse) => string;
  /** A durable domain may restore a possible commit for readback only. */
  initialState?: 'uncertain';
  /** Re-evaluates the live request, target, version and authorization. False invalidates this key. */
  current: () => boolean;
  /** Domain commits with current authorization. Throw only when safe to retry. */
  resolve: (response: PersonalDecisionResponse) => void | 'uncertain' | Promise<void | 'uncertain'>;
  /** Check what happened after a possible commit, with no replay. */
  reconcile?: () => Resolution | Promise<Resolution>;
  /** Optionally end a wait without turning an unknown result into success or permitting replay. */
  stopChecking?: () => void;
  /** Resolves the authorized destination in the main process. IPC cannot supply a path. */
  revealProject?: () => void;
}

interface DecisionEntry {
  index: string;
  registration: PersonalDecisionRegistration;
  view: PersonalDecision;
  binding?: string;
}

function decisionKey(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value);
}

function description(value: unknown, length: number, optional = false): value is string {
  return typeof value === 'string' && (optional || !!value.trim()) && value.length <= length && !value.includes('\0');
}

function registrationValid(registration: PersonalDecisionRegistration): boolean {
  const { key, matterId, title, detail, choices, allowReject, allowSupplement } = registration;
  return !!key && key.length <= 2048 && !key.includes('\0') &&
    (matterId === undefined || decisionKey(matterId)) && description(title, 800) &&
    description(detail, 8000, true) && choices.length <= 64 &&
    (registration.initialState === 'uncertain' || choices.length > 0 || allowReject === true || allowSupplement === true) &&
    new Set(choices.map((choice) => choice.id)).size === choices.length &&
    choices.every((choice) => decisionKey(choice.id) && description(choice.label, 500) &&
      (choice.detail === undefined || description(choice.detail, 2000, true)) &&
      (choice.effect === undefined || description(choice.effect, 2000, true)));
}

export function parseDecisionResponse(raw: unknown): PersonalDecisionResponse {
  const invalid = () => { throw Error('决定选项无效，请刷新后重试。'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'kind')) return invalid();
  const value = raw as Record<string, unknown>;
  const count = Object.keys(value).length;
  if (value.kind === 'choice' && count === 2 && Object.hasOwn(value, 'choiceId') && decisionKey(value.choiceId))
    return { kind: 'choice', choiceId: value.choiceId };
  if (value.kind === 'choice' && count === 3 && Object.hasOwn(value,'choiceId') && value.choiceId === 'ready' &&
      Object.hasOwn(value,'attachments') && Array.isArray(value.attachments) &&
      value.attachments.length > 0 && value.attachments.length <= 8) {
    const paths = Array.from(value.attachments);
    if (paths.every(validDraftAttachmentPath) && distinctSupplyNames(paths))
      return { kind:'choice', choiceId:'ready', attachments:paths };
  }
  if (value.kind === 'reject' && count === 1) return { kind: 'reject' };
  if (value.kind === 'supplement' && count === 2 && Object.hasOwn(value, 'text') && description(value.text, 4000))
    return { kind: 'supplement', text: value.text.trim() };
  return invalid();
}

// A file grant must expire when a target moves, even when the same affected
// tasks and project authorization are still current. No file contents are read.
function decisionBinding(registration: PersonalDecisionRegistration) {
  const binding = registration.binding?.();
  if (!registration.allowInputFiles || !registration.impact) return binding;
  const { kind, inputProject, paths } = registration.impact();
  return JSON.stringify([binding, kind, inputProject, paths, registration.matterIds?.()]);
}

/** Process-wide arbitration for renderer windows. Durable domains restore pending registrations from their own facts. */
export class PersonalDecisionService {
  private readonly entries = new Map<string, DecisionEntry>();
  private readonly keys = new Map<string, string | null>();

  constructor(
    private readonly isOwner: (ownerId: string) => boolean,
    private readonly changed: (ownerId: string) => void = () => {},
  ) {}

  private assertOwner(ownerId: string) {
    if (!this.isOwner(ownerId)) throw Error('助理已切换或关闭，请重新打开个人事项。');
  }

  publish(registration: PersonalDecisionRegistration): Pick<PersonalDecision, 'id' | 'token'> | undefined {
    if (!this.isOwner(registration.ownerId)) return;
    if (!registrationValid(registration)) throw Error('待处理决定缺少有效的问题或选项。');
    const index = JSON.stringify([registration.ownerId, registration.key]);
    const existing = this.keys.get(index);
    if (existing === null) return;
    if (existing) {
      const entry = this.entries.get(existing)!;
      if (this.current(entry)) return { id: existing, token: entry.view.token };
      // A revoked ticket cannot be used again. A revalidated source may
      // publish a fresh one, except while submitting or after resolution.
      if (this.keys.has(index)) return;
    }
    if (!registration.current()) return;
    const id = randomUUID();
    const token = randomUUID();
    const { matterId, title, detail, choices, allowReject, allowSupplement } = registration;
    const binding = decisionBinding(registration);
    this.keys.set(index, id);
    this.entries.set(id, {
      index, binding,
      registration: { ...registration },
      view: {
        id, token, matterId, title, detail,
        ...(registration.recoveryEntryId && { recoveryEntryId: registration.recoveryEntryId }),
        choices: choices.map(({ id, label, detail, effect }) => ({ id, label, detail, ...(effect && { effect }) })),
        ...(registration.chatReply === 'answer' && choices.some(c => c.id === registration.recommendedChoiceId) &&
          registration.recommendation?.trim() && {
            recommendedChoiceId: registration.recommendedChoiceId,
            recommendation: registration.recommendation.trim().slice(0, 300),
          }),
        ...(registration.chatReply && { chatReply:registration.chatReply }),
        allowReject: allowReject === true, allowSupplement: allowSupplement === true,
        state: registration.initialState ?? 'pending', canCheck: !!registration.reconcile,
        ...(registration.revealProject && {canRevealProject:true}),
      },
    });
    this.changed(registration.ownerId);
    return { id, token };
  }

  private close(entry: DecisionEntry, resolved = true) {
    this.entries.delete(entry.view.id);
    if (this.keys.get(entry.index) !== entry.view.id) return;
    if (resolved) this.keys.set(entry.index, null);
    else this.keys.delete(entry.index);
  }

  private current(entry: DecisionEntry): boolean {
    try {
      if (entry.registration.current()) {
        if (entry.view.state === 'pending' && (entry.registration.binding || entry.registration.allowInputFiles)) {
          const binding = decisionBinding(entry.registration);
          if (binding !== entry.binding) {
            entry.binding = binding;
            entry.view.token = randomUUID();
            entry.view.updated = true;
          }
        }
        return true;
      }
    } catch {
      // A temporarily unreadable scope must fail closed without discarding the source request.
      return false;
    }
    // Keep the reservation through asynchronous admission and receipt checks.
    if (entry.view.state !== 'submitting') this.close(entry, entry.view.state === 'uncertain');
    return false;
  }

  private visible(ownerId: string): DecisionEntry[] {
    this.assertOwner(ownerId);
    return [...this.entries.values()].filter((entry) => entry.registration.ownerId === ownerId && this.current(entry));
  }

  /** Revoke stale bindings immediately when their source authorization changes. */
  refresh(ownerId: string) {
    if (this.isOwner(ownerId)) this.visible(ownerId);
  }

  count(ownerId: string): number {
    return this.visible(ownerId).filter(({ view }) => view.state !== 'uncertain' || view.canCheck).length;
  }

  private matterIds({ registration, view }: DecisionEntry) {
    return registration.matterIds?.() ?? (view.matterId ? [view.matterId] : []);
  }

  /** Counting and publication never need to load file comparisons. */
  hasMatter(ownerId: string, matterId: string): boolean {
    return this.visible(ownerId).some(entry => this.matterIds(entry).includes(matterId));
  }

  matterStates(ownerId: string) {
    return this.visible(ownerId).flatMap(entry => this.matterIds(entry).map(matterId => ({
      matterId, state:entry.view.state, canCheck:entry.view.canCheck,
    })));
  }

  pending(ownerId: string): PersonalDecision[] {
    return this.visible(ownerId).map(({ view, registration }) => ({
      ...(registration.impact && structuredClone(registration.impact())),
      ...view, choices: view.choices.map((choice) => ({ ...choice })),
      ...(registration.matterIds && {matterId:registration.matterIds()[0]}),
      ...(view.state === 'uncertain' && registration.stopChecking && {
        canStopChecking: true, choices: [], allowReject: false, allowSupplement: false,
      }),
    }));
  }

  private lookup(ownerId: string, id: string, token: string) {
    this.assertOwner(ownerId);
    const found = this.entries.get(id);
    if (!found || found.registration.ownerId !== ownerId || !this.current(found) || found.view.token !== token)
      throw Error('此决定已处理或已失效，请刷新后重试。');
    return found;
  }

  async resolve(ownerId: string, id: string, token: string, raw: PersonalDecisionResponse): Promise<PersonalDecisionResult> {
    const entry = this.lookup(ownerId, id, token);
    const response = parseDecisionResponse(raw);
    const { view } = entry;
    if (view.state !== 'pending') throw Error('此决定已在处理或等待核对。');
    const allowed = response.kind === 'choice' ? view.choices.some((choice) => choice.id === response.choiceId)
      : response.kind === 'reject' ? view.allowReject : view.allowSupplement;
    if (response.kind === 'choice' && response.attachments && !entry.registration.allowInputFiles)
      throw Error('此决定不接受附件。');
    if (!allowed) throw Error('此决定没有这个选项，请刷新后重试。');
    const result = await this.commit(entry, async () =>
      (await entry.registration.resolve(response)) === 'uncertain' ? 'uncertain' : 'resolved');
    if (result.status === 'resolved' && entry.registration.receipt)
      result.message = entry.registration.receipt(response);
    return result;
  }

  async check(ownerId: string, id: string, token: string): Promise<PersonalDecisionResult> {
    const entry = this.lookup(ownerId, id, token);
    const reconcile = entry.registration.reconcile;
    if (entry.view.state !== 'uncertain' || !reconcile) throw Error('此决定没有待核对的提交。');
    return this.commit(entry, reconcile);
  }

  async stopChecking(ownerId: string, id: string, token: string): Promise<PersonalDecisionResult> {
    const entry = this.lookup(ownerId, id, token);
    const stop = entry.registration.stopChecking;
    if (entry.view.state !== 'uncertain' || !stop) throw Error('此决定不能结束核对。');
    return this.commit(entry, () => {
      stop();
      return 'resolved';
    });
  }

  async revealProject(ownerId: string, id: string, token: string): Promise<PersonalDecisionResult> {
    const entry = this.lookup(ownerId,id,token);
    if (entry.view.state !== 'pending' || !entry.registration.revealProject)
      throw Error('此项没有可打开的项目目录。');
    entry.registration.revealProject();
    return {status:'pending'};
  }

  private async commit(entry: DecisionEntry, apply: () => Resolution | Promise<Resolution>): Promise<PersonalDecisionResult> {
    const owner = entry.registration.ownerId;
    const previous = entry.view.state;
    entry.view.state = 'submitting';
    this.changed(owner);
    let status: Resolution;
    try {
      status = await apply();
    } catch (error) {
      entry.view.state = previous;
      this.changed(owner);
      throw error;
    }
    if (status === 'resolved') this.close(entry);
    else entry.view.state = status;
    this.changed(owner);
    this.assertOwner(owner);
    return { status };
  }
}
