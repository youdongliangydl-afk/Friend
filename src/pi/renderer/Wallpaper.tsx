import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useAppearancePreview } from './AppearancePreview';
import './wallpaper.css';
import { ConversationSample } from './ConversationSample';

const clamp = (value: number) => Math.min(100, Math.max(0, Math.round(value * 10) / 10));
const viewportRatio = () => Math.max(0.4, window.innerWidth / Math.max(window.innerHeight, 1));

export function Wallpaper({ disabled }: { disabled: boolean }) {
  const preview = useAppearancePreview();
  const pending = preview.wallpaper !== undefined;
  const selected = pending ? preview.wallpaper : preview.current;
  const [image, setImage] = useState(selected);
  useEffect(() => setImage(selected), [selected]);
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
  useEffect(() => {
    const resize = () => setRatio(viewportRatio());
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const locked = disabled || preview.loading || preview.busy;
  const editing = image && (image.x !== selected?.x || image.y !== selected?.y);
  function position(x: number, y: number) {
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
    <section className="wallpaper-settings" data-pref-anchor="壁纸" aria-label="壁纸">
      <div className="appearance-heading appearance-row-heading">
        自定义壁纸 <small className="wallpaper-hint">{image ? '全窗口 · 正文使用高不透明度底板' : '默认关闭。选择本地图片后，全窗口叠加柔和蒙层。'}</small>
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
            <span>{preview.wallpaper === null ? '正在试用无壁纸外观' : '未设置壁纸'}</span>
          </div>
        )}
        <div className="wallpaper-toolbar">
          <button type="button" disabled={locked} onClick={() => void preview.pick()}>
            {image ? '更换图片' : '选择本地图片'}
          </button>
          {preview.current && image && (
            <button type="button" disabled={locked} onClick={() => preview.tryWallpaper(null)}>
              移除
            </button>
          )}
          {pending && (
            <button type="button" disabled={locked} onClick={preview.resetWallpaper}>还原壁纸</button>
          )}
          {editing && (
            <button type="button" disabled={locked} onClick={() => setImage(selected)}>取消调整</button>
          )}
          {image && (editing || pending) && (
            <button type="button" className="wallpaper-save" disabled={locked}
              onClick={() => preview.tryWallpaper(image)}>试用当前构图</button>
          )}
        </div>
        <p className="wallpaper-hint">支持 PNG、JPG，本地图片至少 1024 × 576，最大 24 MB。</p>
        {preview.error && (
          <p role="status" className="wallpaper-notice">
            {preview.error}
          </p>
        )}
      </div>
    </section>
  );
}
