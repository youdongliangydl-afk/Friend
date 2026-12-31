import { createContext, useContext } from 'react';
import { PersonalDecisionList } from './PersonalDecisionList';
import type { PersonalDecisionFeed } from './personal-decision-feed';

// Use the same live ticket as the compact status strip. No second request,
// separate answer queue, or fallback to the most recent user message.
export const RecoveredQuestionContext = createContext<PersonalDecisionFeed | undefined>(undefined);

export function RecoveredQuestion({ entryId, ownerId }: { entryId: string; ownerId: string }) {
  const feed = useContext(RecoveredQuestionContext);
  if (feed?.status !== 'ready') return null;
  const pending = feed.decisions?.filter(item => item.recoveryEntryId === entryId);
  if (!pending?.length) return null;
  return <section className="pa-decision-list pa-recovered-question" aria-label="继续原交办">
    {pending.map(item => <PersonalDecisionList key={item.id} selectedId={item.id} ownerId={ownerId} feed={feed} />)}
  </section>;
}
