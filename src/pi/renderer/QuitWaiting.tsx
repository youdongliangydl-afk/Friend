import { createPortal } from 'react-dom';
import './quit-waiting.css';

export function QuitWaiting({ waiting, cancel }: { waiting?: boolean; cancel: () => Promise<unknown> }) {
  if (!waiting) return null;
  return createPortal(
    <aside className="pi-quit-waiting" aria-label="退出等待">
      <div role="status">
        <strong>正在等待钥匙串授权</strong>
        <p>请在系统授权窗口允许或拒绝访问。系统请求完成后，应用将自动退出。</p>
      </div>
      <button type="button" className="pi-primary" onClick={() => void cancel().catch(() => {})}>
        取消退出
      </button>
    </aside>,
    document.body,
  );
}
