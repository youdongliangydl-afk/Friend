import { useEffect, useRef, useState } from 'react';
import {
  appearanceValues,
  desktopDefaults,
  exportAppearance,
  importAppearance,
  readableInk,
  validAppearanceColor,
  type DesktopPreferences,
} from '../preferences';
import './appearance.css';
import { Wallpaper } from './Wallpaper';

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
  const set = (name: string, value: string) => {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  };
  set('--pi-brand', prefs.accentColor);
  set('--pi-paper', prefs.backgroundColor);
  const dark =
    prefs.theme === 'dark' ||
    (prefs.theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  set('--pi-ink', readableInk(prefs, dark));
  root.dataset.appearanceCustomPalette = String(Boolean(prefs.foregroundColor || prefs.backgroundColor));
  root.dataset.appearanceCustomContrast = String(prefs.contrast !== 50);
  root.style.setProperty('--appearance-contrast', `${30 + prefs.contrast * 0.5}%`);
  root.style.setProperty('--appearance-divider', `${4 + prefs.contrast * 0.25}%`);
  root.dataset.appearanceAccent = prefs.accent;
  root.dataset.appearanceCustomAccent = String(Boolean(prefs.accentColor));
  root.style.setProperty('--appearance-size', `${prefs.fontSize}px`);
  root.style.setProperty('--appearance-message-size', `${prefs.fontSize + 1}px`);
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

const accents = {
  neutral: ['#393939', '#DEDEDE'],
  forest: ['#326E55', '#8ACBA9'],
  blue: ['#3568A7', '#96BDF0'],
  violet: ['#7253A5', '#C2A7ED'],
};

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
  change,
  disabled,
}: {
  prefs: DesktopPreferences;
  change: (patch: Partial<DesktopPreferences>) => void;
  disabled: boolean;
}) {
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
  const colors: { key: ColorKey; name: string; fallback: string }[] = [
    { key: 'accentColor', name: '强调色', fallback: accents[prefs.accent][dark ? 1 : 0] },
    { key: 'foregroundColor', name: '前景色', fallback: dark ? '#F2F2F2' : '#191919' },
    { key: 'backgroundColor', name: '背景色', fallback: dark ? '#202020' : '#FFFFFF' },
  ];
  return (
    <div className="appearance-settings">
      <div className="appearance-heading">主题</div>
      <div className="appearance-theme-row">
        <div className="appearance-copy">
          <span>明暗模式</span>
          <small>控制浅色、深色或跟随系统，适用于所有主题</small>
        </div>
        <div className="appearance-themes" role="group" aria-label="主题模式" data-pref-anchor="主题模式">
          {(
            [
              ['light', '浅色模式'],
              ['dark', '深色模式'],
              ['system', '跟随系统'],
            ] as const
          ).map(([value, label]) => (
            <button
              type="button"
              key={value}
              className="appearance-theme"
              aria-pressed={prefs.theme === value}
              disabled={disabled}
              onClick={() => change({ theme: value })}
            >
              <span className={`appearance-preview appearance-preview-${value}`} aria-hidden="true">
                <span className="appearance-preview-sidebar">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="appearance-preview-main">
                  <i />
                  <i />
                  <i />
                  <b />
                </span>
              </span>
              <span className="appearance-theme-label">
                <span className="appearance-radio" />
                {label}
              </span>
            </button>
          ))}
        </div>
      </div>
      <Wallpaper disabled={disabled} />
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
      <div className="appearance-heading appearance-row-heading">页面配色</div>
      {readableInk(prefs, dark) !== prefs.foregroundColor && (
        <p className="appearance-warning" role="status">
          前景色与背景色过于接近，已临时调整文字颜色。更改配色后会自动恢复。
        </p>
      )}
      <div className="appearance-rows">
        {colors.map(({ key, name, fallback }) => (
          <ColorRow
            key={key}
            name={name}
            value={prefs[key]}
            resetValue={fallback}
            disabled={disabled}
            update={(value) =>
              change(key === 'accentColor' ? { accentColor: value, accent: 'neutral' } : { [key]: value })
            }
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
    </div>
  );
}
