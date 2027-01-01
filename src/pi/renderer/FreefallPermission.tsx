import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { grantSummary, permissionDeadline, usePermissionExpired } from './DesktopScope';
import type { FreefallSession } from '../doro-mac-types';

export function FreefallPermission({ ownerId, grant, onChange, compact }: {
  ownerId: string; grant: FreefallSession; onChange?: () => void; compact?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const expired = usePermissionExpired(grant.expiresAt);
  const deadline = permissionDeadline(grant.expiresAt);
  const scope = grantSummary(grant);
  async function revoke() {
    if (pending) return;
    setPending(true);
    try {
      await window.friendPi.doroMac({ ownerId, token: grant.token, action: 'freefallRevoke' });
    } catch {
      setPending(false);
      setError('授权已变化，请核对 Mac 设置。');
    }
    onChange?.();
  }
  if (expired) return <div className="ff-session" role="status">授权已到期</div>;
  return <div className={compact ? 'ff-session ff-compact-permission' : 'ff-session'} role="status">
    {(!compact || deadline) && <>
      <Icon name="shield" size={16}/>
      <span><bdi>{scope}</bdi></span>
      {deadline && <time>至 {deadline}</time>}
    </>}
    <button type="button" aria-label={compact && !deadline ? `撤销授权 · ${scope}` : undefined} disabled={pending} onClick={() => void revoke()}>{pending ? '正在撤销…' : '撤销授权'}</button>
    {error && <small role="alert">{error}</small>}
  </div>;
}
