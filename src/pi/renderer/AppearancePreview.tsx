import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { WallpaperState } from '../wallpaper';
import { paletteLabels, themePatch, type FeaturedTheme } from './appearance-palettes';

type Image = NonNullable<WallpaperState['current']>;
type Preview = {
  theme?: FeaturedTheme;
  tryTheme: (name?: FeaturedTheme) => void;
  current: Image | null;
  // Undefined leaves the saved wallpaper alone. Null previews its removal.
  wallpaper?: Image | null;
  loading: boolean;
  busy: boolean;
  error: string;
  pick: () => Promise<void>;
  tryWallpaper: (image: Image | null) => void;
  resetWallpaper: () => void;
};

const PreviewContext = createContext<Preview | null>(null);

export function useAppearancePreview() {
  const value = useContext(PreviewContext);
  if (!value) throw Error('缺少外观预览窗口');
  return value;
}

type Props = {
  children: ReactNode;
  theme?: FeaturedTheme;
  setTheme: (name?: FeaturedTheme) => void;
  saveTheme: (patch: ReturnType<typeof themePatch>) => Promise<void>;
  showSettings: (anchor?: string) => void;
  showSession: () => void;
};

/** Keep the trial on the window, outside the settings dialog. Reopening the
 * dialog must not discard the pending image token, nor persist a theme. */
export function AppearancePreview({ children, theme, setTheme, saveTheme, showSettings, showSession }: Props) {
  const [current, setCurrent] = useState<Image | null>(null);
  const [wallpaper, setWallpaper] = useState<Image | null>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saveError, setSaveError] = useState('');
  const previewing = !!theme || wallpaper !== undefined;
  const image = wallpaper === undefined ? current : wallpaper;
  const bar = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    void window.friendPi.wallpaper('get')
      .then(result => { if (active) setCurrent(result.current); })
      .catch(() => { if (active) setError('无法读取已保存的壁纸。'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (image) {
      root.dataset.wallpaper = 'true';
      root.style.setProperty('--wallpaper-image', `url("${image.dataUrl}")`);
      root.style.setProperty('--wallpaper-position', `${image.x}% ${image.y}%`);
    } else {
      root.removeAttribute('data-wallpaper');
      root.style.removeProperty('--wallpaper-image');
      root.style.removeProperty('--wallpaper-position');
    }
  }, [image]);

  useLayoutEffect(() => {
    const panel = bar.current;
    if (!panel) return;
    // Reserve the real bar height, including wrapped buttons in compact windows.
    const root = document.documentElement;
    const measure = () => root.style.setProperty('--preview-space', panel.offsetHeight + 28 + 'px');
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--preview-space');
    };
  }, [previewing, !!children]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 2100);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function begin() {
    setSaveError('');
    setNotice('');
    showSession();
    requestAnimationFrame(() => bar.current?.focus({ preventScroll: true }));
  }

  async function pick() {
    if (loading || busy) return;
    setBusy(true);
    setError('');
    try {
      // Pick invalidates any previous draft, even if the chooser is cancelled.
      const result = await window.friendPi.wallpaper('pick');
      setCurrent(result.current);
      setWallpaper(result.draft ?? undefined);
      if (result.draft) begin();
    } catch (reason) {
      setWallpaper(undefined);
      setError(reason instanceof Error
        ? reason.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
        : '壁纸操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  function resetWallpaper() {
    if (wallpaper) void window.friendPi.wallpaper('get').catch(() => {});
    setWallpaper(undefined);
    setError('');
  }

  function revert() {
    setTheme();
    resetWallpaper();
    setSaveError('');
    setNotice('已还原外观');
  }

  async function keep() {
    if (busy) return;
    setBusy(true);
    setSaveError('');
    let themeSaved = false;
    try {
      // These use separate stores. On partial failure only the unsaved part
      // stays in the trial, so another click cannot repeat a successful write.
      if (theme) {
        await saveTheme(themePatch(theme));
        themeSaved = true;
        setTheme();
      }
      if (wallpaper !== undefined) {
        const result = wallpaper
          ? await window.friendPi.wallpaper('save', {token: wallpaper.token, x: wallpaper.x, y: wallpaper.y})
          : await window.friendPi.wallpaper('remove');
        setCurrent(result.current);
        setWallpaper(undefined);
      }
      setNotice('已保留当前外观');
    } catch {
      setSaveError(themeSaved ? '主题已保留。壁纸未能保存，请重试或还原壁纸。' : '未能保存，请重试或还原。');
    } finally {
      setBusy(false);
    }
  }

  const description = [
    theme && '「' + paletteLabels[theme][0] + '」',
    wallpaper === undefined ? '' : wallpaper ? '全窗壁纸' : '无壁纸外观',
  ].filter(Boolean).join('与');

  return <PreviewContext.Provider value={{
    theme, current, wallpaper, loading, busy, error, pick, resetWallpaper,
    tryTheme(name) { setTheme(name); if (name) begin(); },
    tryWallpaper(image) { setWallpaper(image); begin(); },
  }}>
    {children}
    {!children && previewing && (
      <div className="appearance-preview" ref={bar} tabIndex={-1} role="group" aria-label="外观预览">
        <i aria-hidden="true"/>
        <span role="status">正在试用{description}</span>
        <button type="button" disabled={busy} onClick={() => showSettings(wallpaper !== undefined ? '壁纸' : undefined)}>外观</button>
        <button type="button" disabled={busy} onClick={revert}>还原</button>
        <button type="button" className="pi-primary" disabled={busy} onClick={keep}>
          {busy ? '保存中…' : '保留'}
        </button>
        {saveError && <span role="alert">{saveError}</span>}
      </div>
    )}
    {!children && !previewing && notice && <div className="appearance-feedback" role="status">{notice}</div>}
  </PreviewContext.Provider>;
}
