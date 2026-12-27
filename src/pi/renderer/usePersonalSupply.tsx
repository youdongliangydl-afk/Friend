import { useLayoutEffect, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import { matchSupply } from '../personal-supply';

type Intent = { owner: string; files: string; ticket: string };
const ticket = (d: PersonalDecision) => d.id + '/' + d.token;
const destination = (d: PersonalDecision, pending: PersonalDecision[]) => {
  const name = d.inputProject?.split('/').pop();
  if (!name) return d.title;
  return pending.some(other => other.inputProject !== d.inputProject && other.inputProject?.split('/').pop() === name)
    ? d.inputProject : name;
};

// This only previews a match. Attachments and text are sent to the model,
// which alone decides whether to supply files and resume the original task.
export function usePersonalSupply(owner: string | undefined, feed: PersonalDecisionFeed,
  paths: string[], reference: string | undefined, hasText: boolean, quoted: boolean) {
  const [intent, setIntent] = useState<Intent>();
  const files = JSON.stringify(paths);
  const selected = intent?.owner === owner && intent?.files === files ? intent?.ticket : undefined;
  const ordinary = selected === 'ordinary';
  const pending = feed.status === 'ready' ? feed.decisions ?? [] : [];
  const eligible = !quoted && (!reference || reference.startsWith('matter:'));
  const candidates = eligible ? matchSupply(pending, paths, reference?.slice(7)) : [];
  const choices = candidates.length === 1 && selected === undefined ? ticket(candidates[0]) : selected;
  const decision = candidates.find(d => ticket(d) === choices);
  const choose = (value: string) => owner && setIntent({ owner, files, ticket: value });
  const waiting = feed.status !== 'ready';
  const partial = eligible && pending.find(d => d.kind === 'missing' && d.state === 'pending' &&
    (!reference || reference === 'matter:' + d.matterId) &&
    d.paths?.some(target => paths.some(p => p.split('/').pop()?.normalize() === target.split('/').pop()?.normalize())));
  const blocked = !!paths.length && !ordinary && !decision &&
    (waiting || !!partial || !!candidates.length || selected !== undefined);

  useLayoutEffect(() => {
    if (owner && paths.length && candidates.length && selected === undefined)
      setIntent({ owner, files, ticket: choices ?? '' });
    else if (intent && (intent.files !== files || owner !== intent.owner)) setIntent(undefined);
  }, [files, owner, choices, selected, candidates.length, intent, paths.length]);

  const hint = (blocked || !!decision) && <div className="pa-supply" role="status">
    {decision ? <span title={decision.inputProject}>
      可能在补「{destination(decision, pending)}」的 {decision.paths?.join('、')}
      {hasText ? '，随留言发送' : '，可直接发送'}
    </span> : waiting ? <span>可以直接发消息，暂不自动补件</span> :
      <span>{candidates.length ? '有多个待补项目，可选一个或直接发消息' : partial ? '可继续聊天，还需核对补件 · ' + partial.paths?.join('、') :
        '补件条件有变化，本次只发消息'}</span>}
    {!!candidates.length && (!decision || candidates.length > 1) &&
      <select aria-label="补件项目" value={decision ? ticket(decision) : ''} onChange={e => choose(e.target.value)}>
        <option value="">选择项目</option>
        {candidates.map(d => <option key={d.id} value={ticket(d)}>{d.inputProject} · {d.blockedSteps?.[0]?.title}</option>)}
      </select>}
    <button type="button" onClick={() => choose('ordinary')}>改作普通附件</button>
  </div>;

  function pendingSupply(): { decisionId: string; token: string; matterId?: string } | undefined {
    if (!owner || !decision || feed.status !== 'ready') return undefined;
    return {
      decisionId: decision.id,
      token: decision.token,
      ...(decision.matterId ? { matterId: decision.matterId } : {})
    };
  }

  return { hint, pendingSupply, bind: (id: string, values: string[], d: PersonalDecision) =>
    setIntent({ owner: id, files: JSON.stringify(values), ticket: ticket(d) }) };
}
