import type { WorkDeskReply as Reply } from '../work-desk-contract';
import { WorkLookupCard } from './WorkLookupCard';
import { WorkQuoteCard } from './WorkQuoteCard';

export function WorkDeskReply({reply}: {reply: Reply}) {
  const {owner, request} = reply.row;
  return reply.kind === 'lookup'
    ? <WorkLookupCard row={reply.row} act={action => window.friendPi.workDesk({kind:'lookup', owner, request, action})}/>
    : <WorkQuoteCard row={reply.row} watch={reply.watch}
        act={action => window.friendPi.workDesk({kind:'quote', owner, request, action})}
        watchAct={action => window.friendPi.workDesk({kind:'watch', owner, request, action})}/>;
}
