import { useEffect, useRef, useState } from 'react';
import type { BrowserPreferences, BrowserSettingsState } from '../browser-settings';
import './browser-settings.css';

export function BrowserSettings() {
  const [state, setState] = useState<BrowserSettingsState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [clearCache, setClearCache] = useState(false);
  const [clearCookies, setClearCookies] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState('');
  const [notice, setNotice] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);
  const pending = useRef(false);

  async function refresh() {
    if (pending.current) return;
    const id = ++sequence.current;
    try {
      const result = await window.friendPi.browserSettings();
      if (id === sequence.current) {
        setState(result);
        setError('');
      }
    } catch (e) {
      if (id === sequence.current) setError(String(e));
    }
  }
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      sequence.current++;
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  async function mutate(operation: () => Promise<BrowserSettingsState>) {
    if (pending.current) return;
    pending.current = true;
    const id = ++sequence.current;
    setBusy(true);
    setError('');
    try {
      const result = await operation();
      if (id === sequence.current) setState(result);
    } catch (e) {
      if (id === sequence.current) setError(String(e));
    } finally {
      pending.current = false;
      if (id === sequence.current) setBusy(false);
    }
  }
  const update = (patch: Partial<BrowserPreferences>) =>
    void mutate(() => window.friendPi.browserSettingsUpdate(patch));

  function openClearDialog() {
    setClearCache(false);
    setClearCookies(false);
    setClearError('');
    setNotice('');
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }
  function closeClearDialog() {
    dialogRef.current?.close();
  }
  function onClearDialogClose() {
    setClearCache(false);
    setClearCookies(false);
    setClearError('');
    setClearing(false);
    triggerRef.current?.focus();
  }
  const nothingSelected = !clearCache && !clearCookies;
  async function submitClear() {
    if (nothingSelected || clearing || pending.current) return;
    pending.current = true;
    const id = ++sequence.current;
    setClearing(true);
    setClearError('');
    setNotice('');
    try {
      const result = await window.friendPi.browserDataClear({
        cache: clearCache,
        cookies: clearCookies,
      });
      if (id === sequence.current) {
        setState(result);
        setNotice('已清除所选临时浏览数据。');
        dialogRef.current?.close();
      }
    } catch (e) {
      if (id === sequence.current) {
        setClearError(String(e));
      }
    } finally {
      pending.current = false;
      if (id === sequence.current) setClearing(false);
    }
  }

  if (!state)
    return (
      <div className="pi-browser-loading" role="status">
        {error || '正在读取浏览器设置…'}
        {error && <button onClick={() => void refresh()}>重试</button>}
      </div>
    );
  const prefs = state.preferences;
  return (
    <div className="pi-browser-settings" aria-label="浏览器设置">
      <section className="pref-block">
        <h2>浏览器</h2>
        <div className="pref-block-rows">
          <label className="pref-row" data-pref-anchor="允许应用操作内置浏览器">
            <span>
              允许应用操作内置浏览器
              <small>开启后，Agent 可以按会话授权打开、读取网页及点击链接。</small>
            </span>
            <input
              className="pref-switch"
              type="checkbox"
              role="switch"
              aria-label="允许应用操作内置浏览器"
              disabled={busy}
              checked={prefs.agentEnabled}
              onChange={(e) => update({ agentEnabled: e.target.checked })}
            />
          </label>
          <label className="pref-row" data-pref-anchor="公共链接打开方式">
            <span>
              公共链接打开方式
              <small>适用于你点击的公开网页链接。</small>
            </span>
            <select
              aria-label="公共链接打开方式"
              disabled={busy}
              value={prefs.linkMode}
              onChange={(e) => update({ linkMode: e.target.value as BrowserPreferences['linkMode'] })}
            >
              <option value="preview">工作台预览</option>
              <option value="internal">内置独立窗口</option>
              <option value="system">系统浏览器</option>
            </select>
          </label>
        </div>
      </section>
      <section className="pref-block" data-pref-anchor="清除浏览数据">
        <h2>隐私</h2>
        <div className="pref-block-rows pi-browser-privacy">
          <div className="pref-row">
            <span>
              临时浏览数据
              <small>浏览记录不会保存。可清除内置浏览器的缓存和 Cookie。</small>
            </span>
            <button
              ref={triggerRef}
              type="button"
              className="pi-button pi-browser-clear"
              aria-label="清除浏览数据"
              disabled={busy}
              onClick={openClearDialog}
            >
              清除浏览数据
            </button>
          </div>
          {notice && (
            <p role="status" className="pi-browser-notice">
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="pi-browser-settings-error">
              {error}
            </p>
          )}
        </div>
      </section>
      <dialog
        ref={dialogRef}
        className="pi-browser-dialog"
        role="dialog"
        aria-label="清除浏览数据"
        onClose={onClearDialogClose}
        onCancel={(event) => {
          if (clearing) event.preventDefault();
        }}
      >
        <div className="pi-browser-dialog-body">
          <h2>清除浏览数据</h2>
          <p className="pi-browser-dialog-scope">
            仅清除所有任务的 Friend 内置浏览临时数据，不会影响外部 Chrome 或其他浏览器。
          </p>
          <label className="pi-browser-dialog-option">
            <input
              type="checkbox"
              aria-label="缓存图片和文件"
              checked={clearCache}
              disabled={clearing}
              onChange={(e) => setClearCache(e.target.checked)}
            />
            <span>
              <strong>缓存图片和文件</strong>
              <small>全部清除，包括所有任务内置浏览的图片和文件缓存。</small>
            </span>
          </label>
          <label className="pi-browser-dialog-option">
            <input
              type="checkbox"
              aria-label="Cookie"
              checked={clearCookies}
              disabled={clearing}
              onChange={(e) => setClearCookies(e.target.checked)}
            />
            <span>
              <strong>Cookie</strong>
              <small>全部清除所有任务内置浏览的 Cookie，可能退出网站登录状态。</small>
            </span>
          </label>
          {clearError && (
            <p role="alert" className="pi-browser-dialog-error">
              清除失败：{clearError}。请重试。
            </p>
          )}
          <div className="pi-browser-dialog-actions">
            <button type="button" className="pi-button" disabled={clearing} onClick={closeClearDialog}>
              取消
            </button>
            <button
              type="button"
              className="pi-button pi-browser-clear"
              disabled={clearing || nothingSelected}
              aria-busy={clearing}
              onClick={() => void submitClear()}
            >
              确认清除
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
