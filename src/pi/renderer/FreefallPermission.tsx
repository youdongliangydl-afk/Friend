import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { FreefallSession } from '../doro-mac-types';

export function FreefallPermission({ ownerId, grant, onChange, compact }: {
  ownerId: string; grant: FreefallSession; onChange?: () => void; compact?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const scope = [grant.app, grant.title, grant.actions.join('、')].filter(Boolean).join(' · ');
  async function revoke() {
    if (pending) return;
    setPending(true);
    try {
      await window.friendPi.doroMac({ ownerId, token: grant.token, action: 'freefallRevoke' });
    } catch {
      setPending(false);
      setError('授权状态已变化，请在本机 Mac 设置中核对。');
    }
    onChange?.();
  }
  return <div className={compact ? 'ff-session ff-compact-permission' : 'ff-session'} role="status">
    {!compact && <><Icon name="shield" size={16}/>
      <span title={scope}>本会话已允许 · <bdi>{scope}</bdi></span></>}
    <button type="button" title={scope} aria-description={scope} disabled={pending} onClick={() => void revoke()}>{pending ? '正在撤销…' : '撤销授权'}</button>
    {error && <small role="alert">{error}</small>}
  </div>;
}
