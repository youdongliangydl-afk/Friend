import { useLayoutEffect, useRef, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import type { MessageQuote } from '../shared';
import type { PersonalDecisionFeed } from './personal-decision-feed';

export function canDraftAnswer(d: PersonalDecision) {
  return d.state === 'pending' && !!d.matterId && !!d.id && !!d.token && d.chatReply === 'answer' &&
    !d.kind && !d.updated && !d.compare && (!!d.choices.length || !!d.detail.trim());
}

export type ReplyTarget =
  | { kind: 'answer'; id: string; token: string; matterId: string }
  | { kind: 'file'; reportId: string; reference: string };

export type PersonalReply = {
  owner: string;
  project: string;
  target: ReplyTarget;
  text: string;
  paths: string[];
  quote?: MessageQuote;
};

export const replyReference = ({target}: PersonalReply) =>
  target.kind === 'answer' ? 'matter:' + target.matterId : target.reference;

export function matchingQuestion(target: ReplyTarget, feed: PersonalDecisionFeed) {
  if (target.kind !== 'answer' || feed.status !== 'ready') return;
  return feed.decisions?.find(d => d.id === target.id && d.token === target.token &&
    d.matterId === target.matterId && canDraftAnswer(d));
}

// Keep a short-lived reply separate from the ordinary host-backed draft. In particular, taking a
// decision must not consume a recovered quote, a staged attachment, or the original matter reference.
export function usePersonalReply(owner?: string) {
  const [reply, setReply] = useState<PersonalReply>();
  const live = useRef<PersonalReply | undefined>(undefined);
  function replace(next?: PersonalReply) {
    live.current = next;
    setReply(next);
  }
  useLayoutEffect(() => {
    if (live.current && live.current.owner !== owner) replace();
  }, [owner]);

  const active = reply?.owner === owner ? reply : undefined;
  function change(fields: Partial<Pick<PersonalReply, 'text' | 'paths' | 'quote'>>) {
    const current = live.current;
    if (current && current.target === active?.target) replace({ ...current, ...fields });
  }
  return {
    active,
    live,
    start(project: string, target: ReplyTarget) {
      if (!owner || live.current) return false;
      replace({ owner, project, target, text: '', paths: [] });
      return true;
    },
    change,
    attach(update: string[] | ((paths: string[]) => string[])) {
      const current = live.current;
      if (current && current.target === active?.target)
        change({ paths: typeof update === 'function' ? update(current.paths) : update });
    },
    close() {
      if (active && live.current?.target === active.target) replace();
    },
    sent(submitted: PersonalReply) {
      const current = live.current;
      if (current?.target !== submitted.target) return;
      // Editing while send is in flight must keep new content in this reply.
      const text = current.text === submitted.text ? '' : current.text;
      const paths = current.paths.filter(path => !submitted.paths.includes(path));
      const quote = current.quote === submitted.quote ? undefined : current.quote;
      replace(text || paths.length || quote ? { ...current, text, paths, quote } : undefined);
    },
  };
}
