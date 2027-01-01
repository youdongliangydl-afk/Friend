import { Markdown } from '../../renderer/ui';
import type { Preparation } from '../companion-contract';
import type { SeatCount } from '../companion-preparation-changes';

function count({ people, seats }: SeatCount) {
  const gap = seats - people;
  return `${people} 人，${gap > 0 ? `余 ${gap} 座` : gap < 0 ? `少 ${-gap} 座` : '座位正好'}`;
}

export function PreparationChange({ item, onLatest }: { item: Preparation; onLatest?: () => void }) {
  const change = item.invalidated;
  if (!change) return null;
  const headline = change.after && change.after.people !== change.before.people ? '人数已变化' : '资料已变化';
  return <div className="preparation-change">
    <p role="status"><strong>{headline}，建议已失效</strong></p>
    <dl className="preparation-change__comparison">
      <div><dt>当时</dt><dd>{count(change.before)}</dd></div>
      <div><dt>现在</dt><dd>{change.after ? count(change.after) : '待核对'}</dd></div>
    </dl>
    <small>{change.source}</small>
    {onLatest && <button type="button" className="companion-button is-primary" onClick={onLatest}>看最新方案</button>}
    <details><summary>查看旧稿</summary><div className="companion-doc"><Markdown text={item.body}/></div></details>
  </div>;
}
