'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const png = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 2, 128, 0, 0, 1, 104];
const pdf = Array.from(Buffer.from('%PDF-1.4\n%%EOF'));
const signed = bytes => [...bytes].map(byte => (byte << 24) >> 24);
const sha = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const json = value => JSON.parse(JSON.stringify(value));
const headings = Object.fromEntries(['TITLE', 'NORMAL', ...Array.from({ length: 6 }, (_, i) => `HEADING${i + 1}`)].map(h => [h, h]));
function blob(bytes, mimeType, name) {
  return { getBytes: () => signed(bytes), getContentType: () => mimeType, getName: () => name };
}

function runtime(overrides = {}, { mediaFirst = false } = {}) {
  const context = vm.createContext({
    DocumentApp: { ParagraphHeading: headings, Attribute: Object.fromEntries(['FONT_SIZE', 'FOREGROUND_COLOR', 'BOLD', 'ITALIC'].map(k => [k, k])) },
    Utilities: { newBlob: (bytes, mimeType, name) => blob(typeof bytes === 'string' ? Buffer.from(bytes) : bytes, mimeType, name) },
    siacInput_: label => { throw Object.assign(new Error(label), { code: 'INVALID_INPUT' }); },
    siacFail_: (code, message) => { throw Object.assign(new Error(message), { code }); },
    siacWorkspaceExportUnavailable_: () => { throw Object.assign(new Error('exportación'), { code: 'EXPORT_UNAVAILABLE' }); },
    siacObject_: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    siacOwn_: (value, key) => Object.hasOwn(value, key),
    siacFourDigitYear_: value => /^\d{4}$/.test(value),
    siacWorkspaceDriveVerifiedBytes_: (bytes, manifest, code) => {
      if (bytes.length !== manifest.byteLength || sha(bytes) !== manifest.sha256) throw Object.assign(new Error('digest'), { code });
      return signed(bytes);
    },
    ...overrides
  });
  const features = ['Siac42Charts.gs', 'Siac42DocumentMedia.gs'];
  if (mediaFirst) features.reverse();
  for (const file of ['src/GoogleExport.gs', ...features.map(name => `profiles/gmail42/src/${name}`)]) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }
  vm.runInContext('const SIAC_MAX_SECTION_TABLES_ = 12, SIAC_MAX_TABLE_COLUMNS_ = 12, SIAC_MAX_TABLE_ROWS_ = 100;', context);
  return context;
}

function chart(kind = 'bar') {
  return {
    chartId: 'chart-a', sectionId: 'sec-a', version: 1, kind,
    source: { kind: 'table', tableId: 't-1', headers: ['Grupo', '2025', '2026'], rows: [['A', '4.5', 6], ['B', 2, 3]] },
    columns: { label: 0, series: kind === 'pie' ? [{ column: 1, label: 'Actual' }] : [{ column: 2 }, { column: 1, label: 'Base' }] },
    options: { title: 'Resultados' }
  };
}

test('el snapshot v1 captura datos y columnas elegidas sin compartir el borrador', () => {
  const r = runtime(), input = chart();
  assert.equal(typeof r.siac42ChartSnapshot_, 'function');
  const snap = r.siac42ChartSnapshot_(input);
  input.source.rows[0][2] = 99;
  assert.deepEqual(json(r.siac42ChartPreview_(snap)), {
    kind: 'bar', headers: ['Grupo', '2026', 'Base'], rows: [['A', 6, 4.5], ['B', 3, 2]],
    options: { title: 'Resultados', width: 640, height: 360, legend: true, xTitle: '', yTitle: '' }
  });
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.version, 1);
  assert.equal(snap.source.tableId, 't-1');
  assert.equal(snap.source.rows[0][2], 6);
  assert.throws(() => r.siac42ChartPreview_({ ...snap, schemaVersion: 2 }), { code: 'INVALID_INPUT' });
});

test('valida rangos, estructura, series duplicadas y límites de circular/línea', () => {
  const r = runtime();
  const bad = [
    { ...chart(), columns: { label: 0, series: [{ column: 1 }, { column: 1 }] } },
    { ...chart(), columns: { label: 0, series: [{ column: 0 }] } },
    { ...chart(), columns: { label: 0, series: [{ column: 3 }] } },
    { ...chart(), options: { title: 'X', width: 2000 } },
    { ...chart(), source: { ...chart().source, rows: [['A', '4,5', 6]] } },
    { ...chart(), source: { ...chart().source, rows: [['A', 4]] } },
    { ...chart(), source: { ...chart().source, rows: [['A', 4, Infinity]] } },
    { ...chart(), source: { ...chart().source, rows: [ , ['A', 3, 5]] } },
    { ...chart('line'), source: { ...chart().source, rows: [['A', 4, 6]] } },
    { ...chart('pie'), columns: chart().columns },
    { ...chart('pie'), source: { ...chart().source, rows: [['A', 0, 6], ['B', 0, 6]] } },
    { ...chart('pie'), source: { ...chart().source, rows: [['A', -1, 6], ['B', 7, 6]] } }
  ];
  assert.equal(typeof r.siac42ChartSnapshot_, 'function');
  for (const input of bad) assert.throws(() => r.siac42ChartSnapshot_(input), { code: 'INVALID_INPUT' });
  const line = chart('line');
  line.source = { kind: 'manual', headers: line.source.headers, rows: line.source.rows };
  assert.equal(r.siac42ChartSnapshot_(line).kind, 'line');
});

test('rechaza encabezados dispersos o indefinidos pero admite texto vacío explícito', () => {
  const r = runtime(), input = chart();
  for (const headers of [['Grupo', , '2026'], ['Grupo', undefined, '2026']]) {
    assert.throws(() => r.siac42ChartSnapshot_({ ...input, source: { ...input.source, headers } }), { code: 'INVALID_INPUT' });
  }
  input.source.headers = ['', '', '2026'];
  assert.deepEqual(json(r.siac42ChartPreview_(r.siac42ChartSnapshot_(input)).headers), ['Etiqueta', '2026', 'Base']);
});

test('elige builders GAS, conserva series tipadas y redacta texto antes de generar PNG', () => {
  const calls = [];
  const factory = kind => {
    const builder = {};
    for (const method of ['setDataTable', 'setTitle', 'setDimensions', 'setLegendPosition', 'setXAxisTitle', 'setYAxisTitle', 'setColors']) {
      builder[method] = (...args) => { calls.push([kind, method, ...args]); return builder; };
    }
    builder.build = () => ({ getAs: mime => blob(png, mime, 'chart.png') });
    return builder;
  };
  const r = runtime({ Charts: {
    ColumnType: { STRING: 'str', NUMBER: 'num' }, Position: { BOTTOM: 'bottom', NONE: 'none' },
    newBarChart: () => factory('bar'), newLineChart: () => factory('line'), newPieChart: () => factory('pie'),
    newDataTable() {
      const columns = [], rows = [];
      return { addColumn: (...args) => columns.push(args), addRow: row => rows.push(row), build: () => ({ columns, rows }) };
    }
  } });
  assert.equal(typeof r.siac42ChartPng_, 'function');
  for (const kind of ['bar', 'line', 'pie']) {
    const input = chart(kind);
    input.source.rows[0][0] = 'privado';
    input.options.title = 'privado';
    const img = r.siac42ChartPng_(r.siac42ChartSnapshot_(input), text => text.replace('privado', '[…]'));
    assert.deepEqual(img.getBytes(), signed(png));
  }
  const data = calls.filter(([, method]) => method === 'setDataTable');
  assert.deepEqual(json(data[0]), ['bar', 'setDataTable', {
    columns: [['str', 'Grupo'], ['num', '2026'], ['num', 'Base']], rows: [['[…]', 6, 4.5], ['B', 3, 2]]
  }]);
  assert.deepEqual(data.map(([kind]) => kind), ['bar', 'line', 'pie']);
  assert.deepEqual(json(data[2][2].columns), [['str', 'Grupo'], ['num', 'Actual']]);
  assert.equal(JSON.stringify(calls).includes('privado'), false);
});

function editionModel() {
  const section = (id, content, evidenceReferences) => ({ id, depth: 0, heading: 'Mismo título', content, incomplete: false, tables: [], references: [], evidenceReferences });
  return {
    editionId: 'editorial-1', editionState: 'Aprobado', title: 'Informe', program: 'Ficticio',
    macrostructure: 'Sintética', period: '2026', source: 'Ejemplo', documentYear: 2025, reportYear: 2026,
    sections: [
      section('sec-a', 'Contenido A', [{ evidenceId: 'imag', versionId: 'v2' }]),
      section('sec-b', 'Contenido B', [{ evidenceId: 'proof', versionId: 'v1' }, { evidenceId: 'link', versionId: 'v3' }])
    ],
    evidenceIndex: [
      { evidenceId: 'imag', versionId: 'v2', title: 'Origen drive-private', sectionIds: ['sec-a'], kind: 'blob', mimeType: 'image/png', byteLength: png.length },
      { evidenceId: 'proof', versionId: 'v1', title: 'Evidencia PDF', sectionIds: ['sec-b'], kind: 'blob', mimeType: 'application/pdf', byteLength: pdf.length },
      { evidenceId: 'link', versionId: 'v3', title: 'Referencia', sectionIds: ['sec-b'], kind: 'link', url: 'https://drive.google.com/file/d/drive-private/view' }
    ]
  };
}
function fakeBody() {
  const nodes = [];
  const add = (i, text, type) => {
    const element = {
      text, type, setHeading: value => { element.heading = value; return element; }, editAsText: () => ({ setAttributes() {} }),
      setWidth: () => element, setHeight: () => element, getWidth: () => 640, getHeight: () => 360,
      setAltTitle: () => element, setAltDescription: value => { element.alt = value; return element; }
    };
    nodes.splice(i, 0, element);
    return element;
  };
  return {
    nodes,
    appendParagraph: value => add(nodes.length, value, 'p'),
    appendImage: image => add(nodes.length, image.getName(), 'image'),
    insertParagraph: (i, value) => add(i, value, 'p'),
    insertImage: (i, image) => add(i, image.getName(), 'image'),
    getNumChildren: () => nodes.length, getChildIndex: node => nodes.indexOf(node), setHeadingAttributes() {}
  };
}
function mediaPorts(overrides = {}) {
  return {
    privateIdentifiers: ['drive-private'],
    reauthorize() {},
    readEvidence({ evidenceId }) {
      const [bytes, mimeType] = evidenceId === 'imag' ? [png, 'image/png'] : [pdf, 'application/pdf'];
      return { bytes, manifest: { mimeType, byteLength: bytes.length, sha256: sha(bytes) } };
    },
    ...overrides
  };
}

test('reutiliza el renderer y coloca cada medio por sección/versión, incluso con encabezados iguales', () => {
  const r = runtime(), model = editionModel(), reads = [];
  const ports = mediaPorts({ readEvidence(key) { reads.push(key); return mediaPorts().readEvidence(key); } });
  assert.equal(typeof r.siac42PrepareDocumentMedia_, 'function');
  const plan = r.siac42PrepareDocumentMedia_(model, ports);
  const body = fakeBody();
  let renderReauthCalls = 0;
  r.siac42RenderEditionWithMedia_(body, plan, blob([], 'image/png', 'logo.png'), () => { renderReauthCalls++; ports.reauthorize(); });
  assert.equal(renderReauthCalls, 3, 'siac42RenderEditionWithMedia_ sólo reautoriza inicio, pre-inserción y cierre');
  const values = body.nodes.map(node => node.text);
  const where = values.indexOf('anexo-001.png');
  assert.ok(values.indexOf('Contenido A') < where && where < values.lastIndexOf('Mismo título'));
  assert.equal(values.filter(value => value === 'anexo-001.png').length, 1);
  assert.ok(values.find(value => value.includes('anexos/anexo-002.pdf')));
  assert.ok(values.find(value => value.includes('Solo referencia')));
  assert.equal(values.join().includes('drive-private'), false);
  assert.deepEqual(json(reads), [
    { editionId: 'editorial-1', evidenceId: 'imag', versionId: 'v2', sectionId: 'sec-a' },
    { editionId: 'editorial-1', evidenceId: 'proof', versionId: 'v1', sectionId: 'sec-b' }
  ]);
});

test('no prepara archivos corruptos ni termina bajo autorización revocada', () => {
  const r = runtime(), model = editionModel();
  assert.equal(typeof r.siac42PrepareDocumentMedia_, 'function');
  assert.throws(() => r.siac42PrepareDocumentMedia_(model, mediaPorts({
    readEvidence(key) { const good = mediaPorts().readEvidence(key); return { ...good, bytes: good.bytes.map(byte => byte ^ 1) }; }
  })), { code: 'EVIDENCE_UNAVAILABLE' });
  let revoked = false;
  assert.throws(() => r.siac42PrepareDocumentMedia_(model, mediaPorts({
    reauthorize() { if (revoked) throw new Error('revocado'); },
    readEvidence() { revoked = true; throw new Error('custodia'); }
  })), /revocado/);
});

test('el renderer puede validar evidencias aunque su archivo se evalúe antes de gráficos', () => {
  const r = runtime({}, { mediaFirst: true });
  const plan = r.siac42PrepareDocumentMedia_(editionModel(), mediaPorts());
  assert.equal(plan.index.annexes[0].disposition, 'embedded');
});

test('el ZIP contiene el documento y solo originales no visibles, no ubicaciones de custodia', () => {
  let archived;
  const r = runtime(), model = editionModel(), ports = mediaPorts();
  r.Utilities.zip = (members, name) => { archived = members; return blob([80, 75, 3, 4, 0], 'application/zip', name); };
  assert.equal(typeof r.siac42PackageEdition_, 'function');
  const plan = r.siac42PrepareDocumentMedia_(model, ports);
  const output = r.siac42PackageEdition_(plan, 'pdf', pdf, ports.reauthorize);
  assert.equal(output.getName(), 'edicion-siac.zip');
  assert.deepEqual(Array.from(archived, file => file.getName()), ['edicion-siac.pdf', 'indice-anexos.json', 'anexos/anexo-002.pdf']);
  const index = JSON.parse(Buffer.from(archived[1].getBytes()).toString('utf8'));
  assert.equal(index.editionId, 'editorial-1');
  assert.deepEqual(index.annexes.map(item => [item.versionId, item.disposition]), [
    ['v2', 'embedded'], ['v1', 'packaged'], ['v3', 'reference']
  ]);
  assert.equal(JSON.stringify(index).includes('drive-private'), false);
  assert.deepEqual(Array.from(archived[2].getBytes()), pdf);
  assert.throws(() => r.siac42PackageEdition_(plan, 'docx', pdf, ports.reauthorize), { code: 'EXPORT_UNAVAILABLE' });
});

test('no devuelve un paquete si la autorización cambia durante su creación', () => {
  const r = runtime();
  let revoked = false;
  const ports = mediaPorts({ reauthorize() { if (revoked) throw new Error('revocado'); } });
  const plan = r.siac42PrepareDocumentMedia_(editionModel(), ports);
  r.Utilities.zip = () => { revoked = true; return blob([80, 75, 3, 4, 0], 'application/zip', 'edicion-siac.zip'); };
  assert.throws(() => r.siac42PackageEdition_(plan, 'pdf', pdf, ports.reauthorize), /revocado/);
});

test('una imagen fuera del presupuesto visual se conserva como original, no se inserta', () => {
  const r = runtime(), model = editionModel(), body = fakeBody();
  const large = png.slice();
  large[18] = 16;  // Width: 4224, over the limit even though the byte length is low.
  const ports = mediaPorts({
    readEvidence(key) {
      return key.evidenceId !== 'imag' ? mediaPorts().readEvidence(key) :
        { bytes: large, manifest: { mimeType: 'image/png', byteLength: large.length, sha256: sha(large) } };
    }
  });
  const plan = r.siac42PrepareDocumentMedia_(model, ports);
  r.siac42RenderEditionWithMedia_(body, plan, blob([], 'image/png', 'logo.png'), ports.reauthorize);
  assert.equal(body.nodes.filter(node => node.type === 'image').length, 1);
  assert.equal(plan.index.annexes[0].disposition, 'packaged');
  assert.equal(plan.originals[0].getName(), 'anexos/anexo-001.png');
});

function unpackStored(bytes) {
  const parts = new Map();
  for (let i = 0; bytes.readUInt32LE(i) === 0x04034b50;) {
    assert.equal(bytes.readUInt16LE(i + 8), 0);
    const start = i + 30 + bytes.readUInt16LE(i + 26), data = start + bytes.readUInt16LE(i + 28);
    const end = data + bytes.readUInt32LE(i + 18);
    const name = bytes.toString('utf8', i + 30, start);
    assert.ok(!parts.has(name));
    parts.set(name, bytes.subarray(data, end));
    i = end;
  }
  return parts;
}

test('los ejemplos locales incrustan cuatro imágenes y el paquete contiene el original exacto', () => {
  const { buildSampleFiles } = require('../scripts/generate-siac42-samples.cjs');
  const files = buildSampleFiles();
  const docx = unpackStored(files['edicion-siac42.docx']);
  const doc = docx.get('word/document.xml').toString('utf8');
  assert.equal([...doc.matchAll(/<a:blip r:embed="rIdImage/g)].length, 4);
  const rels = docx.get('word/_rels/document.xml.rels').toString('utf8');
  for (let i = 1; i <= 4; i++) {
    assert.match(rels, new RegExp(`Id="rIdImage${i}"[^>]+Target="media/imagen-${i}\\.png"`));
    const pngBytes = docx.get(`word/media/imagen-${i}.png`);
    assert.equal(pngBytes.subarray(1, 4).toString('ascii'), 'PNG');
    assert.ok(pngBytes.length > 100);
  }
  assert.ok(doc.indexOf('Gráfico · Barras') < doc.indexOf('2. Distribución'));
  assert.ok(doc.indexOf('2. Distribución') < doc.indexOf('Gráfico · Circular'));
  assert.ok(doc.indexOf('Anexo 001 · Lámina sintética') < doc.indexOf('Índice de anexos'));
  const pdf = files['edicion-siac42.pdf'].toString('latin1');
  assert.match(pdf, /^%PDF-1\.4/);
  assert.equal([...pdf.matchAll(/\/Subtype \/Image\b/g)].length, 4);
  assert.equal([...pdf.matchAll(/\/Im\d+ Do/g)].length, 4);
  const pdfXref = Number(/startxref\n(\d+)\n%%EOF/.exec(pdf)[1]);
  assert.equal(pdf.slice(pdfXref, pdfXref + 4), 'xref');
  const offsets = [...pdf.slice(pdfXref).matchAll(/^(\d{10}) 00000 n $/gm)];
  assert.ok(offsets.length > 4);
  offsets.forEach(([, offset], i) => assert.ok(pdf.startsWith(`${i + 1} 0 obj\n`, Number(offset))));
  const pack = unpackStored(files['edicion-siac42.zip']);
  assert.deepEqual(pack.get('edicion-siac.pdf'), files['edicion-siac42.pdf']);
  assert.deepEqual(pack.get('anexos/anexo-002.pdf'), files['original-sintetico.pdf']);
  assert.equal(JSON.parse(pack.get('indice-anexos.json')).annexes[0].disposition, 'embedded');
});

test('los Excel sintéticos usan la plantilla del padrón y celdas de texto sin fórmulas', () => {
  const { buildSampleFiles } = require('../scripts/generate-siac42-samples.cjs');
  const files = buildSampleFiles();
  const template = unpackStored(files['plantilla-usuarios-siac42.xlsx']);
  const example = unpackStored(files['usuarios-siac42.xlsx']);
  for (const workbook of [template, example]) {
    assert.match(workbook.get('xl/_rels/workbook.xml.rels').toString(), /Target="worksheets\/sheet1\.xml"/);
    assert.match(workbook.get('[Content_Types].xml').toString(), /spreadsheetml\.worksheet\+xml/);
    assert.match(workbook.get('xl/workbook.xml').toString(), /<sheet name="Usuarios" sheetId="1" r:id="rId1"/);
  }
  const grid = workbook => workbook.get('xl/worksheets/sheet1.xml').toString('utf8');
  assert.deepEqual([...grid(template).matchAll(/<t>([^<]+)<\/t>/g)].map(match => match[1]),
    ['Nombre', 'Correo', 'Roles', 'Programa (ID)', 'Informe (ID)', 'Sección (ID)']);
  assert.doesNotMatch(grid(template), /<row r="2"/);
  assert.match(grid(example), /<c r="B2" t="inlineStr"><is><t>lectura@example\.test<\/t>/);
  assert.doesNotMatch(grid(example), /<f[>/ ]/);
});
