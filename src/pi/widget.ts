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
  const { title, summary, html } = value as Partial<WidgetSpec>;
  if (
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 100 ||
    (summary !== undefined && (typeof summary !== 'string' || summary.length > 500)) ||
    typeof html !== 'string' ||
    html.length > widgetLimit ||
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
  image?: { jpeg: string; marker: string; blank: boolean };
};
export type WidgetProbe = { samples: WidgetSample[]; views: WidgetFrameCheck[] };

function labels(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 240)
    .slice(0,4).map((x) => x.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').trim()).filter(Boolean);
}

// The temporary check frame is untrusted. Strip all but small, typed evidence
// before crossing the renderer / main / worker boundaries.
export function widgetProbe(raw: unknown): WidgetProbe {
  const input = raw as Partial<WidgetProbe> | undefined;
  const views: WidgetFrameCheck[] = [];
  if (Array.isArray(input?.views)) {
    for (const row of input.views.slice(0, 5)) {
      if (!row || !Number.isInteger(row.width) || row.width < 240 || row.width > 900) continue;
      const view: WidgetFrameCheck = {width:row.width, issues:labels(row.issues),warnings:labels(row.warnings)};
      const img = row.image;
      if (views.filter(v=>v.image).length < 2 && img && typeof img.marker === 'string' &&
          /^\d{4}$/.test(img.marker) && typeof img.jpeg === 'string' && img.jpeg.length <= 480_000 &&
          /^\/9j\/[a-zA-Z0-9+/]+={0,2}$/.test(img.jpeg)) {
        view.image = {marker:img.marker,jpeg:img.jpeg,blank:img.blank === true};
      }
      views.push(view);
    }
  }
  return {samples:widgetSamples(Array.isArray(raw) ? raw : input?.samples), views};
}

export type WidgetReviewResult = {
  visual?: WidgetVisual;
  status: 'checked' | 'limited';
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
  const { status, samples, attempts, model, findings } = raw as WidgetReviewResult;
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
  const visual = v && ['checked','limited','layout'].includes(v.status) &&
    Array.isArray(v.widths) && v.widths.length > 0 && v.widths.length <= 5 &&
    v.widths.every(w=> Number.isInteger(w) && w >= 240 && w <= 900) &&
    Number.isInteger(v.frames) && v.frames >= 0 && v.frames <= 2 &&
    (v.status !== 'checked' || v.frames >= 1) && (v.status !== 'layout' || v.frames === 0)
    ? {status:v.status, widths:v.widths,frames:v.frames,findings:labels(v.findings)} : undefined;
  return { status, samples, attempts, model, findings, ...(visual && {visual}) };
}
