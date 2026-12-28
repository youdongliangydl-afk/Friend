import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Pending } from '../shared';
import { compareSnapshot, type SnapshotDiff } from './workbench-diff-model';
import './write-approval.css';

type Row = { number: number; text: string; added: boolean };
const previewLimit = 200;

// Count both sides independently. A deletion uses the original file's line number.
export function changedLines(diff: SnapshotDiff) {
  let before = 1, after = 1;
  const rows: Row[] = [];
  for (const part of diff.parts) {
    if (rows.length >= previewLimit) break;
    if (part.added || part.removed) {
      const start = part.added ? after : before;
      const lines = part.value.split('\n', previewLimit);
      for (let i = 0; i < part.count && rows.length < previewLimit; i++) {
        rows.push({ number: start + i, text: lines[i], added: !!part.added });
      }
    }
    if (!part.added) before += part.count;
    if (!part.removed) after += part.count;
  }
  return rows;
}

function Changes({ diff }: { diff: SnapshotDiff }) {
  const rows = changedLines(diff);
  if (!rows.length) return <p>没有文本差异，请核对写入位置。</p>;
  return (
    <div className="pi-line-diff write-lines" tabIndex={0} role="region" aria-label="本次变更">
      {rows.map((line, i) => (
        <div key={i} className={line.added ? 'is-added' : 'is-removed'}>
          <span>{line.number}</span>
          <i aria-label={line.added ? '新增' : '移除'}>{line.added ? '+' : '−'}</i>
          <code>{line.text}</code>
        </div>
      ))}
      {diff.plus + diff.minus > rows.length && <p>仅显示前 {rows.length} 行差异，请展开核对完整内容。</p>}
    </div>
  );
}

function FullText({ text, label }: { text?: string; label: string }) {
  if (text === undefined) return <p>没有这份快照。</p>;
  if (!text) return <p>空文件</p>;
  const lines = text.split('\n', 2001);
  return (
    <div className="pi-line-diff write-lines" tabIndex={0} role="region" aria-label={label}>
      {lines.length > 2000 ? <pre>{text}</pre> : lines.map((line, index) => (
        <div key={index}><span>{index + 1}</span><code>{line}</code></div>
      ))}
    </div>
  );
}

export function WriteApproval({ request, replaced }: { request: Pending; replaced: boolean }) {
  const { title, before, after, target } = request;
  const [full, setFull] = useState(false);
  const [original, setOriginal] = useState(before !== undefined && request.tool !== 'write');
  const diff = useMemo(() => compareSnapshot({ before, after }), [before, after]);
  const showFull = full || 'reason' in diff;
  // A hint points to a changed rule, never an assertion about the whole file's behaviour.
  const rule = 'parts' in diff && diff.parts.find(part => part.added && /@media\s/.test(part.value));
  const query = rule && /@media\s*\(\s*max-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)\s*\{/i.exec(rule.value);
  return (
    <section className="write-review">
      <div className="write-overview">
        <strong title={target}>{title}</strong>
        {'plus' in diff && <span className="pi-change-size">+{diff.plus} <span>−{diff.minus}</span></span>}
        {!showFull && query && <small>媒体查询 · 页面宽度 ≤ {query[1]} px</small>}
        <button type="button" aria-expanded={showFull} disabled={'reason' in diff} onClick={() => setFull(!full)}>
          <span aria-hidden="true">{showFull ? '⌄' : '›'}</span> 完整内容与写入位置
        </button>
      </div>
      {replaced && <span className="pi-withdrawn">旧稿已撤回 · 新稿待批准</span>}
      {showFull ? (
        <>
          {'reason' in diff && <small>{diff.reason}</small>}
          <div className="write-location">
            <Icon name="folder" size={15} />
            写入位置
            <code title={target}>{target || '未提供'}</code>
            <div role="group" aria-label="核对写入内容">
              <button type="button" disabled={before === undefined} aria-pressed={original}
                onClick={() => setOriginal(true)}>修改前</button>
              <button type="button" aria-pressed={!original} onClick={() => setOriginal(false)}>修改后</button>
            </div>
          </div>
          <FullText key={String(original)} label={original ? '修改前' : '拟写入 · 尚未执行'}
            text={original ? before : after} />
        </>
      ) : <Changes diff={diff} />}
    </section>
  );
}

export function SessionPermission({ tool, disabled, approve }: {
  tool?: string; disabled: boolean; approve: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const escape = (event: KeyboardEvent) => {
    if (!open || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  return (
    <>
      <button className="write-other" type="button" aria-expanded={open} ref={trigger} onKeyDown={escape}
        disabled={disabled} onClick={() => setOpen(!open)}>
        其他授权 <span aria-hidden="true">{open ? '⌃' : '⌄'}</span>
      </button>
      {open && (
        <div className="write-session" onKeyDown={escape}>
          <span>本次及本会话后续的 {tool} 文件写入将自动批准。切换项目、归档或重启后失效。</span>
          <button type="button" className="pi-button" disabled={disabled} onClick={approve}>
            本会话始终允许此工具
          </button>
        </div>
      )}
    </>
  );
}
