const assert = require('node:assert/strict');
const { once } = require('node:events');
const { existsSync, readFileSync } = require('node:fs');
const http = require('node:http');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const src = resolve(__dirname, '../src');
const coordinator = 'coord@example.edu';
const author = 'author@example.edu';
const other = 'other@example.edu';
const roles = { [coordinator]: 'coordinator', [author]: 'contributor', [other]: 'contributor' };
const fixtureCatalog = [{
  id: 'condiciones-2025', title: 'Condiciones 2025', year: 2025, source: 'Fuente ficticia',
  nodes: [
    { id: 'root', parentId: null, title: 'Introducción', kind: 'heading' },
    { id: 'first', parentId: 'root', title: 'Primer apartado', kind: 'section' },
    { id: 'next', parentId: 'root', title: 'Segundo apartado', kind: 'section' }
  ]
}];

function loadContext(globals = {}, files = ['Domain.gs', 'Journal.gs', 'Validation.gs', 'Sheets.gs', 'Documents.gs', 'Code.gs']) {
  const ctx = vm.createContext({ siacCatalog_: () => fixtureCatalog, siacDocumentLayouts_: () => ({}), ...globals });
  for (const file of files) {
    const path = resolve(src, file);
    if (existsSync(path)) vm.runInContext(readFileSync(path, 'utf8'), ctx, { filename: file });
  }
  return ctx;
}

const plain = value => JSON.parse(JSON.stringify(value));

function domain(catalog = fixtureCatalog, actors = roles, programSeed = [], documentLayouts) {
  const ctx = loadContext();
  const events = [];
  let serial = 0;
  const access = {
    actors, catalog, programSeed,
    id: () => `fake-id-${++serial}`, now: () => '2026-11-19T12:00:00.000Z',
    transaction: callback => callback(events, event => events.push(plain(event)))
  };
  return {
    events,
    call(action, payload, email = coordinator) {
      assert.equal(typeof ctx.siacDispatch_, 'function', 'Falta implementar el dominio RPC');
      return plain(ctx.siacDispatch_(action, payload, {
        ...access, email,
        get documentLayouts() { return typeof documentLayouts === 'function' ? documentLayouts() : documentLayouts; }
      }));
    }
  };
}

function success(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}

function error(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message']);
  assert.equal(result.error.code, code);
  assert.ok(result.error.message);
}

const programInput = { code: 'FAC-01', name: 'Programa ficticio', campus: 'Campus de prueba' };
const reportInput = { macrostructureId: 'condiciones-2025', title: 'Informe ficticio', period: '2026-2', reportYear: 2026 };

function newReport(call) {
  const program = success(call('createProgram', programInput));
  assert.deepEqual(program, { id: program.id, ...programInput });
  const report = success(call('createReport', { ...reportInput, programId: program.id }));
  assert.deepEqual(report, { id: report.id, programId: program.id, ...reportInput });
  return { program, report, reportId: report.id };
}

test('list expone el actor y el catálogo sin nodos ni datos iniciales', () => {
  const { call } = domain();
  assert.deepEqual(success(call('list', {})), {
    actor: { email: coordinator, role: 'coordinator' },
    programs: [],
    macrostructures: [{
      id: 'condiciones-2025', title: 'Condiciones 2025', year: 2025,
      source: 'Fuente ficticia', sectionCount: 3
    }],
    reports: [],
    assignees: [author, coordinator, other]
  });
});

test('crear informe copia una jerarquía ordenada y no depende de cambios futuros del catálogo', () => {
  const catalog = plain(fixtureCatalog);
  const { call } = domain(catalog);
  const { program, report, reportId } = newReport(call);
  catalog[0].nodes[1].title = 'Cambio posterior';
  catalog[0].title = 'Otro nombre';
  assert.deepEqual(success(call('getReport', { reportId })), {
    report,
    sections: [
      { ...fixtureCatalog[0].nodes[0], assignee: null, dueDate: null, content: '', revision: 0, number: '1', path: '' },
      { ...fixtureCatalog[0].nodes[1], assignee: null, dueDate: null, content: '', revision: 0, number: '1.1', path: 'Introducción' },
      { ...fixtureCatalog[0].nodes[2], assignee: null, dueDate: null, content: '', revision: 0, number: '1.2', path: 'Introducción' }
    ]
  });
  const listed = success(call('list', {}));
  assert.deepEqual(listed.programs, [program]);
  assert.deepEqual(listed.reports, [report]);
  assert.equal(success(call('draft', { reportId })).macrostructure, 'Condiciones 2025');
});

test('createReport reintenta por UUID y actor, sin escrituras ni exclusividad por título y periodo', () => {
  const catalog = plain(fixtureCatalog);
  const { call, events } = domain(catalog, { ...roles, [other]: 'coordinator' });
  const { id: programId } = success(call('createProgram', programInput));
  const requestId = '123e4567-e89b-42d3-a456-426614174000';
  const input = { ...reportInput, programId, requestId };
  const report = success(call('createReport', input));
  assert.deepEqual(report, { id: report.id, programId, ...reportInput });
  assert.equal(events[1].data.requestId, requestId);
  assert.deepEqual(success(call('createReport', {
    ...input, title: ` ${input.title} `, period: ` ${input.period} `,
    programId: ` ${programId} `, macrostructureId: ` ${input.macrostructureId} `,
    requestId: requestId.toUpperCase()
  })), report);
  error(call('createReport', { ...input, title: 'Otro informe' }), 'CONFLICT');
  error(call('createReport', { ...input, programId: 'ajeno' }), 'CONFLICT');
  assert.equal(events.length, 2);
  const secondActor = success(call('createReport', input, other));
  assert.notEqual(secondActor.id, report.id);
  assert.deepEqual(success(call('createReport', input, other)), secondActor);
  const noKey = { ...reportInput, programId };
  const reports = [report, secondActor, success(call('createReport', noKey)), success(call('createReport', noKey))];
  assert.equal(new Set(reports.map(item => item.id)).size, 4);
  for (const invalid of [null, '', 'uuid', `${requestId}\n`, '123e4567-e89b-42d3-0456-426614174000']) {
    error(call('createReport', { ...input, requestId: invalid }), 'INVALID_INPUT');
  }
  catalog.length = 0;
  assert.deepEqual(success(call('createReport', input)), report);
  assert.equal(events.length, 5);
});

test('getReport distingue Aspecto 1 de ramas distintas sin devolver las secciones de sus ancestros', () => {
  const catalog = plain(fixtureCatalog);
  catalog[0].nodes = [
    { id: 'root', parentId: null, title: 'Capítulo', kind: 'chapter' },
    { id: 'left', parentId: 'root', title: 'Criterio A', kind: 'criterion' },
    { id: 'unassigned', parentId: 'left', title: 'Otro apartado', kind: 'section' },
    { id: 'first', parentId: 'left', title: 'Aspecto 1', kind: 'aspect' },
    { id: 'right', parentId: 'root', title: 'Criterio B', kind: 'criterion' },
    { id: 'next', parentId: 'right', title: 'Aspecto 1', kind: 'aspect' }
  ];
  const { call, events } = domain(catalog);
  const { reportId } = newReport(call);
  for (const [sectionId, assignee] of [['left', other], ['first', author], ['next', author]]) {
    const assigned = success(call('assignSection', { reportId, sectionId, assignee, revision: 0 }));
    assert.equal(Object.hasOwn(assigned, 'number'), false);
    assert.equal(Object.hasOwn(assigned, 'path'), false);
  }
  success(call('saveContent', { reportId, sectionId: 'left', revision: 1, content: 'Texto privado del ancestro' }, other));
  const result = success(call('getReport', { reportId }, author));
  assert.deepEqual(result.sections.map(({ id, title, number, path, assignee }) => ({ id, title, number, path, assignee })), [
    { id: 'first', title: 'Aspecto 1', number: '1.1.2', path: 'Capítulo › Criterio A', assignee: author },
    { id: 'next', title: 'Aspecto 1', number: '1.2.1', path: 'Capítulo › Criterio B', assignee: author }
  ]);
  assert.doesNotMatch(JSON.stringify(result), /Texto privado|other@example\.edu/);
  const all = success(call('getReport', { reportId })).sections;
  assert.deepEqual(all.map(({ number, path }) => [number, path]), [
    ['1', ''], ['1.1', 'Capítulo'], ['1.1.1', 'Capítulo › Criterio A'],
    ['1.1.2', 'Capítulo › Criterio A'], ['1.2', 'Capítulo'], ['1.2.1', 'Capítulo › Criterio B']
  ]);
  assert.doesNotMatch(JSON.stringify(events), /"(number|path)":/);
});

test('un responsable no descubre ni muta programas, informes o secciones ajenos', () => {
  const { call } = domain();
  const { program, report, reportId } = newReport(call);
  error(call('getReport', { reportId }, author), 'NOT_FOUND');
  error(call('createProgram', programInput, author), 'FORBIDDEN');
  error(call('createReport', { ...reportInput, programId: program.id }, author), 'FORBIDDEN');
  error(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }, author), 'FORBIDDEN');
  error(call('saveContent', { reportId, sectionId: 'first', revision: 0, content: 'No' }), 'FORBIDDEN');
  success(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }));
  const assigned = success(call('list', {}, author));
  assert.deepEqual(assigned.actor, { email: author, role: 'contributor' });
  assert.deepEqual(assigned.reports, [report]);
  assert.deepEqual(assigned.programs, [program]);
  assert.deepEqual(assigned.assignees, []);
  assert.deepEqual(success(call('list', {}, other)).reports, []);
  assert.deepEqual(success(call('list', {}, other)).programs, []);
  error(call('getReport', { reportId }, other), 'NOT_FOUND');
  assert.deepEqual(success(call('getReport', { reportId }, author)).sections.map(s => s.id), ['first']);
  error(call('saveContent', { reportId, sectionId: 'next', revision: 0, content: 'No' }, author), 'NOT_FOUND');
  error(call('saveContent', { reportId, sectionId: 'first', revision: 1, content: 'No' }, other), 'NOT_FOUND');
  error(call('draft', { reportId }, author), 'FORBIDDEN');
  success(call('assignSection', { reportId, sectionId: 'first', assignee: coordinator, revision: 1 }));
  error(call('getReport', { reportId }, author), 'NOT_FOUND');
  assert.equal(success(call('saveContent', { reportId, sectionId: 'first', revision: 2, content: 'Sí' })).revision, 3);
});

test('revisión optimista abarca asignaciones y guardados; conserva versiones exactas y quién actuó', () => {
  const { call, events } = domain();
  const { reportId } = newReport(call);
  const assigned = success(call('assignSection', {
    reportId, sectionId: 'first', assignee: author.toUpperCase(), dueDate: '2028-02-29', revision: 0
  }));
  assert.equal(assigned.assignee, author);
  assert.equal(assigned.dueDate, '2028-02-29');
  assert.equal(assigned.revision, 1);
  const firstText = '  = texto literal\r\nsegunda línea\n';
  const saved = success(call('saveContent', { reportId, sectionId: 'first', revision: 1, content: firstText }, author));
  assert.equal(saved.revision, 2);
  assert.equal(saved.content, firstText);
  error(call('assignSection', { reportId, sectionId: 'first', revision: 1, assignee: other }), 'CONFLICT');
  error(call('saveContent', { reportId, sectionId: 'first', revision: 1, content: 'Obsoleto' }, author), 'CONFLICT');
  success(call('saveContent', { reportId, sectionId: 'first', revision: 2, content: 'Versión 2' }, author));
  success(call('assignSection', { reportId, sectionId: 'first', revision: 3, assignee: other, dueDate: '' }));
  assert.deepEqual(success(call('getReport', { reportId }, other)).sections[0], {
    ...fixtureCatalog[0].nodes[1], assignee: other, dueDate: null, revision: 4, content: 'Versión 2',
    number: '1.1', path: 'Introducción'
  });
  assert.deepEqual(events.map(e => e.action),
    ['createProgram', 'createReport', 'assignSection', 'saveContent', 'saveContent', 'assignSection']);
  assert.deepEqual(events.filter(e => e.action === 'saveContent').map(e => [e.actor, e.at, e.data.content]), [
    [{ email: author, role: 'contributor' }, '2026-11-19T12:00:00.000Z', firstText],
    [{ email: author, role: 'contributor' }, '2026-11-19T12:00:00.000Z', 'Versión 2']
  ]);
  assert.equal(new Set(events.map(e => e.id)).size, 6);
});

test('el borrador conserva texto literal y marca pendientes sin declarar aprobación', () => {
  const { call } = domain();
  const { reportId } = newReport(call);
  success(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }));
  const text = 'Contenido & <literal>\nSegunda línea';
  success(call('saveContent', { reportId, sectionId: 'first', revision: 1, content: text }, author));
  const draft = success(call('draft', { reportId }));
  assert.equal(draft.title, 'Informe ficticio');
  assert.equal(draft.program, 'Programa ficticio');
  assert.equal(draft.macrostructure, 'Condiciones 2025');
  assert.equal(draft.period, '2026-2');
  assert.ok(draft.text.startsWith('BORRADOR — NO APROBADO\n'));
  assert.ok(draft.text.includes(text));
  assert.match(draft.text, /Segundo apartado\n\[Sin diligenciar\]/);
  assert.deepEqual(draft.sections, fixtureCatalog[0].nodes.map(node => ({
    ...node, content: node.id === 'first' ? text : ''
  })));
});

test('la guía documental se congela y se ve solo donde se puede leer la sección', () => {
  const catalog = plain(fixtureCatalog);
  catalog[0].normativeReference = 'Referencia normativa ficticia';
  catalog[0].nodes[1].guidance = 'Guía de alcance que no debe aparecer en el borrador';
  const { call } = domain(catalog);
  const { reportId } = newReport(call);
  const assignment = { reportId, sectionId: 'first', assignee: author, revision: 0 };
  success(call('assignSection', assignment));
  catalog[0].nodes[1].guidance = 'Cambio futuro';
  assert.equal(success(call('list', {})).macrostructures[0].normativeReference, 'Referencia normativa ficticia');
  const section = success(call('getReport', { reportId }, author)).sections[0];
  assert.equal(section.guidance, 'Guía de alcance que no debe aparecer en el borrador');
  assert.equal(section.content, '');
  const draft = success(call('draft', { reportId }));
  assert.equal(Object.hasOwn(draft.sections[1], 'guidance'), false);
  assert.equal(draft.text.includes('Guía de alcance'), false);
});

test('valida identidad, acciones, formas, referencias, tamaños, fechas y revisiones antes de persistir', () => {
  const { call, events } = domain();
  const { reportId } = newReport(call);
  error(call('list', {}, 'missing@example.edu'), 'UNAUTHENTICATED');
  error(call('toString', {}), 'INVALID_ACTION');
  error(call('list', []), 'INVALID_INPUT');
  error(call('list', { actor: coordinator }, author), 'INVALID_INPUT');
  error(call('createProgram', { ...programInput, name: '   ' }), 'INVALID_INPUT');
  error(call('createProgram', { ...programInput, code: 'fac-01', name: 'Otro programa' }), 'CONFLICT');
  error(call('createReport', { ...reportInput, programId: 'unknown' }), 'NOT_FOUND');
  const assignment = { reportId, sectionId: 'first', assignee: author, revision: 0 };
  error(call('assignSection', { ...assignment, dueDate: '2026-02-29' }), 'INVALID_INPUT');
  error(call('assignSection', { ...assignment, dueDate: '2026-11-20T00:00:00Z' }), 'INVALID_INPUT');
  error(call('assignSection', { ...assignment, assignee: 'missing@example.edu' }), 'INVALID_INPUT');
  error(call('assignSection', { ...assignment, revision: '0' }), 'INVALID_INPUT');
  assert.equal(events.length, 2);
  success(call('assignSection', assignment));
  const update = { reportId, sectionId: 'first', revision: 1 };
  error(call('saveContent', { ...update, content: 'x'.repeat(6001) }, author), 'INVALID_INPUT');
  error(call('saveContent', { ...update, content: ['texto'] }, author), 'INVALID_INPUT');
  assert.equal(events.length, 3);
  success(call('saveContent', { ...update, content: '' }, author));
});

test('el límite de eventos del piloto bloquea las nuevas mutaciones pero permite leer el registro', () => {
  const { call, events } = domain();
  for (let i = 0; i < 2000; i++) {
    events.push({
      v: 1, id: `audit-${i}`, action: 'createProgram', at: '2026-11-19T12:00:00.000Z',
      actor: { email: coordinator, role: 'coordinator' },
      data: { id: `program-${i}`, code: `FAC-${i}`, name: 'Nombre ficticio', campus: 'Campus ficticio' }
    });
  }
  assert.equal(success(call('list', {})).programs.length, 2000);
  error(call('createProgram', programInput), 'LIMIT_REACHED');
  assert.equal(events.length, 2000);
});

function gas({ actor = coordinator, properties = {}, locked = false, catalog = fixtureCatalog, programSeed = [],
  documentLayouts = {}, failWrite = {} } = {}) {
  const sheetId = 'sample_spreadsheet_id_only_for_tests';
  const config = { SIAC_SPREADSHEET_ID: sheetId, SIAC_ACTORS_JSON: JSON.stringify(roles), ...properties };
  const calls = [];
  const rows = [];
  let pending;
  let serial = 0;
  let acquired = false;
  const mustHold = () => assert.equal(acquired, true, 'El acceso a Sheets requiere ScriptLock');
  const sheet = {
    getLastRow() { mustHold(); return rows.length; },
    getLastColumn() { mustHold(); return Math.max(0, ...rows.map(row => row.length)); },
    getRange(start, column, length, width) {
      mustHold();
      assert.equal(start, 1);
      assert.equal(column, 1);
      return {
        getValues() {
          mustHold();
          return rows.slice(0, length).map(row => Array.from({ length: width }, (_, i) => row[i] ?? ''));
        }
      };
    },
    appendRow(row) {
      mustHold();
      assert.equal(pending, undefined, 'Se permite una sola fila por mutación');
      assert.ok(row.every(cell => cell.startsWith('{') && cell.length < 50000));
      calls.push('append');
      if (failWrite.append) {
        failWrite.append = false;
        throw new Error('append interrumpido antes de escribir');
      }
      pending = [...row];
    }
  };
  const ctx = loadContext({
    siacCatalog_: () => catalog,
    siacProgramSeed_: () => programSeed,
    siacDocumentLayouts_: () => documentLayouts,
    Session: {
      getActiveUser: () => ({ getEmail: () => actor }),
      getEffectiveUser() { assert.fail('La identidad efectiva no identifica al visitante'); }
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => config[key] ?? null }) },
    LockService: {
      getScriptLock: () => ({
        tryLock(milliseconds) {
          calls.push('tryLock');
          assert.ok(milliseconds > 0 && milliseconds <= 10000);
          if (locked || acquired) return false;
          acquired = true;
          return true;
        },
        releaseLock() {
          mustHold();
          assert.equal(pending, undefined, 'flush debe ejecutarse antes de liberar el lock');
          calls.push('release');
          acquired = false;
        }
      })
    },
    SpreadsheetApp: {
      openById(id) {
        mustHold();
        calls.push('open');
        assert.equal(id, sheetId);
        return { getSheetByName: name => name === 'SIAC_EVENTS' ? sheet : null };
      },
      flush() {
        mustHold();
        assert.ok(pending);
        calls.push('flush');
        rows.push(pending);
        pending = undefined;
        if (failWrite.flush) {
          failWrite.flush = false;
          throw new Error('flush interrumpido después de escribir');
        }
      }
    },
    Utilities: { getUuid: () => `gas-id-${++serial}` },
    HtmlService: {
      createTemplateFromFile(name) {
        assert.equal(name, 'Index');
        return { evaluate: () => ({
          addMetaTag(name, value) { return { [name]: value }; }
        }) };
      },
      createHtmlOutputFromFile(name) { return { getContent: () => `<${name}>` }; }
    }
  });
  return {
    ctx, calls, rows,
    call(action, payload) {
      assert.equal(typeof ctx.rpc, 'function', 'Falta implementar la entrada RPC de Apps Script');
      return plain(ctx.rpc(action, payload));
    },
    callAs(action, payload, email = actor) {
      return plain(ctx.siacDispatch_(action, payload, {
        email, catalog, actors: roles, programSeed, documentLayouts,
        id: () => `gas-id-${++serial}`, now: () => '2026-11-19T12:00:00.000Z',
        transaction: work => ctx.siacSheetsTransaction_(sheetId, work)
      }));
    }
  };
}

test('GAS cierra antes de Sheets sin identidad o con propiedades no válidas', () => {
  for (const invalid of [gas({ actor: '' }), gas({ actor: 'unknown@example.edu' })]) {
    error(invalid.call('list', {}), 'UNAUTHENTICATED');
    assert.deepEqual(invalid.calls, []);
  }
  for (const properties of [
    { SIAC_SPREADSHEET_ID: null },
    { SIAC_SPREADSHEET_ID: 'https://docs.google.com/anything' },
    { SIAC_ACTORS_JSON: '{malformado' },
    { SIAC_ACTORS_JSON: JSON.stringify({ ...roles, 'coord@EXAMPLE.edu': 'coordinator' }) },
    { SIAC_ACTORS_JSON: JSON.stringify({ ...roles, 'coordinacion@example.test': 'coordinator' }) },
    { SIAC_ACTORS_JSON: JSON.stringify({ [author]: 'contributor' }) },
    { SIAC_ACTORS_JSON: JSON.stringify({ [author]: 'admin' }) }
  ]) {
    const invalid = gas({ properties });
    error(invalid.call('list', {}), 'CONFIG_ERROR');
    assert.deepEqual(invalid.calls, []);
  }
});

test('GAS adquiere el lock para leer y confirma un solo evento JSON por mutación antes de liberarlo', () => {
  const { call, calls, rows } = gas();
  const program = success(call('createProgram', { ...programInput, name: '=literal' }));
  assert.deepEqual(calls, ['tryLock', 'open', 'append', 'flush', 'release']);
  assert.equal(rows.length, 1);
  const event = JSON.parse(rows[0][0]);
  assert.equal(event.data.name, '=literal');
  assert.equal(event.actor.email, coordinator);
  assert.equal(event.action, 'createProgram');
  assert.ok(event.at);
  assert.ok(event.id);
  assert.deepEqual(success(call('list', {})).programs, [program]);
  assert.deepEqual(calls.slice(5), ['tryLock', 'open', 'release']);
  rows.push(['contenido inesperado']);
  error(call('list', {}), 'INTERNAL');
  assert.deepEqual(calls.slice(-3), ['tryLock', 'open', 'release']);
});

test('GAS permite snapshots mayores a una celda con una única escritura de fila', () => {
  const catalog = plain(fixtureCatalog);
  const guidance = '"\\Á😀'.repeat(15000);
  catalog[0].nodes[1].guidance = guidance;
  const { call, calls, rows } = gas({ catalog });
  const { reportId } = newReport(call);
  assert.equal(rows.length, 2);
  assert.ok(rows[1].length > 1);
  assert.deepEqual(calls.slice(-5), ['tryLock', 'open', 'append', 'flush', 'release']);
  assert.equal(success(call('getReport', { reportId })).sections[1].guidance, guidance);
  rows[1].pop();
  error(call('getReport', { reportId }), 'INTERNAL');
});

test('GAS no vuelve a escribir ni hace flush al recuperar un alta idempotente del registro', () => {
  const { call, calls, rows } = gas();
  const { id: programId } = success(call('createProgram', programInput));
  const payload = { ...reportInput, programId, requestId: 'af9aa34e-9217-40d3-ab1a-b0401670f3e2' };
  const report = success(call('createReport', payload));
  assert.equal(JSON.parse(rows[1][0]).data.requestId, payload.requestId);
  const previousCalls = calls.length;
  assert.deepEqual(success(call('createReport', payload)), report);
  assert.deepEqual(calls.slice(previousCalls), ['tryLock', 'open', 'release']);
  assert.equal(rows.length, 2);
});

test('GAS falla sin tocar Sheets cuando ya hay otra transacción bajo el lock', () => {
  const { call, rows, calls } = gas({ locked: true });
  error(call('createProgram', programInput), 'BUSY');
  assert.deepEqual(rows, []);
  assert.deepEqual(calls, ['tryLock']);
});

test('GAS sirve Index con meta viewport e inclusiones privadas cerradas al conjunto acordado', () => {
  const { ctx } = gas();
  assert.equal(typeof ctx.doGet, 'function', 'Falta implementar la entrada HTML de Apps Script');
  assert.equal(ctx.doGet().viewport, 'width=device-width, initial-scale=1');
  assert.equal(ctx.include_('Styles'), '<Styles>');
  assert.equal(ctx.include_('Client'), '<Client>');
  assert.throws(() => ctx.include_('anything'));
});

async function local(t, options = {}) {
  const script = resolve(__dirname, '../scripts/dev.cjs');
  assert.ok(existsSync(script), 'Falta implementar el servidor local');
  const { createDemoServer } = require(script);
  const assets = {
    'Index.html': "<head><?!= include_('Styles'); ?></head><body><?!= include_('Client'); ?></body>",
    'Styles.html': '<style>p::before{content:"$&"}</style>',
    'Client.html': '<script>/* cliente compartido */</script>'
  };
  const server = createDemoServer({ catalog: fixtureCatalog, readHtml: name => assets[name], ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  async function call(action, payload, actor) {
    const response = await fetch(`${origin}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, ...(actor ? { 'X-SIAC-Demo-Actor': actor } : {}) },
      body: JSON.stringify({ action, payload })
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { origin, port, call, assets };
}

test('Node sirve exactamente Index con los dos fragmentos e interpreta la identidad solo en el adaptador demo', async t => {
  const { origin, call, assets } = await local(t);
  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.equal(await page.text(), `<head>${assets['Styles.html']}</head><body>${assets['Client.html']}</body>`);
  assert.deepEqual(success(await call('list', {})).actor, { email: 'coordinacion@example.test', role: 'coordinator' });
  for (const actor of ['responsable@example.test', 'colaborador@example.test']) {
    assert.deepEqual(success(await call('list', {}, actor)).actor, { email: actor, role: 'contributor' });
    error(await call('createProgram', programInput, actor), 'FORBIDDEN');
  }
  error(await call('list', {}, coordinator), 'UNAUTHENTICATED');
});

test('Node rechaza orígenes ajenos, Host sin loopback, cuerpos inválidos y accesos fuera de la ruta', async t => {
  const { origin, port } = await local(t);
  const validBody = JSON.stringify({ action: 'list', payload: {} });
  for (const [headers, body, status, code] of [
    [{ Origin: 'https://example.test' }, validBody, 403, 'FORBIDDEN_ORIGIN'],
    [{ Origin: 'null' }, validBody, 403, 'FORBIDDEN_ORIGIN'],
    [{ 'Sec-Fetch-Site': 'cross-site' }, validBody, 403, 'FORBIDDEN_ORIGIN'],
    [{ 'Content-Type': 'text/plain' }, validBody, 415, 'UNSUPPORTED_MEDIA_TYPE'],
    [{}, '{', 400, 'INVALID_INPUT'],
    [{}, JSON.stringify({ action: 'list', payload: {}, actor: coordinator }), 400, 'INVALID_INPUT'],
    [{}, JSON.stringify({ a: 'x'.repeat(64 * 1024) }), 413, 'PAYLOAD_TOO_LARGE']
  ]) {
    const response = await fetch(`${origin}/api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body
    });
    assert.equal(response.status, status);
    error(await response.json(), code);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  }
  const independentHost = await new Promise((resolveResponse, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/api', method: 'POST',
      headers: { Host: `alias.example.test:${port}`, 'Content-Type': 'application/json' }
    }, response => {
      response.resume();
      resolveResponse(response.statusCode);
    });
    req.on('error', reject);
    req.end(validBody);
  });
  assert.equal(independentHost, 403);
  assert.equal((await fetch(`${origin}/api`)).status, 405);
  assert.equal((await fetch(`${origin}/src/Sheets.gs`)).status, 404);
});

test('Node conserva solo un guardado cuando dos peticiones compiten por la misma revisión', async t => {
  const { call } = await local(t);
  const program = success(await call('createProgram', programInput));
  const { id: reportId } = success(await call('createReport', { ...reportInput, programId: program.id }));
  const actor = 'responsable@example.test';
  const sectionId = 'first';
  success(await call('assignSection', { reportId, sectionId, assignee: actor, revision: 0 }));
  const save = content => call('saveContent', { reportId, sectionId, revision: 1, content }, actor);
  const results = await Promise.all([save('Edición A'), save('Edición B')]);
  const winners = results.filter(result => result.ok);
  assert.equal(winners.length, 1);
  error(results.find(result => !result.ok), 'CONFLICT');
  const { sections } = success(await call('getReport', { reportId }, actor));
  assert.equal(sections[0].revision, 2);
  assert.equal(sections[0].content, winners[0].data.content);
});

test('alta manual admite programa solo con nombre y mantiene el catálogo limitado a informes asignados', () => {
  const { call } = domain();
  const additional = { name: 'Programa adicional' };
  error(call('createProgram', additional, author), 'FORBIDDEN');
  const program = success(call('createProgram', additional));
  assert.deepEqual(program, { id: program.id, ...additional });
  const blank = success(call('createProgram', { name: 'Otro programa adicional', code: '', campus: '  ' }));
  assert.equal(blank.code ?? '', '');
  assert.equal(blank.campus ?? '', '');
  assert.deepEqual(success(call('list', {})).programs, [program, blank]);
  assert.deepEqual(success(call('list', {}, author)).programs, []);

  const { id: reportId } = success(call('createReport', { ...reportInput, programId: program.id }));
  success(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }));
  assert.deepEqual(success(call('list', {}, author)).programs, [program]);
});

test('alta manual comprueba antes el nombre equivalente y luego el par código/campus', () => {
  const { call, events } = domain();
  error(call('createProgram', {}), 'INVALID_INPUT');
  success(call('createProgram', { ...programInput, name: 'Ingeniería de Sistemas' }));
  const sameName = call('createProgram', { ...programInput, name: '  ＩＮＧＥＮＩＥＲＩ\u0301Ａ  DE   sistemas  ' });
  error(sameName, 'CONFLICT');
  assert.match(sameName.error.message, /nombre/i);
  const samePair = call('createProgram', { ...programInput, name: 'Informática', code: 'fac-01' });
  error(samePair, 'CONFLICT');
  assert.match(samePair.error.message, /código y campus/i);
  error(call('createProgram', { name: 'Otro programa', code: null }), 'INVALID_INPUT');
  assert.equal(events.length, 1);
});

const sampleSeed = [
  { id: 'prog-ac01', name: 'Ingeniería de Sistemas' },
  { id: 'prog-ac02', name: 'Enfermería' },
  { id: 'prog-ac03', name: 'Contaduría Pública' }
];

test('syncPrograms solo incorpora faltantes y su replay preserva programas e informes aunque cambie la semilla', () => {
  const seed = plain(sampleSeed);
  const { call, events } = domain(fixtureCatalog, roles, seed);
  const manual = success(call('createProgram', { ...programInput, name: '  Ingenieria  de sistemas  ' }));
  const report = success(call('createReport', { ...reportInput, programId: manual.id }));
  const history = plain(events);

  error(call('syncPrograms', {}, author), 'FORBIDDEN');
  error(call('syncPrograms', {}, 'missing@example.edu'), 'UNAUTHENTICATED');
  error(call('syncPrograms', { programs: [] }), 'INVALID_INPUT');
  assert.deepEqual(success(call('list', {})).programs, [manual]);
  assert.deepEqual(events, history);
  assert.deepEqual(success(call('syncPrograms', {})), { added: 2, existing: 1 });
  assert.equal(events.length, 3);
  assert.deepEqual(events.slice(0, 2), history);
  assert.equal(events[2].action, 'syncPrograms');
  assert.equal(events[2].actor.email, coordinator);
  assert.deepEqual(success(call('syncPrograms', {})), { added: 0, existing: 3 });
  assert.equal(events.length, 3);

  const imported = success(call('createReport', { ...reportInput, programId: 'prog-ac02' }));
  seed.splice(0, seed.length, { id: 'prog-ac04', name: 'Medicina' });
  assert.deepEqual(success(call('list', {})).programs, [manual, ...sampleSeed.slice(1)]);
  assert.deepEqual(success(call('getReport', { reportId: report.id })).report, report);
  assert.deepEqual(success(call('getReport', { reportId: imported.id })).report, imported);
  assert.equal(success(call('draft', { reportId: imported.id })).program, 'Enfermería');
  assert.deepEqual(success(call('syncPrograms', {})), { added: 1, existing: 0 });
  assert.deepEqual(success(call('list', {})).programs, [manual, ...sampleSeed.slice(1), ...seed]);
});

test('syncPrograms detecta una colisión de ID sin sobrescribir ni persistir un lote parcial', () => {
  const seed = plain(sampleSeed);
  const { call, events } = domain(fixtureCatalog, roles, seed);
  success(call('syncPrograms', {}));
  const saved = plain(events);
  seed.splice(0, seed.length,
    { id: 'prog-ac04', name: 'Medicina' },
    { id: 'prog-ac02', name: 'Derecho' });
  error(call('syncPrograms', {}), 'CONFLICT');
  assert.deepEqual(events, saved);
  assert.deepEqual(success(call('list', {})).programs, sampleSeed);
});

test('syncPrograms deduplica los nombres normalizados dentro del mismo lote', () => {
  const seed = [sampleSeed[1], { id: 'prog-a100', name: '  ENFERMERI\u0301A  ' }];
  const { call, events } = domain(fixtureCatalog, roles, seed);
  assert.deepEqual(success(call('syncPrograms', {})), { added: 1, existing: 1 });
  assert.deepEqual(success(call('list', {})).programs, [sampleSeed[1]]);
  assert.equal(events.length, 1);
});

test('GAS sincroniza explícitamente con una sola fila y no escribe al repetir ni al listar', () => {
  const seed = plain(sampleSeed);
  const { call, rows, calls } = gas({ programSeed: seed });
  const manual = success(call('createProgram', programInput));
  const oldRow = plain(rows[0]);
  const start = calls.length;
  assert.deepEqual(success(call('list', {})).programs, [manual]);
  assert.deepEqual(calls.slice(start), ['tryLock', 'open', 'release']);
  assert.deepEqual(success(call('syncPrograms', {})), { added: 3, existing: 0 });
  assert.deepEqual(calls.slice(-5), ['tryLock', 'open', 'append', 'flush', 'release']);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], oldRow);
  assert.deepEqual(success(call('syncPrograms', {})), { added: 0, existing: 3 });
  assert.deepEqual(calls.slice(-3), ['tryLock', 'open', 'release']);
  assert.equal(rows.length, 2);
  seed.length = 0;
  assert.deepEqual(success(call('list', {})).programs, [manual, ...sampleSeed]);

  const unprivileged = gas({ actor: author, programSeed: sampleSeed });
  error(unprivileged.call('syncPrograms', {}), 'FORBIDDEN');
  assert.deepEqual(unprivileged.calls, []);
});

test('Node local sincroniza antes de servir y un catálogo de pruebas sin semilla permanece vacío', async t => {
  const injected = await local(t, { programSeed: sampleSeed });
  assert.deepEqual(success(await injected.call('list', {})).programs, sampleSeed);
  assert.deepEqual(success(await injected.call('syncPrograms', {})), { added: 0, existing: 3 });
  assert.deepEqual(success(await injected.call('list', {}, 'responsable@example.test')).programs, []);
  const empty = await local(t);
  assert.deepEqual(success(await empty.call('list', {})).programs, []);
});

test('Node por defecto carga los programas de referencia y permite iniciar un informe con uno de ellos', async t => {
  const { call } = await local(t, { catalog: undefined });
  const { programs } = success(await call('list', {}));
  assert.equal(programs.length, 21);
  assert.equal(programs[0].name, 'Administración de Empresas');
  assert.deepEqual(Object.keys(programs[0]).sort(), ['id', 'name']);
  assert.deepEqual(success(await call('syncPrograms', {})), { added: 0, existing: 21 });
  const report = success(await call('createReport', {
    ...reportInput, programId: programs[0].id, reportYear: 2028
  }));
  assert.equal(report.macrostructure.year, 2025);
  assert.equal(report.macrostructure.applicationStatus, 'unconfirmed');
  assert.equal(report.macrostructure.validity, null);
  assert.equal(report.reportYear, 2028);
});

const version2025 = {
  id: 'condiciones-2025', title: 'Versión documental original', year: 2025,
  source: 'Documento fuente.docx', applicationStatus: 'unconfirmed', validity: null,
  normativeReference: 'Referencia usada en la versión original'
};

test('confirma metadatos de la versión y congela año de informe, periodo y metadatos al crear', () => {
  const catalog = [{ ...version2025, nodes: fixtureCatalog[0].nodes }];
  const { call, events } = domain(catalog);
  assert.deepEqual(success(call('list', {})).macrostructures, [{ ...version2025, sectionCount: 3 }]);
  const program = success(call('createProgram', programInput));
  const payload = { ...reportInput, programId: program.id, reportYear: 2028, period: '2027-2 / 2029-1' };
  const request = { ...payload, requestId: '123e4567-e89b-42d3-a456-426614174000' };
  const report = success(call('createReport', request));
  assert.deepEqual(report, { id: report.id, ...payload, macrostructure: version2025 });
  assert.deepEqual(events[1].data.report.macrostructure, version2025);

  catalog[0].year = 2029;
  catalog[0].title = 'Versión posterior';
  catalog[0].source = 'Documento posterior.docx';
  catalog[0].applicationStatus = 'confirmed';
  catalog[0].validity = 'Vigencia posterior';
  delete catalog[0].normativeReference;
  assert.deepEqual(success(call('getReport', { reportId: report.id })).report, report);
  assert.deepEqual(success(call('list', {})).reports, [report]);
  const draft = success(call('draft', { reportId: report.id }));
  assert.equal(draft.macrostructure, version2025.title);
  assert.match(draft.text, /^Versión documental: 2025$/m);
  assert.match(draft.text, /^Fuente: Documento fuente\.docx$/m);
  assert.match(draft.text, /^Vigencia: sin confirmar$/m);
  assert.match(draft.text, /^Estado de aplicación: sin confirmar$/m);
  assert.match(draft.text, /^Año del informe: 2028$/m);
  assert.match(draft.text, /^Periodo: 2027-2 \/ 2029-1$/m);
  assert.doesNotMatch(draft.text, /Versión posterior|Vigencia posterior|Documento posterior/);
  catalog.length = 0;
  assert.deepEqual(success(call('createReport', request)), report);
  assert.equal(events.length, 2);
});

test('una alta nueva exige año entero de cuatro dígitos y su reintento no puede omitirlo', () => {
  const { call, events } = domain();
  const program = success(call('createProgram', programInput));
  const { macrostructureId, title, period } = reportInput;
  const missingYear = { macrostructureId, title, period, programId: program.id };
  const withKey = { ...missingYear, requestId: '123e4567-e89b-42d3-a456-426614174000' };
  error(call('createReport', missingYear), 'INVALID_INPUT');
  error(call('createReport', withKey), 'INVALID_INPUT');
  for (const reportYear of [999, 10000, 2026.25, '2026', null]) {
    error(call('createReport', { ...withKey, reportYear }), 'INVALID_INPUT');
  }
  assert.equal(events.length, 1);
  const explicit = { ...withKey, reportYear: 2026 };
  const report = success(call('createReport', explicit));
  assert.deepEqual(success(call('createReport', explicit)), report);
  error(call('createReport', { ...explicit, reportYear: 2028 }), 'CONFLICT');
  error(call('createReport', withKey), 'CONFLICT');
  assert.equal(events.length, 2);
});

function insertLegacyReport(events) {
  const programId = 'programa-historico';
  const fields = {
    programId, macrostructureId: 'condiciones-2025', title: 'Informe histórico', period: '2026-2'
  };
  const requestId = '123e4567-e89b-42d3-a456-426614174001';
  const report = { id: 'informe-historico', ...fields };
  const macrostructureTitle = 'Título registrado en el alta histórica';
  const audit = { v: 1, at: '2026-10-01T12:00:00.000Z', actor: { email: coordinator, role: 'coordinator' } };
  events.push(
    { ...audit, id: 'audit-programa-historico', action: 'createProgram', data: { id: programId, ...programInput } },
    {
      ...audit, id: 'audit-informe-historico', action: 'createReport',
      data: { report, macrostructureTitle, nodes: plain(fixtureCatalog[0].nodes), requestId }
    }
  );
  return { report, macrostructureTitle, request: { ...fields, requestId } };
}

test('reintento histórico v1 sin año recupera solo la misma alta con actor, UUID y payload coincidentes', () => {
  const { call, events } = domain([], { ...roles, [other]: 'coordinator' });
  const { report, request } = insertLegacyReport(events);
  const saved = plain(events);
  assert.deepEqual(success(call('list', {})).reports, [report]);
  const retry = success(call('createReport', { ...request, requestId: request.requestId.toUpperCase() }));
  assert.deepEqual(retry, report);
  assert.equal(Object.hasOwn(retry, 'reportYear'), false);
  error(call('createReport', { ...request, title: 'Otro informe' }), 'CONFLICT');
  error(call('createReport', { ...request, reportYear: 2026 }), 'CONFLICT');
  error(call('createReport', request, other), 'INVALID_INPUT');
  assert.deepEqual(events, saved);
});

test('un informe histórico muestra solo su origen registrado y distingue los datos faltantes sin consultar el catálogo', () => {
  const catalog = [{ ...version2025, nodes: fixtureCatalog[0].nodes }];
  const { call, events } = domain(catalog);
  const { report, macrostructureTitle } = insertLegacyReport(events);
  const reportId = report.id;
  const saved = plain(events);
  const detail = success(call('getReport', { reportId })).report;
  assert.deepEqual(detail, {
    ...report, macrostructure: { id: report.macrostructureId, title: macrostructureTitle }
  });
  assert.equal(Object.hasOwn(detail, 'reportYear'), false);
  const draft = success(call('draft', { reportId }));
  assert.equal(draft.macrostructure, macrostructureTitle);
  assert.equal(Object.hasOwn(draft, 'reportYear'), false);
  assert.match(draft.text, /^Versión documental: no registrada$/m);
  assert.match(draft.text, /^Fuente: no registrada$/m);
  assert.match(draft.text, /^Vigencia: no registrada$/m);
  assert.match(draft.text, /^Estado de aplicación: no registrado$/m);
  assert.match(draft.text, /^Año del informe: no registrado$/m);
  assert.match(draft.text, /^Periodo: 2026-2$/m);
  assert.doesNotMatch(draft.text, /Documento fuente\.docx|Versión documental original/);
  catalog.length = 0;
  assert.deepEqual(success(call('getReport', { reportId })).report, detail);
  assert.deepEqual(success(call('draft', { reportId })), draft);
  assert.deepEqual(events, saved);
});

const materialsTable = { id: 'tbl-a', title: 'Indicadores ficticios', headers: ['Indicador', 'Resultado'] };
const secondMaterialsTable = { id: 'tbl-b', title: 'Segundo indicador', headers: ['Indicador'] };
const catalogLayout = () => ({
  'condiciones-2025': {
    root: { number: '' },
    first: { number: '4.1', tables: [plain(materialsTable), plain(secondMaterialsTable)] }
  }
});

test('documentModel toma el número fuente, no repite prefijos y conserva posición, profundidad y tablas vacías', () => {
  const documentLayouts = catalogLayout();
  const template = { ...version2025, nodes: plain(fixtureCatalog[0].nodes) };
  template.nodes[1].title = '4.1. Primer apartado';
  // The position is the captured order, even when a parent appears later in the snapshot.
  template.nodes = [template.nodes[1], template.nodes[0], template.nodes[2]];
  const { call, events } = domain([template], roles, [], documentLayouts);
  const { id: programId } = success(call('createProgram', programInput));
  const { id: reportId } = success(call('createReport', { ...reportInput, programId, reportYear: 2028 }));
  const detail = success(call('getReport', { reportId }));
  assert.deepEqual(detail.sections.map(section => [section.id, section.number]), [
    ['first', '1.1'], ['root', '1'], ['next', '1.2']
  ]);
  assert.deepEqual(detail.sections[0].tableTemplates, [materialsTable, secondMaterialsTable]);
  assert.equal(Object.hasOwn(detail.sections[1], 'tableTemplates'), false);
  assert.equal(Object.hasOwn(detail.sections[2], 'tableTemplates'), false);
  assert.deepEqual(events[1].data.documentLayout, documentLayouts['condiciones-2025']);

  documentLayouts['condiciones-2025'].first.number = '9';
  documentLayouts['condiciones-2025'].first.tables[0].headers.push('Columna posterior');
  delete documentLayouts['condiciones-2025'];
  template.year = 2029;
  template.source = 'No es la fuente congelada';
  assert.deepEqual(success(call('documentModel', { reportId })), {
    title: reportInput.title, program: programInput.name, macrostructure: version2025.title,
    documentYear: 2025, source: version2025.source, reportYear: 2028, period: '2026-2',
    status: 'BORRADOR — NO APROBADO',
    sections: [
      {
        id: 'first', parentId: 'root', number: '4.1', depth: 1, title: '4.1. Primer apartado',
        heading: '4.1. Primer apartado', kind: 'section', responsible: null, dueDate: null, content: '',
        incomplete: true, tables: [
          { ...materialsTable, rows: [], incomplete: true }, { ...secondMaterialsTable, rows: [], incomplete: true }
        ], references: []
      },
      {
        id: 'root', parentId: null, number: '', depth: 0, title: 'Introducción', heading: 'Introducción',
        kind: 'heading', responsible: null, dueDate: null, content: '', incomplete: true, tables: [], references: []
      },
      {
        id: 'next', parentId: 'root', number: '1.2', depth: 1, title: 'Segundo apartado',
        heading: '1.2 Segundo apartado', kind: 'section', responsible: null, dueDate: null,
        content: '', incomplete: true, tables: [], references: []
      }
    ]
  });
});

test('getReport distingue número documental vacío del número canónico sin modificar la jerarquía', () => {
  const { call } = domain(fixtureCatalog, roles, [], catalogLayout());
  const { reportId } = newReport(call);
  const [root, first, next] = success(call('getReport', { reportId })).sections;
  assert.equal(root.number, '1');
  assert.equal(root.documentNumber, '');
  assert.equal(first.number, '1.1');
  assert.equal(first.documentNumber, '4.1');
  assert.equal(first.parentId, 'root');
  assert.equal(next.number, '1.2');
  assert.equal(Object.hasOwn(next, 'documentNumber'), false);
});

test('las tablas ancladas se editan solo por el dueño e imprimen filas y faltantes en el orden de su ancla', () => {
  const table = (id, anchorId) => ({ id, title: `Tabla ficticia ${id}`, headers: ['Valor'],
    ...(anchorId ? { anchorId } : {}) });
  const rootTables = [table('t010', 'next'), table('t007', 'next')];
  const firstTable = table('t001', 'next');
  const nextTable = table('t004');
  const documentLayouts = {
    'condiciones-2025': {
      root: { tables: rootTables }, first: { tables: [firstTable] }, next: { tables: [nextTable] }
    }
  };
  const { call, events } = domain(fixtureCatalog, roles, [], documentLayouts);
  const { reportId } = newReport(call);
  for (const [sectionId, assignee] of [['root', author], ['first', author], ['next', other]]) {
    success(call('assignSection', { reportId, sectionId, assignee, revision: 0 }));
    success(call('saveContent', { reportId, sectionId, content: 'Contenido ficticio', revision: 1 }, assignee));
  }
  const authorSections = success(call('getReport', { reportId }, author)).sections;
  assert.deepEqual(authorSections.map(section => section.tableTemplates), [rootTables, [firstTable]]);
  const otherSections = success(call('getReport', { reportId }, other)).sections;
  assert.deepEqual(otherSections.map(section => [section.id, section.tableTemplates]), [['next', [nextTable]]]);

  const save = (sectionId, templateId, value, assignee, revision = 2) => call('saveMaterials', {
    reportId, sectionId, revision, tables: [{ templateId, rows: [[value]] }], references: []
  }, assignee);
  const count = events.length;
  error(save('first', 't001', 'No autorizado', other), 'NOT_FOUND');
  error(save('next', 't001', 'Ancla sin permiso de material', other), 'INVALID_INPUT');
  assert.equal(events.length, count);

  success(save('root', 't007', 'Fila raíz', author));
  success(save('first', 't001', 'Fila propietaria', author));
  success(save('next', 't004', 'Fila local', other));
  const model = success(call('documentModel', { reportId }));
  assert.deepEqual(model.sections.map(section => [section.id, section.incomplete]), [
    ['root', false], ['first', false], ['next', true]
  ]);
  assert.deepEqual(model.sections[0].tables, []);
  assert.deepEqual(model.sections[1].tables, []);
  assert.deepEqual(model.sections[2].tables, [
    { ...table('t001'), rows: [['Fila propietaria']], incomplete: false },
    { ...nextTable, rows: [['Fila local']], incomplete: false },
    { ...table('t007'), rows: [['Fila raíz']], incomplete: false },
    { ...table('t010'), rows: [], incomplete: true }
  ]);
  const lookup = success(call('getReport', { reportId }, author)).sections[1];
  assert.deepEqual(lookup.tables, [{ templateId: 't001', rows: [['Fila propietaria']] }]);
  assert.doesNotMatch(JSON.stringify(success(call('getReport', { reportId }, other))), /Fila propietaria/);
});

test('documentModel deja el orden de inserción de tablas sin ancla explícita', () => {
  const tables = ['t012', 't003'].map(id => ({ id, title: id, headers: ['Valor'] }));
  const layouts = { 'condiciones-2025': { first: { tables } } };
  const { call } = domain(fixtureCatalog, roles, [], layouts);
  const { reportId } = newReport(call);
  const model = success(call('documentModel', { reportId }));
  assert.deepEqual(model.sections[1].tables.map(table => table.id), ['t012', 't003']);
});

test('un ancla debe resolver una sección del informe tanto al crear como al releer el snapshot', () => {
  const layouts = catalogLayout();
  const table = layouts['condiciones-2025'].first.tables[0];
  const { call, events } = domain(fixtureCatalog, roles, [], layouts);
  const { id: programId } = success(call('createProgram', programInput));
  for (const anchorId of [null, 1, '', 'otra-seccion']) {
    table.anchorId = anchorId;
    error(call('createReport', { ...reportInput, programId }), 'INTERNAL');
    assert.equal(events.length, 1);
  }
  table.anchorId = 'next';
  const { id: reportId } = success(call('createReport', { ...reportInput, programId }));
  events[1].data.documentLayout.first.tables[0].anchorId = 'otra-seccion';
  error(call('getReport', { reportId }), 'INTERNAL');
  error(call('documentModel', { reportId }), 'INTERNAL');
});

test('documentModel legado usa solo estructura por ID exacto sin inventar año, fuente ni metadatos', () => {
  const layouts = catalogLayout();
  // Historical layouts can contain sections not captured in this particular event.
  layouts['condiciones-2025'].unrecorded = { number: '9.9' };
  layouts['condiciones-2026'] = { root: { number: '99' }, next: { tables: [secondMaterialsTable] } };
  const { call, events } = domain([{ ...version2025, nodes: fixtureCatalog[0].nodes }], roles, [], layouts);
  const { report, macrostructureTitle } = insertLegacyReport(events);
  const reportId = report.id;
  const details = success(call('getReport', { reportId }));
  assert.deepEqual(details.sections[1].tableTemplates, [materialsTable, secondMaterialsTable]);
  assert.equal(Object.hasOwn(details.sections[2], 'tableTemplates'), false);
  const model = success(call('documentModel', { reportId }));
  assert.equal(model.documentYear, null);
  assert.equal(model.source, null);
  assert.equal(model.reportYear, null);
  assert.equal(model.macrostructure, macrostructureTitle);
  assert.deepEqual(model.sections.map(({ id, number, heading }) => [id, number, heading]), [
    ['root', '', 'Introducción'], ['first', '4.1', '4.1 Primer apartado'], ['next', '1.2', '1.2 Segundo apartado']
  ]);
  success(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }));
  success(call('saveMaterials', {
    reportId, sectionId: 'first', revision: 1, tables: [{ templateId: 'tbl-a', rows: [['A', '1']] }], references: []
  }, author));
  assert.deepEqual(success(call('documentModel', { reportId })).sections[1].tables[0],
    { ...materialsTable, rows: [['A', '1']], incomplete: false });
});

test('primer saveMaterials legado congela el layout en el mismo evento y list sobrevive sin catálogo', () => {
  const layouts = catalogLayout();
  const catalog = [{ ...version2025, nodes: fixtureCatalog[0].nodes }];
  let unavailable = false;
  const { call, events } = domain(catalog, roles, [], () => {
    if (unavailable) throw new Error('Catálogo documental retirado');
    return layouts;
  });
  const { report } = insertLegacyReport(events);
  const { id: reportId } = report;
  const location = { reportId, sectionId: 'first' };
  success(call('assignSection', { ...location, assignee: author, revision: 0 }));
  const tables = [{ templateId: 'tbl-a', rows: [['A', '1']] }];
  const payload = { ...location, revision: 1, tables, references: [{ title: 'Acta textual' }] };
  const previous = plain(events);
  const save = success(call('saveMaterials', payload, author));
  assert.equal(events.length, previous.length + 1);
  assert.deepEqual(events.slice(0, -1), previous);
  assert.deepEqual(events.at(-1).data.documentLayout, layouts['condiciones-2025']);
  assert.equal(Object.hasOwn(save, 'documentLayout'), false);

  const details = success(call('getReport', { reportId }, author));
  const model = success(call('documentModel', { reportId }));
  assert.doesNotMatch(JSON.stringify(details), /"documentLayout":/);
  assert.doesNotMatch(JSON.stringify(model), /"documentLayout":/);
  assert.equal(model.documentYear, null);
  assert.equal(model.source, null);

  layouts['condiciones-2025'].first.number = '8';
  layouts['condiciones-2025'].first.tables[0].headers.pop();
  assert.deepEqual(success(call('list', {}, author)).reports, [report]);
  assert.deepEqual(success(call('getReport', { reportId }, author)), details);
  assert.deepEqual(success(call('documentModel', { reportId })), model);
  delete layouts['condiciones-2025'];
  catalog.length = 0;
  assert.deepEqual(success(call('list', {}, author)).reports, [report]);
  assert.deepEqual(success(call('getReport', { reportId }, author)), details);
  assert.deepEqual(success(call('documentModel', { reportId })), model);

  unavailable = true;
  assert.deepEqual(success(call('list', {}, author)).reports, [report]);
  assert.deepEqual(success(call('getReport', { reportId }, author)), details);
  assert.deepEqual(success(call('documentModel', { reportId })), model);
  error(call('saveMaterials', { ...payload, revision: 2, documentLayout: {} }, author), 'INVALID_INPUT');
  assert.equal(success(call('saveMaterials', { ...payload, revision: 2 }, author)).revision, 3);
  assert.equal(Object.hasOwn(events.at(-1).data, 'documentLayout'), false);
});

test('replay legado exige un único layout válido al guardar materiales por primera vez', () => {
  const { call, events } = domain(fixtureCatalog, roles, [], catalogLayout());
  const { report: { id: reportId } } = insertLegacyReport(events);
  const location = { reportId, sectionId: 'first' };
  success(call('assignSection', { ...location, assignee: author, revision: 0 }));
  const payload = { ...location, revision: 1, tables: [], references: [{ title: 'Acta textual' }] };
  success(call('saveMaterials', payload, author));
  success(call('saveMaterials', { ...payload, revision: 2 }, author));
  const history = plain(events);
  for (const corrupt of [
    current => { delete current[3].data.documentLayout; },
    current => { current[3].data.documentLayout = null; },
    current => { current[3].data.documentLayout.foreign = { number: '1' }; },
    current => { current[3].data.extra = true; },
    current => { current[4].data.documentLayout = {}; }
  ]) {
    const current = plain(history);
    corrupt(current);
    events.splice(0, events.length, ...current);
    error(call('list', {}, author), 'INTERNAL');
    error(call('documentModel', { reportId }), 'INTERNAL');
    assert.deepEqual(events, current);
  }
});

test('saveMaterials conserva texto y tablas en un evento y comparte revisión con contenido y asignación', () => {
  const layouts = catalogLayout();
  const { call, events } = domain(fixtureCatalog, roles, [], layouts);
  const { reportId } = newReport(call);
  const location = { reportId, sectionId: 'first' };
  success(call('assignSection', { ...location, assignee: author, dueDate: '2026-11-26', revision: 0 }));
  success(call('saveContent', { ...location, content: 'Texto original', revision: 1 }, author));
  const tables = [
    { templateId: 'tbl-b', rows: [['Dato']] },
    { templateId: 'tbl-a', rows: [['=texto & comparación < 4', ' 42\r\n']] }
  ];
  const references = [
    { title: 'Acta en papel' }, { title: 'Archivo', url: 'https://example.edu/a?q=datos&n=2#parte' }
  ];
  const draft = success(call('draft', { reportId }));
  const data = success(call('saveMaterials', { ...location, revision: 2, tables, references }, author));
  assert.equal(data.revision, 3);
  assert.equal(data.content, 'Texto original');
  assert.equal(events.length, 5);
  assert.deepEqual(events[4], {
    v: 1, id: events[4].id, at: '2026-11-19T12:00:00.000Z',
    actor: { email: author, role: 'contributor' }, action: 'saveMaterials',
    data: { ...location, revision: 3, tables, references }
  });
  delete layouts['condiciones-2025'];
  const detail = success(call('getReport', { reportId }, author)).sections[0];
  assert.deepEqual(detail.references, references);
  assert.deepEqual(detail.tables, tables);
  assert.equal(detail.revision, 3);
  const section = success(call('documentModel', { reportId })).sections[1];
  assert.equal(section.content, 'Texto original');
  assert.equal(section.responsible, author);
  assert.equal(section.dueDate, '2026-11-26');
  assert.deepEqual(section.tables, [
    { ...materialsTable, rows: tables[1].rows, incomplete: false },
    { ...secondMaterialsTable, rows: tables[0].rows, incomplete: false }
  ]);
  assert.deepEqual(section.references, references);
  assert.equal(section.incomplete, false);
  assert.deepEqual(success(call('draft', { reportId })), draft);
  error(call('saveContent', { ...location, revision: 2, content: 'obsoleto' }, author), 'CONFLICT');
  error(call('assignSection', { ...location, revision: 2, assignee: other }), 'CONFLICT');
  const replacement = [{ templateId: 'tbl-b', rows: [[' ']] }];
  success(call('saveMaterials', { ...location, revision: 3, tables: replacement, references: [] }, author));
  const updated = success(call('documentModel', { reportId })).sections[1];
  assert.deepEqual(updated.references, []);
  assert.deepEqual(updated.tables, [
    { ...materialsTable, rows: [], incomplete: true },
    { ...secondMaterialsTable, rows: [[' ']], incomplete: true }
  ]);
  assert.equal(updated.incomplete, true);
});

test('saveMaterials aplica permisos cruzados y no filtra referencias de secciones o informes ajenos', () => {
  const { call, events } = domain(fixtureCatalog, roles, [], catalogLayout());
  const { program, reportId } = newReport(call);
  const otherReport = success(call('createReport', { ...reportInput, programId: program.id })).id;
  success(call('assignSection', { reportId, sectionId: 'first', assignee: author, revision: 0 }));
  success(call('assignSection', { reportId, sectionId: 'next', assignee: other, revision: 0 }));
  success(call('assignSection', { reportId: otherReport, sectionId: 'first', assignee: other, revision: 0 }));
  const payload = {
    reportId, sectionId: 'first', revision: 1, tables: [],
    references: [{ title: 'Referencia privada', url: 'https://example.edu/privada' }]
  };
  const history = plain(events);
  error(call('saveMaterials', payload, other), 'NOT_FOUND');
  error(call('saveMaterials', { ...payload, sectionId: 'next' }, author), 'NOT_FOUND');
  error(call('saveMaterials', { ...payload, reportId: otherReport }, author), 'NOT_FOUND');
  error(call('saveMaterials', payload), 'FORBIDDEN');
  error(call('saveMaterials', payload, 'unknown@example.edu'), 'UNAUTHENTICATED');
  error(call('documentModel', { reportId }, author), 'FORBIDDEN');
  error(call('documentModel', { reportId: otherReport }, author), 'FORBIDDEN');
  assert.deepEqual(events, history);
  success(call('saveMaterials', payload, author));
  assert.deepEqual(success(call('getReport', { reportId }, author)).sections[0].references, payload.references);
  assert.doesNotMatch(JSON.stringify(success(call('getReport', { reportId }, other))), /privada/i);
  assert.doesNotMatch(JSON.stringify(success(call('getReport', { reportId: otherReport }, other))), /privada/i);
});

test('saveMaterials rechaza estructuras, anchos, enlaces inseguros y listas no acotadas sin escribir', () => {
  const { call, events } = domain(fixtureCatalog, roles, [], catalogLayout());
  const { reportId } = newReport(call);
  const location = { reportId, sectionId: 'first' };
  success(call('assignSection', { ...location, assignee: author, revision: 0 }));
  const table = { templateId: 'tbl-a', rows: [['A', 'B']] };
  const payload = { ...location, revision: 1, tables: [table], references: [] };
  const history = plain(events);
  for (const invalid of [
    { tables: undefined }, { references: undefined }, { tables: {} },
    { tables: [table, table] }, { tables: [{ ...table, templateId: 'tbl-foreign' }] },
    { tables: [{ ...table, headers: ['client'] }] },
    { tables: [{ ...table, rows: [['A']] }] }, { tables: [{ ...table, rows: [['A', 'B', 'C']] }] },
    { tables: [{ ...table, rows: [['A', 1]] }] }, { tables: [{ ...table, rows: Array(1) }] },
    { tables: [{ ...table, rows: [[, 'B']] }] },
    { tables: [{ ...table, rows: [['A\x00', 'B']] }] },
    { tables: [{ ...table, rows: Array.from({ length: 1001 }, () => ['A', 'B']) }] },
    { tables: [{ ...table, rows: [['A'.repeat(10001), 'B']] }] },
    { tables: [{ ...table, rows: Array.from({ length: 9 }, () => ['漢'.repeat(1000), '漢'.repeat(1000)]) }] },
    { references: [{ title: ' ' }] }, { references: [{ title: 'A', extension: true }] },
    { references: Array.from({ length: 101 }, () => ({ title: 'A' })) },
    ...['javascript:alert(1)', 'http://example.edu', 'https://', '//example.edu', 'https://?query',
      'https://example.edu\\no', 'https://e xample.edu', 'https://example.edu:70000/path',
      'https://@example.edu', 'https://a%2fb.example.edu', 'https://example.edu/%x'].map(url => ({
      references: [{ title: 'Referencia inválida', url }]
    }))
  ]) error(call('saveMaterials', { ...payload, ...invalid }, author), 'INVALID_INPUT');
  assert.deepEqual(events, history);
  error(call('saveMaterials', { ...payload, revision: 0 }, author), 'CONFLICT');
  assert.deepEqual(events, history);
});

test('el replay falla cerrado ante materiales o un descriptor congelado corruptos', () => {
  const { call, events } = domain(fixtureCatalog, roles, [], catalogLayout());
  const { reportId } = newReport(call);
  const location = { reportId, sectionId: 'first' };
  success(call('assignSection', { ...location, assignee: author, revision: 0 }));
  success(call('saveMaterials', {
    ...location, revision: 1, tables: [{ templateId: 'tbl-a', rows: [['A', 'B']] }],
    references: [{ title: 'Acta textual' }]
  }, author));
  const history = plain(events);
  for (const corrupt of [
    current => current[1].data.documentLayout.first.tables[0].headers.pop(),
    current => { current[1].data.documentLayout.root.number = null; },
    current => { current[1].data.documentLayout.foreign = { number: '5' }; },
    current => { current[1].data.documentLayout = null; },
    current => { current[3].data.tables[0].rows = [['mal ancho']]; },
    current => { current[3].data.tables[0].templateId = 'ajeno'; },
    current => { current[3].data.references[0].url = 'javascript:alert(1)'; },
    current => { current[3].data.references[0].extra = 'no se acepta'; },
    current => { current[3].data.content = 'no se acepta'; },
    current => { current[3].data.revision = 3; },
    current => { current[3].actor.email = other; }
  ]) {
    const current = plain(history);
    corrupt(current);
    events.splice(0, events.length, ...current);
    error(call('getReport', { reportId }), 'INTERNAL');
    error(call('documentModel', { reportId }), 'INTERNAL');
    error(call('assignSection', { ...location, assignee: other, revision: 2 }), 'INTERNAL');
    assert.deepEqual(events, current);
  }
});

function sheetMaterials({ callAs }) {
  const { reportId } = newReport(callAs);
  const location = { reportId, sectionId: 'first' };
  success(callAs('assignSection', { ...location, assignee: author, revision: 0 }));
  return { ...location, revision: 1, tables: [{ templateId: 'tbl-a', rows: [['Dato', '=Literal']] }],
    references: [{ title: 'Acta en papel' }] };
}

test('Sheets: append de materiales que falla antes de escribir permite repetir la misma revisión', () => {
  const failWrite = {};
  const store = gas({ documentLayouts: catalogLayout(), failWrite });
  const { callAs, calls, rows } = store;
  const payload = sheetMaterials(store);
  const savedRows = plain(rows);
  failWrite.append = true;
  error(callAs('saveMaterials', payload, author), 'INTERNAL');
  assert.deepEqual(calls.slice(-4), ['tryLock', 'open', 'append', 'release']);
  assert.deepEqual(rows, savedRows);
  assert.equal(success(callAs('getReport', { reportId: payload.reportId }, author)).sections[0].revision, 1);
  assert.equal(success(callAs('saveMaterials', payload, author)).revision, 2);
  assert.deepEqual(calls.slice(-5), ['tryLock', 'open', 'append', 'flush', 'release']);
  assert.deepEqual(rows.slice(0, 3), savedRows);
  assert.equal(rows.length, 4);
  assert.deepEqual(success(callAs('documentModel', { reportId: payload.reportId })).sections[1].tables[0].rows,
    [['Dato', '=Literal']]);
});

test('Sheets: flush ambiguo de materiales ya escritos se reconoce en replay y bloquea reintento obsoleto', () => {
  const failWrite = {};
  const store = gas({ documentLayouts: catalogLayout(), failWrite });
  const { callAs, calls, rows } = store;
  const payload = sheetMaterials(store);
  failWrite.flush = true;
  error(callAs('saveMaterials', payload, author), 'INTERNAL');
  assert.deepEqual(calls.slice(-5), ['tryLock', 'open', 'append', 'flush', 'release']);
  assert.equal(rows.length, 4);
  const written = plain(rows);
  error(callAs('saveMaterials', payload, author), 'CONFLICT');
  assert.deepEqual(calls.slice(-3), ['tryLock', 'open', 'release']);
  assert.deepEqual(rows, written);
  const recovered = success(callAs('getReport', { reportId: payload.reportId }, author)).sections[0];
  assert.equal(recovered.revision, 2);
  assert.deepEqual(recovered.tables, payload.tables);
  const model = success(callAs('documentModel', { reportId: payload.reportId }));
  assert.deepEqual(model.sections[1].tables[0], { ...materialsTable, rows: [['Dato', '=Literal']], incomplete: false });
  assert.deepEqual(model.sections[1].references, payload.references);
});

test('Sheets no intenta una segunda fila durante la misma transacción con append fallido', () => {
  const failWrite = { append: true };
  const { ctx, calls, rows } = gas({ failWrite });
  const event = { v: 1, id: 'e', action: 'createProgram', at: '2026-11-19T12:00:00.000Z',
    actor: { email: coordinator, role: 'coordinator' }, data: { id: 'p', name: 'Programa ficticio' } };
  assert.throws(() => ctx.siacSheetsTransaction_('sample_spreadsheet_id_only_for_tests', (_, append) => {
    assert.throws(() => append(event), /antes de escribir/);
    append(event);
  }), /Solo se permite un evento/);
  assert.deepEqual(calls, ['tryLock', 'open', 'append', 'release']);
  assert.deepEqual(rows, []);
});
