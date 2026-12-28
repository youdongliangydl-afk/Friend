import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile } from '../shared';
import { thinkingChoices } from '../session-thinking';
import { effortHue, levelLabel, usesLevels } from './model-picker-options';

type Props = {
  anchor: HTMLButtonElement;
  profile: Profile;
  choice?: string;
  focus: boolean;
  disabled: boolean;
  onBack: () => void;
  onSelect: (choice?: string) => void;
};

export function AdvisorLevelMenu({ anchor, profile, choice, focus, disabled, onBack, onSelect }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const levels = [...thinkingChoices(profile), undefined];
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    menu.showPopover();
    function fit() {
      if (!menu) return;
      const rect = anchor.getBoundingClientRect();
      const space = 8;
      const width = menu.offsetWidth;
      const left = rect.left - width + 2;
      const right = rect.right - 2;
      const x = left >= space ? left : right + width <= innerWidth - space ? right : rect.left;
      menu.style.left = Math.max(space, Math.min(innerWidth - width - space, x)) + 'px';
      menu.style.top = Math.max(space, Math.min(innerHeight - menu.offsetHeight - space, rect.top)) + 'px';
    }
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(menu);
    resize.observe(anchor);
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
      if (menu.matches(':popover-open')) menu.hidePopover();
    };
  }, [anchor]);
  useLayoutEffect(() => {
    if (!focus) return;
    ref.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus();
  }, [focus]);
  const graded = usesLevels(profile) && levels.length > 2;
  const label = usesLevels(profile) ? '推理等级' : '思考模式';
  return (
    <div
      ref={ref}
      popover="manual"
      role="menu"
      aria-label={'顾问' + label}
      className="pmp-review-levels"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        const { key } = event;
        if (key === 'Escape' || key === 'ArrowLeft') {
          event.preventDefault();
          event.stopPropagation();
          onBack();
          return;
        }
        if (!['Home', 'End', 'ArrowUp', 'ArrowDown'].includes(key)) return;
        event.preventDefault();
        event.stopPropagation();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitemradio]'));
        const index = items.findIndex((item) => item === document.activeElement);
        const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
          : (index + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next].focus();
      }}
    >
      <button type="button" className="pmp-level-back" aria-label="返回选择顾问" onClick={onBack}>
        <Icon name="back" size={14} />{label}
      </button>
      {levels.map((value, index) => (
        <button
          type="button"
          role="menuitemradio"
          key={value ?? ''}
          data-graded={!!value && graded || undefined}
          style={value && graded
            ? { '--effort-hue': effortHue(index, levels.length - 1) } as React.CSSProperties : undefined}
          aria-checked={(choice || undefined) === value}
          disabled={disabled}
          onClick={() => onSelect(value)}
          title={value || '跟随此顾问模型的默认设置'}
        >
          <span className="pmp-tick" aria-hidden="true">
            {(choice || undefined) === value ? <Icon name="check" size={16} /> :
              value && graded ? <i className="pmp-effort-dot" /> : null}
          </span>
          <span>{levelLabel(profile, value)}</span>
        </button>
      ))}
    </div>
  );
}

export function AdvisorHint({ anchor }: { anchor: HTMLButtonElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current;
    if (!tip) return;
    tip.showPopover();
    const rect = anchor.getBoundingClientRect();
    const x = rect.left + (rect.width - tip.offsetWidth) / 2;
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, x)) + 'px';
    const y = rect.bottom + tip.offsetHeight + 9 < innerHeight ? rect.bottom + 3 : rect.top - tip.offsetHeight - 4;
    tip.style.top = Math.max(8, y) + 'px';
    return () => {
      if (tip.matches(':popover-open')) tip.hidePopover();
    };
  }, [anchor]);
  return (
    <div className="pmp-advisor-hint" popover="manual" role="tooltip" ref={ref}>
      让更强的模型担任顾问，审阅主模型的工作并给出建议
    </div>
  );
}
