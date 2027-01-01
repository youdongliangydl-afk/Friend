import { useEffect, useState } from 'react';
import type { RosterOnceView } from '../personal-roster-once';
import { RosterDraftCard } from './PersonalRosterDraft';
import { WatchAuthor, type WatchProps } from './PersonalWatch';

export function PersonalRosterOnceCard({ view, run, item }: WatchProps & { item: RosterOnceView }) {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, item.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [item.expires]);
  if (expired || item.expires <= Date.now()) return null;
  return <article className="watch-message">
    <WatchAuthor at={item.at}/>
    <div className="watch-content">
      <RosterDraftCard key={item.id} view={view} run={run} roster={item.roster} editable
        command={decision => ({ op: 'rosterOnce', id: item.id, version: item.version, decision })}
        saved={next => next.rosterOnce?.find(row => row.id === item.id && row.version === item.version + 1)?.roster}/>
    </div>
  </article>;
}
