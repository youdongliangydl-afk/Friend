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
  const summary = deadline ? scope + ' · 至 ' + deadline : scope;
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
  if (expired) return <div className="ff-session" role="status">本次任务许可已到期</div>;
  return <div className={compact ? 'ff-session ff-compact-permission' : 'ff-session'} role="status">
    {(!compact || deadline) && <>
      <Icon name="shield" size={16}/>
      <span title={summary}>{deadline ? '本次任务' : '本会话已允许'} · <bdi>{scope}</bdi></span>
      {deadline && <time>至 {deadline}</time>}
    </>}
    <button type="button" title={summary} aria-description={summary} disabled={pending} onClick={() => void revoke()}>{pending ? '正在撤销…' : '撤销授权'}</button>
    {error && <small role="alert">{error}</small>}
  </div>;
}
