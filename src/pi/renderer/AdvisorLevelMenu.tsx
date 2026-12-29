import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Profile } from '../shared';
import { thinkingChoices } from '../session-thinking';
import { PickerStrength } from './PickerStrength';

type Props = {
  profile: Profile;
  name: string;
  primary: string;
  choice?: string;
  enabled: boolean;
  disabled: boolean;
  onBack: () => void;
  onClose: () => void;
  onSelect: (choice?: string) => void;
};

export function PickerHeader({ title, onBack, onClose }: {
  title: string; onBack: () => void; onClose: () => void;
}) {
  return <div className="pmp-pagehead">
    <button type="button" className="pmp-back" aria-label="返回" onClick={onBack}>
      <Icon name="back" size={15} />
    </button>
    <strong>{title}</strong>
    <button type="button" aria-label="关闭模型面板" onClick={onClose}>×</button>
  </div>;
}

// The candidate and its level form a draft. Going back or dismissing the side panel
// must leave both live bindings untouched, including when both use the same profile.
export function AdvisorLevelMenu({ profile, name, primary, choice, enabled, disabled,
  onBack, onClose, onSelect }: Props) {
  const [draft, setDraft] = useState(choice);
  const form = useRef<HTMLFormElement>(null);
  const stale = !!draft && !thinkingChoices(profile).includes(draft);
  useLayoutEffect(() => {
    form.current?.querySelector<HTMLElement>('input:enabled, .pmp-flags button:enabled, button[type=submit]')
      ?.focus({ preventScroll: true });
  }, []);
  return <form className="pmp-review-levels" ref={form} onSubmit={event => {
    event.preventDefault();
    event.stopPropagation();
    if (!disabled && !stale) onSelect(draft);
  }}>
    <PickerHeader title="顾问设置" onBack={onBack} onClose={onClose} />
    <div className="pmp-advisor-name"><strong title={profile.model}>{name}</strong><small>只读 · 用量另计</small></div>
    <p className="pmp-hint">主模型仍为 {primary}</p>
    <PickerStrength profile={profile} choice={draft} disabled={disabled} advisor
      commit={value => setDraft(value || undefined)} />
    <div className="pmp-actions">
      <button type="button" onClick={onBack}>重新选模型</button>
      <button type="submit" className="pmp-primary" disabled={disabled || stale}>
        {enabled ? '保存设置' : '启用顾问'}
      </button>
    </div>
  </form>;
}
