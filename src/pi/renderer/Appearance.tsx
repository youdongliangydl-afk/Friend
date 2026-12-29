import { useEffect, useRef, useState } from 'react';
import {
  appearanceValues,
  customColors,
  editColors,
  desktopDefaults,
  exportAppearance,
  importAppearance,
  messageLeadings,
  messageSizes,
  readableInk,
  validAppearanceColor,
  type DesktopPreferences,
} from '../preferences';
import './appearance.css';
import { FeaturedThemes, PaletteSettings } from './PaletteSettings';
import { useAppearancePreview } from './AppearancePreview';
import { customDefaults, paletteFor } from './appearance-palettes';
import './appearance-palettes.css';
import './theme-shell.css';
import { Wallpaper } from './Wallpaper';
import { ConversationSample } from './ConversationSample';

let lastPalette: string | undefined;
export function applyAppearance(prefs: DesktopPreferences): void {
  const root = document.documentElement;
  if (prefs.theme === 'system') root.removeAttribute('data-theme');
  else root.dataset.theme = prefs.theme;
  root.dataset.appearanceSize = String(prefs.fontSize);
  root.dataset.appearanceFont = prefs.bodyFont;
  root.dataset.appearanceCode = String(prefs.codeSize);
  root.dataset.appearanceWidth = prefs.chatWidth;
  root.dataset.appearanceCodeFont = prefs.codeFont;
  root.dataset.appearanceUiWeight = String(prefs.uiWeight);
  root.dataset.appearanceCodeWeight = String(prefs.codeWeight);
  root.dataset.appearanceExplicitWidth = String(prefs.widthPosition > 0);
  root.dataset.appearanceCustomWidth = String(prefs.widthPosition > 0 && prefs.widthPosition < 100);
  root.style.setProperty('--appearance-width', `${1550 + prefs.widthPosition * 5}px`);
  root.style.setProperty('--appearance-width-padding', `${Math.max(12, 60 - prefs.widthPosition * 0.48)}px`);
  const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  const style = dark ? prefs.darkPalette : prefs.lightPalette;
  const p = paletteFor(prefs, dark, style);
  const custom = style === 'custom' ? customColors(prefs, dark) : undefined;
  const stamp = JSON.stringify([style, dark, p]);
  const changed = stamp !== lastPalette;
  if (changed) {
    lastPalette = stamp;
    for (const [key, color] of Object.entries(p)) root.style.setProperty('--pi-' + key, color);
    root.style.setProperty('--pi-accent-hover', p.hover);
    root.style.setProperty('--pi-blue', p.surface);
    root.dataset.appearanceStyle = style;
    root.dataset.appearancePeriod = dark ? 'dark' : 'light';
    window.dispatchEvent(new Event('friend:palette'));
  }
  root.dataset.appearanceCustomPalette = String(Boolean(custom?.foregroundColor || custom?.backgroundColor));
  root.dataset.appearanceCustomContrast = String(prefs.contrast !== 50);
  root.style.setProperty('--appearance-contrast', `${30 + prefs.contrast * 0.5}%`);
  root.style.setProperty('--appearance-divider', `${4 + prefs.contrast * 0.25}%`);
  root.dataset.appearanceAccent = custom?.accent ?? 'neutral';
  root.dataset.appearanceCustomAccent = String(Boolean(custom?.accentColor));
  root.style.setProperty('--appearance-size', `${prefs.fontSize}px`);
  root.style.setProperty('--appearance-message-size', `${prefs.messageSize}px`);
  root.style.setProperty('--appearance-message-leading', String(prefs.messageLeading));
  root.style.setProperty('--appearance-code-size', `${prefs.codeSize}px`);
  root.style.setProperty('--appearance-ui-weight', String(prefs.uiWeight));
  root.style.setProperty('--appearance-code-weight', String(prefs.codeWeight));
}

function Slider({
  name,
  value,
  disabled,
  update,
}: {
  name: string;
  value: number;
  disabled: boolean;
  update: (n: number) => void;
}) {
  const dragging = useRef(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    if (!dragging.current) setDraft(value);
  }, [value]);
  return (
    <input
      type="range"
      min={0}
      max={100}
      value={draft}
      disabled={disabled}
      aria-label={name}
      onPointerDown={() => {
        dragging.current = true;
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        update(Number(event.currentTarget.value));
      }}
      onPointerCancel={() => {
        dragging.current = false;
        setDraft(value);
      }}
      onChange={(event) => {
        const next = Number(event.target.value);
        setDraft(next);
        if (!dragging.current) update(next);
      }}
    />
  );
}

type ColorKey = 'accentColor' | 'foregroundColor' | 'backgroundColor';

function ColorRow({
  name,
  value,
  resetValue,
  disabled,
  update,
}: {
  name: string;
  value: string;
  resetValue: string;
  disabled: boolean;
  update: (value: string) => void;
}) {
  const resolved = value || resetValue;
  const [draft, setDraft] = useState(resolved.toUpperCase());
  useEffect(() => setDraft(resolved.toUpperCase()), [resolved]);
  function commit() {
    const next = draft.trim();
    if (next && validAppearanceColor(next)) {
      if (next.toLowerCase() !== resolved.toLowerCase()) update(next.toUpperCase());
    } else setDraft(resolved.toUpperCase());
  }
  return (
    <div className="appearance-row" data-pref-anchor={name}>
      <span>{name}</span>
      <div className="appearance-color-controls">
        <input
          type="color"
          aria-label={`${name}拾色器`}
          value={resolved}
          disabled={disabled}
          onChange={(event) => update(event.target.value.toUpperCase())}
        />
        <input
          type="text"
          aria-label={name}
          value={draft}
          maxLength={7}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
        <button
          type="button"
          title={`重置${name}`}
          aria-label={`重置${name}`}
          disabled={disabled}
          onClick={() => {
            setDraft(resetValue.toUpperCase());
            update('');
          }}
        >
          ↺
        </button>
      </div>
    </div>
  );
}

const uiSizes = [
  [13, '小号'],
  [14, '标准'],
  [15, '大号'],
  [16, '超大号'],
] as const;
const codeSizes = [
  [12, '小号'],
  [13, '标准'],
  [14, '大号'],
  [15, '15 px'],
  [16, '超大号'],
] as const;

export function Appearance({
  prefs,
  change: save,
  disabled: saving,
}: {
  prefs: DesktopPreferences;
  change: (patch: Partial<DesktopPreferences>) => void;
  disabled: boolean;
}) {
  const preview = useAppearancePreview();
  const disabled = saving || preview.busy;
  function change(patch: Partial<DesktopPreferences>) {
    // Explicit changes in the advanced controls supersede a temporary theme.
    if (patch.theme || patch.lightPalette || patch.darkPalette) {
      preview.tryTheme();
      save({theme: prefs.theme, ...patch});
    } else save(patch);
  }
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  const dark = prefs.theme === 'dark' || (prefs.theme === 'system' && systemDark);
  const [notice, setNotice] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const width =
    prefs.widthPosition || (prefs.chatWidth === 'full' ? 100 : prefs.chatWidth === 'wide' ? 50 : 0);
  const [editDark, setEditDark] = useState<boolean>();
  const colorSection = useRef<HTMLDivElement>(null);
  const night = editDark ?? dark;
  const current = customColors(prefs, night);
  const fallback = customDefaults(prefs, night);
  const colors: { key: ColorKey; name: string }[] = [
    { key: 'accentColor', name: '强调色' },
    { key: 'foregroundColor', name: '前景色' },
    { key: 'backgroundColor', name: '背景色' },
  ];
  return (
    <div className="appearance-settings">
      <FeaturedThemes prefs={prefs} dark={dark} disabled={disabled} />
      <div className="palette-heading appearance-reading-heading">
        <strong>文字与行距</strong>
        <button type="button" disabled={disabled} onClick={() => change({
          messageSize: desktopDefaults.messageSize, messageLeading: desktopDefaults.messageLeading,
        })}>恢复默认</button>
      </div>
      <div className="appearance-rows appearance-reading">
        <label className="appearance-row" data-pref-anchor="正文字号">
          正文字号
          <select aria-label="正文字号" value={prefs.messageSize} disabled={disabled}
            onChange={event => change({messageSize: Number(event.target.value) as DesktopPreferences['messageSize']})}>
            {messageSizes.toSorted((a,b) => a-b).map(size => <option key={size} value={size}>{size} px</option>)}
          </select>
        </label>
        <label className="appearance-row" data-pref-anchor="行高">
          行高
          <select aria-label="行高" value={prefs.messageLeading} disabled={disabled}
            onChange={event => change({messageLeading: Number(event.target.value) as DesktopPreferences['messageLeading']})}>
            {messageLeadings.toSorted((a,b) => a-b).map(height => <option key={height} value={height}>{height.toFixed(1)} 倍</option>)}
          </select>
        </label>
        <div className="appearance-reading-sample" aria-label="正文排版预览"
          style={{fontSize: prefs.messageSize, lineHeight: prefs.messageLeading}}>
          <strong>阅读预览</strong>
          <p>调整文字大小和行距，看看哪种排版更适合你。对话里的消息会使用同样的设置。</p>
        </div>
      </div>
      <details className="appearance-group" open={preview.wallpaper !== undefined || undefined}>
        <summary>高级设置</summary>
        <Wallpaper disabled={disabled} />
      </details>
      <details className="appearance-group">
        <summary>更多配色与字体</summary>
        <PaletteSettings prefs={prefs} change={change} dark={dark} disabled={disabled}
          customize={value => {
            setEditDark(value);
            colorSection.current?.scrollIntoView({ block: 'start' });
          }} />
        <div className="appearance-heading appearance-row-heading">页面偏好</div>
        <div className="appearance-rows">
          <div className="appearance-row appearance-font-row" data-pref-anchor="UI 字体">
            <span className="appearance-copy">
              <span>UI 字体</span>
              <small>调整界面文字的字体和字号</small>
            </span>
            <span className="appearance-font-controls">
              <select
                aria-label="UI 字体"
                value={prefs.bodyFont}
                disabled={disabled}
                onChange={(e) => change({ bodyFont: e.target.value as DesktopPreferences['bodyFont'] })}
              >
                <option value="system">跟随主题</option>
                <option value="native">系统默认</option>
                <option value="avenir">Avenir</option>
                <option value="charter">Charter</option>
                <option value="serif">衬线字体</option>
                <option value="sans">无衬线字体</option>
              </select>
              <span data-pref-anchor="UI 字号">
                <select
                  aria-label="UI 字号"
                  onKeyDown={(e) => {
                    if (e.key === 'Home' || e.key === 'End') {
                      e.preventDefault();
                      change({ fontSize: e.key === 'Home' ? 13 : 16 });
                    }
                  }}
                  value={prefs.fontSize}
                  disabled={disabled}
                  onChange={(e) =>
                    change({ fontSize: Number(e.target.value) as DesktopPreferences['fontSize'] })
                  }
                >
                  {uiSizes.map(([n, label]) => (
                    <option key={n} value={n}>
                      {label}
                    </option>
                  ))}
                </select>
              </span>
            </span>
          </div>
          <label className="appearance-row" data-pref-anchor="UI 字重">
            <span className="appearance-copy">
              <span>UI 字重</span>
              <small>调整界面文字的基础字重</small>
            </span>
            <select
              aria-label="UI 字重"
              value={prefs.uiWeight}
              disabled={disabled}
              onChange={(e) =>
                change({ uiWeight: Number(e.target.value) as DesktopPreferences['uiWeight'] })
              }
            >
              <option value={400}>常规 400</option>
              <option value={500}>中等 500</option>
              <option value={600}>半粗 600</option>
              <option value={700}>粗体 700</option>
            </select>
          </label>
          <div className="appearance-row appearance-font-row" data-pref-anchor="代码字体">
            <span className="appearance-copy">
              <span>代码字体</span>
              <small>调整代码内容的字体和字号</small>
              {prefs.codeFont === 'jetbrains' && (
                <small className="appearance-font-fallback">
                  JetBrains Mono 未安装时自动回退到 Menlo，无需联网安装。
                </small>
              )}
            </span>
            <span className="appearance-font-controls">
              <select
                aria-label="代码字体"
                value={prefs.codeFont}
                disabled={disabled}
                onChange={(e) => change({ codeFont: e.target.value as DesktopPreferences['codeFont'] })}
              >
                <option value="system">跟随主题</option>
                <option value="native">系统等宽</option>
                <option value="jetbrains">JetBrains Mono</option>
                <option value="menlo">Menlo</option>
                <option value="mono">Monaco</option>
                <option value="courier">Courier New</option>
              </select>
              <span data-pref-anchor="代码字号">
                <select
                  aria-label="代码字号"
                  onKeyDown={(e) => {
                    if (e.key === 'Home' || e.key === 'End') {
                      e.preventDefault();
                      change({ codeSize: e.key === 'Home' ? 12 : 16 });
                    }
                  }}
                  value={prefs.codeSize}
                  disabled={disabled}
                  onChange={(e) =>
                    change({ codeSize: Number(e.target.value) as DesktopPreferences['codeSize'] })
                  }
                >
                  {codeSizes.map(([n, label]) => (
                    <option key={n} value={n}>
                      {label}
                    </option>
                  ))}
                </select>
              </span>
            </span>
          </div>
          <label className="appearance-row" data-pref-anchor="代码字重">
            <span className="appearance-copy">
              <span>代码字重</span>
              <small>调整代码与差异内容的字重</small>
            </span>
            <select
              aria-label="代码字重"
              value={prefs.codeWeight}
              disabled={disabled}
              onChange={(e) =>
                change({ codeWeight: Number(e.target.value) as DesktopPreferences['codeWeight'] })
              }
            >
              <option value={400}>常规 400</option>
              <option value={500}>中等 500</option>
              <option value={600}>半粗 600</option>
              <option value={700}>粗体 700</option>
            </select>
          </label>
          <div className="appearance-type-preview" aria-label="UI 与代码字体预览">
            <span className="appearance-ui-sample">
              <span className="appearance-sample-label">UI</span>
              界面文字 Aa 123
            </span>
            <span className="appearance-code-sample">
              <span className="appearance-sample-label">代码</span>
              const font = "mono";
            </span>
          </div>
          <label className="appearance-row" data-pref-anchor="对话宽度">
            <span className="appearance-copy">
              <span>对话宽度</span>
              <small>控制聊天内容与输入框的列宽</small>
            </span>
            <span className="appearance-slider">
              <Slider
                name="对话宽度"
                value={width}
                disabled={disabled}
                update={(value) =>
                  change({
                    widthPosition: value,
                    chatWidth: value === 0 ? 'standard' : value === 100 ? 'full' : 'wide',
                  })
                }
              />
              <span>{width === 0 ? '标准' : width === 100 ? '100% 平铺' : `${width}%`}</span>
            </span>
          </label>
        </div>
        <div ref={colorSection} className="appearance-heading appearance-row-heading palette-heading">
          <div className="appearance-copy">
            <span>自定义配色</span>
            <small>编辑{night ? '夜间' : '日间'}色值 · 当前窗口{dark ? '夜间' : '日间'}。编辑后启用对应时段的自定义配色。</small>
          </div>
          <div className="palette-segments" role="group" aria-label="编辑自定义配色">
            {[false, true].map(d => <button type="button" key={String(d)} aria-pressed={night === d}
              onClick={() => setEditDark(d)} disabled={disabled}>{d ? '夜间' : '日间'}</button>)}
          </div>
        </div>
        {readableInk(current, night) !== current.foregroundColor && (
          <p className="appearance-warning" role="status">
            前景色与背景色过于接近，已临时调整文字颜色。更改配色后会自动恢复。
          </p>
        )}
        <div className="custom-colors-and-preview">
          <div className="appearance-rows">
            {colors.map(({ key, name }) => (
              <ColorRow
                key={key}
                name={name}
                value={current[key]}
                resetValue={fallback[key]}
                disabled={disabled}
                update={(value) => change(editColors(prefs, night, key, value))}
              />
            ))}
            <label className="appearance-row" data-pref-anchor="页面对比度">
              <span>页面对比度</span>
              <span className="appearance-slider">
                <Slider
                  name="页面对比度"
                  value={prefs.contrast}
                  disabled={disabled}
                  update={(value) => change({ contrast: value })}
                />
                <span>{prefs.contrast}</span>
              </span>
            </label>
          </div>
          <ConversationSample palette={paletteFor(prefs, night, 'custom')} period={night ? '夜间' : '日间'} />
        </div>
        <div className="appearance-actions" data-pref-anchor="主题导入">
          <input
            type="file"
            ref={file}
            accept=".json,application/json"
            hidden
            onChange={async (e) => {
              const selected = e.target.files?.[0];
              e.target.value = '';
              if (!selected) return;
              try {
                if (selected.size > 16384) throw Error('文件过大');
                change(importAppearance(await selected.text()));
                setNotice('');
              } catch {
                setNotice('无法导入主题，请检查 JSON 格式。');
              }
            }}
          />
          <button type="button" disabled={disabled} onClick={() => file.current?.click()}>
            导入主题
          </button>
          <button
            type="button"
            data-pref-anchor="主题复制"
            disabled={disabled}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(exportAppearance(prefs));
                setNotice('已复制主题');
              } catch {
                setNotice('复制主题失败，请重试。');
              }
            }}
          >
            复制主题
          </button>
          <button
            type="button"
            data-pref-anchor="恢复默认外观"
            disabled={disabled}
            onClick={() => {
              change(appearanceValues(desktopDefaults));
              setNotice('');
            }}
          >
            恢复默认外观
          </button>
          <span role="status">{notice}</span>
        </div>
      </details>
    </div>
  );
}
