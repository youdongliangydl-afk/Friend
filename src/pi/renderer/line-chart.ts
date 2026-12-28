// CSS renders chart labels at 10px. Reserve both the normal and excluded
// states before positioning points, so changing the selection never shifts X.
export const excludedLabel = ' · 未计入';
function labelWidth(text: string) {
  return Array.from(text).reduce((width, c) =>
    width + (c === ' ' ? 4 : c.charCodeAt(0) < 128 ? 8 : 11), 0);
}

export function lineChartFrame(
  available: number,
  ticks: readonly string[],
  labels: readonly { name: string; number: string }[],
) {
  const axisX = Math.max(24, ...ticks.map(tick => labelWidth(tick) + 4));
  const halfLabel = Math.max(46, ...labels.map(label =>
    Math.ceil(Math.max(labelWidth(label.name), labelWidth(label.number + excludedLabel)) / 2)));
  const left = axisX + 6 + halfLabel;
  const right = halfLabel + 8;
  const step = Math.max(108, 2 * halfLabel + 12);
  const width = Math.max(available, 370, labels.length * 108 + 62, left + right + (labels.length - 1) * step);
  const x = (index: number) => left + (width - left - right) *
    (labels.length === 1 ? 0.5 : index / (labels.length - 1));
  return { width, axisX, right, x };
}
