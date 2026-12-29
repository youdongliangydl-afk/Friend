import { customColors, luminance, readableInk, type DesktopPreferences } from '../preferences';

export type PaletteName = DesktopPreferences['lightPalette' | 'darkPalette'];
export const featured = ['air', 'pine', 'iris', 'night'] as const;
export type FeaturedTheme = (typeof featured)[number];
export function themePatch(name: FeaturedTheme) {
  return name === 'night'
    ? { theme: 'dark', darkPalette: name } as const
    : { theme: 'light', lightPalette: name } as const;
}
export const presets = ['neutral', 'sand', 'jade', 'blue'] as const;
export const paletteLabels: Record<PaletteName, [string, string]> = {
  air: ['轻透蓝', '轻透蓝'],
  pine: ['松间', '松间'],
  iris: ['鸢尾', '鸢尾'],
  night: ['夜航', '夜航'],
  neutral: ['纸白', '石墨'],
  sand: ['燕麦', '暖灰'],
  jade: ['薄荷', '松绿'],
  blue: ['清透蓝', '深海蓝'],
  custom: ['自定义', '自定义'],
};

interface Colors {
  paper: string; sidebar: string; panel: string; card: string; surface: string; fill: string;
  line: string; edge: string; ink: string; secondary: string; muted: string;
  brand: string; accent: string; hover: string; action: string; bubble: string;
}

// Slightly deepen small text and blue button backgrounds to keep a 4.5:1
// contrast at the default setting, including on the tinted selection surface.
const themes: Record<FeaturedTheme, Colors> = {
  air: {
    paper: '#ffffff', sidebar: '#eaf3ff', panel: '#f9fcff', card: '#ffffff', surface: '#f4f8fd', fill: '#edf4fc',
    line: '#dfe8f3', edge: '#cddceb', ink: '#192c46', secondary: '#425873', muted: '#586e8a',
    brand: '#1c61c2', accent: '#eaf3ff', hover: '#dfedff', action: '#2e70ea', bubble: '#eaf3ff',
  },
  pine: {
    paper: '#fcfbf5', sidebar: '#f0f5e9', panel: '#f6f8ed', card: '#fffefa', surface: '#f1f4eb', fill: '#edf1e6',
    line: '#dfe5da', edge: '#cfdac9', ink: '#253c32', secondary: '#456155', muted: '#566d61',
    brand: '#466d50', accent: '#e6efe5', hover: '#d7e8d7', action: '#557f5f', bubble: '#e6efe5',
  },
  iris: {
    paper: '#fdfdff', sidebar: '#f0f1ff', panel: '#f8faff', card: '#ffffff', surface: '#f2f3fc', fill: '#ebeefa',
    line: '#e3e5fa', edge: '#d4d7ef', ink: '#272c52', secondary: '#4c537c', muted: '#60678a',
    brand: '#525abd', accent: '#edefff', hover: '#e1e3ff', action: '#6668de', bubble: '#edefff',
  },
  night: {
    paper: '#101d30', sidebar: '#0b192e', panel: '#132640', card: '#182941', surface: '#1d314c', fill: '#233955',
    line: '#2d425d', edge: '#405a78', ink: '#e4edf8', secondary: '#becfe1', muted: '#93a8c4',
    brand: '#f5cd8c', accent: '#203854', hover: '#284162', action: '#f3c47c', bubble: '#203854',
  },
};

const styles: Record<(typeof presets)[number], [Colors, Colors]> = {
  neutral: [{
    paper: '#ffffff', sidebar: '#f6f6f6', panel: '#fafafa', card: '#ffffff', surface: '#f4f4f4', fill: '#eeeeee',
    line: '#e4e4e4', edge: '#d2d2d2', ink: '#202020', secondary: '#515151', muted: '#666666',
    brand: '#323232', accent: '#e9e9e9', hover: '#dedede', action: '#252525', bubble: '#ececec',
  }, {
    paper: '#1d1d1d', sidebar: '#161616', panel: '#191919', card: '#282828', surface: '#272727', fill: '#303030',
    line: '#383838', edge: '#484848', ink: '#f1f1f1', secondary: '#cccccc', muted: '#b2b2b2',
    brand: '#ececec', accent: '#343434', hover: '#404040', action: '#eeeeee', bubble: '#373737',
  }],
  sand: [{
    paper: '#fcf8f0', sidebar: '#f2ece2', panel: '#f8f2e8', card: '#fffdf8', surface: '#f4ede2', fill: '#eee6d9',
    line: '#e5dccd', edge: '#d7c7b1', ink: '#342b23', secondary: '#605145', muted: '#705e4c',
    brand: '#80451f', accent: '#f0dfc8', hover: '#e7d2b6', action: '#83491f', bubble: '#f0dfc8',
  }, {
    paper: '#231f1c', sidebar: '#1c1916', panel: '#201c19', card: '#302b26', surface: '#302a25', fill: '#39312c',
    line: '#403831', edge: '#574a40', ink: '#f4ece2', secondary: '#dacbbb', muted: '#c9b7a7',
    brand: '#f3c494', accent: '#463629', hover: '#554132', action: '#f1c392', bubble: '#49392d',
  }],
  jade: [{
    paper: '#f9fcfa', sidebar: '#eaf3ee', panel: '#f1f7f3', card: '#ffffff', surface: '#eaf4ef', fill: '#e0eee7',
    line: '#d5e6dd', edge: '#bcd6ca', ink: '#1b332d', secondary: '#385e52', muted: '#4a665c',
    brand: '#006453', accent: '#d1eae0', hover: '#bce1d4', action: '#006754', bubble: '#cfebe0',
  }, {
    paper: '#15211e', sidebar: '#0f1b18', panel: '#121e1b', card: '#20312c', surface: '#1f302b', fill: '#243b34',
    line: '#2b433b', edge: '#3d6056', ink: '#e6f4ee', secondary: '#bcdbce', muted: '#a2c4b6',
    brand: '#8edabe', accent: '#25483e', hover: '#2d564b', action: '#92dcc1', bubble: '#25473d',
  }],
  // Keep the earlier blue shell for people who choose it or import its theme.
  blue: [{
    paper: '#ffffff', sidebar: '#f8fafd', panel: '#f9fbff', card: '#ffffff', surface: '#f1f5fa', fill: '#ebf0f7',
    line: '#e3eaf3', edge: '#c9dafa', ink: '#1c293e', secondary: '#516581', muted: '#526780',
    brand: '#235ed0', accent: '#edf4ff', hover: '#deebff', action: '#2f6dea', bubble: '#2f6dea',
  }, {
    paper: '#101925', sidebar: '#131f2d', panel: '#121e2d', card: '#1a2839', surface: '#1d2c40', fill: '#23344a',
    line: '#28394f', edge: '#355378', ink: '#e2ebf8', secondary: '#b2c5df', muted: '#9fb5d1',
    brand: '#9cc4ff', accent: '#1c3453', hover: '#294869', action: '#275bb2', bubble: '#275bb2',
  }],
};

const accents = {
  neutral: ['#393939', '#dedede'],
  forest: ['#326e55', '#8acba9'],
  blue: ['#3568a7', '#96bdf0'],
  violet: ['#7253a5', '#c2a7ed'],
};
export function contrast(a: string, b: string) {
  const l = luminance(a), r = luminance(b);
  return (Math.max(l, r) + .05) / (Math.min(l, r) + .05);
}

function blend(a: string, b: string, weight: number) {
  return '#' + [1,3,5].map(i => Math.round(parseInt(a.slice(i, i+2), 16) * (1-weight) +
    parseInt(b.slice(i, i+2), 16) * weight).toString(16).padStart(2, '0')).join('');
}

function on(fill: string) {
  return contrast(fill, '#ffffff') > contrast(fill, '#111111') ? '#ffffff' : '#111111';
}

export function customDefaults(prefs: DesktopPreferences, dark: boolean) {
  return { accentColor: accents[customColors(prefs, dark).accent][dark ? 1 : 0],
    backgroundColor: dark ? '#202020' : '#ffffff', foregroundColor: dark ? '#f2f2f2' : '#191919' };
}

function fromCustom(prefs: DesktopPreferences, dark: boolean): Colors {
  const colors = customColors(prefs, dark);
  const defaults = customDefaults(prefs, dark);
  const paper = colors.backgroundColor || defaults.backgroundColor;
  const ink = readableInk(colors, dark) || defaults.foregroundColor;
  const action = colors.accentColor || defaults.accentColor;
  const tint = (n: number) => blend(paper, ink, n);
  return { paper, ink, sidebar: tint(.035), panel: tint(.025), surface: tint(.06), card: tint(.015),
    fill: tint(.09), line: tint(.14), edge: tint(.22), secondary: tint(.8), muted: tint(.68),
    brand: contrast(action, paper) < 3 ? ink : action, action,
    accent: blend(paper, action, .11), hover: blend(paper, action, .18), bubble: blend(paper, action, .12) };
}

function isFeatured(name: PaletteName): name is FeaturedTheme {
  return Object.hasOwn(themes, name);
}

export function paletteFor(prefs: DesktopPreferences, dark: boolean, name: PaletteName = dark ? prefs.darkPalette : prefs.lightPalette) {
  const modern = isFeatured(name);
  const colors = name === 'custom' ? fromCustom(prefs, dark) : modern
    ? themes[name] : styles[name][dark ? 1 : 0];
  const night = luminance(colors.paper) < .18;
  const { ink, paper } = colors;
  const adjusted = prefs.contrast !== 50;
  return {
    ...colors,
    // Scale only secondary contrast. Keep primary text and action contrast stable.
    line: adjusted ? blend(paper, ink, .04 + prefs.contrast * .0025) : colors.line,
    muted: adjusted ? blend(paper, ink, .46 + prefs.contrast * .0048) : colors.muted,
    onAction: name === 'night' ? '#142236' : on(colors.action), onBubble: name === 'blue' ? '#ffffff' : ink,
    warning: night ? '#ffd08b' : '#864b07', amber: night ? '#3c3020' : '#fff2d7',
    danger: modern ? (night ? '#ffa397' : '#c34f45') : night ? '#ff999c' : '#a72b36',
    success: modern ? (night ? '#64d8bc' : '#208365') : night ? '#88d9b0' : '#106246',
    info: night ? '#a9c7ff' : '#285397',
  };
}
export type Palette = ReturnType<typeof paletteFor>;
