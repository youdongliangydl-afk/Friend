import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Pending } from '../shared';
import { ApprovalConsequence } from './ApprovalImpact';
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
  if (!rows.length) return <p>无文本改动</p>;
  return (
    <div className="pi-line-diff write-lines" tabIndex={0} role="region" aria-label="本次变更">
      {rows.map((line, i) => (
        <div key={i} className={line.added ? 'is-added' : 'is-removed'}>
          <span>{line.number}</span>
          <i aria-label={line.added ? '新增' : '移除'}>{line.added ? '+' : '−'}</i>
          <code>{line.text}</code>
        </div>
      ))}
      {diff.plus + diff.minus > rows.length && <p>前 {rows.length} 行差异</p>}
    </div>
  );
}

function FullText({ text, label }: { text?: string; label: string }) {
  if (text === undefined) return <p>缺少快照</p>;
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
  const snapshotId = useId();
  const showFull = full || 'reason' in diff;
  return (
    <section className="write-review">
      <div className="write-overview">
        <strong title={target}><bdi>{title}</bdi></strong>
        {'plus' in diff && <>
          <span className="pi-change-size">+{diff.plus} <span>−{diff.minus}</span></span>
          <button type="button" className="approval-disclosure" aria-label="查看完整差异"
            title="查看完整差异" aria-expanded={showFull} aria-controls={snapshotId}
            onClick={() => setFull(!full)}>
            <Icon name="eye" size={17} />
          </button>
        </>}
      </div>
      {(request.critical || request.previousProject) && target && target !== title &&
        <bdi className="write-target">{target}</bdi>}
      <ApprovalConsequence pending={request} />
      {replaced && <span className="pi-withdrawn">旧稿已撤回</span>}
      <div className="write-snapshot" id={snapshotId} hidden={!showFull}>
        {showFull && <>
          {'reason' in diff && <small>{diff.reason}</small>}
          <div className="write-location">
            {!(request.critical || request.previousProject) && <bdi>{target || '路径未知'}</bdi>}
            <div role="group" aria-label="文件版本">
              <button type="button" disabled={before === undefined} aria-pressed={original}
                onClick={() => setOriginal(true)}>修改前</button>
              <button type="button" aria-pressed={!original} onClick={() => setOriginal(false)}>修改后</button>
            </div>
          </div>
          <FullText key={String(original)} label={original ? '修改前' : '拟写入 · 尚未执行'}
            text={original ? before : after} />
        </>}
      </div>
      {!showFull && 'parts' in diff && <Changes diff={diff} />}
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
          <span>{tool === 'edit' ? '修改文件' : '新建文件'} · 限当前项目和会话。归档或重启后失效。</span>
          <button type="button" className="pi-button" disabled={disabled} onClick={approve}>
            本会话始终允许此工具
          </button>
        </div>
      )}
    </>
  );
}
