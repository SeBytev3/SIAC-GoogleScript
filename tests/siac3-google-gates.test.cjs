const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const coordinator = 'coord@example.edu';
const reviewer = 'reviewer@example.edu';
const stranger = 'stranger@example.edu';
const actors = { [coordinator]: 'coordinator', [reviewer]: 'contributor' };
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));
const success = result => {
  assert.equal(result.ok, true, result.error?.message);
  return plain(result.data);
};

function harness() {
  let serial = 0;
  let held = false;
  let email = coordinator;
  const rows = [];
  const calls = [];
  const catalog = [{
    id: 'example', title: 'Plantilla sintética',
    nodes: [{ id: 'a', parentId: null, title: 'Sección sintética', kind: 'section' }]
  }];
  const properties = {
    SIAC_SPREADSHEET_ID: 'fictional-spreadsheet-id',
    SIAC_ACTORS_JSON: JSON.stringify(actors),
    SIAC_GOOGLE_EXPORT_ENABLED: 'true'
  };
  const unexpected = service => {
    calls.push(service);
    assert.fail(`No se esperaba ${service}`);
  };
  const ctx = vm.createContext({
    Session: { getActiveUser: () => ({ getEmail: () => email }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => properties[key] ?? null }) },
    Utilities: { getUuid: () => uuid(++serial) },
    siacCatalog_: () => catalog,
    LockService: {
      getScriptLock() {
        calls.push('lock');
        return {
          tryLock() { assert.equal(held, false); held = true; return true; },
          releaseLock() { assert.equal(held, true); held = false; calls.push('release'); }
        };
      }
    },
    SpreadsheetApp: {
      openById(id) {
        calls.push('sheets');
        assert.equal(id, properties.SIAC_SPREADSHEET_ID);
        assert.equal(held, true);
        return { getSheetByName(name) {
          assert.equal(name, 'SIAC_EVENTS');
          return {
            getLastRow: () => rows.length,
            getLastColumn: () => Math.max(0, ...rows.map(row => row.length)),
            getRange(from, col, count, width) {
              assert.deepEqual([from, col, count], [1, 1, rows.length]);
              return { getValues: () => rows.map(row => [...row, ...Array(width - row.length).fill('')]) };
            },
            appendRow(row) { calls.push('append'); rows.push(row); }
          };
        } };
      },
      flush() { calls.push('flush'); }
    },
    DriveApp: { getFileById: () => unexpected('DriveApp'), getFolderById: () => unexpected('DriveApp') },
    Drive: { get Files() { unexpected('Drive'); } },
    ScriptApp: { getOAuthToken: () => unexpected('OAuth') },
    UrlFetchApp: { fetch: () => unexpected('UrlFetchApp') },
    siacGoogleExport_(model, format) {
      assert.equal(held, false);
      assert.equal(properties.SIAC_GOOGLE_EXPORT_ENABLED, 'true');
      calls.push('export');
      return { title: model.title, format };
    }
  });
  for (const file of ['Validation.gs', 'Journal.gs', 'Domain.gs', 'Documents.gs', 'Workflow.gs', 'Sheets.gs', 'Code.gs',
    'DriveEvidence.gs']) {
    const full = resolve(__dirname, '../src', file);
    if (file === 'DriveEvidence.gs' && !existsSync(full)) continue; // RED reports the missing contract.
    vm.runInContext(readFileSync(full, 'utf8'), ctx, { filename: file });
  }
  return {
    ctx, rows, calls, catalog,
    as(actor) { email = actor; },
    call(action, payload = {}) { return ctx.rpc(action, payload); }
  };
}

test('Apps Script rechaza las rutas de SIAC 3 antes de adquirir Sheets o Drive', () => {
  const f = harness();
  const reportId = uuid(555);
  const editionId = uuid(556);
  const actions = [
    'workflowGet', 'workflowActivate', 'workflowAssign', 'workflowTransition', 'workflowDocumentModel',
    'workflowReadEdition', 'evidenceList', 'evidenceLink', 'evidenceAttach', 'evidenceBlob', 'evidenceUpload',
    'evidenceDownload', 'evidenceReconcile', 'evidenceOperationStatus', 'evidenceInventory', 'evidenceResolve'
  ];
  const requests = [
    ...actions.map(action => [action, { reportId }]),
    ['exportDocument', { reportId, format: 'pdf', editionId }],
    ['exportDocument', { reportId, format: 'pdf', editionId: null }],
    ...['assignSection', 'saveContent', 'saveMaterials'].flatMap(action =>
      ['editionId', 'operationId', 'expectedRevision'].map(field => [action, { reportId, [field]: null }]))
  ];
  for (const actor of [coordinator, reviewer]) {
    f.as(actor);
    for (const [action, payload] of requests) {
      assert.equal(f.call(action, payload).error?.code, 'SIAC3_UNAVAILABLE', action);
    }
  }
  assert.equal(f.call('siacDriveEvidenceStore_').error?.code, 'INVALID_ACTION');
  assert.deepEqual(f.calls, []);
});

function legacyReport(f) {
  const { id: programId } = success(f.call('createProgram', { name: 'Programa ficticio' }));
  return success(f.call('createReport', {
    programId, macrostructureId: 'example', title: 'Informe ficticio', period: '2026-2', reportYear: 2026
  }));
}

test('Apps Script conserva autenticación, escrituras v1 y exportación legada fuera del lock', () => {
  const f = harness();
  f.as(stranger);
  assert.equal(f.call('list').error?.code, 'UNAUTHENTICATED');
  assert.deepEqual(f.calls, []);
  f.as(coordinator);
  const { id: reportId } = legacyReport(f);
  assert.deepEqual(f.rows.map(row => f.ctx.siacEventFromRow_(row).v), [1, 1]);
  const payload = { reportId, format: 'pdf' };
  f.as(reviewer);
  assert.equal(f.call('exportDocument', payload).error?.code, 'FORBIDDEN');
  f.as(coordinator);
  assert.deepEqual(success(f.call('exportDocument', payload)), { title: 'Informe ficticio', format: 'pdf' });
  assert.deepEqual(f.calls.slice(-4), ['lock', 'sheets', 'release', 'export']);
});

test('una fila v2 válida conserva su codec pero cierra el runtime institucional antes de replay o escritura', () => {
  const f = harness();
  const { id: reportId } = legacyReport(f);
  const operationId = uuid(777);
  const activation = f.ctx.siacDispatch_('workflowActivate', { reportId, reviewerEmail: reviewer, operationId }, {
    actors, email: coordinator, catalog: f.catalog,
    workflowPolicy: { separateDuties: false, allowCoassignment: false, requiredSectionIds: [] },
    id: (() => { let n = 100; return () => uuid(++n); })(), now: () => '2026-11-20T00:00:00.000Z',
    transaction: work => f.ctx.siacSheetsTransaction_('fictional-spreadsheet-id', work)
  });
  assert.equal(activation.ok, true, activation.error?.message);
  const v2 = f.ctx.siacEventFromRow_(f.rows[2]);
  assert.equal(v2.v, 2);
  assert.deepEqual(plain(f.ctx.siacEventFromRow_(f.ctx.siacEventToRow_(v2))), plain(v2));
  const replay = f.ctx.siacReplay_;
  let replays = 0;
  f.ctx.siacReplay_ = events => { replays++; return replay(events); };
  f.as(reviewer);
  f.calls.length = 0;
  // The domain would expose the report to its designated reviewer after replay.
  assert.equal(f.call('list').error?.code, 'CONFIG_ERROR');
  f.as(coordinator);
  assert.equal(f.call('createProgram', { name: 'No debe persistir' }).error?.code, 'CONFIG_ERROR');
  assert.equal(f.call('exportDocument', { reportId, format: 'docx' }).error?.code, 'CONFIG_ERROR');
  assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ['lock', 'sheets', 'release']).flat());
  assert.equal(replays, 0);
  assert.equal(f.rows.length, 3);
});

const sha256 = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const bytes = [...Buffer.from('%PDF-1.7\ncontenido sintético')];
const verifiedManifest = { sha256: sha256(bytes), byteLength: bytes.length, mimeType: 'application/pdf' };
const manifest = n => ({ storageId: uuid(n), ...verifiedManifest });

function driveEvidenceDouble() {
  const f = harness();
  assert.equal(typeof f.ctx.siacDriveEvidenceAdapter_, 'function', 'Falta el contrato privado de custodia');
  const records = new Map();
  const calls = [];
  const scope = {
    read(id) { calls.push(['read', id]); return records.get(id) ?? null; },
    createIfAbsent(metadata, content) {
      calls.push(['create', metadata]);
      if (!records.has(metadata.storageId)) records.set(metadata.storageId, { manifest: metadata, bytes: content });
    },
    listStorageIds() { calls.push(['list']); return [...records.keys()]; }
  };
  const adapter = f.ctx.siacDriveEvidenceAdapter_(scope, sha256);
  return { records, calls, adapter };
}

test('la entrada de custodia Drive real permanece cerrada sin inspeccionar archivos ni tomar OAuth', () => {
  const f = harness();
  assert.equal(typeof f.ctx.siacDriveEvidenceStore_, 'function', 'Falta la entrada cerrada de custodia real');
  const store = f.ctx.siacDriveEvidenceStore_();
  assert.throws(() => store.stage({ storageId: uuid(50), bytes, verifiedManifest }), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => store.read(manifest(50)), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => store.reconcile([manifest(50)]), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.deepEqual(f.calls, []);
});

test('stage verifica bytes, conserva la reserva inmutable e idempotente y read verifica integridad', () => {
  const { adapter, calls, records } = driveEvidenceDouble();
  const storageId = uuid(51);
  const input = { storageId, bytes: [...bytes], verifiedManifest, fileName: 'no se persiste.pdf', mimeType: 'application/pdf' };
  assert.throws(() => adapter.stage({ ...input, bytes: [1] }), { code: 'EVIDENCE_MANIFEST' });
  assert.deepEqual(calls, []);
  assert.deepEqual(plain(adapter.stage(input)), manifest(51));
  assert.deepEqual(plain(adapter.stage(input)), manifest(51));
  assert.deepEqual(plain(calls.filter(([action]) => action === 'create')), [['create', manifest(51)]]);
  input.bytes[0] = 111;
  assert.deepEqual(plain(adapter.read(manifest(51))), bytes);
  const other = [...bytes];
  other[1] = 33;
  assert.throws(() => adapter.stage({ ...input, bytes: other, verifiedManifest: { ...verifiedManifest, sha256: sha256(other) } }),
    { code: 'EVIDENCE_CONFLICT' });
  assert.deepEqual(plain(adapter.read(manifest(51))), bytes);
  records.get(storageId).bytes[0] = 0;
  assert.throws(() => adapter.read(manifest(51)), { code: 'EVIDENCE_CORRUPT' });
});

test('read y reconcile no abren IDs ajenos al manifiesto de dominio', () => {
  const { adapter, records, calls } = driveEvidenceDouble();
  const badId = 'rawDriveFileId_A1b2C';
  const badManifest = { ...manifest(52), storageId: badId };
  assert.throws(() => adapter.stage({ storageId: badId, bytes, verifiedManifest }), { code: 'EVIDENCE_MANIFEST' });
  assert.throws(() => adapter.read(badManifest), { code: 'EVIDENCE_MANIFEST' });
  assert.throws(() => adapter.read(manifest(52).storageId), { code: 'EVIDENCE_MANIFEST' });
  assert.throws(() => adapter.reconcile([manifest(52), badManifest]), { code: 'EVIDENCE_MANIFEST' });
  assert.throws(() => adapter.reconcile([manifest(52), manifest(52)]), { code: 'EVIDENCE_MANIFEST' });
  assert.deepEqual(calls, []);
  records.set(uuid(52), { manifest: manifest(52), bytes });
  records.set(uuid(53), { manifest: manifest(53), bytes: [1] });
  records.set(uuid(55), { manifest: manifest(55), bytes });
  records.set(badId, { manifest: badManifest, bytes });
  const report = plain(adapter.reconcile([
    { reportId: uuid(56), versionId: uuid(57), ...manifest(52) }, manifest(53), manifest(54)
  ]));
  assert.deepEqual(report, {
    confirmed: [uuid(52)], corrupt: [uuid(53)], missing: [uuid(54)],
    orphans: [uuid(55)], unexpected: 1, atomic: false
  });
  assert.deepEqual(calls.filter(([action]) => action === 'read'),
    [['read', uuid(52)], ['read', uuid(53)], ['read', uuid(54)]]);
  assert.equal(records.size, 4);
});
