import { diffLines } from 'diff';
import { useMemo, useState } from 'react';
import type { PersonalDecision } from '../personal-board-contract';
import { diffRows, type DiffLine } from './workbench-diff-model';

type Comparison = NonNullable<PersonalDecision['compare']>;

// Use Work's line pairing and keep the complete host-provided versions available
// even when the comparison exceeds the renderer budget.
function changedLines(current: string, candidate: string) {
  const parts = diffLines(current, candidate, { maxEditLength: 500, timeout: 25 });
  if (!parts) return;
  let plus = 0, minus = 0;
  for (const part of parts) {
    if (part.added) plus += part.count;
    if (part.removed) minus += part.count;
  }
  const changes = diffRows({ parts, plus, minus }).flatMap(row => row.kind === 'change' ? [row] : []);
  return changes.slice(0, 3);
}

function excerpt(text: string, peer?: DiffLine) {
  if (text.length <= 240) return text;
  let start = 0;
  if (peer) {
    // Show the actual mismatch even if the line starts with a long common prefix.
    while (start < text.length && text[start] === peer.text[start]) start++;
    start = Math.max(0, start - 80);
  }
  return (start ? '…' : '') + text.slice(start, start + 240) + (start + 240 < text.length ? '…' : '');
}

function VersionLine({ line, peer }: { line?: DiffLine; peer?: DiffLine }) {
  if (!line) return <span className="pi-decision-absent">无对应行</span>;
  const text = line.text.replace(/\r$/, '');
  const ending = !line.newline ? '无行尾换行' : line.text.endsWith('\r') ? 'CRLF' : 'LF';
  const showEnding = peer && (line.newline !== peer.newline || line.text.endsWith('\r') !== peer.text.endsWith('\r'));
  return <div className="pi-decision-line">
    <span>第 {line.number} 行{showEnding && ' · ' + ending}</span>
    <code>{text ? excerpt(text, peer) : '（空行）'}</code>
  </div>;
}

function ConflictComparison({ compare }: { compare: Comparison }) {
  const [expanded, setExpanded] = useState(false);
  const current = compare.current.text;
  const candidate = compare.candidate.text;
  const changes = useMemo(() => changedLines(current, candidate), [current, candidate]);
  return <div className="pi-decision-compare">
    <div className="pi-decision-path"><code>{compare.path}</code>
      <span>{compare.reason === 'overlap' ? '修改范围重叠'
        : compare.reason === 'different-new-file' ? '同名新文件内容不同' : '原件已改变，请核对当前版本'}</span>
    </div>
    {changes?.length ? <div className="pi-decision-pair" aria-label="差异节选" role="group">
      <section><h4>当前文件</h4>
        {changes.map((row, i) => <VersionLine key={i} line={row.before} peer={row.after} />)}
      </section>
      <section><h4>我保留的版本</h4>
        {changes.map((row, i) => <VersionLine key={i} line={row.after} peer={row.before} />)}
      </section>
    </div> : <p className="pi-board-hint">{changes ? '未发现可显示的行差异。' : '行差异过多，请展开完整内容核对。'}</p>}
    <details onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{changes?.length ? '上方为差异节选，查看两份完整内容' : '查看两份完整内容'}</summary>
      {expanded && <div className="pi-decision-pair">
        <section><h4>当前文件</h4><pre aria-label="当前文件全文" tabIndex={0}>{current || '（空文件）'}</pre></section>
        <section><h4>我保留的版本</h4><pre aria-label="我保留的版本全文" tabIndex={0}>{candidate || '（空文件）'}</pre></section>
      </div>}
    </details>
  </div>;
}

function Steps({ label, steps }: { label: string; steps: PersonalDecision['blockedSteps'] }) {
  if (!steps?.length) return null;
  return <div className="pi-decision-steps">
    <dt>{label}</dt>
    <dd>{steps.map(({ title, statusLabel }, index) =>
      <div key={index} className="pi-decision-step"><span>{title}</span>{statusLabel && <small>{statusLabel}</small>}</div>)}</dd>
  </div>;
}

export function missingLocation(decision: PersonalDecision, path: string) {
  const folder = decision.kind === 'missing' && decision.inputProject?.split('/').filter(Boolean).at(-1);
  return folder ? folder + ' / ' + path : path;
}

export function PersonalDecisionContext({ decision }: { decision: PersonalDecision }) {
  const { compare, blockedSteps, independentSteps, kind } = decision;
  const paths = decision.paths?.filter(path => path !== compare?.path);
  return <>
    {decision.detail && <p className="pi-board-text">{decision.detail}</p>}
    {!!paths?.length && <div className="pi-decision-path">
      <span>{kind === 'missing' ? '缺少的资料' : '相关文件'}</span>
      {paths.map(path => <code key={path}>{missingLocation(decision,path)}</code>)}
    </div>}
    {(!!blockedSteps?.length || !!independentSteps?.length) && <dl className="pi-decision-impact">
      <Steps label="受阻步骤" steps={blockedSteps} />
      <Steps label="独立工作" steps={independentSteps} />
    </dl>}
    {compare && <ConflictComparison compare={compare} />}
  </>;
}
