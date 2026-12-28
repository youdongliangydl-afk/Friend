import { useLayoutEffect, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import { matchSupply } from '../personal-supply';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import { matterName, type MatterIdentity } from './personal-matter-view';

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

export function SupplyHint({ target, picked, ordinary }: {
  target?: MatterIdentity; picked?: boolean; ordinary: () => void;
}) {
  return <div className="pa-supply">
    <span title="仅在明确要求补齐并继续时处理，普通提问不会补件。">
      {target ? (picked ? '发送后将为「' : '发送后可为「') + matterName(target) + '」补件' : '发送后可为本次待办补件'}
    </span>
    <button type="button" onClick={ordinary}>改作普通附件</button>
  </div>;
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

  const target = decision?.matterId ? groups?.find(group => group.id === decision.matterId) : undefined;
  return {
    // The destination is only a draft hint. Withdrawing removes the ticket
    // and keeps the attachments, the message, and its matter unchanged.
    hint: decision && scoped?.ticket && <SupplyHint target={target} picked={scoped.picked}
      ordinary={() => setBinding({ owner: scoped.owner, files, ordinary: true })}/>,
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
