import { useLayoutEffect, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import { matchSupply } from './personal-supply';
import { personalTasksApi, errorText } from './personal-bridge';

type Intent = { owner: string; files: string; ticket: string };
const ticket = (d: PersonalDecision) => d.id + '/' + d.token;
const destination = (d: PersonalDecision) => d.inputProject?.split('/').slice(-2).join(' / ') || d.title;

// Keep the decision token the user saw. A revocation must never turn a file
// delivery into an ordinary model request or retarget another project.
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
  const choose = (value: string) => owner && setIntent({ owner, files, ticket:value });
  const waiting = feed.status !== 'ready';
  const partial = eligible && pending.find(d => d.kind === 'missing' && d.state === 'pending' &&
    (!reference || reference === 'matter:' + d.matterId) &&
    d.paths?.some(target => paths.some(p => p.split('/').pop()?.normalize() === target.split('/').pop()?.normalize())));
  const blocked = !!paths.length && !ordinary && (waiting || !!partial || !!candidates.length || selected !== undefined);
  useLayoutEffect(() => {
    if (owner && paths.length && candidates.length && selected === undefined)
      setIntent({ owner, files, ticket: choices ?? '' });
    else if (intent && (intent.files !== files || owner !== intent.owner)) setIntent(undefined);
  }, [files, owner, choices, selected, candidates.length, intent, paths.length]);

  const hint = blocked && <div className="pa-supply" role="status">
    {decision ? <span title={decision.inputProject}>
      发送后补到「{destination(decision)}」 · {decision.paths?.join('、')}，继续原任务
      {hasText && '。文字保留在草稿中'}
    </span> : waiting ? <span>正在核对补件请求</span> :
      <span>{candidates.length ? '请选择补件项目' : partial ? '请只添加所需文件，且每份只选一次 · ' + partial.paths?.join('、') :
        '请核对补件请求、文件名和事项引用，或改作普通附件'}</span>}
    {!!candidates.length && (!decision || candidates.length > 1) &&
      <select aria-label="补件项目" value={decision ? ticket(decision) : ''} onChange={e => choose(e.target.value)}>
        <option value="">选择项目</option>
        {candidates.map(d => <option key={d.id} value={ticket(d)}>{d.inputProject} · {d.blockedSteps?.[0]?.title}</option>)}
      </select>}
    <button type="button" onClick={() => choose('ordinary')}>改作普通附件</button>
  </div>;

  async function submit() {
    if (!owner || !decision || feed.status !== 'ready') throw Error('请先核对补件项目，或改作普通附件。');
    const api = personalTasksApi();
    if (!api) throw Error('补件服务暂不可用，请稍后重试。');
    try {
      const result = await api({ op:'resolveDecision',ownerId:owner,decisionId:decision.id,token:decision.token,
        response:{ kind:'choice',choiceId:'ready',attachments:paths } });
      if (result.status !== 'resolved') throw Error(result.message || '补件结果待核实，请先查看原任务。');
      return '已补齐「' + destination(decision) + '」的 ' + decision.paths?.join('、') +
        (hasText ? '，文字仍在草稿中。' : '，可在工作台查看原任务。');
    } catch (error) {
      throw Error(errorText(error));
    } finally { feed.reload(); }
  }
  return { hint, blocked, submit, bind:(id:string, values:string[], d:PersonalDecision) =>
    setIntent({owner:id, files:JSON.stringify(values), ticket:ticket(d)}) };
}
