import { strToU8, zipSync } from 'fflate';

export function reportExcel() {
  const relationship = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
    'xl/workbook.xml': strToU8(
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${relationship}"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>124</v></c></row></sheetData></worksheet>',
    ),
  });
}

// Two printable ASCII pages. Same-length footer coordinates allow a precise real edit on revision 3.
export function pdf(y) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>'];
  for (const page of [1,2]) {
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 320] /Contents ' + (page * 2 + 2) +
      ' 0 R /Resources << /Font << /F1 7 0 R >> >> >>');
    const content = 'BT /F1 15 Tf 32 250 Td (Report ' + page + ') Tj ET\nBT /F1 11 Tf 32 ' +
      (page === 2 ? y : 21) + ' Td (Page ' + page + ') Tj ET';
    objects.push('<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream');
  }
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let data = '%PDF-1.4\n';
  const offsets = objects.map((object,i) => {
    const offset = data.length;
    data += (i+1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = data.length;
  data += 'xref\n0 8\n0000000000 65535 f \n';
  for (const offset of offsets) data += String(offset).padStart(10,'0') + ' 00000 n \n';
  return data + 'trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
}
