import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';

export const sidebarWidthKey = 'friend:sidebar-width-v1';
const initialWidth = 232;
const minWidth = 218;
const maxWidth = 350;
export function readSidebarWidth() {
  try {
    const width = Number(localStorage.getItem(sidebarWidthKey));
    if (Number.isInteger(width) && width >= minWidth && width <= maxWidth) return width;
  } catch { /* Use the standard width while local settings are unavailable. */ }
  return initialWidth;
}

function SidebarResize() {
  const [width, setWidth] = useState(readSidebarWidth);
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; start: number }>(undefined);
  useLayoutEffect(() => {
    const app = handle.current?.closest<HTMLElement>('.pi-app');
    app?.style.setProperty('--friend-sidebar-width', width + 'px');
    return () => { app?.style.removeProperty('--friend-sidebar-width'); };
  }, [width]);
  function update(value: number, save: boolean) {
    const next = Math.max(minWidth, Math.min(maxWidth, Math.round(value)));
    setWidth(next);
    if (save) {
      try { localStorage.setItem(sidebarWidthKey, String(next)); }
      catch { /* Keep the in-window adjustment if storage is disabled. */ }
    }
  }
  return (
    <div ref={handle} className="pi-sidebar-resize" role="separator" tabIndex={0}
      aria-label="侧栏宽度" aria-orientation="vertical" title="拖动调整宽度，双击复原"
      aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width} aria-valuetext={width + ' 像素'}
      onDoubleClick={() => update(initialWidth, true)}
      onKeyDown={event => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
        if (event.key === 'ArrowLeft') update(width - 8, true);
        else if (event.key === 'ArrowRight') update(width + 8, true);
        else if (event.key === 'Home' || event.key === 'Enter') update(initialWidth, true);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, start: width };
      }}
      onPointerMove={event => {
        const from = drag.current;
        if (from?.id === event.pointerId) update(from.start + event.clientX - from.x, false);
      }}
      onPointerUp={event => {
        const from = drag.current;
        if (from?.id !== event.pointerId) return;
        drag.current = undefined;
        update(from.start + event.clientX - from.x, true);
      }}
      onLostPointerCapture={event => {
        const from = drag.current;
        if (from?.id !== event.pointerId) return;
        drag.current = undefined;
        setWidth(from.start);
      }}
    />
  );
}

// Decorative marks use the active foreground, with no separate white app-icon tile.
function Brand() {
  return (
    <div className="pa-brand">
      <svg width="33" height="33" viewBox="0 0 1024 1024" aria-hidden="true">
        <g fill="currentColor" transform="translate(989 -18) scale(-1 1) rotate(-13 497 530)">
          <path d="M612 351H745Q857 351 857 463V611Q857 726 743 726H612V659H737Q790 659 790 606V469Q790 416 739 416H612Z"/>
          <path d="M182 262H672L668 788Q668 855 601 855H253Q186 855 186 788Z"/>
          <path d="M262 402V758M593 389V758M427 495V758" fill="none" stroke="var(--pi-paper)" strokeWidth="40" strokeLinecap="round"/>
          <circle cx="483" cy="370" r="20" fill="var(--pi-paper)"/>
          <circle cx="505" cy="433" r="13" fill="var(--pi-paper)"/>
          <path d="M204 335C139 326 141 252 211 252Q231 252 247 257C258 201 326 183 379 213C427 152 529 164 557 218C645 186 719 264 650 302Q615 321 546 307C475 293 427 297 407 347L396 384C384 428 335 424 332 385L330 350Q327 312 278 330Z" stroke="currentColor" strokeWidth="39" strokeLinejoin="round" fill="var(--pi-paper)"/>
          <path d="M214 212C184 209 163 204 160 186C155 164 177 155 193 166Q211 178 221 199Q227 214 214 212ZM251 167C236 150 230 126 242 112C255 99 273 107 276 125Q278 144 266 166Q259 177 251 167Z"/>
        </g>
      </svg>
      Friend
    </div>
  );
}

function Ripples() {
  const gradient = useId();
  return (
    <svg className="pi-sidebar-ripples" viewBox="0 0 220 352" aria-hidden="true">
      <defs>
        <linearGradient id={gradient} x1=".5" x2=".45" y1="0" y2="1">
          <stop stopColor="#5b9fe9" stopOpacity=".18"/>
          <stop offset="1" stopColor="#93ccff" stopOpacity="0"/>
        </linearGradient>
      </defs>
      <path d="M-50 115Q30 48 155 181T367 111V363H-50Z" fill={`url(#${gradient})`}/>
      <path d="M-50 292Q40 147 105 175T302 55V361H-50Z" fill={`url(#${gradient})`}/>
      <g fill="none" stroke="white">
        {Array.from({ length: 13 }, (_, i) => (
          <path key={i} d={`M-56 ${161 + 6*i}C48 ${40 + i*13} 96 ${300 - i*8} 251 ${127 + i*2}`} opacity={.28 - i*.015}/>
        ))}
        <path d="M-24 156C40 85 145 241 246 125" opacity=".9"/>
      </g>
      <circle cx="109" cy="158" r="3" fill="white"/>
    </svg>
  );
}

type Props = { title: string; onCollapse: () => void; children?: ReactNode };
export function SidebarChrome({ title, onCollapse, children }: Props) {
  return (
    <>
      <Ripples />
      <div className="pi-sidebar-top">
        <button type="button" className="pi-icon-button" aria-label="收起侧栏" title={title} onClick={onCollapse}>
          <Icon name="sidebar" size={17} />
        </button>
      </div>
      <Brand />
      {children && <div className="pi-sidebar-mode">{children}</div>}
      <SidebarResize />
    </>
  );
}

export function NavigationGlyph({ name, size = 16 }: {
  name: 'more' | 'right' | 'down' | 'up' | 'link' | 'settings' | 'calendar'; size?: number;
}) {
  const paths = {
    more: 'M4 12h.02M12 12h.02M20 12h.02',
    right: 'm9 6 6 6-6 6',
    down: 'm6 9 6 6 6-6',
    up: 'm6 15 6-6 6 6',
    link: 'M10 13a4 4 0 0 0 6 0l3-3a4 4 0 1 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 1 0 6 6l2-2',
    settings: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 0-4 0 2 2 0 1 0 4 0m6 10a2 2 0 1 0-4 0 2 2 0 1 0 4 0',
    calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4m10-4v4M3 10h18M7 14h2m4 0h3',
  };
  return (
    <svg width={size} height={size} className="ui-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth={name === 'more' ? 3.1 : 1.72} strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
