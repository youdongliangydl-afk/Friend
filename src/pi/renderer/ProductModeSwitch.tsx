import { modeLabels, type ProductMode } from './product-workspace-mode';
import { Icon } from '../../renderer/Icons';
import './product-workspace-mode.css';

const order: ProductMode[] = ['personal', 'work'];

/**
 * The single shell-level mode entry. Exactly one instance is mounted: in the
 * sidebar's top-left row while the sidebar is visible, in the title bar while it
 * is collapsed. It stays separate from the per-session execution mode picker.
 */
export function ProductModeSwitch({
  mode,
  personalDisabled,
  personalHint,
  pendingDecisions = 0,
  decisionsUnavailable,
  onOpenDecisions,
  onChange,
}: {
  mode: ProductMode;
  personalDisabled?: boolean;
  personalHint?: string;
  pendingDecisions?: number;
  decisionsUnavailable?: boolean;
  onOpenDecisions?: () => void;
  onChange: (mode: ProductMode) => void;
}) {
  const pendingLabel = decisionsUnavailable
    ? '待办暂不可用'
    : pendingDecisions > 0 ? `待我处理 ${pendingDecisions}` : undefined;
  return (
    <div className="pi-product-mode" role="group" aria-label="Agent mode">
      {order.map((value) => {
        const disabled = value === 'personal' && !!personalDisabled;
        const decisionsLabel = value === 'personal' && !disabled ? pendingLabel : undefined;
        return (
          <button
            key={value}
            type="button"
            className="pi-product-mode-option"
            aria-pressed={mode === value}
            aria-label={decisionsLabel ? `${modeLabels[value]} · ${decisionsLabel}` : undefined}
            disabled={disabled}
            title={disabled && personalHint ? personalHint : decisionsLabel ?? modeLabels[value]}
            onClick={() => {
              // Returning to Personal restores the conversation, even with pending items.
              if (mode !== value) onChange(value);
              else if (decisionsLabel && onOpenDecisions) onOpenDecisions();
            }}
          >
            <Icon name={value === 'personal' ? 'smart' : 'workbench'} size={16}/>
            {modeLabels[value]}
            {decisionsLabel && <span className="pi-product-mode-count" aria-hidden="true">
              <span className="pi-mode-decision-label">{decisionsLabel}</span>
              <span className="pi-mode-decision-number">{decisionsUnavailable ? '!' : pendingDecisions}</span>
            </span>}
          </button>
        );
      })}
    </div>
  );
}
