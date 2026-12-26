import { readFileSync, writeFileSync } from 'node:fs';

function csv(rows) {
  const header = ['id','product','count','price','total'];
  const body = rows.map((row) => [row.id,row.product,row.count,row.price,row.count*row.price]);
  return [header,...body].map((columns) => columns.join(',')).join('\n')+'\n';
}

const formats = new Map([['csv',csv]]);

export function report(rows, format) {
  const render = formats.get(format);
  if (!render) throw new Error('Unsupported report format');
  return render(rows);
}

if (import.meta.main) {
  const format = process.argv[2] || 'csv';
  const rows = JSON.parse(readFileSync('orders.json','utf8'));
  const output = report(rows,format);
  writeFileSync('report.'+format,output);
  console.log(rows.length + ' orders exported to report.' + format);
}
