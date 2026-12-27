import { useEffect, useRef, useState } from 'react';
import type { FreefallActivity } from '../doro-mac-types';

export function FreefallControls({ ownerId, activity }: { ownerId: string; activity: FreefallActivity }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const token = activity.token;
  const confirm = activity.phase === 'confirm';
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const stop = () => void window.friendPi.doroMac({ ownerId, action: 'freefallStop', token }).catch(() => {});
    window.addEventListener('pagehide', stop);
    return () => {
      mounted.current = false;
      window.removeEventListener('pagehide', stop);
      // Leaving Personal cannot leave a hidden foreground capability active.
      queueMicrotask(() => { if (!mounted.current) stop(); });
    };
  }, [ownerId, token]);
  async function respond(action: 'freefallStop' | 'freefallAllow') {
    setError('');
    setPending(true);
    try { await window.friendPi.doroMac({ ownerId, action, token }); }
    catch { setError('操作状态已变化，请核对当前窗口。'); }
    finally { setPending(false); }
  }
  return <section className="pa-freefall" aria-label="Freefall 前台操作" aria-live="polite">
    <div>
      <strong>{confirm ? '允许本次操作' : '正在控制'}「{activity.app}」{confirm && '？'}</strong>
      {confirm && <small>{activity.title || '首个目标窗口'} · {activity.bundle}</small>}
      <p>{confirm ? '允许当前模型查看窗口控件和文字，按本次要求操作。截图还需单独开启并明确要求。仅此窗口，最长两分钟。'
        : 'Freefall · 接手键鼠即停止，不会结束语音通话。'}</p>
      {error && <small role="alert">{error}</small>}
    </div>
    <div className="pa-freefall-actions">
      <button type="button" className="pi-button" onClick={() => void respond('freefallStop')}>{confirm ? '取消' : '停止操作'}</button>
      {confirm && <button type="button" disabled={pending} className="pi-button pa-freefall-allow"
        onClick={() => void respond('freefallAllow')}>仅允许本次</button>}
    </div>
  </section>;
}
