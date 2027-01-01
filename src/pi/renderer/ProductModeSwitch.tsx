import { modeLabels, type ProductMode } from './product-workspace-mode';
import './product-workspace-mode.css';

type EntryMode = ProductMode | 'bots';
const entries = ['personal', 'work', 'bots'] as const;

/**
 * The app-wide segmented switch is independent of the session execution mode.
 * When the rail is hidden its controls remain available in the session menu.
 */
export function ProductModeSwitch({
  mode,
  botsAvailable,
  personalDisabled,
  personalHint,
  pendingDecisions = 0,
  decisionsUnavailable,
  onOpenDecisions,
  onChange,
}: {
  mode: EntryMode;
  botsAvailable?: boolean;
  personalDisabled?: boolean;
  personalHint?: string;
  pendingDecisions?: number;
  decisionsUnavailable?: boolean;
  onOpenDecisions?: () => void;
  onChange: (mode: EntryMode) => void;
}) {
  const pendingLabel = decisionsUnavailable
    ? '待办暂不可用'
    : pendingDecisions > 0 ? `待我处理 ${pendingDecisions}` : undefined;
  return (
    <div className="pi-product-mode" data-selected={mode} data-bots-available={botsAvailable || undefined} role="group" aria-label="Agent mode">
      {entries.filter(value => value !== 'bots' || botsAvailable).map((value) => {
        const disabled = value === 'personal' && !!personalDisabled;
        const decisionsLabel = value === 'personal' && !disabled ? pendingLabel : undefined;
        const label = value === 'bots' ? 'Bots' : modeLabels[value];
        return (
          <button
            key={value}
            type="button"
            className="pi-product-mode-option"
            aria-pressed={mode === value}
            aria-label={decisionsLabel ? `${label} · ${decisionsLabel}` : label}
            disabled={disabled}
            title={disabled && personalHint ? personalHint : decisionsLabel ?? label}
            onClick={() => {
              // Returning to Personal restores the conversation, even with pending items.
              if (mode !== value) onChange(value);
              else if (decisionsLabel && onOpenDecisions) onOpenDecisions();
            }}
          >
            {value === 'personal' ? 'Personal' : value === 'work' ? 'Work' : 'Bots'}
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
