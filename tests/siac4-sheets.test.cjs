const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const legacy = 'SIAC_EVENTS';
const tail = 'SIAC_EVENTS_V4';
const head = 'SIAC_V4_HEAD';
const email = 'coord@example.test';
const actor = { email, role: 'coordinator' };
const at = '2026-11-19T12:00:00.000Z';
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));
const program = i => ({
  v: 1, id: uuid(i + 50000), at, actor, action: 'createProgram', data: { name: `Programa ${i}`, id: uuid(i) }
});
const sheet = (sheetId, title, rows = [], rowCount = 3000, columnCount = 26) => ({
  properties: { sheetId, title, sheetType: 'GRID', gridProperties: { rowCount, columnCount } }, rows
});

// Test double below the adapter: atomic batch, positive unique metadata IDs,
// sparse grid cells with Sheets' ExtendedValue types, freshly serialized reads.
function fixture(prefix = []) {
  const config = { spreadsheetId: 'spreadsheet-test', journalId: 'pilot-isolated-test' };
  const ownsId = id => assert.equal(id, config.spreadsheetId);
  const columns = s => Math.max(0, ...s.rows.map(row => row?.length ?? 0));
  const find = name => store.sheets.find(s => s.properties.title === name);
  let store = { sheets: [sheet(5, legacy), sheet(7, 'Otros datos')], developerMetadata: [] };
  const io = { batches: [], reads: 0, acquires: 0, releases: 0, failure: undefined, locked: false };
  const apply = batch => {
    const draft = plain(store);
    for (const r of batch.requests) {
      if (r.addSheet) {
        const { properties } = r.addSheet;
        assert(!draft.sheets.some(s => s.properties.title === properties.title ||
          s.properties.sheetId === properties.sheetId));
        draft.sheets.push({ properties: { sheetType: 'GRID', ...properties }, rows: [] });
      } else if (r.createDeveloperMetadata) {
        const { developerMetadata: md } = r.createDeveloperMetadata;
        assert(md.metadataId > 0 && Number.isInteger(md.metadataId));
        assert(!draft.developerMetadata.some(m => m.metadataId === md.metadataId), 'duplicate metadata ID');
        assert.deepEqual(md.location, { spreadsheet: true });
        draft.developerMetadata.push(md);
      } else if (r.updateCells) {
        const { start, rows, fields } = r.updateCells;
        assert.equal(fields, 'userEnteredValue');
        const target = draft.sheets.find(s => s.properties.sheetId === start.sheetId);
        assert.notEqual(target.properties.title, legacy, 'el prefijo es de solo lectura');
        assert(start.rowIndex >= 0 && start.rowIndex + rows.length <= target.properties.gridProperties.rowCount);
        rows.forEach((row, j) => {
          const k = start.rowIndex + j;
          target.rows[k] ??= [];
          row.values.forEach(({ userEnteredValue: val }, n) => {
            assert.equal(typeof val.stringValue, 'string');
            const col = (start.columnIndex ?? 0) + n;
            assert(col < target.properties.gridProperties.columnCount);
            target.rows[k][col] = val.stringValue;
          });
        });
      } else assert.fail('solicitud de batch no reconocida');
    }
    store = draft;
  };
  const vmContext = vm.createContext({
    LockService: { getScriptLock: () => ({
      tryLock(ms) {
        assert(ms > 0 && ms <= 5000);
        if (io.locked || io.busy) return false;
        io.locked = true;
        io.acquires++;
        return true;
      },
      releaseLock() { assert(io.locked); io.locked = false; io.releases++; }
    }) },
    SpreadsheetApp: { openById(id) {
      ownsId(id);
      assert(io.locked);
      const wrapper = s => ({
        getSheetId: () => s.properties.sheetId,
        getName: () => s.properties.title,
        getLastRow: () => s.rows.length,
        getLastColumn: () => columns(s),
        getMaxRows: () => s.properties.gridProperties.rowCount,
        getMaxColumns: () => s.properties.gridProperties.columnCount
      });
      return {
        getSheets: () => store.sheets.map(wrapper),
        getSheetByName: name => find(name) ? wrapper(find(name)) : null
      };
    } },
    Sheets: { Spreadsheets: {
      get(id, options) {
        ownsId(id);
        assert(io.locked);
        io.reads++;
        if (io.failRead) throw new Error('sin lectura');
        if (!options.ranges) {
          return plain({ spreadsheetId: id, sheets: store.sheets.map(({ properties }) => ({ properties })) });
        }
        assert.match(options.fields, /userEnteredValue/);
        const column = text => [...text].reduce((n, ch) => n * 26 + ch.charCodeAt() - 64, 0);
        return plain({
          spreadsheetId: id,
          developerMetadata: store.developerMetadata,
          sheets: options.ranges.map(range => {
            const [name, a1] = range.split('!');
            const s = find(name);
            assert(s, `Rango sin pestaña: ${range}`);
            const m = a1?.match(/^A(\d+):([A-Z]+)(\d+)$/);
            if (a1) assert(m, a1);
            const startRow = m ? Number(m[1]) - 1 : 0;
            const endRow = m ? Number(m[3]) : s.properties.gridProperties.rowCount;
            const maxCol = m ? column(m[2]) : s.properties.gridProperties.columnCount;
            assert(endRow <= s.properties.gridProperties.rowCount && maxCol <= s.properties.gridProperties.columnCount);
            return {
              properties: s.properties,
              data: [{ startRow, startColumn: 0, rowData: s.rows.slice(startRow, endRow)
                .map(row => ({
                  values: (row ?? []).slice(0, maxCol).map(cell => cell === '' || cell == null ? {} : {
                    userEnteredValue: typeof cell === 'string' ? { stringValue: cell } : cell
                  })
                }))
              }]
            };
          })
        });
      },
      batchUpdate(batch, id) {
        ownsId(id);
        assert(io.locked);
        batch = plain(batch);
        io.batches.push(batch);
        const fault = io.failure;
        io.failure = undefined;
        if (fault === 'before') throw new Error('batch no aplicado');
        if (fault === 'late') {
          io.deliverLate = () => apply(batch);
          throw new Error('batch todavía no aplicado');
        }
        apply(batch);
        if (fault === 'after-unreadable') io.failRead = true;
        if (fault === 'after' || fault === 'after-unreadable') throw new Error('acuse perdido');
        return { spreadsheetId: id, replies: batch.requests.map(() => ({})) };
      }
    } },
    Utilities: {
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      computeDigest: (alg, text, charset) => {
        assert.equal(alg, 'SHA_256');
        assert.equal(charset, 'UTF_8');
        return [...createHash('sha256').update(text).digest()].map(n => n < 128 ? n : n - 256);
      }
    }
  });
  for (const file of ['Validation.gs', 'Journal.gs', 'Domain.gs', 'Documents.gs', 'Workflow.gs', 'Sheets.gs', 'WorkspaceSheets.gs']) {
    const path = join(__dirname, '..', 'src', file);
    if (file === 'WorkspaceSheets.gs' && !existsSync(path)) continue;
    vm.runInContext(readFileSync(path, 'utf8'), vmContext, { filename: file });
  }
  find(legacy).rows = prefix.map(event => plain(vmContext.siacEventToRow_(event)));
  const api = (name, ...args) => {
    assert.equal(typeof vmContext[name], 'function', `Falta la entrada ${name}`);
    return vmContext[name](...args);
  };
  const initialize = (opts = config) => api('siacWorkspaceInitializeJournal_', opts);
  const transaction = (work, opts = config) => api('siacWorkspaceSheetsTransaction_', opts, work);
  let n = 100000;
  const context = {
    actors: { [email]: 'coordinator', 'review@example.test': 'contributor' },
    email, transaction, id: () => uuid(n++), now: () => at,
    workflowPolicy: { separateDuties: false, allowCoassignment: true, requiredSectionIds: [] },
    catalog: [{ id: 'example', title: 'Versión sintética', nodes: [
      { id: 'a', parentId: null, title: 'Sección A', kind: 'section' }
    ] }],
    deriveEvidenceStorageId: () => 'a'.repeat(64)
  };
  const dispatch = (action, payload, extra) => plain(api('siacDispatch_', action, payload, { ...context, ...extra }));
  const internal = (name, args, extra) => plain(api(name, ...args, { ...context, ...extra }));
  return { config, io, find, api, initialize, transaction, dispatch, internal, context,
    metadata: () => store.developerMetadata, addSheet: name => store.sheets.push(sheet(8, name)) };
}

const pass = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
};
const fails = (result, code) => assert.equal(result.error?.code, code, JSON.stringify(result));
const code = (code) => error => error.code === code;
const codecRow = (f, event) => plain(f.api('siacEventToRow_', event));
const rowBytes = cells => Buffer.byteLength(JSON.stringify(cells));
const recordInto = (f, events) => (action, payload, options) => pass(f.dispatch(action, payload, {
  ...options, transaction: work => work(events, event => events.push(plain(event)))
}));

// Load a synthetic persisted suffix without running O(n²) replay over
// thousands of setup transactions. Build its wire format and hashes here,
// independently of the adapter's writer; the adapter must replay it normally.
function seedCommittedTail(f, events) {
  const state = JSON.parse(f.find(head).rows[0][0]);
  assert.equal(state.count, state.baseCount);
  f.find(tail).rows = events.map(event => {
    const cells = codecRow(f, event);
    const encoded = JSON.stringify(cells);
    const bytes = Buffer.byteLength(encoded);
    const ordinal = ++state.count;
    state.bytes += bytes;
    state.digest = createHash('sha256').update(`${state.digest}:${ordinal}:${encoded}`).digest('hex');
    f.metadata().push({
      metadataId: 1900000000 + ordinal, metadataKey: 'siac4', location: { spreadsheet: true }, visibility: 'DOCUMENT'
    });
    return [String(ordinal), String(bytes), state.digest, ...cells];
  });
  f.find(head).rows[0][0] = JSON.stringify(state);
}

test('lectura sin inicializar no crea pestañas; inicializar dos veces no reescribe el prefijo ni la cabeza', () => {
  const f = fixture([program(1)]);
  const before = plain(f.find(legacy));
  assert.throws(() => f.transaction(() => assert.fail('callback sin sellar')), /inicializ/);
  assert.equal(f.io.batches.length, 0);
  assert.equal(f.find(tail), undefined);
  f.initialize();
  const sealed = plain(f.find(head));
  f.initialize();
  assert.equal(f.io.batches.length, 1);
  assert.deepEqual(f.find(legacy), before);
  assert.deepEqual(f.find(head), sealed);
  assert.deepEqual(plain(f.transaction(events => events)), [program(1)]);
  assert.equal(f.io.acquires, f.io.releases);
});

test('rechaza un prefijo con hueco, evento inválido, fórmulas o pestaña V4 preexistente parcial', () => {
  for (const change of [
    f => { f.find(legacy).rows[0] = []; },
    f => { f.find(legacy).rows[0] = ['{"v":9}']; },
    f => { f.find(legacy).rows[0] = [{ formulaValue: '=TRUE()' }]; },
    f => { f.find(legacy).rows[1] = f.find(legacy).rows[0]; },
    f => f.addSheet(tail)
  ]) {
    const f = fixture([program(1), program(2)]);
    change(f);
    assert.throws(f.initialize, /integridad|pestañas/i);
    assert.equal(f.io.batches.length, 0);
    assert.equal(f.io.acquires, f.io.releases);
  }
});

test('vive el cruce 1999/2000/2001 en la continuación, legado y Node mantienen el límite de 2000', () => {
  const prefix = Array.from({ length: 1999 }, (_, i) => program(i + 1));
  const f = fixture(prefix);
  f.initialize();
  const alternate = { transaction: work => work(prefix, event => prefix.push(event)) };
  pass(f.dispatch('createProgram', { name: 'Otro 1999' }, alternate));
  fails(f.dispatch('createProgram', { name: 'Otro 2000' }, alternate), 'LIMIT_REACHED');
  pass(f.dispatch('createProgram', { name: 'Llegó a 2000' }));
  fails(f.dispatch('createProgram', { name: 'V4 excede el default' }), 'LIMIT_REACHED');
  pass(f.dispatch('createProgram', { name: 'Llegó a 2001' }, { eventCapacity: 3000 }));
  assert.equal(f.find(legacy).rows.length, 1999);
  assert.equal(f.find(tail).rows.length, 2);
  assert.equal(f.transaction(events => events.length), 2001);
  assert.throws(() => f.transaction(() => {}, { ...f.config, eventCapacity: 3001 }), /configuraci/i);
});

test('un evento v2 sellado o reenviado conserva su recibo aunque la capacidad se haya alcanzado', () => {
  const f = fixture();
  f.initialize();
  const create = pass(f.dispatch('createProgram', { name: 'Uno' }));
  const report = pass(f.dispatch('createReport', { programId: create.id,
    macrostructureId: 'example', title: 'Informe', period: '2026', reportYear: 2026 }));
  const payload = { reportId: report.id, reviewerEmail: 'review@example.test', operationId: uuid(20) };
  f.io.failure = 'after';
  const original = pass(f.dispatch('workflowActivate', payload));
  const batches = f.io.batches.length;
  assert.deepEqual(pass(f.dispatch('workflowActivate', payload, { eventCapacity: 3 })), original);
  assert.equal(f.io.batches.length, batches);
  const clone = fixture(plain(f.transaction(events => events)));
  clone.initialize();
  assert.deepEqual(pass(clone.dispatch('workflowActivate', payload, { eventCapacity: 3 })), original);
  assert.equal(clone.find(tail).rows.length, 0);
});

test('el sello conserva celdas fragmentadas y proyecta un historial mixto v1/v2 sin cambiar identidad ni recibos', () => {
  const f = fixture();
  const reviewer = 'review@example.test';
  const author = 'author@example.test';
  f.context.actors[author] = 'contributor';
  const guidance = 'Guía sintética á 😃\n'.repeat(240);
  f.context.catalog[0].nodes = Array.from({ length: 13 }, (_, i) => ({
    id: `s${i}`, parentId: i ? 's0' : null, title: `Sección ${i}`, kind: 'section', guidance
  }));
  const captured = [];
  const record = recordInto(f, captured);
  const programId = record('createProgram', { name: 'Programa con informe legado' }).id;
  const reportId = record('createReport', {
    programId, macrostructureId: 'example', title: 'Informe mixto', period: '2026', reportYear: 2026
  }).id;
  const sectionId = 's0';
  record('assignSection', { reportId, sectionId, assignee: author, revision: 0 });
  record('saveContent', { reportId, sectionId, revision: 1, content: 'Texto histórico' }, { email: author });
  const activation = { reportId, reviewerEmail: reviewer, operationId: uuid(31) };
  const { editionId } = record('workflowActivate', activation);
  record('workflowTransition', {
    reportId, editionId, expectedRevision: 0, operationId: uuid(32), transition: 'submit'
  }, { email: author });
  const validation = { reportId, editionId, expectedRevision: 1, operationId: uuid(33), transition: 'validate' };
  const originalReceipt = record('workflowTransition', validation, { email: reviewer });
  const originalView = record('workflowGet', { reportId });
  assert.deepEqual(captured.map(event => event.v), [1, 1, 1, 1, 2, 2, 2]);
  const originalRows = captured.map(event => codecRow(f, event));
  assert(originalRows[1].length > 1, 'el alta del informe histórico debe usar varias celdas');
  f.find(legacy).rows = plain(originalRows);

  const sealed = f.initialize();
  assert.equal(sealed.baseCount, captured.length);
  assert.deepEqual(f.find(legacy).rows, originalRows);
  assert.deepEqual(plain(f.transaction(events => events)), captured);
  assert.deepEqual(pass(f.dispatch('workflowGet', { reportId })), originalView);
  assert.equal(originalView.revision, 2);
  assert.deepEqual(originalView.editions[0].decisions, [{ transition: 'validate', actor: reviewer, at }]);
  const archived = pass(f.dispatch('workflowReadEdition', { reportId, editionId }));
  assert.equal(archived.editionId, editionId);
  assert.equal(archived.sections.find(section => section.id === sectionId).content, 'Texto histórico');
  const live = pass(f.dispatch('getReport', { reportId }));
  assert.equal(live.report.id, reportId);
  assert.equal(live.sections.find(section => section.id === sectionId).revision, 2);

  const approved = pass(f.dispatch('workflowTransition', {
    reportId, editionId, expectedRevision: 2, operationId: uuid(34), transition: 'approve'
  }));
  assert.equal(approved.revision, 3);
  assert.equal(approved.editionId, editionId);
  assert.equal(approved.state, 'Aprobado');
  assert.deepEqual(pass(f.dispatch('workflowTransition', validation, { email: reviewer })), originalReceipt);
  assert.deepEqual(pass(f.dispatch('workflowGet', { reportId })).editions[0].decisions, [
    { transition: 'validate', actor: reviewer, at },
    { transition: 'approve', actor: email, at }
  ]);
  const reopened = plain(f.transaction(events => events));
  assert.deepEqual(reopened.slice(0, -1).map(event => event.id), captured.map(event => event.id));
  assert(!captured.some(event => event.id === reopened.at(-1).id));
  assert.equal(reopened.at(-1).data.command.operationId, uuid(34));
  assert.deepEqual(f.find(legacy).rows, originalRows);
  assert.equal(f.find(tail).rows.length, 1);
  assert.equal(f.io.batches.length, 2);
});

test('2999→3000 confirma un evento; a capacidad solo deja leer o recuperar un recibo sin otro batch', () => {
  const f = fixture();
  const captured = [];
  const record = recordInto(f, captured);
  const programId = record('createProgram', { name: 'Programa del último evento' }).id;
  const reportId = record('createReport', {
    programId, macrostructureId: 'example', title: 'Informe de frontera', period: '2026', reportYear: 2026
  }).id;
  f.find(legacy).rows = [...captured, ...Array.from({ length: 1998 }, (_, i) => program(i + 1))]
    .map(event => codecRow(f, event));
  assert.equal(f.initialize().baseCount, 2000);
  seedCommittedTail(f, Array.from({ length: 999 }, (_, i) => program(i + 1999)));
  assert.equal(f.transaction(events => events.length), 2999);
  const v4 = { eventCapacity: 3000 };
  const activation = { reportId, reviewerEmail: 'review@example.test', operationId: uuid(70) };
  const receipt = pass(f.dispatch('workflowActivate', activation, v4));
  const batches = f.io.batches.length;
  assert.equal(batches, 2);
  assert.equal(f.find(tail).rows.at(-1)[0], '3000');

  fails(f.dispatch('createProgram', { name: 'Evento 3001' }, v4), 'LIMIT_REACHED');
  assert.throws(() => f.transaction((_, append) => append(program(3100))), code('LIMIT_REACHED'));
  assert.deepEqual(pass(f.dispatch('workflowActivate', activation, v4)), receipt);
  assert.equal(f.transaction(events => events.length), 3000);
  assert.equal(f.io.batches.length, batches);
});

test('un append histórico v1 no inventa recibo ni pierde el conflicto de revisión', () => {
  const f = fixture();
  f.initialize();
  const contributor = 'review@example.test';
  const create = pass(f.dispatch('createProgram', { name: 'Uno' }));
  const report = pass(f.dispatch('createReport', { programId: create.id,
    macrostructureId: 'example', title: 'Informe', period: '2026', reportYear: 2026 }));
  const section = { reportId: report.id, sectionId: 'a' };
  pass(f.dispatch('assignSection', { ...section, assignee: contributor, revision: 0 }));
  const command = { ...section, revision: 1, content: 'Texto 😃' };
  f.io.failure = 'after';
  pass(f.dispatch('saveContent', command, { email: contributor }));
  fails(f.dispatch('saveContent', command, { email: contributor }), 'CONFLICT');
  assert.equal(f.find(tail).rows.length, 4);
  const last = f.transaction(events => events.at(-1));
  assert.equal(last.v, 1);
  assert.equal(last.data.content, 'Texto 😃');
  assert.equal(last.data.operationId, undefined);
  const [, storedBytes, , ...cells] = f.find(tail).rows.at(-1);
  assert.equal(Number(storedBytes), Buffer.byteLength(JSON.stringify(cells)));
});

test('admit/prepare/commit de evidencia respetan capacidad y no bloquean un reenvío confirmado', () => {
  const f = fixture();
  f.initialize();
  const create = pass(f.dispatch('createProgram', { name: 'Uno' }));
  const report = pass(f.dispatch('createReport', { programId: create.id,
    macrostructureId: 'example', title: 'Informe', period: '2026', reportYear: 2026 }));
  const active = pass(f.dispatch('workflowActivate', {
    reportId: report.id, reviewerEmail: 'review@example.test', operationId: uuid(20)
  }));
  const assigned = pass(f.dispatch('workflowAssign', {
    reportId: report.id, editionId: active.editionId, expectedRevision: active.revision, operationId: uuid(21),
    sectionId: 'a', assignees: ['review@example.test']
  }));
  const command = {
    reportId: report.id, editionId: active.editionId, expectedRevision: assigned.revision, operationId: uuid(22),
    sectionIds: ['a'], title: 'Archivo ficticio'
  };
  const verified = { sha256: 'e'.repeat(64), byteLength: 12, mimeType: 'application/pdf' };
  const run = (phase, args, eventCapacity) =>
    f.internal(`siacEvidence${phase}_`, args, { email: 'review@example.test', eventCapacity });
  // Simulate domain context only; the separate storage guard still allows 3000.
  const state = plain(f.transaction(events => events));
  state.push(...Array.from({ length: 1996 }, (_, i) => program(i + 1)));
  const alternate = work => work(state, event => state.push(plain(event)));
  f.context.transaction = alternate;
  fails(run('Admit', [command]), 'LIMIT_REACHED');
  fails(run('Prepare', [command, verified], 2000), 'LIMIT_REACHED');
  assert.deepEqual(pass(run('Admit', [command], 3000)), { retry: false });
  const { intent } = pass(run('Prepare', [command, verified], 3000));
  const stored = { ...verified, storageId: intent.storageId };
  fails(run('Commit', [intent, stored], 2000), 'LIMIT_REACHED');
  const receipt = pass(run('Commit', [intent, stored], 3000));
  assert.equal(state.length, 2001);
  assert.deepEqual(pass(run('Admit', [command], 2000)), { retry: true });
  assert.deepEqual(pass(run('Commit', [intent, stored], 2000)), receipt);
});

test('integridad detecta truncación base y cola, ordinal, digest, bytes, cabeza y pestaña sustituidos', () => {
  for (const corrupt of [
    f => f.find(legacy).rows.pop(),
    f => { f.find(legacy).rows[0][0] = JSON.stringify(program(3)); },
    f => f.find(tail).rows.pop(),
    f => { f.find(tail).rows[0][0] = f.find(tail).rows[1][0]; },
    f => { f.find(tail).rows[1][1] = '999'; },
    f => { f.find(tail).rows[1][2] = 'f'.repeat(64); },
    f => { f.find(head).rows[0][0] = '{}'; },
    f => { f.find(head).properties.sheetId += 30; },
    f => { f.find(tail).properties.title = 'Mal'; },
    f => { f.find(tail).properties.gridProperties.rowCount++; },
    f => { f.metadata().pop(); }
  ]) {
    const f = fixture([program(1)]);
    f.initialize();
    f.transaction((_, append) => append(program(2)));
    f.transaction((_, append) => append(program(3)));
    corrupt(f);
    assert.throws(() => f.transaction(() => assert.fail('no ejecutar sobre datos alterados')), /integridad|pestañas/i);
    assert.equal(f.io.batches.length, 3);
    assert.equal(f.io.acquires, f.io.releases);
  }
});

test('rechaza una cabeza y cola retrocedidas si la marca de ordinal permanece', () => {
  const f = fixture();
  f.initialize();
  const before = plain(f.find(head).rows);
  f.transaction((_, append) => append(program(1)));
  f.find(head).rows = before;
  f.find(tail).rows.pop();
  assert.throws(() => f.transaction(() => assert.fail()), /integridad/i);
});

test('batch fallido antes o después: relee, jamás reenvía, confirma solo si confirma el mismo ordinal', () => {
  const f = fixture();
  f.initialize();
  const readCount = f.io.reads;
  f.io.failure = 'before';
  assert.throws(() => f.transaction((_, append) => append(program(1))), /confirmar/);
  assert(f.io.reads >= readCount + 2);
  assert.equal(f.io.batches.length, 2);
  assert.equal(f.transaction(events => events.length), 0);
  f.io.failure = 'after';
  assert.equal(f.transaction((_, append) => { append(program(1)); return 'confirmado'; }), 'confirmado');
  assert.equal(f.io.batches.length, 3);
  assert.deepEqual(plain(f.transaction(events => events)), [program(1)]);
  assert.equal(f.io.acquires, f.io.releases);
});

test('inicialización con acuse perdido valida el sello sin otro batch', () => {
  const f = fixture([program(1)]);
  f.io.failure = 'after';
  const initialized = plain(f.initialize());
  assert.equal(initialized.baseCount, 1);
  assert.equal(initialized.eventCount, 1);
  assert.equal(f.io.batches.length, 1);
  assert.deepEqual(plain(f.initialize()), initialized);
  assert.equal(f.io.batches.length, 1);
});

test('un efecto durable no se confirma si también falla la relectura', () => {
  const f = fixture();
  f.initialize();
  f.io.failure = 'after-unreadable';
  assert.throws(() => f.transaction((_, append) => append(program(1))), /confirmar/);
  assert.equal(f.io.acquires, f.io.releases);
  assert.equal(f.io.batches.length, 2);
  f.io.failRead = false;
  assert.deepEqual(plain(f.transaction(events => events)), [program(1)]);
});

test('una RPC tardía no sobrescribe la cabeza posterior', () => {
  const f = fixture();
  f.initialize();
  f.io.failure = 'late';
  assert.throws(() => f.transaction((_, append) => append(program(1))), /confirmar/);
  f.transaction((_, append) => append(program(2)));
  f.transaction((_, append) => append(program(3)));
  assert.throws(f.io.deliverLate, /duplicate metadata ID/);
  assert.deepEqual(plain(f.transaction(events => events)), [program(2), program(3)]);
});

test('lock ocupado no accede a Sheets y los callbacks fallidos/asíncronos no publican escrituras', () => {
  const f = fixture();
  f.io.busy = true;
  assert.throws(f.initialize, code('BUSY'));
  assert.equal(f.io.reads, 0);
  assert.equal(f.io.releases, 0);
  f.io.busy = false;
  f.initialize();
  assert.throws(() => f.transaction((_, append) => {
    append(program(1));
    append(program(2));
  }), /un evento/);
  assert.throws(() => f.transaction((_, append) => {
    append(program(1));
    assert.throws(() => append(program(2)), /un evento/);
  }), /un evento/);
  assert.throws(() => f.transaction(async (_, append) => append(program(1))), /síncrona/);
  assert.throws(() => f.transaction((_, append) => { append(program(1)); throw new Error('fallo de callback'); }),
    /fallo de callback/);
  let escaped;
  f.transaction((_, append) => { escaped = append; });
  assert.throws(() => escaped(program(1)), /cerrada/);
  assert.equal(f.io.batches.length, 1);
  assert.equal(f.io.acquires, f.io.releases);
});

test('capacidad del adaptador y presupuesto UTF-8 acotados sin modificar el legado', () => {
  const f = fixture();
  f.initialize();
  const config = { ...f.config, eventCapacity: 1 };
  f.transaction((_, append) => append(program(1)), config);
  assert.throws(() => f.transaction((_, append) => append(program(2)), config), code('LIMIT_REACHED'));
  assert.equal(f.transaction(events => events.length, config), 1);
  const large = i => ({ ...program(i), data: { ...program(i).data, name: 'é'.repeat(145000) + i } });
  const g = fixture(Array.from({ length: 30 }, (_, i) => large(i + 1)));
  assert.throws(g.initialize, code('LIMIT_REACHED'));
  assert.equal(g.io.batches.length, 0);
  assert.equal(g.find(legacy).rows.length, 30);
  assert.throws(() => f.transaction(() => assert.fail(), { ...f.config, journalId: 'otro-diario' }), /integridad/i);
});

test('8 MiB UTF-8 exactos son admisibles; 8 MiB + 1 se rechaza sin alterar la cabeza ni escribir un batch', () => {
  const f = fixture();
  const budget = 8 * 1024 * 1024;
  const encodedProgram = (i, name) => {
    const event = program(i);
    event.data.name = name;
    return event;
  };
  const fixed = Array.from({ length: 28 }, (_, i) => codecRow(f, encodedProgram(i + 1, 'é'.repeat(145000))));
  const fixedBytes = fixed.reduce((bytes, cells) => bytes + rowBytes(cells), 0);
  const exact = encodedProgram(30, 'Evento que llena el presupuesto 😃');
  const plusOne = encodedProgram(30, exact.data.name + 'x');
  const exactBytes = rowBytes(codecRow(f, exact));
  const extraBytes = budget - fixedBytes - exactBytes - rowBytes(codecRow(f, encodedProgram(29, 'a'.repeat(145000))));
  assert(extraBytes > 0 && extraBytes < 145000);
  // Replace ASCII by two-byte characters without changing character positions
  // or codec fragmentation, so each substitution adds exactly one UTF-8 byte.
  const tuned = codecRow(f, encodedProgram(29, 'é'.repeat(extraBytes) + 'a'.repeat(145000 - extraBytes)));
  f.find(legacy).rows = [...fixed, tuned];
  const baseBytes = fixedBytes + rowBytes(tuned);
  assert.equal(baseBytes + exactBytes, budget);
  assert.equal(baseBytes + rowBytes(codecRow(f, plusOne)), budget + 1);
  assert.equal(f.initialize().eventBytes, baseBytes);
  const untouched = f.find(head).rows[0][0];

  assert.throws(() => f.transaction((_, append) => append(plusOne)), code('LIMIT_REACHED'));
  assert.equal(f.io.batches.length, 1);
  assert.equal(f.find(head).rows[0][0], untouched);
  assert.equal(f.find(tail).rows.length, 0);
  f.transaction((_, append) => append(exact));
  assert.equal(f.initialize().eventBytes, budget);
  assert.deepEqual(plain(f.transaction(events => events.at(-1))), exact);
  assert.equal(f.io.batches.length, 2);
});
