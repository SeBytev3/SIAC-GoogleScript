'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const src = join(__dirname, '..', 'src');
const sources = ['Validation.gs', 'DocumentAssets.gs', 'GoogleExport.gs']
  .map(filename => new vm.Script(readFileSync(join(src, filename), 'utf8'), { filename }));
const mime = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const pdf = Buffer.from('%PDF-1.7\nsintético');
const docx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
const notice = 'SOLO PILOTO — NO INSTITUCIONAL';
const accessUrl = 'https://drive.google.com/file/d/id-de-custodia/view';

function fixture() {
  return {
    title: 'Edición histórica <de prueba>',
    program: 'Programa sintético',
    macrostructure: 'Plantilla situacional',
    documentYear: 2025,
    reportYear: 2026,
    period: '2026-2',
    source: 'Fuente 2025.docx',
    status: `${notice} · Consolidado`,
    notice,
    editionId: 'edicion-fija',
    predecessorEditionId: 'edicion-predecesora',
    editionState: 'Consolidado',
    sections: [{
      id: 's1', parentId: null, number: '8.', depth: 0, title: 'Resultados', heading: '8. Resultados', kind: 'chapter',
      responsible: 'responsable@example.test', dueDate: '2026-11-27', content: 'Contenido congelado\nLínea 2',
      incomplete: true,
      tables: [{
        id: 't001', title: 'Tabla 8. Verificación', headers: ['Indicador', 'Columna 2'], rows: [['Valor', '']],
        incomplete: true,
      }],
      references: [
        { title: 'Referencia legada', url: accessUrl },
        { title: `Acta ${accessUrl}` },
      ],
      evidenceReferences: [{ evidenceId: 'e1', versionId: 'v1' }],
    }, {
      id: 's2', parentId: 's1', number: '8.03.2', depth: 1, title: 'Seguimiento', heading: '8.03.2 Seguimiento',
      kind: 'section', responsible: null, dueDate: null, content: '', incomplete: true, tables: [], references: [],
      evidenceReferences: [{ evidenceId: 'e1', versionId: 'v2' }],
    }],
    evidenceIndex: [
      { evidenceId: 'e1', versionId: 'v1', title: 'Acta inicial', kind: 'link', state: 'current',
        sectionIds: ['s1'], currentSectionIds: ['s1'], url: accessUrl, author: 'autor@example.test' },
      { evidenceId: 'e1', versionId: 'v2', title: 'Acta corregida', kind: 'blob', state: 'current',
        sectionIds: ['s2'], currentSectionIds: ['s2'], mimeType: 'application/pdf', byteLength: 10,
        storageId: 'id-de-custodia', bytes: 'BYTES-PRIVADOS' },
    ],
    id: 'id-del-cliente',
    url: 'https://example.test/cliente',
  };
}

function harness({ flag = 'true', id = 'doc_nativo-123', status = 200, bytes = pdf, fail, privateIdentifiers } = {}) {
  const calls = [];
  const bodyElements = [];
  const footerElements = [];
  const headingStyles = {};
  const names = values => Object.fromEntries(values.map(name => [name, name]));
  function textElement(text) {
    assert.equal(typeof text, 'string');
    const element = { text };
    const textApi = { setAttributes(styles) { Object.assign(element, styles); return this; } };
    const api = {
      setHeading(heading) { assert.ok(heading); element.heading = heading; return this; },
      editAsText: () => textApi,
    };
    return { element, api };
  }
  function paragraphs(elements) {
    return {
      appendParagraph(text) {
        const { element, api } = textElement(text);
        elements.push(element);
        return api;
      },
    };
  }
  const body = {
    ...paragraphs(bodyElements),
    setHeadingAttributes(heading, styles) { assert.ok(heading); headingStyles[heading] = styles; return this; },
    appendImage(blob) {
      const element = { image: blob };
      bodyElements.push(element);
      return {
        setWidth(width) { element.width = width; return this; },
        setHeight(height) { element.height = height; return this; },
      };
    },
    appendTable(values) {
      const rows = Array.from(values, row => Array.from(row, textElement));
      bodyElements.push({ rows: rows.map(row => row.map(cell => cell.element)) });
      return {
        getCell(i, j) {
          const { element, api } = rows[i][j];
          return { ...api, setBackgroundColor(color) { element.backgroundColor = color; return this; } };
        },
      };
    },
  };
  const context = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({ getProperty(key) { calls.push(['property', key]); return flag; } }),
    },
    DocumentApp: {
      Attribute: names(['FONT_FAMILY', 'FONT_SIZE', 'FOREGROUND_COLOR', 'BOLD', 'ITALIC']),
      ParagraphHeading: names(['NORMAL', 'TITLE', ...Array.from({ length: 6 }, (_, i) => `HEADING${i + 1}`)]),
      create() {
        calls.push(['rootCreate']);
        assert.fail('V4 no puede crear documentos en la raíz');
      },
    },
    ScriptApp: {
      getOAuthToken() { calls.push(['token']); return 'token-sintetico'; },
    },
    UrlFetchApp: {
      fetch(url, options) {
        calls.push(['fetch', url, options]);
        if (fail === 'fetch') throw new Error(`detalle privado: ${url}`);
        return {
          getResponseCode: () => status,
          getContent() { calls.push(['getContent']); return Int8Array.from(bytes); },
        };
      },
    },
    Utilities: {
      base64Decode(value) { return Array.from(Buffer.from(value, 'base64')); },
      newBlob(data, mimeType) { return { data: Buffer.from(data), mimeType }; },
      base64Encode(data) { calls.push(['base64Encode']); return Buffer.from(data).toString('base64'); },
    },
  });
  for (const source of sources) source.runInContext(context);
  const options = {
    privateIdentifiers,
    createPrivateDocument(...args) {
      calls.push(['createPrivateDocument']);
      assert.deepEqual(args, []);
      return {
        getId: () => id,
        getBody() {
          if (fail === 'build') throw new Error('detalle privado');
          return body;
        },
        addFooter: () => paragraphs(footerElements),
        saveAndClose() {
          calls.push(['saveAndClose']);
          if (fail === 'save') throw new Error('detalle privado');
        },
      };
    },
  };
  const exportAs = (model, format) => context.siacGoogleEditionExport_(model, format, options);
  return {
    run: model => exportAs(model, 'pdf'),
    exportAs,
    context, calls, bodyElements, footerElements, headingStyles,
    bodyText: () => bodyElements.map(element => element.text ?? '').join('\n'),
  };
}

test('V4 exporta vía Drive el documento recién creado y devuelve solo el descargable', () => {
  for (const [format, bytes] of [['pdf', pdf], ['docx', docx]]) {
    const { exportAs, calls } = harness({ bytes });
    assert.deepEqual({ ...exportAs(fixture(), format) }, {
      mimeType: mime[format], filename: `edicion-siac.${format}`, base64: bytes.toString('base64'),
    });
    assert.deepEqual(calls.map(([event]) => event),
      ['property', 'createPrivateDocument', 'saveAndClose', 'token', 'fetch', 'getContent', 'base64Encode']);
    const [, url, options] = calls.find(([event]) => event === 'fetch');
    assert.equal(url, `https://www.googleapis.com/drive/v3/files/doc_nativo-123/export?mimeType=${encodeURIComponent(mime[format])}`);
    assert.equal(options.method, 'get');
    assert.equal(options.headers.Authorization, 'Bearer token-sintetico');
    assert.equal(options.followRedirects, false);
    assert.equal(options.validateHttpsCertificates, true);
  }
});

test('V4 exige un creador privado server-only y no escribe ante un fallo de custodia', () => {
  for (const options of [undefined, null, {}, { createPrivateDocument: 'doc_nativo-123' },
    { createPrivateDocument() { throw new Error('detalle privado de ACL'); } },
    { createPrivateDocument() { return null; } }]) {
    const { context, calls, bodyElements, footerElements } = harness();
    assert.throws(() => context.siacGoogleEditionExport_(fixture(), 'pdf', options),
      error => error.code === 'EXPORT_UNAVAILABLE' && !/detalle privado de ACL/.test(error.message));
    assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
    assert.deepEqual(bodyElements, []);
    assert.deepEqual(footerElements, []);
  }
});

test('V4 no crea documentos con flag no literal, formato no permitido o modelo legado', () => {
  for (const flag of [null, 'TRUE', 'true ', true]) {
    const { exportAs, calls } = harness({ flag });
    assert.throws(() => exportAs(null, 'html'), { code: 'EXPORT_UNAVAILABLE' });
    assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
  }
  const { exportAs, calls } = harness();
  for (const format of ['DOCX', 'pdf ', 'html', 'constructor', undefined, ['pdf']]) {
    assert.throws(() => exportAs(fixture(), format), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => exportAs({ title: 'Legado', sections: [] }, 'pdf'), { code: 'INVALID_INPUT' });
  assert.ok(calls.every(([event]) => event === 'property'));
});

test('V4 conserva jerarquía, numeración de origen y marca UCC en elementos nativos', () => {
  const { run, bodyElements, headingStyles, bodyText, footerElements } = harness();
  const model = fixture();
  const before = JSON.stringify(model);
  run(model);
  const find = text => bodyElements.find(element => element.text === text);
  assert.equal(find('Edición histórica <de prueba>').heading, 'TITLE');
  assert.equal(find('8. Resultados').heading, 'HEADING1');
  assert.equal(find('8.03.2 Seguimiento').heading, 'HEADING2');
  assert.equal(headingStyles.HEADING1.FOREGROUND_COLOR, '#002642');
  assert.equal(headingStyles.HEADING1.FONT_FAMILY, 'Arial');
  const [image] = bodyElements.filter(element => element.image);
  assert.equal(image.image.mimeType, 'image/png');
  assert.equal(image.image.data.readUInt32BE(16), 2322);
  assert.equal(image.width * 246, image.height * 2322);
  for (const text of ['Fuente: Fuente 2025.docx', 'Versión documental: 2025', 'Año del informe: 2026',
    'Periodo: 2026-2', 'Edición: edicion-fija', 'Contenido congelado', 'Línea 2', notice]) {
    assert.ok(find(text), text);
  }
  assert.match(bodyText(), /^.*BORRADOR PRELIMINAR/m);
  assert.match(bodyText(), /Estado de la edición de prueba: Consolidado/);
  assert.match(bodyText(), /Pendientes: 2 sección\(es\)/);
  assert.equal(footerElements[0].text, notice);
  assert.equal(JSON.stringify(model), before);
});

test('V4 no interpreta Aprobado ni Consolidado como institucional ni como garantía de completitud', () => {
  const model = fixture();
  model.editionState = 'Aprobado';
  model.notice = 'INSTITUCIONAL';
  model.status = 'APROBACIÓN INSTITUCIONAL';
  for (const section of model.sections) {
    section.content = 'Contenido completo de prueba';
    section.incomplete = false;
  }
  const table = model.sections[0].tables[0];
  table.rows = [['Indicador', 'Medición']];
  table.incomplete = false;
  const complete = harness();
  complete.run(model);
  assert.match(complete.bodyText(), /INFORME COMPLETO/);
  assert.match(complete.bodyText(), /Pendientes: 0 sección\(es\)/);
  assert.match(complete.bodyText(), /Estado de la edición de prueba: Aprobado/);
  assert.match(complete.bodyText(), /SOLO PILOTO — NO INSTITUCIONAL/);
  assert.doesNotMatch(complete.bodyText(), /APROBACIÓN INSTITUCIONAL|BORRADOR PRELIMINAR/);

  table.rows[0][1] = ' ';
  const incomplete = harness();
  incomplete.run(model);
  assert.match(incomplete.bodyText(), /BORRADOR PRELIMINAR/);
  assert.match(incomplete.bodyText(), /Pendientes: 1 sección\(es\)/);
  assert.doesNotMatch(incomplete.bodyText(), /INFORME COMPLETO/);
});

test('V4 conserva las tablas editables y distingue la columna sin cabecera verificable', () => {
  const { run, bodyText, bodyElements } = harness();
  run(fixture());
  const table = bodyElements.find(element => element.rows).rows;
  assert.deepEqual(table.map(row => row.map(cell => cell.text)), [
    ['Indicador', 'Columna 2 — no identificada'], ['Valor', ''],
  ]);
  assert.equal(table[0][0].backgroundColor, '#002642');
  assert.equal(table[0][0].BOLD, true);
  assert.match(bodyText(), /8\. Resultados · Tabla 8\. Verificación/);
  assert.match(bodyText(), /celdas combinadas.*aplanadas/);
  assert.match(bodyText(), /\[Tabla incompleta\]/);
});

test('V4 vincula anexos por versión exacta sin renderizar o consultar rutas de acceso', () => {
  const { run, bodyText, calls } = harness();
  run(fixture());
  const text = bodyText();
  const [sections, index] = text.split('Índice de anexos');
  assert.match(sections, /8\. Resultados[\s\S]*Referencia legada[\s\S]*Acta inicial \(versión v1\)[\s\S]*8\.03\.2 Seguimiento[\s\S]*Acta corregida \(versión v2\)/);
  assert.match(index, /Acta inicial \(versión v1\) — 8\. Resultados/);
  assert.match(index, /Acta corregida \(versión v2\) — 8\.03\.2 Seguimiento/);
  assert.doesNotMatch(text, /https?:\/\/|id-de-custodia|BYTES-PRIVADOS|id-del-cliente|autor@example\.test/);
  assert.equal(calls.filter(([event]) => event === 'fetch').length, 1);
});

test('V4 excluye URLs de custodia de los datos que entrega a appendTable', () => {
  const model = fixture();
  const table = model.sections[0].tables[0];
  table.headers[0] = 'Indicador (docs.google.com/spreadsheets/d/solo-en-cabecera/edit)';
  table.rows[0] = ['Resultado https://drive.google.com/drive/folders/solo-en-celda', 'Dato válido'];
  const { run, bodyElements } = harness();
  run(model);
  const rows = bodyElements.find(element => element.rows).rows.map(row => row.map(cell => cell.text));
  assert.match(rows[0][0], /Indicador/);
  assert.doesNotMatch(rows[0][0], /docs\.google\.com|solo-en-cabecera/);
  assert.match(rows[1][0], /Resultado/);
  assert.doesNotMatch(rows[1][0], /drive\.google\.com|solo-en-celda/);
  assert.equal(rows[1][1], 'Dato válido');
});

test('V4 excluye identificadores privados conocidos del título de anexo, no los lógicos', () => {
  const model = fixture();
  const item = model.evidenceIndex[1];
  item.driveId = 'drive-secreto-9';
  item.accessUrl = 'https://custodia.example.test/reserva/12';
  item.title = `Acta ${item.storageId} — ${item.driveId}; ${item.accessUrl}`;
  const { run, bodyText } = harness();
  run(model);
  const text = bodyText();
  assert.match(text, /Edición: edicion-fija/);
  assert.match(text, /Acta [^\n]+\s\(versión v2\)/);
  assert.doesNotMatch(text, /id-de-custodia|drive-secreto-9|custodia\.example\.test/);
});

test('V4 limpia cuerpo, rótulos y referencias sin bloquear texto, enlaces permitidos ni UUID ajenos', () => {
  const model = fixture();
  const privateToken = 'clave.reserva+4';
  const allowed = 'https://publico.example.test/guia';
  const uuid = '12345678-1234-4234-8234-123456789012';
  const privateEvidenceUrl = 'https://registro.example.test/acceso?token=secreto';
  model.evidenceIndex[0].url = privateEvidenceUrl;
  model.title = `Informe ${privateToken}`;
  model.source = 'Fuente https://docs.google.com/document/d/solo-en-fuente/edit';
  model.sections[0].heading = `8. Resultados ${privateToken}`;
  model.sections[0].tables[0].title = `Tabla 8. Registro ${privateToken}`;
  model.sections[0].content = `Narrativa ${privateToken} ${privateEvidenceUrl}\nControl ${uuid} ${allowed}.`;
  model.sections[0].references = [{ title: `Guía ${allowed} / control ${privateToken}` }];
  const before = JSON.stringify(model);
  const { run, bodyText, calls } = harness({ privateIdentifiers: [privateToken] });
  run(model);
  const text = bodyText();
  assert.match(text, /Informe /);
  assert.match(text, /Fuente: Fuente /);
  assert.match(text, /8\. Resultados /);
  assert.ok(text.includes(`Control ${uuid} ${allowed}.`));
  assert.ok(text.includes(`Guía ${allowed}`));
  for (const token of [privateToken, privateEvidenceUrl, 'docs.google.com', 'solo-en-fuente']) {
    assert.ok(!text.includes(token), token);
  }
  assert.deepEqual(calls.filter(([event]) => event === 'fetch').map(([, url]) => new URL(url).origin),
    ['https://www.googleapis.com']);
  assert.equal(JSON.stringify(model), before);
});

test('V4 cubre rutas de API de custodia y un ID copiado de un enlace de acceso conocido', () => {
  const model = fixture();
  const copiedId = 'drive-archivo-ejemplo-987';
  model.evidenceIndex[0].url = `https://drive.google.com/open?id=${copiedId}`;
  model.evidenceIndex[0].title = `Acta para ${copiedId}`;
  model.sections[0].content =
    'Drive (https://www.googleapis.com/drive/v3/files/solo-api-drive), ' +
    'Docs (https://docs.googleapis.com/v1/documents/solo-api-docs) y https://www.googleapis.com/books/v1/volumes.';
  const { run, bodyText } = harness();
  run(model);
  const text = bodyText();
  assert.doesNotMatch(text, /drive-archivo-ejemplo|solo-api-drive|solo-api-docs/);
  assert.match(text, /https:\/\/www\.googleapis\.com\/books\/v1\/volumes\./);
  assert.match(text, /Acta para .+ \(versión v1\)/);
});

test('V4 limita la lista opcional de identificadores privados antes de crear el archivo', () => {
  const { run, calls } = harness({ privateIdentifiers: Array.from({ length: 1025 }, (_, i) => `clave-${i}`) });
  assert.throws(() => run(fixture()), { code: 'EXPORT_UNAVAILABLE', message: /límite/i });
  assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
});

test('V4 rechaza volumen de texto, saltos de línea y trabajo tabular excesivos antes de Docs', () => {
  const text = fixture();
  text.sections[0].content = 'a'.repeat(400_001);
  const lines = fixture();
  lines.sections[0].content = 'a\n'.repeat(30_000);
  const cells = fixture();
  const table = { title: 'Tabla de carga sintética', headers: Array(32).fill('Dato'),
    rows: Array.from({ length: 50 }, () => Array(32).fill('x')), incomplete: false };
  cells.sections[0].tables = Array.from({ length: 12 }, () => table);
  const sections = fixture();
  sections.sections = Array.from({ length: 401 }, (_, i) => ({ ...sections.sections[0], id: `s-${i}` }));
  for (const model of [text, lines, cells, sections]) {
    const { run, calls } = harness();
    assert.throws(() => run(model), { code: 'EXPORT_UNAVAILABLE', message: /límite/i });
    assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
  }
});

test('V4 no codifica ni devuelve un binario exportado por encima de 2 MiB', () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1);
  pdf.copy(bytes);
  const { run, calls } = harness({ bytes });
  assert.throws(() => run(fixture()), { code: 'EXPORT_UNAVAILABLE', message: /límite.*documento privado/i });
  assert.deepEqual(calls.map(([event]) => event),
    ['property', 'createPrivateDocument', 'saveAndClose', 'token', 'fetch', 'getContent']);
});

test('V4 informa posible original privado sin filtrar errores ni hacer otro fetch o borrar', () => {
  for (const options of [{ fail: 'build' }, { fail: 'save' }, { id: '../ruta-privada' },
    { status: 403 }, { fail: 'fetch' }, { bytes: Buffer.from('{"error":"detalle privado"}') }]) {
    const { run, calls } = harness(options);
    assert.throws(() => run(fixture()), error =>
      error.code === 'EXPORT_UNAVAILABLE' && /documento privado.*cuenta ejecutora/i.test(error.message) &&
      !/detalle privado|ruta-privada|token-sintetico|doc_nativo/.test(error.message));
    const fetches = calls.filter(([event]) => event === 'fetch');
    assert.equal(fetches.length, options.fail === 'build' || options.fail === 'save' || options.id ? 0 : 1);
    assert.ok(fetches.every(([, , { method }]) => method === 'get'));
    assert.ok(calls.every(([event]) => !['base64Encode', 'trash', 'delete'].includes(event)));
  }
});

test('V4 consume el retorno real de workflowDocumentModel con el catálogo Alta Calidad', () => {
  const { run, context, bodyElements, bodyText } = harness();
  for (const name of ['Catalog', 'Journal', 'Domain', 'Documents', 'Workflow']) {
    vm.runInContext(readFileSync(join(src, `${name}.gs`), 'utf8'), context, { filename: `${name}.gs` });
  }
  const events = [];
  const uuid = i => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
  let next = 1;
  const domainContext = {
    actors: { 'coord@example.test': 'coordinator', 'rev@example.test': 'contributor' },
    email: 'coord@example.test',
    workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: [] },
    catalog: context.siacCatalog_(), documentLayouts: context.siacDocumentLayouts_(),
    id: () => uuid(next++), now: () => '2026-11-20T12:00:00.000Z',
    transaction: callback => callback(events, event => events.push(JSON.parse(JSON.stringify(event)))),
  };
  const call = (action, payload) => {
    const result = context.siacDispatch_(action, payload, domainContext);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const programId = call('createProgram', { name: 'Programa sintético V4' }).id;
  const reportId = call('createReport', { programId, macrostructureId: 'alta-2025',
    title: 'Alta Calidad V4', period: '2026-2', reportYear: 2026 }).id;
  const { editionId } = call('workflowActivate', { reportId, reviewerEmail: 'rev@example.test', operationId: uuid(100) });
  const model = call('workflowDocumentModel', { reportId, editionId });
  assert.equal(run(model).filename, 'edicion-siac.pdf');
  assert.equal(bodyElements.filter(element => element.rows).length,
    model.sections.reduce((count, section) => count + section.tables.length, 0));
  assert.match(bodyText(), /Estado de la edición de prueba: Borrador/);
  assert.match(bodyText(), /BORRADOR PRELIMINAR/);
});
