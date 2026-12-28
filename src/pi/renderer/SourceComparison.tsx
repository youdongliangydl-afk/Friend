import { useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { compareSnapshot, diffRows, type DiffLine, type DiffRow } from './workbench-diff-model';
import './work-source-comparison.css';

type Line = { line: DiffLine; kind: 'before' | 'after' | 'context' };
const contextLine = (number: number, text: string): Line => ({
  kind: 'context', line: { number, text, newline: true },
});

// Use source line numbers, not collapsed DOM row offsets. Display one nearby
// line first, then let the reader reveal more on either side of this hunk.
export function sourceHunk(rows: DiffRow[], before: string, after: string, index = 0, above = 1, below = 1) {
  const starts = rows.flatMap((r, i) => r.kind === 'change' && rows[i - 1]?.kind !== 'change' ? [i] : []);
  const start = starts[index];
  if (start === undefined) return;
  const lines: Line[] = [];
  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind !== 'change') break;
    if (row.before) lines.push({ line: row.before, kind: 'before' });
    if (row.after) lines.push({ line: row.after, kind: 'after' });
  }
  const side = lines.some(l => l.kind === 'after') ? 'after' : 'before';
  const text = (side === 'after' ? after : before).split('\n');
  if (text.at(-1) === '') text.pop();
  const first = lines.find(l => l.kind === side)!.line.number - 1;
  const end = lines.findLast(l => l.kind === side)!.line.number;
  const from = Math.max(0, first - above);
  const through = Math.min(text.length, end + below);
  return {
    rows: [
      ...text.slice(from, first).map((value, i) => contextLine(from + i + 1, value)),
      ...lines,
      ...text.slice(end, through).map((value, i) => contextLine(end + i + 1, value)),
    ],
    above: from, below: text.length - through, total: starts.length,
    limited: rows.some(r => r.kind === 'limit'),
  };
}

export function SourceComparison({ path, before, after, baseline, open }: {
  path: string; before: string; after: string; baseline: string; open: () => void;
}) {
  const diff = useMemo(() => {
    const snapshot = { id: 'source', text: '', at: 0, role: 'tool' as const, before, after };
    return compareSnapshot(snapshot);
  }, [before, after]);
  const rows = useMemo(() => 'parts' in diff ? diffRows(diff) : [], [diff]);
  const [index, seek] = useState(0);
  const [above, up] = useState(1);
  const [below, down] = useState(1);
  const hunk = useMemo(() => sourceHunk(rows, before, after, index, above, below), [rows, before, after, index, above, below]);
  const move = (next: number) => { seek(next); up(1); down(1); };
  return (
    <details className="work-inline-diff wr-source">
      <summary>
        <Icon name="changes" size={14} />源码对照
        {'parts' in diff && <span className="pi-change-size">+{diff.plus} <span>−{diff.minus}</span></span>}
        <code title={path}>{path}</code>
        <button type="button" onClick={e => { e.preventDefault(); open(); }}>查看全文 ↗</button>
      </summary>
      {!hunk ? <p>{'reason' in diff ? diff.reason : '两版内容相同'}</p> : (
        <div className="wr-hunk">
          {hunk.total > 1 && <nav aria-label="定位源码修改">
            <button disabled={!index} onClick={() => move(index - 1)}>上一处</button>
            {index + 1} / {hunk.total}
            <button disabled={index + 1 === hunk.total} onClick={() => move(index + 1)}>下一处</button>
          </nav>}
          {hunk.above > 0 && <button onClick={() => up(n => n + 40)}>⌃　展开上方 {Math.min(40, hunk.above)} 行</button>}
          {hunk.rows.map(({ line, kind }) => (
            <div key={kind + line.number} data-line={line.number} data-source={kind}>
              <span>{line.number}</span>
              <b>{kind === 'before' ? '−' : kind === 'after' ? '+' : ''}</b>
              <code>{line.spans?.map((s, i) => <span key={i} data-changed={s.changed || undefined}>{s.text}</span>) ?? line.text}</code>
              <small>{kind === 'before' ? baseline : kind === 'after' ? '当前文件' : ''}</small>
            </div>
          ))}
          {hunk.below > 0 && <button onClick={() => down(n => n + 40)}>⌄　展开下方 {Math.min(40, hunk.below)} 行</button>}
          {hunk.limited && <p>差异预览已截断，请查看全文。</p>}
        </div>
      )}
    </details>
  );
}
