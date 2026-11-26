'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const src = join(__dirname, '..', 'src');
const exportPath = join(src, 'GoogleExport.gs');
const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const pdfMime = 'application/pdf';
const pdfBytes = Buffer.from('%PDF-1.7\nmock');
const docxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff]);
const documentId = 'doc_nativo-123';
const draft = {
  title: 'Informe <piloto>', program: 'Programa ficticio', macrostructure: 'Alta calidad',
  documentYear: 2025, source: 'Fuente & revisión', reportYear: 2026, period: '2026-2',
  status: 'BORRADOR — NO APROBADO',
  id: 'id-del-cliente', url: 'https://example.test/cliente', logo: 'https://example.test/logo',
  sections: [{
    heading: '1. Inicio', depth: 0, content: 'Línea & <uno>\nLínea dos 😀\u0000',
    responsible: 'responsable@example.test', dueDate: '2026-11-27', incomplete: true,
    tables: [{
      title: 'Indicadores', headers: ['Indicador', 'Resultado'], rows: [['A & B', '9'], ['C', '']], incomplete: true,
    }, {
      title: 'Pendientes', headers: ['Resultado'], rows: [], incomplete: true,
    }],
    references: [{ title: 'Referencia A', url: 'https://example.test/?a=1&b=2' }, { title: 'Solo título' }],
  }, {
    heading: '1.2. Nivel intermedio', depth: 1, content: 'Contenido completo',
    responsible: '', dueDate: '', incomplete: false, tables: [], references: [],
  }, {
    heading: '1.2.3.4.5.6 Detalle', depth: 6, content: '',
    responsible: '', dueDate: '', incomplete: true, tables: [], references: [],
  }],
};

function harness({ flag = 'true', status = 200, bytes = pdfBytes, id = documentId,
  logo, fetchError, saveError } = {}) {
  const calls = [];
  const bodyElements = [];
  const headingStyles = {};
  const textElement = (text) => {
    const entry = { text };
    const textApi = { setAttributes(attributes) { Object.assign(entry, attributes); return textApi; } };
    const paragraph = {
      setHeading(heading) { entry.heading = heading; return paragraph; },
      editAsText() { return textApi; },
    };
    return { entry, paragraph };
  };
  const body = {
    setHeadingAttributes(heading, attributes) { headingStyles[heading] = attributes; return body; },
    appendParagraph(text) {
      const { entry, paragraph } = textElement(text);
      bodyElements.push(entry);
      return paragraph;
    },
    appendTable(cells) {
      const items = Array.from(cells, row => Array.from(row, text => {
        const { entry, paragraph } = textElement(text);
        return {
          entry,
          cell: {
            editAsText: paragraph.editAsText,
            setBackgroundColor(color) { entry.background = color; return this; },
          },
        };
      }));
      bodyElements.push({ table: items.map(row => row.map(item => item.entry)) });
      return { getCell(row, column) { return items[row][column].cell; } };
    },
    appendImage(blob) {
      const entry = { image: blob };
      bodyElements.push(entry);
      return {
        setWidth(width) { entry.width = width; return this; },
        setHeight(height) { entry.height = height; return this; },
      };
    },
  };
  const context = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty(key) {
          calls.push(['property', key]);
          return flag;
        },
      }),
    },
    DocumentApp: {
      Attribute: Object.fromEntries(['FONT_FAMILY', 'FONT_SIZE', 'FOREGROUND_COLOR', 'BOLD', 'ITALIC'].map(name => [name, name])),
      ParagraphHeading: Object.fromEntries(['NORMAL', 'TITLE', 'HEADING1', 'HEADING2', 'HEADING3', 'HEADING4'].map(name => [name, name])),
      create(name) {
        calls.push(['create', name]);
        return {
          getBody: () => body,
          getId: () => id,
          saveAndClose() {
            calls.push(['saveAndClose']);
            if (saveError) throw saveError;
          },
        };
      },
    },
    ScriptApp: {
      getOAuthToken() { calls.push(['getOAuthToken']); return 'token-sintetico'; },
    },
    UrlFetchApp: {
      fetch(url, options) {
        calls.push(['fetch', url, options]);
        if (fetchError) throw fetchError;
        return {
          getResponseCode: () => status,
          getContent() {
            calls.push(['getContent']);
            return Array.from(bytes, byte => (byte << 24) >> 24);
          },
        };
      },
    },
    Utilities: {
      base64Decode: value => Array.from(Buffer.from(value, 'base64'), byte => (byte << 24) >> 24),
      newBlob: (data, mimeType, name) => ({ bytes: Buffer.from(data), mimeType, name }),
      base64Encode: data => Buffer.from(data).toString('base64'),
    },
  });
  for (const filename of ['Validation.gs', 'DocumentAssets.gs']) {
    vm.runInContext(readFileSync(join(src, filename), 'utf8'), context, { filename });
  }
  const trustedLogo = Buffer.from(context.siacDocumentLogoBase64_(), 'base64');
  if (logo !== undefined) context.siacDocumentLogoBase64_ = () => logo;
  vm.runInContext(readFileSync(exportPath, 'utf8'), context, { filename: exportPath });
  const run = (...args) => context.siacGoogleExport_(...(args.length ? args : [draft, 'pdf']));
  return { run, calls, bodyElements, headingStyles, trustedLogo };
}

test('la propiedad solo activa Docs y Drive con el literal true', () => {
  for (const flag of [null, '', 'false', 'TRUE', ' true', 'true ', true]) {
    const { run, calls } = harness({ flag });
    assert.throws(() => run(draft, 'html'), { code: 'EXPORT_UNAVAILABLE', message: /deshabilitada/i });
    assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
  }
});

test('la allowlist de formatos rechaza incluso mayúsculas, objetos y claves heredadas', () => {
  const { run, calls } = harness();
  for (const format of ['DOCX', 'pdf ', 'html', '', 'constructor', '__proto__', undefined, null, 1, ['pdf']]) {
    assert.throws(() => run(draft, format), { code: 'INVALID_INPUT', message: /docx.*pdf/i });
  }
  assert.ok(calls.every(([name]) => name === 'property'));
});

test('crea títulos y jerarquía nativos en Arial, con aviso, metadatos y contenido de sección', () => {
  const { run, bodyElements, headingStyles } = harness();
  run({ ...draft, status: 'APROBADO' }, 'pdf');
  const text = bodyElements.filter(element => element.text !== undefined);
  const find = value => text.find(element => element.text === value);
  assert.equal(find('Informe <piloto>').heading, 'TITLE');
  assert.equal(find('1. Inicio').heading, 'HEADING1');
  assert.equal(find('1.2. Nivel intermedio').heading, 'HEADING2');
  assert.equal(find('1.2.3.4.5.6 Detalle').heading, 'HEADING4');
  assert.equal(headingStyles.TITLE.FONT_FAMILY, 'Arial');
  assert.equal(headingStyles.HEADING1.FOREGROUND_COLOR, '#002642');
  assert.equal(headingStyles.NORMAL.FONT_FAMILY, 'Arial');
  assert.equal(find('BORRADOR — NO APROBADO').BOLD, true);
  for (const value of ['Programa: Programa ficticio', 'Macroestructura: Alta calidad', 'Versión documental: 2025',
    'Año del informe: 2026', 'Periodo: 2026-2', 'Fuente: Fuente & revisión',
    'Responsable: responsable@example.test', 'Fecha límite: 2026-11-27', 'Línea & <uno>',
    'Línea dos 😀', '[Sin diligenciar]', '[Sección incompleta]']) {
    assert.ok(find(value), value);
  }
  assert.equal(find('APROBADO'), undefined);
});

test('usa tablas nativas editables, avisa faltantes y escribe las referencias como texto', () => {
  const { run, bodyElements, calls } = harness();
  run();
  const tables = bodyElements.filter(entry => entry.table).map(entry => entry.table);
  assert.deepEqual(tables.map(table => table.map(row => row.map(cell => cell.text))), [
    [['Indicador', 'Resultado'], ['A & B', '9'], ['C', '']],
    [['Resultado']],
  ]);
  assert.equal(tables[0][0][0].background, '#002642');
  assert.equal(tables[0][0][0].FOREGROUND_COLOR, '#FFFFFF');
  assert.equal(tables[0][1][0].FONT_FAMILY, 'Arial');
  for (const text of ['[Sin filas diligenciadas]', '[Tabla incompleta]',
    'Referencia A — https://example.test/?a=1&b=2', 'Solo título']) {
    assert.ok(bodyElements.some(entry => entry.text === text), text);
  }
  assert.equal(calls.filter(([name]) => name === 'fetch').length, 1);
});

test('inserta solo el PNG institucional completo, con sus proporciones en la página blanca de Docs', () => {
  const { run, bodyElements, trustedLogo } = harness();
  run();
  const [entry, ...otherImages] = bodyElements.filter(element => element.image);
  assert.equal(otherImages.length, 0);
  assert.equal(entry.image.mimeType, 'image/png');
  assert.deepEqual(entry.image.bytes, trustedLogo);
  assert.equal(trustedLogo.readUInt32BE(16), 2322);
  assert.equal(trustedLogo.readUInt32BE(20), 246);
  assert.ok(entry.width > 0 && entry.width <= 468);
  assert.equal(entry.width * 246, entry.height * 2322);
});

test('un recurso de logo no PNG o de otras dimensiones falla antes de crear documentos', () => {
  const { trustedLogo } = harness();
  const otherSize = Buffer.from(trustedLogo);
  otherSize.writeUInt32BE(1, 16);
  for (const logo of ['aHR0cHM6Ly9leGFtcGxlLnRlc3QvbG9nbw==', otherSize.toString('base64')]) {
    const { run, calls } = harness({ logo });
    assert.throws(() => run(), { code: 'EXPORT_UNAVAILABLE', message: /logo/i });
    assert.deepEqual(calls, [['property', 'SIAC_GOOGLE_EXPORT_ENABLED']]);
  }
});

test('guarda el documento antes de exportar bytes desde Drive v3, sin redirecciones ni datos del cliente en la URL', () => {
  for (const [format, mimeType, bytes] of [['pdf', pdfMime, pdfBytes], ['docx', docxMime, docxBytes]]) {
    const { run, calls } = harness({ bytes });
    const result = run(draft, format);
    assert.deepEqual({ ...result }, { mimeType, base64: bytes.toString('base64'), filename: `borrador-siac.${format}` });
    assert.deepEqual(calls.map(([name]) => name), ['property', 'create', 'saveAndClose', 'getOAuthToken', 'fetch', 'getContent']);
    const [, url, options] = calls.find(([name]) => name === 'fetch');
    assert.equal(url, `https://www.googleapis.com/drive/v3/files/doc_nativo-123/export?mimeType=${encodeURIComponent(mimeType)}`);
    assert.equal(options.method, 'get');
    assert.equal(options.headers.Authorization, 'Bearer token-sintetico');
    assert.equal(options.followRedirects, false);
    assert.notEqual(options.validateHttpsCertificates, false);
  }
});

test('no llama a Drive si el documento no se guarda o si Google devuelve un ID inesperado', () => {
  for (const options of [{ saveError: new Error('detalle privado') }, { id: '../secreto?q=x' }]) {
    const { run, calls } = harness(options);
    assert.throws(() => run(), { code: 'EXPORT_UNAVAILABLE', message: /documento.*privado/i });
    assert.ok(!calls.some(([name]) => name === 'getOAuthToken' || name === 'fetch'));
  }
});

test('rechaza respuestas no exportadas y no expone errores de Google ni devuelve falsos descargables', () => {
  for (const options of [{ status: 302 }, { status: 403 }, { status: 500 },
    { bytes: Buffer.from('{"error":"privado"}') }, { bytes: Buffer.alloc(0) },
    { bytes: docxBytes }, { bytes: Buffer.from('%PDF-') },
    { fetchError: new Error('token-sintetico e id-del-cliente') }]) {
    const { run, calls } = harness(options);
    assert.throws(() => run(), error => error.code === 'EXPORT_UNAVAILABLE' &&
      /documento.*privado/i.test(error.message) && !/token-sintetico|id-del-cliente/.test(error.message));
    assert.equal(calls.filter(([name]) => name === 'fetch').length, 1);
    if (options.status) assert.ok(!calls.some(([name]) => name === 'getContent'));
  }
});

test('el manifiesto conserva los permisos previos y limita Drive a archivos de la app y al prefijo de exportación', () => {
  const manifest = JSON.parse(readFileSync(join(src, 'appsscript.json'), 'utf8'));
  assert.deepEqual(manifest.oauthScopes.slice().sort(), [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/documents',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/script.external_request',
  ].sort());
  assert.deepEqual(manifest.urlFetchWhitelist, ['https://www.googleapis.com/drive/v3/files/']);
});
