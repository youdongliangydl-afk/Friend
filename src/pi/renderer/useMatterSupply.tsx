import { useLayoutEffect, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import { matchSupply } from '../personal-supply';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import type { MatterIdentity } from './personal-matter-view';

type Ticket = Pick<PersonalDecision, 'id' | 'token'>;
type Binding = {
  owner: string;
  files: string;
  reference?: string;
  ticket?: Ticket;
  picked?: boolean;
  ordinary?: boolean;
};

// Matching identifies an eligible request, never permission to write or resume.
// Ambiguous sets stay ordinary even if one of their tickets later disappears.
export function matchMatterSupply(
  feed: PersonalDecisionFeed,
  paths: string[],
  reference: string | undefined,
  quoted: boolean,
  groups?: readonly MatterIdentity[],
) {
  if (!paths.length || feed.status !== 'ready' || feed.refreshing || !feed.decisions ||
    quoted || (reference && !reference.startsWith('matter:'))) return [];
  const matches = matchSupply(feed.decisions, paths, reference?.slice('matter:'.length));
  // Losing access to one of two namesakes cannot make the other the
  // intended destination for an attachment that was ambiguous.
  if (groups && matches.some(d => d.matterId && !groups.some(g => g.id === d.matterId))) return [];
  return matches;
}

export function usePersonalSupply(
  owner: string | undefined, feed: PersonalDecisionFeed, paths: string[], reference: string | undefined,
  _hasText: boolean, quoted: boolean, groups?: readonly MatterIdentity[],
) {
  const [binding, setBinding] = useState<Binding>();
  const files = JSON.stringify(paths);
  const bound = binding && owner === binding.owner && files === binding.files ? binding : undefined;
  const matches = matchMatterSupply(feed, paths, reference, quoted, groups);
  const scoped = bound && (bound.ordinary || bound.reference === reference) ? bound : undefined;
  const automatic = matches.length === 1 ? matches[0] : undefined;
  const decision = scoped ? matches.find(d => d.id === scoped.ticket?.id && d.token === scoped.ticket?.token &&
    (scoped.picked || matches.length === 1)) : automatic;

  useLayoutEffect(() => {
    if (binding && !bound) setBinding(undefined);
    if (!owner || !matches.length || scoped) return;
    setBinding({ owner, files, reference, ticket: automatic && { id: automatic.id, token: automatic.token } });
  }, [binding, bound, owner, matches.length, scoped, files, reference, automatic?.id, automatic?.token]);

  return {
    // A normal attachment never grows a routing control. Only an explicit
    // "从对话补件" selection offers a way to withdraw that intent.
    hint: decision && scoped?.picked && <div className="pa-supply">
      <span>随消息附上文件</span>
      <button type="button" onClick={() => setBinding({ owner: scoped.owner, files, ordinary: true })}>改作普通附件</button>
    </div>,
    pendingSupply() {
      if (!owner || !decision) return;
      return { decisionId: decision.id, token: decision.token, ...(decision.matterId && { matterId: decision.matterId }) };
    },
    bind(id: string, values: string[], d: PersonalDecision) {
      setBinding({ owner: id, files: JSON.stringify(values), picked: true,
        reference: d.matterId ? 'matter:' + d.matterId : reference,
        ticket: { id: d.id, token: d.token } });
    },
  };
}
