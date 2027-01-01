import type { DatabaseSync } from 'node:sqlite';
import type { CompanionOutgoingView } from './companion-outgoing-contract';
import type { MatterWatch, WatchCommand } from './companion-contract';
import { isReplyWatchAnchor } from './companion-reply-intent';
import type { MacDeliveryView } from './mac-delivery';
import { PersonalMatterPause, type PersonalMatterParticipant } from './personal-matter-pause';
import type { LegacyMatterPauseState, PersonalMatterPauseTarget, PersonalMatterStepState } from './personal-matter-pause-contract';

export type InvitationPauseState = {
  title: string;
  version: number;
  state: 'running' | 'paused' | 'finished' | 'pending' | 'blocked';
  canResume: boolean;
  pause: () => void | Promise<void>;
  resume: () => void | Promise<void>;
  outgoingAnchors?: string[];
};

type Options = {
  changed: () => void;
  current?: (owner: string) => boolean;
  automaticResume?: (owner: string) => boolean;
  manager: {
    personalMatterPauseState(owner: string, id: string): LegacyMatterPauseState | undefined;
    controlMatter(owner: string, id: string, op: 'pause' | 'resume', expected: number): unknown;
    macDeliveryViews(owner: string, id: string): MacDeliveryView[];
  };
  watches: {
    pauseStatus(owner: string, id: string): { item: MatterWatch; resumeIssue?: 'authorization' | 'expired' | 'offline' | 'blocked' } | undefined;
    act(owner: string, command: WatchCommand): MatterWatch;
  };
  scheduler: { watchChanged(owner: string, id: string, scan: boolean): void };
  outgoing: {
    cancelReview(owner: string, anchor?: string): boolean;
    view(owner: string): CompanionOutgoingView;
  };
  /** These links come from recorded relationships, never a matching display title. */
  resolve?: (owner: string, target: PersonalMatterPauseTarget) =>
    { target: PersonalMatterPauseTarget; related: PersonalMatterPauseTarget[]; outgoingAnchors?: string[] } | undefined;
  invitation?: (owner: string, id: string) => InvitationPauseState | undefined;
  watchResumeAuthorized?: (owner: string, id: string) => boolean;
};

const watchStates: Record<MatterWatch['state'], PersonalMatterStepState> = {
  active: 'running', paused: 'paused', stopped: 'cancelled', handled: 'completed', expired: 'expired',
};

export function createPersonalMatterPause(db: DatabaseSync, options: Options) {
  const { manager, watches, scheduler, outgoing } = options;
  return new PersonalMatterPause(db, { changed: options.changed, automaticResume: options.automaticResume, scope(owner, input) {
    if (options.current && !options.current(owner)) return;
    const linked = options.resolve?.(owner, input);
    const target = linked?.target ?? input;
    const related = (linked?.related ?? []).filter(item => item.kind !== target.kind || item.id !== target.id);
    const titles = new Map<string, string>();
    const steps: PersonalMatterParticipant[] = [];
    const anchors = new Set(linked?.outgoingAnchors ?? []);
    for (const ref of [target, ...related]) {
      const id = ref.kind + ':' + ref.id;
      switch (ref.kind) {
        case 'matter': {
          const state = manager.personalMatterPauseState(owner, ref.id);
          if (!state) break;
          titles.set(id, state.title);
          const operation = (op: 'pause' | 'resume') => { manager.controlMatter(owner, ref.id, op, state.version); };
          const workFinished = state.work === 'finished';
          const status: PersonalMatterStepState = state.phase === 'cancelled' ? 'cancelled' : state.work === 'pending' ? 'unknown' :
            state.work === 'stopping' ? 'stopping' : state.phase === 'paused' && state.canResume ? 'paused' :
            state.phase === 'paused' ? 'blocked' : 'running';
          if (workFinished) steps.push({
            id: 'work-result:' + ref.id, label: '后台整理', state: 'completed', version: state.version,
          });
          steps.push({ id, label: state.work === 'none' || workFinished ? '事项' : '后台整理', state: status, version: state.version,
            held: state.phase === 'paused',
            ...(state.phase === 'active' && { pause: () => operation('pause') }),
            ...(state.phase === 'paused' && state.canResume && { resume: () => operation('resume') }) });
          if (state.foreground !== 'none') steps.push({
            id: 'foreground:' + ref.id, label: '前台操作', state: state.foreground === 'active' ? 'stopping' : 'released',
            version: state.version,
          });
          for (const receipt of manager.macDeliveryViews(owner, ref.id)) {
            if (receipt.state !== 'sent' && receipt.state !== 'unknown' && receipt.state !== 'review') continue;
            steps.push({ id: 'mac-send:' + receipt.draftId, label: '发送', version: receipt.version,
              state: receipt.state === 'sent' ? 'submitted' : receipt.state === 'review' ? 'stopping' : 'unknown' });
          }
          break;
        }
        case 'watch': {
          const info = watches.pauseStatus(owner, ref.id);
          if (!info) break;
          const { item } = info;
          const authorized = () => options.watchResumeAuthorized?.(owner, item.id) ?? !isReplyWatchAnchor(item.anchor);
          const resumeIssue = info.resumeIssue ?? (authorized() ? undefined : 'authorization');
          const expired = resumeIssue === 'expired' && (item.state === 'active' || item.state === 'paused');
          titles.set(id, item.title);
          if (item.meeting) anchors.add('meeting:' + item.id);
          const operation = (action: 'pause' | 'resume') => {
            if (action === 'resume' && !authorized()) throw Error('跟进授权已变化。');
            watches.act(owner, { op: 'watchUpdate', id: item.id, version: item.version, action });
            scheduler.watchChanged(owner, item.id, action === 'resume' && item.targets.length > 0);
          };
          steps.push({ id, label: '回复跟进', version: item.version,
            state: expired ? 'expired' : item.state === 'paused' && resumeIssue ? resumeIssue : watchStates[item.state],
            held: item.state === 'paused' && !expired,
            ...(item.state === 'active' && !expired && { pause: () => operation('pause') }),
            ...(item.state === 'paused' && !resumeIssue && { resume: () => operation('resume') }) });
          break;
        }
        case 'invitation': {
          const invite = options.invitation?.(owner, ref.id);
          if (!invite) break;
          titles.set(id, invite.title);
          for (const anchor of invite.outgoingAnchors ?? []) anchors.add(anchor);
          steps.push({ id, label: '邀约草稿', version: invite.version,
            state: invite.state === 'pending' ? 'unknown' : invite.state === 'finished' ? 'completed' : invite.state,
            held: invite.state === 'paused',
            ...(invite.state === 'running' && { pause: invite.pause }),
            ...(invite.state === 'paused' && invite.canResume && { resume: invite.resume }) });
          break;
        }
      }
    }

    const title = titles.get(target.kind + ':' + target.id);
    // Do not reveal a linked scope when any member can no longer be read.
    if (!title || related.some(item => !titles.has(item.kind + ':' + item.id))) return;
    if (anchors.size) {
      const view = outgoing.view(owner);
      for (const anchor of anchors) {
        const displayed = view.preview?.anchor === anchor || view.reviewNotice?.anchor === anchor;
        steps.push({ id: 'preview:' + anchor, label: '发送核对', state: 'running',
          version: view.preview?.anchor === anchor ? view.preview.id : anchor, hidden: !displayed,
          pause: () => outgoing.cancelReview(owner, anchor) });
      }
      for (const receipt of view.receipts ?? []) {
        const anchor = receipt.submission?.anchor ?? view.drafts?.find(draft => draft.receipt === receipt.id)?.anchor;
        if (!anchor || !anchors.has(anchor)) continue;
        const state = receipt.status === 'accepted' || receipt.status === 'queued' ? 'submitted' :
          receipt.status === 'unknown' || receipt.status === 'sending' ? 'unknown' : 'blocked';
        steps.push({ id: 'send:' + receipt.id, label: receipt.kind === 'mail' ? '邮件' : '飞书消息',
          state, version: receipt.checkedAt ?? receipt.at });
      }
    }
    return { target, related, title, steps };
  } });
}
