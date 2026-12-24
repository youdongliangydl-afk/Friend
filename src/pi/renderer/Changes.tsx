import { diffLines } from 'diff';
import { memo, useMemo } from 'react';

// Bound edit distance so an unusually large paste cannot monopolize the renderer.
function compare(before: string, after: string) {
  if (before.length + after.length > 400000) return;
  return diffLines(before, after, { maxEditLength: 1000, timeout: 40 });
}
export const FileDelta = memo(function FileDelta({
  before = '',
  after,
  compact,
}: {
  before?: string;
  after: string;
  compact?: boolean;
}) {
  const parts = useMemo(() => compare(before, after), [before, after]);
  if (!parts) return <span>大文件 · 查看内容</span>;
  let plus = 0,
    minus = 0,
    line = 0;
  for (const part of parts) {
    if (part.added) plus += part.count;
    if (part.removed) minus += part.count;
  }
  if (compact)
    return (
      <span className="pi-change-size">
        +{plus} {minus > 0 && <span>−{minus}</span>}
      </span>
    );
  const rows = [];
  for (const part of parts) {
    const lines = part.value.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (let i = 0; i < lines.length; i++) {
      if (!part.removed) line++;
      if (!part.added && !part.removed && i >= 2 && i < lines.length - 2) {
        if (i === 2) rows.push(<div key={rows.length}>… {lines.length - 4} 行未变更</div>);
        continue;
      }
      if (rows.length >= 200)
        return (
          <div className="pi-line-diff">
            {rows}
            <div>仅预览前 200 行，请展开完整内容</div>
          </div>
        );
      rows.push(
        <div key={rows.length} className={part.added ? 'is-added' : part.removed ? 'is-removed' : ''}>
          <span>{part.removed ? '−' : line}</span>
          <code>
            {part.added ? '+ ' : ''}
            {lines[i]}
          </code>
        </div>,
      );
    }
  }
  return <div className="pi-line-diff">{rows.length ? rows : '空文件'}</div>;
});
