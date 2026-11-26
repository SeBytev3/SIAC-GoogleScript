'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { constants, deflateRawSync } = require('node:zlib');
const { zipStore } = require('../scripts/export-local-zip.cjs');

const source = path.join(__dirname, '../src/WorkspaceEvidenceValidation.gs');
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ONE_MIB = 1024 * 1024;

function harness() {
  let digestCalls = 0;
  const Utilities = {
    DigestAlgorithm: { SHA_256: 'sha256' },
    computeDigest(algorithm, bytes) {
      digestCalls++;
      assert.equal(algorithm, 'sha256');
      assert.ok(Array.isArray(bytes) && bytes.every(byte => Number.isInteger(byte) && byte >= -128 && byte <= 127));
      return Array.from(createHash(algorithm).update(Buffer.from(bytes)).digest(), value => value << 24 >> 24);
    }
  };
  const context = vm.createContext({ Utilities });
  if (existsSync(source)) vm.runInContext(readFileSync(source, 'utf8'), context, { filename: source });
  assert.equal(typeof context.siacWorkspaceValidateEvidence_, 'function', 'falta el validador Apps Script V8');
  return { validate: context.siacWorkspaceValidateEvidence_, digestCalls: () => digestCalls };
}

function expected(bytes, mimeType) {
  return { sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length, mimeType };
}

function assertManifest(validate, bytes, mimeType, options, signed = false) {
  const values = Array.from(bytes, n => signed ? n << 24 >> 24 : n);
  const actual = validate(values, options);
  assert.deepEqual({ ...actual }, expected(bytes, mimeType));
  assert.deepEqual(values, Array.from(bytes, n => signed ? n << 24 >> 24 : n));
}

function pdf(label = 'A') {
  const header = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Test (${label}) >>\nendobj\n`;
  return Buffer.from(`${header}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n` +
    `trailer\n<< /Size 2 /Root 1 0 R >>\nstartxref\n${header.length}\n%%EOF\n`);
}

function pdfStream() {
  const start = '%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  const stream = '2 0 obj\n<< /Size 3 /Type /XRef /W [1 2 2] /Length 15 >>\nstream\n';
  const rows = Buffer.from([0, 0, 0, 255, 255, 1, 0, 9, 0, 0, 1, 0, start.length, 0, 0]);
  return Buffer.concat([Buffer.from(start + stream), rows,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${start.length}\n%%EOF\n`)]);
}

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);
function jpegSegment(marker, data) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, Buffer.from(data)]);
}

const dqtData = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)]);
const huffmanData = (kind, counts = [1, ...Array(15).fill(0)], symbols = [0]) => [kind, ...counts, ...symbols];
const baselineTables = [...huffmanData(0), ...huffmanData(0x10)];
const frame = [8, 0, 1, 0, 1, 1, 1, 0x11, 0];
const baselineScan = [1, 1, 0, 0, 63, 0];
const jpegStart = Buffer.from([0xff, 0xd8]), jpegEnd = Buffer.from([0xff, 0xd9]);

// 1 × 1 gris: coeficiente DC diferencial 0 y EOB AC, ambos con código 0.
// Los seis bits de relleno a 1 cierran el único byte de entropía (0x3f).
function baselineJpeg({ dqt = dqtData, tables = baselineTables, sof = frame, sos = baselineScan } = {}) {
  return Buffer.concat([
    jpegStart,
    ...(dqt ? [jpegSegment(0xdb, dqt)] : []),
    jpegSegment(0xc0, sof),
    ...(tables ? [jpegSegment(0xc4, tables)] : []),
    jpegSegment(0xda, sos), Buffer.from([0x3f]), jpegEnd
  ]);
}

const jpeg = baselineJpeg();

// El mismo gris en dos scans. La DQT aparece después de SOF y la DHT AC
// después del scan DC: ambas antes del primer scan que las necesita.
function progressiveJpeg() {
  return Buffer.concat([
    jpegStart, jpegSegment(0xc2, frame), jpegSegment(0xdb, dqtData),
    jpegSegment(0xc4, huffmanData(0)), jpegSegment(0xda, [1, 1, 0, 0, 0, 0]), Buffer.from([0x7f]),
    jpegSegment(0xc4, huffmanData(0x10)), jpegSegment(0xda, [1, 1, 0, 1, 63, 0]), Buffer.from([0x7f]), jpegEnd
  ]);
}

function pdfEdit(edit) {
  return Buffer.from(edit(pdf().toString()));
}

function officeEntries(kind, options = {}) {
  const word = kind === 'word';
  const main = word ? 'word/document.xml' : 'xl/workbook.xml';
  const ns = word ? 'wordprocessingml' : 'spreadsheetml';
  const mime = word ? DOCX : XLSX;
  const root = word ? 'document' : 'workbook';
  return [
    ['[Content_Types].xml',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      `<Default Extension="rels" ContentType="${options.relMime || 'application/vnd.openxmlformats-package.relationships+xml'}"/>` +
      `<Default Extension="xml" ContentType="${options.defaultXmlType || 'application/xml'}"/>` +
      '<Default Extension="jpg" ContentType="image/jpeg"/>' +
      (options.defaults || []).map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`).join('') +
      (options.type === false ? '' : `<Override PartName="/${main}" ContentType="${options.type || `${mime}.main+xml`}"/>`) +
      (options.overrides || []).map(([name, type]) => `<Override PartName="/${name}" ContentType="${type}"/>`).join('') +
      '</Types>'],
    ['_rels/.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" ' +
      `Target="${options.target || main}"${options.mode ? ` TargetMode="${options.mode}"` : ''}/></Relationships>`],
    [main, options.xml ||
      `<?xml version="1.0" encoding="UTF-8"?><p:${root} xmlns:p="http://schemas.openxmlformats.org/${ns}/2006/main">` +
      '<p:item>Evaluación 𝄞</p:item>' + (options.mainText || '') + `</p:${root}>`],
    ...(options.extra || [])
  ];
}

// Adapt the SIAC3 synthetic fixtures; use the independent ZIP writer for ZIP
// headers and checksums, and Node zlib only to produce test input.
function deflatedZip(entries, { zlib, descriptor = true, edit } = {}) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const bytes = Buffer.from(value);
    const compressed = deflateRawSync(bytes, zlib);
    const data = edit ? edit(name, compressed) : compressed;
    const encoded = Buffer.from(name);
    const base = zipStore([[name, bytes]]);
    const local = Buffer.from(base.subarray(0, 30));
    const central = Buffer.from(base.subarray(30 + encoded.length + bytes.length, -22 - encoded.length));
    local.writeUInt16LE(descriptor ? 0x0808 : 0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    if (descriptor) local.fill(0, 14, 26);
    central.writeUInt16LE(descriptor ? 0x0808 : 0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(offset, 42);
    const suffix = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) {
      suffix.writeUInt32LE(0x08074b50);
      central.copy(suffix, 4, 16, 28);
    }
    locals.push(local, encoded, data, suffix);
    directory.push(central, encoded);
    offset += local.length + encoded.length + data.length + suffix.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

test('valida síncronamente arrays GAS con signo o sin signo y entrega SHA-256 de los bytes originales', () => {
  const { validate, digestCalls } = harness();
  for (const [bytes, mimeType, fileName] of [
    [pdf(), PDF, 'a.PDF'], [pdfStream(), PDF, 'stream.pdf'],
    [png, 'image/png', 'p.png'], [jpeg, 'image/jpeg', 'p.jpg']
  ]) {
    assertManifest(validate, bytes, mimeType);
    assertManifest(validate, bytes, mimeType, { fileName, mimeType: ' APPLICATION/OCTET-STREAM ' }, true);
  }
  assert.equal(digestCalls(), 8);
});

test('rechaza arrays inválidos, vacíos y mayores al límite sin calcular el digest', () => {
  const { validate, digestCalls } = harness();
  const bytes = Array.from(pdf());
  for (const invalid of [null, [], new Uint8Array(bytes), new Array(ONE_MIB + 1)]) {
    assert.throws(() => validate(invalid), { code: 'EVIDENCE_SIZE' });
  }
  for (const sample of [NaN, 1.5, '10', -129, 256, undefined]) {
    const invalid = [...bytes];
    invalid[10] = sample;
    assert.throws(() => validate(invalid), { code: 'EVIDENCE_BYTES' });
  }
  delete bytes[20];
  assert.throws(() => validate(bytes), { code: 'EVIDENCE_BYTES' });
  assert.equal(digestCalls(), 0);
});

test('el límite configurado debe ser entero y no supera 1 MiB; el límite exacto se admite', () => {
  const { validate } = harness();
  const bytes = pdf();
  for (const maxBytes of [0, -1, 1.5, '50', Infinity, ONE_MIB + 1]) {
    assert.throws(() => validate(Array.from(bytes), { maxBytes }), { code: 'EVIDENCE_CONFIG' });
  }
  assert.throws(() => validate(Array.from(bytes), { maxBytes: bytes.length - 1 }), { code: 'EVIDENCE_SIZE' });
  assertManifest(validate, bytes, PDF, { maxBytes: bytes.length });
  const almost = pdf(' '.repeat(ONE_MIB - bytes.length - 16));
  const full = Buffer.concat([almost, Buffer.alloc(ONE_MIB - almost.length, 32)]);
  assert.equal(full.length, ONE_MIB);
  assertManifest(validate, full, PDF);
});

test('extensión y MIME son indicios concordantes, nunca autoridad sobre el formato', () => {
  const { validate, digestCalls } = harness();
  for (const hint of [
    { fileName: '../a.pdf' }, { fileName: 'a\\b.pdf' }, { fileName: 'a\u0000.pdf' }, { fileName: 'a.png' },
    { fileName: false }, { mimeType: 'image/png' }, { mimeType: 'application/pdf;p=1' }, { mimeType: [] }
  ]) assert.throws(() => validate(Array.from(pdf()), hint), { code: 'EVIDENCE_TYPE_MISMATCH' });
  assert.throws(() => validate(Array.from(Buffer.from('application/pdf')), { mimeType: PDF }), { code: 'EVIDENCE_FORMAT' });
  assert.equal(digestCalls(), 0);
  assertManifest(validate, pdf(), PDF, { fileName: 'informe', mimeType: 'Application/PDF' });
});

test('PDF exige cabecera, apuntador final al xref, filas y trailer bien delimitados', () => {
  const { validate } = harness();
  for (const bytes of [
    Buffer.from('%PDF-1.4\n%%EOF'),
    pdfEdit(s => s.replace('%PDF-1.4', '%PDF-3.0')),
    pdfEdit(s => s.replace(/startxref\n\d+/, 'startxref\n9')),
    pdfEdit(s => s.replace('0000000009 00000 n', '0000000010 00000 n')),
    pdfEdit(s => s.replace('0000000009 00000 n', '0000000009 00001 n')),
    pdfEdit(s => s.replace('0 2\n', '0 3\n')),
    pdfEdit(s => s.replace('trailer\n', '')),
    pdfEdit(s => s.replace('/Size 2', '/Nested << /Size 2 >>')),
    pdfEdit(s => s.replace(' /Root 1 0 R >>', ' /Root 1 0 R')),
    Buffer.concat([pdf(), Buffer.from('trailing data')])
  ]) assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' }, bytes.toString());
});

test('PDF xref de flujo exige tipo y anchos en el diccionario y longitud exacta hasta el cierre', () => {
  const { validate } = harness();
  for (const [old, value] of [
    ['/Length 15', '/Length 14'], ['/W [1 2 2]', '/W [0 0 0]'], ['/W [1 2 2]', '/W [1 2 1]'],
    ['/Size 3', '/Size 3 /Index [0 4]'],
    ['/Type /XRef', '/Info (/Type /XRef)'], ['endstream\n', ''], ['endobj\nstartxref', 'endobjX\nstartxref']
  ]) {
    const bytes = Buffer.from(pdfStream().toString('latin1').replace(old, value), 'latin1');
    assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' });
  }
});

test('PDF xref de flujo exige que su número de objeto sea inferior a /Size', () => {
  const { validate } = harness();
  assertManifest(validate, pdfStream(), PDF);
  for (const object of [3, 4]) {
    const bytes = Buffer.from(pdfStream().toString('latin1').replace('2 0 obj\n', `${object} 0 obj\n`), 'latin1');
    assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' });
  }
});

function pngChunk(name, content) {
  const tagged = Buffer.concat([Buffer.from(name), content]);
  const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
  size.writeUInt32BE(content.length);
  checksum.writeUInt32BE(zipStore([['chunk', tagged]]).readUInt32LE(14));
  return Buffer.concat([size, tagged, checksum]);
}

test('PNG y JPEG exigen estructura, dimensiones limitadas y cierre sin bytes posteriores', () => {
  const { validate } = harness();
  const badPngCrc = Buffer.from(png);
  badPngCrc[15] ^= 1;
  const emptyIdat = Buffer.from('000000004944415435af061e', 'hex');
  const textChunk = Buffer.from('00000003744558746b0076cb04f390', 'hex');
  const badJpegDimensions = baselineJpeg({ sof: [8, 0x20, 1, ...frame.slice(3)] });
  const badJpegSegmentSize = Buffer.from(jpeg);
  badJpegSegmentSize[5] = 0xff;
  const badJpegSpectralSelection = baselineJpeg({ sos: [1, 1, 0, 2, 63, 0] });
  const badPngHeader = Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', Buffer.alloc(11)), png.subarray(-12)]);
  for (const bytes of [
    png.subarray(0, 8), png.subarray(0, -1), badPngCrc, badPngHeader, Buffer.concat([png, Buffer.from([0])]),
    Buffer.concat([png.subarray(0, 33), emptyIdat, textChunk, png.subarray(33)]),
    Buffer.from('ffd8ffd9', 'hex'), jpeg.subarray(0, -1), badJpegDimensions, badJpegSegmentSize, badJpegSpectralSelection,
    Buffer.concat([jpeg, Buffer.from([0])]), Buffer.from('<svg/>')
  ]) assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' }, bytes.subarray(0, 30).toString('hex'));
  const data = png.subarray(41, -16);
  const splitPng = Buffer.concat([png.subarray(0, 33), pngChunk('IDAT', data.subarray(0, 1)),
    pngChunk('IDAT', data.subarray(1)), png.subarray(-12)]);
  assertManifest(validate, splitPng, 'image/png');
});

test('JPEG requiere DQT y DHT declaradas antes de usarlas en un scan', () => {
  const { validate } = harness();
  assertManifest(validate, jpeg, 'image/jpeg');
  assertManifest(validate, progressiveJpeg(), 'image/jpeg');
  for (const [label, bytes] of [
    ['sin DQT', baselineJpeg({ dqt: null })],
    ['sin DHT', baselineJpeg({ tables: null })],
    ['otra DQT', baselineJpeg({ sof: [...frame.slice(0, -1), 1] })],
    ['otra DHT DC', baselineJpeg({ sos: [1, 1, 0x10, 0, 63, 0] })],
    ['otra DHT AC', baselineJpeg({ sos: [1, 1, 0x01, 0, 63, 0] })],
    ['DHT posterior al scan', Buffer.concat([baselineJpeg({ tables: null }).subarray(0, -2),
      jpegSegment(0xc4, baselineTables), jpegEnd])]
  ]) assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' }, label);
});

test('JPEG rechaza tamaños, coeficientes y conteos de códigos inválidos en DQT/DHT', () => {
  const { validate } = harness();
  const zeroQuant = Buffer.from(dqtData); zeroQuant[1] = 0;
  const overfullDc = huffmanData(0, [3, ...Array(15).fill(0)], [0, 1, 2]);
  const allOnesDc = huffmanData(0, [2, ...Array(15).fill(0)], [0, 1]);
  for (const [label, bytes] of [
    ['DQT corta', baselineJpeg({ dqt: dqtData.subarray(0, -1) })],
    ['coeficiente cero', baselineJpeg({ dqt: zeroQuant })],
    ['DHT corta', baselineJpeg({ tables: baselineTables.slice(0, -1) })],
    ['DHT sobreasignada', baselineJpeg({ tables: [...overfullDc, ...huffmanData(0x10)] })],
    ['DHT asigna código de relleno', baselineJpeg({ tables: [...allOnesDc, ...huffmanData(0x10)] })]
  ]) assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' }, label);
});

test('reconoce DOCX STORE y XLSX DEFLATE con descriptor, y DEFLATE fijo y sin compresión', () => {
  const { validate } = harness();
  const dynamicEntries = officeEntries('xl', { mainText: 'Evaluación satisfactoria. '.repeat(150) });
  const dynamic = deflateRawSync(Buffer.from(dynamicEntries[2][1]));
  assert.equal((dynamic[0] >> 1) & 3, 2, 'fixture Huffman dinámico');
  for (const [bytes, mime, fileName] of [
    [zipStore(officeEntries('word')), DOCX, 'prueba.docx'],
    [deflatedZip(dynamicEntries), XLSX, 'prueba.xlsx'],
    [deflatedZip(officeEntries('word'), { descriptor: false, zlib: { strategy: constants.Z_FIXED } }), DOCX, 'fijo.docx'],
    [deflatedZip(officeEntries('xl'), { zlib: { level: 0 } }), XLSX, 'sin-compresion.xlsx']
  ]) assertManifest(validate, bytes, mime, { fileName, mimeType: mime }, true);
});

test('ZIP debe tener encabezados centrales y locales concordantes, CRC y cierre verificables', () => {
  const { validate, digestCalls } = harness();
  const bytes = zipStore(officeEntries('word'));
  const damaged = Buffer.from(bytes); damaged[60] ^= 1;
  const otherLocalName = Buffer.from(bytes); otherLocalName[30] = 65;
  const central = bytes.readUInt32LE(bytes.length - 6);
  const otherMethod = Buffer.from(bytes); otherMethod.writeUInt16LE(8, central + 10);
  const otherOffset = Buffer.from(bytes); otherOffset.writeUInt32LE(1, central + 42);
  const descriptor = deflatedZip(officeEntries('word'));
  descriptor[descriptor.indexOf(Buffer.from('504b0708', 'hex')) + 4] ^= 1;
  for (const invalid of [damaged, otherLocalName, otherMethod, otherOffset, descriptor, bytes.subarray(0, -1)]) {
    assert.throws(() => validate(Array.from(invalid)), { code: 'EVIDENCE_FORMAT' });
  }
  assert.equal(digestCalls(), 0);
});

test('DEFLATE exige tamaño real, consume exactamente el miembro y respeta límites por parte y agregado', () => {
  const { validate } = harness();
  const wrongSize = deflatedZip(officeEntries('xl'), { descriptor: false });
  const central = wrongSize.readUInt32LE(wrongSize.length - 6);
  wrongSize.writeUInt32LE(1, central + 24);
  wrongSize.writeUInt32LE(1, 22);
  const extra = (name, size) => [`xl/media/${name}.jpg`, Buffer.alloc(size, 0x47)];
  for (const invalid of [
    wrongSize,
    deflatedZip(officeEntries('xl'), { edit: (_, stream) => stream.subarray(0, -1) }),
    deflatedZip(officeEntries('xl'), { edit: (_, stream) => Buffer.concat([stream, Buffer.from([0])]) }),
    deflatedZip(officeEntries('xl', { extra: [extra('big', ONE_MIB + 1)] })),
    deflatedZip(officeEntries('xl', { extra: Array.from({ length: 4 }, (_, i) => extra(i, ONE_MIB)) }))
  ]) assert.throws(() => validate(Array.from(invalid)), { code: 'EVIDENCE_FORMAT' });
});

test('OOXML limita los bloques DEFLATE y el trabajo XML aun con tamaños pequeños', () => {
  const { validate, digestCalls } = harness();
  const padding = Buffer.concat(Array.from({ length: 4096 }, () => Buffer.from('000000ffff', 'hex')));
  const excessBlocks = deflatedZip(officeEntries('xl'), {
    edit: (name, stream) => name === 'xl/workbook.xml' ? Buffer.concat([padding, stream]) : stream
  });
  const excessParts = zipStore(officeEntries('word', {
    extra: Array.from({ length: 126 }, (_, i) => [`word/custom/p${i}.xml`, '<x/>'])
  }));
  const excessDepth = zipStore(officeEntries('word', {
    mainText: '<p:i>'.repeat(64) + '</p:i>'.repeat(64)
  }));
  for (const bytes of [excessBlocks, excessParts, excessDepth]) {
    assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' });
  }
  assert.equal(digestCalls(), 0);
});

test('OOXML requiere paquete no ambiguo, declaración, relación interna y XML UTF-8 con raíces válidas', () => {
  const { validate } = harness();
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  for (const entries of [
    [['test.txt', 'ZIP genérico']],
    officeEntries('word', { xml: '<document/>' }),
    officeEntries('word', { xml: `<p:document xmlns:p="${ns}"><p:item></p:document>` }),
    officeEntries('word', { xml: `<!DOCTYPE p:document><p:document xmlns:p="${ns}"/>` }),
    officeEntries('word', { xml: Buffer.from([0xc0, 0xaf]) }),
    officeEntries('word', { type: 'application/vnd.ms-word.document.macroEnabled.main+xml' }),
    officeEntries('word', { relMime: 'text/plain' }),
    officeEntries('word', { target: 'word/falso.xml' }),
    officeEntries('word', { target: 'https://example.invalid/test', mode: 'External' }),
    officeEntries('word', { extra: [['word/vbaProject.bin', 'sintético']] }),
    officeEntries('word', { extra: [['word/../afuera.xml', '<x/>']] }),
    officeEntries('word', { extra: [['word/DOCUMENT.XML', '<x/>']] }),
    officeEntries('word', { extra: [['xl/workbook.xml', '<x/>']] }),
    officeEntries('word', { extra: [['word/another.xml', '<!DOCTYPE x><x/>']] }),
    officeEntries('word', { extra: [['word/_rels/document.xml.rels',
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId2" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="x.bin"/>' +
      '</Relationships>']] })
  ]) assert.throws(() => validate(Array.from(zipStore(entries))), { code: 'EVIDENCE_FORMAT' });
});

test('OOXML exige tipo efectivo para cada parte, salvo directorios y metadatos de tipos', () => {
  const { validate } = harness();
  const extra = [['word/misc/', ''], ['word/misc/part', 'texto sintético']];
  assert.throws(() => validate(Array.from(zipStore(officeEntries('word', { extra })))), { code: 'EVIDENCE_FORMAT' });
  assertManifest(validate, zipStore(officeEntries('word', {
    extra, overrides: [['word/misc/part', 'text/plain']]
  })), DOCX);
});

test('OOXML admite que el tipo efectivo de la parte principal venga de Default o Override', () => {
  const { validate } = harness();
  assertManifest(validate, zipStore(officeEntries('word', { type: false, defaultXmlType: `${DOCX}.main+xml` })), DOCX);
  assert.throws(() => validate(Array.from(zipStore(officeEntries('word', { type: false })))), { code: 'EVIDENCE_FORMAT' });
});

test('OOXML inspecciona el XML identificado por el tipo efectivo (Override tiene precedencia)', () => {
  const { validate } = harness();
  const part = 'word/settings.blob';
  for (const mime of ['application/vnd.example.settings+xml', 'application/xml', 'text/xml']) {
    const defaults = [['blob', mime]];
    const binaryDefault = [['blob', 'application/octet-stream']];
    const casePackage = (typeOptions, content) => {
      const parts = officeEntries('word', { ...typeOptions, extra: [[part, content]] });
      // No depende del orden físico de [Content_Types].xml.
      return deflatedZip([parts.pop(), ...parts]);
    };
    assertManifest(validate, casePackage({ defaults }, '<settings/>'), DOCX);
    assert.throws(() => validate(Array.from(casePackage({ defaults }, '<settings>'))), { code: 'EVIDENCE_FORMAT' }, mime);
    const overrides = [[part, mime]];
    assert.throws(() => validate(Array.from(casePackage({ defaults: binaryDefault, overrides }, '<settings>'))),
      { code: 'EVIDENCE_FORMAT' }, mime);
    assertManifest(validate, casePackage({ defaults: binaryDefault, overrides }, '<settings/>'), DOCX);
    assertManifest(validate, casePackage({ defaults, overrides: [[part, 'text/plain']] }, 'texto'), DOCX);
  }
  const partXml = 'word/settings.xml';
  const bytes = zipStore(officeEntries('word', {
    overrides: [[partXml, 'text/plain']], extra: [[partXml, '<settings>']]
  }));
  assert.throws(() => validate(Array.from(bytes)), { code: 'EVIDENCE_FORMAT' });
});

test('OOXML inspecciona VML por su MIME canónico aun con una extensión distinta', () => {
  const { validate } = harness();
  const part = 'word/drawings/drawing.part';
  const mime = 'application/vnd.openxmlformats-officedocument.vmldrawing';
  const vmlPackage = content => zipStore(officeEntries('word', {
    overrides: [[part, mime]], extra: [[part, content]]
  }));
  const vml = '<xml xmlns:v="urn:schemas-microsoft-com:vml"><v:rect/></xml>';
  assertManifest(validate, vmlPackage(vml), DOCX);
  assert.throws(() => validate(Array.from(vmlPackage(vml.replace('</xml>', '')))), { code: 'EVIDENCE_FORMAT' });
});
