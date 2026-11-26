'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { promisify } = require('node:util');
const test = require('node:test');
const vm = require('node:vm');
const { buildPackage } = require('../scripts/stage-siac42-gmail.cjs');
const { zipStore } = require('../scripts/export-local-zip.cjs');

const chromium = { skip: process.env.SIAC4_CHROMIUM ? false : 'Requiere SIAC4_CHROMIUM ya instalado.' };
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const token = n => Buffer.alloc(32, n).toString('base64url');
const plain = value => JSON.parse(JSON.stringify(value));

test('paquete 4.2 completo empaqueta los módulos, exporta con medios y empaqueta anexos en ZIP', () => {
  const pkg = buildPackage();
  const names = pkg.map(file => file.name);
  for (const required of [
    'Siac42Bridge.gs', 'Siac42Hierarchy.gs', 'Siac42Deadlines.gs', 'Siac42Planning.gs',
    'Siac42UsersExcel.gs', 'Siac42ExcelGateway.gs', 'Siac42Word.gs', 'Siac42WordGateway.gs',
    'Siac42Charts.gs', 'Siac42DocumentMedia.gs', 'Siac42ChartGateway.gs',
  ]) {
    assert.ok(names.includes(required), `falta ${required}`);
  }
  const gas = vm.createContext({});
  for (const { name, bytes } of pkg) {
    if (name.endsWith('.gs')) vm.runInContext(bytes.toString('utf8'), gas, { filename: name });
  }
  let next = 1, held = false;
  const events = [], people = new Map(), store = {};
  const pngBytes = Buffer.from([
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 2,
    8, 2, 0, 0, 0, 0xfd, 0xd4, 0x9a, 0x73,
  ]);
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  const docExport = zipStore([['word/document.xml', '<w:document/>']]);
  const storage = new Map();
  const sha = bytes => createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  const blob = (raw, type, name) => {
    const buf = Buffer.from(raw);
    return {
      getBytes: () => Array.from(buf, b => b << 24 >> 24),
      getDataAsString: () => buf.toString('utf8'),
      getContentType: () => type,
      getName: () => name,
    };
  };
  gas.Utilities = {
    getUuid: () => uuid(next++),
    DigestAlgorithm: { SHA_256: 'sha256' },
    Charset: { UTF_8: 'utf8' },
    computeDigest: (alg, data) => Array.from(createHash(alg).update(Buffer.from(data)).digest(), b => b << 24 >> 24),
    computeHmacSha256Signature: (bytes, key) => Array.from(
      createHmac('sha256', Buffer.from(key)).update(Buffer.from(bytes)).digest(), b => b << 24 >> 24),
    base64Encode: bytes => Buffer.from(bytes).toString('base64'),
    base64Decode: str => Array.from(Buffer.from(str, 'base64'), b => b << 24 >> 24),
    newBlob: blob,
    zip: (parts, name) => blob(zipStore(parts.map(p => [p.getName(), Buffer.from(p.getBytes())])), 'application/zip', name),
  };
  gas.Charts = {
    ColumnType: { STRING: 'string', NUMBER: 'number' },
    Position: { BOTTOM: 'bottom', NONE: 'none' },
    newDataTable: () => ({ addColumn() {}, addRow() {}, build() { return {}; } }),
    newBarChart: () => ({
      setDataTable() { return this; }, setDimensions() { return this; }, setTitle() { return this; },
      setColors() { return this; }, setLegendPosition() { return this; },
      setXAxisTitle() { return this; }, setYAxisTitle() { return this; },
      build() { return { getAs: () => blob(pngBytes, 'image/png', 'chart.png') }; },
    }),
  };
  const paragraph = text => ({
    _text: text,
    setHeading() { return this; },
    editAsText() { return { setAttributes() {} }; },
  });
  const docBody = {
    _children: [],
    setHeadingAttributes() {},
    appendImage() { return { setWidth() { return this; }, setHeight() { return this; } }; },
    appendParagraph(t) { const p = paragraph(t); this._children.push(p); return p; },
    appendTable() { return { getCell: () => ({ setBackgroundColor() {}, editAsText: () => ({ setAttributes() {} }) }) }; },
    getChildIndex: node => docBody._children.indexOf(node),
    insertParagraph(i, t) { const p = paragraph(t); docBody._children.splice(i, 0, p); },
    insertImage(i) {
      docBody._children.splice(i, 0, { kind: 'img' });
      return {
        getWidth: () => 200, getHeight: () => 100,
        setWidth() { return this; }, setHeight() { return this; },
        setAltTitle() { return this; }, setAltDescription() { return this; },
      };
    },
  };
  gas.DocumentApp = {
    Attribute: { FONT_FAMILY: 'f', FONT_SIZE: 's', FOREGROUND_COLOR: 'c', BOLD: 'b', ITALIC: 'i' },
    ParagraphHeading: { NORMAL: 'NORMAL', TITLE: 'TITLE', HEADING1: 'H1', HEADING2: 'H2', HEADING3: 'H3', HEADING4: 'H4', HEADING5: 'H5', HEADING6: 'H6' },
  };
  gas.ScriptApp = { getOAuthToken: () => 'synthetic-token' };
  gas.UrlFetchApp = {
    fetch: () => ({ getResponseCode: () => 200, getContent: () => Array.from(docExport, b => b << 24 >> 24) }),
  };
  gas.siacGmailOpenPrivateDocument_ = () => ({
    getId: () => 'privateDocId1234567890',
    getBody: () => docBody,
    addFooter: () => ({ appendParagraph: t => paragraph(t) }),
    saveAndClose() {},
  });
  gas.siacWorkspaceVerifyPrivateDocument_ = () => {};
  gas.siacWorkspaceDriveStore_ = () => ({
    read: manifest => Array.from(storage.get(manifest.storageId), b => b << 24 >> 24),
  });
  const config = {
    eventCapacity: 3000, docsExport: true, ownerEmail: 'custodian@gmail.com',
    spreadsheetId: 'SYNTHETIC_BOOK_ID_12345', docsFolderId: 'SYNTHETIC_DOCS_12345',
    evidenceFolderId: 'SYNTHETIC_EVIDENCE_12345', journalId: 'SYNTHETIC_JOURNAL_12345',
    secret: '6a'.repeat(32),
    workflowPolicy: { separateDuties: true, allowCoassignment: true, requiredSectionIds: ['s1'] },
  };
  let custodyChecks = 0, txCount = 0;
  const runtime = {
    config, requireConfig() {}, requirePrivateCustody() { custodyChecks++; return config; },
    auth: { session(id, scope) { assert.equal(scope, store); assert.equal(held, true); return people.get(id); } },
    registry: { state(scope) { assert.equal(scope, store); assert.equal(held, true); return { principals: people, receipts: new Map() }; } },
    journalTransaction(work) {
      assert.equal(held, false);
      txCount++;
      held = true;
      let pending;
      try {
        const res = work(plain(events), event => {
          pending = gas.siacEventFromRow_(gas.siacEventToRow_(event));
          gas.siacReplay_([...plain(events), pending]);
        }, store);
        if (pending) events.push(plain(pending));
        return res;
      } finally { held = false; }
    },
  };
  runtime.transaction = work => runtime.journalTransaction(() => work(store));
  const add = (n, grants) => {
    const id = token(n);
    const p = { id, email: `u${n}@gmail.com`, journalActorKey: `actor${n}@siac.invalid`, grants, active: true, epoch: 1 };
    people.set(id, p);
    return p;
  };
  const run = (p, action, payload) => {
    const r = gas.siacEnvelope_(() => gas.siacGmailRpc_(runtime, action, payload, p.id));
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.data;
  };
  const admin = add(1, [{ role: 'admin' }]), coord = add(2, []);
  const programId = run(admin, 'createProgram', { name: 'Programa 4.2' }).id;
  coord.grants.push({ role: 'coordination', programId });
  const reportId = run(coord, 'createReport', {
    programId, macrostructureId: 'piloto-situacional-v1', title: 'Informe con medios', period: '2026-2', reportYear: 2026,
  }).id;
  const reviewer = add(3, [{ role: 'reviewer', programId, reportId }]), approver = add(4, [{ role: 'approver', programId, reportId }]);
  const author = add(5, [{ role: 'author', programId, reportId, sectionId: 's1' }]);
  run(coord, 'workflowActivate', { reportId, reviewerId: reviewer.id, operationId: uuid(next++) });
  const wf = () => gas.siacReplay_(plain(events)).reports.get(reportId).workflow;
  const cmd = more => ({ reportId, editionId: wf().editionId, expectedRevision: wf().revision, operationId: uuid(next++), ...more });
  run(coord, 'workflowAssign', cmd({ sectionId: 's1', assignees: [author.id], dueDate: '2028-02-29' }));
  run(author, 'saveContent', cmd({ sectionId: 's1', revision: 1, content: 'Contenido de prueba.' }));
  run(author, 'saveMaterials', cmd({ sectionId: 's1', revision: 2, tables: [], references: [] }));
  run(author, 'siac42ChartInsert', {
    ...cmd(), programId, sectionId: 's1', anchorId: 's1', revision: 3, kind: 'bar',
    source: { kind: 'manual', headers: ['Año', 'Total'], rows: [['2025', 10], ['2026', 20]] },
    columns: { label: 0, series: [{ column: 1 }] }, options: { title: 'Indicador sintético' },
  });
  const blobCmd = cmd({ sectionIds: ['s1'], title: 'Anexo PDF' });
  const sid = gas.siacWorkspaceStorageUuid_(config.secret, {
    actorEmail: author.journalActorKey, reportId, operationId: blobCmd.operationId,
  });
  storage.set(sid, pdfBytes);
  // Commit PDF evidence via V4 domain helper inside journalTransaction.
  runtime.journalTransaction((ev, append) => {
    const st = gas.siacReplay_(ev);
    const entry = st.reports.get(reportId);
    const domainCmd = gas.siacWorkflowCommand_(entry, 'evidenceBlob', {
      ...blobCmd, mimeType: 'application/pdf', byteLength: pdfBytes.length, sha256: sha(pdfBytes),
    }, {
      documentLayouts: {}, id: () => uuid(next++), now: () => '2026-11-23T00:00:00.000Z',
    }, { email: author.journalActorKey, role: 'contributor' });
    gas.siacWorkflowWrite_(st, entry, 'evidenceBlob', domainCmd, { email: author.journalActorKey, role: 'contributor' },
      { documentLayouts: {}, id: () => uuid(next++), now: () => '2026-11-23T00:00:00.000Z', eventCapacity: 3000 }, () => ({}), append, sid);
  });
  const blobCmd2 = cmd({ sectionIds: ['s1'], title: 'Anexo PNG' });
  const sid2 = gas.siacWorkspaceStorageUuid_(config.secret, {
    actorEmail: author.journalActorKey, reportId, operationId: blobCmd2.operationId,
  });
  storage.set(sid2, pngBytes);
  runtime.journalTransaction((ev, append) => {
    const st = gas.siacReplay_(ev);
    const entry = st.reports.get(reportId);
    const domainCmd = gas.siacWorkflowCommand_(entry, 'evidenceBlob', {
      ...blobCmd2, mimeType: 'image/png', byteLength: pngBytes.length, sha256: sha(pngBytes),
    }, {
      documentLayouts: {}, id: () => uuid(next++), now: () => '2026-11-23T00:00:00.000Z',
    }, { email: author.journalActorKey, role: 'contributor' });
    gas.siacWorkflowWrite_(st, entry, 'evidenceBlob', domainCmd, { email: author.journalActorKey, role: 'contributor' },
      { documentLayouts: {}, id: () => uuid(next++), now: () => '2026-11-23T00:00:00.000Z', eventCapacity: 3000 }, () => ({}), append, sid2);
  });
  const submitted = run(coord, 'workflowTransition', cmd({ transition: 'submit' }));
  custodyChecks = 0;
  txCount = 0;
  const exported = run(coord, 'exportDocument', { reportId, editionId: submitted.editionId, format: 'docx' });
  assert.equal(custodyChecks, 1, 'requirePrivateCustody debe llamarse una sola vez para las lecturas de originales');
  assert.ok(txCount <= 25, `demasiadas lecturas de journal en exportDocument: ${txCount}`);
  assert.equal(exported.filename, 'edicion-siac.zip');
  assert.equal(exported.mimeType, 'application/zip');
  assert.ok(docBody._children.some(child => child.kind === 'img'));
  coord.grants = [];
  const denied = gas.siacEnvelope_(() => gas.siacGmailRpc_(runtime, 'exportDocument', {
    reportId, editionId: submitted.editionId, format: 'docx',
  }, coord.id));
  assert.equal(denied.ok, false);
});

test('Chromium: UI 4.2 ejecuta gestión Planeación, plantilla/carga Excel, Word y gráficas', chromium, async () => {
  const pkg = new Map(buildPackage().map(({ name, bytes }) => [name, bytes.toString('utf8')]));
  const client = pkg.get('GmailClient.html');
  const page = pkg.get('GmailIndex.html');
  const prior = fs.readFileSync(path.join(__dirname, 'siac41-gmail-client.test.cjs'), 'utf8');
  const fixture = prior.slice(prior.indexOf('function fixture() {'), prior.indexOf('async function browserCase('));
  const augmented = fixture
    .replace('const reader = { id: \'pid-author\', email: \'persona@gmail.com\' };',
      "const reader = { id: 'pid-author', name: 'Persona Base', email: 'persona@gmail.com' };")
    .replace('registryList: () => ({ principals: [{ ...reader, status: \'pending\', pendingSub: \'sub-pendiente\', grants: [] }] }),',
      "registryList: () => ({ principals: [{ ...reader, status: 'pending', canBind: true, grants: [] }] }),")
    .replace('createProgram: () => ({ id: \'p-2\' }),', `
      siac42PlanningHistory: () => ({ items: [{ at: '2026-11-23T00:00:00.000Z', action: 'updateProfile', principalId: 'pid-author', name: 'Nombre Planeacion' }] }),
      siac42PlanningReports: () => ({ programs: [{ id: 'p', name: 'Programa p' }], reports: [{ id: 'r', programId: 'p', title: 'Informe r', sections: [{ id: 'a', parentId: null, title: 'Sección A' }] }] }),
      siac42UsersTemplate: () => ({ fileName: 'plantilla-usuarios-siac.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: 'AQID' }),
      siac42UsersPreview: () => ({ previewId: 'xl_preview_123456789012345678901234', canApply: true, rows: [{ status: 'new', name: 'Nuevo', email: 'nuevo@gmail.com', grants: [{ role: 'reader', programId: 'p' }], issues: [] }] }),
      siac42UsersApply: () => ({ previewId: 'xl_preview_123456789012345678901234', created: 1, updated: 0, unchanged: 0 }),
      siac42WordPreview: () => ({ expectedRevision: 7, expectedSectionRevision: 4, digest: 'a'.repeat(64), canConfirm: true, warnings: ['Append'], blocks: [{ kind: 'paragraph', inlines: [{ kind: 'text', text: 'Bloque Word' }] }], images: [], previewProof: 'b'.repeat(64) }),
      siac42WordConfirm: () => ({ revision: 8, sectionRevision: 5, blockCount: 1 }),
      siac42ChartPreview: () => ({ preview: { kind: 'bar', headers: ['X', 'Y'], rows: [['A', 10]], options: { title: 'Gráfico prueba' } } }),
      siac42ChartInsert: () => ({ chartId: 'chart-1', revision: 8 }),
      exportDocument: () => ({ filename: 'edicion-siac.zip', mimeType: 'application/zip', base64: 'AQID' }),
      createProgram: () => ({ id: 'p-2' }),`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'siac42-chromium-'));
  const script = `<script>const h = (${augmented})();</script>`;
  const check = `<script>window.addEventListener('load', async () => {
    try {
      const { $, enter, open, wait, turn, request, requests, downloads } = h;
      await enter();
      $('planning-history-btn').click();
      await wait(() => document.body.textContent.includes('Nombre Planeacion'), 'history missing');
      await turn();
      $('planning-scopes-btn').click();
      await wait(() => document.body.textContent.includes('Sección A'), 'scopes missing');
      await turn();
      $('excel-template-btn').click();
      await wait(() => downloads.some(([, name]) => name === 'plantilla-usuarios-siac.xlsx'),
        'excel template download missing: ' + $('status').textContent + ' | ' + JSON.stringify(requests.map(r => r[0])));
      await turn();
      const excelForm = $('excel-import-form');
      const xfer = new DataTransfer();
      xfer.items.add(new File(['PK'], 'usuarios.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      excelForm.elements.excelFile.files = xfer.files;
      excelForm.requestSubmit();
      await wait(() => $('excel-apply-form'), 'excel apply missing');
      await turn();
      const applyForm = $('excel-apply-form');
      applyForm.elements.reviewed.checked = true;
      applyForm.requestSubmit();
      await wait(() => request('siac42UsersApply'), 'excel apply rpc missing');
      await turn();
      await open('r');
      const wordForm = $('word-a');
      const wxfer = new DataTransfer();
      wxfer.items.add(new File(['PK'], 'texto.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      wordForm.elements.docx.files = wxfer.files;
      wordForm.requestSubmit();
      await wait(() => $('confirm-word-a'), 'word confirm button missing');
      await turn();
      $('confirm-word-a').click();
      await wait(() => request('siac42WordConfirm'), 'word confirm rpc missing');
      const [, wp] = request('siac42WordPreview');
      const [, wc] = request('siac42WordConfirm');
      if (typeof wp.base64 !== 'string' || 'bytes' in wp) throw new Error('word preview debe enviar base64 sin bytes');
      if (typeof wc.base64 !== 'string' || 'bytes' in wc) throw new Error('word confirm debe enviar base64 sin bytes');
      await turn();
      const chartForm = $('chart-a');
      chartForm.elements.title.value = 'Gráfico prueba';
      chartForm.requestSubmit();
      await wait(() => $('insert-chart-a'), 'chart insert missing');
      await turn();
      $('insert-chart-a').click();
      await wait(() => request('siac42ChartInsert'), 'chart insert rpc missing');
      await turn();
      h.change('edition-picker', 'sent');
      await wait(() => $('export-docx'), 'export button missing');
      await turn();
      $('export-docx').click();
      await wait(() => downloads.some(([, name]) => name === 'edicion-siac.zip'), 'zip export download missing');
      document.documentElement.dataset.result = 'passed';
    } catch (error) {
      document.documentElement.dataset.result = String(error.message || error);
    }
  });</script>`;
  try {
    const file = path.join(root, 'siac42-ui.html');
    await writeFile(file, page.replace(/<\?!=\s*siacGmailIncludeClient_\(\);?\s*\?>/, () => script + client + check));
    const { stdout } = await promisify(execFile)(process.env.SIAC4_CHROMIUM, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${path.join(root, 'profile')}`,
      '--virtual-time-budget=12000', '--dump-dom', pathToFileURL(file).href,
    ], { timeout: 30000 });
    assert.equal(/data-result="([^"]*)"/.exec(stdout)?.[1], 'passed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('Chromium: sección hija heredada (canEdit: true, canDirectEdit: false) oculta plazos/Word/gráficas y conserva edición', chromium, async () => {
  const pkg = new Map(buildPackage().map(({ name, bytes }) => [name, bytes.toString('utf8')]));
  const client = pkg.get('GmailClient.html');
  const page = pkg.get('GmailIndex.html');
  const prior = fs.readFileSync(path.join(__dirname, 'siac41-gmail-client.test.cjs'), 'utf8');
  const fixture = prior.slice(prior.indexOf('function fixture() {'), prior.indexOf('async function browserCase('));
  const augmented = fixture
    .replace("full: true, sectionIds: ['a'] };", "full: false, sectionIds: ['a', 's2'] };")
    .replace("canAssign: active && v.source === 'live',", "canAssign: false,")
    .replace("writableSectionIds: v.source === 'live' ? ['a'] : [], evidenceWritableSectionIds: v.source === 'live' ? ['a'] : [],",
      "writableSectionIds: v.source === 'live' ? ['a', 's2'] : [], evidenceWritableSectionIds: v.source === 'live' ? ['a', 's2'] : [],")
    .replace("canEdit: v.source === 'live', canEditMaterials: v.source === 'live', revision: 4,",
      "canEdit: v.source === 'live', canDirectEdit: v.source === 'live', canEditMaterials: v.source === 'live', revision: 4,")
    .replace("{ id: 't', title: 'Tabla editable', headers: ['Valor'], anchorId: 'a', canEdit: true },",
      "{ id: 't', title: 'Tabla editable', headers: ['Valor'], anchorId: 'a', canEdit: true, canChart: true },")
    .replace("tables: [], annexes: [] }],", `tables: [], annexes: [] },
      { id: 's2', title: 'Sección hija heredada', content: 'Contenido heredado',
        canEdit: v.source === 'live', canDirectEdit: false, canEditMaterials: v.source === 'live', revision: 1,
        tableTemplates: [{ id: 't2', title: 'Tabla hija', headers: ['Valor'], anchorId: 's2', canEdit: true, canChart: false }],
        savedTables: [{ templateId: 't2', rows: [['10']] }], tables: [], references: [], annexes: [] }],`)
    .replace('createProgram: () => ({ id: \'p-2\' }),', `
      siac42DeadlineGet: () => { throw new Error('NOT_FOUND unexpected'); },
      siac42WordPreview: () => { throw new Error('NOT_FOUND unexpected'); },
      siac42ChartPreview: () => { throw new Error('NOT_FOUND unexpected'); },
      createProgram: () => ({ id: 'p-2' }),`);
  const root = await mkdtemp(path.join(os.tmpdir(), 'siac42-inherited-'));
  const script = `<script>const h = (${augmented})();</script>`;
  const check = `<script>window.addEventListener('load', async () => {
    try {
      const { $, enter, open, wait, turn, request } = h;
      await enter();
      await open('r');
      await wait(() => $('word-a') && $('chart-a'), 'direct section controls missing');
      if ($('word-s2')) throw new Error('word-s2 no debe renderizarse en sección heredada');
      if ($('chart-s2')) throw new Error('chart-s2 no debe renderizarse sin canChart');
      const deadlineBtns = [...document.querySelectorAll('button')].filter(b => b.textContent === 'Consultar plazos de la sección');
      if (deadlineBtns.length !== 1) throw new Error('se esperaba 1 botón de plazos (sólo sección directa), hay ' + deadlineBtns.length);
      const saveBtns = [...document.querySelectorAll('button')].filter(b => b.textContent === 'Guardar texto');
      if (saveBtns.length !== 2) throw new Error('la sección heredada debe conservar edición de contenido');
      saveBtns[1].form.requestSubmit();
      await wait(() => request('saveContent'), 'saveContent en sección heredada no enviado');
      await turn();
      if (!$('materials-s2')) throw new Error('la sección heredada debe conservar edición de materiales');
      document.documentElement.dataset.result = 'passed';
    } catch (error) {
      document.documentElement.dataset.result = String(error.message || error);
    }
  });</script>`;
  try {
    const file = path.join(root, 'siac42-inherited.html');
    await writeFile(file, page.replace(/<\?!=\s*siacGmailIncludeClient_\(\);?\s*\?>/, () => script + client + check));
    const { stdout } = await promisify(execFile)(process.env.SIAC4_CHROMIUM, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--host-resolver-rules=MAP * ~NOTFOUND', `--user-data-dir=${path.join(root, 'profile')}`,
      '--virtual-time-budget=12000', '--dump-dom', pathToFileURL(file).href,
    ], { timeout: 30000 });
    assert.equal(/data-result="([^"]*)"/.exec(stdout)?.[1], 'passed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
