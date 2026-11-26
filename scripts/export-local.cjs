'use strict';

const { renderDocx } = require('./export-local-docx.cjs');
const { renderPdf } = require('./export-local-pdf.cjs');

function decodeLogo(base64) {
  if (base64 == null || base64 === '') return null;
  if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('El logo de exportación debe ser un PNG institucional en base64.');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 33 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(16) !== 2322 || bytes.readUInt32BE(20) !== 246) {
    throw new Error('El logo de exportación debe ser el PNG institucional de 2322 × 246.');
  }
  return bytes;
}

async function renderDocument(model, format, options = {}) {
  if (format !== 'docx' && format !== 'pdf') throw new Error('Formato no admitido: use docx o pdf.');
  const logo = decodeLogo(options.logoBase64);
  const mimeType = format === 'docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'application/pdf';
  const bytes = format === 'docx' ? renderDocx(model, logo) : await renderPdf(model, logo);
  return { mimeType, extension: format, bytes };
}

module.exports = { renderDocument };
