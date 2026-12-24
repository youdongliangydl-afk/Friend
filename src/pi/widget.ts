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
export type WidgetReviewResult = {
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
  return { status, samples, attempts, model, findings };
}
