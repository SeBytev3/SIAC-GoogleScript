'use strict';

// Classic PDF with one printable page, no assets, links or active content.
function evidencePdf(marker) {
  const page = 'BT /F1 16 Tf 54 740 Td (SOLO PILOTO - NO INSTITUCIONAL) Tj\n' +
    `0 -30 Td (${marker}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(page)} >>\nstream\n${page}endstream`,
  ];
  let result = '%PDF-1.4\n';
  const offsets = [];
  for (const [i, body] of objects.entries()) {
    offsets.push(Buffer.byteLength(result));
    result += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = Buffer.byteLength(result);
  result += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) result += `${String(offset).padStart(10, '0')} 00000 n \n`;
  result += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(result);
}

function makeEvidencePair() {
  return {
    original: evidencePdf('EVIDENCIA SINTETICA ORIGINAL'),
    replacement: evidencePdf('EVIDENCIA SINTETICA REEMPLAZO'),
  };
}

module.exports = { makeEvidencePair };
