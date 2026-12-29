// Only call on the verified, complete projection emitted by documentBody.
// If page boundaries are ambiguous, keep the original text without page links.
export function pdfProjection(text: string) {
  if (text.length > 200_000 || !text.startsWith('--- 第 1 页 ---\n')) return;
  const markers = Array.from(text.matchAll(/^--- 第 (\d+) 页 ---\n/gmu));
  if (!markers.length || markers.length > 512 ||
      markers.some((marker, i) => marker[1] !== String(i + 1) ||
        (i && text.slice(marker.index - 2, marker.index) !== '\n\n'))) return;
  return markers.map((marker, i) =>
    text.slice(marker.index + marker[0].length, markers[i+1]?.index).trimEnd());
}
