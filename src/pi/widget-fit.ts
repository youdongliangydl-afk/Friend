import { readWidget, type WidgetProbe, type WidgetSpec } from './widget';

// Only the numeric coordinates of a single, literal viewBox can change.
// The untrusted probe never supplies markup or a replacement script.
export function fitWidget(widget: WidgetSpec, probe: WidgetProbe): WidgetSpec | undefined {
  const { html } = widget;
  const roots = [...html.matchAll(/<svg(?=[\s>])[^<>]*>/gi)];
  if (roots.length !== 1 || !probe.views.some((v) => v.issues.length || v.warnings.length)) return;
  const root = roots[0];
  if (/\bslice\b|<script\b/i.test(root[0]) || /<script\b/i.test(html.slice(0, root.index))) return;
  const match = /(\sviewBox\s*=\s*)(["'])([-+eE.,\s\d]+)\2/i.exec(root[0]);
  if (!match) return;
  const original = match[3]
    .trim()
    .split(/[,\s]+/)
    .map(Number);
  if (original.length !== 4 || original.some((n) => !Number.isFinite(n) || Math.abs(n) > 100000)) return;
  const [x, y, w, h] = original;
  if (w < 10 || h < 10) return;
  let left = x,
    top = y,
    right = x + w,
    bottom = y + h;
  for (const { drawing } of probe.views) {
    if (!drawing || drawing.length !== 8 || !original.every((v, i) => Math.abs(v - drawing[i]) < 0.01)) return;
    const [a, b, width, height] = drawing.slice(4);
    if (width <= 0 || height <= 0) return;
    left = Math.min(left, a);
    top = Math.min(top, b);
    right = Math.max(right, a + width);
    bottom = Math.max(bottom, b + height);
  }
  const ratio = Math.max((right - left) / w, (bottom - top) / h);
  if (!Number.isFinite(ratio) || ratio <= 1.005 || ratio > 1.6) return;
  const scale = ratio * 1.08;
  const box = [(left + right - scale * w) / 2, (top + bottom - scale * h) / 2, scale * w, scale * h]
    .map((v) => Number(v.toFixed(3)))
    .join(' ');
  const at = root.index! + match.index + match[1].length + 1;
  return readWidget({ ...widget, html: html.slice(0, at) + box + html.slice(at + match[3].length) });
}
