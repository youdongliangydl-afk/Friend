import { createPortal } from 'react-dom';
import './quit-waiting.css';

export function QuitWaiting({ waiting, cancel }: { waiting?: boolean; cancel: () => Promise<unknown> }) {
  if (!waiting) return null;
  return createPortal(
    <aside className="pi-quit-waiting" aria-label="退出等待">
      <div role="status">
        <strong>正在等待钥匙串授权</strong>
        <p>完成系统授权后退出</p>
      </div>
      <button type="button" className="pi-primary" onClick={() => void cancel().catch(() => {})}>
        取消退出
      </button>
    </aside>,
    document.body,
  );
}
