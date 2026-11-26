const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { inflateRawSync } = require('node:zlib');
const { createDemoServer } = require('../scripts/dev.cjs');

test('la exportación HTTP autoriza en servidor y entrega un archivo del modelo congelado', async t => {
  let calls = 0;
  const server = createDemoServer({ exportRenderer: async (model, format, options) => {
    calls++;
    assert.equal(format, 'docx');
    assert.equal(model.sections.length, 9);
    assert.equal(model.sections.flatMap(section => section.tables).length, 4);
    assert.equal(model.documentYear, 2025);
    assert.equal(model.reportYear, 2026);
    assert.equal(model.status, 'BORRADOR — NO APROBADO');
    assert.match(options.logoBase64, /^iVBOR/);
    return {
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      extension: 'docx', bytes: Buffer.from('resultado controlado del renderer'),
    };
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(action, payload, email = 'coordinacion@example.test') {
    const response = await fetch(`${origin}/api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'X-SIAC-Demo-Actor': email },
      body: JSON.stringify({ action, payload }),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const { data: { programs } } = await call('list', {});
  const created = await call('createReport', {
    programId: programs[0].id, macrostructureId: 'situacional-2025',
    title: 'Informe ficticio 2', reportYear: 2026, period: '2024–2025',
  });
  assert.equal(created.ok, true, created.error?.message);
  const payload = { reportId: created.data.id, format: 'docx' };
  assert.equal((await call('exportDocument', payload, 'responsable@example.test')).error.code, 'FORBIDDEN');
  assert.equal((await call('exportDocument', { ...payload, format: 'html' })).error.code, 'INVALID_INPUT');
  assert.equal((await call('exportDocument', { ...payload, reportId: 'sin-registro' })).error.code, 'NOT_FOUND');
  assert.equal(calls, 0);
  const result = await call('exportDocument', payload);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.data.filename, 'borrador-siac.docx');
  assert.equal(Buffer.from(result.data.base64, 'base64').toString(), 'resultado controlado del renderer');
  assert.equal(calls, 1);
});

function mainDocument(bytes) {
  let cursor = 0;
  while (bytes.readUInt32LE(cursor) === 0x04034b50) {
    const mode = bytes.readUInt16LE(cursor + 8);
    const size = bytes.readUInt32LE(cursor + 18);
    const nameLength = bytes.readUInt16LE(cursor + 26);
    const from = cursor + 30 + nameLength + bytes.readUInt16LE(cursor + 28);
    const name = bytes.toString('utf8', cursor + 30, cursor + 30 + nameLength);
    if (name === 'word/document.xml') {
      const data = bytes.subarray(from, from + size);
      return (mode === 8 ? inflateRawSync(data) : data).toString('utf8');
    }
    cursor = from + size;
  }
  assert.fail('falta word/document.xml');
}

test('los tres DOCX reales mantienen los conteos de nodos y tablas del Word fuente', async t => {
  const server = createDemoServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call(action, payload) {
    const response = await fetch(`${origin}/api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ action, payload }),
    });
    const result = await response.json();
    assert.equal(result.ok, true, result.error?.message);
    return result.data;
  }
  const program = await call('createProgram', { name: 'Programa ficticio para comparar documentos' });
  for (const [macrostructureId, sections, tables] of [
    ['situacional-2025', 9, 4], ['condiciones-2025', 137, 69], ['alta-2025', 186, 96],
  ]) {
    const report = await call('createReport', {
      programId: program.id, macrostructureId, title: 'Informe ficticio para comparar',
      reportYear: 2026, period: '2024–2025',
    });
    const file = await call('exportDocument', { reportId: report.id, format: 'docx' });
    const xml = mainDocument(Buffer.from(file.base64, 'base64'));
    assert.equal((xml.match(/<w:pStyle w:val="Heading[1-4]"/g) ?? []).length, sections, macrostructureId);
    assert.equal((xml.match(/<w:tbl>/g) ?? []).length, tables, macrostructureId);
    assert.match(xml, /BORRADOR — NO APROBADO/);
    assert.match(xml, /Versión documental: 2025/);
    assert.match(xml, /Año del informe: 2026/);
    assert.doesNotMatch(xml, /X\.XX|XX % Alto|MARITZA ROND/i);
    if (macrostructureId === 'alta-2025') {
      const aspectPos = xml.indexOf('Aspecto 3', xml.indexOf('Característica 2.'));
      const valuationPos = xml.indexOf('Tabla 11. Valoración Factor 1.');
      const nextFactor = xml.indexOf('Factor 2. Estudiantes');
      assert.ok(aspectPos > 0 && valuationPos > aspectPos && nextFactor > valuationPos);
    }
  }
});
