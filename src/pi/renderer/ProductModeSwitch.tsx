import { modeLabels, type ProductMode } from './product-workspace-mode';
import './product-workspace-mode.css';

const order: ProductMode[] = ['work', 'personal'];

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
  onOpenDecisions,
  onChange,
}: {
  mode: ProductMode;
  personalDisabled?: boolean;
  personalHint?: string;
  pendingDecisions?: number;
  onOpenDecisions?: () => void;
  onChange: (mode: ProductMode) => void;
}) {
  return (
    <div className="pi-product-mode" role="group" aria-label="Agent mode">
      {order.map((value) => {
        const disabled = value === 'personal' && !!personalDisabled;
        const decisionsLabel = value === 'personal' && !disabled && pendingDecisions > 0
          ? `待我处理 ${pendingDecisions}` : undefined;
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
              if (decisionsLabel && onOpenDecisions) onOpenDecisions();
              else if (mode !== value) onChange(value);
            }}
          >
            {modeLabels[value]}
            {decisionsLabel && <span className="pi-product-mode-count" aria-hidden="true">{decisionsLabel}</span>}
          </button>
        );
      })}
    </div>
  );
}
