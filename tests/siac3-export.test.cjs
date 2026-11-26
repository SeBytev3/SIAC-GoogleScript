'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { renderDocument } = require('../scripts/export-local.cjs');
const { buildPrintHtml } = require('../scripts/export-local-pdf.cjs');

const model = {
  title: 'Corte de prueba', program: 'Programa sintético', period: '2026-2',
  status: 'SOLO PILOTO — NO INSTITUCIONAL · Consolidado', notice: 'SOLO PILOTO — NO INSTITUCIONAL',
  editionId: 'edicion-historica', editionState: 'Consolidado',
  sections: [{
    id: 's1', heading: '1. Contexto verificable', depth: 0, content: 'Contenido congelado', incomplete: true,
    tables: [{ title: 'Tabla 1. Título fuente', headers: ['Indicador', 'Columna 2'], rows: [['previo', '']], incomplete: true }],
    references: [{ title: 'Referencia legada', url: 'https://privado.example.test/old' }],
    evidenceReferences: [{ evidenceId: 'ev', versionId: 'v1' }],
  }, {
    id: 's2', heading: '2. Desarrollo', depth: 0, content: 'Texto', incomplete: false,
    tables: [], evidenceReferences: [{ evidenceId: 'ev', versionId: 'v2' }],
  }],
  evidenceIndex: [
    { evidenceId: 'ev', versionId: 'v1', title: 'Acta inicial', sectionIds: ['s1'], storageId: 'boveda-privada', url: 'https://privado.example.test/private', bytes: 'BYTES-PRIVADOS' },
    { evidenceId: 'ev', versionId: 'v2', title: 'Acta corregida', sectionIds: ['s2'] },
  ],
};

function documentXml(bytes) {
  for (let position = 0; bytes.readUInt32LE(position) === 0x04034b50;) {
    const length = bytes.readUInt32LE(position + 18);
    const nameLength = bytes.readUInt16LE(position + 26);
    const nameAt = position + 30;
    const dataAt = nameAt + nameLength + bytes.readUInt16LE(position + 28);
    if (bytes.toString('utf8', nameAt, nameAt + nameLength) === 'word/document.xml') {
      assert.equal(bytes.readUInt16LE(position + 8), 0, 'este renderer guarda los miembros sin compresión');
      return bytes.toString('utf8', dataAt, dataAt + length);
    }
    position = dataAt + length;
  }
  assert.fail('El DOCX no contiene word/document.xml.');
}

function assertEditionContent(formatted) {
  for (const detail of [model.status, 'edicion-historica', 'Pendientes', 'Contenido congelado',
    'Índice de anexos', 'Acta inicial (versión v1)', 'Acta corregida (versión v2)',
    '1. Contexto verificable', '2. Desarrollo', 'Referencia legada', 'Columna 2 — no identificada',
    'celdas combinadas']) assert.ok(formatted.includes(detail), detail);
  assert.doesNotMatch(formatted, /BORRADOR — NO APROBADO|boveda-privada|privado\.example\.test|BYTES-PRIVADOS/);
  assert.match(formatted, /Índice de anexos[\s\S]+Acta inicial \(versión v1\) — 1\. Contexto verificable[\s\S]+Acta corregida \(versión v2\) — 2\. Desarrollo/);
}

test('el DOCX ZIP imprime una edición exacta, versiones por vínculo y limitación sin alterar la plantilla', async () => {
  const before = JSON.stringify(model);
  const { bytes } = await renderDocument(model, 'docx');
  assertEditionContent(documentXml(bytes));
  assert.equal(JSON.stringify(model), before);
});

test('el HTML de impresión incluye el aviso de piloto también al pie y no crea enlaces de evidencia', () => {
  const html = buildPrintHtml(model);
  assertEditionContent(html);
  assert.match(html, /@bottom-left\s*\{\s*content: "SOLO PILOTO — NO INSTITUCIONAL"/);
  assert.doesNotMatch(html, /<a href=/);
});

test('Chromium imprime la edición SIAC3 como PDF real cuando está disponible', async t => {
  let result;
  try {
    result = await renderDocument(model, 'pdf');
  } catch (error) {
    if (error.code === 'CHROMIUM_NOT_FOUND' && !process.env.SIAC_CHROMIUM) return t.skip(error.message);
    throw error;
  }
  const pdf = result.bytes.toString('latin1');
  assert.equal(result.mimeType, 'application/pdf');
  assert.match(pdf, /^%PDF-\d\.\d/);
  assert.match(pdf, /startxref\s+\d+\s+%%EOF\s*$/);
  assert.ok((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length >= 2);
});
