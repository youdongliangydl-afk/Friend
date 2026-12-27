// ASCII on purpose: the test worker saves a real PDF through the text write tool.
// Every table cell and the chart come from the same synthetic seven-day ledger.
const orders = [140, 156, 172, 176, 184, 208, 224];
const refunds = [8, 12, 10, 14, 9, 12, 15];
const rows = orders.map((count, i) => [`12 月 ${14 + i} 日`, count, refunds[i], count - refunds[i]]);
const totals = ['合计', ...[1, 2, 3].map(k => rows.reduce((n, row) => n + row[k], 0))];
export const ledger = [['日期', '订单', '全额退款', '净成交'], ...rows, totals].map(r => r.join(',') + '\n').join('');

function page(n, amended) {
  const ink = '0.09 0.15 0.24', muted = '0.30 0.36 0.45', blue = '0.12 0.32 0.79';
  const tint = '0.945 0.965 0.99';
  const ops = [];
  const text = (x, y, value, size = 11, color = ink, bold = false) =>
    ops.push(`BT ${color} rg /${bold ? 'B' : 'R'} ${size} Tf ${x} ${405 - y} Td (${value}) Tj ET`);
  const rect = (x, y, w, h, c) => ops.push(`${c} rg ${x} ${405 - y - h} ${w} ${h} re f`);
  text(34, 37, 'FIELD NOTES    /    WEEK ONE', 11, blue, true);
  text(617, 37, '0' + n + '   /   03', 11, muted);
  const heading = n === 2 ? 'Orders and refunds' : n === 3 ? 'Next steps' :
    amended ? 'Check the base dimensions first' : 'Week one in review';
  text(34, 85, heading, 26, ink, true);
  if (n === 2) {
    rect(34, 109, 652, 45, tint);
    ['ORDERS', 'FULL REFUNDS', 'NET ORDERS'].forEach((label, i) => {
      text(50 + i * 215, 136, label, 10, muted, true);
      text(150 + i * 215, 139, totals[i + 1], 19, i === 2 ? blue : ink, true);
    });
    rows.forEach((row, i) => {
      const y = 172 + i * 25;
      text(34, y + 11, 'Dec ' + (14 + i), 11, muted);
      const w = row[3] * 2.45;
      rect(100, y, w, 12, blue);
      rect(100 + w, y, row[2] * 2.45, 12, '0.71 0.81 0.99');
      text(649, y + 11, row[3], 11, ink, true);
    });
  } else {
    const facts = n === 1 ? [
      amended ? 'Recommendation   /   Measure the base before changing the design.' : 'Overview   /   Check the order ledger against the feedback.',
      'Evidence   /   ' + totals[3] + ' net orders after ' + totals[2] + ' full refunds.',
      'Open question   /   Confirm the missing dimensions with stores.',
    ] : ['Check product measurements.', 'Match refund dates to the ledger.', 'Review outstanding feedback.'];
    facts.forEach((line, i) => {
      rect(34, 115 + i * 76, 652, 60, tint);
      text(52, 152 + i * 76, '0' + (i + 1), 14, blue, true);
      text(96, 152 + i * 76, line, 14, ink, i === 0);
    });
  }
  rect(34, 359, 652, 1, tint);
  text(34, 380, 'SYNTHETIC DATA     /     DEC 14 - 20', 9, muted);
  return ops.join('\n') + '\n';
}

export function brief(amended = false) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>'];
  for (let n = 1; n <= 3; n++) {
    const stream = page(n, amended);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 720 405] /Resources << /Font << /R 9 0 R /B 10 0 R >> >> /Contents ${2 * n + 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
  }
  for (const face of ['Helvetica', 'Helvetica-Bold']) objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /' + face + ' >>');
  let data = '%PDF-1.4\n', table = '0000000000 65535 f \n';
  objects.forEach((body, i) => {
    table += String(data.length).padStart(10, '0') + ' 00000 n \n';
    data += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  return data + `xref\n0 ${objects.length + 1}\n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${data.length}\n%%EOF\n`;
}
