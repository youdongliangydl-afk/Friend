import type { Settings, View } from '../shared';
import { composerKeys, enterChords } from '../composer-keys';
import { desktopPrefs } from '../preferences';
import { MetricsInline } from './SessionMetrics';
import { useCallback, useLayoutEffect, useId, useRef, useState } from 'react';

export function PersonalRunInfo({ view, settings }: { view: View; settings: Settings }) {
  const id = useId();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const prefs = desktopPrefs(settings);
  const keys = composerKeys(settings);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    const panel = panelRef.current;
    if (!anchor || !panel) return;
    const rect = anchor.getBoundingClientRect();
    const gutter = 8;
    const width = Math.min(320, Math.max(0, window.innerWidth - gutter * 2));
    panel.style.width = `${width}px`;
    const left = Math.max(
      gutter,
      Math.min(rect.right - width, window.innerWidth - width - gutter),
    );
    const below = rect.bottom + gutter;
    const top = Math.max(
      gutter,
      Math.min(below, window.innerHeight - panel.offsetHeight - gutter),
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${Math.max(0, window.innerHeight - top - gutter)}px`;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener('resize', place);
    const observer = new ResizeObserver(place);
    if (panelRef.current) observer.observe(panelRef.current);
    return () => {
      window.removeEventListener('resize', place);
      observer.disconnect();
    };
  }, [open, place]);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="pi-icon-button pi-run-info-trigger"
        title="运行信息"
        aria-label="运行信息"
        aria-controls={id}
        aria-expanded={open}
        popoverTarget={id}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
          <path d="M2 10h2m2-5v10m3-13v16m3-12v8m3-6v4m3-2h0" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
      <div
        ref={panelRef}
        id={id}
        className="pi-run-info-popover"
        role="dialog"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        popover="auto"
        onToggle={(event) => {
          const visible = event.currentTarget.matches(':popover-open');
          setOpen(visible);
          if (visible) place();
        }}
      >
        <h2 id={`${id}-title`}>运行信息</h2>
        <div className="pi-run-info-usage" aria-label="运行用量">
          <MetricsInline view={view} showUsage={prefs.showUsage} showContext={prefs.showContext} />
          <span className="pa-no-stats">{!prefs.showUsage && !prefs.showContext ? '用量与上下文显示已关闭' : '还没有可显示的运行数据'}</span>
        </div>
        <h3>快捷键</h3>
        <dl className="pi-run-info-shortcuts">
          <div><dt>发送</dt><dd><kbd>{enterChords[keys.send]}</kbd></dd></div>
          <div><dt>换行</dt><dd><kbd>{enterChords[keys.newline]}</kbd></dd></div>
          <div>
            <dt>{settings.defaultMode === 'steer' ? '排到下一轮' : '本轮优先'}</dt>
            <dd><kbd>{enterChords[keys.alternate]}</kbd></dd>
          </div>
          {view.session?.kind === 'assistant' && !view.session.archived && (
            <div><dt>录音</dt><dd><kbd>按住 ⌥ 空格</kbd></dd></div>
          )}
          <div><dt>关闭面板</dt><dd><kbd>Esc</kbd></dd></div>
        </dl>
      </div>
    </>
  );
}
