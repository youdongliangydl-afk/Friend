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
