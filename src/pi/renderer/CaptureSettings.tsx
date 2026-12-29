import { useEffect, useState } from 'react';
import type { CaptureInfo } from '../capture-cache';
import './capture.css';

function bytes(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 ** 2).toFixed(1) + ' MB';
}

export function CaptureSettings() {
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
      if (cleanup) setMessage('已清理未使用的图片缓存。');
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
    <section className="pref-block pi-capture-settings" data-pref-anchor="图片缓存">
      <h2>图片缓存</h2>
      <div className="pref-block-rows">
        <div className="pref-row">
          <span>
            图片缓存{info && <em>{bytes(info.bytes)}</em>}
            <small>粘贴图片和历史截图保留 30 天，最多 2 GB。草稿中的图片和已发送的快照会保留。</small>
          </span>
          <div className="pi-capture-actions">
            <button
              type="button"
              onClick={() => void window.friendPi.openCaptures().catch((e) => setMessage(String(e)))}
            >
              打开图片缓存文件夹
            </button>
            <button
              type="button"
              disabled={busy || !info?.removableBytes}
              onClick={() => {
                setMessage('');
                setConfirm(true);
              }}
            >
              清理图片缓存
            </button>
          </div>
        </div>
        {confirm && info && (
          <div className="pref-row" role="group" aria-label="确认清理图片缓存">
            <span>
              清理 {info.count - info.kept} 张缓存图片？
              <small>预计释放 {bytes(info.removableBytes)}。不会改动你添加的原文件。</small>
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
