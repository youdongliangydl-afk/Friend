import { type CSSProperties } from 'react';
import type { DesktopPreferences } from '../preferences';
import { useAppearancePreview } from './AppearancePreview';
import { featured, paletteFor, paletteLabels, presets, type PaletteName } from './appearance-palettes';

type Props = {
  prefs: DesktopPreferences;
  dark: boolean;
  disabled: boolean;
  change: (patch: Partial<DesktopPreferences>) => void;
  customize: (dark: boolean) => void;
};

function Preview({ prefs, dark, name }: Pick<Props, 'prefs' | 'dark'> & { name: PaletteName }) {
  const p = paletteFor(prefs, dark, name);
  const samples = {
    '--sample-paper': p.paper, '--sample-rail': p.sidebar, '--sample-bubble': p.bubble,
    '--sample-ink': p.ink, '--sample-action': p.action, '--sample-card': p.card,
    '--sample-edge': p.edge, '--sample-accent': p.accent,
  } as CSSProperties;
  return <span style={samples} className="palette-sample" aria-hidden="true">
    {name === 'custom' ? <span className="palette-swatch"><i/><i/><i/></span> : <>
      <span className="palette-sample-rail"><i/><i/><i/></span>
      <span className="palette-sample-chat"><i/><b/><b/><span/></span>
    </>}
  </span>;
}

export function FeaturedThemes({ prefs, dark, disabled }: Pick<Props, 'prefs' | 'dark' | 'disabled'>) {
  const preview = useAppearancePreview();
  const selected = preview.theme ?? (dark ? prefs.darkPalette : prefs.lightPalette);
  return <section className="featured-themes" aria-label="主题" data-pref-anchor="主题">
    <div className="palette-heading"><strong>主题</strong><small>点击试用，可随时还原</small></div>
    <div className="palette-options">
      {featured.map(name => {
        const label = paletteLabels[name][0];
        return <button className="palette-choice" type="button" key={name} disabled={disabled}
          data-style-choice={name} aria-label={'试用' + label} aria-pressed={selected === name}
          onClick={() => preview.tryTheme(name)}>
          <Preview name={name} prefs={prefs} dark={name === 'night'}/>
          <span className="palette-name">{label}{selected === name && <span aria-hidden="true">✓</span>}</span>
        </button>;
      })}
    </div>
  </section>;
}

export function PaletteSettings({ prefs, dark, change, disabled, customize }: Props) {
  const current = dark ? prefs.darkPalette : prefs.lightPalette;
  const active = (dark ? '夜间 · ' : '日间 · ') + paletteLabels[current][Number(dark)];
  return <div className="palette-settings">
    <div className="palette-mode">
      <div className="appearance-copy">
        <span>明暗模式</span>
        <small aria-live="polite">正在使用{active}</small>
      </div>
      <div className="palette-segments" role="group" aria-label="主题模式" data-pref-anchor="主题模式">
        {([['light','日间','浅色模式'],['dark','夜间','深色模式'],['system','跟随系统','跟随系统']] as const)
          .map(([theme, label, description]) => <button type="button" key={theme} disabled={disabled}
            aria-pressed={prefs.theme === theme} aria-label={description}
            onClick={() => change({theme})}>{label}</button>)}
      </div>
    </div>
    <div className="palette-selector" data-pref-anchor="配色风格">
      <div className="palette-heading">
        <div className="appearance-copy">
          <span>配色风格</span>
          <small>日间和夜间分别保存。跟随系统时自动切换。</small>
        </div>
        <button type="button" disabled={disabled || (prefs.lightPalette === 'air' && prefs.darkPalette === 'night')}
          onClick={() => change({lightPalette: 'air', darkPalette: 'night'})}
          title="恢复轻透蓝与夜航，保留自定义色值和壁纸">恢复推荐配色</button>
      </div>
      {[false, true].map(night => {
        const mode = night ? '夜间' : '日间';
        const key = night ? 'darkPalette' : 'lightPalette';
        return <div className="palette-group" key={key} role="group" aria-label={mode + '配色'}>
          <span className="palette-period">{mode}</span>
          <div className="palette-options">
            {[...featured.filter(name => (name === 'night') === night), ...presets, 'custom' as const].map(name => {
              const label = paletteLabels[name][Number(night)];
              return <button className="palette-choice" type="button" key={name} disabled={disabled}
                aria-label={mode + ' · ' + label} aria-pressed={prefs[key] === name}
                data-style-choice={name} onClick={() => {
                  if (prefs[key] !== name) change({[key]:name});
                  if (name === 'custom') customize(night);
                }}>
                <Preview name={name} prefs={prefs} dark={night}/>
                <span className="palette-name">{label}
                  {prefs[key] === name && <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
                    <path d="m3 8 3 3 7-7" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
                  </svg>}
                </span>
              </button>;
            })}
          </div>
        </div>;
      })}
    </div>
  </div>;
}
