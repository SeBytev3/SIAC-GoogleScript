const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { workspaceFixture } = require('./fixtures/siac4-workspace-services.cjs');
const { makeEvidencePair } = require('../scripts/siac3-example-fixture.cjs');

const root = path.resolve(__dirname, '..');
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const opaque = n => Buffer.alloc(32, n).toString('base64url');
const bytes = [37, 80, 68, 70, 45, 10];
const sha256 = value => createHash('sha256').update(Buffer.from(value)).digest('hex');
const manifest = { mimeType: 'application/pdf', byteLength: bytes.length, sha256: sha256(bytes) };
const json = value => JSON.parse(JSON.stringify(value));
const ok = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return json(result.data); };
const denied = (result, code) => {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, code);
  assert.deepEqual(Object.keys(result).sort(), ['error', 'ok']);
};

function fixture({ localHeaders = ['Valor'] } = {}) {
  let held = false, next = 500, enabled = true, registered = 0, locks;
  const events = [], principals = new Map(), ports = {}, counters = { decode: 0, stage: 0, read: 0, callback: 0, transactions: 0 };
  const unlocked = () => assert.equal(held, false, 'external I/O inside journal/registry lock');
  const inLock = work => {
    unlocked();
    const lock = locks?.getScriptLock();
    if (lock) assert.equal(lock.tryLock(1), true, 'managed provider lock must not nest');
    held = true;
    try { return work(store); } finally { held = false; lock?.releaseLock(); }
  };
  const store = {};
  const config = {
    eventCapacity: 2000, docsExport: false, ownerEmail: 'custodian@gmail.com',
    spreadsheetId: 'SYNTHETIC_PRIVATE_BOOK', docsFolderId: 'SYNTHETIC_PRIVATE_DOCS',
    evidenceFolderId: 'SYNTHETIC_PRIVATE_EVIDENCE', journalId: 'SYNTHETIC_PRIVATE_JOURNAL', secret: 'a'.repeat(64),
    workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: [] },
  };
  const runtime = {
    config, requireConfig() { if (!enabled) throw Error('paused'); return config; },
    requirePrivateCustody() { unlocked(); runtime.requireConfig(); ports.custody?.(); return config; },
    journalTransaction(work) {
      runtime.requireConfig();
      counters.transactions++;
      let staged;
      const result = inLock(s => work(json(events), event => {
        assert.equal(staged, undefined); staged = json(event);
        ports.beforeAppend?.();
      }, s));
      if (staged) { events.push(staged); ports.afterAppend?.(staged); }
      return result;
    },
    transaction: inLock,
    auth: {
      session(token, s) {
        assert.equal(s, store); assert.equal(held, true);
        const p = principals.get(token); return p?.active ? p : null;
      },
      callback(payload) {
        unlocked(); counters.callback++; ports.callback?.(payload);
        return { attemptId: opaque(55), handoff: opaque(56), secret: 'do-not-render' };
      },
      begin() { return { attemptId: opaque(55), authorizationUrl: 'https://accounts.google.com/start', extra: 'private' }; },
      redeem() { return { session: opaque(57), expiresAt: 12345, extra: 'private' }; },
      logout(token) { principals.get(token).active = false; },
    },
    registry: {
      state(s) { assert.equal(s, store); assert.equal(held, true); return { principals }; },
      mutate(s, authority, command) {
        assert.equal(s, store); assert.equal(held, true); assert.equal(authority.id, admin.id);
        return { requestId: command.requestId, action: command.action, principalId: coord.id,
          ordinal: ++registered, replayed: false, secret: config.secret, admissionCode: opaque(52), expiresAt: 10000 };
      },
    },
  };
  const sandbox = vm.createContext({
    Utilities: {
      getUuid: () => uuid(next++),
      computeDigest: (_, value) => [...Buffer.from(sha256(value), 'hex')],
      DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
      base64Decode: value => { counters.decode++; return [...Buffer.from(value, 'base64')]; },
      base64Encode: value => { ports.encode?.(); return Buffer.from(value).toString('base64'); },
    },
    HtmlService: {
      createTemplateFromFile(name) { return { evaluate: () => html(name) }; },
      createHtmlOutput: html,
    },
    siacGmailRuntime_: () => runtime,
    siacCatalog_: () => [{ id: 'synthetic', title: 'Plantilla sintética', year: 2025,
      nodes: [{ id: 'a', parentId: null, title: 'Tema visible', kind: 'sección' },
        { id: 'b', parentId: 'a', title: 'Tema reservado', kind: 'sección' },
        { id: 'c', parentId: 'b', title: 'Tercer tema', kind: 'sección' }] }],
    siacProgramSeed_: () => [],
    siacDocumentLayouts_: () => ({ synthetic: {
      a: { number: '9.9', tables: [{ id: 'local', title: 'Tabla local', headers: localHeaders },
        { id: 'out', anchorId: 'b', title: 'Tabla de otro destino', headers: ['Dato'] }] },
      b: { tables: [{ id: 'in', anchorId: 'a', title: 'Tabla de otro origen', headers: ['Dato'] }] },
    } }),
  });
  function html(content) { return { getContent: () => content, addMetaTag() { return this; } }; }
  function load(list, folder) {
    for (const name of list) {
      const file = path.join(root, folder, `${name}.gs`);
      if (!fs.existsSync(file)) continue; // RED resolves the missing route at the API boundary.
      vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    }
  }
  load(['Validation', 'Domain', 'Journal', 'Workflow', 'Documents', 'Workspace', 'WorkspaceEvidence',
    'GoogleExport', 'WorkspaceDrive'], 'src');
  load(['GmailOidc', 'GmailRegistry', 'GmailPolicy', 'GmailProjection', 'GmailWorkflow', 'GmailCustody', 'GmailCode'], 'profiles/gmail/src');
  const realDriveStore = sandbox.siacWorkspaceDriveStore_;
  const realStorageKey = sandbox.siacWorkspaceStorageUuid_;
  const realStage = sandbox.siacGmailStageEvidence_;
  const realOpen = sandbox.siacGmailOpenPrivateDocument_;
  const realWorkspaceOpen = sandbox.siacWorkspacePrivateDocument_;
  const realVerifyDoc = sandbox.siacWorkspaceVerifyPrivateDocument_;
  const realExport = sandbox.siacGmailRenderPrivateEdition_;
  sandbox.siacWorkspaceStorageUuid_ = (_, key) => {
    const hash = sha256(JSON.stringify(key));
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  sandbox.siacWorkspaceValidateEvidence_ = () => { unlocked(); return manifest; };
  sandbox.siacWorkspaceDriveStore_ = () => ({
    stage(intent) {
      unlocked(); counters.stage++; ports.stage?.(intent);
      return { storageId: intent.storageId, ...manifest };
    },
    read(resolved) {
      unlocked(); counters.read++; ports.read?.(resolved);
      return bytes;
    },
  });
  sandbox.siacWorkspacePrivateDocument_ = () => { unlocked(); ports.createDoc?.(); return {}; };
  sandbox.siacGmailOpenPrivateDocument_ = (...args) => sandbox.siacWorkspacePrivateDocument_(...args);
  sandbox.siacGmailStageEvidence_ = (runtime, upload) => sandbox.siacWorkspaceDriveStore_().stage(upload);
  sandbox.siacWorkspaceVerifyPrivateDocument_ = () => { unlocked(); ports.verifyDoc?.(); };
  sandbox.siacGmailRenderPrivateEdition_ = (runtime, format, edition, reauthorize) => {
    unlocked(); reauthorize(); sandbox.siacGmailOpenPrivateDocument_(runtime, reauthorize);
    ports.render?.(); reauthorize();
    ports.export?.(); reauthorize();
    return { mimeType: 'application/pdf', base64: Buffer.from(bytes).toString('base64'), id: 'SYNTHETIC_PRIVATE_DOCUMENT' };
  };

  const person = (n, grants = []) => {
    const id = opaque(n);
    const p = { id, email: `person${n}@gmail.com`, journalActorKey: `actor${n}@actors.siac.invalid`,
      active: true, epoch: 1, status: 'bound', grants, identity: { sub: `identity-${n}` },
      admission: { hash: `hash-${n}`, expiresAt: 100 } };
    principals.set(id, p); return p;
  };
  const admin = person(1, [{ role: 'admin' }]);
  const coord = person(2), author = person(3), reviewer = person(4), approver = person(5), reader = person(6);
  const other = person(7);
  const invoke = (name, ...args) => {
    assert.equal(typeof sandbox[name], 'function', `Missing route ${name}`);
    return sandbox[name](...args);
  };
  const rpc = (p, action, payload = {}) => invoke('rpc', action, payload, p?.id);
  const run = (p, action, payload) => ok(rpc(p, action, payload));
  function program(name) { return run(admin, 'createProgram', { name }).id; }
  function report(programId, title) {
    coord.grants.push({ role: 'coordination', programId });
    return run(coord, 'createReport', { programId, title, macrostructureId: 'synthetic', period: '2026-2', reportYear: 2026 }).id;
  }
  function setup() {
    const programId = program('Programa uno'), reportId = report(programId, 'Informe uno');
    const scope = { programId, reportId };
    author.grants = [{ role: 'author', ...scope, sectionId: 'a' }];
    reviewer.grants = [{ role: 'reviewer', ...scope }];
    approver.grants = [{ role: 'approver', ...scope }];
    reader.grants = [{ role: 'reader', ...scope, sectionId: 'a' }];
    let { editionId, revision } = run(coord, 'workflowActivate', { reportId, reviewerId: reviewer.id, operationId: uuid(next++) });
    const command = more => ({ reportId, editionId, expectedRevision: revision, operationId: uuid(next++), ...more });
    function advance(p, action, fields) {
      const sent = command(fields);
      const result = run(p, action, sent);
      ({ editionId, revision } = result);
      return { sent, result };
    }
    const assign = (p, sectionId) => advance(coord, 'workflowAssign', { sectionId, assignees: p ? [p.id] : [] });
    const transition = (p, transition, observation) => advance(p, 'workflowTransition', { transition, ...(observation ? { observation } : {}) });
    assign(author, 'a');
    return { ...scope, command, advance, transition, assign, get editionId() { return editionId; },
      accept: () => { transition(coord, 'submit'); transition(reviewer, 'validate'); transition(approver, 'approve'); } };
  }
  function realVault(edge, docs = false) {
    for (const key of ['Drive', 'Sheets', 'SpreadsheetApp', 'ScriptApp', 'LockService', 'UrlFetchApp']) {
      sandbox[key] = edge.services[key];
    }
    sandbox.Utilities = { ...edge.services.Utilities, getUuid: sandbox.Utilities.getUuid };
    delete sandbox.siacWorkspaceValidateEvidence_;
    load(['WorkspaceSheets', 'WorkspaceDriveClaims', 'DriveEvidence', 'WorkspaceEvidenceValidation'], 'src');
    sandbox.siacWorkspaceDriveStore_ = realDriveStore;
    sandbox.siacWorkspaceStorageUuid_ = realStorageKey;
    if (realStage) sandbox.siacGmailStageEvidence_ = realStage;
    Object.assign(config, edge.config);
    sandbox.siacWorkspaceDriveSetupClaims_(config);
    locks = edge.services.LockService;
    if (docs) {
      sandbox.DocumentApp = edge.services.DocumentApp;
      sandbox.siacDocumentLogoBase64_ = () =>
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 9, 18, 0, 0, 0, 246]).toString('base64');
      sandbox.siacGmailRenderPrivateEdition_ = realExport;
      sandbox.siacWorkspaceVerifyPrivateDocument_ = realVerifyDoc;
      if (realOpen) sandbox.siacGmailOpenPrivateDocument_ = realOpen;
      sandbox.siacWorkspacePrivateDocument_ = realWorkspaceOpen;
    }
  }
  return { invoke, rpc, run, events, ports, counters, config, person, admin, coord, author, reviewer, approver, reader, other,
    program, report, setup, realVault, pause: () => { enabled = false; }, roster: principals };
}

test('canonical report parent and exact edition deny scope substitution', () => {
  const f = fixture(), one = f.setup();
  const programId = f.program('Programa dos'), reportId = f.report(programId, 'Informe dos');
  f.reviewer.grants.push({ role: 'reviewer', programId, reportId });
  f.approver.grants.push({ role: 'approver', programId, reportId });
  const two = f.run(f.coord, 'workflowActivate', { reportId, reviewerId: f.reviewer.id, operationId: uuid(72) });
  denied(f.rpc(f.coord, 'getReport', { programId: one.programId, reportId }), 'NOT_FOUND');
  denied(f.rpc(f.coord, 'workflowReadEdition', { reportId: one.reportId, editionId: two.editionId }), 'NOT_FOUND');
  denied(f.rpc(f.author, 'getReport', { reportId, sectionId: 'a' }), 'NOT_FOUND');
  denied(f.rpc(f.admin, 'getReport', { reportId: one.reportId }), 'NOT_FOUND');
  assert.deepEqual(f.run(f.admin, 'list').reports, []);
  assert.deepEqual(f.run(f.author, 'list').reports.map(r => r.id), [one.reportId]);
});

test('one journal transaction returns the same scoped report, workflow and evidence', () => {
  const f = fixture(), w = f.setup();
  const request = { reportId: w.reportId };
  w.advance(f.author, 'saveContent', { sectionId: 'a', revision: 1, content: 'Texto para revisión' });
  w.advance(f.author, 'evidenceLink', { sectionIds: ['a'], title: 'Anexo visible', url: 'https://example.com/visible' });
  const verify = who => {
    const start = f.counters.transactions;
    const bundle = f.run(who, 'reportBundle', request);
    assert.equal(f.counters.transactions - start, 1);
    const flow = f.run(who, 'workflowGet', request);
    const view = { ...request, editionId: flow.editionId, source: flow.source };
    assert.deepEqual(bundle, {
      flow,
      report: f.run(who, 'getReport', view),
      evidence: f.run(who, 'evidenceList', view).items,
    });
    assert.equal(f.counters.transactions - start, 4);
    return bundle;
  };
  assert.deepEqual(verify(f.author).report.sections.map(s => s.id), ['a']);
  assert.equal(verify(f.coord).flow.source, 'live');
  denied(f.rpc(f.reader, 'reportBundle', request), 'NOT_FOUND');
  denied(f.rpc(f.other, 'reportBundle', request), 'NOT_FOUND');
  w.transition(f.coord, 'submit');
  assert.equal(verify(f.reviewer).flow.source, 'frozen');
  w.transition(f.reviewer, 'validate');
  assert.equal(verify(f.approver).flow.source, 'frozen');
  w.transition(f.approver, 'approve');
  assert.deepEqual(verify(f.reader).report.sections.map(s => s.id), ['a']);
});

test('separated author, reviewer and approver use exact editions and eligible report roster', () => {
  const f = fixture(), w = f.setup();
  denied(f.rpc(f.reviewer, 'getReport', { reportId: w.reportId }), 'NOT_FOUND');
  denied(f.rpc(f.approver, 'getReport', { reportId: w.reportId }), 'NOT_FOUND');
  denied(f.rpc(f.coord, 'workflowAssign', w.command({ sectionId: 'b', assignees: [f.author.id] })), 'NOT_FOUND');
  w.advance(f.author, 'saveContent', { sectionId: 'a', revision: 1, content: 'Texto inicial' });
  const approverGrants = f.approver.grants;
  f.approver.grants = [{ role: 'approver', programId: w.programId, reportId: 'another-report' }];
  denied(f.rpc(f.coord, 'workflowTransition', w.command({ transition: 'submit' })), 'INVALID_STATE');
  f.approver.grants = approverGrants;
  w.transition(f.coord, 'submit');
  const frozen = w.editionId;
  assert.equal(f.run(f.reviewer, 'workflowGet', { reportId: w.reportId }).source, 'frozen');
  w.transition(f.reviewer, 'return', 'Revisar el texto');
  w.advance(f.author, 'saveContent', { sectionId: 'a', revision: 2, content: 'Texto corregido' });
  w.transition(f.coord, 'submit');
  assert.notEqual(frozen, w.editionId);
  assert.equal(f.run(f.reviewer, 'workflowReadEdition', { reportId: w.reportId, editionId: frozen }).sections[0].content, 'Texto inicial');
  w.transition(f.reviewer, 'validate');
  denied(f.rpc(f.coord, 'workflowTransition', w.command({ transition: 'approve' })), 'NOT_FOUND');
  f.reviewer.grants.push(...f.approver.grants);
  denied(f.rpc(f.reviewer, 'workflowTransition', w.command({ transition: 'approve' })), 'NOT_FOUND');
  w.transition(f.approver, 'approve');
  assert.deepEqual(f.run(f.reader, 'getReport', { reportId: w.reportId }).sections.map(s => s.content), ['Texto corregido']);
  assert.deepEqual(f.events.filter(e => e.action === 'saveContent').map(e => e.actor),
    [{ email: f.author.journalActorKey, role: 'contributor' }, { email: f.author.journalActorKey, role: 'contributor' }]);
  f.reviewer.grants = [];
  denied(f.rpc(f.reviewer, 'workflowGet', { reportId: w.reportId }), 'NOT_FOUND');
});

test('partial snapshots hide table sources, anchors, annexes, numbering and later editions', () => {
  const f = fixture(), w = f.setup();
  f.author.grants.push({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId: 'b' });
  w.assign(f.author, 'b');
  w.advance(f.author, 'saveMaterials', { sectionId: 'a', revision: 1, references: [],
    tables: [{ templateId: 'local', rows: [['LOCAL']] }, { templateId: 'out', rows: [['OUT']] }] });
  w.advance(f.author, 'saveMaterials', { sectionId: 'b', revision: 1, references: [],
    tables: [{ templateId: 'in', rows: [['IN-PRIVATE']] }] });
  w.advance(f.author, 'evidenceLink', { title: 'Anexo visible', sectionIds: ['a'], url: 'https://example.com/visible' });
  w.advance(f.author, 'evidenceLink', { title: 'Anexo reservado', sectionIds: ['b'], url: 'https://example.com/private' });
  w.accept();
  const approved = w.editionId;
  w.transition(f.coord, 'correct');
  const dto = f.run(f.reader, 'workflowReadEdition', { reportId: w.reportId, editionId: approved });
  assert.deepEqual(dto.sections.map(s => s.id), ['a']);
  assert.deepEqual(dto.sections[0].savedTables, [{ templateId: 'local', rows: [['LOCAL']] }]);
  assert.deepEqual(dto.sections[0].annexes.map(a => a.title), ['Anexo visible']);
  assert.doesNotMatch(JSON.stringify(dto), /9\.9|OUT|IN-PRIVATE|reservad|documentLayout|evidenceIndex|history|path|actors\.siac/);
  denied(f.rpc(f.reader, 'workflowReadEdition', { reportId: w.reportId, editionId: w.editionId }), 'NOT_FOUND');
  assert.deepEqual(f.run(f.reader, 'workflowGet', { reportId: w.reportId }).editions.map(e => e.editionId), [approved]);
});

test('attach requires a visible original binding with the current version plus every writable destination', () => {
  const f = fixture(), w = f.setup();
  f.author.grants.push({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId: 'b' });
  w.assign(f.author, 'b');
  const { result: old } = w.advance(f.author, 'evidenceLink', {
    sectionIds: ['a'], title: 'Uno', url: 'https://example.com/one',
  });
  denied(f.rpc(f.author, 'evidenceAttach', w.command({
    evidenceId: old.evidenceId, versionId: old.versionId, sectionIds: ['b', 'c'],
  })), 'NOT_FOUND');
  const { sent } = w.advance(f.author, 'evidenceAttach', {
    evidenceId: old.evidenceId, versionId: old.versionId, sectionIds: ['b'],
  });
  w.advance(f.author, 'evidenceLink', {
    evidenceId: old.evidenceId, sectionIds: ['a'], title: 'Dos', url: 'https://example.com/two',
  });
  denied(f.rpc(f.author, 'evidenceAttach', sent), 'NOT_FOUND');
});

test('assignment or grant loss denies an exact idempotent receipt', () => {
  const f = fixture(), w = f.setup();
  const { sent, result } = w.advance(f.author, 'saveContent', { sectionId: 'a', revision: 1, content: 'Mi sección' });
  assert.deepEqual(f.run(f.author, 'saveContent', sent), result);
  w.assign(null, 'a');
  denied(f.rpc(f.author, 'saveContent', sent), 'NOT_FOUND');
});

const upload = w => ({ command: w.command({ sectionIds: ['a'], title: 'PDF de prueba' }),
  fileName: 'archivo.pdf', mimeType: manifest.mimeType, base64: Buffer.from(bytes).toString('base64') });

test('upload admits before decoding and loss during private stage leaves no event or receipt', () => {
  const f = fixture(), w = f.setup(), request = upload(w);
  denied(f.rpc(f.other, 'evidenceUpload', request), 'NOT_FOUND');
  assert.equal(f.counters.decode, 0);
  f.ports.stage = () => { f.author.grants = []; };
  denied(f.rpc(f.author, 'evidenceUpload', request), 'NOT_FOUND');
  assert.equal(f.counters.stage, 1);
  assert.equal(f.events.filter(e => e.action === 'evidenceBlob').length, 0);
});

test('upload receipt and operation status are reauthorized after append against the exact tuple', () => {
  const f = fixture(), w = f.setup(), request = upload(w);
  f.ports.afterAppend = event => { if (event.action === 'evidenceBlob') f.author.grants = []; };
  denied(f.rpc(f.author, 'evidenceUpload', request), 'NOT_FOUND');
  assert.equal(f.events.filter(e => e.action === 'evidenceBlob').length, 1);
  const { reportId, editionId, operationId, expectedRevision } = request.command;
  const key = { reportId, editionId, operationId, expectedRevision };
  denied(f.rpc(f.author, 'evidenceOperationStatus', key), 'NOT_FOUND');
  f.author.grants = [{ role: 'author', programId: w.programId, reportId, sectionId: 'a' }];
  assert.deepEqual(f.run(f.author, 'evidenceOperationStatus', key), { committed: true });
  denied(f.rpc(f.author, 'evidenceOperationStatus', { ...key, expectedRevision: expectedRevision + 1 }), 'NOT_FOUND');
  assert.equal(f.run(f.author, 'evidenceUpload', request).reportId, reportId);
  assert.equal(f.counters.stage, 1);
});

test('download resolves frozen binding and revocation during read or final encoding suppresses delivery', () => {
  const f = fixture(), w = f.setup(), request = upload(w);
  const { evidenceId, versionId, revision } = f.run(f.author, 'evidenceUpload', request);
  const download = { reportId: w.reportId, editionId: w.editionId, evidenceId, versionId };
  const step = { ...w.command({ transition: 'submit' }), expectedRevision: revision };
  denied(f.rpc(f.reviewer, 'evidenceDownload', download), 'NOT_FOUND');
  f.run(f.coord, 'workflowTransition', step);
  const reviewerGrants = f.reviewer.grants;
  f.ports.read = () => { f.reviewer.grants = []; };
  denied(f.rpc(f.reviewer, 'evidenceDownload', download), 'NOT_FOUND');
  f.reviewer.grants = reviewerGrants;
  f.ports.read = null;
  const delivered = f.run(f.reviewer, 'evidenceDownload', download);
  assert.equal(delivered.base64, request.base64);
  assert.doesNotMatch(JSON.stringify(delivered), /private-|storageId|sha256/);
  f.ports.encode = () => { f.reviewer.grants = []; };
  denied(f.rpc(f.reviewer, 'evidenceDownload', download), 'NOT_FOUND');
  assert.equal(f.counters.read, 3);
});

test('export is off by default, edition-fixed, and checks permission again during Docs and Drive', () => {
  const f = fixture(), w = f.setup(), request = { reportId: w.reportId, editionId: w.editionId, format: 'pdf' };
  denied(f.rpc(f.coord, 'exportDocument', request), 'EXPORT_UNAVAILABLE');
  f.config.docsExport = true;
  denied(f.rpc(f.coord, 'exportDocument', request), 'NOT_FOUND');
  w.transition(f.coord, 'submit');
  denied(f.rpc(f.reviewer, 'exportDocument', request), 'NOT_FOUND');
  assert.deepEqual(f.run(f.coord, 'exportDocument', request), {
    filename: 'edicion-siac.pdf', mimeType: 'application/pdf', base64: Buffer.from(bytes).toString('base64'),
  });
  const coordGrants = f.coord.grants;
  f.ports.render = () => { f.coord.grants = []; };
  denied(f.rpc(f.coord, 'exportDocument', request), 'NOT_FOUND');
  f.coord.grants = coordGrants;
  f.ports.render = null;
  f.ports.export = () => { f.coord.grants = []; };
  denied(f.rpc(f.coord, 'exportDocument', request), 'NOT_FOUND');
});

test('public callback accepts only an unambiguous Google return and emits only a canonical handoff', () => {
  const f = fixture(), state = opaque(44), code = 'synthetic-code-do-not-render';
  assert.match(f.invoke('doGet', {}).getContent(), /GmailIndex/);
  for (const parameters of [
    { state: [state, state], code: [code] },
    { state: [state], code: [code, code] },
    { state: [state], code: [code], error: ['access_denied'] },
    { state: [state], code: ['bad code'] },
    { state: ['not-canonical'], code: [code] },
    { state: [state] },
  ]) assert.doesNotMatch(f.invoke('doGet', { parameters }).getContent(), /GmailIndex|synthetic-code|access_denied/);
  assert.equal(f.counters.callback, 0);
  const text = f.invoke('doGet', { parameters: { code: [code], state: [state], scope: ['openid email'] } }).getContent();
  assert.match(text, new RegExp(opaque(56)));
  assert.doesNotMatch(text, new RegExp(`${code}|${state}|${opaque(55)}|do-not-render`));
  f.pause();
  assert.doesNotMatch(f.invoke('doGet', {}).getContent(), /GmailIndex/);
});

test('browser authentication wrappers only accept the declared inputs and expose the minimum DTO', () => {
  const f = fixture(), challenge = opaque(43), admissionCode = opaque(44), proof = opaque(45);
  assert.deepEqual(ok(f.invoke('authBegin', { challenge, admissionCode })),
    { attemptId: opaque(55), authorizationUrl: 'https://accounts.google.com/start' });
  denied(f.invoke('authBegin', { challenge, admissionCode, issuer: 'not-supplied' }), 'UNAUTHENTICATED');
  assert.deepEqual(ok(f.invoke('authRedeem', { attemptId: opaque(55), proof, handoff: opaque(56) })),
    { session: opaque(57), expiresAt: 12345 });
  denied(f.invoke('authRedeem', { attemptId: opaque(55), proof, handoff: opaque(56), token: 'not-supplied' }), 'UNAUTHENTICATED');
  assert.deepEqual(ok(f.invoke('authLogout', f.admin.id)), { loggedOut: true });
  denied(f.rpc(f.admin, 'list'), 'UNAUTHENTICATED');
});

test('registry UI is admin-session-only, redacted and does not permit editor commands', () => {
  const f = fixture(), pending = f.person(9);
  pending.active = false; pending.status = 'pending'; pending.observation = { sub: 'pending-exact-sub', at: 123 };
  denied(f.rpc(f.coord, 'registryList'), 'NOT_FOUND');
  const dto = f.run(f.admin, 'registryList');
  assert.match(JSON.stringify(dto), /pending-exact-sub/);
  assert.doesNotMatch(JSON.stringify(dto), /identity-|hash-|journalActorKey|actors\.siac|observation|secret/);
  denied(f.rpc(f.admin, 'registryMutate', { action: 'bootstrapInvite', requestId: uuid(61), email: 'new@gmail.com' }), 'INVALID_INPUT');
  const receipt = f.run(f.admin, 'registryMutate', { action: 'issueAdmission', requestId: uuid(62), principalId: f.coord.id });
  assert.equal(receipt.admissionCode, opaque(52));
  assert.equal(receipt.secret, undefined);
  denied(f.rpc(f.admin, 'evidenceReconcile'), 'INVALID_ACTION');
});

test('section DTO keeps title-only references and drops private links, without falling back from frozen data', () => {
  const f = fixture(), w = f.setup();
  w.advance(f.author, 'saveMaterials', {
    sectionId: 'a', revision: 1, tables: [], references: [
      { title: 'Referencia sin URL' },
      { title: 'Documento', url: 'https://drive.google.com/file/d/SYNTHETIC_PRIVATE_DOCS/view' },
    ],
  });
  w.accept();
  assert.deepEqual(f.run(f.reader, 'getReport', { reportId: w.reportId }).sections[0].references,
    [{ title: 'Referencia sin URL' }, { title: 'Documento' }]);
});

test('evidence write denial does not distinguish reserved and unknown section IDs', () => {
  const f = fixture(), w = f.setup();
  for (const sectionId of ['b', 'not-a-section']) {
    denied(f.rpc(f.author, 'evidenceLink', w.command({
      sectionIds: [sectionId], title: 'Anexo', url: 'https://example.com/synthetic',
    })), 'NOT_FOUND');
  }
});

test('evidence responsibility requires an assignment, not merely a matching grant', () => {
  const f = fixture(), w = f.setup();
  f.other.grants = [...f.author.grants];
  denied(f.rpc(f.author, 'evidenceLink', w.command({
    sectionIds: ['a'], title: 'Anexo', url: 'https://example.com/synthetic',
    metadata: { responsible: f.other.id },
  })), 'NOT_FOUND');
});

test('report creation acknowledgement uses the original creation authority after the journal write', () => {
  const f = fixture(), programId = f.program('Programa uno');
  f.coord.grants = [{ role: 'coordination', programId }];
  f.ports.afterAppend = event => {
    if (event.action === 'createReport') {
      f.coord.grants = [{ role: 'coordination', programId, reportId: event.data.report.id }];
    }
  };
  denied(f.rpc(f.coord, 'createReport', {
    programId, title: 'Informe', macrostructureId: 'synthetic', period: '2026-2', reportYear: 2026,
  }), 'NOT_FOUND');
  assert.equal(f.events.filter(e => e.action === 'createReport').length, 1);
});

test('section-scoped workflow DTO never lists editions visible only through a different section', () => {
  const f = fixture(), w = f.setup();
  f.author.grants.push({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId: 'b' });
  w.transition(f.coord, 'submit');
  const first = w.editionId;
  w.transition(f.reviewer, 'return', 'Solicitar ajuste');
  w.assign(f.author, 'b');
  w.transition(f.coord, 'submit');
  const dto = f.run(f.author, 'workflowGet', { reportId: w.reportId, editionId: w.editionId, sectionId: 'b' });
  assert.deepEqual(dto.editions.map(edition => edition.editionId), [w.editionId]);
  assert.notEqual(first, w.editionId);
});

test('submit cannot retrieve an old receipt if the report has no eligible approver anymore', () => {
  const f = fixture(), w = f.setup();
  const { sent } = w.transition(f.coord, 'submit');
  f.approver.grants = [];
  denied(f.rpc(f.coord, 'workflowTransition', sent), 'INVALID_STATE');
});

test('an explicit single-section view does not offer a replacement editor for incomplete tables', () => {
  const f = fixture(), w = f.setup();
  f.author.grants.push({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId: 'b' });
  w.assign(f.author, 'b');
  const all = f.run(f.author, 'getReport', { reportId: w.reportId });
  assert.equal(all.sections[0].canEditMaterials, true);
  assert.deepEqual(all.sections[0].tableTemplates.map(t => [t.id, t.canEdit]), [['local', true], ['out', true]]);
  const one = f.run(f.author, 'getReport', { reportId: w.reportId, sectionId: 'a' });
  assert.equal(one.sections[0].canEdit, true);
  assert.equal(one.sections[0].canEditMaterials, false);
  assert.deepEqual(one.sections[0].tableTemplates.map(t => [t.id, t.canEdit]), [['local', false]]);
});

test('only an explicit report/program reader grant admits binary download from an approved snapshot', () => {
  const f = fixture(), w = f.setup(), file = upload(w);
  const { evidenceId, versionId, revision } = f.run(f.author, 'evidenceUpload', file);
  const reportId = w.reportId, editionId = w.editionId;
  const step = (p, transition, expectedRevision) => f.run(p, 'workflowTransition', {
    ...w.command({ transition }), expectedRevision,
  }).revision;
  step(f.approver, 'approve', step(f.reviewer, 'validate', step(f.coord, 'submit', revision)));
  const request = { reportId, editionId, evidenceId, versionId };
  f.reader.grants.push(...['b', 'c'].map(sectionId => ({ ...f.reader.grants[0], sectionId })));
  assert.equal(f.run(f.reader, 'evidenceList', { reportId, editionId }).items[0].canDownload, false);
  denied(f.rpc(f.reader, 'evidenceDownload', request), 'NOT_FOUND');
  assert.equal(f.counters.read, 0);
  f.reader.grants = [{ role: 'reader', programId: w.programId, reportId }];
  assert.equal(f.run(f.reader, 'evidenceDownload', request).base64, file.base64);
});

test('Gmail workflow uses real V4 validation, reserve, ACL and verified read adapters with offline services', () => {
  const f = fixture(), edge = workspaceFixture({ actors: {}, policy: {}, exportFiles: new Map() });
  f.realVault(edge);
  const w = f.setup(), file = upload(w), { original } = makeEvidencePair();
  denied(f.rpc(f.author, 'evidenceUpload', file), 'UNSUPPORTED_MEDIA_TYPE');
  assert.equal(edge.claims().length, 0);
  file.base64 = original.toString('base64');
  const data = f.run(f.author, 'evidenceUpload', file);
  const [{ driveId, storageId }] = edge.claims();
  assert.deepEqual(edge.fileBytes(driveId), original);
  const request = { reportId: w.reportId, editionId: w.editionId, source: 'live',
    evidenceId: data.evidenceId, versionId: data.versionId };
  const download = f.run(f.author, 'evidenceDownload', request);
  assert.equal(download.base64, file.base64);
  assert.ok(!JSON.stringify({ data, download }).includes(driveId));
  assert.ok(!JSON.stringify({ data, download }).includes(storageId));
  edge.addReader(driveId, 'published');
  denied(f.rpc(f.author, 'evidenceDownload', request), 'EVIDENCE_UNAVAILABLE');
  edge.removeReader(driveId);
  edge.onNextMedia(() => { f.author.grants = []; });
  denied(f.rpc(f.author, 'evidenceDownload', request), 'NOT_FOUND');
});

test('export discards bytes when the exact frozen model changes during rendering even with unchanged grants', () => {
  const f = fixture(), w = f.setup();
  f.config.docsExport = true;
  w.transition(f.coord, 'submit');
  const request = { reportId: w.reportId, editionId: w.editionId, format: 'pdf' };
  f.ports.render = () => w.transition(f.reviewer, 'validate');
  denied(f.rpc(f.coord, 'exportDocument', request), 'NOT_FOUND');
});

function attachOnly(f, w, person) {
  person.grants.push({ role: 'coordination', programId: w.programId, reportId: w.reportId });
  const { result } = w.advance(f.author, 'evidenceLink', { title: 'Acta', sectionIds: ['a'], url: 'https://example.com/a' });
  w.advance(person, 'evidenceAttach', { evidenceId: result.evidenceId, versionId: result.versionId, sectionIds: ['b'] });
  return result;
}

test('reviewer who contributed only an active attachment cannot review the submission', () => {
  const f = fixture(), w = f.setup();
  const { evidenceId } = attachOnly(f, w, f.reviewer);
  const request = { reportId: w.reportId };
  assert.ok(!f.run(f.coord, 'workflowGet', request).transitions.includes('submit'));
  denied(f.rpc(f.coord, 'workflowTransition', w.command({ transition: 'submit' })), 'INVALID_STATE');
  w.advance(f.coord, 'evidenceLink', { evidenceId, title: 'Reemplazo', sectionIds: ['b'], url: 'https://example.com/b' });
  w.transition(f.coord, 'submit'); // The superseded destination is no longer an authored link.
  w.transition(f.reviewer, 'validate');
});

test('an inherited attachment author cannot approve or consolidate, and cannot be the sole approver candidate', () => {
  const f = fixture(), w = f.setup();
  attachOnly(f, w, f.approver);
  denied(f.rpc(f.coord, 'workflowTransition', w.command({ transition: 'submit' })), 'INVALID_STATE');
  f.other.grants = [{ role: 'approver', programId: w.programId, reportId: w.reportId }];
  w.transition(f.coord, 'submit');
  w.transition(f.reviewer, 'return', 'Complete la descripción.');
  w.transition(f.coord, 'submit'); // The second snapshot inherits the old binding.
  w.transition(f.reviewer, 'validate');
  denied(f.rpc(f.approver, 'workflowTransition', w.command({ transition: 'approve' })), 'NOT_FOUND');
  w.transition(f.other, 'approve');
  denied(f.rpc(f.approver, 'workflowTransition', w.command({ transition: 'consolidate' })), 'NOT_FOUND');
  f.other.grants.push({ role: 'coordination', programId: w.programId, reportId: w.reportId });
  assert.equal(w.transition(f.other, 'consolidate').result.state, 'Consolidado');
});

test('exact submit retries count only attachments active at that submission, not future or superseded links', () => {
  const f = fixture(), w = f.setup();
  f.other.grants = [{ role: 'approver', programId: w.programId, reportId: w.reportId }];
  const first = w.transition(f.coord, 'submit');
  w.transition(f.reviewer, 'return', 'Complete la descripción.');
  const { evidenceId } = attachOnly(f, w, f.approver);
  assert.deepEqual(f.run(f.coord, 'workflowTransition', first.sent), first.result);
  const second = w.transition(f.coord, 'submit');
  w.transition(f.reviewer, 'return', 'Complete otra descripción.');
  w.advance(f.coord, 'evidenceLink', { evidenceId, title: 'Reemplazo', sectionIds: ['b'], url: 'https://example.com/c' });
  f.other.grants = [];
  denied(f.rpc(f.coord, 'workflowTransition', second.sent), 'INVALID_STATE');
  assert.deepEqual(f.run(f.coord, 'workflowTransition', first.sent), first.result);
});

test('materials receipt preserves exact historic hidden rows across a coauthor interleaving, without widening the replay', () => {
  const f = fixture(), w = f.setup();
  const grant = sectionId => ({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId });
  f.other.grants = [grant('a'), grant('b')];
  w.advance(f.coord, 'workflowAssign', { sectionId: 'a', assignees: [f.author.id, f.other.id] });
  w.assign(f.other, 'b');
  const out = value => ({ templateId: 'out', rows: [[value]] });
  const local = { templateId: 'local', rows: [['Local']] };
  w.advance(f.other, 'saveMaterials', { sectionId: 'a', revision: 2, tables: [out('Oculta uno')], references: [] });
  const sent = w.command({ sectionId: 'a', revision: 3, tables: [local], references: [] });
  f.ports.afterAppend = event => {
    if (event.action === 'saveMaterials' && event.actor.email === f.author.journalActorKey) {
      f.run(f.other, 'saveMaterials', { ...w.command({ sectionId: 'a', revision: 4, tables: [local, out('Oculta dos')], references: [] }),
        expectedRevision: sent.expectedRevision + 1 });
    }
  };
  const receipt = f.run(f.author, 'saveMaterials', sent);
  assert.deepEqual(f.run(f.author, 'saveMaterials', sent), receipt);
  assert.doesNotMatch(JSON.stringify(receipt), /Oculta/);
  f.author.grants.push(grant('b'));
  const latest = f.run(f.coord, 'workflowGet', { reportId: w.reportId });
  f.run(f.coord, 'workflowAssign', { ...w.command({ sectionId: 'b', assignees: [f.author.id, f.other.id] }),
    expectedRevision: latest.revision });
  assert.deepEqual(f.run(f.author, 'saveMaterials', sent), receipt);
  denied(f.rpc(f.author, 'saveMaterials', { ...sent, tables: [local, out('Oculta uno')] }), 'CONFLICT');
});

test('visible materials edit preserves hidden cells, CRLF and omitted reference URLs only at explicit original origins', () => {
  const f = fixture({ localHeaders: ['Primera', 'Segunda'] }), w = f.setup();
  const removed = f.config.journalId;
  const survivor = `Línea uno\r\nLínea dos ${f.config.docsFolderId}`;
  const privateUrl = `https://drive.google.com/file/d/${f.config.evidenceFolderId}/view`;
  const initial = w.advance(f.author, 'saveMaterials', {
    sectionId: 'a', revision: 1, tables: [{ templateId: 'local', rows: [
      [removed, 'Retirar'], [survivor, 'Vecina sin editar'], ['Texto visible', 'Igual'],
    ] }],
    references: [{ title: 'Título a cambiar', url: privateUrl }, { title: 'Referencia retirada', url: 'https://example.com/old' }],
  });
  const section = f.run(f.author, 'getReport', { reportId: w.reportId }).sections[0];
  assert.deepEqual(section.savedTables[0].rows, [
    ['[…]', 'Retirar'], ['Línea uno\r\nLínea dos […]', 'Vecina sin editar'], ['Texto visible', 'Igual'],
  ]);
  assert.deepEqual(section.references[0], { title: 'Título a cambiar' });
  const sent = w.command({
    sectionId: 'a', revision: initial.result.sectionRevision, tables: [{ templateId: 'local', rows: [
      [section.savedTables[0].rows[1][0].replace('\r\n', '\n'), 'Vecina editada'],
      section.savedTables[0].rows[2], [section.savedTables[0].rows[0][0], 'Fila nueva'],
    ] }], references: [{ title: 'Título editado' }, { title: 'Referencia nueva' }],
    origins: { tables: [{ templateId: 'local', rowIndices: [1, 2, null] }], references: [0, null] },
  });
  const receipt = f.run(f.author, 'saveMaterials', sent);
  const saved = f.events.at(-1).data.command.input;
  assert.deepEqual(saved.tables, [{ templateId: 'local', rows: [
    [survivor, 'Vecina editada'], ['Texto visible', 'Igual'], ['[…]', 'Fila nueva'],
  ] }]);
  assert.deepEqual(saved.references, [{ title: 'Título editado', url: privateUrl }, { title: 'Referencia nueva' }]);
  assert.doesNotMatch(JSON.stringify(saved), new RegExp(removed));
  const read = f.run(f.author, 'getReport', { reportId: w.reportId }).sections[0];
  assert.deepEqual(read.references, [{ title: 'Título editado' }, { title: 'Referencia nueva' }]);
  const count = f.events.length;
  assert.deepEqual(f.run(f.author, 'saveMaterials', sent), receipt);
  denied(f.rpc(f.author, 'saveMaterials', { ...sent,
    origins: { ...sent.origins, tables: [{ templateId: 'local', rowIndices: [null, 2, null] }] } }), 'CONFLICT');
  denied(f.rpc(f.author, 'saveMaterials', { ...sent, operationId: uuid(902) }), 'CONFLICT');
  assert.equal(f.events.length, count);
});

test('materials origins cannot reuse or invent historic rows or references, or claim another template', () => {
  const f = fixture(), w = f.setup();
  const initial = w.advance(f.author, 'saveMaterials', { sectionId: 'a', revision: 1,
    tables: [{ templateId: 'local', rows: [['Antigua']] }], references: [{ title: 'Antigua' }] });
  const command = w.command({ sectionId: 'a', revision: initial.result.sectionRevision,
    tables: [{ templateId: 'local', rows: [['Una'], ['Otra']] }], references: [{ title: 'Primera' }, { title: 'Segunda' }] });
  const before = f.events.length;
  for (const [templateId, rowIndices, references] of [
    ['local', [0, 0], [0, null]], ['local', [1, null], [0, null]], ['local', [0, null], [0, 0]],
    ['local', [0, null], [2, null]], ['out', [0, null], [0, null]],
  ]) {
    denied(f.rpc(f.author, 'saveMaterials', { ...command, origins: { tables: [{ templateId, rowIndices }], references } }), 'INVALID_INPUT');
  }
  assert.equal(f.events.length, before);
});

function realUploadFixture() {
  const f = fixture(), { original } = makeEvidencePair();
  const edge = workspaceFixture({ actors: {}, policy: {}, exportFiles: new Map([['application/pdf', original]]) });
  f.realVault(edge, true);
  const w = f.setup(), payload = { ...upload(w), base64: original.toString('base64') };
  return { f, edge, w, payload };
}

test('upload revocation during the reservation ACL checks leaves no claim or Drive mutation', () => {
  const { f, edge, payload } = realUploadFixture();
  const list = edge.services.Drive.Permissions.list;
  let folderReads = 0;
  edge.services.Drive.Permissions.list = (id, options) => {
    const acl = list(id, options);
    if (id === edge.config.evidenceFolderId && options.includePermissionsForView === 'published' && ++folderReads === 1) {
      f.author.grants = [];
    }
    return acl;
  };
  denied(f.rpc(f.author, 'evidenceUpload', payload), 'NOT_FOUND');
  assert.equal(folderReads, 1);
  assert.equal(edge.claims().length, 0);
  assert.ok(!edge.calls.some(([operation]) => operation === 'create'));
});

test('upload revocation during metadata lookup never begins Drive create', () => {
  const { f, edge, payload } = realUploadFixture();
  const get = edge.services.Drive.Files.get;
  let metadataReads = 0;
  edge.services.Drive.Files.get = (id, options) => {
    if (id.startsWith('offline-private-binary-') && ++metadataReads === 2) f.author.grants = [];
    return get(id, options);
  };
  denied(f.rpc(f.author, 'evidenceUpload', payload), 'NOT_FOUND');
  assert.equal(edge.claims().length, 1);
  assert.equal(metadataReads, 2);
  assert.ok(!edge.calls.some(([operation]) => operation === 'create'));
  assert.ok(!f.events.some(event => event.action === 'evidenceBlob'));
});

test('export revocation during final folder ACL prevents creating even an empty Doc', () => {
  const { f, edge, w } = realUploadFixture();
  f.config.docsExport = true;
  w.transition(f.coord, 'submit');
  const list = edge.services.Drive.Permissions.list;
  let folderReads = 0;
  edge.services.Drive.Permissions.list = (id, options) => {
    const acl = list(id, options);
    if (id === edge.config.docsFolderId && options.includePermissionsForView === 'published' && ++folderReads === 1) {
      f.coord.grants = [];
    }
    return acl;
  };
  denied(f.rpc(f.coord, 'exportDocument', { reportId: w.reportId, editionId: w.editionId, format: 'pdf' }), 'NOT_FOUND');
  assert.equal(folderReads, 1);
  assert.ok(!edge.calls.some(([operation]) => operation === 'create'));
});

test('export revocation during open prevents build and revocation during build prevents save', () => {
  for (const phase of ['open', 'build']) {
    const { f, edge, w } = realUploadFixture();
    f.config.docsExport = true;
    w.transition(f.coord, 'submit');
    const open = edge.services.DocumentApp.openById;
    edge.services.DocumentApp.openById = id => {
      const doc = open(id);
      if (phase === 'open') f.coord.grants = [];
      else {
        const addFooter = doc.addFooter;
        doc.addFooter = () => { f.coord.grants = []; return addFooter(); };
      }
      return doc;
    };
    denied(f.rpc(f.coord, 'exportDocument', { reportId: w.reportId, editionId: w.editionId, format: 'pdf' }), 'NOT_FOUND');
    const [doc] = edge.documents.values();
    assert.equal(doc?.saved, false, phase);
    if (phase === 'open') assert.deepEqual(doc.body, []);
    assert.ok(!edge.calls.some(([op]) => op === 'export'));
  }
});

test('a pause observed after reading claims wins before reserve or either marker batch', () => {
  for (const target of ['reserve', 'attempted', 'verified']) {
    const { f, edge, payload } = realUploadFixture();
    const sheets = edge.services.Sheets.Spreadsheets;
    const get = sheets.get, batch = sheets.batchUpdate;
    const effects = [];
    let snapshots = 0;
    sheets.get = (id, options) => {
      const response = get(id, options);
      if (options.fields?.includes('rowMetadata') && options.ranges?.[0]?.startsWith('SIAC_DRIVE_CLAIMS')) {
        ++snapshots;
        if ((target === 'reserve' && snapshots === 2) ||
            (target === 'attempted' && effects.at(-1) === 0 && snapshots === 4) ||
            (target === 'verified' && effects.at(-1) === 1 && edge.calls.some(([op]) => op === 'media'))) f.pause();
      }
      return response;
    };
    sheets.batchUpdate = (body, id) => {
      effects.push(body.requests.find(request => request.updateCells)?.updateCells.start.columnIndex);
      return batch(body, id);
    };
    assert.equal(f.rpc(f.author, 'evidenceUpload', payload).ok, false, target);
    assert.deepEqual(effects, { reserve: [], attempted: [0], verified: [0, 1] }[target], target);
    assert.ok(!f.events.some(event => event.action === 'evidenceBlob'), target);
  }
});

test('implicit section read falls back to the older approved snapshot only for the requested authorized section', () => {
  const f = fixture(), w = f.setup();
  f.author.grants.push({ role: 'reader', programId: w.programId, reportId: w.reportId, sectionId: 'b' });
  w.accept();
  const approved = w.editionId;
  w.transition(f.coord, 'correct');
  const live = f.run(f.author, 'getReport', { reportId: w.reportId });
  assert.equal(live.source, 'live');
  const b = f.run(f.author, 'getReport', { reportId: w.reportId, sectionId: 'b' });
  assert.equal(b.source, 'frozen');
  assert.equal(b.editionId, approved);
  assert.deepEqual(b.sections.map(section => section.id), ['b']);
  denied(f.rpc(f.author, 'getReport', { reportId: w.reportId, sectionId: 'b', editionId: live.editionId, source: 'live' }),
    'NOT_FOUND');
});

test('the real shared Docs renderer does not print the frozen internal actor key', () => {
  const { f, edge, w } = realUploadFixture();
  f.config.docsExport = true;
  w.transition(f.coord, 'submit');
  const file = f.run(f.coord, 'exportDocument', { reportId: w.reportId, editionId: w.editionId, format: 'pdf' });
  assert.equal(file.mimeType, 'application/pdf');
  const [doc] = edge.documents.values();
  assert.ok(doc.saved);
  assert.match(doc.body.join('\n'), /Tema visible/);
  assert.doesNotMatch(doc.body.join('\n'), /actors\.siac|actor3|Responsable:/);
});

test('revocation during Docs getBody prevents the first renderer mutation', () => {
  const { f, edge, w } = realUploadFixture();
  f.config.docsExport = true;
  w.transition(f.coord, 'submit');
  const open = edge.services.DocumentApp.openById;
  let acquired = false, rendererMutations = 0;
  edge.services.DocumentApp.openById = id => {
    const doc = open(id), getBody = doc.getBody;
    doc.getBody = () => {
      const body = getBody();
      for (const name of ['setHeadingAttributes', 'appendImage', 'appendParagraph', 'appendTable']) {
        const mutate = body[name];
        body[name] = (...args) => { rendererMutations++; return mutate(...args); };
      }
      acquired = true;
      f.coord.grants = [];
      return body;
    };
    return doc;
  };
  denied(f.rpc(f.coord, 'exportDocument', { reportId: w.reportId, editionId: w.editionId, format: 'pdf' }), 'NOT_FOUND');
  assert.equal(acquired, true);
  assert.equal(rendererMutations, 0);
  assert.equal([...edge.documents.values()][0].saved, false);
  assert.ok(!edge.calls.some(([op]) => op === 'export'));
});

test('revocation during the provider OAuth token acquisition prevents the export fetch', () => {
  const { f, edge, w } = realUploadFixture();
  f.config.docsExport = true;
  w.transition(f.coord, 'submit');
  const getToken = edge.services.ScriptApp.getOAuthToken;
  let acquired = false;
  edge.services.ScriptApp.getOAuthToken = () => {
    const providerToken = getToken();
    acquired = true;
    f.coord.grants = [];
    return providerToken;
  };
  denied(f.rpc(f.coord, 'exportDocument', { reportId: w.reportId, editionId: w.editionId, format: 'pdf' }), 'NOT_FOUND');
  assert.equal(acquired, true);
  assert.equal([...edge.documents.values()][0].saved, true);
  assert.ok(!edge.calls.some(([op]) => op === 'export'));
});

function anchoredMaterial(f, w, writer) {
  const grant = sectionId => ({ role: 'author', programId: w.programId, reportId: w.reportId, sectionId });
  writer.grants = [grant('a'), grant('b')];
  if (writer.id !== f.author.id) w.advance(f.coord, 'workflowAssign', { sectionId: 'a', assignees: [writer.id, f.author.id] });
  w.assign(writer, 'b');
  w.advance(writer, 'saveMaterials', {
    sectionId: 'a', revision: writer.id === f.author.id ? 1 : 2,
    tables: [{ templateId: 'out', rows: [['Fila reservada']] }], references: [],
  });
}

test('exact materials retry denies a historical table deletion after loss of its anchor assignment', () => {
  const f = fixture(), w = f.setup();
  anchoredMaterial(f, w, f.author);
  const deleted = w.advance(f.author, 'saveMaterials', { sectionId: 'a', revision: 2, tables: [], references: [] });
  assert.deepEqual(f.run(f.author, 'saveMaterials', deleted.sent), deleted.result);
  w.assign(null, 'b');
  assert.equal(f.run(f.author, 'getReport', { reportId: w.reportId }).sections[0].canEdit, true);
  const count = f.events.length;
  denied(f.rpc(f.author, 'saveMaterials', deleted.sent), 'NOT_FOUND');
  assert.equal(f.events.length, count);
});

test('materials retry needs no authority over a table preserved by the server', () => {
  const f = fixture(), w = f.setup();
  anchoredMaterial(f, w, f.other);
  const { sent, result } = w.advance(f.author, 'saveMaterials', { sectionId: 'a', revision: 3, tables: [], references: [] });
  assert.deepEqual(f.run(f.author, 'saveMaterials', sent), result);
  assert.doesNotMatch(JSON.stringify(result), /Fila reservada/);
  const dto = f.run(f.coord, 'getReport', { reportId: w.reportId });
  assert.deepEqual(dto.sections[0].savedTables, [{ templateId: 'out', rows: [['Fila reservada']] }]);
});
