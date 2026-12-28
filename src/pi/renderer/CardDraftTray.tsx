import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Icon } from '../../renderer/Icons';
import { cardVersion, linkedDraft, retainLinks, watchCards } from './card-draft';
import './card-draft.css';

export function useCardDraft(id: string, text: string, update: (value: string) => void) {
  useSyncExternalStore(watchCards, cardVersion, cardVersion);
  const links = linkedDraft(id, text);
  useLayoutEffect(() => {
    retainLinks(id, links.entries.map(entry => entry.slot));
  }, [id, text]);
  return {
    ...links,
    setBody: (body: string) => update(links.write(body)),
    changeValue: (index: number, choice: 'keep' | 'update' | 'remove') => {
      const next = links.change(index, choice);
      if (next !== text) update(next);
    },
  };
}

export function CardDraftTray({ links, error, disabled }: {
  links: ReturnType<typeof useCardDraft>; error: (message: string) => void; disabled: boolean;
}) {
  const tray = useRef<HTMLDivElement>(null);
  const mismatch = links.entries.findIndex(entry => entry.mismatch);
  useLayoutEffect(() => {
    const outer = tray.current;
    const issue = outer?.querySelector<HTMLElement>('.pi-card-difference');
    if (outer && issue)
      outer.scrollTop += issue.getBoundingClientRect().top - outer.getBoundingClientRect().top;
  }, [mismatch]);
  if (!links.entries.length) return null;
  return (
    <div className="pi-card-drafts" ref={tray} aria-label="卡片草稿">
      {links.entries.map(({ saved, current, mismatch }, index) => {
        const choose = (choice: 'keep' | 'update' | 'remove') => {
          try { links.changeValue(index, choice); }
          catch (e) { error(String(e)); }
        };
        const sameAmount = current && saved.amount === current.amount;
        return (
          <div key={index} className="pi-card-draft" data-card-mismatch={mismatch || undefined}>
            <details>
              <summary>
                <Icon name="file" size={15} />
                <span><strong>{saved.title}</strong><small>{saved.summary}</small></span>
                {!!saved.changes.length && <mark>{saved.changes[0]}{saved.changes.length > 1 ? ` 等 ${saved.changes.length} 处` : ''}</mark>}
                <span className="pi-card-fold"><span>展开明细</span><span>收起明细</span></span>
              </summary>
              <pre>{saved.detail}</pre>
            </details>
            <button type="button" className="pi-card-remove" aria-label={'移除草稿数据 · ' + saved.title}
              disabled={disabled} onClick={() => choose('remove')}>×</button>
            {mismatch ? (
              <div className="pi-card-difference" role="alert">
                <strong>卡片与草稿不一致</strong>
                <div>保留的草稿　{saved.summary}</div>
                <div>当前卡片　{current?.summary ?? '输入无效，请先修正卡片'}</div>
                <div className="pi-card-choices">
                  <button type="button" disabled={disabled} onClick={() => choose('keep')}>
                    {sameAmount ? '保留草稿参数' : '保留 ' + saved.amount}
                  </button>
                  {current && <button type="button" disabled={disabled} onClick={() => choose('update')}>
                    {sameAmount ? '更新为当前参数' : '更新为 ' + current.amount}
                  </button>}
                </div>
              </div>
            ) : <small>草稿尚未发送，原数据未改。</small>}
          </div>
        );
      })}
    </div>
  );
}
