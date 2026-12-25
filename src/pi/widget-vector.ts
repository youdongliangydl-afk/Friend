/**
 * Static SVG export for Friend widgets.
 * Serializes an untrusted JSON node tree from the isolated frame into a
 * standalone SVG document. It never passes through source markup: element
 * names, attribute names and values are all rebuilt from local whitelists,
 * and only local #id references are allowed.
 */

const MAX_DEPTH = 64;
const MAX_NODES = 10_000;
const MAX_CHARS = 2 * 1024 * 1024;
const MAX_ATTRS = 128;
const MAX_ATTR_VALUE = 256 * 1024;

function canonical(names: string[]) {
  return new Map(names.map((name) => [name.toLowerCase(), name]));
}

const TAGS = canonical(
  `svg g defs symbol use title desc text tspan textPath path rect circle ellipse line polyline
  polygon linearGradient radialGradient stop marker clipPath mask pattern`.split(/\s+/),
);

const ALLOW_TEXT = new Set(['text', 'tspan', 'textPath', 'title', 'desc']);
const VISIBLE_TEXT = new Set(['text', 'tspan', 'textPath']);
const NON_RENDER = new Set([
  'title',
  'desc',
  'defs',
  'clipPath',
  'mask',
  'marker',
  'pattern',
  'symbol',
  'linearGradient',
  'radialGradient',
  'stop',
]);

const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const LENGTH = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?(?:%|px|em|ex|rem|pt|pc|cm|mm|in)?$/i;
const ID = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const LOCAL_REF = /^#[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const URL_REF = /^url\(\s*#[A-Za-z_][A-Za-z0-9_.:-]{0,127}\s*\)$/;
const TOKEN = /^[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z][A-Za-z0-9-]*)*$/;
const TRANSFORM = /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\s*\([\d\s.,eE+-]+\)\s*)+$/;
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNC_COLOR = /^(?:rgb|rgba|hsl|hsla)\([0-9\s.,%+-]+\)$/i;
const NAMED_COLOR = /^[A-Za-z]{1,40}$/;
const FONT_FAMILY = /^[A-Za-z0-9 _.,'"\-\u00c0-\uffff]{1,200}$/;
const BAD_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/;

const LENGTH_ATTRS = new Set(
  `x y x1 y1 x2 y2 cx cy r rx ry width height dx dy fx fy fr offset markerWidth markerHeight
  refX refY font-size stroke-width stroke-dashoffset textLength startOffset`.split(/\s+/),
);
const NUMBER_ATTRS = new Set(
  `pathLength stroke-miterlimit opacity fill-opacity stroke-opacity stop-opacity`.split(/\s+/),
);
const TOKEN_ATTRS = new Set(
  `fill-rule clip-rule stroke-linecap stroke-linejoin paint-order visibility display overflow
  color-interpolation shape-rendering text-rendering vector-effect gradientUnits spreadMethod
  clipPathUnits maskUnits maskContentUnits patternUnits patternContentUnits markerUnits
  font-style font-variant font-stretch text-anchor text-decoration dominant-baseline
  alignment-baseline writing-mode lengthAdjust method spacing`.split(/\s+/),
);

const ATTR_CANON = canonical([
  ...LENGTH_ATTRS,
  ...NUMBER_ATTRS,
  ...TOKEN_ATTRS,
  ...`id href d points viewBox preserveAspectRatio rotate transform gradientTransform
  patternTransform fill stroke stroke-dasharray color stop-color clip-path mask marker-start
  marker-mid marker-end orient font-family font-weight letter-spacing word-spacing
  baseline-shift direction`.split(/\s+/),
]);

interface Ctx {
  parts: string[];
  chars: number;
  nodes: number;
  drawable: boolean;
  ids: Set<string>;
  useRefs: Set<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emit(ctx: Ctx, chunk: string): void {
  ctx.chars += Buffer.byteLength(chunk);
  if (ctx.chars > MAX_CHARS) throw new Error('vector exceeds size limit');
  ctx.parts.push(chunk);
}

function escapeText(value: string): string {
  if (BAD_XML.test(value)) throw new Error('invalid vector text');
  return value.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

function isLength(value: string): boolean {
  return LENGTH.test(value);
}

function numberList(value: string, allowUnits: boolean): boolean {
  const tokens = value.split(/[\s,]+/).filter(Boolean);
  const item = allowUnits ? LENGTH : NUMBER;
  return tokens.length > 0 && tokens.length <= 8192 && tokens.every((t) => item.test(t));
}

function pointList(value: string): boolean {
  const tokens = value.split(/[\s,]+/).filter(Boolean);
  return (
    tokens.length >= 2 &&
    tokens.length % 2 === 0 &&
    tokens.length <= 8192 &&
    tokens.every((t) => NUMBER.test(t))
  );
}

function viewBoxValue(value: string): string | undefined {
  const parts = value.trim().split(/[\s,]+/);
  if (parts.length !== 4 || !parts.every((p) => NUMBER.test(p))) return;
  const w = Number(parts[2]);
  const h = Number(parts[3]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
  return parts.join(' ');
}

function transformValue(value: string): string | undefined {
  if (value.length > 2048) return;
  return TRANSFORM.test(value) ? value : undefined;
}

function paintValue(value: string, allowUrl: boolean): string | undefined {
  if (allowUrl && URL_REF.test(value)) return value;
  if (NAMED_COLOR.test(value) || HEX.test(value) || FUNC_COLOR.test(value)) return value;
  return;
}

function cleanAttr(name: string, rawValue: string): string | undefined {
  if (rawValue.length > MAX_ATTR_VALUE) return;
  if (BAD_XML.test(rawValue)) return;
  // Backslashes and comment delimiters are CSS escape tricks, not vector data.
  if (/[\\<>]/.test(rawValue) || rawValue.includes('/*') || rawValue.includes('*/')) return;
  const value = rawValue.trim();
  if (!value) return;
  switch (name) {
    case 'id':
      return ID.test(value) ? value : undefined;
    case 'href':
      return LOCAL_REF.test(value) ? value : undefined;
    case 'd':
      return /^[Mm][MmZzLlHhVvCcSsQqTtAa0-9eE+\-.,\s]*$/.test(value) && /\d/.test(value) ? value : undefined;
    case 'points':
      return pointList(value) ? value : undefined;
    case 'rotate':
      return numberList(value, false) ? value : undefined;
    case 'stroke-dasharray':
      if (value === 'none') return value;
      return numberList(value, true) ? value : undefined;
    case 'transform':
    case 'gradientTransform':
    case 'patternTransform':
      return transformValue(value);
    case 'fill':
    case 'stroke':
      return paintValue(value, true);
    case 'stop-color':
    case 'color':
      return paintValue(value, false);
    case 'clip-path':
    case 'mask':
    case 'marker-start':
    case 'marker-mid':
    case 'marker-end':
      return value === 'none' || URL_REF.test(value) ? value : undefined;
    case 'viewBox':
      return viewBoxValue(value);
    case 'font-family':
      return FONT_FAMILY.test(value) ? value : undefined;
    case 'font-weight':
      return /^(?:normal|bold|bolder|lighter|[1-9]\d{0,2})$/.test(value) ? value : undefined;
    case 'orient':
      return /^(?:auto(?:-start-reverse)?|[-+]?(?:\d+\.?\d*|\.\d+)(?:deg)?)$/.test(value) ? value : undefined;
    case 'letter-spacing':
    case 'word-spacing':
      return value === 'normal' || isLength(value) ? value : undefined;
    case 'baseline-shift':
      return value === 'baseline' || value === 'sub' || value === 'super' || isLength(value)
        ? value
        : undefined;
    case 'direction':
      return value === 'ltr' || value === 'rtl' ? value : undefined;
    case 'preserveAspectRatio':
      return /^[A-Za-z]+(?:\s+[A-Za-z]+)?$/.test(value) ? value : undefined;
  }
  if (LENGTH_ATTRS.has(name)) return isLength(value) ? value : undefined;
  if (NUMBER_ATTRS.has(name)) return NUMBER.test(value) ? value : undefined;
  if (TOKEN_ATTRS.has(name)) return TOKEN.test(value) ? value : undefined;
  return;
}

function serializeAttrs(raw: Record<string, unknown>): {
  html: string;
  values: Map<string, string>;
} {
  const entries = Object.entries(raw);
  if (entries.length > MAX_ATTRS) throw new Error('vector node has too many attributes');
  const values = new Map<string, string>();
  const out: Array<[string, string]> = [];
  for (const [rawName, rawValue] of entries) {
    if (typeof rawValue !== 'string') throw new Error('invalid vector attribute');
    const lower = rawName.toLowerCase();
    const name = lower === 'xlink:href' ? 'href' : ATTR_CANON.get(lower);
    if (!name || values.has(name)) continue;
    const value = cleanAttr(name, rawValue);
    if (value === undefined) continue;
    values.set(name, value);
    out.push([name, value]);
  }
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const html = out.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join('');
  return { html, values };
}

function positive(value: string | undefined): boolean {
  if (value === undefined) return false;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n > 0;
}

function drawableShape(tag: string, values: Map<string, string>): boolean {
  switch (tag) {
    case 'path':
      return values.has('d');
    case 'polyline':
    case 'polygon':
      return values.has('points');
    case 'circle':
      return positive(values.get('r'));
    case 'ellipse':
      return positive(values.get('rx')) && positive(values.get('ry'));
    case 'rect':
      return positive(values.get('width')) && positive(values.get('height'));
    case 'line':
      return ['x1', 'y1', 'x2', 'y2'].some((name) => values.has(name));
    default:
      return false;
  }
}

function renderNode(
  raw: unknown,
  depth: number,
  ctx: Ctx,
  hidden: boolean,
  allowText: boolean,
  visibleText: boolean,
): void {
  if (depth > MAX_DEPTH) throw new Error('vector exceeds depth limit');
  if (typeof raw === 'string') {
    if (!allowText) return;
    if (raw.length > MAX_CHARS) throw Error('vector exceeds size limit');
    const text = escapeText(raw);
    if (visibleText && !hidden && text.trim()) ctx.drawable = true;
    emit(ctx, text);
    return;
  }
  if (!isRecord(raw)) throw new Error('invalid vector node');
  const rawTag = raw.tag;
  if (typeof rawTag !== 'string') throw new Error('invalid vector node');
  ctx.nodes += 1;
  if (ctx.nodes > MAX_NODES) throw new Error('vector exceeds node limit');
  const tag = TAGS.get(rawTag.toLowerCase());
  if (!tag) return;

  const rawAttrs = raw.attrs;
  if (rawAttrs !== undefined && !isRecord(rawAttrs)) throw new Error('invalid vector attributes');
  const rawChildren = raw.children;
  if (rawChildren !== undefined && !Array.isArray(rawChildren)) throw new Error('invalid vector children');
  const children: unknown[] = rawChildren ?? [];
  if (children.length > MAX_NODES) throw new Error('vector exceeds node limit');

  const { html, values } = serializeAttrs(rawAttrs ?? {});
  const id = values.get('id');
  if (id) ctx.ids.add(id);
  const childHidden = hidden || NON_RENDER.has(tag) || values.get('display') === 'none';
  const childAllowText = ALLOW_TEXT.has(tag);
  const childVisibleText = VISIBLE_TEXT.has(tag);

  if (!childHidden) {
    if (tag === 'use') {
      const href = values.get('href');
      if (href) ctx.useRefs.add(href.slice(1));
    } else if (drawableShape(tag, values)) {
      ctx.drawable = true;
    }
  }

  if (children.length === 0) {
    emit(ctx, `<${tag}${html}/>`);
    return;
  }
  emit(ctx, `<${tag}${html}>`);
  for (const child of children)
    renderNode(child, depth + 1, ctx, childHidden, childAllowText, childVisibleText);
  emit(ctx, `</${tag}>`);
}

function rootAttr(attrs: Record<string, unknown>, name: string): unknown {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(attrs)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function dimension(value: unknown): string {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n) || n < 1 || n > 8192) throw new Error('invalid vector size');
  return String(n);
}

/**
 * Turn a raw vector node tree into a static SVG document.
 * Throws on malformed input, resource limits, and drawings with nothing to show.
 */
export function widgetVector(raw: unknown): string {
  if (!isRecord(raw)) throw new Error('invalid vector root');
  if (typeof raw.tag !== 'string' || raw.tag.toLowerCase() !== 'svg')
    throw new Error('vector root must be svg');
  const attrs = raw.attrs;
  if (!isRecord(attrs)) throw new Error('invalid vector attributes');
  const children = raw.children;
  if (!Array.isArray(children)) throw new Error('invalid vector children');
  if (children.length > MAX_NODES) throw new Error('vector exceeds node limit');

  if (Object.keys(attrs).length > MAX_ATTRS) throw Error('invalid vector attributes');
  const width = dimension(rootAttr(attrs, 'width'));
  const height = dimension(rootAttr(attrs, 'height'));
  const rawViewBox = rootAttr(attrs, 'viewBox');
  let viewBox = '';
  if (rawViewBox !== undefined) {
    if (typeof rawViewBox !== 'string') throw new Error('invalid vector viewBox');
    const clean = viewBoxValue(rawViewBox);
    if (!clean) throw new Error('invalid vector viewBox');
    viewBox = ` viewBox="${clean}"`;
  }

  const ctx: Ctx = {
    parts: [],
    chars: 0,
    nodes: 0,
    drawable: false,
    ids: new Set(),
    useRefs: new Set(),
  };
  emit(ctx, `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"${viewBox}>`);
  for (const child of children) renderNode(child, 1, ctx, false, false, false);
  emit(ctx, '</svg>');
  const linked = [...ctx.useRefs].some((id) => ctx.ids.has(id));
  if (!ctx.drawable && !linked) throw new Error('empty vector');
  return ctx.parts.join('');
}
