import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { isArea, referenceLines, type CodeDraft, type CodeReference, type WorkReference } from './code-references';
import { areaLocation, changedArea, noteAreaVersion, type AreaVersionError, type DraftArea } from './page-area-reference';
import { AreaIcon } from './WorkAreaFeedback';
import './code-references.css';

function fileBadge(path: string) {
  const ext = path.match(/\.([a-z0-9]{1,5})$/i)?.[1];
  return ext ? <span className="pi-code-extension" aria-hidden="true">{ext.toUpperCase()}</span>
    : <Icon name="source" size={15} />;
}

// Check each path once per pass, even when several ranges point to the
// same file. Only digests are compared. Never replace the captured text.
function useFileVersions(items: readonly WorkReference[], open?: CodeReference) {
  const [versions, setVersions] = useState(new Map<string, string | undefined>());
  useEffect(() => {
    let live = true, reading = false;
    const paths = new Map(items.map(item => [item.path, item]));
    async function check() {
      if (document.hidden || reading || !live) return;
      reading = true;
      const next = new Map<string, string | undefined>();
      for (const [path, item] of paths) {
        if (!live) return;
        try {
          next.set(path, await window.friendPi.workFileHash(isArea(item) ? item.sessionId : item.owner, path, item.workspace));
        } catch {
          next.set(path, undefined);
        }
      }
      reading = false;
      if (!live) return;
      for (const item of items) if (isArea(item)) noteAreaVersion(item, next.get(item.path));
      setVersions(old => old.size === next.size &&
        [...next].every(([path, hash]) => old.has(path) && old.get(path) === hash) ? old : next);
    }
    void check();
    const timer = setInterval(check, 5000);
    window.addEventListener('focus', check);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [items, open]);
  return versions;
}

export function CodeReferences({ draft, disabled, focus, areaIssue, onReselect }: {
  draft: CodeDraft;
  areaIssue?: AreaVersionError;
  onReselect?: (area: DraftArea) => void;
  disabled: boolean;
  focus: () => void;
}) {
  const [selected, select] = useState<CodeReference>();
  const open = selected && draft.items.includes(selected) ? selected : undefined;
  const versions = useFileVersions(draft.items, open);
  function close() {
    select(undefined);
    focus();
  }
  return (
    <div className="pi-code-references" onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        close();
      }
    }}>
      {open && <section className="pi-code-reference-preview" aria-label="引用原文">
        <header>
          {fileBadge(open.path)}
          <strong title={open.path}>{open.path}</strong>
          <span>第 {referenceLines(open)} 行</span>
          <button type="button" aria-label="关闭引用预览" onClick={close}>×</button>
        </header>
        <div className="pi-code-reference-source">
          <span aria-hidden="true">{Array.from({ length: open.last - open.first + 1 }, (_, n) => open.first + n).join('\n')}</span>
          <pre>{open.text}</pre>
        </div>
      </section>}
      <div className="pi-code-reference-row">
        {draft.items.map(item => {
          const current = versions.get(item.path);
          if (isArea(item)) {
            const label = item.path + ' · ' + item.viewportWidth + ' px 预览区域';
            const issue = changedArea(item) ? true : areaIssue?.area === item ? areaIssue.changed :
              !versions.has(item.path) || current === item.hash ? undefined : !!current;
            const reselect = () => onReselect?.(item);
            return <div className="pi-code-reference" key={item.id}>
              <button type="button" title={label + '\n' + areaLocation(item) + '\n重新框选'}
                disabled={disabled || !onReselect} onClick={reselect}>
                <AreaIcon/>
                <span>{label}</span>
              </button>
              <button type="button" aria-label={'移除预览区域 ' + item.path} disabled={disabled}
                onClick={() => { draft.remove([item]); focus(); }}>×</button>
              {issue !== undefined && <small role="alert">{issue ? '文件已更新，请' : '无法核对文件，请'}
                <button type="button" disabled={disabled || !onReselect} onClick={reselect}
                  style={{ padding: 0, color: 'var(--pi-brand)' }}>重新框选</button>。
              </small>}
            </div>;
          }
          const label = item.path + ':' + referenceLines(item);
          const notice = !versions.has(item.path) || current === item.revision ? undefined :
            current ? '文件已更新，引用的是原片段' : '无法核对文件，引用的是原片段';
          return <div className="pi-code-reference" key={item.id}>
            <button type="button" aria-expanded={open === item} title={label}
              onClick={() => open === item ? close() : select(item)}>
              {fileBadge(item.path)}
              <span>{label}</span>
            </button>
            <button type="button" aria-label={'移除代码引用 ' + label} disabled={disabled} onClick={() => {
              draft.remove([item]);
              if (open === item) select(undefined);
              focus();
            }}>×</button>
            {notice && <small role="status">{notice}</small>}
          </div>;
        })}
      </div>
    </div>
  );
}
