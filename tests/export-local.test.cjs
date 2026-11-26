'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { crc32, inflateRawSync } = require('node:zlib');

// PNG sintético de un solo color con las dimensiones del recurso institucional.
const logoBase64 = 'iVBORw0KGgoAAAANSUhEUgAACRIAAAD2AQAAAACILdTrAAABOElEQVR42u3QMQEAAAwCIPuX1gh7dkIEUi5R4MiRI0eOHDnCkSNHjhw5cuQIR44cOXLkyBGOHDly5MiRI0c4cuTIkSNHjnDkyJEjR44cOcKRI0eOHDly5AhHjhw5cuTIEY4cOXLkyJEjRzhy5MiRI0eOcOTIkSNHjhw5wpEjR44cOXLkCEeOHDly5MgRjhw5cuTIkSNHOHLkyJEjR45w5MiRI0eOHDnCkSNHjhw5cuRIgSNHjhw5cuQIR44cOXLkyJEjHDly5MiRI0c4cuTIkSNHjhzhyJEjR44cOcKRI0eOHDly5AhHjhw5cuTIkSMcOXLkyJEjRzhy5MiRI0eOHOHIkSNHjhw5wpEjR44cOXLkCEeOHDly5MiRIxw5cuTIkSNHOHLkyJEjR44c4ciRI0eOHDnCkaM3A9ohmqkbkGpGAAAAAElFTkSuQmCC';

const draft = {
  title: 'Informe <piloto> & calidad',
  program: 'Programa ficticio',
  macrostructure: 'Alta calidad',
  documentYear: 2025,
  source: 'Fuente & revisión',
  reportYear: 2026,
  period: '2026-2',
  status: 'BORRADOR — NO APROBADO',
  sections: [{
    id: 's1', parentId: '', depth: 0, number: '1', title: 'Inicio', heading: '1. Inicio',
    kind: 'chapter', responsible: 'responsable@example.test', dueDate: '2026-11-27',
    content: 'Línea & <uno>\nLínea "dos" 😀\u0000', incomplete: false,
    tables: [{
      id: 't1', title: 'Tabla & evidencias', headers: ['Indicador', 'Resultado'],
      rows: [['Dato <r1>', '9 & 7'], ['Dato r2', '']], incomplete: false,
    }, {
      id: 't2', title: 'Tabla pendiente', headers: ['Indicador'], rows: [], incomplete: true,
    }],
    references: [{ title: 'Fuente "A"', url: 'https://example.test/?a=1&b=2' }, { title: 'Solo título' }],
  }, {
    id: 's6', parentId: 's5', depth: 6, number: '1.2.3.4.5.6', title: 'Detalle',
    heading: '1.2.3.4.5.6 — Detalle', kind: 'aspect', responsible: '', dueDate: '',
    content: '', incomplete: true, tables: [], references: [],
  }],
};

function readZip(bytes) {
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  const count = bytes.readUInt16LE(end + 10);
  const start = bytes.readUInt32LE(end + 16);
  assert.equal(start + bytes.readUInt32LE(end + 12), end);
  const members = new Map();
  let cursor = start;
  for (let i = 0; i < count; i++) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50);
    const codec = bytes.readUInt16LE(cursor + 10);
    const length = bytes.readUInt32LE(cursor + 20);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const name = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const local = bytes.readUInt32LE(cursor + 42);
    assert.equal(bytes.readUInt32LE(local), 0x04034b50);
    const localNameLength = bytes.readUInt16LE(local + 26);
    assert.equal(bytes.toString('utf8', local + 30, local + 30 + localNameLength), name);
    const data = local + 30 + localNameLength + bytes.readUInt16LE(local + 28);
    const packed = bytes.subarray(data, data + length);
    assert.ok(codec === 0 || codec === 8);
    const unpacked = codec === 8 ? inflateRawSync(packed) : packed;
    assert.equal(unpacked.length, bytes.readUInt32LE(cursor + 24));
    assert.equal(bytes.readUInt32LE(local + 14), bytes.readUInt32LE(cursor + 16));
    if (crc32) assert.equal(crc32(unpacked), bytes.readUInt32LE(cursor + 16));
    assert.equal(members.has(name), false);
    members.set(name, unpacked);
    cursor += 46 + nameLength + bytes.readUInt16LE(cursor + 30) + bytes.readUInt16LE(cursor + 32);
  }
  assert.equal(cursor, end);
  return members;
}

test('el DOCX contiene partes OOXML, jerarquía, tablas editables y texto escapado', async () => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  const { bytes, mimeType, extension } = await renderDocument(draft, 'docx');
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(extension, 'docx');
  assert.equal(mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  const zip = readZip(bytes);
  const xml = name => zip.get(name).toString('utf8');
  assert.match(xml('[Content_Types].xml'), /PartName="\/word\/document\.xml"/);
  assert.match(xml('_rels/.rels'), /officeDocument" Target="word\/document\.xml"/);
  assert.match(xml('word/_rels/document.xml.rels'), /styles" Target="styles\.xml"/);
  assert.match(xml('word/styles.xml'), /w:ascii="Arial"/);
  assert.match(xml('word/styles.xml'), /w:styleId="Heading1"[\s\S]*?<w:outlineLvl w:val="0"\/>/);
  assert.match(xml('word/styles.xml'), /w:styleId="Heading4"[\s\S]*?<w:outlineLvl w:val="3"\/>/);
  const body = xml('word/document.xml');
  assert.match(body, /<w:b\/>[\s\S]*?BORRADOR — NO APROBADO/);
  for (const text of ['Informe &lt;piloto&gt; &amp; calidad', 'Programa: Programa ficticio',
    'Macroestructura: Alta calidad', 'Versión documental: 2025', 'Año del informe: 2026',
    'Periodo: 2026-2', 'Fuente: Fuente &amp; revisión', 'Responsable: responsable@example.test',
    'Fecha límite: 2026-11-27', 'https://example.test/?a=1&amp;b=2', 'Solo título',
    'Línea &amp; &lt;uno&gt;', 'Línea &quot;dos&quot; 😀', 'Sin diligenciar', 'Sin filas diligenciadas']) {
    assert.ok(body.includes(text), text);
  }
  assert.doesNotMatch(body, /\u0000|<piloto>|<w:drawing/);
  assert.match(body, /w:val="Heading1"[\s\S]*?1\. Inicio[\s\S]*?w:val="Heading4"[\s\S]*?1\.2\.3\.4\.5\.6 — Detalle/);
  const table = body.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)[0];
  assert.equal((table.match(/<w:tr>/g) ?? []).length, 3);
  assert.equal((table.match(/<w:tc>/g) ?? []).length, 6);
  assert.match(table, /Indicador[\s\S]*?Resultado[\s\S]*?Dato &lt;r1&gt;[\s\S]*?9 &amp; 7/);
  assert.equal(zip.has('word/media/logo.png'), false);
});

test('el DOCX incorpora el PNG original sin alterarlo y conserva su proporción', async () => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  const zip = readZip((await renderDocument(draft, 'docx', { logoBase64 })).bytes);
  assert.deepEqual(zip.get('word/media/logo.png'), Buffer.from(logoBase64, 'base64'));
  assert.match(zip.get('[Content_Types].xml').toString(), /Extension="png" ContentType="image\/png"/);
  const relationship = zip.get('word/_rels/document.xml.rels').toString().match(/Id="([^"]+)" Type="[^"]+\/image" Target="media\/logo\.png"/);
  assert.ok(relationship);
  const body = zip.get('word/document.xml').toString();
  assert.ok(body.includes(`r:embed="${relationship[1]}"`));
  const [, width, height] = body.match(/<wp:extent cx="(\d+)" cy="(\d+)"/);
  assert.equal(Number(width) * 246, Number(height) * 2322);
});

test('el DOCX usa los colores institucionales en los estilos y la portada', async () => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  const zip = readZip((await renderDocument(draft, 'docx')).bytes);
  const styling = `${zip.get('word/styles.xml')}${zip.get('word/document.xml')}`;
  for (const color of ['002642', '00ACC9', '80BA27', '5F5E5E']) {
    assert.match(styling, new RegExp(`"(?:${color})"`));
  }
});

test('el adaptador solo admite docx y pdf', async () => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  for (const format of ['html', 'constructor', 'DOCX', undefined]) {
    await assert.rejects(renderDocument(draft, format), /formato.+docx.+pdf/i);
  }
});

test('el HTML de impresión trata todo el contenido como texto y no enlaza recursos remotos', () => {
  const { buildPrintHtml } = require('../scripts/export-local-pdf.cjs');
  const html = buildPrintHtml(draft, Buffer.from(logoBase64, 'base64'));
  assert.match(html, /default-src 'none'; img-src data:/);
  assert.match(html, /<img[^>]*src="data:image\/png;base64,[a-z0-9+/=]+"[^>]*width="2322" height="246"/i);
  assert.match(html, /<strong[^>]*>BORRADOR — NO APROBADO<\/strong>/);
  assert.match(html, /@bottom-left\s*\{\s*content: "BORRADOR — NO APROBADO"/);
  assert.match(html, /Informe &lt;piloto&gt; &amp; calidad/);
  assert.match(html, /<h2>1\. Inicio<\/h2>[\s\S]*?<h5>1\.2\.3\.4\.5\.6 — Detalle<\/h5>/);
  assert.match(html, /<th[^>]*>Indicador<\/th>[\s\S]*?<td>Dato &lt;r1&gt;<\/td>/);
  assert.match(html, /Fuente &quot;A&quot;[\s\S]*?https:\/\/example\.test\/\?a=1&amp;b=2/);
  assert.doesNotMatch(html, /<piloto>|(?:href|src)="https?:|<script|\u0000/);
});

async function withTempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'siac-export-test-'));
  const keys = ['TMPDIR', 'TEMP', 'TMP', 'SIAC_CHROMIUM'];
  const previous = keys.map(key => process.env[key]);
  t.after(async () => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    await rm(root, { recursive: true, force: true });
  });
  for (const key of keys.slice(0, 3)) process.env[key] = root;
  await writeFile(join(root, 'ajeno.txt'), 'no borrar');
  return root;
}

test('el PDF real de Chromium tiene páginas imprimibles, PNG y deja intactos temporales ajenos', async t => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  const root = await withTempRoot(t);
  const sections = [{ ...draft.sections[0], content: 'Texto de impresión para verificar que el encabezado y el contenido se paginan.\n'.repeat(140) }, draft.sections[1]];
  let result;
  try {
    result = await renderDocument({ ...draft, sections }, 'pdf', { logoBase64 });
  } catch (error) {
    if (error.code === 'CHROMIUM_NOT_FOUND' && !process.env.SIAC_CHROMIUM) return t.skip(error.message);
    throw error;
  }
  assert.equal(result.extension, 'pdf');
  assert.equal(result.mimeType, 'application/pdf');
  assert.ok(Buffer.isBuffer(result.bytes));
  const pdf = result.bytes.toString('latin1');
  assert.match(pdf, /^%PDF-1\.\d/);
  assert.match(pdf, /startxref\s+\d+\s+%%EOF\s*$/);
  assert.ok((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length >= 2);
  assert.match(pdf, /\/Subtype\s*\/Image[\s\S]*?\/Width 2322\s+\/Height 246/);
  assert.deepEqual(await readdir(root), ['ajeno.txt']);
});

test('una ruta SIAC_CHROMIUM inexistente da un mensaje útil sin generar un PDF falso', async t => {
  const { renderDocument } = require('../scripts/export-local.cjs');
  const root = await withTempRoot(t);
  process.env.SIAC_CHROMIUM = join(root, 'chromium-inexistente');
  await assert.rejects(renderDocument(draft, 'pdf'), {
    code: 'CHROMIUM_NOT_FOUND',
    message: /SIAC_CHROMIUM.*DOCX/i,
  });
  assert.deepEqual(await readdir(root), ['ajeno.txt']);
});
