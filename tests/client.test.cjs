const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

function client() {
  const source = path.join(__dirname, '..', 'src', 'Client.html');
  assert.ok(fs.existsSync(source), 'falta el cliente compartido entre Node y Google');
  return vm.runInNewContext(`${fs.readFileSync(source, 'utf8').replace(/^<script>\s*|\s*<\/script>\s*$/g, '')};\nSiacClient`);
}

test('el transporte local usa la identidad de simulación seleccionada y el contrato RPC', async () => {
  let request;
  const call = client().createClient({ fetch: async (url, config) => {
    request = [url, config];
    return { json: async () => ({ ok: true, data: ['informe de prueba'] }) };
  } }, () => 'responsable@example.test');
  assert.deepEqual(await call('getReport', { reportId: 'r-1' }), ['informe de prueba']);
  assert.equal(request[0], '/api');
  assert.equal(request[1].method, 'POST');
  assert.equal(request[1].headers['X-SIAC-Demo-Actor'], 'responsable@example.test');
  assert.deepEqual(JSON.parse(request[1].body), { action: 'getReport', payload: { reportId: 'r-1' } });
});

test('el transporte Apps Script usa rpc y expone el conflicto sin enviar roles', async () => {
  let request;
  let respond;
  const run = {
    withSuccessHandler(fn) { respond = fn; return this; },
    withFailureHandler() { return this; },
    rpc(...args) { request = args; respond({ ok: false, error: { code: 'CONFLICT', message: 'Edición desactualizada' } }); },
  };
  const call = client().createClient({ google: { script: { run } } }, () => { throw Error('identidad local'); });
  await assert.rejects(call('saveContent', { revision: 0 }), { code: 'CONFLICT', message: 'Edición desactualizada' });
  assert.deepEqual(request, ['saveContent', { revision: 0 }]);
});

test('el índice busca por ancestro sin perder claves, orden ni profundidad', () => {
  const { sectionIndex } = client();
  const nodes = [
    { id: 'a', parentId: null, title: 'Resultados', kind: 'chapter' },
    { id: 'b', parentId: 'a', title: 'Investigación', kind: 'factor' },
    { id: 'c', parentId: 'b', title: 'Aspecto 1', kind: 'aspect' },
    { id: 'd', parentId: 'a', title: 'Estudiantes', kind: 'factor' },
  ];
  const selected = sectionIndex(nodes, 'investigacion');
  assert.equal(selected.map(item => item.section.id).join(','), 'b,c');
  assert.equal(selected[1].depth, 2);
  assert.equal(selected[1].path, 'Resultados › Investigación');
  assert.equal(sectionIndex([nodes[2]], '')[0].depth, 0, 'no inventa un padre no visible');
});

test('el editor de tablas acepta filas pegadas por tabulador y conserva barras escritas con escape', () => {
  const { materialRows, materialRowsText, materialReferences } = client();
  const rows = [['Áreas', 'A | B'], ['Segundo', 'áéíóú']];
  assert.equal(JSON.stringify(materialRows(materialRowsText(rows), 2)), JSON.stringify(rows));
  assert.equal(JSON.stringify(materialRows('Una\tDos\nTres\tCuatro', 2)), JSON.stringify([['Una', 'Dos'], ['Tres', 'Cuatro']]));
  assert.throws(() => materialRows('Solo una celda', 2), /2 columnas/);
  assert.equal(JSON.stringify(materialReferences('Referencia local\nEjemplo | https://example.test/demo')),
    JSON.stringify([{ title: 'Referencia local' }, { title: 'Ejemplo', url: 'https://example.test/demo' }]));
  const persisted = [[' 42\r\n'], [''], ['C:\\notas | referencia\t']];
  assert.equal(JSON.stringify(materialRows(materialRowsText(persisted), 1)), JSON.stringify(persisted));
});

test('editar otra fila no borra espacios Unicode de celdas ya guardadas', () => {
  const { materialRows, materialRowsText } = client();
  const persisted = [['Dato\u00a0', '\u2003Otro\u00a0'], ['Segunda', 'Anterior']];
  const edited = materialRowsText(persisted).replace('Anterior', 'Editado');
  assert.equal(JSON.stringify(materialRows(edited, 2)),
    JSON.stringify([['Dato\u00a0', '\u2003Otro\u00a0'], ['Segunda', 'Editado']]));
});

test('una fila de una sola celda NBSP se conserva y una línea de espacios ASCII se ignora', () => {
  const { materialRows, materialRowsText } = client();
  const persisted = [['\u00a0'], ['Texto']];
  assert.equal(JSON.stringify(materialRows(`${materialRowsText(persisted)}\n   \n`, 1)), JSON.stringify(persisted));
});

test('el índice muestra numeración documental sin cambiar la profundidad del árbol interno', () => {
  const { sectionIndex } = client();
  const nodes = [
    { id: 'inicio', parentId: null, name: 'Introducción', title: 'Introducción', kind: 'chapter', number: '1', documentNumber: '' },
    { id: 'docente', parentId: 'b', title: 'Profesores del programa', kind: 'section', number: '2.6.1', documentNumber: '1.6.1' },
  ];
  assert.equal(sectionIndex(nodes, '')[0].number, '');
  assert.equal(sectionIndex(nodes, '1.6.1')[0].depth, 2);
  assert.equal(sectionIndex(nodes, '1.6.1')[0].section.id, 'docente');
});

test('la búsqueda de programas combina texto y tildes sin alterar el nombre visible ni exigir campus', () => {
  const { filterPrograms } = client();
  const programs = [
    { id: 'a', name: 'Ingeniería Ambiental' },
    { id: 'b', name: 'Ingeniería de Sistemas' },
    { id: 'c', name: 'Programa de prueba', code: 'PRUEBA', campus: 'Campus de prueba' },
  ];
  assert.equal(filterPrograms(programs, ' INGENIERIA   sistemas ').map(value => value.name).join(), 'Ingeniería de Sistemas');
  assert.equal(filterPrograms(programs, 'ingenieria').length, 2);
  assert.equal(filterPrograms(programs, '  ').length, 3);
  assert.equal(filterPrograms(programs, 'sin resultados').length, 0);
});

test('los detalles siempre muestran versión documental y distinguen falta de vigencia y de año del informe', () => {
  const { macroDetails, reportTiming } = client();
  const details = macroDetails({
    year: 2025, sectionCount: 186, validity: null, applicationStatus: 'unconfirmed',
    source: 'Documento 2025.docx', normativeReference: 'Referencia de origen',
  });
  assert.match(details, /Versión documental: 2025/);
  assert.match(details, /Vigencia: sin confirmar/);
  assert.match(details, /Estado de aplicación: sin confirmar/);
  assert.match(details, /Documento 2025\.docx/);
  assert.match(details, /Referencia de origen/);
  const historical = macroDetails({ title: 'Título histórico' });
  assert.match(historical, /Versión documental: no registrada/);
  assert.match(historical, /Fuente: no registrada/);
  assert.match(historical, /Estado de aplicación: no registrado/);
  assert.match(reportTiming({ reportYear: 2026, period: '2023–2025' }), /Año del informe: 2026.*Periodo de evaluación: 2023–2025/);
  assert.match(reportTiming({ period: '2026-2' }), /Año del informe: no registrado/);
});

test('el índice conserva la ruta canónica sin devolver las secciones de los ancestros', () => {
  const { sectionIndex } = client();
  const items = sectionIndex([
    { id: 'a', parentId: 'invisible-1', title: 'Aspecto 1', kind: 'aspect', number: '2.1.1', path: 'Resultados › Criterio 1' },
    { id: 'b', parentId: 'invisible-2', title: 'Aspecto 1', kind: 'aspect', number: '2.2.1', path: 'Resultados › Criterio 2' },
  ], 'criterio 2');
  assert.equal(items.length, 1);
  assert.equal(items[0].section.id, 'b');
  assert.equal(items[0].number, '2.2.1');
  assert.equal(items[0].path, 'Resultados › Criterio 2');
});

test('un reintento de alta tras una respuesta perdida conserva la misma clave', async () => {
  const { reportCreator } = client();
  const tries = [];
  let sequence = 0;
  const create = reportCreator(async (action, payload) => {
    assert.equal(action, 'createReport');
    tries.push(payload.requestId);
    if (tries.length === 1) throw Error('respuesta perdida');
    return { id: 'informe' };
  }, () => `uuid-${++sequence}`);
  await assert.rejects(create({ title: 'Prueba' }), /respuesta perdida/);
  assert.equal((await create({ title: 'Prueba' })).id, 'informe');
  await create({ title: 'Prueba' });
  assert.deepEqual(tries, ['uuid-1', 'uuid-1', 'uuid-2']);
});

test('el reintento compara cadenas recortadas sin cambiar el payload enviado', async () => {
  const requests = [];
  let sequence = 0;
  const create = client().reportCreator(async (_, payload) => {
    requests.push({ ...payload });
    if (requests.length === 1) throw Error('respuesta perdida');
    return { id: 'informe' };
  }, () => `uuid-${++sequence}`);
  const first = { programId: 'programa-1', macrostructureId: 'alta-2025', title: 'Informe', period: '2026-2' };
  const retry = Object.freeze({
    period: '2026-2 ', title: 'Informe ', macrostructureId: ' alta-2025', programId: ' programa-1 '
  });
  await assert.rejects(create(first), /respuesta perdida/);
  await create(retry);
  assert.deepEqual(requests, [
    { ...first, requestId: 'uuid-1' },
    { ...retry, requestId: 'uuid-1' },
  ]);
});
