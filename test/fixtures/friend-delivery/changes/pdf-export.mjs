// A small ASCII-only PDF renderer for the supplied synthetic product names.
function quoted(input) {
  return String(input).replace(/[^\x20-\x7e]/g,'?').replace(/[()\\]/g,'\\$&');
}
function text(x,y,value,size=11) {
  return 'BT /F1 '+size+' Tf '+x+' '+y+' Td ('+quoted(value)+') Tj ET\n';
}

export function renderPdf(rows, footer=16) {
  const pages = Math.max(1,Math.ceil(rows.length/2));
  const numFont = 3 + pages*2;
  const kids = Array.from({length:pages},(_,i)=>(3+i*2)+' 0 R').join(' ');
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids ['+kids+'] /Count '+pages+' >>'];
  for (let index=0; index<pages; index++) {
    const items = rows.slice(index*2,index*2+2);
    const amount = items.reduce((total,row)=>total+row.price*row.count,0);
    const header = '0.1 0.2 0.3 rg\n'+text(32,268,'Order report',21) +
      text(360,268,'CNY',11)+'0.2 0.42 0.42 rg 32 244 416 2 re f\n' +
      text(32,220,'Order')+text(100,220,'Product')+text(260,220,'Qty')+text(320,220,'Price')+text(393,220,'Total');
    const body = items.map((row,i)=>{
      const y=190-i*28;
      return text(32,y,row.id)+text(100,y,row.product)+text(260,y,row.count)+
        text(320,y,row.price)+text(393,y,row.count*row.price);
    }).join('');
    const content = header+'0.1 0.2 0.3 rg\n'+body+'0.78 0.83 0.86 rg 32 137 416 1 re f\n' +
      '0.1 0.2 0.3 rg\n'+text(32,112,'Page subtotal',13)+text(393,112,amount,13)+
      text(32,index===1?footer:20,'Page '+(index+1));
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 320] /Contents '+(4+index*2)+
      ' 0 R /Resources << /Font << /F1 '+numFont+' 0 R >> >> >>');
    objects.push('<< /Length '+content.length+' >>\nstream\n'+content+'endstream');
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let result='%PDF-1.4\n';
  const offsets=objects.map((object,i)=>{
    const offset=result.length;
    result+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
    return offset;
  });
  const position=result.length;
  result+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for (const offset of offsets) result+=String(offset).padStart(10,'0')+' 00000 n \n';
  return result+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+position+'\n%%EOF\n';
}
