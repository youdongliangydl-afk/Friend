import type { SourceRow } from '../delivery-source';

// Pin only an unambiguous, explicit overall total on this sheet. Preserve
// source values and row numbers. A page subtotal is not a document total.
export function voiceTableTotal(rows: SourceRow[], sheet?:string) {
  const matches = rows.filter(row => {
    if (row.sheet !== sheet) return false;
    const label = row.cells.findIndex(cell => !!cell.trim());
    return label >= 0 && /^(?:合计|总计|总合计|总和|grand total|total)$/iu.test(row.cells[label].trim()) &&
      row.cells.slice(label+1).some(cell=>/\d/u.test(cell));
  });
  return matches.length===1 ? matches[0] : undefined;
}

export function voiceTableHeader(rows:SourceRow[], sheet?:string) {
  const head = rows.find(row=>row.sheet===sheet);
  if (!head || head.fields || head.cells.length<2 || new Set(head.cells).size!==head.cells.length) return;
  // Only promote a plain, unique heading row. Keep identifiers, dates and
  // provisional values at their original coordinates in the scrollable body.
  if (head.cells.every(s=>s.trim() && !/\d|[\r\n]/.test(s) && s.length<36))
    return head;
}
