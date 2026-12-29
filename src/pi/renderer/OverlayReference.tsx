import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { overlayExcerpt, type CompanionWindowReference } from '../companion-window-contract';
import './overlay-reference.css';

export function OverlayReference({ reference, remove }: { reference: CompanionWindowReference; remove: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const { title, detail, excerpt } = reference;
  return <aside className="companion-overlay-reference" aria-label="本次引用">
    <div>
      <button type="button" disabled={!excerpt} aria-expanded={excerpt ? expanded : undefined}
        title={title} onClick={() => setExpanded(!expanded)}>
        <Icon name="file" size={16}/><strong>{title}</strong>
        {detail && detail !== title && <small>{detail}</small>}
        {excerpt && <span aria-hidden>{expanded ? '⌃' : '⌄'}</span>}
      </button>
      <small>{reference.automatic && '自动关联 · '}仅本次</small>
      <button type="button" onClick={remove} aria-label="移除本次引用" title="移除本次引用">×</button>
    </div>
    {excerpt && <p data-expanded={expanded}>{expanded ? excerpt : overlayExcerpt(excerpt)}</p>}
  </aside>;
}
