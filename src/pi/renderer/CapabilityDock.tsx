import { useState, useEffect } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CapabilitySummary, CapabilityDetail } from '../capability-types';
import { CapabilityPanel } from './CapabilityPanel';

export function CapabilityDock({
  items,
  onDraft,
  onClose,
}: {
  items: CapabilitySummary[];
  onDraft: (text: string) => void;
  onClose: () => void;
}) {
  const [choice, select] = useState<string>();
  const [loaded, setLoaded] = useState<CapabilityDetail>();
  const [error, setError] = useState(false);
  const item = items.find((c) => c.id === choice) ?? items[0];
  useEffect(() => {
    let alive = true;
    setLoaded(undefined);
    setError(false);
    if (item)
      window.friendPi.inspectCapability(item.id).then(
        (result) => {
          if (alive) setLoaded(result);
        },
        () => {
          if (alive) setError(true);
        },
      );
    return () => {
      alive = false;
    };
  }, [item?.id, item?.version]);
  const ready =
    item && loaded?.id === item.id && loaded.version === item.version && loaded.enabled && loaded.panel;
  if (!item) return null;
  return (
    <section
      role="region"
      aria-label="能力工作台"
      className="pi-capability-dock"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="pi-cap-dock-head">
        {items.length > 1 ? (
          <select value={item.id} aria-label="选择能力" onChange={(e) => select(e.target.value)}>
            {items.map((c) => (
              <option value={c.id} key={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ) : (
          <>
            <Icon name="skills" size={16} />
            <strong>我的能力</strong>
          </>
        )}
        <button className="pi-icon-button" aria-label="关闭能力面板" title="关闭" onClick={onClose}>
          ×
        </button>
      </header>
      {ready ? (
        <CapabilityPanel
          key={item.id + ':' + item.version}
          item={item}
          panel={ready}
          run={window.friendPi.runCapability}
          onDraft={onDraft}
          onPinChange={() => select(item.id)}
        />
      ) : (
        <p role="status">{error ? '无法打开，请重新选择能力。' : '正在打开…'}</p>
      )}
    </section>
  );
}
