import { useEffect, useState } from 'react';
import type { CaptureInfo } from '../capture-cache';
import './capture.css';

function bytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 ** 2).toFixed(1) + ' MB';
}

export function CaptureSettings({onClean}: {onClean?: () => void}) {
  const [info, setInfo] = useState<CaptureInfo>();
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(read: () => Promise<CaptureInfo>, cleanup = false) {
    setMessage('');
    setBusy(true);
    try {
      const next = await read();
      setInfo(next);
      if (cleanup) {
        onClean?.();
        setMessage('已处理未使用的截图和粘贴缓存，草稿及修改过的文件保留。');
      }
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }
  useEffect(() => {
    void run(window.friendPi.captureInfo);
  }, []);
  return (
    <section className="pref-block pi-capture-settings" data-pref-anchor="截图">
      <h2>截图</h2>
      <div className="pref-block-rows">
        <label className="pref-row">
          <span>
            将截图复制到剪贴板<small>截图会添加到当前草稿，发送前可以预览或移除。</small>
          </span>
          <input
            className="pref-switch"
            role="switch"
            aria-label="将截图复制到剪贴板"
            type="checkbox"
            disabled={!info || busy}
            checked={info?.copy ?? false}
            onChange={(e) => {
              const value = e.currentTarget.checked;
              void run(() => window.friendPi.captureCopy(value));
            }}
          />
        </label>
        <div className="pref-row">
          <span>
            截图缓存{info && <em>{bytes(info.bytes)}</em>}
            <small>截图、粘贴图片与长文本缓存保留 30 天，最多 2 GB。草稿中的内容和已发送的快照会保留。</small>
          </span>
          <div className="pi-capture-actions">
            <button
              type="button"
              onClick={() => void window.friendPi.openCaptures().catch((e) => setMessage(String(e)))}
            >
              打开截图文件夹
            </button>
            <button
              type="button"
              disabled={busy || !info?.removableBytes}
              onClick={() => {
                setMessage('');
                setConfirm(true);
              }}
            >
              清理截图缓存
            </button>
          </div>
        </div>
        {confirm && info && (
          <div className="pref-row" role="group" aria-label="确认清理截图缓存">
            <span>
              清理 {info.count - info.kept} 份截图或粘贴缓存？
              <small>预计释放 {bytes(info.removableBytes)}。未另存的缓存无法恢复。不会改动你添加的原文件。</small>
            </span>
            <div className="pi-capture-actions">
              <button type="button" disabled={busy} onClick={() => setConfirm(false)}>
                取消
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() => void run(window.friendPi.captureClean, true)}
              >
                确认清理
              </button>
            </div>
          </div>
        )}
        {message && (
          <div role="status" className="pref-row">
            {message}
          </div>
        )}
      </div>
    </section>
  );
}
