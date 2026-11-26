'use strict';

const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const coordinator = 'coordinator@example.edu';
const reviewer = 'reviewer@example.edu';
const author = 'author@example.edu';
const owner = 'custodian@example.edu';
const pdf = 'application/pdf';
const uuid = n => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const plain = value => JSON.parse(JSON.stringify(value));
const good = reply => {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return plain(reply.data);
};
const code = reply => reply.error?.code;
const bytes = Buffer.from('%PDF-1.4\nSynthetic bytes for the transport boundary.');
const sha = value => createHash('sha256').update(value).digest('hex');
const manifest = { byteLength: bytes.length, mimeType: pdf, sha256: sha(bytes) };
const signed = value => Array.from(value, n => n > 127 ? n - 256 : n);
const toBuffer = value => typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);

function harness() {
  let active = coordinator;
  let effective = owner;
  let serial = 0;
  let locked = false;
  let watermark = 0;
  let custodyWatermark = 0;
  let eventFault;
  const events = [];
  const calls = [];
  const aclCalls = [];
  const roster = { [coordinator]: 'coordinator', [author]: 'contributor', [reviewer]: 'contributor' };
  const props = {
    SIAC_WORKSPACE_V4_ENABLED: 'true',
    SIAC_WORKSPACE_DOMAIN: 'example.edu',
    SIAC_WORKSPACE_OWNER_EMAIL: owner,
    SIAC_WORKSPACE_JOURNAL_ID: 'workspace-journal-1234567',
    SIAC_WORKSPACE_SECRET: 'ab'.repeat(32),
    SIAC_WORKSPACE_EVIDENCE_FOLDER_ID: 'workspace-evidence-1234567',
    SIAC_WORKSPACE_DOCS_FOLDER_ID: 'workspace-documents-1234567',
    SIAC_WORKSPACE_POLICY_JSON: JSON.stringify({
      separateDuties: true, allowCoassignment: false, requiredSectionIds: [],
      requiredTableSectionIds: [], requiredEvidenceSectionIds: []
    }),
    SIAC_SPREADSHEET_ID: 'workspace-spreadsheet-1234567',
    SIAC_ACTORS_JSON: JSON.stringify(roster),
    SIAC_GOOGLE_EXPORT_ENABLED: 'true'
  };
  let ownedDoc = 'workspace-native-doc-12345';
  const blobs = new Map();
  const tracks = { read: null, reconcile: null, verifyFile: null, sheetShared: false, sheetPublished: false,
    sheetACLUnavailable: false, render: null, append: null, fetch: null };
  const transaction = work => {
    calls.push('sheets');
    assert.equal(locked, false, 'No se anida el lock del diario');
    locked = true;
    try {
      return work(events.slice(), event => {
        const fault = eventFault;
        eventFault = null;
        if (fault === 'before') throw new Error('Valor privado en error de Sheets');
        events.push(plain(event));
        watermark++;
        tracks.append?.(event);
        if (fault === 'after') throw new Error('Valor privado en error de Sheets');
      }, String(watermark));
    } finally {
      locked = false;
    }
  };
  const context = vm.createContext({
    PropertiesService: { getScriptProperties: () => ({ getProperty: name => props[name] ?? null }) },
    Session: {
      getActiveUser: () => ({ getEmail: () => active }),
      getEffectiveUser: () => ({ getEmail: () => effective })
    },
    Utilities: {
      getUuid: () => uuid(++serial),
      Charset: { UTF_8: 'UTF-8' },
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      computeDigest: (_, value) => signed(createHash('sha256').update(toBuffer(value)).digest()),
      computeHmacSha256Signature: (message, key) => signed(createHmac('sha256', toBuffer(key)).update(toBuffer(message)).digest()),
      newBlob: value => ({ getBytes: () => signed(toBuffer(value)) }),
      base64Decode: value => { calls.push('decode'); return signed(Buffer.from(value, 'base64')); },
      base64Encode: value => Buffer.from(value).toString('base64')
    },
    siacCatalog_: () => [{
      id: 'example', title: 'Plantilla ficticia', nodes: [
        { id: 'a', parentId: null, title: 'A', kind: 'section' },
        { id: 'b', parentId: null, title: 'B', kind: 'section' }
      ]
    }]
  });
  for (const file of ['Validation.gs', 'Journal.gs', 'Domain.gs', 'Documents.gs', 'Workflow.gs',
    'Code.gs', 'Workspace.gs', 'WorkspaceEvidence.gs']) {
    const path = join(__dirname, '../src', file);
    if (existsSync(path)) vm.runInContext(readFileSync(path, 'utf8'), context, { filename: file });
  }
  Object.assign(context, {
    siacSheetsTransaction_: (_, work) => transaction(work),
    siacWorkspaceSheetsTransaction_(config, work) {
      assert.equal(config.spreadsheetId, props.SIAC_SPREADSHEET_ID);
      assert.equal(config.journalId, props.SIAC_WORKSPACE_JOURNAL_ID);
      return transaction(work);
    },
    siacWorkspaceValidateEvidence_(value, opts) {
      assert.equal(locked, false);
      calls.push('validate');
      assert.deepEqual(plain(opts), { fileName: 'acta.pdf', mimeType: pdf, maxBytes: 1048576 });
      return { byteLength: value.length, mimeType: pdf, sha256: sha(Buffer.from(value)) };
    },
    siacWorkspaceDriveStore_(config) {
      assert.equal(locked, false);
      assert.equal(config.ownerEmail, owner);
      assert.equal(config.evidenceFolderId, props.SIAC_WORKSPACE_EVIDENCE_FOLDER_ID);
      return {
        stage({ storageId, bytes: value, verifiedManifest, commandFingerprint }) {
          calls.push('stage');
          assert.equal(locked, false);
          assert.match(storageId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
          assert.match(commandFingerprint, /^[0-9a-f]{64}$/);
          const stored = { ...verifiedManifest, storageId };
          const previous = blobs.get(storageId);
          if (previous) {
            assert.deepEqual(plain(stored), previous.stored);
            assert.equal(commandFingerprint, previous.commandFingerprint);
          }
          blobs.set(storageId, { stored: plain(stored), commandFingerprint, value: Array.from(value) });
          return stored;
        },
        read(resolved) {
          assert.equal(locked, false);
          calls.push('read');
          return tracks.read ? tracks.read(resolved) : blobs.get(resolved.storageId).value.slice();
        },
        reconcile(inventory) {
          assert.equal(locked, false);
          calls.push('reconcile');
          tracks.reconcile?.(inventory);
          return { confirmed: inventory, missing: [], corrupt: [], orphans: [ownedDoc], staging: [], unexpected: 0 };
        },
        watermark: () => String(custodyWatermark)
      };
    },
    siacWorkspaceDrivePrivateFolder_(id, email) {
      assert.equal(locked, false);
      calls.push('folder');
      assert.equal(id, props.SIAC_WORKSPACE_DOCS_FOLDER_ID);
      assert.equal(email, owner);
    },
    siacWorkspaceDrivePrivateFile_(id, folder, email) {
      calls.push('file');
      assert.equal(id, ownedDoc);
      assert.equal(folder, props.SIAC_WORKSPACE_DOCS_FOLDER_ID);
      assert.equal(email, owner);
      tracks.verifyFile?.();
    },
    siacWorkspaceDrivePrivateClaimsWorkbook_(binding) {
      aclCalls.push('workbook-acl');
      assert.deepEqual(plain(binding), { spreadsheetId: props.SIAC_SPREADSHEET_ID, ownerEmail: owner });
      if (tracks.sheetShared || tracks.sheetPublished || tracks.sheetACLUnavailable) {
        throw new Error('URL no verificable');
      }
    },
    Drive: {
      Files: {
        create(resource) {
          calls.push('create-doc');
          assert.deepEqual(plain(resource.parents), [props.SIAC_WORKSPACE_DOCS_FOLDER_ID]);
          assert.equal(resource.mimeType, 'application/vnd.google-apps.document');
          return { id: ownedDoc };
        }
      }
    },
    DocumentApp: { openById(id) {
      calls.push('open-doc');
      assert.equal(id, ownedDoc);
      return {};
    } },
    siacGoogleEditionExport_(model, format, { createPrivateDocument, verifyPrivateDocument }) {
      assert.equal(locked, false);
      calls.push('edition-export');
      assert.ok(model.editionId);
      createPrivateDocument();
      tracks.render?.();
      verifyPrivateDocument?.(ownedDoc);
      verifyPrivateDocument?.(ownedDoc);
      return { filename: 'edicion-siac.pdf', mimeType: pdf, base64: bytes.toString('base64'),
        url: 'https://invalid.example/' + ownedDoc, format };
    }
  });
  return {
    context, events, props, roster, calls, aclCalls, tracks, blobs,
    as(email, execution = owner) { active = email; effective = execution; },
    failAppend(where) { eventFault = where; },
    changeWatermark() { watermark++; },
    changeCustodyWatermark() { custodyWatermark++; },
    useGoogleRenderer() {
      vm.runInContext(readFileSync(join(__dirname, '../src/GoogleExport.gs'), 'utf8'), context);
      const display = [];
      const open = context.DocumentApp.openById;
      context.DocumentApp.openById = id => {
        open(id);
        return { getId: () => id, getBody: () => ({}), addFooter: () => ({}), saveAndClose: () => calls.push('save-doc') };
      };
      Object.assign(context, {
        siacGoogleExportLogo_: () => ({}),
        siacGoogleExportBuild_: (_, model) => { display.push(plain(model)); tracks.render?.(); },
        siacGoogleExportStyle_: () => ({}),
        siacGoogleExportParagraph_: () => {},
        ScriptApp: { getOAuthToken: () => 'test-opaque-token' },
        UrlFetchApp: { fetch() {
          calls.push('export-fetch');
          tracks.fetch?.();
          return { getResponseCode: () => 200, getContent: () => signed(bytes) };
        } }
      });
      return display;
    },
    rpc: (action, payload = {}) => context.rpc(action, payload)
  };
}

function report(h) {
  const { id: programId } = good(h.rpc('createProgram', { name: 'Programa ficticio' }));
  const { id: reportId } = good(h.rpc('createReport', {
    programId, macrostructureId: 'example', title: 'Informe ficticio', period: '2026-2', reportYear: 2026
  }));
  return reportId;
}

function workflow(h) {
  const reportId = report(h);
  const { editionId } = good(h.rpc('workflowActivate', { reportId, reviewerEmail: reviewer, operationId: uuid(100) }));
  let revision = 0;
  const keys = () => ({ reportId, editionId, expectedRevision: revision, operationId: uuid(110 + revision) });
  const action = (name, rest) => {
    const receipt = good(h.rpc(name, { ...keys(), ...rest }));
    revision = receipt.revision;
    return receipt;
  };
  const data = () => ({
    command: { ...keys(), sectionIds: ['a'], title: 'Acta de prueba' },
    fileName: 'acta.pdf', mimeType: pdf, base64: bytes.toString('base64')
  });
  const upload = (payload = data()) => {
    const receipt = good(h.rpc('evidenceUpload', payload));
    revision = receipt.revision;
    return { reportId, evidenceId: receipt.evidenceId, versionId: receipt.versionId };
  };
  return { reportId, editionId, action, data, upload };
}

test('flag exacto: anuncia límites sin datos de autoridad; un diario vinculado sin flag queda pausado', () => {
  const h = harness();
  assert.deepEqual(good(h.rpc('list')).capabilities, {
    version: 1, mode: 'workspace', workflow: true, evidenceMetadata: true, evidenceBinary: true, docsExport: true,
    maxUploadBytes: 1048576, maxDownloadBytes: 1048576, maxExportBytes: 2097152,
    uploadMimeTypes: [
      pdf, 'image/png', 'image/jpeg',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    ]
  });
  h.props.SIAC_GOOGLE_EXPORT_ENABLED = 'True';
  assert.equal(good(h.rpc('list')).capabilities.docsExport, false);
  h.calls.length = 0;
  h.aclCalls.length = 0;
  for (const flag of [null, 'TRUE', 'true ', 'false']) {
    h.props.SIAC_WORKSPACE_V4_ENABLED = flag;
    assert.equal(code(h.rpc('list')), 'SIAC_WORKSPACE_PAUSED');
    assert.equal(code(h.rpc('createProgram', { name: 'No debe persistir' })), 'SIAC_WORKSPACE_PAUSED');
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.aclCalls, []);
  delete h.props.SIAC_WORKSPACE_JOURNAL_ID;
  for (const flag of [null, 'TRUE', 'true ', 'false']) {
    h.props.SIAC_WORKSPACE_V4_ENABLED = flag;
    assert.equal(good(h.rpc('list')).capabilities, undefined);
    assert.equal(code(h.rpc('workflowGet', { reportId: uuid(1) })), 'SIAC3_UNAVAILABLE');
  }
});

test('identidad activa exacta y custodia dedicada: ningún acceso a datos al fallar', () => {
  const h = harness();
  for (const identity of ['', owner, 'coordinator@example.edu.evil.org', 'stranger@example.edu', 'author@example.test']) {
    h.as(identity);
    assert.equal(code(h.rpc('list')), 'UNAUTHENTICATED');
  }
  h.as(coordinator, coordinator);
  assert.equal(code(h.rpc('list')), 'CONFIG_ERROR');
  h.as(author);
  assert.equal(code(h.rpc('evidenceReconcile')), 'FORBIDDEN');
  h.as(coordinator);
  for (const name of ['evidenceBlob', 'evidenceInventory', 'evidenceResolve', 'siacWorkspaceDriveStore_']) {
    assert.equal(code(h.rpc(name)), 'INVALID_ACTION');
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.aclCalls, []);
});

test('configuración obligatoria y política cerrada, sin entrar a Sheets ni Drive', () => {
  const h = harness();
  for (const key of Object.keys(h.props).filter(key => !key.endsWith('_ENABLED'))) {
    const saved = h.props[key];
    delete h.props[key];
    assert.equal(code(h.rpc('list')), 'CONFIG_ERROR', key);
    h.props[key] = saved;
  }
  h.props.SIAC_WORKSPACE_POLICY_JSON = '{"separateDuties":true,"allowCoassignment":false,"requiredSectionIds":[],"canApprove":true}';
  assert.equal(code(h.rpc('list')), 'CONFIG_ERROR');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.aclCalls, []);
});

test('el custodio dedicado no puede estar en el padrón funcional de Workspace', () => {
  const h = harness();
  h.props.SIAC_ACTORS_JSON = JSON.stringify({ ...h.roster, [owner]: 'contributor' });
  assert.equal(code(h.rpc('list')), 'CONFIG_ERROR');
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.aclCalls, []);
});

test('el acceso a Sheets se cierra si la hoja no es privada del custodio o drive.file no puede comprobarlo', () => {
  const h = harness();
  h.tracks.sheetShared = true;
  assert.equal(code(h.rpc('list')), 'CONFIG_ERROR');
  h.tracks.sheetShared = false;
  h.tracks.sheetACLUnavailable = true;
  assert.equal(code(h.rpc('list')), 'CONFIG_ERROR');
  assert.deepEqual(h.calls, []);
});

test('una hoja publicada sin permisos ordinarios extra también deja el RPC cerrado', () => {
  const h = harness();
  h.tracks.sheetPublished = true;
  const reply = h.rpc('list');
  assert.equal(code(reply), 'CONFIG_ERROR');
  assert.equal(reply.data, undefined);
  assert.deepEqual(h.aclCalls, ['workbook-acl']);
  assert.deepEqual(h.calls, []);
});

test('revisor sin asignación abre DTO sin secciones; el acceso a evidencia exige un snapshot fijado', () => {
  const h = harness();
  h.props.SIAC_WORKSPACE_POLICY_JSON = JSON.stringify({
    separateDuties: false, allowCoassignment: false, requiredSectionIds: []
  });
  const w = workflow(h);
  w.action('workflowAssign', { sectionId: 'a', assignees: [author], dueDate: '2026-11-27' });
  const e = w.upload();
  h.as(reviewer);
  assert.deepEqual(good(h.rpc('getReport', { reportId: w.reportId })).sections, []);
  for (const payload of [{}, { editionId: w.editionId }]) {
    assert.equal(code(h.rpc('evidenceList', { reportId: w.reportId, ...payload })), 'NOT_FOUND');
    assert.equal(code(h.rpc('evidenceDownload', { ...e, ...payload })), 'NOT_FOUND');
  }
  assert.equal(h.calls.includes('read'), false);
  h.as(coordinator);
  w.action('workflowTransition', { transition: 'submit' });
  h.as(reviewer);
  assert.equal(good(h.rpc('evidenceList', { reportId: w.reportId, editionId: w.editionId })).items.length, 1);
  assert.deepEqual(good(h.rpc('evidenceDownload', { ...e, editionId: w.editionId })), {
    filename: 'evidencia-Acta-de-prueba.pdf', mimeType: pdf, byteLength: bytes.length, base64: bytes.toString('base64')
  });
});

test('la carga preadmite antes de decodificar y rechaza base64 no canónico o demasiado largo', () => {
  const h = harness();
  const w = workflow(h);
  h.as(author);
  h.calls.length = 0;
  assert.equal(code(h.rpc('evidenceUpload', w.data())), 'NOT_FOUND');
  assert.deepEqual(h.calls, ['sheets']);
  h.as(coordinator);
  for (const value of ['aB==', 'YQ', 'YQ==\n', 'A'.repeat(1398104)]) {
    assert.ok(['INVALID_INPUT', 'PAYLOAD_TOO_LARGE'].includes(code(h.rpc('evidenceUpload', { ...w.data(), base64: value }))));
  }
  assert.ok(!h.calls.includes('validate'));
  assert.ok(!h.calls.includes('stage'));
});

test('una escritura ambigua recupera el acuse solo por los datos exactos; nunca lo presume', () => {
  const h = harness();
  const w = workflow(h);
  const request = w.data();
  const status = h.context.siacEvidenceOperationStatus_;
  const queries = [];
  h.context.siacEvidenceOperationStatus_ = (key, context) => {
    queries.push(plain(key));
    return status(key, context);
  };
  const fields = ['reportId', 'operationId', 'editionId', 'expectedRevision'];
  const expected = Object.fromEntries(fields.map(key => [key, request.command[key]]));
  h.failAppend('before');
  const failed = h.rpc('evidenceUpload', request);
  assert.equal(code(failed), 'EVIDENCE_COMMIT_UNCERTAIN');
  assert.deepEqual(queries, [expected]);
  h.failAppend('after');
  const receipt = good(h.rpc('evidenceUpload', request));
  assert.deepEqual(Object.keys(receipt).sort(), [...fields.filter(key => key !== 'expectedRevision'),
    'revision', 'state', 'evidenceId', 'versionId'].sort());
  assert.deepEqual(queries, [expected, expected]);
  assert.equal(h.blobs.size, 1);
  assert.equal(h.events.filter(event => event.action === 'evidenceBlob').length, 1);
  assert.deepEqual(good(h.rpc('evidenceOperationStatus', expected)), { committed: true });
});

test('la descarga reautoriza tras Drive y no devuelve bytes alterados', () => {
  const h = harness();
  const w = workflow(h);
  w.action('workflowAssign', { sectionId: 'a', assignees: [author], dueDate: '2026-11-27' });
  const download = w.upload();
  h.as(author);
  h.tracks.read = resolved => {
    h.as(coordinator);
    w.action('workflowAssign', { sectionId: 'a', assignees: [reviewer], dueDate: '2026-11-27' });
    h.as(author);
    return h.blobs.get(resolved.storageId).value;
  };
  assert.equal(code(h.rpc('evidenceDownload', download)), 'NOT_FOUND');
  h.as(coordinator);
  h.tracks.read = () => new Array(manifest.byteLength).fill(1);
  assert.equal(code(h.rpc('evidenceDownload', download)), 'EVIDENCE_UNAVAILABLE');
});

test('diagnóstico entrega solo conteos y descarta resultados si cambia la marca de agua', () => {
  const h = harness();
  const w = workflow(h);
  w.upload();
  const result = good(h.rpc('evidenceReconcile'));
  assert.equal(result.confirmed, 1);
  assert.equal(result.orphans, 1);
  assert.ok(Object.values(result).every(Number.isSafeInteger));
  h.tracks.reconcile = () => h.changeWatermark();
  assert.equal(code(h.rpc('evidenceReconcile')), 'BUSY');
  h.tracks.reconcile = () => h.changeCustodyWatermark();
  assert.equal(code(h.rpc('evidenceReconcile')), 'BUSY');
});

test('exporta fuera del lock y verifica carpeta y ACL antes de abrir el Docs vacío', () => {
  const h = harness();
  const { reportId, editionId } = workflow(h);
  const request = { reportId, editionId, format: 'pdf' };
  assert.equal(h.rpc('exportDocument', { reportId, format: 'pdf' }).ok, false);
  h.as(reviewer);
  assert.equal(code(h.rpc('exportDocument', request)), 'FORBIDDEN');
  h.as(coordinator);
  h.calls.length = 0;
  h.props.SIAC_GOOGLE_EXPORT_ENABLED = 'false';
  assert.equal(code(h.rpc('exportDocument', request)), 'EXPORT_UNAVAILABLE');
  assert.deepEqual(h.calls, []);
  h.props.SIAC_GOOGLE_EXPORT_ENABLED = 'true';
  assert.deepEqual(good(h.rpc('exportDocument', request)), {
    filename: 'edicion-siac.pdf', mimeType: pdf, base64: bytes.toString('base64')
  });
  assert.deepEqual(h.calls.filter(call => !['decode'].includes(call)), [
    'sheets', 'edition-export', 'folder', 'create-doc', 'folder', 'file', 'open-doc',
    'folder', 'file', 'folder', 'file'
  ]);
  h.calls.length = 0;
  h.tracks.verifyFile = () => { throw new Error('private Drive URL'); };
  assert.equal(code(h.rpc('exportDocument', request)), 'EXPORT_UNAVAILABLE');
  assert.ok(!h.calls.includes('open-doc'));
});

test('la revocación de coordinación durante el render no entrega el descargable', () => {
  const h = harness();
  const { reportId, editionId } = workflow(h);
  h.tracks.render = () => {
    h.props.SIAC_ACTORS_JSON = JSON.stringify({ ...h.roster, [coordinator]: 'contributor', 'other@example.edu': 'coordinator' });
  };
  const reply = h.rpc('exportDocument', { reportId, editionId, format: 'pdf' });
  assert.equal(code(reply), 'FORBIDDEN');
  assert.equal(reply.data, undefined);
});

test('legado no lee ni escribe un prefijo v1 sellado aunque se pierda la propiedad del diario', () => {
  const h = harness();
  report(h);
  delete h.props.SIAC_WORKSPACE_V4_ENABLED;
  delete h.props.SIAC_WORKSPACE_JOURNAL_ID;
  vm.runInContext(readFileSync(join(__dirname, '../src/Sheets.gs'), 'utf8'), h.context);
  let locked = false;
  let sealTab = 'SIAC_EVENTS_V4';
  let metadataKey;
  let atLock;
  let atRead;
  const observations = [];
  Object.assign(h.context, {
    LockService: { getScriptLock: () => ({
      tryLock() { locked = true; atLock?.(); return true; },
      releaseLock() { locked = false; }
    }) },
    SpreadsheetApp: { openById: () => ({
      getSheets() {
        assert.equal(locked, true);
        observations.push('tabs');
        return ['SIAC_EVENTS', ...(sealTab ? [sealTab] : [])].map(name => ({ getName: () => name }));
      },
      getDeveloperMetadata() {
        assert.equal(locked, true);
        return metadataKey ? [{ getKey: () => metadataKey, getId: () => 1900000000 }] : [];
      },
      getSheetByName: () => ({
        getLastRow: () => h.events.length,
        getLastColumn: () => 1,
        getRange() {
          observations.push('prefix');
          atRead?.();
          return { getValues: () => h.events.map(event => [JSON.stringify(event)]) };
        },
        appendRow() { observations.push('write'); }
      })
    }), flush() {} }
  });
  for (const tab of ['SIAC_EVENTS_V4', 'SIAC_V4_HEAD', null]) {
    sealTab = tab;
    metadataKey = !tab ? 'siac4' : undefined;
    assert.equal(code(h.rpc('list')), 'SIAC_WORKSPACE_PAUSED');
    assert.equal(code(h.rpc('createProgram', { name: 'No debe persistir' })), 'SIAC_WORKSPACE_PAUSED');
  }
  assert.deepEqual(observations, Array(6).fill('tabs'));
  metadataKey = undefined;
  assert.equal(good(h.rpc('list')).programs.length, 1);
  assert.ok(observations.includes('prefix'));
  observations.length = 0;
  atLock = () => { h.props.SIAC_WORKSPACE_V4_ENABLED = 'true'; };
  assert.equal(code(h.rpc('createProgram', { name: 'Modo cambiado esperando lock' })), 'SIAC_WORKSPACE_PAUSED');
  assert.deepEqual(observations, []);
  atLock = undefined;
  delete h.props.SIAC_WORKSPACE_V4_ENABLED;
  atRead = () => { h.props.SIAC_WORKSPACE_JOURNAL_ID = 'workspace-journal-reattached'; };
  assert.equal(code(h.rpc('createProgram', { name: 'Vínculo cambiado antes del append' })), 'SIAC_WORKSPACE_PAUSED');
  assert.deepEqual(observations, ['tabs', 'prefix']);
});

test('un padrón revocado durante el batch no recibe acuse completo ni mínimo, con o sin acuse Sheets', () => {
  for (const lost of [false, true]) {
    const h = harness();
    const w = workflow(h);
    w.action('workflowAssign', { sectionId: 'a', assignees: [author] });
    const request = w.data();
    h.tracks.append = event => {
      if (event.action !== 'evidenceBlob') return;
      const { [author]: removed, ...remaining } = h.roster;
      h.props.SIAC_ACTORS_JSON = JSON.stringify(remaining);
    };
    h.as(author);
    if (lost) h.failAppend('after');
    const reply = h.rpc('evidenceUpload', request);
    assert.equal(code(reply), 'UNAUTHENTICATED');
    assert.equal(reply.data, undefined);
    assert.equal(h.events.filter(event => event.action === 'evidenceBlob').length, 1);
  }
});

test('perder la sección durante un batch confirmado deja solo el compromiso propio mínimo', () => {
  const h = harness();
  const w = workflow(h);
  w.action('workflowAssign', { sectionId: 'a', assignees: [author] });
  const request = w.data();
  const baseTransaction = h.context.siacWorkspaceSheetsTransaction_;
  h.context.siacWorkspaceSheetsTransaction_ = (config, work) => {
    const after = baseTransaction(config, work);
    if (h.events.at(-1)?.action === 'evidenceBlob') {
      h.as(coordinator);
      h.context.siacWorkspaceSheetsTransaction_ = baseTransaction;
      good(h.rpc('workflowAssign', { reportId: w.reportId, editionId: w.editionId,
        expectedRevision: request.command.expectedRevision + 1, operationId: uuid(999), sectionId: 'a', assignees: [reviewer] }));
      h.as(author);
    }
    return after;
  };
  h.as(author);
  assert.deepEqual(good(h.rpc('evidenceUpload', request)), { committed: true });
  assert.equal(h.events.filter(event => event.action === 'evidenceBlob').length, 1);
});

test('Workspace consulta un acuse propio solo si edición y revisión explícitas coinciden', () => {
  const h = harness();
  const w = workflow(h);
  const { command } = w.data();
  w.upload();
  const { reportId, editionId, expectedRevision, operationId } = command;
  const status = { reportId, editionId, expectedRevision, operationId };
  for (const wrong of [{ ...status, editionId: uuid(999) }, { ...status, expectedRevision: expectedRevision + 1 }]) {
    assert.equal(code(h.rpc('evidenceOperationStatus', wrong)), 'NOT_FOUND');
  }
  assert.deepEqual(good(h.rpc('evidenceOperationStatus', status)), { committed: true });
  assert.deepEqual(good(h.rpc('evidenceOperationStatus', { reportId, operationId })), { committed: true });
});

test('si la ACL Docs se abre durante render o export no hay entrega; antes del fetch cierra sin llamar a Drive export', () => {
  for (const stage of ['render', 'fetch']) {
    const h = harness();
    h.useGoogleRenderer();
    const { reportId, editionId } = workflow(h);
    h.tracks[stage] = () => {
      h.tracks.verifyFile = () => { throw new Error('URL que no se debe exponer'); };
    };
    const reply = h.rpc('exportDocument', { reportId, editionId, format: 'pdf' });
    assert.equal(code(reply), 'EXPORT_UNAVAILABLE');
    assert.equal(reply.data, undefined);
    assert.equal(h.calls.includes('export-fetch'), stage === 'fetch');
  }
});

test('V4 no activado usa el mismo preflight y redacta IDs privados de configuración antes de renderizar', () => {
  const h = harness();
  const display = h.useGoogleRenderer();
  const reportId = report(h);
  const folder = h.props.SIAC_WORKSPACE_EVIDENCE_FOLDER_ID;
  good(h.rpc('assignSection', { reportId, sectionId: 'a', assignee: author, revision: 0 }));
  h.as(author);
  good(h.rpc('saveContent', { reportId, sectionId: 'a', revision: 1,
    content: `Visible ${folder} y https://drive.google.com/open?id=otra-referencia-privada` }));
  h.as(coordinator);
  assert.equal(good(h.rpc('exportDocument', { reportId, format: 'pdf' })).filename, 'borrador-siac.pdf');
  const serialized = JSON.stringify(display);
  assert.match(serialized, /Visible/);
  assert.ok(!serialized.includes(folder));
  assert.ok(!serialized.includes('drive.google.com'));
  h.as(author);
  good(h.rpc('saveContent', { reportId, sectionId: 'a', revision: 2, content: 'a\n'.repeat(3000) }));
  // Force a separate, valid by-domain section to take the combined Docs work
  // over budget without crossing the text limit of either individual section.
  h.as(coordinator);
  good(h.rpc('assignSection', { reportId, sectionId: 'b', assignee: author, revision: 0 }));
  h.as(author);
  good(h.rpc('saveContent', { reportId, sectionId: 'b', revision: 1, content: 'b\n'.repeat(3000) }));
  h.as(coordinator);
  const created = h.calls.filter(call => call === 'create-doc').length;
  assert.equal(code(h.rpc('exportDocument', { reportId, format: 'pdf' })), 'EXPORT_UNAVAILABLE');
  assert.equal(h.calls.filter(call => call === 'create-doc').length, created);
});

test('workflowGet no divulga detalles vivos no asignados al revisor designado', () => {
  const h = harness();
  const w = workflow(h);
  w.action('workflowAssign', { sectionId: 'a', assignees: [author] });
  const e = w.upload();
  const full = good(h.rpc('workflowGet', { reportId: w.reportId }));
  assert.ok(full.history.some(item => item.evidenceId === e.evidenceId));
  h.as(reviewer);
  const limited = good(h.rpc('workflowGet', { reportId: w.reportId }));
  assert.ok(!limited.history.some(item => item.sectionId === 'a' || item.evidenceId === e.evidenceId));
  assert.ok(limited.editions.every(edition => edition.submittedAt));
});
