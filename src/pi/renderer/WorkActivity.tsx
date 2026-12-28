import { useMemo } from 'react';
import { compareSnapshot, isAppliedFileChange } from './workbench-diff-model';
import type { Message, View } from '../shared';
import { CheckOutput, difference, quantity } from './WorkCheckParts';
import { checkEvidence, retest, workChecks } from './work-issue-model';
import './work-activity.css';

type Pair = NonNullable<ReturnType<typeof retest>>;

// Group after applying search and status filters. A failure-only result must
// never reveal a filtered-out success, and no tool row may be consumed twice.
export function activityPairs(view: View, visible: Message[]) {
  const paired = new Map<Message, Pair>();
  const consumed = new Set<Message>();
  const checks = workChecks(view, true);
  const shown = new Set(visible);
  for (let i = 0; i < checks.length - 1; i++) {
    const latest = checks[i], earlier = checks[i + 1];
    if (!shown.has(latest) || !shown.has(earlier) || consumed.has(latest)) continue;
    const pair = retest(view, earlier, latest);
    if (pair) {
      paired.set(latest, pair);
      consumed.add(earlier);
    }
  }
  return { paired, consumed };
}

export function WorkActivity({ view, pair, locate }: {
  view: View;
  pair: Pair;
  locate?: (id: string) => void;
}) {
  return (
    <article className="pwb-card wr-tests" aria-label="两次项目测试">
      <strong>运行项目测试</strong>
      <div className="wr-test-title">
        <span>{pair.before.path} · 第 {pair.before.line} 行</span>
        <span>目标 {quantity(pair.expected)}</span>
      </div>
      {[pair.after, pair.before].map((reading, index) => {
        const { row, status } = reading;
        const result = checkEvidence(view, row);
        return (
          <section key={row.id} id={'pwb-message-' + row.id} data-passed={status === 'passed'}>
            <b>{index ? '上一轮' : '本次复验'}</b>
            <span>{quantity(reading.actual)}</span>
            <span>{status === 'passed' ? '通过' : '未通过' + (result.comparison ? ' · ' + difference(result.comparison) : '')}</span>
            <time title={new Date(row.at).toLocaleString()}>{new Date(row.at).toLocaleTimeString()}</time>
            {locate && <button type="button" onClick={() => locate(row.id)}>定位会话</button>}
            <details>
              <summary>技术详情</summary>
              <CheckOutput row={row} evidence={result} />
            </details>
          </section>
        );
      })}
    </article>
  );
}


export function ActivityFile({ row }: { row: Message }) {
  const diff = useMemo(() => isAppliedFileChange(row) && !row.truncated ? compareSnapshot(row) : undefined, [row]);
  if (!row.file || row.error) return null;
  if (!diff || 'reason' in diff) return <div className="wr-file-name">{row.file}</div>;
  const first = diff.parts.findIndex(part => part.added || part.removed);
  const start = first < 0 ? undefined : diff.parts.slice(0, first).reduce((line, part) => line + part.count, 1);
  return (
    <div className="wr-file-name">
      {row.file}{start && ' · 第 ' + start + ' 行'}
      <span className="pi-change-size"> +{diff.plus} <span>−{diff.minus}</span></span>
    </div>
  );
}
