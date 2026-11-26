'use strict';

// Reproduce the example through the same loopback API the browser consumes.
const { once } = require('node:events');
const { mkdir, writeFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const { createDemoServer } = require('./dev.cjs');

async function main(output) {
  const server = createDemoServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const assignee = 'responsable@example.test';
    async function rpc(action, payload, email = 'coordinacion@example.test') {
      const response = await fetch(`${origin}/api`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', 'X-SIAC-Demo-Actor': email },
        body: JSON.stringify({ action, payload }),
      });
      const result = await response.json();
      if (!result.ok) throw new Error(`${action}: ${result.error?.message ?? 'respuesta inesperada'}`);
      return result.data;
    }

    const program = await rpc('createProgram', { name: 'Programa ficticio de demostración documental' });
    const report = await rpc('createReport', {
      programId: program.id,
      macrostructureId: 'situacional-2025',
      title: 'Informe situacional ficticio — demostración SIAC',
      reportYear: 2026,
      period: '2024–2025',
    });
    const reportId = report.id;
    const { sections } = await rpc('getReport', { reportId });
    const section = sections.find(candidate => candidate.tableTemplates?.some(table => table.id === 't002'));
    const resource = { reportId, sectionId: section.id };
    const assigned = await rpc('assignSection', { ...resource, revision: section.revision, assignee });
    const saved = await rpc('saveContent', {
      ...resource, revision: assigned.revision,
      content: 'Texto exclusivamente ficticio para comprobar la consolidación, la numeración y los caracteres áéíóú, ñ y «». No se presentan resultados institucionales.',
    }, assignee);
    await rpc('saveMaterials', {
      ...resource, revision: saved.revision,
      tables: [{ templateId: 't002', rows: [['1', 'Persona ficticia A', 'Dato de prueba', 'No informado', 'Dato de prueba']] }],
      references: [{ title: 'Evidencia ficticia de demostración', url: 'https://example.test/evidencia-siac' }],
    }, assignee);
    const model = await rpc('documentModel', { reportId });
    const files = [];
    for (const format of ['docx', 'pdf']) {
      const result = await rpc('exportDocument', { reportId, format });
      files.push([`situacional-ficticio.${format}`, Buffer.from(result.base64, 'base64')]);
    }
    files.push(['situacional-ficticio.modelo.json', JSON.stringify(model, null, 2) + '\n']);
    await mkdir(output, { recursive: true });
    for (const [name, bytes] of files) {
      const path = resolve(output, name);
      await writeFile(path, bytes, { flag: 'wx' });
      console.log(path);
    }
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
}

main(resolve(process.argv[2] ?? 'dist/ejemplo-iteracion-2')).catch(error => {
  process.exitCode = 1;
  console.error(error.message);
});
