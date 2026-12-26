/** A message attachment, never markup for the desktop renderer. */
export interface WidgetSpec {
  title: string;
  /** Older cards can carry a static caption. New calculations only live in the view. */
  summary?: string;
  html: string;
}

export const widgetLimit = 64_000;
export const widgetURL = 'friend-widget://local/card';

export function readWidget(value: unknown): WidgetSpec | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { title, summary, html: source } = value as Partial<WidgetSpec>;
  if (typeof source !== 'string' || source.length > widgetLimit) return;
  // The sandbox already owns the document encoding and viewport. A generator
  // may emit a complete HTML page. Accept only these inert leading declarations,
  // never HTTP refresh, arbitrary attributes, or tags embedded in other content.
  const start = source.match(
    /^\s*(?:<!doctype\s+html\s*>\s*)?(?:<html(?:\s+lang=["'][\w-]+["'])?\s*>\s*)?(?:<head\s*>\s*)?/i,
  )![0];
  const html =
    start +
    source
      .slice(start.length)
      .replace(
        /^(?:<meta\s+(?:charset\s*=\s*(?:"utf-8"|'utf-8'|utf-8)|name\s*=\s*(?:"viewport"|'viewport')\s+content\s*=\s*(?:"[\w ,=.\-]{1,200}"|'[\w ,=.\-]{1,200}'))\s*\/?>\s*){1,2}/i,
        '',
      );
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 100 ||
    (summary !== undefined && (typeof summary !== 'string' || summary.length > 500)) ||
    !html.trim() ||
    !/<[a-z][^>]*>/i.test(html) ||
    html.includes('\0') ||
    /<\s*(?:iframe|frame|object|embed|link|meta|base|portal|webview)\b/i.test(html) ||
    /<script\b[^>]*\bsrc\s*=/i.test(html) ||
    /<input\b[^>]*\btype\s*=\s*["']?(?:file|password)\b/i.test(html)
  )
    return;
  // Catch a common truncated generation before a model reports success.
  for (const tag of ['script', 'style', 'svg']) {
    if (
      html.match(new RegExp('<' + tag + '\\b', 'gi'))?.length !==
      html.match(new RegExp('</' + tag + '\\s*>', 'gi'))?.length
    )
      return;
  }
  return { title: title.trim(), ...(summary?.trim() ? { summary: summary.trim() } : {}), html };
}

export type WidgetSample = { control: string; text: string };

// Offsets refer to the same rejected source. A retry can't silently patch
// another occurrence, overlap a previous edit, or bypass card validation.
export function editRejectedWidget(base: WidgetSpec, title: string, edits: { before: string; after: string }[]) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 6) return;
  const parts: { start: number; end: number; after: string }[] = [];
  for (const edit of edits) {
    if (typeof edit?.before !== 'string' || !edit.before.trim() || typeof edit.after !== 'string' ||
        edit.before === edit.after || edit.before.length > 1800 || edit.after.length > 1800) return;
    const start = base.html.indexOf(edit.before);
    if (start < 0 || base.html.lastIndexOf(edit.before) !== start) return;
    parts.push({ start, end: start + edit.before.length, after: edit.after });
  }
  let html = base.html, edge = html.length;
  for (const part of parts.sort((a, b) => b.start - a.start)) {
    if (part.end > edge) return;
    html = html.slice(0, part.start) + part.after + html.slice(part.end);
    edge = part.start;
  }
  return readWidget({ ...base, title, html });
}

export type WidgetVisual = {
  widths: number[];
  frames: number;
  status: 'checked' | 'limited' | 'layout';
  findings: string[];
};
export type WidgetFrameCheck = {
  width: number;
  issues: string[];
  warnings: string[];
  drawing?: number[];
  shapeChanged?: boolean;
  angle?: { corner: number; shown: number; drawn: number };
  vectors?: { id: string; stroke: string; dx: number; dy: number }[];
  references?: WidgetFrameCheck['vectors'];
  image?: { jpeg: string; marker: string; blank: boolean };
};
export type WidgetProbe = { samples: WidgetSample[]; views: WidgetFrameCheck[] };

function labels(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 240)
    .slice(0, 4)
    .map((x) => x.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').trim())
    .filter(Boolean);
}

// The temporary check frame is untrusted. Strip all but small, typed evidence
// before crossing the renderer / main / worker boundaries.
export function widgetProbe(raw: unknown): WidgetProbe {
  const input = raw as Partial<WidgetProbe> | undefined;
  const views: WidgetFrameCheck[] = [];
  if (Array.isArray(input?.views)) {
    for (const row of input.views.slice(0, 5)) {
      if (!row || !Number.isInteger(row.width) || row.width < 240 || row.width > 900) continue;
      const view: WidgetFrameCheck = {
        width: row.width,
        issues: labels(row.issues),
        warnings: labels(row.warnings),
      };
      if (
        Array.isArray(row.drawing) &&
        row.drawing.length === 8 &&
        row.drawing.every((n) => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 200000)
      )
        view.drawing = row.drawing.slice();
      if (typeof row.shapeChanged === 'boolean') view.shapeChanged = row.shapeChanged;
      const angle = row.angle;
      if (angle && Number.isInteger(angle.corner) && angle.corner >= 0 && angle.corner < 144 &&
          [angle.shown, angle.drawn].every(n => Number.isFinite(n) && n > 0 && n < 90))
        view.angle = { corner: angle.corner, shown: angle.shown, drawn: angle.drawn };
      for (const key of ['vectors', 'references'] as const) {
        const lines = row[key];
        if (!Array.isArray(lines)) continue;
        view[key] = lines.slice(0, 8).flatMap((item) => {
          if (
            !item ||
            ![item.dx, item.dy].every((v) => Number.isInteger(v) && Math.abs(v) < 20000) ||
            Math.hypot(item.dx, item.dy) < 6
          )
            return [];
          const id = typeof item.id === 'string' && /^[\w.-]{1,40}$/.test(item.id) ? item.id : '';
          const stroke =
            typeof item.stroke === 'string' && /^rgba?\([\d,. ]{1,32}\)$/.test(item.stroke)
              ? item.stroke
              : '';
          return [{ id, stroke, dx: item.dx, dy: item.dy }];
        });
      }
      const img = row.image;
      if (
        views.filter((v) => v.image).length < 2 &&
        img &&
        typeof img.marker === 'string' &&
        /^\d{4}$/.test(img.marker) &&
        typeof img.jpeg === 'string' &&
        img.jpeg.length <= 480_000 &&
        /^\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(img.jpeg)
      ) {
        view.image = { marker: img.marker, jpeg: img.jpeg, blank: img.blank === true };
      }
      views.push(view);
    }
  }
  return { samples: widgetSamples(Array.isArray(raw) ? raw : input?.samples), views };
}

export type WidgetReviewResult = {
  visual?: WidgetVisual;
  /** Overall result. A limited visual review may downgrade a successful readout review. */
  status: 'checked' | 'limited';
  /** Older records only stored the overall status and whether a readout verdict was obtained. */
  readoutStatus?: 'checked' | 'limited';
  samples: number;
  attempts: number;
  model: boolean;
  findings: string[];
};

// Never trust a renderer, model or a historical tool entry to shape host data.
export function widgetSamples(raw: unknown): WidgetSample[] {
  if (!Array.isArray(raw) || raw.length > 4) return [];
  const clean = (s: string, limit: number) =>
    s
      .slice(0, limit)
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .trim();
  return raw.flatMap((item) =>
    item && typeof item.control === 'string' && typeof item.text === 'string'
      ? [{ control: clean(item.control, 120), text: clean(item.text, 1300) }]
      : [],
  );
}

export function widgetReviewResult(raw: unknown): WidgetReviewResult | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { status, samples, attempts, model, findings, readoutStatus } = raw as WidgetReviewResult;
  if (
    (status !== 'checked' && status !== 'limited') ||
    !Number.isInteger(samples) ||
    samples < 0 ||
    samples > 4 ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    typeof model !== 'boolean' ||
    (status === 'checked' && (!model || !samples)) ||
    !Array.isArray(findings) ||
    findings.length > 4 ||
    !findings.every((t) => typeof t === 'string' && t.length <= 240)
  )
    return;
  const v = (raw as WidgetReviewResult).visual;
  const visual =
    v &&
    ['checked', 'limited', 'layout'].includes(v.status) &&
    Array.isArray(v.widths) &&
    v.widths.length > 0 &&
    v.widths.length <= 5 &&
    v.widths.every((w) => Number.isInteger(w) && w >= 240 && w <= 900) &&
    Number.isInteger(v.frames) &&
    v.frames >= 0 &&
    v.frames <= 2 &&
    (v.status !== 'checked' || (v.frames === 2 && new Set(v.widths).size === 2)) &&
    (v.status !== 'layout' || v.frames === 0)
      ? { status: v.status, widths: v.widths, frames: v.frames, findings: labels(v.findings) }
      : undefined;
  const readout = model && samples > 0 && (readoutStatus === 'limited' ||
    (readoutStatus === 'checked' && (status === 'checked' || visual?.status === 'limited')))
    ? readoutStatus : undefined;
  return {
    status: visual?.status === 'limited' || readout === 'limited' ? 'limited' : status,
    samples, attempts, model, findings,
    ...(readout && { readoutStatus: readout }),
    ...(visual && { visual }),
  };
}

// The agent and the card must describe the same evidence. A valid visual
// receipt says nothing about the independent review of sampled values.
export function widgetReviewSummary(review: WidgetReviewResult) {
  const run = review.samples ? `试运行 ${review.samples} 组` : '未取得试运行样本';
  const readings = !review.model || !review.samples ? '读数未核实'
    : (review.readoutStatus ?? review.status) === 'checked' ? '读数已核对'
    : '读数待确认';
  const visual = review.visual?.status === 'checked' ? `${review.visual.frames} 张画面抽查通过`
    : review.visual?.status === 'limited' ? '画面待确认'
    : review.visual?.status === 'layout' ? '画面仅检查布局'
    : '无画面复核记录';
  return [run, readings, visual].join(' · ');
}
