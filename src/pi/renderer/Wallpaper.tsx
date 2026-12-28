import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { WallpaperState } from '../wallpaper';
import './wallpaper.css';
import { ConversationSample } from './ConversationSample';

type Image = NonNullable<WallpaperState['current']>;
const wallpaperEvent = 'friend:wallpaper-changed';
const blank: WallpaperState = { current: null, draft: null };

function applyWallpaper(image: Image | null) {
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
}

/** Install once at the app root, and keep window composition independent from theme preferences. */
export function useWallpaper() {
  useEffect(() => {
    let active = true;
    let changed = false;
    const update = (event: Event) => {
      changed = true;
      applyWallpaper((event as CustomEvent<Image | null>).detail);
    };
    window.addEventListener(wallpaperEvent, update);
    void window.friendPi
      .wallpaper('get')
      .then((state) => {
        if (active && !changed) applyWallpaper(state.current);
      })
      .catch(() => {});
    return () => {
      active = false;
      window.removeEventListener(wallpaperEvent, update);
    };
  }, []);
}

const publish = (state: WallpaperState) =>
  window.dispatchEvent(new CustomEvent(wallpaperEvent, { detail: state.current }));
const clamp = (value: number) => Math.min(100, Math.max(0, Math.round(value * 10) / 10));
const viewportRatio = () => Math.max(0.4, window.innerWidth / Math.max(window.innerHeight, 1));

export function Wallpaper({ disabled }: { disabled: boolean }) {
  const [state, setState] = useState<WallpaperState>(blank);
  const [image, setImage] = useState<Image | null>(null);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState('');
  const [ratio, setRatio] = useState(viewportRatio);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{
    pointerId: number;
    x: number;
    y: number;
    fromX: number;
    fromY: number;
    overflowX: number;
    overflowY: number;
  } | null>(null);
  const active = useRef(false);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    active.current = true;
    void window.friendPi
      .wallpaper('get')
      .then((next) => {
        if (!active.current) return;
        setState(next);
        setImage(next.current);
      })
      .catch(() => {
        if (active.current) setNotice('无法读取已保存的壁纸。');
      })
      .finally(() => {
        if (active.current) setBusy(false);
      });
    const resize = () => setRatio(viewportRatio());
    window.addEventListener('resize', resize);
    return () => {
      active.current = false;
      window.removeEventListener('resize', resize);
      // A selection is temporary until the user explicitly saves it.
      void window.friendPi.wallpaper('get').catch(() => {});
    };
  }, []);

  const editing =
    !!image &&
    (image.token !== state.current?.token || image.x !== state.current.x || image.y !== state.current.y);
  const locked = disabled || busy;
  async function operate(op: 'get' | 'pick' | 'save' | 'remove') {
    if (locked) return;
    setBusy(true);
    setNotice('');
    try {
      const patch = op === 'save' && image ? { token: image.token, x: image.x, y: image.y } : undefined;
      const next = await window.friendPi.wallpaper(op, patch);
      if (op === 'save' || op === 'remove') publish(next);
      if (!active.current) return;
      setState(next);
      setImage(next.draft ?? next.current);
      if (op === 'pick' && next.draft)
        requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'nearest' }));
      if (op === 'save') setNotice('壁纸已保存');
      if (op === 'remove') setNotice('壁纸已清除');
    } catch (error) {
      if (!active.current) return;
      if (op === 'pick') {
        setImage(state.current);
        setState({ current: state.current, draft: null });
      }
      setNotice(
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
          : '壁纸操作失败，请重试。',
      );
    } finally {
      if (active.current) setBusy(false);
    }
  }
  function position(x: number, y: number) {
    setNotice('');
    setImage((current) => (current ? { ...current, x: clamp(x), y: clamp(y) } : current));
  }
  function beginDrag(event: PointerEvent<HTMLDivElement>) {
    if (locked || !image || event.button !== 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const scale = Math.max(bounds.width / image.width, bounds.height / image.height);
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      fromX: image.x,
      fromY: image.y,
      overflowX: image.width * scale - bounds.width,
      overflowY: image.height * scale - bounds.height,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  }
  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || start.pointerId !== event.pointerId) return;
    position(
      start.overflowX > 0.5 ? start.fromX - ((event.clientX - start.x) / start.overflowX) * 100 : start.fromX,
      start.overflowY > 0.5 ? start.fromY - ((event.clientY - start.y) / start.overflowY) * 100 : start.fromY,
    );
  }
  function finishDrag() {
    drag.current = null;
    setDragging(false);
  }

  return (
    <section ref={panel} className="wallpaper-settings" data-pref-anchor="壁纸" aria-label="壁纸">
      <div className="appearance-heading appearance-row-heading">
        壁纸 {image && <small className="wallpaper-hint">预览会话中的效果</small>}
      </div>
      <div className={image ? 'wallpaper-card wallpaper-editing' : 'wallpaper-card'}>
        {image ? (
          <div className="wallpaper-preview-group">
            <div
              className={'wallpaper-preview' + (dragging ? ' is-dragging' : '')}
              data-wallpaper-preview
              role="img"
              aria-label="壁纸窗口预览，可拖动调整构图"
              style={
                {
                  '--wallpaper-preview-ratio': ratio,
                  '--wallpaper-image': `url("${image.dataUrl}")`,
                  backgroundPosition: `${image.x}% ${image.y}%`,
                } as CSSProperties
              }
              onPointerDown={beginDrag}
              onPointerMove={moveDrag}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
              onLostPointerCapture={finishDrag}
            >
              <div className="wallpaper-preview-navigation" aria-hidden="true">
                Friend
                <i />
                <i />
              </div>
              <ConversationSample />
            </div>
            <div className="wallpaper-position">
              <div className="wallpaper-position-title">
                <strong>位置与构图</strong>
                <button
                  type="button"
                  disabled={locked || (image.x === 50 && image.y === 50)}
                  onClick={() => position(50, 50)}
                >
                  恢复居中
                </button>
              </div>
              <label>
                <span>水平位置</span>
                <input
                  type="range"
                  aria-label="壁纸水平位置"
                  min={0}
                  max={100}
                  value={image.x}
                  disabled={locked}
                  onChange={(event) => position(Number(event.target.value), image.y)}
                />
                <span>{image.x}</span>
              </label>
              <label>
                <span>垂直位置</span>
                <input
                  type="range"
                  aria-label="壁纸垂直位置"
                  min={0}
                  max={100}
                  value={image.y}
                  disabled={locked}
                  onChange={(event) => position(image.x, Number(event.target.value))}
                />
                <span>{image.y}</span>
              </label>
              <p className="wallpaper-hint">拖动预览或调节滑杆，可调整构图。</p>
            </div>
          </div>
        ) : (
          <div className="wallpaper-empty">
            <div className="wallpaper-empty-mark" aria-hidden="true">
              <svg
                viewBox="0 0 24 24"
                width="29"
                height="29"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <circle cx="8" cy="9" r="1.4" />
                <path d="m4 17 5-5 4 4 3-3 5 5" />
              </svg>
            </div>
            <span>未设置壁纸</span>
          </div>
        )}
        <div className="wallpaper-toolbar">
          <button type="button" disabled={locked} onClick={() => void operate('pick')}>
            {image ? '更换壁纸' : '选择壁纸'}
          </button>
          {state.current && (
            <button type="button" disabled={locked} onClick={() => void operate('remove')}>
              清除壁纸
            </button>
          )}
          {editing && (
            <>
              <button type="button" disabled={locked} onClick={() => void operate('get')}>
                取消调整
              </button>
              <button
                type="button"
                className="wallpaper-save"
                disabled={locked}
                onClick={() => void operate('save')}
              >
                保存壁纸
              </button>
            </>
          )}
        </div>
        <p className="wallpaper-hint">支持 PNG、JPG，本地图片至少 1024 × 576，最大 24 MB。</p>
        {notice && (
          <p role="status" className="wallpaper-notice">
            {notice}
          </p>
        )}
      </div>
    </section>
  );
}
